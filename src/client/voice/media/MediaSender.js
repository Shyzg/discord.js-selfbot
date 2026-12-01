'use strict';

const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const { clearInterval, setInterval } = require('node:timers');
const { OPUS_PAYLOAD_TYPE, VideoCodecs, codecList } = require('./Codecs');
const {
  AUDIO_CLOCK_RATE,
  MediaConnection,
  SpeakingFlags,
  VIDEO_CLOCK_RATE,
  VoiceOpcodes,
} = require('./MediaConnection');
const { parseGenericNack, parseReportBlocks, parseRtcp, rtpHeader, senderReport } = require('./Rtp');

const SENDER_REPORT_INTERVAL = 5_000;
// Sent packets kept for retransmission: about two seconds of a few Mbps stream.
const HISTORY_SIZE = 2048;
// The shortest time between two retransmissions of one packet.
const RETRANSMIT_INTERVAL = 20;

/**
 * The owner side of a stream media connection: announces video layers and stream audio, encrypts and sends frames,
 * answers RTCP NACKs with RTX, and sends periodic RTCP Sender Reports.
 * @extends {MediaConnection}
 * @private
 */
class OwnerMediaConnection extends MediaConnection {
  constructor(options) {
    super(options);
    const { video } = options;
    this.codec = VideoCodecs[video?.codec ?? 'H264'];
    // The video layers an owner sends, the main one (rid 100) first, each with its own SSRCs and sending state.
    this.layers = (video ? [{ ...video, quality: 100 }, ...(video.layers ?? [])] : []).map(
      ({ width, height, maxBitrate, quality }) => ({
        rid: String(quality),
        quality,
        width,
        height,
        maxBitrate,
        type: 'video',
        ssrc: 0,
        rtxSsrc: 0,
        sequence: crypto.randomInt(0, 2 ** 16),
        rtxSequence: crypto.randomInt(0, 2 ** 16),
        pictureId: crypto.randomInt(0, 0x8000),
        // Recently sent packets, by sequence number, for retransmission.
        history: new Map(),
        packetCount: 0,
        octetCount: 0,
        lastFrame: null,
        // How much viewers want the layer, as the server says (op 15): at 0 it is not sent.
        wanted: 100,
      }),
    );
    this.senderReports = null;
    this.audioSequence = crypto.randomInt(0, 2 ** 16);
    this.audioPacketCount = 0;
    this.audioOctetCount = 0;
    this.lastAudio = null;
  }

  identifyStreams() {
    return this.layers.map(({ rid, quality }) => ({ type: 'screen', rid, quality }));
  }

  selectCodecs() {
    return codecList([this.codec.name], true);
  }

  /**
   * Takes the SSRCs Ready assigns to the owner's layers, matched by RID, else by order.
   * @param {Object[]} streams The streams of Ready
   */
  assignLayers(streams) {
    for (const [index, layer] of this.layers.entries()) {
      const stream = streams.find(entry => entry.rid === layer.rid) ?? streams[index];
      layer.ssrc = stream?.ssrc ?? 0;
      layer.rtxSsrc = stream?.rtx_ssrc ?? (layer.ssrc ? (layer.ssrc + 1) >>> 0 : 0);
      layer.type = stream?.type ?? 'video';
    }
  }

  onReadySession() {
    // Announce the audio SSRC (as stream audio) and the video layers before sending any media.
    this.send(VoiceOpcodes.Speaking, { speaking: SpeakingFlags.Soundshare, delay: 0, ssrc: this.audioSsrc });
    const active = this.layers.filter(layer => layer.ssrc > 0);
    const [main] = active;
    this.send(VoiceOpcodes.Video, {
      audio_ssrc: this.audioSsrc,
      video_ssrc: main?.ssrc ?? 0,
      rtx_ssrc: main?.rtxSsrc ?? 0,
      streams: active.map(layer => ({
        type: layer.type,
        rid: layer.rid,
        ssrc: layer.ssrc,
        rtx_ssrc: layer.rtxSsrc,
        active: true,
        quality: layer.quality,
        max_bitrate: layer.maxBitrate,
        max_framerate: this.options.video.fps,
        max_resolution: { type: 'fixed', width: layer.width, height: layer.height },
      })),
    });
    this.senderReports = setInterval(() => this.sendSenderReport(), SENDER_REPORT_INTERVAL).unref();
  }

  onMediaSinkWants(data) {
    // To an owner: how much each layer is wanted, by SSRC, else `any` (nested objects such as pixelCounts aside).
    for (const layer of this.layers) layer.wanted = data[layer.ssrc] ?? data.any ?? 100;
  }

  /**
   * Handles RTCP from the server: retransmits what a Generic NACK asks for, counts keyframe requests, and keeps the
   * latest loss and jitter of the video.
   * @param {Buffer} message The encrypted RTCP
   */
  onRtcp(message) {
    const plain = this.crypto.decryptRtcp(message);
    if (!plain) return;
    for (const rtcp of parseRtcp(plain)) {
      if (rtcp.type === 205 && rtcp.count === 1) {
        if (rtcp.packet.length < 12) continue;
        const { mediaSsrc, sequences } = parseGenericNack(rtcp.packet);
        const layer = this.layers.find(entry => entry.ssrc === mediaSsrc);
        if (!layer) continue;
        this.stats.nacksReceived++;
        this.stats.packetsNacked += sequences.length;
        for (const sequence of sequences) this.retransmit(layer, sequence);
      } else if (rtcp.type === 206 && (rtcp.count === 1 || rtcp.count === 4)) {
        // PLI names the video SSRC in its header, FIR in its first entry.
        const offset = rtcp.count === 1 ? 8 : 12;
        if (rtcp.packet.length < offset + 4) continue;
        const layer = this.layers.find(entry => entry.ssrc === rtcp.packet.readUInt32BE(offset));
        if (!layer) continue;
        this.stats.keyframeRequestsReceived++;
        this.emit('keyframeRequest', layer.quality);
      } else if (rtcp.type === 200 || rtcp.type === 201) {
        for (const block of parseReportBlocks(rtcp)) {
          // Loss and jitter of the main layer.
          if (block.ssrc !== this.layers[0]?.ssrc) continue;
          this.stats.fractionLost = block.fractionLost;
          this.stats.jitter = block.jitter;
        }
      }
    }
  }

  /**
   * Resends a recently sent video packet as RTX: on the layer's RTX SSRC and the RTX payload type, with the original
   * sequence number in front of the original payload.
   * @param {Object} layer The layer it was sent on
   * @param {number} sequence The sequence number to resend
   */
  retransmit(layer, sequence) {
    const sent = layer.history.get(sequence);
    if (!sent) {
      this.stats.rtxMissed++;
      return;
    }
    const now = this.now();
    if (now - sent.resentAt < RETRANSMIT_INTERVAL) return;
    sent.resentAt = now;
    const header = rtpHeader({
      payloadType: this.codec.rtxPayloadType,
      sequence: layer.rtxSequence,
      timestamp: sent.timestamp,
      ssrc: layer.rtxSsrc,
      marker: sent.marker,
    });
    layer.rtxSequence = (layer.rtxSequence + 1) & 0xffff;
    const original = Buffer.alloc(2);
    original.writeUInt16BE(sequence, 0);
    this.sendUdp(this.crypto.encryptRtp(header, Buffer.concat([original, sent.payload])));
    this.stats.rtxSent++;
  }

  /**
   * Sends one video frame.
   * @param {Object} frame The frame: `units` (its NAL units) for H264 and H265, `data` for the other codecs, and
   * `keyframe`
   * @param {number} timestamp The RTP timestamp, on the 90 kHz video clock: the same on every layer for one picture
   * @param {number} [index=0] The layer, 0 being the main one
   * @returns {boolean} Whether the frame was sent
   */
  sendFrame(frame, timestamp, index = 0) {
    const layer = this.layers[index];
    if (!this.ready || this.closed || !layer || !layer.ssrc) return false;
    // Never send video in the clear on an end-to-end encrypted stream: hold it until the group is ready.
    if (this.dave && this.dave.protocolVersion > 0 && !this.dave.ready) {
      this.stats.framesHeld++;
      return false;
    }
    // A layer no viewer wants is not sent; it starts again at a keyframe once it is wanted.
    if (layer.wanted === 0) {
      this.stats.framesUnwanted++;
      return false;
    }
    const plain = this.codec.plain(frame);
    let wire = plain;
    if (this.dave?.protocolVersion > 0 && this.dave.ready) {
      try {
        wire = this.dave.encrypt(this.davey.MediaType.VIDEO, this.davey.Codec[this.codec.name], plain);
      } catch (error) {
        this.stats.framesHeld++;
        if (this.listenerCount('error')) this.emit('error', error);
        return false;
      }
      this.stats.framesEncrypted++;
    }
    const payloads = this.codec.packetize(wire, frame, {
      pictureId: layer.pictureId,
      width: layer.width,
      height: layer.height,
      onLayoutFallback: () => this.stats.layoutFallbacks++,
    });
    // Nothing to send: an empty frame, or AV1 that is not a sequence of OBUs.
    if (!payloads.length) {
      this.stats.framesInvalid++;
      return false;
    }
    layer.pictureId = (layer.pictureId + 1) & 0x7fff;
    for (const [position, payload] of payloads.entries()) {
      const marker = position === payloads.length - 1;
      const header = rtpHeader({
        payloadType: this.codec.payloadType,
        sequence: layer.sequence,
        timestamp,
        ssrc: layer.ssrc,
        marker,
      });
      layer.history.set(layer.sequence, { payload, timestamp, marker, resentAt: -Infinity });
      if (layer.history.size > HISTORY_SIZE) layer.history.delete(layer.history.keys().next().value);
      layer.sequence = (layer.sequence + 1) & 0xffff;
      this.sendUdp(this.crypto.encryptRtp(header, payload));
      layer.packetCount++;
      layer.octetCount += payload.length;
    }
    this.stats.framesSent++;
    layer.lastFrame = { timestamp, time: Date.now() };
    return true;
  }

  /**
   * Sends one Opus packet of stream audio.
   * @param {Buffer} packet The packet
   * @param {number} timestamp The RTP timestamp, on the 48 kHz Opus clock
   * @param {boolean} [marker=false] Whether it starts a talkspurt: the first packet, or the first after a gap
   * @returns {boolean} Whether the packet was sent
   */
  sendAudio(packet, timestamp, marker = false) {
    if (!this.ready || this.closed) return false;
    // As with video: never in the clear on an end-to-end encrypted stream.
    if (this.dave && this.dave.protocolVersion > 0 && !this.dave.ready) {
      this.stats.audioPacketsHeld++;
      return false;
    }
    let payload = packet;
    if (this.dave) {
      try {
        payload = this.dave.encrypt(this.davey.MediaType.AUDIO, this.davey.Codec.OPUS, packet);
      } catch (error) {
        this.stats.audioPacketsHeld++;
        if (this.listenerCount('error')) this.emit('error', error);
        return false;
      }
    }
    const header = rtpHeader({
      payloadType: OPUS_PAYLOAD_TYPE,
      sequence: this.audioSequence,
      timestamp,
      ssrc: this.audioSsrc,
      marker,
    });
    this.audioSequence = (this.audioSequence + 1) & 0xffff;
    this.sendUdp(this.crypto.encryptRtp(header, payload));
    this.audioPacketCount++;
    this.audioOctetCount += payload.length;
    this.stats.audioPacketsSent++;
    this.lastAudio = { timestamp, time: Date.now() };
    return true;
  }

  // RTCP sender reports for the video and the audio SSRC, which let viewers line the two up.
  sendSenderReport() {
    if (!this.crypto) return;
    const now = Date.now();
    const sources = [
      ...this.layers
        .filter(layer => layer.ssrc > 0)
        .map(layer => [layer.ssrc, layer.lastFrame, VIDEO_CLOCK_RATE, layer.packetCount, layer.octetCount]),
      [this.audioSsrc, this.lastAudio, AUDIO_CLOCK_RATE, this.audioPacketCount, this.audioOctetCount],
    ];
    for (const [ssrc, last, clockRate, packetCount, octetCount] of sources) {
      if (!last) continue;
      const elapsed = Math.round(((now - last.time) * clockRate) / 1000);
      const report = senderReport({ ssrc, rtpTimestamp: last.timestamp + elapsed, packetCount, octetCount, now });
      this.sendUdp(this.crypto.encryptRtcp(report));
    }
  }

  onDestroy() {
    clearInterval(this.senderReports);
  }
}

module.exports = { OwnerMediaConnection };
