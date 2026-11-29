'use strict';

const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const Av1 = require('../src/client/voice/media/Av1');
const { VideoCodecs, codecList } = require('../src/client/voice/media/Codecs');
const H264 = require('../src/client/voice/media/H264');
const H265 = require('../src/client/voice/media/H265');
const { IvfReader } = require('../src/client/voice/media/Ivf');
const { MediaConnection, VoiceOpcodes } = require('../src/client/voice/media/MediaConnection');
const { RtpCrypto, isRtcp, rtpHeader } = require('../src/client/voice/media/Rtp');
const Vp8 = require('../src/client/voice/media/Vp8');
const Vp9 = require('../src/client/voice/media/Vp9');

const TRAILER = Buffer.from([0x12, 0x34, 0x00, 0x08, 0xfa, 0xfa]);
// Six frames of 128x72 video at 10 fps, encoded by ffmpeg (libx265, libvpx, libvpx-vp9, libsvtav1) with a
// keyframe every three frames.
const SAMPLES = { H265: 'h265.hevc', VP8: 'vp8.ivf', VP9: 'vp9.ivf', AV1: 'av1.ivf' };
const KEYFRAMES = [true, false, false, true, false, false];

function sample(name) {
  const data = readFileSync(path.join(__dirname, 'fixtures', SAMPLES[name]));
  const codec = VideoCodecs[name];
  if (codec.input === 'annexb') {
    const reader = new H264.AccessUnitReader(name);
    return [...reader.push(data), ...reader.end()];
  }
  return new IvfReader(name).push(data).map(frame => ({ ...frame, keyframe: codec.readKeyframe(frame.data) }));
}

// What DAVE makes of an AV1 frame before encrypting it: no temporal delimiter, and no size on the last OBU.
function daveForm(frame) {
  const obus = Av1.parseObus(frame).filter(obu => obu.type !== Av1.ObuType.TemporalDelimiter);
  return Buffer.concat(
    obus.flatMap((obu, index) => {
      const last = index === obus.length - 1;
      const header = [
        last ? obu.header & ~0x02 : obu.header | 0x02,
        ...(obu.extension === null ? [] : [obu.extension]),
      ];
      return [Buffer.from(header), last ? Buffer.alloc(0) : Av1.writeLeb128(obu.payload.length), obu.payload];
    }),
  );
}

const fakeDavey = {
  DAVE_PROTOCOL_VERSION: 1,
  MediaType: { AUDIO: 0, VIDEO: 1 },
  Codec: { OPUS: 1, VP8: 2, VP9: 3, H264: 4, H265: 5, AV1: 6 },
  DAVESession: class {
    constructor() {
      this.ready = true;
      this.voicePrivacyCode = '';
    }
    getSerializedKeyPackage() {
      return Buffer.from('key-package');
    }
    setExternalSender() {}
    processProposals() {
      return {};
    }
    processCommit() {}
    processWelcome() {}
    reinit() {}
    reset() {}
    setPassthroughMode() {}
    canPassthrough() {
      return true;
    }
    encrypt(_type, codec, frame) {
      return Buffer.concat([codec === fakeDavey.Codec.AV1 ? daveForm(frame) : frame, TRAILER]);
    }
    decrypt(_userId, _type, frame) {
      if (!frame.subarray(-TRAILER.length).equals(TRAILER)) throw new Error('not encrypted');
      return frame.subarray(0, frame.length - TRAILER.length);
    }
  },
};

const description = {
  mode: 'aead_aes256_gcm_rtpsize',
  secret_key: [...Buffer.alloc(32, 7)],
  dave_protocol_version: 1,
};

function connect(role, options = {}) {
  const connection = new MediaConnection({
    endpoint: 'rtc.example',
    token: 'token',
    serverId: '500',
    sessionId: 'voice-session',
    userId: role === 'owner' ? '2' : '1',
    daveGroupId: '499',
    role,
    davey: fakeDavey,
    ...options,
  });
  connection.send = () => {};
  connection.sendBinary = () => {};
  connection.udpSent = [];
  connection.sendUdp = packet => connection.udpSent.push(packet);
  Object.assign(connection, { audioSsrc: role === 'owner' ? 20 : 11, videoSsrc: 21, rtxSsrc: 31 });
  connection.layer = { type: 'video', rid: '100', ssrc: 21, rtx_ssrc: 31 };
  return connection;
}

test('each sample reads into its frames, with keyframes where the encoder put them', () => {
  for (const name of Object.keys(SAMPLES)) {
    const frames = sample(name);
    assert.deepEqual(
      frames.map(frame => frame.keyframe),
      KEYFRAMES,
      name,
    );
    // IVF frame times, in milliseconds, set the pace.
    if (name !== 'H265')
      assert.deepEqual(
        frames.map(frame => frame.time),
        [0, 100, 200, 300, 400, 500],
        name,
      );
  }
  // x265 makes its second keyframe a CRA picture, which a decoder can start at like an IDR.
  assert.deepEqual(
    sample('H265')
      .filter(frame => frame.keyframe)
      .map(frame => H265.nalType(frame.units.at(-1))),
    [20, 21],
  );
  assert.throws(() => new IvfReader('VP9').push(readFileSync(path.join(__dirname, 'fixtures', 'vp8.ivf'))), {
    code: 'StreamInputInvalid',
  });
});

test('every codec gets its frames back after packetizing, whatever the payload size', () => {
  const starts = (payloads, isFrameStart) => payloads.map(payload => isFrameStart(payload));
  for (const maxPayload of [100, H264.MAX_PAYLOAD]) {
    for (const [index, { units }] of sample('H265').entries()) {
      const payloads = H265.packetize(units, maxPayload);
      assert.ok(payloads.every(payload => payload.length <= maxPayload));
      assert.ok(H265.depacketize(payloads).equals(H264.toAnnexB(units)), `H265 frame ${index}`);
      // Each unit has one payload that can start a frame: itself, or its first fragment.
      assert.equal(payloads.filter(payload => H265.isFrameStart(payload)).length, units.length);
      const fragment = payloads.findIndex(payload => H265.nalType(payload) === 49);
      if (fragment >= 0) assert.equal(H265.depacketize(payloads.toSpliced(fragment, 1)), null, 'a fragment is missing');
    }
    for (const [index, { data }] of sample('VP8').entries()) {
      const payloads = Vp8.packetize(data, 0x7ffe + index, maxPayload);
      assert.ok(payloads.every(payload => payload.length <= maxPayload));
      assert.deepEqual(
        starts(payloads, Vp8.isFrameStart),
        payloads.map((_, at) => at === 0),
      );
      assert.ok(Vp8.depacketize(payloads).equals(data), `VP8 frame ${index}`);
    }
    for (const [index, { data, keyframe }] of sample('VP9').entries()) {
      const payloads = Vp9.packetize(data, { pictureId: index, keyframe, width: 128, height: 72 }, maxPayload);
      assert.ok(payloads.every(payload => payload.length <= maxPayload));
      assert.deepEqual(
        starts(payloads, Vp9.isFrameStart),
        payloads.map((_, at) => at === 0),
      );
      assert.ok(Vp9.depacketize(payloads).equals(data), `VP9 frame ${index}`);
      // VP9 is encrypted whole end to end, so the payload descriptor tells a keyframe.
      assert.equal(Vp9.isKeyframe(payloads), keyframe);
      assert.equal(Vp9.depacketize(payloads.slice(0, -1)), null, 'the last packet is missing');
    }
    for (const [index, { data, keyframe }] of sample('AV1').entries()) {
      const payloads = Av1.packetize(data, keyframe, maxPayload);
      assert.ok(payloads.every(payload => payload.length <= maxPayload));
      // A packet that goes on with an OBU (Z) cannot start a frame.
      assert.ok(
        starts(payloads, Av1.isFrameStart).every((start, at) => start === (at === 0 || !(payloads[at][0] & 0x80))),
      );
      assert.equal((payloads[0][0] & 0x08) !== 0, keyframe, 'N marks a new coded video sequence');
      // A viewer rebuilds exactly what DAVE encrypted, trailer included; decoders get the temporal unit back.
      const encrypted = Buffer.concat([daveForm(data), TRAILER]);
      assert.ok(
        Av1.depacketize(Av1.packetize(encrypted, keyframe, maxPayload)).equals(encrypted),
        `AV1 frame ${index}`,
      );
      const received = Av1.depacketize(payloads);
      assert.ok(received.equals(daveForm(data)));
      assert.ok(Av1.toTemporalUnit(received).equals(data));
    }
  }
});

test('an AV1 viewer reads what libwebrtc sends: counted elements, and OBUs that keep their size', () => {
  // A sequence header and a frame OBU, neither with a size field.
  const sequenceHeader = Buffer.from([0x08, 0x00, 0x00, 0x00, 0x02, 0xaf]);
  const frame = Buffer.from([0x30, 0x10, 0x01, 0x02, 0x03]);
  // W = 2: the first element has a length, the last runs to the end of the packet.
  const counted = Buffer.concat([Buffer.from([0x28, sequenceHeader.length]), sequenceHeader, frame]);
  assert.ok(
    Av1.depacketize([counted]).equals(Buffer.concat([Buffer.from([0x0a, 5]), sequenceHeader.subarray(1), frame])),
    'every OBU but the last gets its size',
  );
  // An element sent with its own size field, split over two packets (Y, then Z).
  const sized = Buffer.from([0x32, 0x04, 0x01, 0x02, 0x03, 0x04]);
  const packets = [
    Buffer.concat([Buffer.from([0x40, 3]), sized.subarray(0, 3)]),
    Buffer.concat([Buffer.from([0x80, 3]), sized.subarray(3)]),
  ];
  assert.ok(
    Av1.depacketize(packets).equals(Buffer.from([0x30, 0x01, 0x02, 0x03, 0x04])),
    'the last OBU loses its size',
  );
  assert.equal(Av1.depacketize(packets.slice(1)), null, 'a continuation without its start is incomplete');
  // A decoder starts at a key frame (frame header 0b000...) that comes with a sequence header.
  const temporalUnit = (...obus) => Buffer.concat([Buffer.from([0x12, 0x00]), ...obus]);
  const obu = (type, payload) => Buffer.concat([Buffer.from([type | 0x02, payload.length]), payload]);
  const sequence = obu(0x08, Buffer.from([0x00, 0x00, 0x00]));
  assert.equal(Av1.isKeyframe(temporalUnit(sequence, obu(0x30, Buffer.from([0x10, 0x01])))), true);
  assert.equal(Av1.isKeyframe(temporalUnit(sequence, obu(0x30, Buffer.from([0x30, 0x01])))), false, 'an inter frame');
  assert.equal(Av1.isKeyframe(temporalUnit(obu(0x30, Buffer.from([0x10, 0x01])))), false, 'no sequence header');
});

test('an owner streams each codec to a viewer end to end, and the viewer follows a codec switch', () => {
  const viewer = connect('viewer');
  viewer.onSessionDescription(description);
  clearInterval(viewer.receivePoll);
  viewer.onPacket({
    op: VoiceOpcodes.Video,
    d: { user_id: '2', audio_ssrc: 20, video_ssrc: 21, streams: [{ ssrc: 21, rtx_ssrc: 31, active: true }] },
  });
  const received = [];
  viewer.on('frame', frame => received.push(frame));
  const rtp = new RtpCrypto(Buffer.alloc(32, 7));
  for (const name of Object.keys(SAMPLES)) {
    const codec = VideoCodecs[name];
    const owner = connect('owner', { video: { width: 128, height: 72, fps: 10, maxBitrate: 1_000_000, codec: name } });
    owner.onSessionDescription({ ...description, video_codec: name });
    clearInterval(owner.senderReports);
    const frames = sample(name);
    received.length = 0;
    for (const [index, frame] of frames.entries()) {
      assert.equal(owner.sendFrame(frame, index * 9000), true);
      for (const packet of owner.udpSent.splice(0)) {
        if (isRtcp(packet)) continue;
        assert.equal(rtp.decryptRtp(packet).header.payloadType, codec.payloadType);
        viewer.onUdp(packet);
      }
    }
    assert.equal(owner.stats.framesEncrypted, frames.length);
    assert.deepEqual(
      received.map(frame => [frame.codec, frame.keyframe, frame.timestamp]),
      frames.map((frame, index) => [name, frame.keyframe, index * 9000]),
      name,
    );
    // What decoders read: Annex-B for H265, the frames for VP8 and VP9, temporal units for AV1.
    for (const [index, frame] of frames.entries()) assert.ok(received[index].frame.equals(codec.plain(frame)), name);
    owner.destroy();
  }
  assert.equal(viewer.stats.framesUndecryptable, 0);
  viewer.destroy();
});

test('the owner offers only its codec, and a viewer each codec it accepts and nothing else', () => {
  assert.deepEqual(codecList(['VP9'], true), [
    { name: 'opus', type: 'audio', priority: 1000, payload_type: 120 },
    {
      name: 'VP9',
      type: 'video',
      priority: 1000,
      payload_type: 107,
      rtx_payload_type: 108,
      encode: true,
      decode: true,
    },
  ]);
  assert.deepEqual(
    codecList(['H264', 'VP8', 'VP9', 'H265', 'AV1'], false)
      .slice(1)
      .map(codec => [codec.name, codec.priority, codec.payload_type, codec.rtx_payload_type, codec.encode]),
    [
      ['H264', 1000, 101, 102, false],
      ['VP8', 2000, 105, 106, false],
      ['VP9', 3000, 107, 108, false],
      ['H265', 4000, 103, 104, false],
      ['AV1', 5000, 109, 110, false],
    ],
  );
  const viewer = connect('viewer', { codecs: ['VP8'] });
  viewer.onSessionDescription(description);
  clearInterval(viewer.receivePoll);
  viewer.onPacket({ op: VoiceOpcodes.Video, d: { user_id: '2', video_ssrc: 21 } });
  const rtp = new RtpCrypto(Buffer.alloc(32, 7));
  const h264 = rtpHeader({ payloadType: 101, sequence: 1, timestamp: 0, ssrc: 21, marker: true });
  viewer.onUdp(rtp.encryptRtp(h264, Buffer.from([0x65, 0x88, 0x01])));
  assert.equal(viewer.stats.packetsReceived, 0, 'H264 was not accepted');
  // A repair payload type belongs on the RTX SSRC, never on the media one.
  const misplaced = rtpHeader({ payloadType: 106, sequence: 2, timestamp: 0, ssrc: 21, marker: true });
  viewer.onUdp(rtp.encryptRtp(misplaced, Buffer.from([0x00, 0x05, 0x90, 0x80, 0x01])));
  assert.equal(viewer.stats.packetsReceived, 0, 'VP8 RTX on the media SSRC was not accepted');
  assert.equal(viewer.stats.packetsIgnored, 2);
  viewer.destroy();

  // A frame that gives no payloads is counted, not sent.
  const owner = connect('owner', { video: { width: 128, height: 72, fps: 10, maxBitrate: 1_000_000, codec: 'AV1' } });
  owner.onSessionDescription({ ...description, dave_protocol_version: 0 });
  clearInterval(owner.senderReports);
  assert.equal(owner.sendFrame({ data: Buffer.from([0xff]), keyframe: true }, 0), false, 'not OBUs');
  assert.deepEqual([owner.stats.framesInvalid, owner.stats.framesSent, owner.udpSent.length], [1, 0, 0]);
  owner.destroy();
});
