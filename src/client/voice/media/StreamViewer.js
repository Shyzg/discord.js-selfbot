'use strict';

const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { FourCC, ivfFrame, ivfHeader } = require('./Ivf');
const { HeaderType, OPUS_TAGS, oggPage, opusHead, opusSamples } = require('./Ogg');
const { StreamSession } = require('./StreamSession');
const { DiscordjsTypeError, ErrorCodes } = require('../../../errors');

const VIDEO_HIGH_WATER_MARK = 2 * 1024 * 1024;
const AUDIO_HIGH_WATER_MARK = 256 * 1024;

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

  _createMediaStream(event, highWaterMark, onData) {
    const output = new Readable({ highWaterMark, read() {} });
    if (this.ended) {
      output.push(null);
      return output;
    }
    const detach = () => {
      this.off(event, listener);
      this.off('end', finish);
    };
    const finish = () => {
      detach();
      if (!output.destroyed) output.push(null);
    };
    const listener = item => onData(item, output, finish);
    this.on(event, listener);
    this.once('end', finish);
    output.once('close', detach);
    return output;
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
    let codec = null;
    let last = null;
    let pts = 0;
    let dropUntilKeyframe = false;
    return this._createMediaStream(
      'frame',
      VIDEO_HIGH_WATER_MARK,
      ({ codec: name, frame, keyframe, timestamp }, output, finish) => {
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
      },
    );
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
    const serial = crypto.randomInt(0, 2 ** 32);
    let sequence = 0;
    let last = null;
    let start = 0;
    return this._createMediaStream('audio', AUDIO_HIGH_WATER_MARK, ({ packet, timestamp }, output) => {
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
    });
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

module.exports = { StreamViewer };
