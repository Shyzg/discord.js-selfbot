'use strict';

const { Buffer } = require('node:buffer');
const EventEmitter = require('node:events');
const { Readable } = require('node:stream');
const { clearTimeout, setTimeout } = require('node:timers');
const { setTimeout: sleep } = require('node:timers/promises');
const { VideoCodecs } = require('./Codecs');
const { AccessUnitReader, readAccessUnit } = require('./H264');
const { FourCC, IvfReader, ivfFrame, ivfHeader } = require('./Ivf');
const { VIDEO_CLOCK_RATE } = require('./MediaConnection');
const { DiscordjsError, ErrorCodes } = require('../../../errors');
const Events = require('../../../util/Events');
const { resolveImage } = require('../../../util/DataResolver');

const CONNECT_TIMEOUT = 20_000;
const StreamOpcodes = { Delete: 19, SetPaused: 22 };

/**
 * The media side of a Go Live stream: its own connection to the stream's RTC server.
 * @extends {EventEmitter}
 * @abstract
 */
class StreamSession extends EventEmitter {
  constructor(manager, { key, guild, channelId, rtcServerId, sessionId, davey, role, video = null, codecs = null }) {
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
    this.connection = null;
    this.server = null;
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
   * Opens a media connection to the RTC server and waits until it is ready.
   * @param {Object} server The STREAM_SERVER_UPDATE data
   * @returns {Promise<this>}
   * @private
   */
  _connect(server) {
    this.server = server;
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
      davey: this.davey,
    });
    this.connection = connection;
    let lastError = null;
    connection.on('error', error => {
      lastError = error;
      this.manager.client.emit(Events.Debug, `[STREAM] ${this.role} media error: ${error.message}`);
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        connection.destroy();
        reject(new DiscordjsError(ErrorCodes.StreamTimeout));
      }, CONNECT_TIMEOUT).unref();
      const onReady = description => {
        cleanup();
        if (this.role === 'owner' && description.videoCodec && description.videoCodec !== this.video.codec) {
          connection.destroy();
          reject(new DiscordjsError(ErrorCodes.StreamCodecUnsupported, description.videoCodec, this.video.codec));
          return;
        }
        connection.on('close', code => {
          if (this.connection === connection && !this.ended)
            this._end(code === 4014 ? 'disconnected' : `closed_${code}`);
        });
        if (this.role === 'viewer') connection.on('frame', frame => this.emit('frame', frame));
        /**
         * Emitted when a viewer asks for a keyframe (RTCP PLI or FIR). The library cannot make the input's encoder
         * produce one; keep the keyframe interval short (ffmpeg `-g` equal to the frame rate).
         * @event StreamBroadcast#keyframeRequest
         */
        if (this.role === 'owner') connection.on('keyframeRequest', () => this.emit('keyframeRequest'));
        /**
         * Emitted when the stream server asks for video in another codec, which the input cannot switch to. To
         * follow, end the broadcast and go live again with that codec.
         * @event StreamBroadcast#codecChange
         * @param {string} codec The codec asked for
         */
        if (this.role === 'owner') connection.on('codecChange', codec => this.emit('codecChange', codec));
        resolve(this);
      };
      const onClose = code => {
        cleanup();
        reject(new DiscordjsError(ErrorCodes.StreamConnectionFailed, code ?? lastError?.message ?? 'unknown'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        connection.off('ready', onReady);
        connection.off('close', onClose);
      };
      connection.once('ready', onReady);
      connection.once('close', onClose);
      connection.connect();
    });
  }

  /**
   * Handles a STREAM_SERVER_UPDATE for this stream.
   * @param {Object} server The update
   * @private
   */
  _onServer(server) {
    if (this.ended) return;
    if (!server.endpoint) {
      // The server went away; another update brings the next one.
      this.connection?.removeAllListeners();
      this.connection?.destroy();
      this.connection = null;
      this.server = server;
      return;
    }
    // Pausing also sends an update; only a new server or token means reconnecting.
    if (this.connection && server.endpoint === this.server?.endpoint && server.token === this.server?.token) return;
    this._connect(server).catch(error => this._end(error.message));
  }

  /**
   * Ends the session.
   * @param {string} reason Why it ended
   * @private
   */
  _end(reason) {
    if (this.ended) return;
    this.ended = true;
    this.connection?.removeAllListeners();
    this.connection?.destroy();
    this.manager._sessions.delete(this.key);
    /**
     * Emitted when the session ends: it was ended or stopped, the stream was deleted, or its connection closed.
     * @event StreamSession#end
     * @param {string} reason Why it ended, such as `user_requested` or `stream_ended`
     */
    this.emit('end', reason);
  }

  _close() {
    if (this.ended) return;
    this.manager._send(this.guild, { op: StreamOpcodes.Delete, d: { stream_key: this.key } });
    this._end('user_requested');
  }
}

/**
 * Your own Go Live stream (user accounts only). Created by {@link StreamManager#goLive}.
 * @extends {StreamSession}
 */
class StreamBroadcast extends StreamSession {
  constructor(manager, options) {
    super(manager, { ...options, role: 'owner' });

    /**
     * Whether the stream is paused
     * @type {boolean}
     */
    this.paused = false;

    /**
     * Whether an input is being played
     * @type {boolean}
     */
    this.playing = false;

    this.timestamp = Math.floor(Math.random() * 2 ** 32);
    this.awaitKeyframe = true;
  }

  /**
   * Streams video until the input ends, in the codec given to {@link StreamManager#goLive}. The input is one of:
   * - for H264 and H265, an Annex-B byte stream at the constant frame rate `fps`, without B-frames, such as the output
   * of `ffmpeg -c:v libx264 -tune zerolatency -bf 0 -f h264 -` (or `-c:v libx265 ... -f hevc -`)
   * - for VP8, VP9 and AV1, an IVF stream (`ffmpeg -f ivf -`), paced by the time of each frame, so the frame rate may
   * vary
   * - for any codec, {@link StreamInputFrame}s, each sent at its own time
   * @param {ReadableStream|AsyncIterable<Buffer|StreamInputFrame>} input The video
   * @returns {Promise<void>}
   */
  async play(input) {
    if (this.ended) throw new DiscordjsError(ErrorCodes.StreamEnded);
    if (this.playing) throw new DiscordjsError(ErrorCodes.StreamAlreadyPlaying);
    this.playing = true;
    // A new input is a new encoder session: start it at a keyframe.
    this.awaitKeyframe = true;
    const codec = VideoCodecs[this.video.codec];
    const reader = codec.input === 'annexb' ? new AccessUnitReader(codec.name) : new IvfReader(codec.name);
    const pacing = { start: Date.now(), base: this.timestamp, origin: null, elapsed: 0, index: 0 };
    try {
      for await (const chunk of input) {
        if (this.ended) break;
        await this._sendFrames(this._read(codec, reader, chunk), pacing);
      }
      if (!this.ended) await this._sendFrames(reader.end(), pacing);
    } finally {
      this.playing = false;
    }
  }

  _read(codec, reader, chunk) {
    if (chunk instanceof Uint8Array) {
      const frames = reader.push(chunk);
      return codec.input === 'annexb'
        ? frames
        : frames.map(read => ({ ...read, ...reader.size, keyframe: codec.readKeyframe(read.data) }));
    }
    if (!(chunk?.data instanceof Uint8Array) || !Number.isFinite(chunk.time)) {
      throw new DiscordjsError(ErrorCodes.StreamInputInvalid, 'a Buffer or a { data, time } frame');
    }
    const data = Buffer.from(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
    const frame =
      codec.input === 'annexb' ? readAccessUnit(data, codec.name) : { data, keyframe: codec.readKeyframe(data) };
    return [{ ...frame, time: chunk.time }];
  }

  async _sendFrames(frames, pacing) {
    const { fps } = this.video;
    for (const frame of frames) {
      if (this.ended) return;
      // Annex-B frames come at the frame rate; IVF and timed frames carry their own time.
      const time = frame.time ?? (pacing.index * 1000) / fps;
      pacing.index++;
      pacing.origin ??= time;
      pacing.elapsed = Math.max(pacing.elapsed, time - pacing.origin);
      const wait = pacing.start + pacing.elapsed - Date.now();
      // biome-ignore lint/performance/noAwaitInLoops: frames go out one at a time, each at its time
      if (wait > 0) await sleep(wait);
      const timestamp = (pacing.base + Math.round((pacing.elapsed * VIDEO_CLOCK_RATE) / 1000)) >>> 0;
      // The next input starts one frame after this one.
      this.timestamp = (timestamp + Math.round(VIDEO_CLOCK_RATE / fps)) >>> 0;
      // Viewers need a keyframe to start decoding: skip frames until one comes (at the start and after a pause).
      if (this.paused || (this.awaitKeyframe && !frame.keyframe)) continue;
      // A frame that could not go out means viewers need the next keyframe.
      this.awaitKeyframe = !this.connection?.sendFrame(frame, timestamp);
    }
  }

  /**
   * Pauses or resumes the stream. While paused, the input keeps being read but no video is sent; on resume video
   * starts again at the next keyframe.
   * @param {boolean} [paused=true] Whether to pause
   * @returns {this}
   */
  setPaused(paused = true) {
    if (this.ended) throw new DiscordjsError(ErrorCodes.StreamEnded);
    this.manager._send(this.guild, { op: StreamOpcodes.SetPaused, d: { stream_key: this.key, paused } });
    this.paused = paused;
    if (!paused) this.awaitKeyframe = true;
    return this;
  }

  /**
   * Sets the preview image other members see for the stream.
   * @param {BufferResolvable|Base64Resolvable} image The image (JPEG is what the official client uploads)
   * @returns {Promise<this>}
   */
  async setPreview(image) {
    await this.manager.client.rest.post(`/streams/${this.key}/preview`, {
      body: { thumbnail: await resolveImage(image) },
    });
    return this;
  }

  /**
   * Ends the stream.
   * @returns {this}
   */
  end() {
    this._close();
    return this;
  }
}

/**
 * A Go Live stream you are watching (user accounts only). Created by {@link StreamManager#watch}. Each frame arrives
 * end-to-end decrypted, in the codec the stream uses: H264 and H265 as Annex-B, AV1 as a temporal unit, VP8 and VP9
 * as they were encoded. {@link StreamViewer#createVideoStream} puts them in a format a decoder reads.
 * @extends {StreamSession}
 */
class StreamViewer extends StreamSession {
  constructor(manager, options) {
    super(manager, { ...options, role: 'viewer' });
  }

  /**
   * Creates a readable stream of the video, ready for a decoder: H264 and H265 as Annex-B (`ffmpeg -f h264 -i -` or
   * `-f hevc`), VP8, VP9 and AV1 as IVF (`ffmpeg -f ivf -i -`). It ends with the session, or when the stream switches
   * to another codec.
   * @returns {Readable}
   * @example
   * const viewer = await client.streams.watch(member.voice);
   * viewer.createVideoStream().pipe(fs.createWriteStream('stream.ivf'));
   */
  createVideoStream() {
    const output = new Readable({ read() {} });
    let codec = null;
    let last = null;
    let pts = 0;
    const onFrame = ({ codec: name, frame, timestamp }) => {
      if (codec && name !== codec) {
        finish();
        return;
      }
      if (!codec) {
        codec = name;
        if (FourCC[codec]) output.push(ivfHeader(codec));
      }
      if (!FourCC[codec]) {
        output.push(frame);
        return;
      }
      // IVF times are 90 kHz ticks from the first frame; RTP timestamps wrap around.
      if (last !== null) pts += Math.max(0, (timestamp - last) | 0);
      last = timestamp;
      output.push(ivfFrame(frame, pts));
    };
    const detach = () => {
      this.off('frame', onFrame);
      this.off('end', finish);
    };
    const finish = () => {
      detach();
      if (!output.destroyed) output.push(null);
    };
    if (this.ended) {
      output.push(null);
      return output;
    }
    this.on('frame', onFrame);
    this.once('end', finish);
    output.once('close', detach);
    return output;
  }

  /**
   * Stops watching the stream.
   * @returns {this}
   */
  stop() {
    this._close();
    return this;
  }
}

/**
 * Emitted for every video frame of the stream.
 * @event StreamViewer#frame
 * @param {StreamFrame} frame The frame
 */

/**
 * A decrypted video frame.
 * @typedef {Object} StreamFrame
 * @property {Snowflake} userId The user who sent it
 * @property {string} codec Its codec: `H264`, `H265`, `VP8`, `VP9` or `AV1`
 * @property {Buffer} frame The frame: an access unit as Annex-B for H264 and H265, a temporal unit for AV1
 * @property {boolean} keyframe Whether a decoder can start at it
 * @property {number} timestamp Its RTP timestamp, on the 90 kHz video clock
 */

/**
 * One frame of video to play, for inputs that are not a byte stream.
 * @typedef {Object} StreamInputFrame
 * @property {Buffer|Uint8Array} data The frame: an access unit as Annex-B for H264 and H265, a temporal unit (or
 * frame) for AV1, the frame itself for VP8 and VP9
 * @property {number} time When it is shown, in milliseconds; only the time between frames counts
 */

module.exports = { StreamBroadcast, StreamSession, StreamViewer };
