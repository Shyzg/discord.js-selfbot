'use strict';

const { Buffer } = require('node:buffer');
const { DiscordjsError, ErrorCodes } = require('../../../errors');

const HEADER_LENGTH = 32;
const FRAME_HEADER_LENGTH = 12;
/**
 * The IVF FourCC of each codec it carries.
 * @private
 */
const FourCC = { VP8: 'VP80', VP9: 'VP90', AV1: 'AV01' };

/**
 * Reads an IVF stream (as written by `ffmpeg -f ivf`) into frames with their presentation time.
 * @private
 */
class IvfReader {
  /**
   * @param {string} codec The codec the stream must carry: `VP8`, `VP9` or `AV1`
   */
  constructor(codec) {
    this.codec = codec;
    this.data = Buffer.alloc(0);
    this.header = null;
  }

  /**
   * The width and height of the video, from the stream header
   * @type {?{ width: number, height: number }}
   */
  get size() {
    return this.header && { width: this.header.width, height: this.header.height };
  }

  /**
   * Adds bytes of the stream.
   * @param {Buffer} chunk The bytes
   * @returns {Array<{ data: Buffer, time: number }>} The frames completed, with their time in milliseconds
   */
  push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.data = this.data.length ? Buffer.concat([this.data, incoming]) : incoming;
    const frames = [];
    if (!this.header) {
      if (this.data.length < HEADER_LENGTH) return frames;
      if (this.data.toString('latin1', 0, 4) !== 'DKIF' || this.data.toString('latin1', 8, 12) !== FourCC[this.codec]) {
        throw new DiscordjsError(ErrorCodes.StreamInputInvalid, `${this.codec} video in an IVF stream`);
      }
      const headerLength = Math.max(HEADER_LENGTH, this.data.readUInt16LE(6));
      if (this.data.length < headerLength) return frames;
      this.header = {
        fourcc: this.data.toString('latin1', 8, 12),
        width: this.data.readUInt16LE(12),
        height: this.data.readUInt16LE(14),
        // The time base is scale / rate seconds.
        rate: this.data.readUInt32LE(16) || 1,
        scale: this.data.readUInt32LE(20) || 1,
      };
      this.data = this.data.subarray(headerLength);
    }
    while (this.data.length >= FRAME_HEADER_LENGTH) {
      const size = this.data.readUInt32LE(0);
      if (this.data.length < FRAME_HEADER_LENGTH + size) break;
      const pts = Number(this.data.readBigUInt64LE(4));
      frames.push({
        data: this.data.subarray(FRAME_HEADER_LENGTH, FRAME_HEADER_LENGTH + size),
        time: (pts * 1000 * this.header.scale) / this.header.rate,
      });
      this.data = this.data.subarray(FRAME_HEADER_LENGTH + size);
    }
    return frames;
  }

  /**
   * Ends the stream. A frame cut short is dropped.
   * @returns {Array} No frames
   */
  end() {
    this.data = Buffer.alloc(0);
    return [];
  }
}

/**
 * Writes the IVF file header.
 * @param {string} codec `VP8`, `VP9` or `AV1`
 * @param {number} [width=0] The width, if known
 * @param {number} [height=0] The height, if known
 * @returns {Buffer} The header, with a 90 kHz time base
 * @private
 */
function ivfHeader(codec, width = 0, height = 0) {
  const header = Buffer.alloc(HEADER_LENGTH);
  header.write('DKIF', 0, 'latin1');
  header.writeUInt16LE(0, 4);
  header.writeUInt16LE(HEADER_LENGTH, 6);
  header.write(FourCC[codec], 8, 'latin1');
  header.writeUInt16LE(width, 12);
  header.writeUInt16LE(height, 14);
  header.writeUInt32LE(90_000, 16);
  header.writeUInt32LE(1, 20);
  return header;
}

/**
 * Writes one IVF frame.
 * @param {Buffer} data The frame
 * @param {number} pts The presentation time, in 90 kHz ticks
 * @returns {Buffer}
 * @private
 */
function ivfFrame(data, pts) {
  const header = Buffer.alloc(FRAME_HEADER_LENGTH);
  header.writeUInt32LE(data.length, 0);
  header.writeBigUInt64LE(BigInt(Math.max(0, Math.round(pts))), 4);
  return Buffer.concat([header, data]);
}

module.exports = { FourCC, IvfReader, ivfFrame, ivfHeader };
