'use strict';

const { Buffer } = require('node:buffer');
const { DiscordjsError, ErrorCodes } = require('../../../errors');

const CAPTURE = Buffer.from('OggS', 'latin1');
const PAGE_HEADER_LENGTH = 27;
/**
 * Ogg page header flags.
 * @private
 */
const HeaderType = { Continued: 0x01, First: 0x02, Last: 0x04 };
/**
 * The Opus packet Discord's clients send as silence.
 * @private
 */
const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);
const INVALID = 'Opus audio (mono or stereo) in an Ogg stream';

// The CRC-32 of Ogg pages: polynomial 0x04c11db7, not reflected, starting at 0.
const CRC_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index++) {
  let value = index << 24;
  for (let bit = 0; bit < 8; bit++) value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
  CRC_TABLE[index] = value >>> 0;
}

/**
 * Computes the checksum of an Ogg page, whose checksum field must be zero.
 * @param {Buffer} page The page
 * @returns {number}
 * @private
 */
function oggCrc(page) {
  let crc = 0;
  for (const byte of page) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
  return crc;
}

/**
 * The number of 48 kHz samples in an Opus packet, from its TOC byte (RFC 6716, section 3.1).
 * @param {Buffer} packet The packet
 * @returns {number}
 * @private
 */
function opusSamples(packet) {
  if (!packet.length) return 0;
  const config = packet[0] >> 3;
  // SILK (10 to 60 ms), hybrid (10 or 20 ms), CELT (2.5 to 20 ms) frames.
  const frameSize =
    config < 12
      ? [480, 960, 1920, 2880][config & 3]
      : config < 16
        ? [480, 960][config & 1]
        : [120, 240, 480, 960][config & 3];
  const code = packet[0] & 3;
  const frames = code === 0 ? 1 : code < 3 ? 2 : (packet[1] ?? 0) & 0x3f;
  return frameSize * frames;
}

/**
 * Reads an Ogg Opus stream (as written by `ffmpeg -c:a libopus -f ogg`) into Opus packets with their position.
 * @private
 */
class OggOpusReader {
  constructor() {
    this.data = Buffer.alloc(0);
    this.serial = null;
    this.headers = 0;
    this.partial = null;
    this.sample = 0;
  }

  /**
   * Adds bytes of the stream.
   * @param {Buffer} chunk The bytes
   * @returns {Array<{ packet: Buffer, sample: number, samples: number }>} The audio packets completed, each with the
   * 48 kHz sample it starts at and its length in samples
   */
  push(chunk) {
    this.data = this.data.length ? Buffer.concat([this.data, chunk]) : Buffer.from(chunk);
    const packets = [];
    while (this.data.length >= PAGE_HEADER_LENGTH) {
      if (!this.data.subarray(0, 4).equals(CAPTURE)) throw new DiscordjsError(ErrorCodes.StreamInputInvalid, INVALID);
      const headerLength = PAGE_HEADER_LENGTH + this.data[26];
      if (this.data.length < headerLength) break;
      const table = this.data.subarray(PAGE_HEADER_LENGTH, headerLength);
      const end = headerLength + table.reduce((sum, size) => sum + size, 0);
      if (this.data.length < end) break;
      const type = this.data[5];
      const serial = this.data.readUInt32LE(14);
      const body = this.data.subarray(headerLength, end);
      this.data = this.data.subarray(end);
      // The Opus stream is the one that opens with OpusHead; other streams in the file are skipped.
      if (this.serial === null) {
        if (!(type & HeaderType.First)) throw new DiscordjsError(ErrorCodes.StreamInputInvalid, INVALID);
        if (body.toString('latin1', 0, 8) !== 'OpusHead') continue;
        this.serial = serial;
      }
      if (serial !== this.serial) continue;
      // A packet continued from a page this reader never saw cannot be rebuilt.
      let parts = type & HeaderType.Continued ? this.partial : [];
      let offset = 0;
      for (const size of table) {
        parts?.push(body.subarray(offset, offset + size));
        offset += size;
        if (size < 255) {
          if (parts) this.onPacket(Buffer.concat(parts), packets);
          parts = [];
        }
      }
      this.partial = parts?.length ? parts : null;
    }
    return packets;
  }

  onPacket(packet, packets) {
    if (this.headers === 0) {
      // OpusHead: version 0.x, one or two channels, channel mapping family 0.
      if (packet.length < 19 || packet[8] >> 4 !== 0 || packet[9] < 1 || packet[9] > 2 || packet[18] !== 0) {
        throw new DiscordjsError(ErrorCodes.StreamInputInvalid, INVALID);
      }
      this.headers++;
      return;
    }
    // OpusTags.
    if (this.headers === 1) {
      this.headers++;
      return;
    }
    const samples = opusSamples(packet);
    packets.push({ packet, sample: this.sample, samples });
    this.sample += samples;
  }

  /**
   * Ends the stream. A packet cut short is dropped.
   * @returns {Array} No packets
   */
  end() {
    this.data = Buffer.alloc(0);
    this.partial = null;
    return [];
  }
}

/**
 * Writes one Ogg page.
 * @param {Object} page The page
 * @param {number} [page.type=0] Its {@link HeaderType} flags
 * @param {number} page.granule The granule position: for Opus, the 48 kHz sample its last packet ends at
 * @param {number} page.serial The stream's serial number
 * @param {number} page.sequence The page's number in the stream
 * @param {Buffer[]} page.packets The packets, whole
 * @returns {Buffer}
 * @private
 */
function oggPage({ type = 0, granule, serial, sequence, packets }) {
  const table = [];
  for (const packet of packets) {
    // shortcut: no packet is split over pages, so a page holds at most 255 segments (about 64 KiB); Opus packets are
    // far smaller.
    table.push(...Array(Math.floor(packet.length / 255)).fill(255), packet.length % 255);
  }
  const header = Buffer.alloc(PAGE_HEADER_LENGTH + table.length);
  CAPTURE.copy(header, 0);
  header[5] = type;
  header.writeBigInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(serial >>> 0, 14);
  header.writeUInt32LE(sequence >>> 0, 18);
  header[26] = table.length;
  Buffer.from(table).copy(header, PAGE_HEADER_LENGTH);
  const page = Buffer.concat([header, ...packets]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

/**
 * The OpusHead packet of a stream of received audio: stereo, 48 kHz, no pre-skip, mapping family 0.
 * @param {number} [channels=2] The channel count
 * @returns {Buffer}
 * @private
 */
function opusHead(channels = 2) {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1;
  head[9] = channels;
  head.writeUInt32LE(48_000, 12);
  return head;
}

/**
 * The OpusTags packet: a vendor string and no comments.
 * @private
 */
const OPUS_TAGS = (() => {
  const vendor = Buffer.from('discord.js-selfbot', 'utf8');
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
  tags.write('OpusTags', 0, 'latin1');
  tags.writeUInt32LE(vendor.length, 8);
  vendor.copy(tags, 12);
  return tags;
})();

module.exports = { HeaderType, OPUS_TAGS, OggOpusReader, SILENCE_FRAME, oggCrc, oggPage, opusHead, opusSamples };
