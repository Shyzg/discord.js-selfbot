'use strict';

const EventEmitter = require('node:events');
const timers = require('node:timers');
const { DiscordjsError, ErrorCodes } = require('../../../errors');
const Events = require('../../../util/Events');

const CONNECT_TIMEOUT = 20_000;

/**
 * The media side of a Go Live stream: its own connection to the stream's RTC server.
 * @extends {EventEmitter}
 * @abstract
 */
class StreamSession extends EventEmitter {
  constructor(
    manager,
    { key, guild, channelId, rtcServerId, sessionId, davey, role, video = null, codecs = null, quality = 100 },
  ) {
    super();

    /**
     * The manager of this session
     * @type {StreamManager}
     */
    this.manager = manager;

    /**
     * The stream key
     * @type {string}
     */
    this.key = key;

    /**
     * The guild the stream is in, or `null` for a stream in a DM or group DM call
     * @type {?Guild}
     */
    this.guild = guild;

    /**
     * The id of the voice channel or call the stream is in
     * @type {Snowflake}
     */
    this.channelId = channelId;

    /**
     * Whether the session has ended
     * @type {boolean}
     */
    this.ended = false;

    this.rtcServerId = rtcServerId;
    this.sessionId = sessionId;
    this.davey = davey;
    this.role = role;
    this.video = video;
    this.codecs = codecs;
    this.quality = quality;
    this.connection = null;
    this.server = null;
    this._cancelConnect = null;
    this._serverTimeout = null;
    this._opening = false;
  }

  /**
   * The stream, as cached by {@link StreamManager}
   * @type {?GoLiveStream}
   * @readonly
   */
  get stream() {
    return this.manager.cache.get(this.key) ?? null;
  }

  /**
   * Counters of the media connection
   * @type {Object}
   * @readonly
   */
  get stats() {
    return { ...this.connection?.stats };
  }

  /**
   * The voice privacy code of the stream's end-to-end encrypted group, which every member of the stream sees
   * @type {?string}
   * @readonly
   */
  get voicePrivacyCode() {
    return this.connection?.dave?.voicePrivacyCode ?? null;
  }

  /**
   * Waits for the next STREAM_SERVER_UPDATE with an endpoint when an endpoint vanished mid-open.
   * @returns {Promise<this>}
   * @private
   */
  _waitForServer() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        timers.clearTimeout(timer);
        if (this._cancelConnect === cancel) this._cancelConnect = null;
      };
      const cancel = outcome => {
        if (settled) return;
        settled = true;
        cleanup();
        if (outcome instanceof Promise) resolve(outcome);
        else reject(outcome ?? new DiscordjsError(ErrorCodes.StreamEnded));
      };
      const timer = timers
        .setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new DiscordjsError(ErrorCodes.StreamTimeout));
        }, CONNECT_TIMEOUT)
        .unref();
      this._cancelConnect = cancel;
    });
  }

  /**
   * Opens a media connection to the RTC server and waits until it is ready.
   * @param {Object} server The STREAM_SERVER_UPDATE data
   * @returns {Promise<this>}
   * @private
   */
  _connect(server) {
    timers.clearTimeout(this._serverTimeout);
    this._serverTimeout = null;
    this.server = server;
    const prevCancel = this._cancelConnect;
    this._cancelConnect = null;
    const previous = this.connection;
    if (previous) {
      previous.removeAllListeners();
      previous.destroy();
    }
    const connection = this.manager._createConnection({
      endpoint: server.endpoint,
      token: server.token,
      serverId: this.rtcServerId,
      sessionId: this.sessionId,
      userId: this.manager.client.user.id,
      // A stream's end-to-end encrypted group is its media session, one below the RTC server id.
      daveGroupId: (BigInt(this.rtcServerId) - 1n).toString(),
      role: this.role,
      video: this.video,
      codecs: this.codecs,
      quality: this.quality,
      davey: this.davey,
    });
    this.connection = connection;
    let lastError = null;
    connection.on('error', error => {
      lastError = error;
      this.manager.client.emit(Events.Debug, `[STREAM] ${this.role} media error: ${error.message}`);
    });
    const attempt = new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        timers.clearTimeout(timer);
        connection.off('ready', onReady);
        connection.off('close', onClose);
        if (this._cancelConnect === cancel) this._cancelConnect = null;
      };
      const cancel = outcome => {
        if (settled) return;
        settled = true;
        cleanup();
        if (outcome instanceof Promise) resolve(outcome);
        else reject(outcome ?? new DiscordjsError(ErrorCodes.StreamEnded));
      };
      const timer = timers
        .setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          connection.destroy();
          reject(new DiscordjsError(ErrorCodes.StreamTimeout));
        }, CONNECT_TIMEOUT)
        .unref();
      const onReady = description => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.role === 'owner' && description.videoCodec && description.videoCodec !== this.video.codec) {
          connection.destroy();
          reject(new DiscordjsError(ErrorCodes.StreamCodecUnsupported, description.videoCodec, this.video.codec));
          return;
        }
        connection.on('close', code => {
          if (this.connection === connection && !this.ended) {
            if (code !== 4014) this.manager._closeSession(this.guild, this.key);
            this._end(code === 4014 ? 'disconnected' : `closed_${code}`);
          }
        });
        if (this.role === 'viewer') {
          connection.on('frame', frame => this.emit('frame', frame));
          connection.on('audio', packet => this.emit('audio', packet));
        }
        /**
         * Emitted when a viewer asks for a keyframe (RTCP PLI or FIR). The library cannot make the input's encoder
         * produce one; keep the keyframe interval short (ffmpeg `-g` equal to the frame rate).
         * @event StreamBroadcast#keyframeRequest
         * @param {number} quality The layer asked for: 100 for the main one, else the quality of a lower layer
         */
        if (this.role === 'owner') connection.on('keyframeRequest', quality => this.emit('keyframeRequest', quality));
        resolve(this);
      };
      const onClose = code => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DiscordjsError(ErrorCodes.StreamConnectionFailed, code ?? lastError?.message ?? 'unknown'));
      };
      this._cancelConnect = cancel;
      connection.once('ready', onReady);
      connection.once('close', onClose);
      connection.connect();
    });
    prevCancel?.(attempt);
    return attempt;
  }

  /**
   * Handles a STREAM_SERVER_UPDATE for this stream.
   * @param {Object} server The update
   * @private
   */
  _onServer(server) {
    if (this.ended) return;
    // Before _open starts its first connect, simply keep the freshest server payload.
    if (this._opening && !this.connection && !this._cancelConnect) {
      this.server = server;
      return;
    }
    if (!server.endpoint) {
      // The server went away; another update brings the next one.
      this.connection?.removeAllListeners();
      this.connection?.destroy();
      this.connection = null;
      this.server = server;
      if (!this._opening) {
        this._cancelConnect?.();
        timers.clearTimeout(this._serverTimeout);
        this._serverTimeout = timers
          .setTimeout(() => {
            this._serverTimeout = null;
            if (!this.ended && !this.connection) {
              this.manager._closeSession(this.guild, this.key);
              this._end('server_timeout');
            }
          }, CONNECT_TIMEOUT)
          .unref();
      }
      return;
    }
    timers.clearTimeout(this._serverTimeout);
    this._serverTimeout = null;
    // Pausing also sends an update; only a new server or token means reconnecting.
    if (this.connection && server.endpoint === this.server?.endpoint && server.token === this.server?.token) return;
    const attempt = this._connect(server);
    const active = this.connection;
    attempt.catch(error => {
      if (!this._opening && this.connection === active && !this.ended) {
        this.manager._closeSession(this.guild, this.key);
        this._end(error.message);
      }
    });
  }

  /**
   * Ends the session.
   * @param {string} reason Why it ended
   * @private
   */
  _end(reason) {
    if (this.ended) return;
    this.ended = true;
    timers.clearTimeout(this._serverTimeout);
    this._serverTimeout = null;
    this._cancelConnect?.();
    this._abortPlay?.();
    this.connection?.removeAllListeners();
    this.connection?.destroy();
    if (this.manager._sessions.get(this.key) === this) this.manager._sessions.delete(this.key);
    /**
     * Emitted when the session ends: it was ended or stopped, the stream was deleted, or its connection closed.
     * @event StreamSession#end
     * @param {string} reason Why it ended, such as `user_requested` or `stream_ended`
     */
    this.emit('end', reason);
  }

  _close() {
    if (this.ended) return;
    this.manager._closeSession(this.guild, this.key);
    this._end('user_requested');
  }
}

module.exports = { StreamSession };
