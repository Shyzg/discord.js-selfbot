'use strict';

const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { MediaConnection, VoiceOpcodes } = require('../src/client/voice/media/MediaConnection');
const {
  HeaderType,
  OPUS_TAGS,
  OggOpusReader,
  SILENCE_FRAME,
  oggCrc,
  oggPage,
  opusHead,
  opusSamples,
} = require('../src/client/voice/media/Ogg');
const { RtpCrypto, isRtcp, rtpHeader } = require('../src/client/voice/media/Rtp');

const TRAILER = Buffer.from([0x12, 0x34, 0x00, 0x08, 0xfa, 0xfa]);
// A 440 Hz tone from ffmpeg (libopus, stereo, 20 ms packets): 0.6 s with ten packets a page, some packets over 255
// bytes, and 0.2 s with one packet a page.
const SAMPLES = ['opus.ogg', 'opus-20ms.ogg'];
const fixture = name => readFileSync(path.join(__dirname, 'fixtures', name));

function pages(data) {
  const list = [];
  for (let offset = 0; offset < data.length; ) {
    const count = data[offset + 26];
    const table = data.subarray(offset + 27, offset + 27 + count);
    const length = 27 + count + table.reduce((sum, size) => sum + size, 0);
    list.push({
      page: data.subarray(offset, offset + length),
      type: data[offset + 5],
      granule: Number(data.readBigInt64LE(offset + 6)),
      packets: [...table].filter(size => size < 255).length,
    });
    offset += length;
  }
  return list;
}

// A page from raw lacing values, for layouts the writer never makes.
function rawPage({ type = 0, serial = 1, sequence = 0, granule = 0, table, body }) {
  const header = Buffer.alloc(27 + table.length);
  header.write('OggS', 0, 'latin1');
  header[5] = type;
  header.writeBigInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(serial, 14);
  header.writeUInt32LE(sequence, 18);
  header[26] = table.length;
  Buffer.from(table).copy(header, 27);
  const page = Buffer.concat([header, body]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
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
    reinit() {}
    reset() {}
    setPassthroughMode() {}
    canPassthrough() {
      return true;
    }
    encrypt(_type, _codec, frame) {
      return Buffer.concat([frame, TRAILER]);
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

function connect(role) {
  const connection = new MediaConnection({
    endpoint: 'rtc.example',
    token: 'token',
    serverId: '500',
    sessionId: 'voice-session',
    userId: '1',
    daveGroupId: '499',
    role,
    video: { width: 640, height: 360, fps: 30, maxBitrate: 1_000_000 },
    davey: fakeDavey,
  });
  connection.send = () => {};
  connection.sendBinary = () => {};
  connection.udpSent = [];
  connection.sendUdp = packet => connection.udpSent.push(packet);
  Object.assign(connection, { audioSsrc: 11, videoSsrc: 12, rtxSsrc: 13 });
  connection.layer = { type: 'video', rid: '100', ssrc: 12, rtx_ssrc: 13 };
  return connection;
}

test('Ogg pages from ffmpeg carry the checksum this library computes, and read the same in any chunk size', () => {
  for (const name of SAMPLES) {
    const data = fixture(name);
    for (const { page } of pages(data)) {
      const copy = Buffer.from(page);
      const stored = copy.readUInt32LE(22);
      copy.writeUInt32LE(0, 22);
      assert.equal(oggCrc(copy), stored, `${name}: a page checksum`);
    }
    const whole = new OggOpusReader().push(data);
    const shape = packets => packets.map(({ packet, sample, samples }) => [packet.length, sample, samples]);
    for (const size of [1, 97, 4096]) {
      const reader = new OggOpusReader();
      const packets = [];
      for (let offset = 0; offset < data.length; offset += size) {
        packets.push(...reader.push(data.subarray(offset, offset + size)));
      }
      assert.deepEqual(shape(packets), shape(whole), `${name} in ${size}-byte chunks`);
    }
    // TOC durations add up to every page's granule position; the last page is cut short by the pre-skip.
    let read = 0;
    for (const { packets, granule } of pages(data).slice(2, -1)) {
      read += packets;
      assert.equal(whole[read - 1].sample + whole[read - 1].samples, granule, `${name}: the samples up to a page`);
    }
  }
  // Frame sizes and counts from the TOC byte: CELT 20 ms, three of them, SILK 60 ms, hybrid 10 ms, CELT 2.5 ms twice.
  assert.deepEqual(
    [[0xf8], [0xfb, 3], [0x18], [0x60], [0x81]].map(bytes => opusSamples(Buffer.from(bytes))),
    [960, 2880, 2880, 480, 240],
  );
  assert.equal(opusSamples(SILENCE_FRAME), 960);
});

test('the Ogg reader takes mono or stereo Opus only, from its own stream, and rebuilds packets split over pages', () => {
  assert.throws(() => new OggOpusReader().push(Buffer.alloc(40, 1)), { code: 'StreamInputInvalid' });
  const surround = opusHead(6);
  surround[18] = 1;
  assert.throws(() => new OggOpusReader().push(rawPage({ type: HeaderType.First, table: [19], body: surround })), {
    code: 'StreamInputInvalid',
  });
  // A Vorbis stream next to the Opus one: only the stream that opens with OpusHead is read.
  const vorbis = Buffer.from('\x01vorbis-header', 'latin1');
  const packet = Buffer.alloc(600, 0xfc);
  packet[0] = 0xfc;
  const data = Buffer.concat([
    rawPage({ type: HeaderType.First, serial: 9, table: [vorbis.length], body: vorbis }),
    oggPage({ type: HeaderType.First, granule: 0, serial: 2, sequence: 0, packets: [opusHead()] }),
    oggPage({ granule: 0, serial: 2, sequence: 1, packets: [OPUS_TAGS] }),
    rawPage({ serial: 9, sequence: 1, table: [3], body: Buffer.from([1, 2, 3]) }),
    // One packet of 600 bytes over two pages: 255 + 255 on the first, 90 on the next (marked as continued).
    rawPage({ serial: 2, sequence: 2, granule: -1, table: [255, 255], body: packet.subarray(0, 510) }),
    rawPage({
      type: HeaderType.Continued,
      serial: 2,
      sequence: 3,
      granule: 960,
      table: [90],
      body: packet.subarray(510),
    }),
  ]);
  const read = new OggOpusReader().push(data);
  assert.equal(read.length, 1);
  assert.ok(read[0].packet.equals(packet));
  // The writer's pages read back.
  const written = Buffer.concat([
    oggPage({ type: HeaderType.First, granule: 0, serial: 5, sequence: 0, packets: [opusHead()] }),
    oggPage({ granule: 0, serial: 5, sequence: 1, packets: [OPUS_TAGS] }),
    oggPage({ granule: 960, serial: 5, sequence: 2, packets: [packet] }),
    oggPage({ granule: 1920, serial: 5, sequence: 3, packets: [SILENCE_FRAME] }),
  ]);
  assert.deepEqual(
    new OggOpusReader().push(written).map(({ packet: body, sample }) => [body.length, sample]),
    [
      [600, 0],
      [3, 960],
    ],
  );
});

test('an owner sends stream audio end-to-end encrypted on its audio SSRC, holds it until DAVE is ready, and reports it', () => {
  const owner = connect('owner');
  owner.onSessionDescription(description);
  clearInterval(owner.senderReports);
  const opus = Buffer.from([0xfc, 0x01, 0x02]);
  owner.dave.session.ready = false;
  assert.equal(owner.sendAudio(opus, 1000, true), false);
  assert.deepEqual([owner.udpSent.length, owner.stats.audioPacketsHeld], [0, 1]);
  owner.dave.session.ready = true;
  assert.equal(owner.sendAudio(opus, 1000, true), true);
  assert.equal(owner.sendAudio(SILENCE_FRAME, 1960), true);
  const receiver = new RtpCrypto(Buffer.alloc(32, 7));
  const rtp = owner.udpSent.map(packet => receiver.decryptRtp(packet));
  assert.deepEqual(
    rtp.map(({ header }) => [header.payloadType, header.ssrc, header.timestamp, header.marker]),
    [
      [120, 11, 1000, true],
      [120, 11, 1960, false],
    ],
  );
  assert.equal((rtp[1].header.sequence - rtp[0].header.sequence) & 0xffff, 1);
  assert.ok(rtp[0].payload.equals(Buffer.concat([opus, TRAILER])), 'the packet went out end-to-end encrypted');
  assert.ok(rtp[1].payload.equals(SILENCE_FRAME), 'silence goes in the clear');
  assert.equal(owner.stats.audioPacketsSent, 2);

  // With no video sent yet, only the audio SSRC gets a sender report.
  owner.udpSent.length = 0;
  owner.sendSenderReport();
  assert.equal(owner.udpSent.length, 1);
  const report = receiver.decryptRtcp(owner.udpSent[0]);
  assert.deepEqual([report[1], report.readUInt32BE(4), report.readUInt32BE(20)], [200, 11, 2]);
  owner.destroy();
});

test('a viewer orders stream audio, skips a lost packet without asking for it, and decrypts all but silence', () => {
  const viewer = connect('viewer');
  let clock = 1_000;
  viewer.now = () => clock;
  viewer.onSessionDescription(description);
  clearInterval(viewer.receivePoll);
  viewer.udpSent.length = 0;
  viewer.onPacket({
    op: VoiceOpcodes.Video,
    d: { user_id: '2', audio_ssrc: 20, video_ssrc: 21, streams: [{ ssrc: 21, rtx_ssrc: 31, active: true }] },
  });
  // Op 5 also names a user's audio SSRC.
  viewer.onPacket({ op: VoiceOpcodes.Speaking, d: { user_id: '3', ssrc: 40, speaking: 2 } });
  const heard = [];
  viewer.on('audio', ({ userId, packet, timestamp }) => heard.push([userId, timestamp, [...packet]]));
  const server = new RtpCrypto(Buffer.alloc(32, 7));
  const send = (ssrc, sequence, timestamp, payload, payloadType = 120) =>
    viewer.onUdp(server.encryptRtp(rtpHeader({ payloadType, sequence, timestamp, ssrc }), payload));
  const encrypted = (...bytes) => Buffer.concat([Buffer.from(bytes), TRAILER]);
  send(20, 10, 0, encrypted(0xfc, 1));
  // 11 comes late, 13 never.
  send(20, 12, 1920, encrypted(0xfc, 3));
  send(20, 11, 960, encrypted(0xfc, 2));
  send(20, 14, 3840, SILENCE_FRAME);
  send(40, 1, 0, encrypted(0xfc, 9));
  send(20, 15, 4800, encrypted(0xfc, 5), 96);
  clock += 150;
  viewer.drainAudio(20);
  assert.deepEqual(heard, [
    ['2', 0, [0xfc, 1]],
    ['2', 960, [0xfc, 2]],
    ['2', 1920, [0xfc, 3]],
    ['3', 0, [0xfc, 9]],
    ['2', 3840, [0xf8, 0xff, 0xfe]],
  ]);
  const { stats } = viewer;
  assert.deepEqual(
    [stats.audioPacketsReceived, stats.audioPacketsLost, stats.audioPacketsUndecryptable, stats.packetsIgnored],
    [5, 1, 0, 1],
  );
  assert.equal(stats.packetsReceived, 0, 'video counters stay video');
  assert.equal(viewer.udpSent.filter(isRtcp).length, 0, 'no NACK or keyframe request for audio');

  viewer.onPacket({ op: VoiceOpcodes.ClientDisconnect, d: { user_id: '2' } });
  send(20, 16, 5760, encrypted(0xfc, 6));
  assert.equal(stats.audioPacketsReceived, 5, 'a user who left is forgotten');
  viewer.destroy();
});
