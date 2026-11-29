'use strict';

const { Buffer } = require('node:buffer');
const { MAX_PAYLOAD } = require('./H264');

const ObuType = { SequenceHeader: 1, TemporalDelimiter: 2, FrameHeader: 3, Frame: 6, TileList: 8, Padding: 15 };
const HAS_SIZE = 0x02;
const HAS_EXTENSION = 0x04;
// A temporal delimiter OBU with an empty size field.
const TEMPORAL_DELIMITER = Buffer.from([(ObuType.TemporalDelimiter << 3) | HAS_SIZE, 0]);

/**
 * Reads an unsigned LEB128 number.
 * @param {Buffer} buffer The bytes
 * @param {number} offset Where it starts
 * @returns {?{ value: number, length: number }}
 * @private
 */
function readLeb128(buffer, offset) {
  let value = 0;
  for (let index = 0; index < 8 && offset + index < buffer.length; index++) {
    const byte = buffer[offset + index];
    value += (byte & 0x7f) * 2 ** (7 * index);
    if (!(byte & 0x80)) return { value, length: index + 1 };
  }
  return null;
}

/**
 * Writes an unsigned LEB128 number in its shortest form.
 * @param {number} value The number
 * @returns {Buffer}
 * @private
 */
function writeLeb128(value) {
  const bytes = [];
  let rest = value;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte |= 0x80;
    bytes.push(byte);
  } while (rest > 0);
  return Buffer.from(bytes);
}

/**
 * Reads the OBUs of a frame. An OBU without a size field runs to the end of the frame.
 * @param {Buffer} frame The frame
 * @returns {?Array<{ header: number, extension: ?number, type: number, payload: Buffer }>}
 * @private
 */
function parseObus(frame) {
  const obus = [];
  let offset = 0;
  while (offset < frame.length) {
    const header = frame[offset];
    const extension = header & HAS_EXTENSION ? frame[offset + 1] : null;
    let start = offset + (extension === null ? 1 : 2);
    let end = frame.length;
    if (header & HAS_SIZE) {
      const size = readLeb128(frame, start);
      if (!size) return null;
      start += size.length;
      end = start + size.value;
    }
    if (start > frame.length || end > frame.length) return null;
    obus.push({ header, extension, type: (header >> 3) & 0x0f, payload: frame.subarray(start, end) });
    offset = end;
  }
  return obus;
}

const obuPrefix = (header, extension) => Buffer.from(extension === null ? [header] : [header, extension]);

/**
 * Splits an AV1 temporal unit into RTP payloads (the AV1 RTP payload format). Each OBU travels without its size
 * field, as a length-prefixed element (W = 0); an element too big for one packet continues in the next (the Y and Z
 * bits). The first packet of a keyframe sets N. Temporal delimiters, tile lists and padding are not sent.
 * @param {Buffer} frame The temporal unit (end-to-end encrypted or not)
 * @param {boolean} keyframe Whether it starts a coded video sequence
 * @param {number} [maxPayload] The largest payload
 * @returns {Buffer[]}
 * @private
 */
function packetize(frame, keyframe, maxPayload = MAX_PAYLOAD) {
  const obus = parseObus(frame) ?? [];
  const elements = obus
    .filter(
      obu => obu.type !== ObuType.TemporalDelimiter && obu.type !== ObuType.TileList && obu.type !== ObuType.Padding,
    )
    .map(obu => Buffer.concat([obuPrefix(obu.header & ~HAS_SIZE, obu.extension), obu.payload]));
  const packets = [];
  let parts = [];
  let size = 1;
  let continues = false;
  const flush = carriesOn => {
    packets.push({ starts: continues, carriesOn, parts });
    continues = carriesOn;
    parts = [];
    size = 1;
  };
  for (const element of elements) {
    let offset = 0;
    while (offset < element.length) {
      // Room for the piece and its length (two bytes covers any piece of a packet).
      const room = maxPayload - size - 2;
      if (room <= 0) {
        flush(false);
        continue;
      }
      const piece = element.subarray(offset, offset + room);
      const prefix = writeLeb128(piece.length);
      parts.push(prefix, piece);
      size += prefix.length + piece.length;
      offset += piece.length;
      if (offset < element.length) flush(true);
    }
  }
  if (parts.length) flush(false);
  return packets.map((packet, index) =>
    Buffer.concat([
      Buffer.from([(packet.starts ? 0x80 : 0) | (packet.carriesOn ? 0x40 : 0) | (index === 0 && keyframe ? 0x08 : 0)]),
      ...packet.parts,
    ]),
  );
}

/**
 * Whether an AV1 RTP payload starts a frame: its first element does not continue an OBU from the packet before.
 * @param {Buffer} payload The payload
 * @returns {boolean}
 * @private
 */
const isFrameStart = payload => payload.length > 1 && (payload[0] & 0x80) === 0;

/**
 * Rebuilds an AV1 frame from its RTP payloads, the way Discord's clients do: every OBU but the last gets its size
 * field back (shortest LEB128), and the last one stays without, since end-to-end encryption appends its trailer to
 * it. This is exactly the frame the sender encrypted.
 * @param {Buffer[]} payloads The payloads, in order
 * @returns {?Buffer} The frame, or `null` if an OBU is incomplete
 * @private
 */
function depacketize(payloads) {
  const elements = [];
  let pending = null;
  for (const payload of payloads) {
    if (!payload.length) return null;
    const aggregation = payload[0];
    const count = (aggregation >> 4) & 0x03;
    const pieces = [];
    let offset = 1;
    while (offset < payload.length) {
      // With W > 0 the last of W elements has no length; it runs to the end of the packet.
      if (count && pieces.length === count - 1) {
        pieces.push(payload.subarray(offset));
        break;
      }
      const length = readLeb128(payload, offset);
      if (!length) return null;
      offset += length.length;
      if (offset + length.value > payload.length) return null;
      pieces.push(payload.subarray(offset, offset + length.value));
      offset += length.value;
    }
    for (const [index, piece] of pieces.entries()) {
      if (index === 0 && aggregation & 0x80) {
        if (!pending) return null;
        pending.push(piece);
      } else {
        if (pending) return null;
        pending = [piece];
      }
      if (!(index === pieces.length - 1 && aggregation & 0x40)) {
        elements.push(Buffer.concat(pending));
        pending = null;
      }
    }
  }
  if (pending || !elements.length) return null;
  const parts = [];
  for (const [index, element] of elements.entries()) {
    if (!element.length) return null;
    const header = element[0];
    if (header & HAS_EXTENSION && element.length < 2) return null;
    const extension = header & HAS_EXTENSION ? element[1] : null;
    let payload = element.subarray(extension === null ? 1 : 2);
    if (header & HAS_SIZE) {
      const size = readLeb128(payload, 0);
      if (!size || size.length + size.value > payload.length) return null;
      payload = payload.subarray(size.length, size.length + size.value);
    }
    if (index === elements.length - 1) {
      parts.push(obuPrefix(header & ~HAS_SIZE, extension), payload);
    } else {
      parts.push(obuPrefix(header | HAS_SIZE, extension), writeLeb128(payload.length), payload);
    }
  }
  return Buffer.concat(parts);
}

/**
 * Whether a decoder can start at an AV1 frame: it carries a sequence header and a key frame (its frame header starts
 * with show_existing_frame 0 and frame_type KEY_FRAME, three zero bits).
 * @param {Buffer} frame The plain frame
 * @returns {boolean}
 * @private
 */
function isKeyframe(frame) {
  const obus = parseObus(frame) ?? [];
  const header = obus.find(obu => obu.type === ObuType.FrameHeader || obu.type === ObuType.Frame);
  return (
    obus.some(obu => obu.type === ObuType.SequenceHeader) &&
    header?.payload.length > 0 &&
    (header.payload[0] & 0xe0) === 0
  );
}

/**
 * Turns a received frame into a standard temporal unit for decoders: a temporal delimiter first, and a size field
 * on every OBU (the last one arrives without).
 * @param {Buffer} frame The decrypted frame
 * @returns {Buffer}
 * @private
 */
function toTemporalUnit(frame) {
  const obus = parseObus(frame);
  if (!obus) return frame;
  return Buffer.concat([
    TEMPORAL_DELIMITER,
    ...obus
      .filter(obu => obu.type !== ObuType.TemporalDelimiter)
      .flatMap(obu => [obuPrefix(obu.header | HAS_SIZE, obu.extension), writeLeb128(obu.payload.length), obu.payload]),
  ]);
}

module.exports = {
  ObuType,
  depacketize,
  isFrameStart,
  isKeyframe,
  packetize,
  parseObus,
  toTemporalUnit,
  writeLeb128,
};
