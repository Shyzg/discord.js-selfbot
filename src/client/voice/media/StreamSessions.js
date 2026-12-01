'use strict';

const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { Readable } = require('node:stream');
const timers = require('node:timers');
const { setTimeout: sleep } = require('node:timers/promises');
const { VideoCodecs } = require('./Codecs');
const { AccessUnitReader, readAccessUnit } = require('./H264');
const { FourCC, IvfReader, ivfFrame, ivfHeader } = require('./Ivf');
const { AUDIO_CLOCK_RATE, VIDEO_CLOCK_RATE } = require('./MediaConnection');
const { HeaderType, OPUS_TAGS, OggOpusReader, SILENCE_FRAME, oggPage, opusHead, opusSamples } = require('./Ogg');
const { DiscordjsError, DiscordjsTypeError, ErrorCodes } = require('../../../errors');
const Events = require('../../../util/Events');
const { resolveImage } = require('../../../util/DataResolver');

const CONNECT_TIMEOUT = 20_000;
const VIDEO_HIGH_WATER_MARK = 2 * 1024 * 1024;
const AUDIO_HIGH_WATER_MARK = 256 * 1024;
const StreamOpcodes = { SetPaused: 22 };

/**
 * Reads an async iterable chunk by chunk while letting an abort signal unblock a stalled source immediately.
 * @param {AsyncIterable} input The input stream or iterable
 * @param {AbortSignal} signal The signal that stops reading
 * @private
 */
async function* readChunks(input, signal) {
  const iterator = input[Symbol.asyncIterator]();
  let onAbort;
  let done = false;
  const aborted = new Promise(resolve => {
    if (signal.aborted) {
      resolve({ done: true });
    } else {
      onAbort = () => resolve({ done: true });
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  try {
    while (!signal.aborted) {
      const pending = iterator.next();
      // biome-ignore lint/performance/noAwaitInLoops: chunks are consumed in order
      const next = await Promise.race([pending, aborted]);
      if (signal.aborted) {
        pending.catch(() => {});
        break;
      }
      if (next.done) {
        done = true;
        break;
      }
      yield next.value;
    }
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    if (!done) {
      if (typeof input.destroy === 'function') input.destroy();
      else Promise.resolve(iterator.return?.()).catch(() => {});
    }
  }
}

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
   * Opens a media connection to the RTC server and waits until it is ready.
   * @param {Object} server The STREAM_SERVER_UPDATE data
   * @returns {Promise<this>}
   * @private
   */
  _connect(server) {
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
          if (this.connection === connection && !this.ended)
            this._end(code === 4014 ? 'disconnected' : `closed_${code}`);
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
    if (!server.endpoint) {
      // The server went away; another update brings the next one.
      this.connection?.removeAllListeners();
      this.connection?.destroy();
      this.connection = null;
      this.server = server;
      if (!this._opening) this._cancelConnect?.();
      return;
    }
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
    this._cancelConnect?.();
    this._abortPlay?.();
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
    this.manager._closeSession(this.guild, this.key);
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
    this.audioTimestamp = Math.floor(Math.random() * 2 ** 32);
    // Per layer: whether it waits for a keyframe (at the start of an input, after a pause, after a held frame).
    this.awaitKeyframe = [];
    this._abortPlay = null;
  }

  /**
   * Streams video until the input ends, in the codec given to {@link StreamManager#goLive}. The input is one of:
   * - for H264 and H265, an Annex-B byte stream at the constant frame rate `fps`, without B-frames, such as the output
   * of `ffmpeg -c:v libx264 -tune zerolatency -bf 0 -f h264 -` (or `-c:v libx265 ... -f hevc -`)
   * - for VP8, VP9 and AV1, an IVF stream (`ffmpeg -f ivf -`), paced by the time of each frame, so the frame rate may
   * vary
   * - for any codec, {@link StreamInputFrame}s, each sent at its own time
   *
   * Stream audio, if given, is an Ogg Opus stream (`ffmpeg -c:a libopus -page_duration 20000 -f ogg -`), paced by its
   * own packets on the same clock as the video, so both should start together, as two outputs of one ffmpeg. So
   * should the inputs of the lower layers declared to {@link StreamManager#goLive}: one each, in the same codec.
   * @param {ReadableStream|AsyncIterable<Buffer|StreamInputFrame>} input The video of the main layer
   * @param {StreamPlayOptions} [options={}] The stream audio, and the video of the lower layers
   * @returns {Promise<void>} Resolves when the inputs end, rejects if one cannot be read (which stops them all)
   */
  async play(input, { audio = null, layers = [] } = {}) {
    if (this.ended) throw new DiscordjsError(ErrorCodes.StreamEnded);
    if (this.playing) throw new DiscordjsError(ErrorCodes.StreamAlreadyPlaying);
    // A declared layer without an input would be announced but never sent, and its viewers would see nothing.
    const declared = this.video.layers?.length ?? 0;
    if (!Array.isArray(layers) || layers.length !== declared) {
      throw new DiscordjsError(
        ErrorCodes.StreamLayerInputsMismatch,
        declared,
        Array.isArray(layers) ? layers.length : 0,
      );
    }
    this.playing = true;
    const videos = [input, ...layers];
    // A new input is a new encoder session: every layer starts at a keyframe.
    this.awaitKeyframe = videos.map(() => true);
    // One clock for video and audio, the same RTP timestamp for a picture on every layer; an input that fails stops
    // the others, and ending the broadcast stops them all immediately.
    const abort = new AbortController();
    const run = { start: Date.now(), stopped: false, base: this.timestamp, signal: abort.signal };
    this._abortPlay = () => {
      run.stopped = true;
      abort.abort();
    };
    const guard = promise =>
      promise.catch(error => {
        run.stopped = true;
        abort.abort();
        throw error;
      });
    try {
      const results = await Promise.allSettled([
        ...videos.map((video, layer) => guard(this._playVideo(video, run, layer))),
        ...(audio ? [guard(this._playAudio(audio, run))] : []),
      ]);
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    } finally {
      this._abortPlay = null;
      this.playing = false;
    }
  }

  async _playVideo(input, run, layer) {
    const codec = VideoCodecs[this.video.codec];
    const reader = codec.input === 'annexb' ? new AccessUnitReader(codec.name) : new IvfReader(codec.name);
    const pacing = { run, layer, base: run.base, origin: null, elapsed: 0, index: 0 };
    for await (const chunk of readChunks(input, run.signal)) {
      if (this.ended || run.stopped) return;
      await this._sendFrames(this._read(codec, reader, chunk), pacing);
    }
    if (!this.ended && !run.stopped) await this._sendFrames(reader.end(), pacing);
  }

  async _playAudio(input, run) {
    const reader = new OggOpusReader();
    const pacing = { base: this.audioTimestamp, origin: null, marker: true, paused: false };
    for await (const chunk of readChunks(input, run.signal)) {
      if (this.ended || run.stopped) return;
      for (const { packet, sample, samples } of reader.push(chunk)) {
        if (this.ended || run.stopped) return;
        pacing.origin ??= sample;
        const offset = sample - pacing.origin;
        const wait = run.start + (offset * 1000) / AUDIO_CLOCK_RATE - Date.now();
        if (wait > 0) {
          try {
            // biome-ignore lint/performance/noAwaitInLoops: packets go out one at a time, each at its time
            await sleep(wait, undefined, { signal: run.signal });
          } catch {
            return;
          }
        }
        if (this.ended || run.stopped) return;
        const timestamp = (pacing.base + offset) >>> 0;
        this.audioTimestamp = (timestamp + samples) >>> 0;
        if (this.paused) {
          // Silence when the pause starts, and a new talkspurt on resume.
          if (!pacing.paused) pacing.resumeAt = this._sendSilence(timestamp);
          pacing.paused = true;
          pacing.marker = true;
          continue;
        }
        // Not before the silence sent at the pause is over: timestamps never go back.
        if (pacing.paused && ((timestamp - pacing.resumeAt) | 0) < 0) continue;
        pacing.paused = false;
        // A packet that could not go out (the group not ready yet) leaves a gap: the next one starts a talkspurt.
        pacing.marker = !this.connection?.sendAudio(packet, timestamp, pacing.marker);
      }
    }
    if (!this.ended && !run.stopped && !pacing.paused) this.audioTimestamp = this._sendSilence(this.audioTimestamp);
  }

  /**
   * Sends five frames of silence, as Discord asks when audio stops, so that decoders do not blend what came before
   * with what comes next.
   * @param {number} from The RTP timestamp of the first frame
   * @returns {number} The timestamp after the last frame
   * @private
   */
  _sendSilence(from) {
    let timestamp = from;
    for (let index = 0; index < 5; index++) {
      this.connection?.sendAudio(SILENCE_FRAME, timestamp);
      timestamp = (timestamp + opusSamples(SILENCE_FRAME)) >>> 0;
    }
    return timestamp;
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
      if (this.ended || pacing.run.stopped) return;
      // Annex-B frames come at the frame rate; IVF and timed frames carry their own time.
      const time = frame.time ?? (pacing.index * 1000) / fps;
      pacing.index++;
      pacing.origin ??= time;
      pacing.elapsed = Math.max(pacing.elapsed, time - pacing.origin);
      const wait = pacing.run.start + pacing.elapsed - Date.now();
      if (wait > 0) {
        try {
          // biome-ignore lint/performance/noAwaitInLoops: frames go out one at a time, each at its time
          await sleep(wait, undefined, { signal: pacing.run.signal });
        } catch {
          return;
        }
      }
      if (this.ended || pacing.run.stopped) return;
      const timestamp = (pacing.base + Math.round((pacing.elapsed * VIDEO_CLOCK_RATE) / 1000)) >>> 0;
      // The next input starts one frame after the latest frame of any layer.
      const next = (timestamp + Math.round(VIDEO_CLOCK_RATE / fps)) >>> 0;
      if (((next - this.timestamp) | 0) > 0) this.timestamp = next;
      // Viewers need a keyframe to start decoding: skip frames until one comes (at the start and after a pause).
      if (this.paused || (this.awaitKeyframe[pacing.layer] && !frame.keyframe)) continue;
      // A frame that could not go out (held, or its layer unwanted) means viewers need the next keyframe.
      this.awaitKeyframe[pacing.layer] = !this.connection?.sendFrame(frame, timestamp, pacing.layer);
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
    if (!paused) this.awaitKeyframe.fill(true);
    return this;
  }

  /**
   * Sets the preview image other members see for the stream.
   * @param {BufferResolvable|Base64Resolvable} image The image (JPEG is what the official client uploads)
   * @returns {Promise<this>}
   */
  async setPreview(image) {
    if (this.ended) throw new DiscordjsError(ErrorCodes.StreamEnded);
    const thumbnail = await resolveImage(image);
    if (!thumbnail) {
      throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'image', 'BufferResolvable or Base64Resolvable');
    }
    await this.manager.client.rest.post(`/streams/${this.key}/preview`, {
      body: { thumbnail },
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
    const output = new Readable({ highWaterMark: VIDEO_HIGH_WATER_MARK, read() {} });
    let codec = null;
    let last = null;
    let pts = 0;
    let dropUntilKeyframe = false;
    const onFrame = ({ codec: name, frame, keyframe, timestamp }) => {
      if (codec && name !== codec) {
        finish();
        return;
      }
      if (output.readableLength >= output.readableHighWaterMark) {
        dropUntilKeyframe = true;
        return;
      }
      if (dropUntilKeyframe) {
        if (!keyframe) return;
        dropUntilKeyframe = false;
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
   * Creates a readable stream of the stream audio as Ogg Opus, ready for a decoder (`ffmpeg -i -`). It ends with the
   * session.
   * @returns {Readable}
   * @example
   * const viewer = await client.streams.watch(member.voice);
   * viewer.createAudioStream().pipe(fs.createWriteStream('stream.ogg'));
   */
  createAudioStream() {
    const output = new Readable({ highWaterMark: AUDIO_HIGH_WATER_MARK, read() {} });
    const serial = crypto.randomInt(0, 2 ** 32);
    let sequence = 0;
    let last = null;
    let start = 0;
    const onAudio = ({ packet, timestamp }) => {
      if (last !== null && output.readableLength >= output.readableHighWaterMark) return;
      if (last === null) {
        output.push(
          oggPage({ type: HeaderType.First, granule: 0, serial, sequence: sequence++, packets: [opusHead()] }),
        );
        output.push(oggPage({ granule: 0, serial, sequence: sequence++, packets: [OPUS_TAGS] }));
      } else {
        // Granule positions count 48 kHz samples from the first packet; RTP timestamps wrap around.
        start += Math.max(0, (timestamp - last) | 0);
      }
      last = timestamp;
      output.push(oggPage({ granule: start + opusSamples(packet), serial, sequence: sequence++, packets: [packet] }));
    };
    const detach = () => {
      this.off('audio', onAudio);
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
    this.on('audio', onAudio);
    this.once('end', finish);
    output.once('close', detach);
    return output;
  }

  /**
   * Picks which layer of the stream to take, when its owner sends several: the best at or below this quality, else
   * the lowest. The video switches at the new layer's next keyframe.
   * @param {number} quality The quality, from 1 to 100
   * @returns {this}
   */
  setQuality(quality) {
    if (!Number.isInteger(quality) || quality < 1 || quality > 100) {
      throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'quality', 'whole number from 1 to 100');
    }
    this.quality = quality;
    this.connection?.setQuality(quality);
    return this;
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
 * Emitted for every packet of the stream's audio.
 * @event StreamViewer#audio
 * @param {StreamAudioPacket} packet The packet
 */

/**
 * A decrypted packet of stream audio.
 * @typedef {Object} StreamAudioPacket
 * @property {Snowflake} userId The user who sent it
 * @property {Buffer} packet The Opus packet
 * @property {number} timestamp Its RTP timestamp, on the 48 kHz Opus clock
 */

/**
 * What else to play with the video.
 * @typedef {Object} StreamPlayOptions
 * @property {?(ReadableStream|AsyncIterable<Buffer>)} [audio=null] Stream audio, as Ogg Opus
 * @property {Array<ReadableStream|AsyncIterable<Buffer|StreamInputFrame>>} [layers=[]] The video of each lower layer
 * declared to {@link StreamManager#goLive}, in the same order and format as the main input
 */

/**
 * One frame of video to play, for inputs that are not a byte stream.
 * @typedef {Object} StreamInputFrame
 * @property {Buffer|Uint8Array} data The frame: an access unit as Annex-B for H264 and H265, a temporal unit (or
 * frame) for AV1, the frame itself for VP8 and VP9
 * @property {number} time When it is shown, in milliseconds; only the time between frames counts
 */

module.exports = { StreamBroadcast, StreamSession, StreamViewer };
