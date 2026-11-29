'use strict';

const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const EventEmitter = require('node:events');
const { isIPv4 } = require('node:net');
const { clearInterval, clearTimeout, setInterval, setTimeout } = require('node:timers');
const { DaveSession, loadDavey } = require('./Dave');
const { DEFAULT_VIEWER_CODECS, OPUS_PAYLOAD_TYPE, VideoCodecs, codecList } = require('./Codecs');
const { JitterBuffer } = require('./JitterBuffer');
const {
  RtpCrypto,
  genericNack,
  isRtcp,
  parseGenericNack,
  parseReportBlocks,
  parseRtcp,
  pictureLossIndication,
  rtpHeader,
  senderReport,
} = require('./Rtp');

const VoiceOpcodes = {
  Identify: 0,
  SelectProtocol: 1,
  Ready: 2,
  Heartbeat: 3,
  SessionDescription: 4,
  Speaking: 5,
  Hello: 8,
  ClientsConnect: 11,
  Video: 12,
  ClientDisconnect: 13,
  SessionUpdate: 14,
  MediaSinkWants: 15,
  DavePrepareTransition: 21,
  DaveExecuteTransition: 22,
  DaveTransitionReady: 23,
  DavePrepareEpoch: 24,
  DaveMlsExternalSender: 25,
  DaveMlsKeyPackage: 26,
  DaveMlsProposals: 27,
  DaveMlsCommitWelcome: 28,
  DaveMlsAnnounceCommitTransition: 29,
  DaveMlsWelcome: 30,
  DaveMlsInvalidCommitWelcome: 31,
};

const ENCRYPTION_MODE = 'aead_aes256_gcm_rtpsize';
const VIDEO_CLOCK_RATE = 90_000;
const AUDIO_CLOCK_RATE = 48_000;
// How long a viewer waits for a missing audio packet before going on without it (audio is never asked for again).
const AUDIO_MAX_DELAY = 100;
const KEEP_ALIVE_INTERVAL = 5_000;
const SENDER_REPORT_INTERVAL = 5_000;
const KEYFRAME_REQUEST_INTERVAL = 1_000;
// Sent packets kept for retransmission: about two seconds of a few Mbps stream.
const HISTORY_SIZE = 2048;
// How often a viewer checks its jitter buffers for frames that waited too long and packets to ask for again.
const RECEIVE_POLL_INTERVAL = 20;
// The shortest time between two retransmissions of one packet.
const RETRANSMIT_INTERVAL = 20;
const DISCOVERY_TIMEOUT = 10_000;
const SpeakingFlags = { None: 0, Soundshare: 1 << 1 };
// What the official client offers on a stream connection: one screen layer at full quality.
const STREAM_LAYERS = [{ type: 'screen', rid: '100', quality: 100 }];
/**
 * A media connection to one RTC server: its voice gateway WebSocket, the UDP transport and the end-to-end encrypted
 * (DAVE) group. The owner of a stream sends video frames over it in one codec, and Opus stream audio; a viewer
 * receives them, the video in any codec it accepts.
 * @private
 */
class MediaConnection extends EventEmitter {
  /**
   * @param {Object} options The connection options
   * @param {string} options.endpoint The RTC server host
   * @param {string} options.token The RTC server token
   * @param {string} options.serverId The RTC server id
   * @param {string} options.sessionId The voice session id
   * @param {string} options.userId The client user's id
   * @param {string} options.daveGroupId The id of the DAVE (MLS) group
   * @param {'owner'|'viewer'} options.role Whether this connection sends or receives the stream
   * @param {Object} [options.video] For the owner: `width`, `height`, `fps`, `maxBitrate` and `codec`
   * @param {string[]} [options.codecs] For a viewer: the codecs it accepts, most wanted first
   * @param {Object} [options.davey] The `@snazzah/davey` module
   */
  constructor(options) {
    super();
    this.options = options;
    this.davey = options.davey ?? loadDavey();
    this.ws = null;
    this.udp = null;
    this.remote = null;
    this.sequenceAck = -1;
    this.heartbeat = null;
    this.keepAlive = null;
    this.keepAliveCounter = 0;
    this.senderReports = null;
    this.pendingDiscovery = null;
    this.ready = false;
    this.audioSsrc = 0;
    this.videoSsrc = 0;
    this.rtxSsrc = 0;
    this.layer = null;
    this.crypto = null;
    this.dave = null;
    this.description = null;
    this.connectedClients = new Set();
    this.videoUsers = new Map();
    this.jitterBuffers = new Map();
    // Stream audio (viewer): audio SSRC -> user id, from op 12 and op 5, and a jitter buffer per SSRC.
    this.audioUsers = new Map();
    this.audioBuffers = new Map();
    // RTX SSRC -> primary video SSRC, from the server's Video payloads.
    this.rtxPrimaries = new Map();
    // Recently sent video packets (owner), by sequence number, for retransmission.
    this.history = new Map();
    this.rtxSequence = crypto.randomInt(0, 2 ** 16);
    // The owner sends one codec; a viewer takes any codec it accepts, told apart by payload type.
    this.codec = VideoCodecs[options.video?.codec ?? 'H264'];
    this.acceptedCodecs = options.codecs ?? DEFAULT_VIEWER_CODECS;
    this.payloadCodecs = new Map(
      this.acceptedCodecs.flatMap(name => [
        [VideoCodecs[name].payloadType, { codec: VideoCodecs[name], repair: false }],
        [VideoCodecs[name].rtxPayloadType, { codec: VideoCodecs[name], repair: true }],
      ]),
    );
    this.pictureId = crypto.randomInt(0, 0x8000);
    this.receivePoll = null;
    // SSRCs whose next frame must be a keyframe: at the start, and after a lost or undecryptable frame.
    this.awaitingKeyframe = new Set();
    this.keyframeRequests = new Map();
    this.sequence = crypto.randomInt(0, 2 ** 16);
    this.packetCount = 0;
    this.octetCount = 0;
    this.lastFrame = null;
    this.audioSequence = crypto.randomInt(0, 2 ** 16);
    this.audioPacketCount = 0;
    this.audioOctetCount = 0;
    this.lastAudio = null;
    this.closed = false;
    this.stats = {
      framesSent: 0,
      framesEncrypted: 0,
      layoutFallbacks: 0,
      packetsReceived: 0,
      framesReceived: 0,
      framesLost: 0,
      framesUndecryptable: 0,
      framesSkipped: 0,
      framesHeld: 0,
      framesInvalid: 0,
      packetsIgnored: 0,
      audioPacketsSent: 0,
      audioPacketsHeld: 0,
      audioPacketsReceived: 0,
      audioPacketsLost: 0,
      audioPacketsUndecryptable: 0,
      keyframeRequests: 0,
      nacksSent: 0,
      packetsRequested: 0,
      rtxReceived: 0,
      rtxRecovered: 0,
      rtxPadding: 0,
      packetsLate: 0,
      nacksReceived: 0,
      packetsNacked: 0,
      rtxSent: 0,
      rtxMissed: 0,
      keyframeRequestsReceived: 0,
      fractionLost: 0,
      jitter: 0,
    };
  }

  /**
   * Opens the voice gateway WebSocket.
   */
  connect() {
    const ws = new WebSocket(`wss://${this.options.endpoint}/?v=8`);
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('open', () => this.identify());
    ws.addEventListener('message', event => this.onMessage(event.data));
    ws.addEventListener('close', event => this.onClose(event.code));
    // A close event always follows an error.
    ws.addEventListener('error', () => {});
    this.ws = ws;
  }

  send(op, data) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ op, d: data }));
  }

  sendBinary(op, payload) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(Buffer.concat([Buffer.from([op]), payload]));
  }

  identify() {
    this.send(VoiceOpcodes.Identify, {
      server_id: this.options.serverId,
      user_id: this.options.userId,
      session_id: this.options.sessionId,
      token: this.options.token,
      video: true,
      streams: STREAM_LAYERS,
      max_dave_protocol_version: this.davey.DAVE_PROTOCOL_VERSION,
    });
  }

  onMessage(data) {
    if (typeof data === 'string') {
      let packet;
      try {
        packet = JSON.parse(data);
      } catch {
        return;
      }
      if (typeof packet.seq === 'number') this.sequenceAck = packet.seq;
      this.onPacket(packet);
      return;
    }
    const buffer = Buffer.from(data);
    if (buffer.length < 3) return;
    this.sequenceAck = buffer.readUInt16BE(0);
    this.onBinary(buffer.readUInt8(2), buffer.subarray(3));
  }

  onPacket({ op, d: data }) {
    switch (op) {
      case VoiceOpcodes.Hello:
        clearInterval(this.heartbeat);
        this.heartbeat = setInterval(
          () => this.send(VoiceOpcodes.Heartbeat, { t: Date.now(), seq_ack: this.sequenceAck }),
          data.heartbeat_interval,
        ).unref();
        break;
      case VoiceOpcodes.Ready:
        this.onReady(data);
        break;
      case VoiceOpcodes.SessionDescription:
        this.onSessionDescription(data);
        break;
      case VoiceOpcodes.ClientsConnect:
        for (const id of data.user_ids ?? []) this.connectedClients.add(id);
        break;
      case VoiceOpcodes.ClientDisconnect:
        this.connectedClients.delete(data.user_id);
        for (const [ssrc, id] of this.videoUsers) if (id === data.user_id) this.forgetVideo(ssrc);
        for (const [ssrc, id] of this.audioUsers) if (id === data.user_id) this.forgetAudio(ssrc);
        break;
      case VoiceOpcodes.Speaking:
        // Another user's audio SSRC: the stream's owner announces it as sound share.
        if (data.ssrc && data.user_id && data.user_id !== this.options.userId) this.addAudio(data.ssrc, data.user_id);
        break;
      case VoiceOpcodes.Video:
        this.onVideo(data);
        break;
      case VoiceOpcodes.DavePrepareTransition:
        if (this.dave?.prepareTransition(data)) {
          this.send(VoiceOpcodes.DaveTransitionReady, { transition_id: data.transition_id });
        }
        if (data.transition_id === 0) this.emit('transitioned', 0);
        break;
      case VoiceOpcodes.DaveExecuteTransition:
        if (this.dave?.executeTransition(data.transition_id)) this.emit('transitioned', data.transition_id);
        break;
      case VoiceOpcodes.DavePrepareEpoch:
        this.dave?.prepareEpoch(data);
        break;
      default:
    }
  }

  onBinary(op, payload) {
    if (!this.dave) return;
    switch (op) {
      case VoiceOpcodes.DaveMlsExternalSender:
        this.dave.setExternalSender(payload);
        break;
      case VoiceOpcodes.DaveMlsProposals: {
        const reply = this.dave.processProposals(payload, this.connectedClients);
        if (reply) this.sendBinary(VoiceOpcodes.DaveMlsCommitWelcome, reply);
        break;
      }
      case VoiceOpcodes.DaveMlsAnnounceCommitTransition:
      case VoiceOpcodes.DaveMlsWelcome: {
        const { transitionId, success } =
          op === VoiceOpcodes.DaveMlsWelcome ? this.dave.processWelcome(payload) : this.dave.processCommit(payload);
        if (!success) break;
        if (transitionId === 0) this.emit('transitioned', 0);
        else this.send(VoiceOpcodes.DaveTransitionReady, { transition_id: transitionId });
        break;
      }
      default:
    }
  }

  onReady({ ssrc, ip, port, modes, streams }) {
    if (!modes?.includes(ENCRYPTION_MODE)) {
      this.fail(new Error(`The RTC server offers no supported encryption mode (needs ${ENCRYPTION_MODE}).`));
      return;
    }
    this.audioSsrc = ssrc;
    this.layer = streams?.[0] ?? null;
    this.videoSsrc = this.layer?.ssrc ?? 0;
    this.rtxSsrc = this.layer?.rtx_ssrc ?? (this.videoSsrc ? this.videoSsrc + 1 : 0);
    this.remote = { ip, port };
    const udp = dgram.createSocket('udp4');
    udp.on('message', message => this.onUdp(message));
    udp.on('error', error => this.emit('error', error));
    this.udp = udp;
    this.keepAlive = setInterval(() => this.sendKeepAlive(), KEEP_ALIVE_INTERVAL).unref();
    this.discoverAddress(ssrc).then(
      local =>
        this.send(VoiceOpcodes.SelectProtocol, {
          protocol: 'udp',
          data: { address: local.ip, port: local.port, mode: ENCRYPTION_MODE },
          codecs:
            this.options.role === 'owner' ? codecList([this.codec.name], true) : codecList(this.acceptedCodecs, false),
          rtc_connection_id: crypto.randomUUID(),
        }),
      error => this.fail(error),
    );
  }

  discoverAddress(ssrc) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDiscovery = null;
        reject(new Error('The RTC server did not answer IP discovery.'));
      }, DISCOVERY_TIMEOUT).unref();
      this.pendingDiscovery = { resolve, reject, timer };
      const request = Buffer.alloc(74);
      request.writeUInt16BE(1, 0);
      request.writeUInt16BE(70, 2);
      request.writeUInt32BE(ssrc, 4);
      this.sendUdp(request);
    });
  }

  onSessionDescription(data) {
    if (this.ready) return;
    this.crypto = new RtpCrypto(data.secret_key);
    this.description = {
      videoCodec: data.video_codec ?? null,
      audioCodec: data.audio_codec ?? null,
      daveProtocolVersion: data.dave_protocol_version ?? 0,
    };
    if (this.description.daveProtocolVersion > 0) {
      const dave = new DaveSession(
        this.davey,
        this.description.daveProtocolVersion,
        this.options.userId,
        this.options.daveGroupId,
      );
      dave.on('keyPackage', keyPackage => this.sendBinary(VoiceOpcodes.DaveMlsKeyPackage, keyPackage));
      dave.on('invalidateTransition', transitionId =>
        this.send(VoiceOpcodes.DaveMlsInvalidCommitWelcome, { transition_id: transitionId }),
      );
      this.dave = dave;
      dave.reinit();
    }
    if (this.options.role === 'owner') {
      // Announce the audio SSRC (as stream audio) and the video layer before sending any media.
      this.send(VoiceOpcodes.Speaking, { speaking: SpeakingFlags.Soundshare, delay: 0, ssrc: this.audioSsrc });
      const { width, height, fps, maxBitrate } = this.options.video;
      this.send(VoiceOpcodes.Video, {
        audio_ssrc: this.audioSsrc,
        video_ssrc: this.videoSsrc,
        rtx_ssrc: this.rtxSsrc,
        streams: [
          {
            type: this.layer?.type ?? 'video',
            rid: this.layer?.rid ?? '100',
            ssrc: this.videoSsrc,
            rtx_ssrc: this.rtxSsrc,
            active: true,
            quality: 100,
            max_bitrate: maxBitrate,
            max_framerate: fps,
            max_resolution: { type: 'fixed', width, height },
          },
        ],
      });
      this.senderReports = setInterval(() => this.sendSenderReport(), SENDER_REPORT_INTERVAL).unref();
    } else {
      // A viewer sends no media: announce nothing, then ask for the streams.
      this.send(VoiceOpcodes.Speaking, { speaking: SpeakingFlags.None, delay: 0, ssrc: this.audioSsrc });
      this.send(VoiceOpcodes.Video, { audio_ssrc: this.audioSsrc, video_ssrc: 0, rtx_ssrc: 0, streams: [] });
      this.sendWants();
      this.receivePoll = setInterval(() => {
        for (const ssrc of this.jitterBuffers.keys()) this.drain(ssrc);
        for (const ssrc of this.audioBuffers.keys()) this.drainAudio(ssrc);
      }, RECEIVE_POLL_INTERVAL).unref();
    }
    this.ready = true;
    this.emit('ready', this.description);
  }

  onVideo(data) {
    if (!data.user_id || data.user_id === this.options.userId) return;
    const layers = data.streams?.filter(layer => layer.ssrc && layer.active !== false) ?? [];
    // Without an rtx_ssrc on a negotiated video stream, retransmissions use the next SSRC.
    const videos = layers.length
      ? layers.map(layer => ({ ssrc: layer.ssrc, rtx: layer.rtx_ssrc ?? layer.ssrc + 1 }))
      : data.video_ssrc
        ? [{ ssrc: data.video_ssrc, rtx: data.video_ssrc + 1 }]
        : [];
    const ssrcs = videos.map(video => video.ssrc);
    for (const [ssrc, id] of this.videoUsers) if (id === data.user_id && !ssrcs.includes(ssrc)) this.forgetVideo(ssrc);
    for (const { ssrc, rtx } of videos) {
      this.videoUsers.set(ssrc, data.user_id);
      this.rtxPrimaries.set(rtx, ssrc);
    }
    if (data.audio_ssrc) this.addAudio(data.audio_ssrc, data.user_id);
    this.emit('video', { userId: data.user_id, ssrcs });
    if (this.options.role === 'viewer' && this.ready) this.sendWants();
  }

  forgetVideo(ssrc) {
    this.videoUsers.delete(ssrc);
    this.jitterBuffers.delete(ssrc);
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

  sendWants() {
    const wants = { any: 100 };
    for (const ssrc of this.videoUsers.keys()) wants[ssrc] = 100;
    this.send(VoiceOpcodes.MediaSinkWants, wants);
  }

  onUdp(message) {
    if (this.pendingDiscovery && message.length >= 74 && message.readUInt16BE(0) === 2) {
      const { resolve, reject, timer } = this.pendingDiscovery;
      this.pendingDiscovery = null;
      clearTimeout(timer);
      const ip = message.subarray(8, message.indexOf(0, 8)).toString('utf8');
      if (isIPv4(ip)) resolve({ ip, port: message.readUInt16BE(message.length - 2) });
      else reject(new Error('The RTC server sent a malformed IP discovery answer.'));
      return;
    }
    if (!this.crypto || message.length < 12) return;
    if (isRtcp(message)) {
      if (this.options.role === 'owner') this.onRtcp(message);
      return;
    }
    if (this.options.role === 'viewer') this.onMedia(message);
  }

  now() {
    return Date.now();
  }

  /**
   * Handles RTCP from the server (owner): retransmits what a Generic NACK asks for, counts keyframe requests, and
   * keeps the latest loss and jitter of the video.
   * @param {Buffer} message The encrypted RTCP
   */
  onRtcp(message) {
    const plain = this.crypto.decryptRtcp(message);
    if (!plain) return;
    for (const rtcp of parseRtcp(plain)) {
      if (rtcp.type === 205 && rtcp.count === 1) {
        const { mediaSsrc, sequences } = parseGenericNack(rtcp.packet);
        if (mediaSsrc !== this.videoSsrc) continue;
        this.stats.nacksReceived++;
        this.stats.packetsNacked += sequences.length;
        for (const sequence of sequences) this.retransmit(sequence);
      } else if (rtcp.type === 206 && (rtcp.count === 1 || rtcp.count === 4)) {
        // PLI names the video SSRC in its header, FIR in its first entry.
        const offset = rtcp.count === 1 ? 8 : 12;
        if (rtcp.packet.length < offset + 4 || rtcp.packet.readUInt32BE(offset) !== this.videoSsrc) continue;
        this.stats.keyframeRequestsReceived++;
        this.emit('keyframeRequest');
      } else if (rtcp.type === 200 || rtcp.type === 201) {
        for (const block of parseReportBlocks(rtcp)) {
          if (block.ssrc !== this.videoSsrc) continue;
          this.stats.fractionLost = block.fractionLost;
          this.stats.jitter = block.jitter;
        }
      }
    }
  }

  /**
   * Resends a recently sent video packet as RTX: on the RTX SSRC and payload type, with the original sequence
   * number in front of the original payload.
   * @param {number} sequence The sequence number to resend
   */
  retransmit(sequence) {
    const sent = this.history.get(sequence);
    if (!sent) {
      this.stats.rtxMissed++;
      return;
    }
    const now = this.now();
    if (now - sent.resentAt < RETRANSMIT_INTERVAL) return;
    sent.resentAt = now;
    const header = rtpHeader({
      payloadType: this.codec.rtxPayloadType,
      sequence: this.rtxSequence,
      timestamp: sent.timestamp,
      ssrc: this.rtxSsrc,
      marker: sent.marker,
    });
    this.rtxSequence = (this.rtxSequence + 1) & 0xffff;
    const original = Buffer.alloc(2);
    original.writeUInt16BE(sequence, 0);
    this.sendUdp(this.crypto.encryptRtp(header, Buffer.concat([original, sent.payload])));
    this.stats.rtxSent++;
  }

  /**
   * Handles a media packet (viewer): stream audio goes to its own jitter buffer; video is unwrapped from RTX, then
   * feeds the SSRC's jitter buffer.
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
      buffer = new JitterBuffer({ isFrameStart: entry.codec.isFrameStart });
      buffer.codec = entry.codec;
      this.jitterBuffers.set(primary, buffer);
      this.awaitingKeyframe.add(primary);
      // A viewer that joins a running stream only gets a keyframe by asking for one.
      this.requestKeyframe(primary);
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
    }
    if (nack.length) this.sendNack(ssrc, nack);
    let recovered = 0;
    let late = 0;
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
      this.requestKeyframe(ssrc);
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
   * Handles a stream audio packet (viewer). Each Opus packet is a frame of its own; a lost one is skipped after a
   * short wait and never asked for again.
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
      buffer = new JitterBuffer({ isFrameStart: () => true, maxDelay: AUDIO_MAX_DELAY });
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
   * Asks for lost packets of a video SSRC with a Generic NACK.
   * @param {number} ssrc The primary video SSRC
   * @param {number[]} sequences The lost sequence numbers
   */
  sendNack(ssrc, sequences) {
    this.sendUdp(this.crypto.encryptRtcp(genericNack(this.audioSsrc, ssrc, sequences)));
    this.stats.nacksSent++;
    this.stats.packetsRequested += sequences.length;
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

  /**
   * Sends one video frame (owner only).
   * @param {Object} frame The frame: `units` (its NAL units) for H264 and H265, `data` for the other codecs, and
   * `keyframe`
   * @param {number} timestamp The RTP timestamp, on the 90 kHz video clock
   * @returns {boolean} Whether the frame was sent
   */
  sendFrame(frame, timestamp) {
    if (!this.ready || this.closed || this.options.role !== 'owner') return false;
    // Never send video in the clear on an end-to-end encrypted stream: hold it until the group is ready.
    if (this.dave && this.dave.protocolVersion > 0 && !this.dave.ready) {
      this.stats.framesHeld++;
      return false;
    }
    const plain = this.codec.plain(frame);
    let wire = plain;
    if (this.dave?.ready) {
      wire = this.dave.encrypt(this.davey.MediaType.VIDEO, this.davey.Codec[this.codec.name], plain);
      this.stats.framesEncrypted++;
    }
    const { width, height } = this.options.video;
    const payloads = this.codec.packetize(wire, frame, {
      pictureId: this.pictureId,
      width,
      height,
      onLayoutFallback: () => this.stats.layoutFallbacks++,
    });
    // Nothing to send: an empty frame, or AV1 that is not a sequence of OBUs.
    if (!payloads.length) {
      this.stats.framesInvalid++;
      return false;
    }
    this.pictureId = (this.pictureId + 1) & 0x7fff;
    for (const [index, payload] of payloads.entries()) {
      const marker = index === payloads.length - 1;
      const header = rtpHeader({
        payloadType: this.codec.payloadType,
        sequence: this.sequence,
        timestamp,
        ssrc: this.videoSsrc,
        marker,
      });
      this.history.set(this.sequence, { payload, timestamp, marker, resentAt: -Infinity });
      if (this.history.size > HISTORY_SIZE) this.history.delete(this.history.keys().next().value);
      this.sequence = (this.sequence + 1) & 0xffff;
      this.sendUdp(this.crypto.encryptRtp(header, payload));
      this.packetCount++;
      this.octetCount += payload.length;
    }
    this.stats.framesSent++;
    this.lastFrame = { timestamp, time: Date.now() };
    return true;
  }

  /**
   * Sends one Opus packet of stream audio (owner only).
   * @param {Buffer} packet The packet
   * @param {number} timestamp The RTP timestamp, on the 48 kHz Opus clock
   * @param {boolean} [marker=false] Whether it starts a talkspurt: the first packet, or the first after a gap
   * @returns {boolean} Whether the packet was sent
   */
  sendAudio(packet, timestamp, marker = false) {
    if (!this.ready || this.closed || this.options.role !== 'owner') return false;
    // As with video: never in the clear on an end-to-end encrypted stream.
    if (this.dave && this.dave.protocolVersion > 0 && !this.dave.ready) {
      this.stats.audioPacketsHeld++;
      return false;
    }
    const payload = this.dave ? this.dave.encrypt(this.davey.MediaType.AUDIO, this.davey.Codec.OPUS, packet) : packet;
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
      [this.videoSsrc, this.lastFrame, VIDEO_CLOCK_RATE, this.packetCount, this.octetCount],
      [this.audioSsrc, this.lastAudio, AUDIO_CLOCK_RATE, this.audioPacketCount, this.audioOctetCount],
    ];
    for (const [ssrc, last, clockRate, packetCount, octetCount] of sources) {
      if (!last) continue;
      const elapsed = Math.round(((now - last.time) * clockRate) / 1000);
      const report = senderReport({ ssrc, rtpTimestamp: last.timestamp + elapsed, packetCount, octetCount, now });
      this.sendUdp(this.crypto.encryptRtcp(report));
    }
  }

  sendKeepAlive() {
    const packet = Buffer.alloc(8);
    packet.writeUInt32LE(this.keepAliveCounter, 0);
    this.keepAliveCounter = (this.keepAliveCounter + 1) >>> 0;
    this.sendUdp(packet);
  }

  sendUdp(packet) {
    if (this.udp && this.remote && !this.closed) this.udp.send(packet, this.remote.port, this.remote.ip);
  }

  fail(error) {
    this.emit('error', error);
    this.destroy();
  }

  onClose(code) {
    this.destroy(code);
  }

  /**
   * Closes the connection.
   * @param {number} [code] The WebSocket close code, when the server closed it
   */
  destroy(code = null) {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    clearInterval(this.heartbeat);
    clearInterval(this.keepAlive);
    clearInterval(this.senderReports);
    clearInterval(this.receivePoll);
    if (this.pendingDiscovery) clearTimeout(this.pendingDiscovery.timer);
    try {
      if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close(1000);
    } catch {
      // Already closing.
    }
    try {
      this.udp?.close();
    } catch {
      // Already closed.
    }
    this.dave?.destroy();
    this.emit('close', code);
  }
}

module.exports = { AUDIO_CLOCK_RATE, MediaConnection, VIDEO_CLOCK_RATE, VoiceOpcodes };
