'use strict';

const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');

const RTP_VERSION = 2;
const AUTH_TAG_LENGTH = 16;
const NONCE_LENGTH = 4;
// RTCP packet types 200-206 read as payload types 72-78 once the marker bit is masked off.
const RTCP_PAYLOAD_TYPES = new Set([72, 73, 74, 75, 76, 77, 78]);
// Seconds between 1900 (NTP) and 1970 (Unix).
const NTP_EPOCH_OFFSET = 2_208_988_800;

/**
 * Builds a 12-byte RTP header (RFC 3550) without CSRCs or extensions.
 * @param {Object} fields The header fields
 * @param {number} fields.payloadType The payload type
 * @param {number} fields.sequence The sequence number
 * @param {number} fields.timestamp The RTP timestamp
 * @param {number} fields.ssrc The SSRC
 * @param {boolean} [fields.marker=false] Whether the marker bit is set
 * @returns {Buffer}
 * @private
 */
function rtpHeader({ payloadType, sequence, timestamp, ssrc, marker = false }) {
  const header = Buffer.alloc(12);
  header[0] = RTP_VERSION << 6;
  header[1] = (marker ? 0x80 : 0) | payloadType;
  header.writeUInt16BE(sequence & 0xffff, 2);
  header.writeUInt32BE(timestamp >>> 0, 4);
  header.writeUInt32BE(ssrc >>> 0, 8);
  return header;
}

/**
 * Reads an RTP header. Returns `null` for RTCP and anything that is not RTP.
 * @param {Buffer} packet The packet
 * @returns {?Object}
 * @private
 */
function parseRtpHeader(packet) {
  if (packet.length < 12 || packet[0] >> 6 !== RTP_VERSION) return null;
  const payloadType = packet[1] & 0x7f;
  if (RTCP_PAYLOAD_TYPES.has(payloadType)) return null;
  return {
    padding: Boolean(packet[0] & 0x20),
    extension: Boolean(packet[0] & 0x10),
    csrcCount: packet[0] & 0x0f,
    marker: Boolean(packet[1] & 0x80),
    payloadType,
    sequence: packet.readUInt16BE(2),
    timestamp: packet.readUInt32BE(4),
    ssrc: packet.readUInt32BE(8),
  };
}

/**
 * Transport encryption of Discord's `aead_aes256_gcm_rtpsize` mode. The RTP header (with its CSRCs and the 4-byte
 * extension header) is authenticated but not encrypted, the extension body and the payload are encrypted, and the
 * packet ends with the 16-byte tag and a 4-byte big-endian nonce counter.
 * @private
 */
class RtpCrypto {
  constructor(secretKey) {
    this.key = Buffer.from(secretKey);
    this.counter = 0;
    this._encNonce = Buffer.alloc(12);
    this._decNonce = Buffer.alloc(12);
  }

  nextNonce() {
    this.counter = (this.counter + 1) >>> 0;
    this._encNonce.writeUInt32BE(this.counter, 0);
    return this._encNonce;
  }

  seal(additionalData, plaintext) {
    const nonce = this.nextNonce();
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(additionalData);
    const encrypted = cipher.update(plaintext);
    cipher.final();
    return Buffer.concat([additionalData, encrypted, cipher.getAuthTag(), nonce.subarray(0, NONCE_LENGTH)]);
  }

  open(packet, headerLength) {
    if (packet.length < headerLength + AUTH_TAG_LENGTH + NONCE_LENGTH) return null;
    packet.copy(this._decNonce, 0, packet.length - NONCE_LENGTH);
    const tagStart = packet.length - NONCE_LENGTH - AUTH_TAG_LENGTH;
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, this._decNonce);
    decipher.setAAD(packet.subarray(0, headerLength));
    decipher.setAuthTag(packet.subarray(tagStart, tagStart + AUTH_TAG_LENGTH));
    try {
      const plain = decipher.update(packet.subarray(headerLength, tagStart));
      decipher.final();
      return plain;
    } catch {
      return null;
    }
  }

  /**
   * Encrypts an RTP packet.
   * @param {Buffer} header The RTP header, from {@link rtpHeader}
   * @param {Buffer} payload The payload
   * @returns {Buffer}
   */
  encryptRtp(header, payload) {
    return this.seal(header, payload);
  }

  /**
   * Decrypts an RTP packet.
   * @param {Buffer} packet The packet
   * @returns {?{ header: Object, payload: Buffer }} `null` if it is not RTP or does not authenticate
   */
  decryptRtp(packet) {
    const header = parseRtpHeader(packet);
    if (!header) return null;
    let headerLength = 12 + header.csrcCount * 4;
    let extensionWords = 0;
    if (header.extension) {
      if (packet.length < headerLength + 4) return null;
      extensionWords = packet.readUInt16BE(headerLength + 2);
      headerLength += 4;
    }
    let payload = this.open(packet, headerLength);
    if (!payload) return null;
    if (extensionWords * 4 > payload.length) return null;
    payload = payload.subarray(extensionWords * 4);
    if (header.padding) {
      if (!payload.length) return null;
      const padding = payload[payload.length - 1];
      if (padding === 0 || padding > payload.length) return null;
      payload = payload.subarray(0, payload.length - padding);
    }
    return { header, payload };
  }

  /**
   * Encrypts an RTCP packet: its first 8 bytes (header and sender SSRC) are authenticated, the rest encrypted.
   * @param {Buffer} packet The RTCP packet
   * @returns {Buffer}
   */
  encryptRtcp(packet) {
    return this.seal(packet.subarray(0, 8), packet.subarray(8));
  }

  /**
   * Decrypts an RTCP packet (possibly compound).
   * @param {Buffer} packet The packet
   * @returns {?Buffer} The plain RTCP, or `null` if it does not authenticate
   */
  decryptRtcp(packet) {
    const body = this.open(packet, 8);
    return body ? Buffer.concat([packet.subarray(0, 8), body]) : null;
  }
}

/**
 * The difference between two 16-bit RTP sequence numbers, across the wrap.
 * @param {number} a A sequence number
 * @param {number} b Another sequence number
 * @returns {number} Positive when `a` comes after `b`
 * @private
 */
const sequenceDiff = (a, b) => ((a - b + 0x8000) & 0xffff) - 0x8000;

/**
 * Whether a datagram is RTCP: RTCP packet types 200-206 sit where RTP has its marker bit and payload type.
 * @param {Buffer} packet The datagram
 * @returns {boolean}
 * @private
 */
const isRtcp = packet => packet.length >= 8 && packet[0] >> 6 === RTP_VERSION && packet[1] >= 200 && packet[1] <= 206;

/**
 * Splits a compound RTCP packet into its packets.
 * @param {Buffer} buffer The plain RTCP
 * @returns {Array<{ type: number, count: number, packet: Buffer }>} `count` is the report count, or the feedback
 * message type for feedback packets
 * @private
 */
function parseRtcp(buffer) {
  const packets = [];
  let offset = 0;
  while (offset + 4 <= buffer.length && buffer[offset] >> 6 === RTP_VERSION) {
    const length = (buffer.readUInt16BE(offset + 2) + 1) * 4;
    if (offset + length > buffer.length) break;
    packets.push({
      type: buffer[offset + 1],
      count: buffer[offset] & 0x1f,
      packet: buffer.subarray(offset, offset + length),
    });
    offset += length;
  }
  return packets;
}

/**
 * Reads the report blocks of a Sender Report (200) or Receiver Report (201).
 * @param {{ type: number, count: number, packet: Buffer }} rtcp The packet, from {@link parseRtcp}
 * @returns {Array<{ ssrc: number, fractionLost: number, jitter: number }>}
 * @private
 */
function parseReportBlocks({ type, count, packet }) {
  const blocks = [];
  let offset = type === 200 ? 28 : 8;
  for (let index = 0; index < count && offset + 24 <= packet.length; index++, offset += 24) {
    blocks.push({
      ssrc: packet.readUInt32BE(offset),
      fractionLost: packet[offset + 4] / 256,
      jitter: packet.readUInt32BE(offset + 12),
    });
  }
  return blocks;
}

/**
 * Reads a Generic NACK (RFC 4585 section 6.2.1: RTPFB, feedback message type 1).
 * @param {Buffer} packet The packet
 * @returns {{ mediaSsrc: number, sequences: number[] }}
 * @private
 */
function parseGenericNack(packet) {
  if (packet.length < 12) return { mediaSsrc: 0, sequences: [] };
  const sequences = [];
  for (let offset = 12; offset + 4 <= packet.length; offset += 4) {
    const pid = packet.readUInt16BE(offset);
    const bitmask = packet.readUInt16BE(offset + 2);
    sequences.push(pid);
    for (let bit = 0; bit < 16; bit++) if (bitmask & (1 << bit)) sequences.push((pid + bit + 1) & 0xffff);
  }
  return { mediaSsrc: packet.readUInt32BE(8), sequences };
}

/**
 * Builds a Generic NACK asking for lost packets of a media SSRC.
 * @param {number} senderSsrc The SSRC of the client asking
 * @param {number} mediaSsrc The SSRC of the media
 * @param {number[]} sequences The lost sequence numbers
 * @returns {Buffer}
 * @private
 */
function genericNack(senderSsrc, mediaSsrc, sequences) {
  const sorted = [...new Set(sequences)].sort((a, b) => sequenceDiff(a, b));
  const entries = [];
  for (const sequence of sorted) {
    const last = entries.at(-1);
    const offset = last ? sequenceDiff(sequence, last.pid) : 0;
    if (last && offset >= 1 && offset <= 16) last.bitmask |= 1 << (offset - 1);
    else entries.push({ pid: sequence, bitmask: 0 });
  }
  const packet = Buffer.alloc(12 + entries.length * 4);
  packet[0] = (RTP_VERSION << 6) | 1;
  packet[1] = 205;
  packet.writeUInt16BE(packet.length / 4 - 1, 2);
  packet.writeUInt32BE(senderSsrc >>> 0, 4);
  packet.writeUInt32BE(mediaSsrc >>> 0, 8);
  for (const [index, { pid, bitmask }] of entries.entries()) {
    packet.writeUInt16BE(pid, 12 + index * 4);
    packet.writeUInt16BE(bitmask, 14 + index * 4);
  }
  return packet;
}

/**
 * Builds an RTCP Sender Report (RFC 3550 section 6.4.1) without report blocks.
 * @param {Object} fields The report fields
 * @param {number} fields.ssrc The sender SSRC
 * @param {number} fields.rtpTimestamp The RTP timestamp matching `now`
 * @param {number} fields.packetCount The packets sent so far
 * @param {number} fields.octetCount The payload bytes sent so far
 * @param {number} [fields.now=Date.now()] The wall clock time, in milliseconds
 * @returns {Buffer}
 * @private
 */
function senderReport({ ssrc, rtpTimestamp, packetCount, octetCount, now = Date.now() }) {
  const report = Buffer.alloc(28);
  report[0] = RTP_VERSION << 6;
  report[1] = 200;
  // Length in 32-bit words, minus one.
  report.writeUInt16BE(6, 2);
  report.writeUInt32BE(ssrc >>> 0, 4);
  const seconds = Math.floor(now / 1000) + NTP_EPOCH_OFFSET;
  const fraction = Math.floor(((now % 1000) / 1000) * 2 ** 32);
  report.writeUInt32BE(seconds >>> 0, 8);
  report.writeUInt32BE(fraction >>> 0, 12);
  report.writeUInt32BE(rtpTimestamp >>> 0, 16);
  report.writeUInt32BE(packetCount >>> 0, 20);
  report.writeUInt32BE(octetCount >>> 0, 24);
  return report;
}

/**
 * Builds an RTCP Picture Loss Indication (RFC 4585 section 6.3.1), which asks a sender for a keyframe. Discord's
 * senders make keyframes on request rather than at a fixed interval.
 * @param {number} senderSsrc The SSRC of the client sending the request
 * @param {number} mediaSsrc The SSRC of the video that needs a keyframe
 * @returns {Buffer}
 * @private
 */
function pictureLossIndication(senderSsrc, mediaSsrc) {
  const packet = Buffer.alloc(12);
  // Feedback message type 1 (PLI) of the payload-specific feedback packet type (206).
  packet[0] = (RTP_VERSION << 6) | 1;
  packet[1] = 206;
  packet.writeUInt16BE(2, 2);
  packet.writeUInt32BE(senderSsrc >>> 0, 4);
  packet.writeUInt32BE(mediaSsrc >>> 0, 8);
  return packet;
}

module.exports = {
  RtpCrypto,
  genericNack,
  isRtcp,
  parseGenericNack,
  parseReportBlocks,
  parseRtcp,
  pictureLossIndication,
  rtpHeader,
  senderReport,
  sequenceDiff,
};
