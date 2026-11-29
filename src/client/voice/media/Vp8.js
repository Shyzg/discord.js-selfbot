'use strict';

const { Buffer } = require('node:buffer');
const { MAX_PAYLOAD } = require('./H264');

/**
 * Splits a VP8 frame into RTP payloads (RFC 7741). Each payload starts with a descriptor carrying a 15-bit picture
 * id, as libwebrtc sends; the first one has the S bit for the start of partition 0.
 * @param {Buffer} frame The frame (end-to-end encrypted or not)
 * @param {number} pictureId The picture id of this frame
 * @param {number} [maxPayload] The largest payload
 * @returns {Buffer[]}
 * @private
 */
function packetize(frame, pictureId, maxPayload = MAX_PAYLOAD) {
  const step = maxPayload - 4;
  const payloads = [];
  for (let offset = 0; offset < frame.length; offset += step) {
    // X (extensions follow), S on the first packet, partition 0; then I (picture id), and M for 15 bits.
    const descriptor = Buffer.from([
      0x80 | (offset === 0 ? 0x10 : 0),
      0x80,
      0x80 | ((pictureId >> 8) & 0x7f),
      pictureId & 0xff,
    ]);
    payloads.push(Buffer.concat([descriptor, frame.subarray(offset, offset + step)]));
  }
  return payloads;
}

/**
 * The size of a VP8 payload descriptor.
 * @param {Buffer} payload The payload
 * @returns {number}
 * @private
 */
function descriptorLength(payload) {
  if (!(payload[0] & 0x80)) return 1;
  const extensions = payload[1];
  let length = 2;
  if (extensions & 0x80) length += payload[length] & 0x80 ? 2 : 1;
  // TL0PICIDX, then one byte for TID and KEYIDX.
  if (extensions & 0x40) length += 1;
  if (extensions & 0x30) length += 1;
  return length;
}

/**
 * Whether a VP8 RTP payload starts a frame: the S bit, in partition 0.
 * @param {Buffer} payload The payload
 * @returns {boolean}
 * @private
 */
const isFrameStart = payload => payload.length > 1 && (payload[0] & 0x10) !== 0 && (payload[0] & 0x07) === 0;

/**
 * Rebuilds a VP8 frame from its RTP payloads, in order.
 * @param {Buffer[]} payloads The payloads
 * @returns {?Buffer}
 * @private
 */
function depacketize(payloads) {
  if (!payloads.length || !isFrameStart(payloads[0])) return null;
  const parts = [];
  for (const payload of payloads) {
    const length = descriptorLength(payload);
    if (length > payload.length) return null;
    parts.push(payload.subarray(length));
  }
  return Buffer.concat(parts);
}

/**
 * Whether a VP8 frame is a keyframe: the P bit of its first byte is 0. End-to-end encryption leaves that byte clear.
 * @param {Buffer} frame The frame
 * @returns {boolean}
 * @private
 */
const isKeyframe = frame => frame.length > 0 && (frame[0] & 0x01) === 0;

module.exports = { depacketize, isFrameStart, isKeyframe, packetize };
