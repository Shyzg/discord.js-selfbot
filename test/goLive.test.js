'use strict';

// Go Live: stream keys, the H264 and RTP media path, the stream media connection, and client.streams.
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { PassThrough, Readable } = require('node:stream');
const { mock, test } = require('node:test');
const { setImmediate: tick, setTimeout: sleep } = require('node:timers/promises');
const { ChannelType } = require('discord-api-types/v10');
const { Client, Events, GoLiveStream, StreamBroadcast, StreamViewer } = require('../src');
const Av1 = require('../src/client/voice/media/Av1');
const H264 = require('../src/client/voice/media/H264');
const H265 = require('../src/client/voice/media/H265');
const { IvfReader, ivfFrame, ivfHeader } = require('../src/client/voice/media/Ivf');
const { JitterBuffer } = require('../src/client/voice/media/JitterBuffer');
const { MediaConnection, VoiceOpcodes } = require('../src/client/voice/media/MediaConnection');
const { ViewerMediaConnection } = require('../src/client/voice/media/MediaReceiver');
const { OwnerMediaConnection } = require('../src/client/voice/media/MediaSender');
const { OggOpusReader, SILENCE_FRAME, oggCrc } = require('../src/client/voice/media/Ogg');
const {
  RtpCrypto,
  genericNack,
  pictureLossIndication,
  rtpHeader,
  senderReport,
} = require('../src/client/voice/media/Rtp');
const Vp8 = require('../src/client/voice/media/Vp8');
const Vp9 = require('../src/client/voice/media/Vp9');
const handlers = require('../src/client/websocket/handlers');

const readyShard = { id: 0, checkReady() {} };
const TRAILER = Buffer.from([0x12, 0x34, 0x00, 0x08, 0xfa, 0xfa]);
// Payload bytes without zeros, so no accidental start codes.
const body = (length, seed = 1) => Buffer.from(Array.from({ length }, (_, index) => ((index * 7 + seed) % 255) + 1));
const SPS = Buffer.from([0x67, 0x42, 0xc0, 0x1e, 0xab]);
const PPS = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
// first_mb_in_slice 0 starts a frame (top bit set); the second slice of a frame has it clear.
const idrSlice = length => Buffer.concat([Buffer.from([0x65, 0x88]), body(length)]);
const idrSecondSlice = Buffer.concat([Buffer.from([0x65, 0x41]), body(40, 3)]);
const pSlice = seed => Buffer.concat([Buffer.from([0x41, 0x9a]), body(60, seed)]);
const annexB = (units, startCode = [0, 0, 0, 1]) =>
  Buffer.concat(units.flatMap(unit => [Buffer.from(startCode), unit]));

const fakeDavey = {
  DAVE_PROTOCOL_VERSION: 1,
  MediaType: { AUDIO: 0, VIDEO: 1 },
  Codec: { H264: 4 },
  DAVESession: class {
    constructor(...args) {
      this.args = args;
      this.ready = true;
      this.voicePrivacyCode = '';
    }
    getSerializedKeyPackage() {
      return Buffer.from('key-package');
    }
    setExternalSender() {}
    processProposals() {
      return { commit: Buffer.from('commit'), welcome: Buffer.from('welcome') };
    }
    processCommit() {}
    processWelcome() {}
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

test('stream keys: guild, call and test keys parse and format, anything else is rejected', () => {
  assert.deepEqual(GoLiveStream.parseKey('guild:1:2:3'), { type: 'guild', guildId: '1', channelId: '2', ownerId: '3' });
  assert.deepEqual(GoLiveStream.parseKey('call:2:3'), { type: 'call', guildId: null, channelId: '2', ownerId: '3' });
  assert.deepEqual(GoLiveStream.parseKey('test:3'), { type: 'test', guildId: null, channelId: null, ownerId: '3' });
  assert.equal(GoLiveStream.formatKey({ type: 'guild', guildId: '1', channelId: '2', ownerId: '3' }), 'guild:1:2:3');
  assert.equal(GoLiveStream.formatKey({ type: 'call', channelId: '2', ownerId: '3' }), 'call:2:3');
  for (const key of [
    'guild:1:2',
    'call:2',
    'guild:1::3',
    'voice:1:2:3',
    'test:/../../users/@me#',
    'guild:1:../2:3',
    'call:abc:123',
    '',
    null,
  ]) {
    assert.throws(() => GoLiveStream.parseKey(key), { code: 'StreamKeyInvalid' }, String(key));
  }
});

test('the access unit reader splits an Annex-B stream into frames, whatever the chunk boundaries', () => {
  const stream = Buffer.concat([
    annexB([Buffer.from([0x09, 0xf0]), SPS, PPS, idrSlice(3000), idrSecondSlice]),
    annexB([pSlice(1)], [0, 0, 1]),
    annexB([Buffer.from([0x09, 0xf0]), pSlice(2)]),
  ]);
  for (const size of [1, 2, 3, 5, 64, 4096]) {
    const reader = new H264.AccessUnitReader();
    const frames = [];
    for (let offset = 0; offset < stream.length; offset += size)
      frames.push(...reader.push(stream.subarray(offset, offset + size)));
    frames.push(...reader.end());
    assert.deepEqual(
      frames.map(frame => [frame.keyframe, frame.units.map(H264.nalType)]),
      [
        [true, [7, 8, 5, 5]],
        [false, [1]],
        [false, [1]],
      ],
      `chunks of ${size}`,
    );
  }
});

test('packetizing and depacketizing gives back the exact frame, trailer and sequence wrap included', () => {
  const units = [SPS, PPS, idrSlice(5000)];
  const encrypted = Buffer.concat([H264.toAnnexB(units), TRAILER]);
  const wire = H264.splitByLayout(encrypted, units);
  assert.equal(wire.length, 3);
  assert.ok(wire[2].subarray(-TRAILER.length).equals(TRAILER), 'the trailer stays on the last unit');
  assert.equal(H264.splitByLayout(Buffer.from([1, 2, 3]), units), null);

  const payloads = H264.packetize(wire);
  assert.ok(payloads.length > 3, 'the large slice is fragmented');
  assert.ok(payloads.every(payload => payload.length <= H264.MAX_PAYLOAD));
  const buffer = new JitterBuffer({ isFrameStart: H264.isFrameStart });
  // A frame ends at 65_533, so the next one starts at 65_534 and wraps through 0.
  buffer.push({ sequence: 65_533, timestamp: 800, marker: true }, SPS, 0);
  assert.ok(H264.depacketize(buffer.poll(0).frames[0].payloads).equals(H264.toAnnexB([SPS])));
  // Fully out of order: the marker packet arrives first.
  const order = payloads.map((payload, index) => ({ payload, sequence: (65_534 + index) & 0xffff, index })).reverse();
  for (const { payload, sequence, index } of order) {
    buffer.push({ sequence, timestamp: 900, marker: index === payloads.length - 1 }, payload, 1);
  }
  const { frames, lost, nack } = buffer.poll(1);
  assert.deepEqual([frames.length, lost, nack], [1, 0, []]);
  assert.ok(H264.depacketize(frames[0].payloads).equals(encrypted));

  // A frame missing its first fragment does not assemble; STAP-A aggregates small units.
  assert.equal(H264.depacketize(payloads.slice(3)), null);
  const stap = Buffer.concat([Buffer.from([0x78, 0, SPS.length]), SPS, Buffer.from([0, PPS.length]), PPS]);
  assert.ok(H264.depacketize([stap]).equals(H264.toAnnexB([SPS, PPS])));
});

test('the jitter buffer hands out frames in order, asks again for gaps, and drops a frame only past its deadline', () => {
  const fragments = H264.packetize([idrSlice(3000)]);
  assert.equal(fragments.length, 3);
  const buffer = new JitterBuffer({ isFrameStart: H264.isFrameStart, maxDelay: 200, nackInterval: 50, maxNacks: 2 });
  const push = (sequence, timestamp, marker, payload, at, repaired = false) =>
    buffer.push({ sequence, timestamp, marker }, payload, at, repaired);
  const timestamps = result => result.frames.map(frame => frame.timestamp);

  // Frame 1 is whole; frame 2 loses its middle fragment; frame 3 waits behind it.
  push(10, 1, true, pSlice(1), 0);
  push(11, 2, false, fragments[0], 0);
  push(13, 2, true, fragments[2], 0);
  push(14, 3, true, pSlice(2), 0);
  assert.deepEqual(timestamps(buffer.poll(0)), [1]);
  assert.deepEqual(buffer.poll(30).nack, [], 'not asked again before the interval');
  assert.deepEqual(buffer.poll(60).nack, [12], 'asked again once the interval passed');
  push(12, 2, false, fragments[1], 70, true);
  assert.deepEqual(timestamps(buffer.poll(70)), [2, 3], 'the retransmission completes frame 2, then frame 3 follows');
  assert.equal(buffer.stats.recovered, 1);

  // Frame 4 loses its first packet for good: frame 5 waits 200 ms, then goes on alone.
  push(16, 4, true, fragments[2], 100);
  push(17, 5, true, pSlice(3), 100);
  assert.deepEqual(timestamps(buffer.poll(100)), []);
  const late = buffer.poll(301);
  assert.deepEqual([late.lost, timestamps(late)], [1, [5]]);
  push(15, 4, false, fragments[0], 310, true);
  assert.equal(buffer.stats.late, 1, 'a packet of a frame already given up on is late');
});

test('rtpsize encryption authenticates the header and extension header, and RTCP keeps 8 bytes clear', () => {
  const key = crypto.randomBytes(32);
  const sender = new RtpCrypto(key);
  const receiver = new RtpCrypto(key);
  const header = rtpHeader({ payloadType: 101, sequence: 7, timestamp: 9000, ssrc: 42, marker: true });
  const packet = sender.encryptRtp(header, Buffer.from('payload'));
  const opened = receiver.decryptRtp(packet);
  assert.deepEqual(
    { ...opened.header, payload: opened.payload.toString() },
    {
      padding: false,
      extension: false,
      csrcCount: 0,
      marker: true,
      payloadType: 101,
      sequence: 7,
      timestamp: 9000,
      ssrc: 42,
      payload: 'payload',
    },
  );
  const tampered = Buffer.from(packet);
  tampered[3] ^= 1;
  assert.equal(receiver.decryptRtp(tampered), null);

  // With a one-byte header extension: the 0xBEDE header is authenticated, its body is encrypted and then dropped.
  const extended = Buffer.from(header);
  extended[0] |= 0x10;
  const extensionHeader = Buffer.from([0xbe, 0xde, 0, 1]);
  const extensionBody = Buffer.from([0x60, 0, 0, 0]);
  const withExtension = sender.seal(
    Buffer.concat([extended, extensionHeader]),
    Buffer.concat([extensionBody, Buffer.from('video')]),
  );
  assert.equal(receiver.decryptRtp(withExtension).payload.toString(), 'video');

  const report = senderReport({ ssrc: 42, rtpTimestamp: 9000, packetCount: 3, octetCount: 99, now: 0 });
  assert.equal(report[1], 200);
  assert.equal(report.readUInt32BE(4), 42);
  assert.equal(report.readUInt32BE(8), 2_208_988_800);
  const sealed = sender.encryptRtcp(report);
  assert.ok(sealed.subarray(0, 8).equals(report.subarray(0, 8)));
  assert.equal(sealed.length, report.length + 16 + 4);
});

function mediaConnection(role) {
  const connection = new MediaConnection({
    endpoint: 'rtc.example',
    token: 'token',
    serverId: '500',
    sessionId: 'voice-session',
    userId: '1',
    daveGroupId: '499',
    role,
    video: { width: 640, height: 360, fps: 15, maxBitrate: 1_000_000 },
    davey: fakeDavey,
  });
  const sent = [];
  connection.send = (op, data) => sent.push([op, data]);
  connection.sendBinary = (op, payload) => sent.push([op, payload.toString()]);
  connection.udpSent = [];
  connection.sendUdp = packet => connection.udpSent.push(packet);
  connection.audioSsrc = 11;
  connection.assignLayers([{ type: 'video', rid: '100', ssrc: 12, rtx_ssrc: 13 }]);
  return { connection, sent };
}

const description = {
  mode: 'aead_aes256_gcm_rtpsize',
  secret_key: [...Buffer.alloc(32, 7)],
  video_codec: 'H264',
  dave_protocol_version: 1,
};

test('a stream owner identifies with video, announces stream audio and its layer, then sends encrypted frames', () => {
  const { connection, sent } = mediaConnection('owner');
  connection.identify();
  assert.deepEqual(sent.shift(), [
    VoiceOpcodes.Identify,
    {
      server_id: '500',
      user_id: '1',
      session_id: 'voice-session',
      token: 'token',
      video: true,
      streams: [{ type: 'screen', rid: '100', quality: 100 }],
      max_dave_protocol_version: 1,
    },
  ]);
  let ready = null;
  connection.on('ready', info => {
    ready = info;
  });
  connection.onSessionDescription(description);
  assert.deepEqual(ready, { videoCodec: 'H264', audioCodec: null, daveProtocolVersion: 1 });
  assert.deepEqual(connection.dave.session.args, [1, '1', '499'], 'the stream group, not the channel');
  assert.deepEqual(
    sent.map(([op]) => op),
    [VoiceOpcodes.DaveMlsKeyPackage, VoiceOpcodes.Speaking, VoiceOpcodes.Video],
  );
  assert.deepEqual(sent[1][1], { speaking: 2, delay: 0, ssrc: 11 });
  assert.deepEqual(sent[2][1], {
    audio_ssrc: 11,
    video_ssrc: 12,
    rtx_ssrc: 13,
    streams: [
      {
        type: 'video',
        rid: '100',
        ssrc: 12,
        rtx_ssrc: 13,
        active: true,
        quality: 100,
        max_bitrate: 1_000_000,
        max_framerate: 15,
        max_resolution: { type: 'fixed', width: 640, height: 360 },
      },
    ],
  });
  clearInterval(connection.senderReports);

  const units = [SPS, PPS, idrSlice(3000)];
  assert.equal(connection.sendFrame({ units }, 3000), true);
  const receiver = new RtpCrypto(Buffer.alloc(32, 7));
  const rtp = connection.udpSent.map(packet => receiver.decryptRtp(packet));
  assert.ok(rtp.every(({ header }) => header.ssrc === 12 && header.payloadType === 101));
  const frame = H264.depacketize(rtp.map(packet => packet.payload));
  assert.ok(frame.equals(Buffer.concat([H264.toAnnexB(units), TRAILER])), 'the frame went out end-to-end encrypted');
  assert.equal(connection.stats.framesEncrypted, 1);
  assert.equal(connection.stats.layoutFallbacks, 0);

  // The server asks for a lost packet (and an unknown one): it comes back as RTX on the RTX SSRC.
  const server = new RtpCrypto(Buffer.alloc(32, 7));
  const lostOne = rtp[1].header.sequence;
  connection.udpSent.length = 0;
  connection.onUdp(server.encryptRtcp(genericNack(9, 12, [lostOne, (lostOne + 500) & 0xffff])));
  assert.equal(connection.udpSent.length, 1);
  const rtx = receiver.decryptRtp(connection.udpSent[0]);
  assert.deepEqual([rtx.header.ssrc, rtx.header.payloadType, rtx.header.timestamp], [13, 102, 3000]);
  assert.equal(rtx.payload.readUInt16BE(0), lostOne);
  assert.ok(rtx.payload.subarray(2).equals(rtp[1].payload));
  assert.deepEqual([connection.stats.nacksReceived, connection.stats.rtxSent, connection.stats.rtxMissed], [1, 1, 1]);

  // A keyframe request is passed on; a receiver report keeps the loss.
  let requests = 0;
  connection.on('keyframeRequest', () => requests++);
  connection.onUdp(server.encryptRtcp(pictureLossIndication(9, 12)));
  const report = Buffer.alloc(32);
  report[0] = 0x81;
  report[1] = 201;
  report.writeUInt16BE(7, 2);
  report.writeUInt32BE(9, 4);
  report.writeUInt32BE(12, 8);
  report[12] = 64;
  connection.onUdp(server.encryptRtcp(report));
  assert.deepEqual([requests, connection.stats.fractionLost], [1, 0.25]);
  connection.destroy();
});

test('a viewer repairs a loss through RTX and, after a frame lost for good, skips to the next keyframe', () => {
  const { connection, sent } = mediaConnection('viewer');
  let clock = 1_000;
  connection.now = () => clock;
  connection.onSessionDescription(description);
  clearInterval(connection.receivePoll);
  assert.deepEqual(sent.slice(1), [
    [VoiceOpcodes.Speaking, { speaking: 0, delay: 0, ssrc: 11 }],
    [VoiceOpcodes.Video, { audio_ssrc: 11, video_ssrc: 0, rtx_ssrc: 0, streams: [] }],
    [VoiceOpcodes.MediaSinkWants, { any: 100 }],
  ]);
  connection.onPacket({
    op: VoiceOpcodes.Video,
    d: { user_id: '2', audio_ssrc: 20, video_ssrc: 21, streams: [{ ssrc: 21, rtx_ssrc: 31, active: true }] },
  });
  assert.deepEqual(sent.at(-1), [VoiceOpcodes.MediaSinkWants, { any: 100, 21: 100 }]);

  const frames = [];
  connection.on('frame', frame => frames.push([frame.userId, frame.timestamp, frame.keyframe]));
  const owner = new RtpCrypto(Buffer.alloc(32, 7));
  let sequence = 100;
  // Sends a frame; `skip` lists the indexes of packets lost on the way.
  const sendFrame = (units, timestamp, skip = []) => {
    const parts = H264.packetize(H264.splitByLayout(Buffer.concat([H264.toAnnexB(units), TRAILER]), units));
    const packets = parts.map((payload, index) => ({
      payload,
      sequence: sequence++,
      marker: index === parts.length - 1,
    }));
    for (const [index, packet] of packets.entries()) {
      if (skip.includes(index)) continue;
      const header = rtpHeader({
        payloadType: 101,
        sequence: packet.sequence,
        timestamp,
        ssrc: 21,
        marker: packet.marker,
      });
      connection.onUdp(owner.encryptRtp(header, packet.payload));
    }
    return packets;
  };
  const bigP = seed => Buffer.concat([Buffer.from([0x41, 0x9a]), body(3000, seed)]);

  sendFrame([SPS, PPS, idrSlice(2500)], 90);
  // Frame 180 loses a fragment; the NACK brings it back as RTX (payload type 102, original sequence first).
  const lost = sendFrame([bigP(1)], 180, [1])[1];
  assert.ok(
    connection.udpSent.some(packet => packet[1] === 205),
    'a NACK went out',
  );
  const original = Buffer.alloc(2);
  original.writeUInt16BE(lost.sequence, 0);
  const rtxHeader = rtpHeader({ payloadType: 102, sequence: 7, timestamp: 180, ssrc: 31, marker: lost.marker });
  connection.onUdp(owner.encryptRtp(rtxHeader, Buffer.concat([original, lost.payload])));
  // A padding-only retransmission carries no media.
  connection.onUdp(
    owner.encryptRtp(rtpHeader({ payloadType: 102, sequence: 8, timestamp: 180, ssrc: 31 }), Buffer.alloc(2)),
  );

  // Frame 270 loses its first fragment for good; 360 waits behind it, then for a keyframe; 450 is one.
  sendFrame([bigP(2)], 270, [0]);
  sendFrame([pSlice(3)], 360);
  sendFrame([SPS, PPS, idrSlice(100)], 450);
  clock += 250;
  connection.drain(21);
  // An SSRC nobody announced is ignored.
  connection.onUdp(
    owner.encryptRtp(rtpHeader({ payloadType: 101, sequence: 1, timestamp: 1, ssrc: 99, marker: true }), SPS),
  );

  assert.deepEqual(frames, [
    ['2', 90, true],
    ['2', 180, false],
    ['2', 450, true],
  ]);
  const { stats } = connection;
  assert.deepEqual(
    [stats.rtxReceived, stats.rtxRecovered, stats.rtxPadding, stats.framesLost, stats.framesSkipped],
    [1, 1, 1, 1, 1],
  );
  // The keyframe request went out when the video started, an RTCP PLI from our SSRC (and not again within 1 s).
  assert.equal(stats.keyframeRequests, 1);
  const [request] = connection.udpSent;
  assert.deepEqual([request[0], request[1], request.readUInt16BE(2), request.readUInt32BE(4)], [0x81, 206, 2, 11]);

  connection.onPacket({ op: VoiceOpcodes.ClientDisconnect, d: { user_id: '2' } });
  assert.deepEqual([connection.videoUsers.size, connection.rtxPrimaries.size], [0, 0]);
  connection.destroy();
});

test('the stream connection answers DAVE proposals, transitions and welcomes', () => {
  const { connection, sent } = mediaConnection('viewer');
  connection.onSessionDescription(description);
  sent.length = 0;
  const transitions = [];
  connection.on('transitioned', id => transitions.push(id));
  connection.onPacket({ op: VoiceOpcodes.ClientsConnect, d: { user_ids: ['2'] } });
  connection.onBinary(VoiceOpcodes.DaveMlsProposals, Buffer.from([0, 1, 2]));
  connection.onPacket({ op: VoiceOpcodes.DavePrepareTransition, d: { transition_id: 4, protocol_version: 1 } });
  connection.onPacket({ op: VoiceOpcodes.DaveExecuteTransition, d: { transition_id: 4 } });
  connection.onBinary(VoiceOpcodes.DaveMlsWelcome, Buffer.from([0, 0, 9]));
  assert.deepEqual(sent, [
    [VoiceOpcodes.DaveMlsCommitWelcome, 'commitwelcome'],
    [VoiceOpcodes.DaveTransitionReady, { transition_id: 4 }],
  ]);
  assert.deepEqual(transitions, [4, 0]);
  connection.destroy();
});

// A logged-in client in a guild with a voice channel, connected to it.
function streamingClient({ ownerStreaming = false } = {}) {
  const client = new Client();
  handlers.READY(
    client,
    { d: { user: { id: '1', username: 'me' }, guilds: [], users: [{ id: '2', username: 'friend' }] } },
    readyShard,
  );
  client.guilds._add({
    id: '10',
    name: 'G',
    channels: [{ id: '11', type: ChannelType.GuildVoice, name: 'voice', guild_id: '10' }],
    voice_states: [
      { user_id: '1', channel_id: '11', session_id: 'voice-session', self_video: false, self_stream: false },
      { user_id: '2', channel_id: '11', session_id: 'other', self_video: false, self_stream: ownerStreaming },
    ],
  });
  const ops = [];
  client.ws.shards.set(0, { id: 0, send: payload => ops.push(payload) });
  client.streams._davey = fakeDavey;
  const media = [];
  client.streams._createConnection = options => {
    const connection = new EventEmitter();
    Object.assign(connection, {
      options,
      frames: [],
      destroyed: false,
      stats: { framesSent: 0 },
      connect() {
        const videoCodec = connection.videoCodec ?? options.video?.codec ?? 'H264';
        setImmediate(() => connection.emit('ready', { videoCodec, audioCodec: 'opus', daveProtocolVersion: 1 }));
      },
      sendFrame(frame, timestamp, layer = 0) {
        connection.frames.push({ types: frame.units?.map(H264.nalType), frame, timestamp, layer });
        return true;
      },
      audio: [],
      sendAudio(packet, timestamp, marker = false) {
        connection.audio.push({ packet, timestamp, marker });
        return true;
      },
      destroy() {
        connection.destroyed = true;
      },
    });
    media.push(connection);
    return connection;
  };
  const dispatch = (t, d) => handlers[t](client, { t, d }, readyShard);
  return { client, ops, media, dispatch };
}

const created = key => ({
  stream_key: key,
  rtc_server_id: '900',
  rtc_channel_id: '901',
  region: 'rotterdam',
  viewer_ids: [],
  paused: false,
});
const server = (key, endpoint = 'rtc-1.example') => ({
  stream_key: key,
  endpoint,
  token: 'stream-token',
  guild_id: null,
});

test('goLive checks the voice connection and permission, then opens the stream and its media', async () => {
  const { client, ops, media, dispatch } = streamingClient();
  const events = [];
  client.on(Events.StreamCreate, stream => events.push(['create', stream.key]));

  client.guilds.cache.get('10').voiceStates.cache.get('1').channelId = null;
  await assert.rejects(client.streams.goLive('11'), { code: 'StreamNotInVoiceChannel' });
  client.guilds.cache.get('10').voiceStates.cache.get('1').channelId = '11';
  const channel = client.channels.cache.get('11');
  channel.permissionsFor = () => ({ has: () => false });
  await assert.rejects(client.streams.goLive(channel), { code: 'StreamMissingPermission' });
  delete channel.permissionsFor;

  const live = client.streams.goLive(channel, { width: 640, height: 360, fps: 15 });
  await tick();
  assert.deepEqual(ops.shift(), {
    op: 18,
    d: { type: 'guild', guild_id: '10', channel_id: '11', preferred_region: null },
  });
  const key = 'guild:10:11:1';
  // The server update may come first.
  dispatch('STREAM_SERVER_UPDATE', server(key));
  dispatch('STREAM_CREATE', created(key));
  const broadcast = await live;
  assert.ok(broadcast instanceof StreamBroadcast);
  assert.equal(broadcast.stream.rtcServerId, '900');
  assert.deepEqual(events, [['create', key]]);
  assert.deepEqual(
    {
      ...media[0].options,
      davey: undefined,
    },
    {
      endpoint: 'rtc-1.example',
      token: 'stream-token',
      serverId: '900',
      sessionId: 'voice-session',
      userId: '1',
      daveGroupId: '899',
      role: 'owner',
      video: { width: 640, height: 360, fps: 15, maxBitrate: 2_500_000, codec: 'H264', layers: [] },
      codecs: null,
      quality: 100,
      davey: undefined,
    },
  );
  await assert.rejects(client.streams.goLive(channel), { code: 'StreamAlreadyOpen' });

  // Pausing brings a server update for the same server: no reconnect. A new server: reconnect.
  broadcast.setPaused(true);
  assert.deepEqual(ops.shift(), { op: 22, d: { stream_key: key, paused: true } });
  dispatch('STREAM_SERVER_UPDATE', server(key));
  assert.equal(media.length, 1);
  dispatch('STREAM_SERVER_UPDATE', server(key, 'rtc-2.example'));
  assert.equal(media.length, 2);
  assert.equal(media[0].destroyed, true);
  await tick();

  const ended = [];
  broadcast.on('end', reason => ended.push(reason));
  broadcast.end();
  assert.deepEqual(ops.shift(), { op: 19, d: { stream_key: key } });
  assert.deepEqual(ended, ['user_requested']);
  dispatch('STREAM_DELETE', { stream_key: key, reason: 'user_requested' });
  assert.equal(client.streams.cache.size, 0);
});

test('play paces H264 frames by fps, starts at a keyframe, and skips video while paused', async () => {
  const { client, media, dispatch } = streamingClient();
  const live = client.streams.goLive('11', { fps: 1000 });
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:1'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1'));
  const broadcast = await live;
  const video = Buffer.concat([
    annexB([pSlice(1)]),
    annexB([SPS, PPS, idrSlice(200)]),
    annexB([pSlice(2)]),
    annexB([pSlice(3)]),
  ]);
  await broadcast.play(Readable.from([video.subarray(0, 50), video.subarray(50)]));
  const frames = media[0].frames;
  assert.deepEqual(
    frames.map(frame => frame.types),
    [[7, 8, 5], [1], [1]],
    'the leading non-keyframe is skipped',
  );
  // 90 kHz / 1000 fps = 90 ticks per frame, counting the skipped one.
  assert.deepEqual(
    frames.slice(1).map((frame, index) => (frame.timestamp - frames[index].timestamp) >>> 0),
    [90, 90],
  );
  const second = broadcast.play(Readable.from([video]));
  await assert.rejects(broadcast.play(Readable.from([])), { code: 'StreamAlreadyPlaying' });
  await second;
  broadcast.setPaused(true);
  await broadcast.play(Readable.from([video]));
  assert.equal(frames.length, 3 + 3, 'each input starts again at its keyframe, and nothing is sent while paused');
  broadcast.end();
  client.destroy();
});

test('play paces IVF and timed frames by their own time, and refuses what it cannot read or send', async () => {
  const { client, ops, media, dispatch } = streamingClient();
  await assert.rejects(client.streams.goLive('11', { codec: 'H266' }), { code: 'InvalidType' });
  const live = client.streams.goLive('11', { fps: 50, codec: 'VP8' });
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:1'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1'));
  const broadcast = await live;
  assert.equal(media[0].options.video.codec, 'VP8');
  // A VP8 keyframe has bit 0 of its first byte clear.
  const key = Buffer.from([0x50, 0x01, 0x00, 0x9d, 0x01, 0x2a]);
  const delta = Buffer.from([0x51, 0x01, 0x00]);
  // A millisecond time base and frames 5, 20 and 5 ms apart: the frame rate varies.
  const header = ivfHeader('VP8');
  header.writeUInt32LE(1000, 16);
  const ivf = Buffer.concat([header, ivfFrame(delta, 0), ivfFrame(key, 5), ivfFrame(delta, 25), ivfFrame(delta, 30)]);
  await broadcast.play(Readable.from([ivf.subarray(0, 20), ivf.subarray(20, 50), ivf.subarray(50)]));
  const sent = media[0].frames;
  const gaps = () => sent.slice(1).map((frame, index) => (frame.timestamp - sent[index].timestamp) >>> 0);
  assert.deepEqual(
    sent.map(({ frame }) => [frame.keyframe, frame.data.length]),
    [
      [true, 6],
      [false, 3],
      [false, 3],
    ],
    'the leading delta frame is skipped',
  );
  assert.deepEqual(gaps(), [1800, 450], '20 and 5 ms on the 90 kHz clock');
  // Timed frames: the next input starts one frame (at 50 fps) after the last one.
  await broadcast.play(
    Readable.from([
      { data: key, time: 7_000 },
      { data: new Uint8Array(delta), time: 7_040 },
    ]),
  );
  assert.deepEqual(gaps().slice(2), [1800, 3600]);
  await assert.rejects(broadcast.play(Readable.from([annexB([SPS, PPS, idrSlice(100)])])), {
    code: 'StreamInputInvalid',
  });
  await assert.rejects(broadcast.play(Readable.from([{ data: 'a frame', time: 0 }])), { code: 'StreamInputInvalid' });
  assert.equal(broadcast.playing, false);
  broadcast.end();
  dispatch('STREAM_DELETE', { stream_key: 'guild:10:11:1', reason: 'user_requested' });
  ops.length = 0;

  // An H264 timed frame is a whole access unit.
  const h264 = client.streams.goLive('11', { codec: 'H264' });
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:1'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1'));
  const second = await h264;
  await second.play(Readable.from([{ data: annexB([SPS, PPS, idrSlice(50)], [0, 0, 1]), time: 0 }]));
  assert.deepEqual(media[1].frames[0].types, [7, 8, 5]);
  second.end();
  dispatch('STREAM_DELETE', { stream_key: 'guild:10:11:1', reason: 'user_requested' });

  // The server wants another codec than the input's.
  const create = client.streams._createConnection;
  client.streams._createConnection = options => Object.assign(create(options), { videoCodec: 'H264' });
  const mismatch = client.streams.goLive('11', { codec: 'VP9' });
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:1'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1'));
  await assert.rejects(mismatch, {
    code: 'StreamCodecUnsupported',
    message: 'The stream server asked for H264 video, but the broadcast sends VP9.',
  });
  client.destroy();
});

test('a viewer’s video stream is Annex-B for H264 and H265, IVF for the others, and ends with the codec', async () => {
  const { client, media, dispatch } = streamingClient({ ownerStreaming: true });
  await assert.rejects(client.streams.watch('guild:10:11:2', { codecs: ['H264', 'MPEG2'] }), { code: 'InvalidType' });
  await assert.rejects(client.streams.watch('guild:10:11:2', { codecs: [] }), { code: 'InvalidType' });
  await assert.rejects(client.streams.watch('guild:10:11:2', { quality: 0 }), { code: 'InvalidType' });
  const watching = client.streams.watch('guild:10:11:2', { codecs: ['VP9', 'VP9', 'H264'] });
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:2'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:2'));
  const viewer = await watching;
  assert.deepEqual(media[0].options.codecs, ['VP9', 'H264']);
  const emit = (codec, frame, timestamp) =>
    media[0].emit('frame', { userId: '2', codec, frame: Buffer.from(frame), keyframe: true, timestamp });
  const collect = stream => {
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    return EventEmitter.once(stream, 'end').then(() => Buffer.concat(chunks));
  };

  const ivf = collect(viewer.createVideoStream());
  // The RTP timestamp wraps between the two frames, 9000 ticks (100 ms) apart.
  emit('VP9', [1, 2, 3], 2 ** 32 - 5000);
  emit('VP9', [4, 5], 4000);
  emit('H264', [0, 0, 0, 1, 0x65, 0x88], 8000);
  assert.deepEqual(
    new IvfReader('VP9').push(await ivf).map(frame => [[...frame.data], frame.time]),
    [
      [[1, 2, 3], 0],
      [[4, 5], 100],
    ],
  );

  const annexb = collect(viewer.createVideoStream());
  emit('H264', [0, 0, 0, 1, 0x65, 0x88], 9000);
  emit('H264', [0, 0, 0, 1, 0x41, 0x9a], 12_000);
  viewer.stop();
  assert.deepEqual([...(await annexb)], [0, 0, 0, 1, 0x65, 0x88, 0, 0, 0, 1, 0x41, 0x9a]);
  assert.equal(viewer.listenerCount('frame'), 0, 'the streams let go of the viewer');
  const late = viewer.createVideoStream();
  assert.equal(
    late.readableEnded || (await collect(late)).length === 0,
    true,
    'a stopped viewer gives an empty stream',
  );
  client.destroy();
});

async function liveBroadcast(options) {
  const harness = streamingClient();
  const live = harness.client.streams.goLive('11', options);
  await tick();
  harness.dispatch('STREAM_CREATE', created('guild:10:11:1'));
  harness.dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1'));
  return { ...harness, broadcast: await live };
}

test('play sends stream audio on the video’s clock, with silence when it pauses and when it ends', async () => {
  const { client, media, broadcast } = await liveBroadcast({ fps: 1000 });
  // Eleven 20 ms packets of a tone.
  const ogg = readFileSync(path.join(__dirname, 'fixtures', 'opus-20ms.ogg'));
  const keyframe = () => Readable.from([annexB([SPS, PPS, idrSlice(50)])]);
  const { audio } = media[0];
  const silent = packet => packet.packet.equals(SILENCE_FRAME);
  const gaps = () => audio.slice(1).map((packet, index) => (packet.timestamp - audio[index].timestamp) >>> 0);
  const started = Date.now();
  await broadcast.play(keyframe(), { audio: Readable.from([ogg]) });
  assert.ok(Date.now() - started >= 190, 'paced at 20 ms a packet');
  assert.equal(media[0].frames.length, 1, 'the video went out too');
  assert.equal(audio.length, 11 + 5);
  assert.deepEqual(
    audio.map(packet => packet.marker),
    [true, ...Array(15).fill(false)],
  );
  assert.deepEqual(gaps(), Array(15).fill(960));
  assert.ok(audio.slice(11).every(silent), 'five frames of silence at the end');

  // Paused for the first ~30 ms: silence, then the tone again as a new talkspurt once the silence is over (packet 5),
  // never going back in time.
  audio.length = 0;
  broadcast.setPaused(true);
  setTimeout(() => broadcast.setPaused(false), 30);
  await broadcast.play(keyframe(), { audio: Readable.from([ogg]) });
  assert.ok(audio.slice(0, 5).every(silent));
  assert.ok(!silent(audio[5]) && audio[5].marker);
  assert.ok(audio.slice(-5).every(silent));
  assert.equal(audio.length, 5 + 6 + 5);
  assert.ok(gaps().every(gap => gap > 0 && gap < 2 ** 31));

  // Video alone sends no audio.
  audio.length = 0;
  await broadcast.play(keyframe());
  assert.equal(audio.length, 0);
  broadcast.end();
  client.destroy();
});

test('a broadcast sends each lower layer from its own input, on the main layer’s timestamps', async () => {
  const { client, ops, media, dispatch, broadcast } = await liveBroadcast({
    width: 1280,
    height: 720,
    fps: 1000,
    maxBitrate: 2_000_000,
    layers: [{ width: 640, height: 360 }],
  });
  // The quality defaults to 50, the bitrate to the main layer's in proportion to the pixels.
  assert.deepEqual(media[0].options.video.layers, [{ width: 640, height: 360, quality: 50, maxBitrate: 500_000 }]);
  await assert.rejects(broadcast.play(Readable.from([])), { code: 'StreamLayerInputsMismatch' });
  const video = size => Readable.from([Buffer.concat([annexB([SPS, PPS, idrSlice(size)]), annexB([pSlice(1)])])]);
  await broadcast.play(video(80), { layers: [video(20)] });
  const timestamps = layer => media[0].frames.filter(frame => frame.layer === layer).map(frame => frame.timestamp);
  assert.equal(timestamps(0).length, 2);
  assert.deepEqual(timestamps(1), timestamps(0));
  const requests = [];
  broadcast.on('keyframeRequest', quality => requests.push(quality));
  media[0].emit('keyframeRequest', 50);
  assert.deepEqual(requests, [50]);
  broadcast.end();
  ops.length = 0;

  // Each lower layer needs its own quality, below 100.
  for (const layers of [
    [{ width: 640, height: 360, quality: 100 }],
    [
      { width: 640, height: 360 },
      { width: 320, height: 180 },
    ],
    [{ width: 0, height: 360 }],
  ]) {
    await assert.rejects(client.streams.goLive('11', { layers }), { code: 'InvalidType' });
  }
  assert.equal(ops.length, 0, 'nothing was asked of the gateway');
  dispatch('STREAM_DELETE', { stream_key: 'guild:10:11:1', reason: 'user_requested' });
  client.destroy();
});

test('an audio input that cannot be read rejects play and stops the video with it', async () => {
  const { client, broadcast } = await liveBroadcast({ fps: 1000 });
  let produced = 0;
  async function* video() {
    for (let index = 0; index < 50; index++) {
      produced++;
      yield annexB(index === 0 ? [SPS, PPS, idrSlice(50)] : [pSlice(index)]);
      await sleep(5);
    }
  }
  const mp3 = Readable.from([Buffer.from('ID3 this is an MP3, not Ogg Opus')]);
  await assert.rejects(broadcast.play(video(), { audio: mp3 }), { code: 'StreamInputInvalid' });
  assert.ok(produced < 50, 'the video input stopped');
  assert.equal(broadcast.playing, false);
  client.destroy();
});

test('a viewer’s audio stream is Ogg Opus, its granule positions following the RTP timestamps', async () => {
  const { client, media, dispatch } = streamingClient({ ownerStreaming: true });
  const watching = client.streams.watch('guild:10:11:2');
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:2'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:2'));
  const viewer = await watching;
  const heard = [];
  viewer.on('audio', ({ timestamp }) => heard.push(timestamp));
  const stream = viewer.createAudioStream();
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  const ended = EventEmitter.once(stream, 'end');
  const opus = Buffer.from([0xfc, 0x01, 0x02]);
  // The timestamp wraps between the second and third packets, and a packet is missing before the last.
  for (const timestamp of [2 ** 32 - 1920, 2 ** 32 - 960, 0, 1920]) {
    media[0].emit('audio', { userId: '2', packet: opus, timestamp });
  }
  viewer.stop();
  await ended;
  assert.equal(heard.length, 4);
  const data = Buffer.concat(chunks);
  const granules = [];
  for (let offset = 0; offset < data.length; ) {
    const count = data[offset + 26];
    const length =
      27 + count + [...data.subarray(offset + 27, offset + 27 + count)].reduce((sum, size) => sum + size, 0);
    const page = Buffer.from(data.subarray(offset, offset + length));
    const stored = page.readUInt32LE(22);
    page.writeUInt32LE(0, 22);
    assert.equal(oggCrc(page), stored);
    granules.push(Number(page.readBigInt64LE(6)));
    offset += length;
  }
  assert.deepEqual(granules, [0, 0, 960, 1920, 2880, 4800]);
  assert.equal(new OggOpusReader().push(data).length, 4);
  client.destroy();
});

test('watch opens another member’s stream, relays its frames, and stop leaves it', async () => {
  const { client, ops, media, dispatch } = streamingClient({ ownerStreaming: true });
  const ownerState = client.guilds.cache.get('10').voiceStates.cache.get('2');
  assert.equal(ownerState.streamKey, 'guild:10:11:2');
  assert.equal(client.guilds.cache.get('10').voiceStates.cache.get('1').streamKey, null);
  await assert.rejects(client.streams.watch('guild:10:11:1'), { code: 'StreamWatchOwn' });
  await assert.rejects(client.streams.watch('test:2'), { code: 'StreamTypeUnsupported' });

  const watching = client.streams.watch(ownerState);
  await tick();
  assert.deepEqual(ops.shift(), { op: 20, d: { stream_key: 'guild:10:11:2' } });
  dispatch('STREAM_CREATE', created('guild:10:11:2'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:2'));
  const viewer = await watching;
  assert.ok(viewer instanceof StreamViewer);
  assert.equal(media[0].options.role, 'viewer');
  const frames = [];
  viewer.on('frame', frame => frames.push(frame.userId));
  media[0].emit('frame', { userId: '2', frame: Buffer.alloc(1), keyframe: true, timestamp: 0 });
  assert.deepEqual(frames, ['2']);

  const updates = [];
  client.on(Events.StreamUpdate, (oldStream, newStream) => updates.push([oldStream.viewerIds, newStream.viewerIds]));
  dispatch('STREAM_UPDATE', { stream_key: 'guild:10:11:2', viewer_ids: ['1'], paused: false, region: 'rotterdam' });
  assert.deepEqual(updates, [[[], ['1']]]);
  assert.equal(client.streams.cache.get('guild:10:11:2').rtcServerId, '900', 'updates keep the RTC server');

  viewer.stop();
  assert.deepEqual(ops.shift(), { op: 19, d: { stream_key: 'guild:10:11:2' } });
  assert.equal(viewer.ended, true);
});

test('a refused stream rejects with its reason, and a failed media connection ends the stream', async () => {
  const { client, ops, media, dispatch } = streamingClient();
  const refused = client.streams.goLive('11');
  await tick();
  dispatch('STREAM_DELETE', { stream_key: 'guild:10:11:1', reason: 'unauthorized' });
  await assert.rejects(refused, { code: 'StreamRefused', message: /unauthorized/ });

  client.streams._createConnection = () => {
    const connection = new EventEmitter();
    connection.connect = () => setImmediate(() => connection.emit('close', 4017));
    connection.destroy = () => {};
    media.push(connection);
    return connection;
  };
  ops.length = 0;
  const failing = client.streams.goLive('11');
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:1'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1'));
  await assert.rejects(failing, { code: 'StreamConnectionFailed', message: /4017/ });
  assert.deepEqual(ops.at(-1), { op: 19, d: { stream_key: 'guild:10:11:1' } }, 'no stream is left without media');

  client.streams._davey = undefined;
  client.streams._requireDavey = () => {
    throw new Error("Cannot find module '@snazzah/davey'");
  };
  await assert.rejects(client.streams.goLive('11'), { code: 'StreamDaveMissing' });
});

test('stream previews, and an account switch ends every session', async () => {
  const { client, dispatch } = streamingClient({ ownerStreaming: true });
  const routes = [];
  client.rest.get = async route => {
    routes.push(['get', route]);
    return { url: 'https://cdn.example/preview.jpg' };
  };
  client.rest.post = async (route, { body: payload }) => routes.push(['post', route, payload.thumbnail.slice(0, 11)]);
  assert.equal(
    await client.streams.fetchPreview(client.guilds.cache.get('10').voiceStates.cache.get('2')),
    'https://cdn.example/preview.jpg',
  );

  const live = client.streams.goLive('11');
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:1'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1'));
  const broadcast = await live;
  await broadcast.setPreview(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  assert.deepEqual(routes, [
    ['get', '/streams/guild:10:11:2/preview'],
    ['post', '/streams/guild:10:11:1/preview', 'data:image/'],
  ]);

  const ended = [];
  broadcast.on('end', reason => ended.push(reason));
  client._clearAccountState();
  assert.deepEqual(ended, ['client_destroyed']);
  assert.equal(client.streams.cache.size, 0);
});

test('before the stream group is ready, encrypted video is neither shown nor sent in the clear', () => {
  const { connection: viewer } = mediaConnection('viewer');
  viewer.onSessionDescription(description);
  viewer.onPacket({ op: VoiceOpcodes.Video, d: { user_id: '2', video_ssrc: 21 } });
  viewer.dave.session.ready = false;
  const frames = [];
  viewer.on('frame', frame => frames.push(frame.keyframe));
  const owner = new RtpCrypto(Buffer.alloc(32, 7));
  let sequence = 0;
  let timestamp = 0;
  const receive = units => {
    timestamp += 6000;
    for (const [index, payload] of H264.packetize(units).entries()) {
      const marker = index === H264.packetize(units).length - 1;
      viewer.onUdp(
        owner.encryptRtp(rtpHeader({ payloadType: 101, sequence: sequence++, timestamp, ssrc: 21, marker }), payload),
      );
    }
  };
  const keyframe = [SPS, PPS, idrSlice(300)];
  // Encrypted (it ends with the DAVE marker): dropped while the group is not ready, even though the IDR header shows.
  receive(H264.splitByLayout(Buffer.concat([H264.toAnnexB(keyframe), TRAILER]), keyframe));
  assert.deepEqual(frames, []);
  assert.equal(viewer.stats.framesUndecryptable, 1);
  viewer.dave.session.ready = true;
  receive(H264.splitByLayout(Buffer.concat([H264.toAnnexB(keyframe), TRAILER]), keyframe));
  assert.deepEqual(frames, [true]);
  viewer.destroy();

  const { connection: sender } = mediaConnection('owner');
  sender.onSessionDescription(description);
  clearInterval(sender.senderReports);
  sender.dave.session.ready = false;
  assert.equal(sender.sendFrame({ units: keyframe }, 0), false);
  assert.deepEqual([sender.udpSent.length, sender.stats.framesHeld], [0, 1]);
  sender.dave.session.ready = true;
  assert.equal(sender.sendFrame({ units: keyframe }, 0), true);
  sender.destroy();
});

test('a held frame makes the broadcast wait for the next keyframe, and READY ends the old session’s streams', async () => {
  const { client, media, dispatch } = streamingClient();
  const live = client.streams.goLive('11', { fps: 1000 });
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:1'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1'));
  const broadcast = await live;
  const connection = media[0];
  let refuse = 1;
  const send = connection.sendFrame;
  connection.sendFrame = (units, timestamp) => (refuse-- > 0 ? false : send(units, timestamp));
  await broadcast.play(
    Readable.from([
      Buffer.concat([
        annexB([SPS, PPS, idrSlice(100)]),
        annexB([pSlice(1)]),
        annexB([SPS, PPS, idrSlice(120)]),
        annexB([pSlice(2)]),
      ]),
    ]),
  );
  assert.deepEqual(
    connection.frames.map(frame => frame.types),
    [[7, 8, 5], [1]],
    'the P frame after the held keyframe is skipped',
  );

  const ended = [];
  broadcast.on('end', reason => ended.push(reason));
  handlers.READY(client, { d: { user: { id: '1', username: 'me' }, guilds: [] } }, readyShard);
  assert.deepEqual(ended, ['session_replaced']);
  assert.equal(client.streams.cache.size, 0);
});

test('re-opening or re-watching right after close waits for STREAM_DELETE instead of falsely refusing', async () => {
  const { client, ops, dispatch } = streamingClient({ ownerStreaming: true });
  const watching = client.streams.watch('guild:10:11:2');
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:2'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:2'));
  const first = await watching;
  ops.length = 0;

  // Stop, then watch immediately before Discord sends STREAM_DELETE for the old op 19.
  first.stop();
  assert.deepEqual(ops.shift(), { op: 19, d: { stream_key: 'guild:10:11:2' } });
  const rewatch = client.streams.watch('guild:10:11:2');
  await tick();
  assert.equal(ops.length, 0, 'op 20 waits until the prior op 19 delete is acknowledged');
  dispatch('STREAM_DELETE', { stream_key: 'guild:10:11:2', reason: 'user_requested' });
  await tick();
  assert.deepEqual(ops.shift(), { op: 20, d: { stream_key: 'guild:10:11:2' } });
  dispatch('STREAM_CREATE', created('guild:10:11:2'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:2'));
  const second = await rewatch;
  assert.ok(second instanceof StreamViewer);
  second.stop();
  client.destroy();
});

test('double server failover cancels the stale connect timeout and keeps the healthy connection', async () => {
  const { client, media, dispatch } = streamingClient();
  let connections = 0;
  client.streams._createConnection = options => {
    const connection = new EventEmitter();
    connections++;
    const index = connections;
    Object.assign(connection, {
      options,
      destroyed: false,
      stats: {},
      connect() {
        // First connection (initial) and third connection (srv-2) become ready; second (srv-1) stalls.
        if (index !== 2) setImmediate(() => connection.emit('ready', { videoCodec: 'H264', daveProtocolVersion: 1 }));
      },
      destroy() {
        connection.destroyed = true;
      },
    });
    media.push(connection);
    return connection;
  };
  const live = client.streams.goLive('11');
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:1'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1', 'rtc-0.example'));
  const broadcast = await live;
  const ended = [];
  broadcast.on('end', reason => ended.push(reason));

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1', 'rtc-1.example'));
    assert.equal(media[1].destroyed, false);
    // Second failover arrives while rtc-1 is still connecting: rtc-1 is cancelled and destroyed.
    dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1', 'rtc-2.example'));
    await tick();
    mock.timers.tick(20_001);
    await tick();
    assert.equal(media[1].destroyed, true);
    assert.equal(broadcast._cancelConnect, null);
    assert.equal(broadcast.connection, media[2]);
    assert.equal(media[2].destroyed, false);
    assert.equal(broadcast.ended, false);
    assert.deepEqual(ended, []);
  } finally {
    mock.timers.reset();
  }
  broadcast.end();
  client.destroy();
});

test('play aborts idle sibling inputs on error or broadcast.end() and sends no post-sleep frames', async () => {
  const { client, media, broadcast } = await liveBroadcast({ fps: 20 });
  const idleVideo = new PassThrough();
  const badAudio = Readable.from([Buffer.from('not an ogg stream')]);
  await assert.rejects(broadcast.play(idleVideo, { audio: badAudio }), { code: 'StreamInputInvalid' });
  assert.equal(idleVideo.destroyed, true, 'sibling input is destroyed when peer fails');
  assert.equal(broadcast.playing, false);

  // Audio fails while video is sleeping between frame 0 and frame 1: frame 1 is not sent.
  media[0].frames.length = 0;
  async function* twoFrames() {
    yield Buffer.concat([annexB([SPS, PPS, idrSlice(40)]), annexB([pSlice(1)])]);
  }
  async function* failSoon() {
    await sleep(10);
    throw new Error('audio failed');
  }
  await assert.rejects(broadcast.play(twoFrames(), { audio: failSoon() }), { message: 'audio failed' });
  assert.equal(media[0].frames.length, 1, 'no frame sent after abort during sleep');

  // Calling broadcast.end() while input is idle resolves play() immediately.
  const quiet = new PassThrough();
  const running = broadcast.play(quiet);
  await tick();
  broadcast.end();
  await running;
  assert.equal(broadcast.playing, false);
  assert.equal(quiet.destroyed, true);
  client.destroy();
});

test('missing shard, preview/option validation, and request timeout cleanup behave cleanly', async () => {
  const { client, ops, dispatch } = streamingClient();
  // Option validation rejects non-positive / non-finite numbers and test previews.
  for (const options of [
    { width: 0 },
    { height: -1 },
    { fps: 0 },
    { fps: Number.NaN },
    { maxBitrate: Number.POSITIVE_INFINITY },
    { width: 0, height: 0, layers: [{ width: 640, height: 360, quality: 50 }] },
  ]) {
    await assert.rejects(client.streams.goLive('11', options), { code: 'InvalidType' });
  }
  await assert.rejects(client.streams.fetchPreview('test:123'), { code: 'StreamTypeUnsupported' });

  // Missing shard rejects cleanly without leaking _pending.
  client.ws.shards.clear();
  await assert.rejects(client.streams.goLive('11'), { code: 'StreamConnectionFailed' });
  assert.equal(client.streams._pending.size, 0);

  // setPreview rejects null image and ended broadcasts.
  client.ws.shards.set(0, { id: 0, send: payload => ops.push(payload) });
  // Request timeout after STREAM_CREATE cleans cache and sends op 19 so Discord closes the half-open stream.
  ops.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const timedOut = client.streams.goLive('11');
    await tick();
    dispatch('STREAM_CREATE', created('guild:10:11:1'));
    mock.timers.tick(15_001);
    await assert.rejects(timedOut, { code: 'StreamTimeout' });
    assert.equal(client.streams.cache.size, 0);
    assert.deepEqual(ops.at(-1), { op: 19, d: { stream_key: 'guild:10:11:1' } });
    dispatch('STREAM_DELETE', { stream_key: 'guild:10:11:1', reason: 'user_requested' });
  } finally {
    mock.timers.reset();
  }

  const live = client.streams.goLive('11');
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:1'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:1'));
  const broadcast = await live;
  await assert.rejects(broadcast.setPreview(null), { code: 'InvalidType' });
  broadcast.end();
  await assert.rejects(broadcast.setPreview(Buffer.from([0xff, 0xd8])), { code: 'StreamEnded' });
  client.destroy();
});

test('MediaConnection splits roles, survives malformed DAVE/RTCP, upgrades DAVE 0->1, gates PLI, and detects dead heartbeats', () => {
  const { connection: owner } = mediaConnection('owner');
  const { connection: viewer, sent: viewerSent } = mediaConnection('viewer');
  assert.ok(owner instanceof OwnerMediaConnection && owner instanceof MediaConnection);
  assert.ok(viewer instanceof ViewerMediaConnection && viewer instanceof MediaConnection);

  // Truncated RTCP Generic NACK (8 bytes) does not crash owner.
  const srv = new RtpCrypto(Buffer.alloc(32, 7));
  owner.onSessionDescription({ ...description, dave_protocol_version: 0 });
  clearInterval(owner.senderReports);
  assert.doesNotThrow(() => owner.onUdp(srv.encryptRtcp(Buffer.from([0x81, 205, 0x00, 0x01, 0, 0, 0, 9]))));

  // DAVE starts at 0 and upgrades cleanly via DavePrepareEpoch (epoch 1 -> sends key package).
  viewer.onSessionDescription({ ...description, dave_protocol_version: 0 });
  clearInterval(viewer.receivePoll);
  viewerSent.length = 0;
  viewer.onPacket({ op: VoiceOpcodes.DavePrepareEpoch, d: { epoch: 1, protocol_version: 1 } });
  assert.equal(viewerSent.filter(([op]) => op === VoiceOpcodes.DaveMlsKeyPackage).length, 1);

  // Malformed / throwing DAVE binary frames never throw uncaught.
  viewer.dave.session.processProposals = () => {
    throw new Error('Failed to process proposals: NoGroup');
  };
  assert.doesNotThrow(() => viewer.onBinary(VoiceOpcodes.DaveMlsProposals, Buffer.alloc(0)));
  assert.doesNotThrow(() => viewer.onBinary(VoiceOpcodes.DaveMlsProposals, Buffer.from([0, 1, 2])));
  assert.doesNotThrow(() => viewer.onBinary(VoiceOpcodes.DaveMlsWelcome, Buffer.from([0])));

  // Single-layer streams:[{ active: false }] with video_ssrc clears instead of falling back to video_ssrc.
  viewer.onPacket({
    op: VoiceOpcodes.Video,
    d: { user_id: '2', video_ssrc: 21, streams: [{ ssrc: 21, rtx_ssrc: 22, active: false }] },
  });
  assert.equal(viewer.selected.has('2'), false);
  assert.equal(viewer.videoUsers.size, 0);

  // PLI is held until DAVE is ready, then fired on transition.
  viewer.dave.session.ready = false;
  viewer.onPacket({
    op: VoiceOpcodes.Video,
    d: { user_id: '2', video_ssrc: 21, streams: [{ ssrc: 21, rtx_ssrc: 22, active: true }] },
  });
  viewer.udpSent.length = 0;
  const pkt = srv.encryptRtp(
    rtpHeader({ payloadType: 101, sequence: 1, timestamp: 900, ssrc: 21, marker: true }),
    Buffer.concat([SPS, TRAILER]),
  );
  viewer.onUdp(pkt);
  assert.equal(viewer.stats.keyframeRequests, 0, 'no PLI wasted while DAVE is not ready');
  viewer.dave.session.ready = true;
  viewer.onBinary(VoiceOpcodes.DaveMlsWelcome, Buffer.from([0, 0, 9]));
  assert.equal(viewer.stats.keyframeRequests, 1, 'PLI fires as soon as DAVE becomes ready');

  // Missed heartbeat ACKs close the connection with code 4000.
  const closes = [];
  owner.on('close', code => closes.push(code));
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    owner.onPacket({ op: VoiceOpcodes.Hello, d: { heartbeat_interval: 100 } });
    mock.timers.tick(100);
    owner.onPacket({ op: VoiceOpcodes.HeartbeatAck, d: {} });
    mock.timers.tick(100);
    assert.equal(owner.closed, false, 'ACK kept connection alive');
    mock.timers.tick(200);
    assert.deepEqual(closes, [4000], 'two unacked heartbeats close the socket');
  } finally {
    mock.timers.reset();
  }
  viewer.destroy();
  owner.destroy();
});

test('JitterBuffer evicts pre-join orphans before wrap, recovers from sequence jumps, and skips NACKs when maxNacks is 0', () => {
  const jb = new JitterBuffer({ isFrameStart: H264.isFrameStart });
  const midFrag = Buffer.from([0x7c, 0x05, 0xaa, 0xbb]);
  const endFrag = Buffer.from([0x7c, 0x45, 0xcc, 0xdd]);
  const singleNal = Buffer.from([0x65, 0x88, 0x11, 0x22]);
  jb.push({ sequence: 100, timestamp: 1000, marker: false }, midFrag, 0);
  jb.push({ sequence: 101, timestamp: 1000, marker: true }, endFrag, 0);
  jb.push({ sequence: 102, timestamp: 2000, marker: true }, singleNal, 0);
  assert.equal(jb.poll(0).frames.length, 1);
  assert.equal(jb.packets.size, 0, 'pre-join orphan packets were evicted');

  // Wrap all the way back to sequence 100: fresh frame emits cleanly.
  let seq = 103;
  let ts = 3000;
  for (let index = 0; index < 65_533; index++) {
    jb.push({ sequence: seq, timestamp: ts, marker: true }, singleNal, index);
    jb.poll(index);
    seq = (seq + 1) & 0xffff;
    ts += 1000;
  }
  jb.push({ sequence: 100, timestamp: ts, marker: true }, singleNal, 70_000);
  assert.equal(jb.poll(70_000).frames.length, 1, 'wrapped sequence 100 is not shadowed by stale orphan');

  // Sequence jump across half the 16-bit space (+33000) resyncs instead of dropping forever.
  let emitted = 0;
  for (let index = 0; index < 40; index++) {
    jb.push(
      { sequence: (100 + 33_000 + index) & 0xffff, timestamp: ts + (index + 1) * 1000, marker: true },
      singleNal,
      80_000 + index,
    );
    emitted += jb.poll(80_000 + index).frames.length;
  }
  assert.ok(emitted > 0, 'recovered after 33000-packet jump');

  // Audio jitter buffer (maxNacks: 0) never populates NACK tracking on gaps.
  const audioJb = new JitterBuffer({ isFrameStart: () => true, maxDelay: 100, maxNacks: 0 });
  audioJb.push({ sequence: 1, timestamp: 0, marker: true }, singleNal, 0);
  audioJb.push({ sequence: 5, timestamp: 3840, marker: true }, singleNal, 0);
  assert.equal(audioJb.nacks.size, 0);
  assert.deepEqual(audioJb.poll(0).nack, []);
});

test('truncated codec payloads return null, empty VP9 returns [], and viewer streams bound memory under backpressure', async () => {
  assert.equal(H264.depacketize([Buffer.from([24, 0x01, 0xf4, 0x65, 0x88])]), null);
  assert.equal(H265.depacketize([Buffer.from([48 << 1, 1, 0x01, 0xf4, 0x26, 0x01])]), null);
  assert.equal(Av1.depacketize([Buffer.from([0x00, 0xf4, 0x03, 0x30, 0x01])]), null);
  assert.equal(Vp8.depacketize([Buffer.from([0x90, 0x80, 0x80])]), null);
  assert.equal(Vp9.depacketize([Buffer.from([0x8c, 0x80])]), null);
  assert.deepEqual(Vp9.packetize(Buffer.alloc(0), { pictureId: 1, keyframe: true, width: 100, height: 100 }), []);

  // Backpressure on createVideoStream and createAudioStream caps queued bytes when consumer pauses.
  const { client, media, dispatch } = streamingClient({ ownerStreaming: true });
  const watching = client.streams.watch('guild:10:11:2');
  await tick();
  dispatch('STREAM_CREATE', created('guild:10:11:2'));
  dispatch('STREAM_SERVER_UPDATE', server('guild:10:11:2'));
  const viewer = await watching;
  const videoStream = viewer.createVideoStream();
  const audioStream = viewer.createAudioStream();
  const bigFrame = Buffer.alloc(600_000, 1);
  for (let index = 0; index < 20; index++) {
    media[0].emit('frame', {
      userId: '2',
      codec: 'H264',
      frame: bigFrame,
      keyframe: index % 5 === 0,
      timestamp: index * 3000,
    });
  }
  assert.ok(
    videoStream.readableLength <= videoStream.readableHighWaterMark + bigFrame.length,
    'video buffer is bounded',
  );
  const opus = Buffer.alloc(1000, 0xfc);
  for (let index = 0; index < 500; index++) {
    media[0].emit('audio', { userId: '2', packet: opus, timestamp: index * 960 });
  }
  assert.ok(audioStream.readableLength <= audioStream.readableHighWaterMark + 2048, 'audio buffer is bounded');
  videoStream.destroy();
  audioStream.destroy();
  viewer.stop();
  client.destroy();
});
