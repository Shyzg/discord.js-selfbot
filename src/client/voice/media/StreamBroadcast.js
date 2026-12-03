'use strict';

const { Buffer } = require('node:buffer');
const { setTimeout: sleep } = require('node:timers/promises');
const { VideoCodecs } = require('./Codecs');
const { AccessUnitReader, readAccessUnit } = require('./H264');
const { IvfReader } = require('./Ivf');
const { AUDIO_CLOCK_RATE, VIDEO_CLOCK_RATE } = require('./MediaConnection');
const { OggOpusReader, SILENCE_FRAME, opusSamples } = require('./Ogg');
const { StreamSession } = require('./StreamSession');
const { DiscordjsError, DiscordjsTypeError, ErrorCodes } = require('../../../errors');
const { resolveImage } = require('../../../util/DataResolver');

const StreamOpcodes = { SetPaused: 22 };

/**
 * Reads an async iterable chunk by chunk while letting an abort signal unblock a stalled source immediately.
 * @param {AsyncIterable} input The input stream or iterable
 * @param {AbortSignal} signal The signal that stops reading
 * @private
 */
async function* readChunks(input, signal) {
  const iterator = input[Symbol.asyncIterator]();
  let done = false;
  let cancelPending = null;
  const onAbort = () => cancelPending?.();
  if (!signal.aborted) signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (!signal.aborted) {
      const pending = iterator.next();
      // biome-ignore lint/performance/noAwaitInLoops: chunks are consumed in order
      const next = await new Promise((resolve, reject) => {
        cancelPending = () => resolve({ done: true });
        pending.then(
          result => {
            cancelPending = null;
            resolve(result);
          },
          error => {
            cancelPending = null;
            reject(error);
          },
        );
      });
      if (signal.aborted) break;
      if (next.done) {
        done = true;
        break;
      }
      yield next.value;
    }
  } finally {
    cancelPending = null;
    signal.removeEventListener('abort', onAbort);
    if (!done) {
      if (typeof input.destroy === 'function') input.destroy();
      else Promise.resolve(iterator.return?.()).catch(() => {});
    }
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
          if (((this.audioTimestamp - pacing.resumeAt) | 0) < 0) this.audioTimestamp = pacing.resumeAt;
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

module.exports = { StreamBroadcast };
