'use strict';

const { Buffer } = require('node:buffer');

const START_CODE = Buffer.from([0, 0, 0, 1]);
const START_CODE_3 = Buffer.from([0, 0, 1]);
const NalType = { NonIdr: 1, Idr: 5, Sei: 6, Sps: 7, Pps: 8, Aud: 9, Filler: 12, StapA: 24, FuA: 28 };
// RTP payloads above this size are split into FU-A fragments, which keeps each datagram (RTP header, encryption tag
// and nonce included) well under a typical 1200-byte path MTU.
const MAX_PAYLOAD = 1100;

const nalType = unit => unit[0] & 0x1f;

/**
 * Joins NAL units into an Annex-B frame with 4-byte start codes, the form the receiving side rebuilds (and the form
 * DAVE encrypts, so both ends agree on byte offsets).
 * @param {Buffer[]} units The NAL units
 * @returns {Buffer}
 * @private
 */
function toAnnexB(units) {
  return Buffer.concat(units.flatMap(unit => [START_CODE, unit]));
}

/**
 * Reads the NAL units of an Annex-B frame that uses 4-byte start codes. Trailing zero bytes are kept, because an
 * end-to-end encrypted unit may legitimately end in one.
 * @param {Buffer} frame The frame
 * @returns {Buffer[]}
 * @private
 */
function splitAnnexB(frame) {
  const units = [];
  let index = frame.indexOf(START_CODE);
  while (index !== -1) {
    const start = index + 4;
    const next = frame.indexOf(START_CODE, start);
    const end = next === -1 ? frame.length : next;
    if (end > start) units.push(frame.subarray(start, end));
    index = next;
  }
  return units;
}

/**
 * Checks whether any NAL unit in a 4-byte-start-code Annex-B frame matches `predicate` on its first header byte,
 * without allocating unit slices.
 * @param {Buffer} frame The frame
 * @param {Function} predicate Receives the first byte of each non-empty NAL unit
 * @returns {boolean}
 * @private
 */
function hasNalType(frame, predicate) {
  let index = frame.indexOf(START_CODE);
  while (index !== -1) {
    const start = index + 4;
    const next = frame.indexOf(START_CODE, start);
    const end = next === -1 ? frame.length : next;
    if (end > start && predicate(frame[start])) return true;
    index = next;
  }
  return false;
}

/**
 * Splits an encrypted frame back into its NAL units using the layout of the plaintext units. End-to-end encryption
 * keeps every start code and unit length and appends its trailer, which then belongs to the last unit.
 * @param {Buffer} encrypted The encrypted Annex-B frame
 * @param {Buffer[]} units The plaintext NAL units it was made from
 * @returns {?Buffer[]} `null` if the encrypted frame does not have that layout
 * @private
 */
function splitByLayout(encrypted, units) {
  const result = [];
  let offset = 0;
  for (const [index, unit] of units.entries()) {
    if (!encrypted.subarray(offset, offset + 4).equals(START_CODE)) return null;
    offset += 4;
    const end = index === units.length - 1 ? encrypted.length : offset + unit.length;
    if (end > encrypted.length || end - offset < unit.length) return null;
    result.push(encrypted.subarray(offset, end));
    offset = end;
  }
  return result;
}

// How H264 and H265 Annex-B streams split into frames: NAL unit type, slices, frame starts, units not sent, keyframes.
const AnnexBRules = {
  H264: {
    type: unit => unit[0] & 0x1f,
    isVcl: type => type === NalType.NonIdr || type === NalType.Idr,
    // A delimiter, parameter sets or SEI after a slice, or a slice whose first_mb_in_slice is 0 (Exp-Golomb 0 is a
    // single 1 bit).
    startsFrame: (unit, type) =>
      type === NalType.Aud ||
      type === NalType.Sei ||
      type === NalType.Sps ||
      type === NalType.Pps ||
      ((type === NalType.NonIdr || type === NalType.Idr) && unit.length > 1 && (unit[1] & 0x80) !== 0),
    dropped: type => type === NalType.Aud || type === NalType.Filler,
    isKeyframe: type => type === NalType.Idr,
  },
  H265: {
    type: unit => (unit[0] >> 1) & 0x3f,
    isVcl: type => type <= 31,
    // A delimiter (35), VPS, SPS or PPS (32 to 34) or a prefix SEI (39) after a slice, or a slice with
    // first_slice_segment_in_pic_flag set (the first bit after the two-byte header).
    startsFrame: (unit, type) =>
      (type >= 32 && type <= 35) || type === 39 || (type <= 31 && unit.length > 2 && (unit[2] & 0x80) !== 0),
    dropped: type => type === 35 || type === 38,
    // IRAP pictures: BLA, IDR and CRA.
    isKeyframe: type => type >= 16 && type <= 23,
  },
};

/**
 * Splits an H264 or H265 Annex-B byte stream (as written by `ffmpeg -f h264` or `-f hevc`) into access units, one
 * per frame.
 * @private
 */
class AccessUnitReader {
  /**
   * @param {string} [codec='H264'] `H264` or `H265`
   */
  constructor(codec = 'H264') {
    this.rules = AnnexBRules[codec];
    this.data = Buffer.alloc(0);
    this.scanFrom = 0;
    this.nalStart = -1;
    this.units = [];
    this.hasVcl = false;
  }

  /**
   * Adds bytes of the stream.
   * @param {Buffer} chunk The bytes
   * @returns {Array<{ units: Buffer[], keyframe: boolean }>} The frames these bytes completed
   */
  push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.data = this.data.length ? Buffer.concat([this.data, incoming]) : incoming;
    const frames = [];
    let index = this.scanFrom;
    while (index + 2 < this.data.length) {
      const found = this.data.indexOf(START_CODE_3, index);
      if (found === -1) {
        index = Math.max(index, this.data.length - 2);
        break;
      }
      if (this.nalStart >= 0) this.addUnit(trimTrailingZeros(this.data.subarray(this.nalStart, found)), frames);
      this.nalStart = found + 3;
      index = found + 3;
    }
    // Keep only the unit still being read (or, before the first start code, the bytes that could begin one).
    const keepFrom = this.nalStart >= 0 ? this.nalStart : Math.max(0, this.data.length - 2);
    this.data = this.data.subarray(keepFrom);
    this.scanFrom = Math.max(0, index - keepFrom);
    if (this.nalStart >= 0) this.nalStart = 0;
    return frames;
  }

  /**
   * Ends the stream.
   * @returns {Array<{ units: Buffer[], keyframe: boolean }>} The frames still buffered
   */
  end() {
    const frames = [];
    if (this.nalStart >= 0) this.addUnit(trimTrailingZeros(this.data.subarray(this.nalStart)), frames);
    this.flush(frames);
    this.data = Buffer.alloc(0);
    this.nalStart = -1;
    this.scanFrom = 0;
    return frames;
  }

  addUnit(unit, frames) {
    if (!unit.length) return;
    const { rules } = this;
    const type = rules.type(unit);
    if (rules.startsFrame(unit, type) && this.hasVcl) this.flush(frames);
    if (rules.dropped(type)) return;
    this.units.push(unit);
    if (rules.isVcl(type)) this.hasVcl = true;
  }

  flush(frames) {
    if (this.hasVcl) {
      frames.push({
        units: this.units,
        keyframe: this.units.some(unit => this.rules.isKeyframe(this.rules.type(unit))),
      });
    }
    this.units = [];
    this.hasVcl = false;
  }
}

function trimTrailingZeros(unit) {
  let end = unit.length;
  while (end > 0 && unit[end - 1] === 0) end--;
  return unit.subarray(0, end);
}

/**
 * Splits the NAL units of a frame into RTP payloads (RFC 6184, non-interleaved mode): small units go whole and large
 * ones as FU-A fragments.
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
    const header = unit[0];
    const indicator = (header & 0xe0) | NalType.FuA;
    const step = maxPayload - 2;
    for (let offset = 1; offset < unit.length; offset += step) {
      const end = Math.min(offset + step, unit.length);
      const fuHeader = (offset === 1 ? 0x80 : 0) | (end === unit.length ? 0x40 : 0) | (header & 0x1f);
      payloads.push(Buffer.concat([Buffer.from([indicator, fuHeader]), unit.subarray(offset, end)]));
    }
  }
  return payloads;
}

/**
 * Whether an H264 RTP payload can start a frame: a single NAL unit, an aggregation, or a unit's first fragment.
 * @param {Buffer} payload The payload
 * @returns {boolean}
 * @private
 */
function isFrameStart(payload) {
  if (!payload.length) return false;
  const type = payload[0] & 0x1f;
  if (type === NalType.FuA) return payload.length > 1 && (payload[1] & 0x80) !== 0;
  return type >= 1 && type <= NalType.StapA;
}

/**
 * Rebuilds a frame from its H264 RTP payloads, in order (single NAL units, STAP-A and FU-A).
 * @param {Buffer[]} payloads The payloads of one frame
 * @returns {?Buffer} The frame as Annex-B with 4-byte start codes, or `null` if a fragment is missing
 * @private
 */
function depacketize(payloads) {
  const parts = [];
  let fragment = null;
  for (const payload of payloads) {
    if (!payload.length) continue;
    const type = payload[0] & 0x1f;
    if (type === NalType.StapA) {
      if (fragment) return null;
      let offset = 1;
      while (offset + 2 <= payload.length) {
        const size = payload.readUInt16BE(offset);
        offset += 2;
        if (size === 0 || offset + size > payload.length) return null;
        parts.push(START_CODE, payload.subarray(offset, offset + size));
        offset += size;
      }
    } else if (type === NalType.FuA) {
      if (payload.length < 2) return null;
      const fuHeader = payload[1];
      if (fuHeader & 0x80) {
        if (fragment) return null;
        fragment = [Buffer.from([(payload[0] & 0xe0) | (fuHeader & 0x1f)])];
      }
      if (!fragment) return null;
      fragment.push(payload.subarray(2));
      if (fuHeader & 0x40) {
        parts.push(START_CODE, Buffer.concat(fragment));
        fragment = null;
      }
    } else if (type >= 1 && type <= 23) {
      if (fragment) return null;
      parts.push(START_CODE, payload);
    }
  }
  if (fragment || !parts.length) return null;
  return Buffer.concat(parts);
}

/**
 * Reads one access unit given whole (a timed frame), with 3- or 4-byte start codes.
 * @param {Buffer} data The access unit, as Annex-B
 * @param {string} [codec='H264'] `H264` or `H265`
 * @returns {{ units: Buffer[], keyframe: boolean }}
 * @private
 */
function readAccessUnit(data, codec = 'H264') {
  const reader = new AccessUnitReader(codec);
  const frames = [...reader.push(data), ...reader.end()];
  return { units: frames.flatMap(frame => frame.units), keyframe: frames.some(frame => frame.keyframe) };
}

module.exports = {
  AccessUnitReader,
  readAccessUnit,
  MAX_PAYLOAD,
  NalType,
  depacketize,
  hasNalType,
  isFrameStart,
  nalType,
  packetize,
  splitAnnexB,
  splitByLayout,
  toAnnexB,
};
