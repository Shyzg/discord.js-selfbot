'use strict';

const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const { test } = require('node:test');
const H264 = require('../src/client/voice/media/H264');
const { MediaConnection, VoiceOpcodes } = require('../src/client/voice/media/MediaConnection');
const { RtpCrypto, genericNack, pictureLossIndication, rtpHeader } = require('../src/client/voice/media/Rtp');

const SPS = Buffer.from([0x67, 0x42, 0xc0, 0x1e, 0xab]);
const PPS = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
const idr = length => Buffer.concat([Buffer.from([0x65, 0x88]), Buffer.alloc(length, 7)]);
const fakeDavey = {
  DAVE_PROTOCOL_VERSION: 1,
  MediaType: { AUDIO: 0, VIDEO: 1 },
  Codec: { OPUS: 1, VP8: 2, VP9: 3, H264: 4, H265: 5, AV1: 6 },
  DAVESession: class {},
};
// No DAVE here: the layers are what is under test.
const description = { mode: 'aead_aes256_gcm_rtpsize', secret_key: [...Buffer.alloc(32, 7)], dave_protocol_version: 0 };
const server = new RtpCrypto(Buffer.alloc(32, 7));

function connect(role, options = {}) {
  const connection = new MediaConnection({
    endpoint: 'rtc.example',
    token: 'token',
    serverId: '500',
    sessionId: 'voice-session',
    userId: '1',
    daveGroupId: '499',
    role,
    davey: fakeDavey,
    ...options,
  });
  connection.sent = [];
  connection.send = (op, data) => connection.sent.push([op, data]);
  connection.udpSent = [];
  connection.sendUdp = packet => connection.udpSent.push(packet);
  connection.audioSsrc = 11;
  return connection;
}

const twoLayers = {
  video: {
    width: 1280,
    height: 720,
    fps: 30,
    maxBitrate: 2_500_000,
    codec: 'H264',
    layers: [{ width: 640, height: 360, maxBitrate: 600_000, quality: 50 }],
  },
};

test('an owner offers each layer, then sends, repairs and reports each on its own SSRCs', () => {
  const owner = connect('owner', twoLayers);
  owner.identify();
  assert.deepEqual(owner.sent.shift()[1].streams, [
    { type: 'screen', rid: '100', quality: 100 },
    { type: 'screen', rid: '50', quality: 50 },
  ]);
  // Ready's streams are matched by RID, whatever their order.
  owner.assignLayers([
    { type: 'video', rid: '50', ssrc: 30, rtx_ssrc: 31 },
    { type: 'video', rid: '100', ssrc: 20, rtx_ssrc: 21 },
  ]);
  owner.onSessionDescription(description);
  clearInterval(owner.senderReports);
  const video = owner.sent.find(([op]) => op === VoiceOpcodes.Video)[1];
  assert.equal(video.video_ssrc, 20);
  assert.deepEqual(
    video.streams.map(layer => [
      layer.rid,
      layer.ssrc,
      layer.rtx_ssrc,
      layer.quality,
      layer.max_bitrate,
      layer.max_resolution.width,
    ]),
    [
      ['100', 20, 21, 100, 2_500_000, 1280],
      ['50', 30, 31, 50, 600_000, 640],
    ],
  );

  // One picture on both layers: one timestamp, each layer's own SSRC and sequence numbers.
  assert.equal(owner.sendFrame({ units: [SPS, PPS, idr(3000)] }, 9000, 0), true);
  assert.equal(owner.sendFrame({ units: [SPS, PPS, idr(1500)] }, 9000, 1), true);
  const rtp = owner.udpSent.map(packet => server.decryptRtp(packet));
  assert.deepEqual([...new Set(rtp.map(({ header }) => header.ssrc))], [20, 30]);
  assert.ok(rtp.every(({ header }) => header.timestamp === 9000));
  const low = rtp.filter(({ header }) => header.ssrc === 30);
  assert.ok(
    low.every(
      ({ header }, index) => index === 0 || header.sequence === ((low[index - 1].header.sequence + 1) & 0xffff),
    ),
  );

  // A NACK for the low layer is answered from its own history, as RTX on its own RTX SSRC.
  owner.udpSent.length = 0;
  owner.onUdp(server.encryptRtcp(genericNack(99, 30, [low[1].header.sequence])));
  const [rtx] = owner.udpSent.map(packet => server.decryptRtp(packet));
  assert.deepEqual(
    [rtx.header.ssrc, rtx.header.payloadType, rtx.payload.readUInt16BE(0)],
    [31, 102, low[1].header.sequence],
  );
  assert.ok(rtx.payload.subarray(2).equals(low[1].payload));
  // Keyframe requests name their layer by quality.
  const requests = [];
  owner.on('keyframeRequest', quality => requests.push(quality));
  owner.onUdp(server.encryptRtcp(pictureLossIndication(99, 30)));
  owner.onUdp(server.encryptRtcp(pictureLossIndication(99, 20)));
  owner.onUdp(server.encryptRtcp(pictureLossIndication(99, 77)));
  assert.deepEqual(requests, [50, 100]);
  // A sender report for each layer (and none for audio, which was never sent).
  owner.udpSent.length = 0;
  owner.sendSenderReport();
  assert.deepEqual(
    owner.udpSent.map(packet => packet.readUInt32BE(4)),
    [20, 30],
  );

  // The server says nobody wants the low layer: it is not sent until it is wanted again.
  owner.onPacket({
    op: VoiceOpcodes.MediaSinkWants,
    d: { any: 100, 20: 100, 30: 0, pixelCounts: { 20: 921_600, 30: 0 } },
  });
  assert.equal(owner.sendFrame({ units: [idr(100)] }, 12_000, 1), false);
  assert.equal(owner.sendFrame({ units: [idr(100)] }, 12_000, 0), true);
  assert.equal(owner.stats.framesUnwanted, 1);
  owner.onPacket({ op: VoiceOpcodes.MediaSinkWants, d: { any: 100 } });
  assert.equal(owner.sendFrame({ units: [idr(100)] }, 15_000, 1), true);
  assert.equal(owner.sendFrame({ units: [idr(100)] }, 15_000, 2), false, 'no such layer');
  owner.destroy();
});

test('a viewer takes one layer of each user, the best at or below its quality, and drops the others', () => {
  const viewer = connect('viewer');
  viewer.onSessionDescription(description);
  clearInterval(viewer.receivePoll);
  const wants = () => viewer.sent.filter(([op]) => op === VoiceOpcodes.MediaSinkWants).at(-1)[1];
  const frames = [];
  viewer.on('frame', ({ timestamp }) => frames.push(timestamp));
  let sequence = 0;
  // A keyframe of three packets.
  const send = (ssrc, timestamp) => {
    const payloads = H264.packetize([SPS, PPS, idr(50)]);
    for (const [index, payload] of payloads.entries()) {
      const marker = index === payloads.length - 1;
      viewer.onUdp(
        server.encryptRtp(rtpHeader({ payloadType: 101, sequence: sequence++, timestamp, ssrc, marker }), payload),
      );
    }
  };
  const announce = streams => viewer.onPacket({ op: VoiceOpcodes.Video, d: { user_id: '2', audio_ssrc: 40, streams } });
  const high = { ssrc: 21, rtx_ssrc: 22, rid: '100', quality: 100, active: true };
  const lowLayer = { ssrc: 31, rtx_ssrc: 32, rid: '50', quality: 50, active: true };

  // One layer: the same wants as before there were layers.
  announce([high]);
  assert.deepEqual(wants(), { any: 100, 21: 100 });
  // Two: the best one at 100, the other at 0, so the server forwards only the first.
  announce([high, lowLayer]);
  assert.deepEqual(wants(), { any: 100, 21: 100, 31: 0 });
  send(31, 3000);
  send(21, 3000);
  assert.deepEqual(frames, [3000]);
  assert.equal(viewer.stats.packetsIgnored, 3, 'the low layer was dropped');

  viewer.setQuality(50);
  assert.deepEqual(wants(), { any: 100, 21: 0, 31: 100 });
  send(21, 6000);
  send(31, 6000);
  assert.deepEqual(frames, [3000, 6000]);
  // Below every layer: the lowest.
  viewer.setQuality(10);
  assert.deepEqual(wants(), { any: 100, 21: 0, 31: 100 });
  // The selected layer goes away: the other one is taken.
  viewer.setQuality(100);
  announce([{ ...high, active: false }, lowLayer]);
  assert.deepEqual(wants(), { any: 100, 31: 100 });
  viewer.onPacket({ op: VoiceOpcodes.ClientDisconnect, d: { user_id: '2' } });
  assert.deepEqual([viewer.userLayers.size, viewer.selected.size], [0, 0]);
  viewer.destroy();
});
