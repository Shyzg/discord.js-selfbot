'use strict';

const { Buffer } = require('node:buffer');
const { MAX_PAYLOAD } = require('./H264');

/**
 * Splits a VP9 frame into RTP payloads (RFC 9628, non-flexible mode, one spatial layer). End-to-end encryption covers
 * the whole frame, so everything a depacketizer needs is in the descriptor: a 15-bit picture id, whether the frame
 * refers to others (P), its first and last packet (B, E), and on a keyframe the resolution (the scalability structure).
 * @param {Buffer} frame The frame
 * @param {Object} info About the frame
 * @param {number} info.pictureId The picture id
 * @param {boolean} info.keyframe Whether it is a keyframe
 * @param {number} info.width The width of the video
 * @param {number} info.height The height of the video
 * @param {number} [maxPayload] The largest payload
 * @returns {Buffer[]}
 * @private
 */
function packetize(frame, { pictureId, keyframe, width, height }, maxPayload = MAX_PAYLOAD) {
  if (!frame.length) return [];
  // N_S 0 (one spatial layer), Y (resolutions follow), no picture group.
  const scalability = Buffer.from([0x10, (width >> 8) & 0xff, width & 0xff, (height >> 8) & 0xff, height & 0xff]);
  const payloads = [];
  let offset = 0;
  do {
    const first = offset === 0;
    const extra = first && keyframe ? scalability.length : 0;
    const end = Math.min(offset + maxPayload - 3 - extra, frame.length);
    const flags =
      0x80 | (keyframe ? 0 : 0x40) | (first ? 0x08 : 0) | (end === frame.length ? 0x04 : 0) | (extra ? 0x02 : 0);
    const descriptor = Buffer.from([flags, 0x80 | ((pictureId >> 8) & 0x7f), pictureId & 0xff]);
    payloads.push(Buffer.concat([descriptor, ...(extra ? [scalability] : []), frame.subarray(offset, end)]));
    offset = end;
  } while (offset < frame.length);
  return payloads;
}

/**
 * The size of a VP9 payload descriptor, in flexible or non-flexible mode.
 * @param {Buffer} payload The payload
 * @returns {number}
 * @private
 */
function descriptorLength(payload) {
  if (!payload.length) return 1;
  const flags = payload[0];
  let length = 1;
  if (flags & 0x80) {
    if (length >= payload.length) return payload.length + 1;
    length += payload[length] & 0x80 ? 2 : 1;
  }
  // Layer indices, plus TL0PICIDX in non-flexible mode.
  if (flags & 0x20) length += flags & 0x10 ? 1 : 2;
  // Up to three reference indices in flexible mode, each with a "more follow" bit.
  if (flags & 0x10 && flags & 0x40) {
    for (let count = 0; count < 3; count++) {
      if (length >= payload.length) return payload.length + 1;
      const more = payload[length] & 0x01;
      length++;
      if (!more) break;
    }
  }
  if (flags & 0x02) {
    if (length >= payload.length) return payload.length + 1;
    const structure = payload[length];
    length++;
    if (structure & 0x10) length += ((structure >> 5) + 1) * 4;
    if (structure & 0x08) {
      if (length >= payload.length) return payload.length + 1;
      const pictures = payload[length];
      length++;
      for (let index = 0; index < pictures; index++) {
        if (length >= payload.length) return payload.length + 1;
        const references = (payload[length] >> 2) & 0x03;
        length += 1 + references;
      }
    }
  }
  return length;
}

/**
 * Whether a VP9 RTP payload starts a frame (the B bit).
 * @param {Buffer} payload The payload
 * @returns {boolean}
 * @private
 */
const isFrameStart = payload => payload.length > 1 && (payload[0] & 0x08) !== 0;

/**
 * Rebuilds a VP9 frame from its RTP payloads, in order.
 * @param {Buffer[]} payloads The payloads
 * @returns {?Buffer}
 * @private
 */
function depacketize(payloads) {
  if (!payloads.length || !isFrameStart(payloads[0]) || !payloads.at(-1).length || !(payloads.at(-1)[0] & 0x04)) {
    return null;
  }
  const parts = [];
  for (const payload of payloads) {
    const length = descriptorLength(payload);
    if (length > payload.length) return null;
    parts.push(payload.subarray(length));
  }
  const frame = Buffer.concat(parts);
  return frame.length ? frame : null;
}

/**
 * Whether a plain VP9 frame is a keyframe, from its uncompressed header (frame_type 0).
 * @param {Buffer} frame The frame
 * @returns {boolean}
 * @private
 */
function isKeyframeData(frame) {
  if (!frame.length) return false;
  const byte = frame[0];
  // frame_marker (2 bits), profile (2 bits, and a reserved bit for profile 3), show_existing_frame, frame_type.
  if (byte >> 6 !== 2) return false;
  const profile = ((byte >> 5) & 1) | (((byte >> 4) & 1) << 1);
  const shift = profile === 3 ? 2 : 3;
  if ((byte >> shift) & 1) return false;
  return ((byte >> (shift - 1)) & 1) === 0;
}

module.exports = { depacketize, isFrameStart, isKeyframeData, packetize };
