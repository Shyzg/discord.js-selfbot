'use strict';

const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const EventEmitter = require('node:events');
const { isIPv4 } = require('node:net');
const timers = require('node:timers');
const { DaveSession, loadDavey } = require('./Dave');
const { RtpCrypto, isRtcp } = require('./Rtp');
const { buildWebSocketHeaders } = require('../../../util/UserProperties');
const { isNativeWebSocket } = require('../../../util/UserTransport');

const VoiceOpcodes = {
  Identify: 0,
  SelectProtocol: 1,
  Ready: 2,
  Heartbeat: 3,
  SessionDescription: 4,
  Speaking: 5,
  HeartbeatAck: 6,
  Hello: 8,
  ClientsConnect: 11,
  Video: 12,
  ClientDisconnect: 13,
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
const KEEP_ALIVE_INTERVAL = 5_000;
const DISCOVERY_TIMEOUT = 10_000;
const MAX_MISSED_HEARTBEATS = 2;
const SpeakingFlags = { None: 0, Soundshare: 1 << 1 };

/**
 * Shared transport for a stream media connection: voice gateway WebSocket, UDP socket, IP discovery, heartbeats, and
 * the end-to-end encrypted (DAVE) group. Role-specific sending and receiving live in {@link OwnerMediaConnection} and
 * {@link ViewerMediaConnection}.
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
   * @param {Object} [options.video] For the owner: `width`, `height`, `fps`, `maxBitrate`, `codec`, and `layers`
   * @param {string[]} [options.codecs] For a viewer: the codecs it accepts, most wanted first
   * @param {number} [options.quality=100] For a viewer: the layer to take, the best at or below this quality
   * @param {Object} [options.davey] The `@snazzah/davey` module
   */
  constructor(options) {
    super();
    if (new.target === MediaConnection) {
      const { OwnerMediaConnection } = require('./MediaSender');
      const { ViewerMediaConnection } = require('./MediaReceiver');
      return options.role === 'owner' ? new OwnerMediaConnection(options) : new ViewerMediaConnection(options);
    }
    this.options = options;
    this.davey = options.davey ?? loadDavey();
    this.ws = null;
    this.udp = null;
    this.remote = null;
    this.sequenceAck = -1;
    this.heartbeat = null;
    this.missedHeartbeats = 0;
    this.keepAlive = null;
    this.keepAliveCounter = 0;
    this.pendingDiscovery = null;
    this.ready = false;
    this.audioSsrc = 0;
    this.crypto = null;
    this.dave = null;
    this.pendingExternalSender = null;
    this.description = null;
    this.connectedClients = new Set();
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
      framesUnwanted: 0,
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
    const url = `wss://${this.options.endpoint}/?v=8`;
    const client = this.options.client;
    const useSessionWs = isNativeWebSocket() && client?._userTransport && !client._hasCustomMakeRequest;
    const ws = useSessionWs
      ? client._createGatewayWebSocket(url)
      : new WebSocket(url, {
          headers: client?._getWebSocketHeaders?.({ includeCookies: true }) ?? buildWebSocketHeaders(),
        });
    ws.binaryType = 'arraybuffer';
    ws.addEventListener('open', () => {
      if (!this.closed) this.identify();
    });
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
      streams: this.identifyStreams(),
      max_dave_protocol_version: this.davey.DAVE_PROTOCOL_VERSION,
    });
  }

  onMessage(data) {
    if (this.closed) return;
    if (typeof data === 'string') {
      let packet;
      try {
        packet = JSON.parse(data);
      } catch {
        return;
      }
      if (!packet || typeof packet !== 'object') return;
      if (typeof packet.seq === 'number') this.sequenceAck = packet.seq;
      try {
        this.onPacket(packet);
      } catch (error) {
        this.fail(error);
      }
      return;
    }
    const buffer = Buffer.from(data);
    if (buffer.length < 3) return;
    this.sequenceAck = buffer.readUInt16BE(0);
    try {
      this.onBinary(buffer.readUInt8(2), buffer.subarray(3));
    } catch (error) {
      this.fail(error);
    }
  }

  onPacket({ op, d: data }) {
    switch (op) {
      case VoiceOpcodes.Hello:
        if (
          !data ||
          typeof data !== 'object' ||
          typeof data.heartbeat_interval !== 'number' ||
          !Number.isFinite(data.heartbeat_interval) ||
          data.heartbeat_interval <= 0
        ) {
          this.fail(new Error('The RTC server sent an invalid Hello payload.'));
          return;
        }
        timers.clearInterval(this.heartbeat);
        this.missedHeartbeats = 0;
        this.heartbeat = timers
          .setInterval(() => {
            if (this.missedHeartbeats >= MAX_MISSED_HEARTBEATS) {
              this.destroy(4000);
              return;
            }
            this.missedHeartbeats++;
            this.send(VoiceOpcodes.Heartbeat, { t: Date.now(), seq_ack: this.sequenceAck });
          }, data.heartbeat_interval)
          .unref();
        break;
      case VoiceOpcodes.HeartbeatAck:
        this.missedHeartbeats = 0;
        break;
      case VoiceOpcodes.Ready:
        this.onReady(data);
        break;
      case VoiceOpcodes.SessionDescription:
        this.onSessionDescription(data);
        break;
      case VoiceOpcodes.ClientsConnect:
        if (!data || typeof data !== 'object') break;
        for (const id of data.user_ids ?? []) this.connectedClients.add(id);
        break;
      case VoiceOpcodes.ClientDisconnect:
        if (!data || typeof data !== 'object') break;
        this.connectedClients.delete(data.user_id);
        this.onClientDisconnect(data.user_id);
        break;
      case VoiceOpcodes.Speaking:
        if (!data || typeof data !== 'object') break;
        this.onSpeaking(data);
        break;
      case VoiceOpcodes.Video:
        if (!data || typeof data !== 'object') break;
        this.onVideo(data);
        break;
      case VoiceOpcodes.MediaSinkWants:
        if (!data || typeof data !== 'object') break;
        this.onMediaSinkWants(data);
        break;
      case VoiceOpcodes.DavePrepareTransition:
        if (!data || typeof data !== 'object') break;
        if (this.dave?.prepareTransition(data)) {
          this.send(VoiceOpcodes.DaveTransitionReady, { transition_id: data.transition_id });
        }
        if (data.transition_id === 0) this.markTransitioned(0);
        break;
      case VoiceOpcodes.DaveExecuteTransition:
        if (!data || typeof data !== 'object') break;
        if (this.dave?.executeTransition(data.transition_id)) this.markTransitioned(data.transition_id);
        break;
      case VoiceOpcodes.DavePrepareEpoch:
        if (!data || typeof data !== 'object') break;
        this.dave?.prepareEpoch(data);
        break;
      default:
    }
  }

  markTransitioned(transitionId) {
    this.onDaveTransitioned();
    this.emit('transitioned', transitionId);
  }

  onBinary(op, payload) {
    if (!this.dave) {
      if (op === VoiceOpcodes.DaveMlsExternalSender) this.pendingExternalSender = payload;
      return;
    }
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
        if (transitionId === 0) this.markTransitioned(0);
        else this.send(VoiceOpcodes.DaveTransitionReady, { transition_id: transitionId });
        break;
      }
      default:
    }
  }

  onReady(data) {
    if (this.udp) return;
    if (!data || typeof data !== 'object') {
      this.fail(new Error('The RTC server sent an invalid Ready payload.'));
      return;
    }
    const { ssrc, ip, port, modes, streams } = data;
    if (!modes?.includes(ENCRYPTION_MODE)) {
      this.fail(new Error(`The RTC server offers no supported encryption mode (needs ${ENCRYPTION_MODE}).`));
      return;
    }
    if (typeof ip !== 'string' || !ip || !Number.isInteger(port) || port <= 0 || port > 0xffff) {
      this.fail(new Error('The RTC server sent an invalid UDP endpoint.'));
      return;
    }
    this.audioSsrc = ssrc;
    this.assignLayers(streams ?? []);
    this.remote = { ip, port };
    const udp = dgram.createSocket('udp4');
    udp.on('message', (message, rinfo) => this.onUdp(message, rinfo));
    udp.on('error', error => {
      if (this.listenerCount('error')) this.emit('error', error);
    });
    this.udp = udp;
    this.keepAlive = timers.setInterval(() => this.sendKeepAlive(), KEEP_ALIVE_INTERVAL).unref();
    this.discoverAddress(ssrc).then(
      local => {
        if (this.closed) return;
        this.send(VoiceOpcodes.SelectProtocol, {
          protocol: 'udp',
          data: { address: local.ip, port: local.port, mode: ENCRYPTION_MODE },
          codecs: this.selectCodecs(),
          rtc_connection_id: crypto.randomUUID(),
        });
      },
      error => {
        if (!this.closed) this.fail(error);
      },
    );
  }

  discoverAddress(ssrc) {
    return new Promise((resolve, reject) => {
      const timer = timers
        .setTimeout(() => {
          this.pendingDiscovery = null;
          reject(new Error('The RTC server did not answer IP discovery.'));
        }, DISCOVERY_TIMEOUT)
        .unref();
      this.pendingDiscovery = { resolve, reject, timer, ssrc: ssrc >>> 0 };
      const request = Buffer.alloc(74);
      request.writeUInt16BE(1, 0);
      request.writeUInt16BE(70, 2);
      request.writeUInt32BE(ssrc >>> 0, 4);
      this.sendUdp(request);
    });
  }

  onSessionDescription(data) {
    if (this.ready) return;
    const key = data?.secret_key;
    if ((!Array.isArray(key) && !(key instanceof Uint8Array)) || key.length !== 32) {
      this.fail(new Error('The RTC server sent an invalid session secret key.'));
      return;
    }
    this.crypto = new RtpCrypto(key);
    this.description = {
      videoCodec: data.video_codec ?? null,
      audioCodec: data.audio_codec ?? null,
      daveProtocolVersion: data.dave_protocol_version ?? 0,
    };
    // Always construct DaveSession so a stream that starts at version 0 can upgrade via DavePrepareEpoch later.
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
    dave.on('error', error => {
      if (this.listenerCount('error')) this.emit('error', error);
    });
    this.dave = dave;
    if (this.pendingExternalSender) {
      dave.setExternalSender(this.pendingExternalSender);
      this.pendingExternalSender = null;
    }
    if (this.description.daveProtocolVersion > 0) dave.reinit();
    this.onReadySession();
    this.ready = true;
    this.emit('ready', this.description);
  }

  onUdp(message, rinfo = null) {
    if (this.closed) return;
    if (this.pendingDiscovery && message.length >= 74 && message.readUInt16BE(0) === 2) {
      if (rinfo && this.remote && (rinfo.address !== this.remote.ip || rinfo.port !== this.remote.port)) return;
      if (message.readUInt32BE(4) !== this.pendingDiscovery.ssrc) return;
      const { resolve, reject, timer } = this.pendingDiscovery;
      this.pendingDiscovery = null;
      timers.clearTimeout(timer);
      const nul = message.indexOf(0, 8);
      const ipEnd = nul >= 8 && nul <= 72 ? nul : 72;
      const ip = message.subarray(8, ipEnd).toString('utf8');
      if (isIPv4(ip)) resolve({ ip, port: message.readUInt16BE(72) });
      else reject(new Error('The RTC server sent a malformed IP discovery answer.'));
      return;
    }
    if (!this.crypto || message.length < 12) return;
    if (isRtcp(message)) {
      this.onRtcp(message);
      return;
    }
    this.onMedia(message);
  }

  now() {
    return Date.now();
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
    if (this.listenerCount('error')) this.emit('error', error);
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
    timers.clearInterval(this.heartbeat);
    timers.clearInterval(this.keepAlive);
    this.onDestroy();
    if (this.pendingDiscovery) {
      timers.clearTimeout(this.pendingDiscovery.timer);
      this.pendingDiscovery = null;
    }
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

  // Role hooks overridden by OwnerMediaConnection and ViewerMediaConnection.
  assignLayers() {}
  identifyStreams() {
    return [];
  }
  selectCodecs() {
    return [];
  }
  onReadySession() {}
  onClientDisconnect() {}
  onSpeaking() {}
  onVideo() {}
  onMediaSinkWants() {}
  onDaveTransitioned() {}
  onRtcp() {}
  onMedia() {}
  onDestroy() {}
}

module.exports = { AUDIO_CLOCK_RATE, MediaConnection, SpeakingFlags, VIDEO_CLOCK_RATE, VoiceOpcodes };
