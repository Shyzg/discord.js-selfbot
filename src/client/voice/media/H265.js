'use strict';

const { Buffer } = require('node:buffer');
const { MAX_PAYLOAD } = require('./H264');

// RFC 7798 payload structures: aggregation packets and fragmentation units.
const AGGREGATION = 48;
const FRAGMENT = 49;
const START_CODE = Buffer.from([0, 0, 0, 1]);

const nalType = unit => (unit[0] >> 1) & 0x3f;

/**
 * Splits the NAL units of an H265 frame into RTP payloads (RFC 7798): small units go whole and large ones as
 * fragmentation units.
 * @param {Buffer[]} units The NAL units
 * @param {number} [maxPayload] The largest payload
 * @returns {Buffer[]}
 * @private
 */
function packetize(units, maxPayload = MAX_PAYLOAD) {
  const payloads = [];
  for (const unit of units) {
    if (unit.length <= maxPayload) {
      payloads.push(unit);
      continue;
    }
    // The payload header keeps the unit's F bit, layer id and temporal id, with type 49.
    const header = Buffer.from([(unit[0] & 0x81) | (FRAGMENT << 1), unit[1]]);
    const type = nalType(unit);
    const step = maxPayload - 3;
    for (let offset = 2; offset < unit.length; offset += step) {
      const end = Math.min(offset + step, unit.length);
      const fuHeader = (offset === 2 ? 0x80 : 0) | (end === unit.length ? 0x40 : 0) | type;
      payloads.push(Buffer.concat([header, Buffer.from([fuHeader]), unit.subarray(offset, end)]));
    }
  }
  return payloads;
}

/**
 * Whether an H265 RTP payload can start a frame: a single NAL unit, an aggregation, or a unit's first fragment.
 * @param {Buffer} payload The payload
 * @returns {boolean}
 * @private
 */
function isFrameStart(payload) {
  if (payload.length < 3) return false;
  const type = nalType(payload);
  if (type === FRAGMENT) return (payload[2] & 0x80) !== 0;
  return type <= AGGREGATION;
}

/**
 * Rebuilds a frame from its H265 RTP payloads, in order.
 * @param {Buffer[]} payloads The payloads of one frame
 * @returns {?Buffer} The frame as Annex-B with 4-byte start codes, or `null` if a fragment is missing
 * @private
 */
function depacketize(payloads) {
  const parts = [];
  let fragment = null;
  for (const payload of payloads) {
    if (payload.length < 2) continue;
    const type = nalType(payload);
    if (type === AGGREGATION) {
      if (fragment) return null;
      let offset = 2;
      while (offset + 2 <= payload.length) {
        const size = payload.readUInt16BE(offset);
        offset += 2;
        if (size === 0 || offset + size > payload.length) return null;
        parts.push(START_CODE, payload.subarray(offset, offset + size));
        offset += size;
      }
    } else if (type === FRAGMENT) {
      if (payload.length < 3) return null;
      const fuHeader = payload[2];
      if (fuHeader & 0x80) {
        if (fragment) return null;
        fragment = [Buffer.from([(payload[0] & 0x81) | ((fuHeader & 0x3f) << 1), payload[1]])];
      }
      if (!fragment) return null;
      fragment.push(payload.subarray(3));
      if (fuHeader & 0x40) {
        parts.push(START_CODE, Buffer.concat(fragment));
        fragment = null;
      }
    } else if (type < AGGREGATION) {
      if (fragment) return null;
      parts.push(START_CODE, payload);
    }
  }
  if (fragment || !parts.length) return null;
  return Buffer.concat(parts);
}

module.exports = { depacketize, isFrameStart, nalType, packetize };
