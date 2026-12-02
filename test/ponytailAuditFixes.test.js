'use strict';

// Regression tests for the full-repo audit fixes across Go Live media/DAVE, auth/gateway lifecycle,
// settings, presence/message, interactions, subscriptions, collectors, LimitedCollection, and DM indexing.
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { mock, test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { WebSocketManager: WSWebSocketManager } = require('@discordjs/ws');
const { ChannelType, ComponentType, MessageFlags } = require('discord-api-types/v10');
const cjs = require('../src');
const { Client, Events, LimitedCollection, MessageCollector, ReactionCollector, Status } = cjs;
const { VideoCodecs } = require('../src/client/voice/media/Codecs');
const { DaveSession } = require('../src/client/voice/media/Dave');
const H264 = require('../src/client/voice/media/H264');
const { JitterBuffer } = require('../src/client/voice/media/JitterBuffer');
const { MediaConnection, VoiceOpcodes } = require('../src/client/voice/media/MediaConnection');
const Rtp = require('../src/client/voice/media/Rtp');
const { StreamBroadcast } = require('../src/client/voice/media/StreamBroadcast');
const Vp9 = require('../src/client/voice/media/Vp9');
const handlers = require('../src/client/websocket/handlers');
const WebSocketShard = require('../src/client/websocket/WebSocketShard');
const { WireType, encode } = require('../src/util/Protobuf');

const readyShard = { id: 0, status: Status.Ready, checkReady() {} };
const TRAILER = Buffer.from([0x12, 0x34, 0x00, 0x08, 0xfa, 0xfa]);
const KEY = [...Buffer.alloc(32, 9)];

function makeDavey(overrides = {}) {
  const calls = [];
  class MockDAVESession {
    constructor(version, userId, groupId) {
      this.version = version;
      this.userId = userId;
      this.groupId = groupId;
      this.ready = false;
      this.passthrough = false;
      this.externalSenders = [];
      calls.push(['new', version, userId, groupId]);
    }
    reinit(version, userId, groupId) {
      this.version = version;
      calls.push(['reinit', version, userId, groupId]);
    }
    reset() {
      this.ready = false;
      calls.push(['reset']);
    }
    setPassthroughMode(enabled, expiry) {
      this.passthrough = enabled;
      calls.push(['passthrough', enabled, expiry]);
    }
    canPassthrough() {
      return this.passthrough;
    }
    setExternalSender(payload) {
      this.externalSenders.push(payload);
      calls.push(['externalSender', payload]);
    }
    getSerializedKeyPackage() {
      return Buffer.from('kp');
    }
    processCommit(data) {
      if (overrides.failCommit) throw new Error('bad commit');
      calls.push(['commit', data]);
    }
    processWelcome(data) {
      if (overrides.failWelcome) throw new Error('bad welcome');
      this.ready = true;
      calls.push(['welcome', data]);
    }
    encrypt(_t, _c, frame) {
      return Buffer.concat([frame, TRAILER]);
    }
    decrypt(_u, _t, frame) {
      if (frame.subarray(-TRAILER.length).equals(TRAILER)) return frame.subarray(0, -TRAILER.length);
      if (this.passthrough) return frame;
      throw new Error('unencrypted');
    }
  }
  return {
    calls,
    davey: {
      DAVE_PROTOCOL_VERSION: 1,
      MediaType: { AUDIO: 0, VIDEO: 1 },
      Codec: { H264: 4, OPUS: 1, VP9: 6 },
      DAVESession: MockDAVESession,
    },
  };
}

test('DaveSession blocks plaintext injection, handles 1->0 downgrade, caches externalSender, and recovers repeated bad commits', () => {
  const { davey, calls } = makeDavey({ failCommit: true });
  const dave = new DaveSession(davey, 1, '1', '500');
  const invalidated = [];
  const keyPackages = [];
  dave.on('invalidateTransition', id => invalidated.push(id));
  dave.on('keyPackage', kp => keyPackages.push(kp));

  // External sender stored before session exists is replayed on reinit().
  const ext = Buffer.from('ext-sender');
  dave.setExternalSender(ext);
  dave.reinit();
  assert.deepEqual(dave.session.externalSenders, [ext]);
  assert.equal(keyPackages.length, 1);

  // While protocolVersion > 0 and session.ready is false, plaintext frames MUST be rejected (null).
  assert.equal(dave.decrypt(davey.MediaType.VIDEO, Buffer.from('plaintext-frame'), '2'), null);
  assert.equal(dave.decrypt(davey.MediaType.VIDEO, Buffer.from([1, 2, 0xfa, 0xfa]), '2'), null);

  // Consecutive failing commits while reinitializing still emit invalidateTransition and reinit.
  assert.equal(dave.processCommit(Buffer.from([0, 7, 1, 2])).success, false);
  assert.equal(dave.reinitializing, true);
  assert.equal(dave.processCommit(Buffer.from([0, 8, 1, 2])).success, false);
  assert.deepEqual(invalidated, [7, 8]);

  // Stale pendingTransitions are cleared on reinit().
  dave.prepareTransition({ transition_id: 9, protocol_version: 1 });
  assert.equal(dave.pendingTransitions.has(9), true);
  dave.reinit();
  assert.equal(dave.pendingTransitions.size, 0);

  // Downgrade 1 -> 0 resets session and enables passthrough via reinit().
  dave.session.ready = true;
  dave.prepareTransition({ transition_id: 10, protocol_version: 0 });
  assert.equal(dave.executeTransition(10), true);
  assert.equal(dave.protocolVersion, 0);
  assert.equal(dave.downgraded, true);
  assert.ok(calls.some(([name]) => name === 'reset'));

  // At protocolVersion 0 with session not ready, plaintext ending in 0xfa 0xfa is NOT dropped.
  const trailingFaFa = Buffer.from([1, 2, 3, 0xfa, 0xfa]);
  assert.ok(dave.decrypt(davey.MediaType.VIDEO, trailingFaFa, '2').equals(trailingFaFa));

  // MediaConnection caches DaveMlsExternalSender arriving before SessionDescription and replays on 0 -> 1 upgrade.
  const { davey: davey2 } = makeDavey();
  const conn = new MediaConnection({
    endpoint: 'rtc.example',
    token: 't',
    serverId: '501',
    sessionId: 's',
    userId: '1',
    daveGroupId: '500',
    role: 'viewer',
    davey: davey2,
  });
  conn.send = () => {};
  conn.sendBinary = () => {};
  const ext2 = Buffer.from('early-ext');
  conn.onBinary(VoiceOpcodes.DaveMlsExternalSender, ext2);
  conn.onSessionDescription({ secret_key: KEY, video_codec: 'H264', dave_protocol_version: 0 });
  assert.equal(conn.dave.session, null);
  conn.onPacket({ op: VoiceOpcodes.DavePrepareEpoch, d: { epoch: 1, protocol_version: 1 } });
  assert.deepEqual(conn.dave.session.externalSenders, [ext2]);
  conn.destroy();
});

test('JitterBuffer prevents backward-jump spin, spaced NACK storms, and tracks markers for O(1) collect', () => {
  // 1) 2-packet backward jump: non-start at 30000 then start at 1000 must reset instead of leaving highest=30000.
  const jb = new JitterBuffer({ isFrameStart: H264.isFrameStart, maxDelay: 50, capacity: 2048 });
  const nonStart = Buffer.from([0x7c, 0x05, 0x01]);
  const start = Buffer.from([0x65, 0x88, 0x01]);
  jb.push({ sequence: 30_000, timestamp: 1000, marker: false }, nonStart, 0);
  jb.push({ sequence: 1000, timestamp: 2000, marker: false }, start, 0);
  assert.equal(jb.highest, 1000);
  assert.equal(jb.nextSequence, 1000);
  assert.equal(jb.poll(100).frames.length, 0);

  // 2) 16 spaced packets jumping 2000 seqs at a time must never grow nacks beyond capacity.
  const jb2 = new JitterBuffer({ isFrameStart: () => true, capacity: 2048, maxNacks: 3 });
  jb2.push({ sequence: 100, timestamp: 1000, marker: false }, start, 0);
  for (let step = 1; step <= 16; step++) {
    jb2.push({ sequence: (100 + step * 2000) & 0xffff, timestamp: 1000 + step * 90, marker: false }, start, step);
    assert.ok(jb2.nacks.size <= jb2.capacity, `nacks ${jb2.nacks.size} exceeded capacity ${jb2.capacity}`);
  }

  // 3) Marker tracking stays in sync across push/poll/reset and allows immediate O(1) null while incomplete.
  const jb3 = new JitterBuffer({ isFrameStart: () => true });
  for (let i = 0; i < 10; i++) {
    jb3.push({ sequence: i, timestamp: 500, marker: false }, start, 0);
  }
  assert.equal(jb3.markers.size, 0);
  assert.equal(jb3.collect(0), null);
  jb3.push({ sequence: 10, timestamp: 500, marker: true }, start, 0);
  assert.equal(jb3.markers.get(500), 1);
  assert.equal(jb3.poll(0).frames.length, 1);
  assert.equal(jb3.markers.size, 0);
});

test('MediaConnection validates WS payloads, ignores duplicate Ready, and validates UDP IP discovery source/SSRC/offset', async () => {
  const { davey } = makeDavey();
  const makeConn = () => {
    const conn = new MediaConnection({
      endpoint: 'rtc.example',
      token: 't',
      serverId: '501',
      sessionId: 's',
      userId: '1',
      daveGroupId: '500',
      role: 'viewer',
      davey,
    });
    conn.send = () => {};
    conn.sendBinary = () => {};
    conn.sendUdp = () => {};
    const errors = [];
    conn.on('error', err => errors.push(err));
    return { conn, errors };
  };

  // Malformed JSON primitives and bad Hello/SessionDescription call fail() safely instead of crashing.
  for (const raw of ['null', '123', JSON.stringify({ op: VoiceOpcodes.Hello, d: null })]) {
    const { conn } = makeConn();
    assert.doesNotThrow(() => conn.onMessage(raw));
    conn.destroy();
  }
  {
    const { conn, errors } = makeConn();
    conn.onMessage(JSON.stringify({ op: VoiceOpcodes.Hello, d: { heartbeat_interval: 0 } }));
    assert.equal(conn.closed, true);
    assert.equal(errors.length, 1);
  }
  {
    const { conn, errors } = makeConn();
    conn.onMessage(JSON.stringify({ op: VoiceOpcodes.SessionDescription, d: { secret_key: [1, 2, 3] } }));
    assert.equal(conn.closed, true);
    assert.equal(errors.length, 1);
  }

  // UDP IP discovery ignores off-path rinfo and mismatched SSRC, and reads port at fixed offset 72.
  {
    const { conn } = makeConn();
    conn.remote = { ip: '198.51.100.10', port: 50000 };
    const discovery = conn.discoverAddress(0x12345678);

    const makeAnswer = (ssrc, ip, port, extra = 0) => {
      const buf = Buffer.alloc(74 + extra);
      buf.writeUInt16BE(2, 0);
      buf.writeUInt16BE(70, 2);
      buf.writeUInt32BE(ssrc >>> 0, 4);
      buf.write(ip, 8, 'utf8');
      buf.writeUInt16BE(port, 72);
      return buf;
    };

    // Wrong source IP -> ignored.
    conn.onUdp(makeAnswer(0x12345678, '1.2.3.4', 1111), { address: '203.0.113.99', port: 50000 });
    assert.ok(conn.pendingDiscovery, 'off-path discovery answer ignored');

    // Wrong SSRC -> ignored.
    conn.onUdp(makeAnswer(0xdeadbeef, '1.2.3.4', 2222), { address: '198.51.100.10', port: 50000 });
    assert.ok(conn.pendingDiscovery, 'mismatched SSRC ignored');

    // Valid source + SSRC + trailing bytes -> resolves port from offset 72 (not length - 2).
    const valid = makeAnswer(0x12345678, '192.0.2.55', 43210, 6);
    valid.writeUInt16BE(9999, valid.length - 2);
    conn.onUdp(valid, { address: '198.51.100.10', port: 50000 });
    assert.deepEqual(await discovery, { ip: '192.0.2.55', port: 43210 });
    conn.destroy();
  }
});

test('Vp9 truncated descriptors, RtpCrypto padding/extension validation, and StreamBroadcast readChunks leak-free abort', async () => {
  // Truncated VP9 SS / flexible P_DIFF / empty payload all return null.
  assert.equal(Vp9.depacketize([Buffer.from([0x0e, 0x08, 0x05])]), null);
  assert.equal(Vp9.depacketize([Buffer.from([0x0e, 0x10])]), null);
  assert.equal(Vp9.depacketize([Buffer.from([0x5c, 0x01])]), null);
  assert.equal(Vp9.depacketize([Buffer.from([0x0e, 0x08, 0x00])]), null);
  assert.equal(Vp9.depacketize([Buffer.from([0x08, 0x01]), Buffer.alloc(0), Buffer.from([0x04, 0x01])]), null);

  // Codecs.VP9.isKeyframe inspects decrypted frame header, ignoring spoofed RTP P-bit.
  const vp9Delta = Buffer.from([0x84, 0x00, 0x00]); // frame_marker=2, profile=0, show_existing=0, frame_type=1 (delta)
  const vp9Key = Buffer.from([0x82, 0x49, 0x83, 0x42]); // frame_type=0 (keyframe)
  const spoofedPayloads = [Buffer.from([0x8c, 0x80, 0x01])]; // P bit = 0 (spoofed keyframe)
  assert.equal(VideoCodecs.VP9.isKeyframe(vp9Delta, spoofedPayloads), false);
  assert.equal(VideoCodecs.VP9.isKeyframe(vp9Key, spoofedPayloads), true);

  // Rtp cleanup: parseRtpHeader unexported, cumulativeLost removed, invalid extension/padding rejected.
  assert.equal('parseRtpHeader' in Rtp, false);
  const cryptoRtp = new Rtp.RtpCrypto(KEY);
  const badExtHeader = Buffer.alloc(16);
  badExtHeader[0] = (2 << 6) | 0x10; // V=2, X=1
  badExtHeader[1] = 101;
  badExtHeader.writeUInt16BE(50, 14); // 200-byte extension on 4-byte payload
  assert.equal(cryptoRtp.decryptRtp(cryptoRtp.seal(badExtHeader, Buffer.from([1, 2, 3, 4]))), null);

  const badPadHeader = Buffer.alloc(12);
  badPadHeader[0] = (2 << 6) | 0x20; // V=2, P=1
  badPadHeader[1] = 101;
  assert.equal(cryptoRtp.decryptRtp(cryptoRtp.seal(badPadHeader, Buffer.from([1, 2, 0]))), null);
  assert.equal(cryptoRtp.decryptRtp(cryptoRtp.seal(badPadHeader, Buffer.from([1, 2, 99]))), null);

  // H264.hasNalType detects IDR without allocations.
  assert.equal(
    H264.hasNalType(H264.toAnnexB([Buffer.from([0x67, 0x42]), Buffer.from([0x65, 0x88])]), b => (b & 0x1f) === 5),
    true,
  );
  assert.equal(
    H264.hasNalType(H264.toAnnexB([Buffer.from([0x41, 0x9a])]), b => (b & 0x1f) === 5),
    false,
  );

  // StreamBroadcast readChunks: handles thousands of chunks cleanly and aborts a stalled iterator immediately.
  const broadcast = new StreamBroadcast(
    { _closeSession() {}, _sessions: new Map(), client: { emit() {} } },
    {
      key: 'guild:1:2:3',
      guild: null,
      channelId: '2',
      rtcServerId: '10',
      sessionId: 's',
      davey: null,
      video: { codec: 'VP8', fps: 60, width: 64, height: 64, maxBitrate: 1000, layers: [] },
    },
  );
  let sentCount = 0;
  broadcast.connection = {
    sendFrame: () => {
      sentCount++;
      return true;
    },
    removeAllListeners() {},
    destroy() {},
  };
  let returned = false;
  const vp8Key = Buffer.from([0x10, 0x00, 0x00, 0x9d, 0x01, 0x2a]);
  let produced = 0;
  const stalledIterable = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (produced < 500) {
            produced++;
            return Promise.resolve({ done: false, value: { data: vp8Key, time: 0 } });
          }
          return new Promise(() => {});
        },
        return() {
          returned = true;
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
  const playing = broadcast.play(stalledIterable);
  while (sentCount < 500) await tick();
  broadcast.end();
  await playing;
  assert.equal(sentCount, 500);
  assert.equal(returned, true);
});

test('StreamManager closes same-tick races, sends op 19 on non-4014 close and server timeout, clears on ShardDisconnect, and Guild adapter guards destroy', async () => {
  const client = new Client();
  const ops = [];
  client.ws.shards.set(0, { id: 0, status: Status.Ready, send: payload => ops.push(payload) });
  handlers.READY(
    client,
    {
      d: {
        user: { id: '1', username: 'me' },
        guilds: [
          {
            id: '10',
            name: 'G',
            channels: [{ id: '11', type: ChannelType.GuildVoice, name: 'vc' }],
            voice_states: [{ user_id: '1', channel_id: '11', session_id: 'vs1' }],
          },
        ],
      },
    },
    readyShard,
  );
  const { davey } = makeDavey();
  client.streams._davey = davey;
  const createdConnections = [];
  client.streams._createConnection = options => {
    const conn = Object.assign(new EventEmitter(), {
      options,
      connect() {},
      destroy() {
        this.destroyed = true;
      },
    });
    createdConnections.push(conn);
    return conn;
  };
  const dispatch = (t, d) => handlers[t](client, { t, d }, readyShard);
  const key = 'guild:10:11:1';

  // 1) Same-tick STREAM_CREATE + STREAM_SERVER_UPDATE + STREAM_DELETE must NOT open a ghost connection.
  const race = client.streams.goLive('11');
  dispatch('STREAM_CREATE', { stream_key: key, rtc_server_id: '900', region: 'us', viewer_ids: [] });
  dispatch('STREAM_SERVER_UPDATE', { stream_key: key, endpoint: 'rtc-1.example', token: 't1' });
  dispatch('STREAM_DELETE', { stream_key: key, reason: 'stream_ended' });
  await assert.rejects(race, { code: 'StreamEnded' });
  assert.equal(createdConnections.length, 0, 'no MediaConnection created after same-tick STREAM_DELETE');

  // 2) Live WS close with code 4000 sends op 19; ShardDisconnect clears sessions and calls.
  ops.length = 0;
  const open2 = client.streams.goLive('11');
  dispatch('STREAM_CREATE', { stream_key: key, rtc_server_id: '901', region: 'us', viewer_ids: [] });
  dispatch('STREAM_SERVER_UPDATE', { stream_key: key, endpoint: 'rtc-2.example', token: 't2' });
  await tick();
  const conn2 = createdConnections.at(-1);
  conn2.emit('ready', { videoCodec: 'H264', daveProtocolVersion: 1 });
  const session2 = await open2;
  conn2.emit('close', 4000);
  assert.equal(session2.ended, true);
  assert.deepEqual(ops.at(-1), { op: 19, d: { stream_key: key } });

  // 3) Late STREAM_CREATE while _closing is ignored and does not populate cache or emit StreamCreate.
  client.streams.cache.delete(key);
  let spuriousCreates = 0;
  client.on(Events.StreamCreate, () => spuriousCreates++);
  dispatch('STREAM_CREATE', { stream_key: key, rtc_server_id: '901', region: 'us', viewer_ids: [] });
  assert.equal(client.streams.cache.has(key), false);
  assert.equal(spuriousCreates, 0);
  dispatch('STREAM_DELETE', { stream_key: key, reason: 'user_requested' });

  // 4) Post-open endpoint: null times out after CONNECT_TIMEOUT and sends op 19.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    ops.length = 0;
    const open3 = client.streams.goLive('11');
    dispatch('STREAM_CREATE', { stream_key: key, rtc_server_id: '902', region: 'us', viewer_ids: [] });
    dispatch('STREAM_SERVER_UPDATE', { stream_key: key, endpoint: 'rtc-3.example', token: 't3' });
    await tick();
    createdConnections.at(-1).emit('ready', { videoCodec: 'H264', daveProtocolVersion: 1 });
    const session3 = await open3;
    let endReason = null;
    session3.on('end', r => (endReason = r));
    dispatch('STREAM_SERVER_UPDATE', { stream_key: key, endpoint: null, token: 't3' });
    mock.timers.tick(20_000);
    assert.equal(session3.ended, true);
    assert.equal(endReason, 'server_timeout');
    assert.deepEqual(ops.at(-1), { op: 19, d: { stream_key: key } });
  } finally {
    mock.timers.reset();
  }
  dispatch('STREAM_DELETE', { stream_key: key, reason: 'user_requested' });

  // 5) ShardDisconnect clears active stream sessions.
  const open4 = client.streams.goLive('11');
  dispatch('STREAM_CREATE', { stream_key: key, rtc_server_id: '903', region: 'us', viewer_ids: [] });
  dispatch('STREAM_SERVER_UPDATE', { stream_key: key, endpoint: 'rtc-4.example', token: 't4' });
  await tick();
  createdConnections.at(-1).emit('ready', { videoCodec: 'H264', daveProtocolVersion: 1 });
  const session4 = await open4;
  client.emit(Events.ShardDisconnect, { code: 4004 }, 0);
  assert.equal(session4.ended, true);
  assert.equal(client.streams._sessions.size, 0);

  // 6) Guild#voiceAdapterCreator stale destroy() does not delete a newer adapter.
  const guild = client.guilds.cache.get('10');
  const m1 = { onVoiceStateUpdate() {}, onVoiceServerUpdate() {}, destroy() {} };
  const m2 = { onVoiceStateUpdate() {}, onVoiceServerUpdate() {}, destroy() {} };
  const a1 = guild.voiceAdapterCreator(m1);
  guild.voiceAdapterCreator(m2);
  a1.destroy();
  assert.equal(client.voice.adapters.get('10'), m2);

  await client.destroy();
});

test('Auth & Gateway lifecycle: QRLogin post-destroy, mid-flight login aborts, serialized destroy/login, _userProperties rotation, READY pruning/proto guard, batched drain, and RESUME member events', async t => {
  // 1) QRLogin succeeds after a prior destroy() (no sticky _destroyed lockout).
  const client = new Client();
  await client.destroy();
  const prevProps = client._userProperties.superProperties;
  const origWs = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = origWs;
  });
  let loginToken = null;
  client.login = async token => {
    loginToken = token;
    return token;
  };
  const remoteAuth = require('../src/client/RemoteAuth');
  const origRun = remoteAuth.prototype.run;
  t.after(() => {
    remoteAuth.prototype.run = origRun;
  });
  remoteAuth.prototype.run = async () => 'QR.TOKEN.OK';
  assert.equal(await client.QRLogin(), 'QR.TOKEN.OK');
  assert.equal(loginToken, 'QR.TOKEN.OK');

  // 2) normalLogin and passkeyLogin abort if destroy() runs mid-flight.
  const client2 = new Client();
  let resolveAuth;
  client2.rest.post = () =>
    new Promise(resolve => {
      resolveAuth = resolve;
    });
  let loginCalled = false;
  client2.login = async () => {
    loginCalled = true;
    return 'X';
  };
  const nl = client2.normalLogin('a@b.c', 'pw');
  await tick();
  await client2.destroy();
  resolveAuth({ token: 'LATE.TOKEN' });
  await assert.rejects(nl, /destroyed/i);
  assert.equal(loginCalled, false);

  const client3 = new Client();
  let resolveStart;
  client3.rest.post = () =>
    new Promise(resolve => {
      resolveStart = resolve;
    });
  const pk = client3.passkeyLogin({
    credentialId: 'abc',
    privateKey: crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey,
    userHandle: 'dXNlcg',
  });
  await tick();
  await client3.destroy();
  resolveStart({ challenge: JSON.stringify({ publicKey: { challenge: 'YQ', rpId: 'discord.com' } }), ticket: 't' });
  await assert.rejects(pk, /destroyed/i);

  // 3) destroy() unblocks a hanging ws.connect() and clears token/state even if ws.destroy() throws.
  const client4 = new Client();
  t.mock.method(WSWebSocketManager.prototype, 'connect', () => new Promise(() => {}));
  t.mock.method(WSWebSocketManager.prototype, 'destroy', async () => {
    throw new Error('ws destroy boom');
  });
  const pendingLogin = client4.login('HANGING.TOKEN.AAA');
  await tick();
  await assert.rejects(client4.destroy(), /ws destroy boom/);
  await assert.rejects(pendingLogin, /destroyed/i);
  assert.equal(client4.token, null);
  assert.notEqual(
    client4._userProperties.superProperties.client_launch_id,
    prevProps.client_launch_id,
    'per-launch UUID regenerated on account clear',
  );
  assert.equal(
    client4.rest.options.headers['x-super-properties'],
    client4._userProperties.userHeaders['x-super-properties'],
  );

  // 4) READY prunes removed guilds, survives malformed proto, preserves settings when proto omitted.
  const client5 = new Client();
  const sentOps = [];
  client5.ws.shards.set(0, { id: 0, status: Status.Ready, send: p => sentOps.push(p) });
  const validSettings = encode([
    {
      field: 11,
      wireType: WireType.LengthDelimited,
      value: encode([
        {
          field: 1,
          wireType: WireType.LengthDelimited,
          value: encode([{ field: 1, wireType: WireType.LengthDelimited, value: Buffer.from('dnd') }]),
        },
      ]),
    },
  ]).toString('base64');
  handlers.READY(
    client5,
    {
      d: {
        user: { id: '1', username: 'me' },
        user_settings_proto: validSettings,
        guilds: [
          { id: '10', name: 'Keep', channels: [{ id: '100', type: ChannelType.GuildText, name: 'a' }] },
          { id: '20', name: 'Leave', channels: [{ id: '200', type: ChannelType.GuildText, name: 'b' }] },
        ],
      },
    },
    readyShard,
  );
  await client5.guilds.subscribe(client5.guilds.cache);
  sentOps.length = 0;

  // Re-identify omits guild 20 and omits user_settings_proto -> guild 20 & channel 200 pruned, settings kept!
  handlers.READY(
    client5,
    { d: { user: { id: '1', username: 'me' }, guilds: [{ id: '10', name: 'Keep', channels: [] }] } },
    readyShard,
  );
  await tick();
  assert.equal(client5.guilds.cache.has('20'), false);
  assert.equal(client5.channels.cache.has('200'), false);
  assert.equal(client5.user.settings.status, 'dnd');
  assert.deepEqual(Object.keys(sentOps[0].d.subscriptions), ['10']);

  // Malformed user_settings_proto in READY does not wedge shard.checkReady().
  let checked = 0;
  assert.doesNotThrow(() =>
    handlers.READY(
      client5,
      {
        d: {
          user: { id: '1', username: 'me' },
          user_settings_proto: Buffer.from([0x0a, 0x7f]).toString('base64'),
          guilds: [{ id: '10', name: 'Keep', channels: [] }],
        },
      },
      { id: 0, checkReady: () => checked++ },
    ),
  );
  assert.equal(checked, 1);

  // 5) VOICE_SERVER_UPDATE handles token: null without crashing debug logging.
  assert.doesNotThrow(() =>
    handlers.VOICE_SERVER_UPDATE(client5, { d: { guild_id: '10', endpoint: null, token: null } }),
  );

  // 6) WebSocketManager#_drainPacketQueue drains >64 packets in strict FIFO order.
  const client6 = new Client();
  const shard6 = new WebSocketShard(client6.ws, 0);
  client6.ws.shards.set(0, shard6);
  const seenNotes = [];
  client6.on(Events.UserNoteUpdate, (_u, _o, note) => seenNotes.push(note));
  for (let i = 0; i < 80; i++) {
    client6.ws.handlePacket({ t: 'USER_NOTE_UPDATE', d: { id: '9', note: `n${i}` } }, shard6);
  }
  client6.ws.status = Status.Ready;
  client6.ws.handlePacket();
  while (seenNotes.length < 80) await tick();
  assert.deepEqual(
    seenNotes,
    Array.from({ length: 80 }, (_, i) => `n${i}`),
  );

  // 7) GUILD_MEMBER_ADD/REMOVE/UPDATE emit during Status.Resuming replay (and stay silent on WaitingForGuilds).
  const resumingShard = { id: 0, status: Status.Resuming, checkReady() {} };
  const waitingShard = { id: 0, status: Status.WaitingForGuilds, checkReady() {} };
  const memberEvents = [];
  client5.on(Events.GuildMemberAdd, m => memberEvents.push(['add', m.id]));
  client5.on(Events.GuildMemberUpdate, (_o, n) => memberEvents.push(['update', n.nickname]));
  client5.on(Events.GuildMemberRemove, m => memberEvents.push(['remove', m.id]));
  handlers.GUILD_MEMBER_ADD(
    client5,
    { d: { guild_id: '10', user: { id: '50', username: 'u' }, roles: [] } },
    waitingShard,
  );
  assert.equal(memberEvents.length, 0, 'silent during WaitingForGuilds');
  handlers.GUILD_MEMBER_ADD(
    client5,
    { d: { guild_id: '10', user: { id: '51', username: 'v' }, roles: [] } },
    resumingShard,
  );
  handlers.GUILD_MEMBER_UPDATE(
    client5,
    { d: { guild_id: '10', user: { id: '51', username: 'v' }, nick: 'NewNick', roles: [] } },
    resumingShard,
  );
  handlers.GUILD_MEMBER_REMOVE(client5, { d: { guild_id: '10', user: { id: '51', username: 'v' } } }, resumingShard);
  assert.deepEqual(memberEvents, [
    ['add', '51'],
    ['update', 'NewNick'],
    ['remove', '51'],
  ]);

  await client5.destroy();
  await client6.destroy();
});

test('ClientUserSettings serialization, PresenceUpdate nameplate safety, Message snapshots guard, Interactions deferred/prototype/cache/destroy fixes, and subscriptions/waits', async () => {
  const client = new Client();
  const sent = [];
  client.ws.shards.set(0, { id: 0, status: Status.Ready, sessionInfo: { sessionId: 'sess' }, send: p => sent.push(p) });
  handlers.READY(
    client,
    {
      d: {
        user: { id: '1', username: 'me' },
        guilds: [
          {
            id: '10',
            name: 'G',
            channels: [{ id: '11', type: ChannelType.GuildText, name: 'gen' }],
          },
        ],
      },
    },
    readyShard,
  );

  // 1) ClientUserSettings: fetch() and edit() serialize on _editQueue.
  const order = [];
  let releaseFetch;
  const protoFor = status =>
    encode([
      {
        field: 1,
        wireType: WireType.LengthDelimited,
        value: encode([{ field: 1, wireType: WireType.Varint, value: 1n }]),
      },
      {
        field: 11,
        wireType: WireType.LengthDelimited,
        value: encode([
          {
            field: 1,
            wireType: WireType.LengthDelimited,
            value: encode([{ field: 1, wireType: WireType.LengthDelimited, value: Buffer.from(status) }]),
          },
        ]),
      },
    ]).toString('base64');
  client.rest.get = async route => {
    if (route === '/users/@me/settings-proto/1') {
      order.push('fetch-start');
      await new Promise(resolve => (releaseFetch = resolve));
      order.push('fetch-end');
      return { settings: protoFor('idle') };
    }
    return {
      applications: [{ id: '60', bot_id: '50', name: 'bot' }],
      application_commands: [
        {
          id: '70',
          application_id: '60',
          version: '1',
          type: 1,
          name: 'cmd',
          options: [{ type: 3, name: 'toString', required: false }],
        },
      ],
    };
  };
  client.rest.patch = async () => {
    order.push('patch');
    return { settings: protoFor('dnd') };
  };
  const f = client.user.settings.fetch();
  const e = client.user.settings.setStatus('dnd');
  await tick();
  assert.deepEqual(order, ['fetch-start'], 'edit waits for in-flight fetch');
  releaseFetch();
  await Promise.all([f, e]);
  assert.deepEqual(order, ['fetch-start', 'fetch-end', 'patch']);
  assert.equal(client.user.settings.status, 'dnd');

  // 2) PresenceUpdate preserves user.collectibles.nameplate.skuId and does not mutate packet.d.
  const user = client.users._add({
    id: '2',
    username: 'bob',
    collectibles: { nameplate: { sku_id: '999', asset: 'a', label: 'l', palette: 'sky' } },
  });
  const rawPresence = { guild_id: '10', user: { id: '2' }, status: 'online', activities: [] };
  handlers.PRESENCE_UPDATE(client, { d: rawPresence }, readyShard);
  assert.equal(user.collectibles.nameplate.skuId, '999');
  assert.equal('guild' in rawPresence, false, 'packet.d not mutated with circular Guild');

  // 3) Message with message_snapshots and no message_reference does not crash.
  const ch = client.channels.cache.get('11');
  const snapMsg = ch.messages._add(
    {
      id: '300',
      channel_id: '11',
      author: { id: '2', username: 'bob' },
      content: '',
      message_snapshots: [{ message: { content: 'hi' } }],
    },
    false,
  );
  assert.equal(snapMsg.messageSnapshots.size, 0);

  // 4) Interactions: deferred reply is NOT hijacked by edit to the original component message,
  //    uncached partial edit preserves author/applicationId, and Object.prototype keys are ignored.
  const posts = [];
  client.rest.post = async (_route, { body }) => {
    posts.push(body);
  };
  const dispatch = (t, d) => {
    client.emit(Events.Raw, { t, d }, 0);
    handlers[t]?.(client, { t, d }, readyShard);
  };
  const compMsg = ch.messages._add(
    {
      id: '400',
      channel_id: '11',
      guild_id: '10',
      author: { id: '50', username: 'bot' },
      application_id: '60',
      components: [{ type: 1, components: [{ type: ComponentType.Button, style: 1, custom_id: 'go', label: 'Go' }] }],
    },
    false,
  );
  const clicking = compMsg.clickButton('go');
  await tick();
  const nonce = posts.at(-1).nonce;
  dispatch('INTERACTION_CREATE', { id: '700', nonce });
  dispatch('INTERACTION_SUCCESS', { id: '700', nonce });
  dispatch('MESSAGE_CREATE', {
    id: '701',
    channel_id: '11',
    guild_id: '10',
    author: { id: '50', username: 'bot' },
    application_id: '60',
    content: '',
    flags: MessageFlags.Loading,
    interaction_metadata: { id: '700', type: 3, user: { id: '1', username: 'me' }, authorizing_integration_owners: {} },
  });
  // Unrelated edit on original component message must NOT hijack deferred reply!
  dispatch('MESSAGE_UPDATE', { id: '400', channel_id: '11', content: 'hijack?', flags: 0 });
  // Evict placeholder from cache to test partial edit preserving author/applicationId.
  ch.messages.cache.delete('701');
  dispatch('MESSAGE_UPDATE', { id: '701', channel_id: '11', content: 'real answer', flags: 0 });
  const reply = await clicking;
  assert.equal(reply.id, '701');
  assert.equal(reply.content, 'real answer');
  assert.equal(reply.author.id, '50');
  assert.equal(reply.applicationId, '60');

  // Named slash options ignore Object.prototype keys like toString.
  const slash = ch.sendSlash('50', 'cmd', {});
  await tick();
  assert.deepEqual(posts.at(-1).data.options, []);
  dispatch('INTERACTION_FAILURE', { id: '702', nonce: posts.at(-1).nonce, reason_code: 1 });
  await assert.rejects(slash, { code: 'InteractionFailed' });

  // 5) fetchMemberList + concurrent guild.subscribe() preserves ranges, and unsubscribed cleanup sets flags false.
  const guild = client.guilds.cache.get('10');
  sent.length = 0;
  const listPromise = guild.members.fetchMemberList('11', { limit: 1, time: 2000 });
  // Unsubscribed guild: cleanup should send typing/threads/activities: false.
  dispatch('GUILD_MEMBER_LIST_UPDATE', {
    guild_id: '10',
    ops: [{ op: 'SYNC', range: [0, 99], items: [{ member: { user: { id: '2', username: 'bob' }, roles: [] } }] }],
  });
  await listPromise;
  assert.deepEqual(sent.at(-1).d.subscriptions['10'], {
    typing: false,
    threads: false,
    activities: false,
    channels: {},
  });

  // Concurrent subscribe during fetchMemberList preserves active channels range!
  sent.length = 0;
  const list2 = guild.members.fetchMemberList('11', { limit: 1, time: 2000 });
  await guild.subscribe({ typing: true, threads: true, activities: true });
  assert.deepEqual(sent[1].d.subscriptions['10'], {
    typing: true,
    threads: true,
    activities: true,
    channels: { 11: [[0, 99]] },
  });

  // 6) client.destroy() cancels in-flight fetchMemberList, _fetchMany, fetchSoundboardSounds, and _waitForGuild!
  const fetchMany = guild.members._fetchMany({ query: 'a', time: 60_000 });
  const fetchSounds = client.guilds.fetchSoundboardSounds({ guildIds: ['10'], time: 60_000 });
  const waitGuild = client.guilds._waitForGuild({ id: '999', name: 'Temp' });
  await client.destroy();
  await assert.rejects(list2, /destroyed/i);
  await assert.rejects(fetchMany, /destroyed/i);
  await assert.rejects(fetchSounds, /destroyed/i);
  const tempGuild = await waitGuild;
  assert.equal(tempGuild.id, '999');
  assert.equal(client.guilds.cache.has('999'), false, 'cancelled _waitForGuild does not pollute cache');
});

test('Collectors, LimitedCollection, O(1) DM lookup, DJSError, and private Util exports cleanup', async () => {
  const client = new Client();
  // 1) UserManager#dmChannel returns null pre-READY instead of throwing TypeError on client.user.id.
  assert.equal(client.users.dmChannel('2'), null);

  handlers.READY(
    client,
    {
      d: {
        user: { id: '1', username: 'me' },
        guilds: [{ id: '10', name: 'G', channels: [{ id: '11', type: ChannelType.GuildText, name: 'gen' }] }],
        private_channels: [{ id: 'dm1', type: ChannelType.DM, recipients: [{ id: '2', username: 'bob' }] }],
      },
    },
    readyShard,
  );

  // 2) O(1) DM index lookup works, updates on remove, and clears on destroy.
  assert.equal(client.users.dmChannel('2')?.id, 'dm1');
  assert.equal(client.channels._dmChannels.get('2'), 'dm1');
  client.channels._remove('dm1');
  assert.equal(client.users.dmChannel('2'), null);
  assert.equal(client.channels._dmChannels.has('2'), false);

  // 3) ReactionCollector stops on GuildDelete even though guild is removed from cache before event fires.
  const ch = client.channels.cache.get('11');
  const msg = ch.messages._add({ id: 'm1', channel_id: '11', guild_id: '10', author: { id: '1', username: 'me' } });
  const rc = new ReactionCollector(msg);
  let rcReason = null;
  rc.on('end', (_c, reason) => (rcReason = reason));
  handlers.GUILD_DELETE(client, { d: { id: '10' } }, readyShard);
  assert.equal(rc.ended, true);
  assert.equal(rcReason, 'guildDelete');

  // 4) MessageCollector stops with processedLimit even if received overshoots maxProcessed under async filters,
  //    and Collector does not emit collect after stop() and passes collected to filter in handleDispose.
  let releaseFilter;
  const mc = new MessageCollector(ch, {
    maxProcessed: 1,
    dispose: true,
    filter: async (m, collected) => {
      assert.ok(collected, 'filter receives collected collection');
      if (m.id === 'm2') await new Promise(resolve => (releaseFilter = resolve));
      return true;
    },
  });
  const collectedIds = [];
  mc.on('collect', m => collectedIds.push(m.id));
  mc.handleCollect({ id: 'm2', channelId: '11' });
  mc.handleCollect({ id: 'm3', channelId: '11' });
  await tick();
  // received is now 2 (> maxProcessed: 1); stopping before m2's async filter resolves must suppress m2!
  mc.stop('manual');
  releaseFilter();
  await tick();
  assert.equal(collectedIds.includes('m2'), false, 'late async filter never collects after stop()');

  const mc2 = new MessageCollector(ch, {
    maxProcessed: 1,
    filter: async () => {
      await tick();
      return false;
    },
  });
  let mc2Reason = null;
  mc2.on('end', (_c, reason) => (mc2Reason = reason));
  mc2.handleCollect({ id: 'x1', channelId: '11' });
  mc2.handleCollect({ id: 'x2', channelId: '11' });
  await tick();
  await tick();
  assert.equal(mc2.ended, true);
  assert.equal(mc2Reason, 'processedLimit');

  // handleDispose passes `this.collected` to filter.
  let disposeCollectedArg = null;
  const mc3 = new MessageCollector(ch, {
    dispose: true,
    filter: (_m, collected) => {
      disposeCollectedArg = collected;
      return true;
    },
  });
  await mc3.handleCollect({ id: 'd1', channelId: '11' });
  disposeCollectedArg = null;
  await mc3.handleDispose({ id: 'd1', channelId: '11' });
  assert.equal(disposeCollectedArg, mc3.collected);
  assert.equal(mc3.collected.size, 0);
  mc3.stop();

  // 5) LimitedCollection enforces maxSize on initial iterable and rejects NaN / negative maxSize.
  const limited = new LimitedCollection({ maxSize: 2 }, [
    ['a', 1],
    ['b', 2],
    ['c', 3],
  ]);
  assert.deepEqual([...limited.keys()], ['b', 'c']);
  const zero = new LimitedCollection({ maxSize: 0 }, [['a', 1]]);
  assert.equal(zero.size, 0);
  assert.throws(() => new LimitedCollection({ maxSize: Number.NaN }), { code: 'InvalidType' });
  assert.throws(() => new LimitedCollection({ maxSize: -1 }), { code: 'InvalidType' });

  // 6) Private Util helpers are no longer leaked from public CJS/ESM entrypoints, and EmojiType formats cleanly.
  for (const leaked of [
    'getSortableGroupTypes',
    'resolveInteractionChannel',
    'emitDeprecationWarningForUserFetchFlags',
    'emitDeprecationWarningForRemoveThreadMember',
  ]) {
    assert.equal(leaked in cjs, false, `${leaked} must not be exported`);
  }
  await assert.rejects(ch.messages.react('m1', null), {
    code: 'EmojiType',
    message: 'Emoji must be a string or GuildEmoji/ReactionEmoji',
  });

  await client.destroy();
});
