'use strict';

const { clearInterval, setInterval } = require('node:timers');
const { DEFAULT_VIEWER_CODECS, OPUS_PAYLOAD_TYPE, VideoCodecs, codecList } = require('./Codecs');
const { JitterBuffer } = require('./JitterBuffer');
const { MediaConnection, SpeakingFlags, VoiceOpcodes } = require('./MediaConnection');
const { genericNack, pictureLossIndication } = require('./Rtp');

// How long a viewer waits for a missing audio packet before going on without it (audio is never asked for again).
const AUDIO_MAX_DELAY = 100;
const KEYFRAME_REQUEST_INTERVAL = 1_000;
// How often a viewer checks its jitter buffers for frames that waited too long and packets to ask for again.
const RECEIVE_POLL_INTERVAL = 20;
// Cap sequences per Generic NACK packet so each RTCP datagram stays well under a 1200-byte MTU.
const MAX_NACK_BATCH = 200;
// What the official client offers on a stream connection: one screen layer at full quality.
const STREAM_LAYERS = [{ type: 'screen', rid: '100', quality: 100 }];

/**
 * The viewer side of a stream media connection: picks one simulcast layer per broadcaster, reorders video and audio
 * through jitter buffers, repairs packet loss with NACK/RTX, requests keyframes via PLI, and decrypts frames.
 * @extends {MediaConnection}
 * @private
 */
class ViewerMediaConnection extends MediaConnection {
  constructor(options) {
    super(options);
    // A viewer takes one layer of each user's video: user id -> its layers, and the SSRC selected.
    this.userLayers = new Map();
    this.selected = new Map();
    this.videoUsers = new Map();
    this.jitterBuffers = new Map();
    // Stream audio: audio SSRC -> user id, from op 12 and op 5, and a jitter buffer per SSRC.
    this.audioUsers = new Map();
    this.audioBuffers = new Map();
    // RTX SSRC -> primary video SSRC, from the server's Video payloads.
    this.rtxPrimaries = new Map();
    // A viewer takes any codec it accepts, told apart by payload type.
    this.acceptedCodecs = options.codecs ?? DEFAULT_VIEWER_CODECS;
    this.payloadCodecs = new Map(
      this.acceptedCodecs.flatMap(name => [
        [VideoCodecs[name].payloadType, { codec: VideoCodecs[name], repair: false }],
        [VideoCodecs[name].rtxPayloadType, { codec: VideoCodecs[name], repair: true }],
      ]),
    );
    this.receivePoll = null;
    // SSRCs whose next frame must be a keyframe: at the start, and after a lost or undecryptable frame.
    this.awaitingKeyframe = new Set();
    this.keyframeRequests = new Map();
    this.archivedRecovered = 0;
    this.archivedLate = 0;
  }

  identifyStreams() {
    return STREAM_LAYERS;
  }

  selectCodecs() {
    return codecList(this.acceptedCodecs, false);
  }

  canDecrypt() {
    return !this.dave || this.dave.protocolVersion === 0 || this.dave.ready;
  }

  onReadySession() {
    // A viewer sends no media: announce nothing, then ask for the streams.
    this.send(VoiceOpcodes.Speaking, { speaking: SpeakingFlags.None, delay: 0, ssrc: this.audioSsrc });
    this.send(VoiceOpcodes.Video, { audio_ssrc: this.audioSsrc, video_ssrc: 0, rtx_ssrc: 0, streams: [] });
    this.sendWants();
    this.receivePoll = setInterval(() => {
      for (const ssrc of this.jitterBuffers.keys()) this.drain(ssrc);
      for (const ssrc of this.audioBuffers.keys()) this.drainAudio(ssrc);
    }, RECEIVE_POLL_INTERVAL).unref();
  }

  onClientDisconnect(userId) {
    this.userLayers.delete(userId);
    this.selected.delete(userId);
    for (const [ssrc, id] of this.videoUsers) if (id === userId) this.forgetVideo(ssrc);
    for (const [ssrc, id] of this.audioUsers) if (id === userId) this.forgetAudio(ssrc);
  }

  onSpeaking(data) {
    // Another user's audio SSRC: the stream's owner announces it as sound share.
    if (data.ssrc && data.user_id && data.user_id !== this.options.userId) this.addAudio(data.ssrc, data.user_id);
  }

  onVideo(data) {
    if (!data.user_id || data.user_id === this.options.userId) return;
    const hasStreams = Array.isArray(data.streams);
    const layers = hasStreams ? data.streams.filter(layer => layer.ssrc && layer.active !== false) : [];
    // When `streams` is provided it is authoritative; without it, fall back to `video_ssrc`.
    const videos = hasStreams
      ? layers.map(layer => ({
          ssrc: layer.ssrc,
          rtx: layer.rtx_ssrc ?? (layer.ssrc + 1) >>> 0,
          quality: layer.quality ?? 100,
        }))
      : data.video_ssrc
        ? [{ ssrc: data.video_ssrc, rtx: data.rtx_ssrc ?? (data.video_ssrc + 1) >>> 0, quality: 100 }]
        : [];
    const ssrcs = videos.map(video => video.ssrc);
    for (const [ssrc, id] of this.videoUsers) if (id === data.user_id && !ssrcs.includes(ssrc)) this.forgetVideo(ssrc);
    for (const { ssrc, rtx } of videos) {
      this.videoUsers.set(ssrc, data.user_id);
      this.rtxPrimaries.set(rtx, ssrc);
    }
    this.userLayers.set(data.user_id, videos);
    this.select(data.user_id);
    if (data.audio_ssrc) this.addAudio(data.audio_ssrc, data.user_id);
    this.emit('video', { userId: data.user_id, ssrcs });
    if (this.ready) this.sendWants();
  }

  onDaveTransitioned() {
    if (!this.canDecrypt()) return;
    for (const ssrc of this.awaitingKeyframe) this.requestKeyframe(ssrc);
  }

  dropJitterBuffer(ssrc) {
    const buffer = this.jitterBuffers.get(ssrc);
    if (!buffer) return;
    this.archivedRecovered += buffer.stats.recovered;
    this.archivedLate += buffer.stats.late;
    this.jitterBuffers.delete(ssrc);
  }

  forgetVideo(ssrc) {
    this.videoUsers.delete(ssrc);
    this.dropJitterBuffer(ssrc);
    this.awaitingKeyframe.delete(ssrc);
    this.keyframeRequests.delete(ssrc);
    for (const [rtx, primary] of this.rtxPrimaries) if (primary === ssrc) this.rtxPrimaries.delete(rtx);
  }

  addAudio(ssrc, userId) {
    for (const [known, id] of this.audioUsers) if (id === userId && known !== ssrc) this.forgetAudio(known);
    this.audioUsers.set(ssrc, userId);
  }

  forgetAudio(ssrc) {
    this.audioUsers.delete(ssrc);
    this.audioBuffers.delete(ssrc);
  }

  /**
   * Selects the one layer of a user's video a viewer takes: the best at or below the quality asked for, else the
   * lowest. Frames of the layer it leaves are dropped, so that two sizes are never mixed.
   * @param {Snowflake} userId The user
   */
  select(userId) {
    const layers = [...(this.userLayers.get(userId) ?? [])].sort((a, b) => b.quality - a.quality);
    const choice = layers.find(layer => layer.quality <= (this.options.quality ?? 100)) ?? layers.at(-1);
    const previous = this.selected.get(userId);
    if (choice) this.selected.set(userId, choice.ssrc);
    else this.selected.delete(userId);
    if (previous !== undefined && previous !== choice?.ssrc) {
      this.dropJitterBuffer(previous);
      this.awaitingKeyframe.delete(previous);
      this.keyframeRequests.delete(previous);
    }
  }

  /**
   * Picks which layer of each user's video to take.
   * @param {number} quality The quality wanted, from 1 to 100
   */
  setQuality(quality) {
    this.options.quality = quality;
    for (const userId of this.userLayers.keys()) this.select(userId);
    if (this.ready) this.sendWants();
  }

  // The SFU forwards the layers wanted above 0: the selected one at 100, the user's other layers at 0.
  sendWants() {
    const wants = { any: 100 };
    for (const [userId, layers] of this.userLayers) {
      for (const { ssrc } of layers) wants[ssrc] = ssrc === this.selected.get(userId) ? 100 : 0;
    }
    this.send(VoiceOpcodes.MediaSinkWants, wants);
  }

  /**
   * Handles a media packet: stream audio goes to its own jitter buffer; video is unwrapped from RTX, then feeds the
   * SSRC's jitter buffer.
   * @param {Buffer} message The encrypted RTP
   */
  onMedia(message) {
    const ssrc = message.readUInt32BE(8);
    if (this.audioUsers.has(ssrc)) {
      this.onAudio(ssrc, message);
      return;
    }
    const repairs = this.rtxPrimaries.get(ssrc);
    const primary = repairs ?? ssrc;
    if (!this.videoUsers.has(primary)) return;
    // A layer the viewer does not take (its packets may still be on the way after a switch).
    if (this.selected.get(this.videoUsers.get(primary)) !== primary) {
      this.stats.packetsIgnored++;
      return;
    }
    const packet = this.crypto.decryptRtp(message);
    if (!packet) return;
    let { header, payload } = packet;
    const entry = this.payloadCodecs.get(header.payloadType);
    // Primary SSRCs carry the media payload types, RTX SSRCs the repair ones.
    if (!entry || entry.repair !== (repairs !== undefined)) {
      this.stats.packetsIgnored++;
      return;
    }
    if (repairs !== undefined) {
      // Padding-only retransmissions probe the bandwidth and carry no media.
      if (payload.length <= 2) {
        this.stats.rtxPadding++;
        return;
      }
      header = { ...header, sequence: payload.readUInt16BE(0) };
      payload = payload.subarray(2);
      this.stats.rtxReceived++;
    }
    this.stats.packetsReceived++;
    let buffer = this.jitterBuffers.get(primary);
    if (buffer?.codec !== entry.codec) {
      this.dropJitterBuffer(primary);
      buffer = new JitterBuffer({ isFrameStart: entry.codec.isFrameStart });
      buffer.codec = entry.codec;
      this.jitterBuffers.set(primary, buffer);
      this.awaitingKeyframe.add(primary);
      // Only ask for a keyframe once DAVE can decrypt the reply (otherwise onDaveTransitioned() asks when ready).
      if (this.canDecrypt()) this.requestKeyframe(primary);
    }
    buffer.push(header, payload, this.now(), repairs !== undefined);
    this.drain(primary);
  }

  /**
   * Takes what a jitter buffer has ready: complete frames, lost frames, and packets to ask for again.
   * @param {number} ssrc The primary video SSRC
   */
  drain(ssrc) {
    const buffer = this.jitterBuffers.get(ssrc);
    const userId = this.videoUsers.get(ssrc);
    if (!buffer || !userId) return;
    const { frames, lost, nack } = buffer.poll(this.now());
    if (lost) {
      this.stats.framesLost += lost;
      this.awaitingKeyframe.add(ssrc);
      if (this.canDecrypt()) this.requestKeyframe(ssrc);
    }
    if (nack.length) this.sendNack(ssrc, nack);
    let recovered = this.archivedRecovered;
    let late = this.archivedLate;
    for (const { stats } of this.jitterBuffers.values()) {
      recovered += stats.recovered;
      late += stats.late;
    }
    this.stats.rtxRecovered = recovered;
    this.stats.packetsLate = late;
    for (const frame of frames) this.onFrame(ssrc, userId, frame, buffer.codec);
  }

  onFrame(ssrc, userId, { timestamp, payloads }, codec) {
    const assembled = codec.depacketize(payloads);
    if (!assembled) {
      this.stats.framesLost++;
      this.awaitingKeyframe.add(ssrc);
      if (this.canDecrypt()) this.requestKeyframe(ssrc);
      return;
    }
    const frame = this.dave ? this.dave.decrypt(this.davey.MediaType.VIDEO, assembled, userId) : assembled;
    if (!frame) {
      this.stats.framesUndecryptable++;
      this.awaitingKeyframe.add(ssrc);
      return;
    }
    this.stats.framesReceived++;
    const keyframe = codec.isKeyframe(frame, payloads);
    // Frames that refer to a frame this viewer never got would only decode as artefacts.
    if (this.awaitingKeyframe.has(ssrc)) {
      if (!keyframe) {
        this.stats.framesSkipped++;
        this.requestKeyframe(ssrc);
        return;
      }
      this.awaitingKeyframe.delete(ssrc);
    }
    this.emit('frame', { userId, codec: codec.name, frame: codec.output(frame), keyframe, timestamp });
  }

  /**
   * Handles a stream audio packet. Each Opus packet is a frame of its own; a lost one is skipped after a short wait
   * and never asked for again.
   * @param {number} ssrc The audio SSRC
   * @param {Buffer} message The encrypted RTP
   */
  onAudio(ssrc, message) {
    const packet = this.crypto.decryptRtp(message);
    if (!packet) return;
    if (packet.header.payloadType !== OPUS_PAYLOAD_TYPE) {
      this.stats.packetsIgnored++;
      return;
    }
    this.stats.audioPacketsReceived++;
    let buffer = this.audioBuffers.get(ssrc);
    if (!buffer) {
      buffer = new JitterBuffer({ isFrameStart: () => true, maxDelay: AUDIO_MAX_DELAY, maxNacks: 0 });
      this.audioBuffers.set(ssrc, buffer);
    }
    buffer.push({ ...packet.header, marker: true }, packet.payload, this.now());
    this.drainAudio(ssrc);
  }

  drainAudio(ssrc) {
    const buffer = this.audioBuffers.get(ssrc);
    const userId = this.audioUsers.get(ssrc);
    if (!buffer || !userId) return;
    const { frames, lost } = buffer.poll(this.now());
    this.stats.audioPacketsLost += lost;
    for (const { timestamp, payloads } of frames) {
      const packet = this.dave ? this.dave.decrypt(this.davey.MediaType.AUDIO, payloads[0], userId) : payloads[0];
      if (!packet) {
        this.stats.audioPacketsUndecryptable++;
        continue;
      }
      this.emit('audio', { userId, packet, timestamp });
    }
  }

  /**
   * Asks for lost packets of a video SSRC with one or more Generic NACKs.
   * @param {number} ssrc The primary video SSRC
   * @param {number[]} sequences The lost sequence numbers
   */
  sendNack(ssrc, sequences) {
    for (let offset = 0; offset < sequences.length; offset += MAX_NACK_BATCH) {
      const batch = sequences.slice(offset, offset + MAX_NACK_BATCH);
      this.sendUdp(this.crypto.encryptRtcp(genericNack(this.audioSsrc, ssrc, batch)));
      this.stats.nacksSent++;
      this.stats.packetsRequested += batch.length;
    }
  }

  /**
   * Asks the sender of a video SSRC for a keyframe, at most once a second.
   * @param {number} ssrc The video SSRC
   */
  requestKeyframe(ssrc) {
    const now = this.now();
    if (!this.crypto || now - (this.keyframeRequests.get(ssrc) ?? -Infinity) < KEYFRAME_REQUEST_INTERVAL) return;
    this.keyframeRequests.set(ssrc, now);
    this.sendUdp(this.crypto.encryptRtcp(pictureLossIndication(this.audioSsrc, ssrc)));
    this.stats.keyframeRequests++;
  }

  onDestroy() {
    clearInterval(this.receivePoll);
  }
}

module.exports = { ViewerMediaConnection };
