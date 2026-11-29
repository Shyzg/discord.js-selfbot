'use strict';

const Av1 = require('./Av1');
const H264 = require('./H264');
const H265 = require('./H265');
const Vp8 = require('./Vp8');
const Vp9 = require('./Vp9');

const OPUS_PAYLOAD_TYPE = 120;
const identity = frame => frame;

// H264 and H265 frames are NAL units: end-to-end encryption keeps their layout, so the encrypted frame splits back
// along the plaintext units (and, should that ever fail, along its start codes).
const splitUnits = (wire, frame, state) => {
  const units = H264.splitByLayout(wire, frame.units);
  if (units) return units;
  state.onLayoutFallback?.();
  return H264.splitAnnexB(wire);
};

/**
 * What a stream media connection needs to know about each video codec. Payload types 101 to 110 avoid 96, which is
 * kept for probe packets.
 * @private
 */
const VideoCodecs = {
  H264: {
    name: 'H264',
    payloadType: 101,
    rtxPayloadType: 102,
    // Input: an Annex-B byte stream, or one access unit per timed frame.
    input: 'annexb',
    plain: frame => H264.toAnnexB(frame.units),
    packetize: (wire, frame, state) => H264.packetize(splitUnits(wire, frame, state)),
    depacketize: H264.depacketize,
    isFrameStart: H264.isFrameStart,
    isKeyframe: frame => H264.splitAnnexB(frame).some(unit => H264.nalType(unit) === H264.NalType.Idr),
    output: identity,
  },
  H265: {
    name: 'H265',
    payloadType: 103,
    rtxPayloadType: 104,
    input: 'annexb',
    plain: frame => H264.toAnnexB(frame.units),
    packetize: (wire, frame, state) => H265.packetize(splitUnits(wire, frame, state)),
    depacketize: H265.depacketize,
    isFrameStart: H265.isFrameStart,
    isKeyframe: frame => H264.splitAnnexB(frame).some(unit => H265.nalType(unit) >= 16 && H265.nalType(unit) <= 23),
    output: identity,
  },
  VP8: {
    name: 'VP8',
    payloadType: 105,
    rtxPayloadType: 106,
    // Input: an IVF stream, or one frame per timed frame.
    input: 'ivf',
    plain: frame => frame.data,
    packetize: (wire, _frame, state) => Vp8.packetize(wire, state.pictureId),
    depacketize: Vp8.depacketize,
    isFrameStart: Vp8.isFrameStart,
    isKeyframe: frame => Vp8.isKeyframe(frame),
    readKeyframe: Vp8.isKeyframe,
    output: identity,
  },
  VP9: {
    name: 'VP9',
    payloadType: 107,
    rtxPayloadType: 108,
    input: 'ivf',
    plain: frame => frame.data,
    packetize: (wire, frame, state) =>
      Vp9.packetize(wire, {
        pictureId: state.pictureId,
        keyframe: frame.keyframe,
        // The size the input says it has, else the one given to goLive.
        width: frame.width || state.width,
        height: frame.height || state.height,
      }),
    depacketize: Vp9.depacketize,
    isFrameStart: Vp9.isFrameStart,
    // The frame is fully encrypted end to end, so the descriptor tells.
    isKeyframe: (_frame, payloads) => Vp9.isKeyframe(payloads),
    readKeyframe: Vp9.isKeyframeData,
    output: identity,
  },
  AV1: {
    name: 'AV1',
    payloadType: 109,
    rtxPayloadType: 110,
    input: 'ivf',
    plain: frame => frame.data,
    packetize: (wire, frame) => Av1.packetize(wire, frame.keyframe),
    depacketize: Av1.depacketize,
    isFrameStart: Av1.isFrameStart,
    isKeyframe: frame => Av1.isKeyframe(frame),
    readKeyframe: Av1.isKeyframe,
    // Decoders want a temporal delimiter and a size on every OBU.
    output: Av1.toTemporalUnit,
  },
};

/**
 * The codecs a viewer accepts by default, most wanted first.
 * @private
 */
const DEFAULT_VIEWER_CODECS = ['H264', 'VP8', 'VP9', 'H265', 'AV1'];

/**
 * The `codecs` of a Select Protocol: Opus, and the video codecs in order of preference (priorities are unique
 * multiples of 1000, the lowest wanted most).
 * @param {string[]} names The video codecs
 * @param {boolean} encode Whether this connection sends them
 * @returns {Object[]}
 * @private
 */
function codecList(names, encode) {
  return [
    { name: 'opus', type: 'audio', priority: 1000, payload_type: OPUS_PAYLOAD_TYPE },
    ...names.map((name, index) => ({
      name,
      type: 'video',
      priority: (index + 1) * 1000,
      payload_type: VideoCodecs[name].payloadType,
      rtx_payload_type: VideoCodecs[name].rtxPayloadType,
      encode,
      decode: true,
    })),
  ];
}

module.exports = { DEFAULT_VIEWER_CODECS, OPUS_PAYLOAD_TYPE, VideoCodecs, codecList };
