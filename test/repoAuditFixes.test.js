'use strict';

// Regression tests for the whole-repo audit fixes (ESM exports, gateway/auth lifecycle, Go Live, managers,
// interactions, sweepers, synced settings/protobuf, data resolution, and utilities).
const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const EventEmitter = require('node:events');
const { Readable } = require('node:stream');
const { mock, test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { WebSocketManager: WSWebSocketManager, WebSocketShardEvents: WSWebSocketShardEvents } = require('@discordjs/ws');
const {
  ApplicationCommandOptionType: Option,
  ChannelType,
  ComponentType,
  GatewayDispatchEvents,
  MessageFlags,
} = require('discord-api-types/v10');
const cjs = require('../src');
const {
  Client,
  ClientUser,
  DiscordAPIError,
  Events,
  Message,
  MessagePayload,
  Modal,
  Options,
  Presence,
  Status,
  StreamSession,
  WebhookClient,
  basename,
  cleanContent,
  flatten,
  moveElementInArray,
  parseEmoji,
} = cjs;
const { JitterBuffer } = require('../src/client/voice/media/JitterBuffer');
const { MediaConnection } = require('../src/client/voice/media/MediaConnection');
const { OwnerMediaConnection } = require('../src/client/voice/media/MediaSender');
const { StreamBroadcast } = require('../src/client/voice/media/StreamBroadcast');
const handlers = require('../src/client/websocket/handlers');
const WebSocketShard = require('../src/client/websocket/WebSocketShard');
const { resolveFile, resolveImage } = require('../src/util/DataResolver');
const { WireType, decode, encode } = require('../src/util/Protobuf');

const readyShard = { id: 0, checkReady() {} };

test('ESM entry exports every CJS symbol (including Util, discord-api-types, and StreamSession) with identical refs', async () => {
  assert.equal(typeof StreamSession, 'function');
  const esm = await import(pathToFileURL(require.resolve('../src/index.mjs')).href);
  const esmKeys = Object.keys(esm)
    .filter(k => k !== 'default')
    .sort();
  const cjsKeys = Object.keys(cjs).sort();
  assert.deepEqual(esmKeys, cjsKeys);
  for (const key of cjsKeys) {
    assert.equal(esm[key], cjs[key], `ESM and CJS must share the exact reference for ${key}`);
  }
  assert.equal(esm.ChannelType.GuildText, ChannelType.GuildText);
  assert.equal(esm.StreamSession, StreamSession);
  assert.equal(esm.DiscordAPIError, DiscordAPIError);
  assert.equal(typeof esm.escapeMarkdown, 'function');
});

test('end-to-end client.rest.get rewrites user headers, and WebhookClient skips user-account header setup', async () => {
  const seen = [];
  const client = new Client({
    rest: {
      makeRequest: async (url, init) => {
        seen.push({ url, headers: new Headers(init.headers) });
        return new Response(JSON.stringify({ id: '1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  });
  client.rest.setToken('USER.TOKEN.VALUE');
  const res = await client.rest.get('/users/@me');
  assert.deepEqual(res, { id: '1' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers.get('authorization'), 'USER.TOKEN.VALUE');
  assert.ok(!seen[0].headers.get('user-agent').includes('DiscordBot'));
  assert.ok(seen[0].headers.get('x-super-properties'));

  const webhook = new WebhookClient({ id: '123456789012345678', token: 'webhook-token' });
  assert.equal(webhook._userProperties, undefined);
  assert.equal(webhook.options.rest.headers?.['x-super-properties'], undefined);

  await client.destroy();
  webhook.destroy();
});

test('BaseClient validates ws, rest, presence, and sweepers before spreading, and login rejects prefix-only tokens', async () => {
  for (const [key, bad] of [
    ['rest', 'bad'],
    ['ws', null],
    ['presence', 42],
    ['sweepers', []],
  ]) {
    assert.throws(() => new Client({ [key]: bad }), { code: 'ClientInvalidOption' });
  }

  const client = new Client();
  for (const bad of ['Bot ', 'Bearer   ', 'bot']) {
    await assert.rejects(client.login(bad), { code: 'TokenInvalid' });
  }
  assert.equal(client.token, null);
  await client.destroy();
});

test('WebSocketManager teardown silences dead sockets, marks unrecoverable closes not ready, cancels readyTimeout, and supports same-token re-login', async t => {
  const client = new Client({ presence: { status: 'dnd' } });
  const fakeWs = new EventEmitter();
  fakeWs.destroy = async () => {};
  fakeWs.send = () => {};
  client.ws._ws = fakeWs;
  const shard = new WebSocketShard(client.ws, 0);
  client.ws.shards.set(0, shard);
  client.ws.attachEvents();
  client.ws.status = Status.Ready;

  // Set custom activity on Account A, then destroy -> presence must reset and late events must be ignored.
  client.presence.set({ status: 'idle', activities: [{ name: 'Secret' }] });
  let rawCount = 0;
  client.on(Events.Raw, () => rawCount++);

  await client.destroy();
  assert.equal(fakeWs.listenerCount(WSWebSocketShardEvents.Dispatch), 0);
  fakeWs.emit(WSWebSocketShardEvents.Dispatch, { t: 'USER_UPDATE', d: { id: '1', username: 'ghost' } }, 0);
  assert.equal(rawCount, 0);
  assert.equal(client.presence.status, 'dnd');
  assert.deepEqual(client.presence.activities, []);
  assert.equal(client.options.ws.presence, undefined);

  // Unrecoverable close 4015 clears readyTimeout, flips isReady() to false, and lets same-token re-login emit clientReady.
  t.mock.method(WSWebSocketManager.prototype, 'connect', async () => {});
  const client2 = new Client();
  client2.rest.get = async () => ({ id: '1', locale: 'en-US' });
  let readyCount = 0;
  client2.on(Events.ClientReady, () => readyCount++);

  await client2.login('SAME.TOKEN.AAA');
  const s0 = client2.ws.shards.get(0);
  // Simulate READY with an unavailable guild -> arms readyTimeout, then fatal 4015 arrives before timer fires.
  s0.onReadyPacket({ guilds: [{ id: '99', unavailable: true }] });
  s0.checkReady();
  assert.ok(s0.readyTimeout);
  client2.ws._ws.emit(WSWebSocketShardEvents.Closed, 4015, 0);
  assert.equal(s0.readyTimeout, null);
  assert.equal(client2.isReady(), false);
  await tick();
  assert.equal(readyCount, 0, 'dead shard must not fire clientReady from readyTimeout');

  // Re-login with the SAME token resets _ws and emits clientReady cleanly.
  await client2.login('SAME.TOKEN.AAA');
  client2.ws.shards.get(0).onReadyPacket({ guilds: [] });
  client2.ws.shards.get(0).checkReady();
  assert.equal(client2.isReady(), true);
  assert.equal(readyCount, 1);

  // ClientUser#_patch ignores null/empty token instead of wiping client.token.
  client2.user = new ClientUser(client2, { id: '1', username: 'me' });
  client2.user._patch({ token: null });
  assert.equal(client2.token, 'SAME.TOKEN.AAA');

  // setAFK(false) preserves activities.
  client2.user.setActivity('Game');
  client2.user.setAFK(false);
  assert.equal(client2.presence.activities.length, 1);
  assert.equal(client2.presence.activities[0].name, 'Game');

  await client2.destroy();
});

test('Client#destroy aborts an in-flight QRLogin and RemoteAuth ignores messages once destroyed', async t => {
  const originalWs = globalThis.WebSocket;
  const sockets = [];
  t.after(() => {
    globalThis.WebSocket = originalWs;
  });
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super();
      sockets.push(this);
      this.closed = false;
    }
    send() {}
    close() {
      this.closed = true;
    }
  };

  const client = new Client();
  const qrPromise = client.QRLogin({ onQRCode: () => {} });
  while (!sockets.length) await new Promise(resolve => setTimeout(resolve, 5));
  await client.destroy();
  await assert.rejects(qrPromise, { code: 'RemoteAuthFailed' });
  assert.equal(sockets[0].closed, true);
});

test('Go Live: mid-connect cancel/failover, stale _closing packets, STREAM_DELETE order, post-open timeout op 19, JitterBuffer idle gap, readChunks cleanup, MediaConnection/MediaSender guards', async () => {
  const client = new Client();
  handlers.READY(
    client,
    {
      d: {
        user: { id: '1', username: 'me' },
        guilds: [
          {
            id: '10',
            properties: { name: 'G', owner_id: '1' },
            channels: [{ id: '11', type: ChannelType.GuildVoice, name: 'v', guild_id: '10' }],
          },
        ],
      },
    },
    readyShard,
  );
  const ops = [];
  client.ws.shards.set(0, { id: 0, send: payload => ops.push(payload) });
  client.guilds.cache.get('10').voiceStates._add({ user_id: '1', channel_id: '11', session_id: 'vs' });
  client.streams._requireDavey = () => ({ DAVE_PROTOCOL_VERSION: 1, MediaType: { VIDEO: 1, AUDIO: 0 }, Codec: {} });

  const media = [];
  client.streams._createConnection = options => {
    const conn = new EventEmitter();
    Object.assign(conn, {
      options,
      destroyed: false,
      stats: {},
      connect() {},
      destroy() {
        conn.destroyed = true;
      },
    });
    media.push(conn);
    return conn;
  };

  const key = 'guild:10:11:1';
  const dispatch = (t, d) => handlers[t](client, { t, d }, readyShard);

  // 1) Mid-connect STREAM_DELETE rejects goLive() instead of hanging.
  const first = client.streams.goLive('11');
  await tick();
  dispatch('STREAM_CREATE', { stream_key: key, rtc_server_id: '900', region: 'us', viewer_ids: [] });
  dispatch('STREAM_SERVER_UPDATE', { stream_key: key, endpoint: 'rtc-1.example', token: 't1' });
  await tick();
  dispatch('STREAM_DELETE', { stream_key: key, reason: 'unauthorized' });
  await assert.rejects(first, { code: 'StreamEnded' });
  assert.equal(media[0].destroyed, true);

  // 2) Mid-connect failover hands off cleanly to the replacement server without hanging or leaking.
  const failoverLive = client.streams.goLive('11');
  await tick();
  dispatch('STREAM_CREATE', { stream_key: key, rtc_server_id: '901', region: 'us', viewer_ids: [] });
  dispatch('STREAM_SERVER_UPDATE', { stream_key: key, endpoint: 'rtc-a.example', token: 'ta' });
  await tick();
  dispatch('STREAM_SERVER_UPDATE', { stream_key: key, endpoint: 'rtc-b.example', token: 'tb' });
  await tick();
  assert.equal(media[1].destroyed, true, 'superseded connection destroyed on mid-connect failover');
  media[2].emit('ready', { videoCodec: 'H264', daveProtocolVersion: 1 });
  const broadcast = await failoverLive;
  assert.equal(broadcast.connection, media[2]);

  // 3) Post-open failover timeout sends op 19 to close Discord's server-side stream.
  ops.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    dispatch('STREAM_SERVER_UPDATE', { stream_key: key, endpoint: 'rtc-c.example', token: 'tc' });
    mock.timers.tick(20_001);
    await tick();
  } finally {
    mock.timers.reset();
  }
  assert.equal(broadcast.ended, true);
  assert.ok(
    ops.some(op => op.op === 19 && op.d.stream_key === key),
    'post-open failover timeout sends op 19',
  );

  // 4) Stale STREAM_SERVER_UPDATE while _closing is ignored; STREAM_DELETE cleans up BEFORE emitting streamDelete.
  const reopen = client.streams.goLive('11');
  await tick();
  dispatch('STREAM_SERVER_UPDATE', { stream_key: key, endpoint: 'stale.example', token: 'stale' });
  assert.equal(client.streams._pending.get(key)?.server, null, 'stale packet ignored while _closing');

  dispatch('STREAM_DELETE', { stream_key: key, reason: 'user_requested' });
  await tick();
  dispatch('STREAM_CREATE', { stream_key: key, rtc_server_id: '902', region: 'us', viewer_ids: [] });
  dispatch('STREAM_SERVER_UPDATE', { stream_key: key, endpoint: 'rtc-d.example', token: 'td' });
  await tick();
  media.at(-1).emit('ready', { videoCodec: 'H264', daveProtocolVersion: 1 });
  const active = await reopen;
  let restartedInListener = null;
  client.once(Events.StreamDelete, () => {
    restartedInListener = client.streams.goLive('11');
  });
  dispatch('STREAM_DELETE', { stream_key: key, reason: 'stream_ended' });
  assert.equal(active.ended, true);
  assert.ok(restartedInListener, 'can immediately reopen inside streamDelete listener without StreamAlreadyOpen');
  restartedInListener.catch(() => {});

  // 5) JitterBuffer does not drop packets immediately after a >200 ms idle gap.
  const jb = new JitterBuffer({ isFrameStart: () => true, maxDelay: 200 });
  jb.push({ sequence: 100, timestamp: 1000, marker: true }, Buffer.from([1]), 0);
  assert.equal(jb.poll(0).frames.length, 1);
  assert.equal(jb.poll(250).frames.length, 0);
  assert.equal(jb.waitingSince, null, 'waitingSince stays null while idle');
  jb.push({ sequence: 102, timestamp: 2000, marker: true }, Buffer.from([2]), 250);
  const pollAfterGap = jb.poll(250);
  assert.equal(pollAfterGap.lost, 0);
  assert.deepEqual(pollAfterGap.nack, [101]);

  // 6) readChunks cleans up async generator even when _read() throws before signal aborts.
  let cleaned = false;
  async function* badInput() {
    try {
      yield { invalid: true };
    } finally {
      cleaned = true;
    }
  }
  const bc = new StreamBroadcast(client.streams, {
    key: 'guild:10:11:9',
    guild: null,
    channelId: '11',
    rtcServerId: '900',
    sessionId: 'vs',
    davey: client.streams._requireDavey(),
    video: { codec: 'H264', fps: 30, layers: [] },
  });
  await assert.rejects(bc.play(badInput()), { code: 'StreamInputInvalid' });
  assert.equal(cleaned, true);

  // 7) MediaConnection ignores onMessage/onUdp after destroy, and MediaSender catches dave.encrypt errors.
  const mc = new MediaConnection({
    endpoint: 'e',
    token: 't',
    serverId: '1',
    sessionId: 's',
    userId: '1',
    daveGroupId: '0',
    role: 'viewer',
    codecs: ['H264'],
    davey: client.streams._requireDavey(),
  });
  mc.destroy();
  mc.onMessage(JSON.stringify({ op: 8, d: { heartbeat_interval: 100 } }));
  assert.equal(mc.heartbeat, null);

  const sender = new OwnerMediaConnection({
    endpoint: 'e',
    token: 't',
    serverId: '1',
    sessionId: 's',
    userId: '1',
    daveGroupId: '0',
    role: 'owner',
    video: { width: 640, height: 360, fps: 30, maxBitrate: 500_000, codec: 'H264', layers: [] },
    davey: { DAVE_PROTOCOL_VERSION: 1, MediaType: { VIDEO: 1, AUDIO: 0 }, Codec: { H264: 2, OPUS: 1 } },
  });
  sender.ready = true;
  sender.layers[0].ssrc = 1;
  sender.dave = {
    protocolVersion: 1,
    ready: true,
    encrypt() {
      throw new Error('mls failure');
    },
  };
  const senderErrors = [];
  sender.on('error', err => senderErrors.push(err.message));
  assert.equal(sender.sendFrame({ units: [Buffer.from([0x65, 1])], keyframe: true }, 0), false);
  assert.equal(sender.sendAudio(Buffer.from([1, 2, 3]), 0), false);
  assert.equal(senderErrors.length, 2);

  await client.destroy();
});

test('DMChannel without recipients, Guild outage recovery & channel cleanup, widget settings, and subscribe rollback', async () => {
  const client = new Client();
  client.user = new ClientUser(client, { id: '1', username: 'me' });

  // Recipient-less DM channel in cache must not break users.dmChannel() and falls back in fetch().
  const dm = client.channels._add({ id: '900', type: ChannelType.DM });
  assert.deepEqual(dm.recipientIds, []);
  assert.equal(client.users.dmChannel('2'), null);
  const fetchedRoutes = [];
  client.rest.get = async route => {
    fetchedRoutes.push(route);
    return { id: '900', type: ChannelType.DM, recipients: [{ id: '2', username: 'bob' }] };
  };
  await dm.fetch();
  assert.deepEqual(fetchedRoutes, ['/channels/900']);

  // Recovered guild becomes available = true and deletes vanished channels from client.channels.cache.
  const guild = client.guilds._add({ id: '10', unavailable: true });
  assert.equal(guild.available, false);
  handlers.GUILD_CREATE(
    client,
    {
      d: {
        id: '10',
        name: 'G',
        channels: [
          { id: '20', type: ChannelType.GuildText, name: 'keep', guild_id: '10' },
          { id: '21', type: ChannelType.GuildText, name: 'gone', guild_id: '10' },
        ],
      },
    },
    readyShard,
  );
  assert.equal(guild.available, true);
  assert.equal(client.channels.cache.has('21'), true);
  guild._patch({ id: '10', channels: [{ id: '20', type: ChannelType.GuildText, name: 'keep', guild_id: '10' }] });
  assert.equal(client.channels.cache.has('21'), false);

  // setWidgetSettings omits channel_id when channel is undefined.
  let widgetBody;
  client.rest.patch = async (_route, opts) => {
    widgetBody = opts.body;
  };
  await guild.setWidgetSettings({ enabled: true });
  assert.equal(widgetBody.channel_id, undefined);
  await guild.setWidgetSettings({ enabled: true, channel: null });
  assert.equal(widgetBody.channel_id, null);

  // GuildManager#subscribe rolls back _subscription when shard is absent.
  await assert.rejects(guild.subscribe(), /not connected/);
  assert.equal(guild._subscription, null);

  await client.destroy();
});

test('DM calls: moving to uncached call, adapter destroy race, VOICE_SERVER_UPDATE channelId, CHANNEL_DELETE orphan call, Call#ring(null)', async () => {
  const client = new Client();
  client.user = new ClientUser(client, { id: '1', username: 'me' });
  handlers.CALL_CREATE(client, {
    d: { channel_id: '100', voice_states: [{ user_id: '2', channel_id: '100', session_id: 's1' }] },
  });
  const callEvents = [];
  client.on(Events.CallVoiceStateUpdate, (oldS, newS, call) =>
    callEvents.push([call.channelId, oldS?.channelId ?? null, newS.channelId]),
  );

  // User 2 moves to uncached Call 200 -> leaves Call 100 cleanly, never corrupts Call 100.
  handlers.VOICE_STATE_UPDATE(client, {
    d: { guild_id: null, channel_id: '200', user_id: '2', session_id: 's2', self_stream: true },
  });
  assert.equal(client.calls.get('100').voiceStates.has('2'), false);
  assert.deepEqual(callEvents, [['100', '100', null]]);

  // Stale call adapter destroy does not delete a newer adapter for the same channelId.
  const methods1 = { destroy() {}, onVoiceServerUpdate() {} };
  const methods2 = { destroy() {}, onVoiceServerUpdate() {} };
  const a1 = client.voice.createCallAdapter('100')(methods1);
  client.voice.createCallAdapter('100')(methods2);
  a1.destroy();
  assert.equal(client.voice.adapters.get('100'), methods2);

  // ShardDisconnect resets callChannelId.
  client.voice.callChannelId = '100';
  client.emit(Events.ShardDisconnect, { code: 1000 }, 0);
  assert.equal(client.voice.callChannelId, null);

  // VOICE_SERVER_UPDATE includes channelId for DM calls.
  let serverEvent;
  client.on(Events.VoiceServerUpdate, data => (serverEvent = data));
  handlers.VOICE_SERVER_UPDATE(client, {
    d: { guild_id: null, channel_id: '100', endpoint: 'rtc.example', token: 'tok' },
  });
  assert.deepEqual(serverEvent, { guildId: null, channelId: '100', endpoint: 'rtc.example', token: 'tok' });

  // Call#ring(null) throws InvalidType; CHANNEL_DELETE cleans up client.calls.
  await assert.rejects(client.calls.get('100').ring(null), { code: 'InvalidType' });
  client.actions.ChannelDelete.handle({ id: '100' });
  assert.equal(client.calls.has('100'), false);

  await client.destroy();
});

test('Interactions: partial edit on deferred reply, early reply on INTERACTION_SUCCESS, empty selectMenu value, numeric bounds, modal v2/prototype safety, command-index cache, and destroy cleanup', async () => {
  const client = new Client();
  handlers.READY(client, { d: { user: { id: '1', username: 'me' }, guilds: [] } }, readyShard);
  client.guilds._add({
    id: '10',
    name: 'G',
    channels: [{ id: '11', type: ChannelType.GuildText, name: 'g', guild_id: '10' }],
  });
  client.ws.shards.set(0, { id: 0, sessionInfo: { sessionId: 'sess' } });

  let indexFetches = 0;
  const posts = [];
  client.rest.get = async route => {
    if (route.endsWith('/application-command-index')) {
      indexFetches++;
      return {
        applications: [{ id: '60', bot_id: '50', name: 'bot' }],
        application_commands: [
          {
            id: '70',
            application_id: '60',
            version: '1',
            type: 1,
            name: 'num',
            options: [{ type: Option.Number, name: 'x', required: true }],
          },
        ],
      };
    }
    return {};
  };
  client.rest.post = async (_route, { body }) => {
    posts.push(body);
  };

  const ch = client.channels.cache.get('11');
  const dispatch = (t, d) => {
    client.emit(Events.Raw, { t, d }, 0);
    handlers[t]?.(client, { t, d }, readyShard);
  };

  // Numeric option validation rejects Infinity, empty string, and booleans; caches index across calls.
  await assert.rejects(ch.sendSlash('50', 'num', Infinity), { code: 'InteractionCommandOption' });
  await assert.rejects(ch.sendSlash('50', 'num', ''), { code: 'InteractionCommandOption' });
  await assert.rejects(ch.sendSlash('50', 'num', false), { code: 'InteractionCommandOption' });
  assert.equal(indexFetches, 1, 'application-command-index is cached across calls');

  // Deferred reply ignores partial MESSAGE_UPDATE without `flags`.
  const deferred = ch.sendSlash('50', 'num', 1.5);
  await tick();
  const nonce1 = posts.at(-1).nonce;
  dispatch('INTERACTION_CREATE', { id: '900', nonce: nonce1 });
  dispatch('MESSAGE_CREATE', {
    id: '901',
    channel_id: '11',
    guild_id: '10',
    author: { id: '50', username: 'bot' },
    content: '',
    flags: MessageFlags.Loading,
    interaction_metadata: { id: '900', type: 2, user: { id: '1', username: 'me' }, authorizing_integration_owners: {} },
  });
  dispatch('MESSAGE_UPDATE', { id: '901', channel_id: '11', embeds: [{ title: 'preview' }] });
  dispatch('MESSAGE_UPDATE', { id: '901', channel_id: '11', content: 'final', flags: 0 });
  assert.equal((await deferred).content, 'final');

  // INTERACTION_SUCCESS picks up an early reply even if INTERACTION_CREATE never arrived.
  const earlyPending = ch.sendSlash('50', 'num', 2);
  await tick();
  const nonce2 = posts.at(-1).nonce;
  dispatch('MESSAGE_CREATE', {
    id: '902',
    channel_id: '11',
    guild_id: '10',
    author: { id: '50', username: 'bot' },
    content: 'early-ok',
    flags: 0,
    interaction_metadata: { id: '910', type: 2, user: { id: '1', username: 'me' }, authorizing_integration_owners: {} },
  });
  dispatch('INTERACTION_SUCCESS', { id: '910', nonce: nonce2 });
  assert.equal((await earlyPending).content, 'early-ok');

  // selectMenu rejects "" when not in options; applicationIdOf rejects missing author cleanly.
  const msg = ch.messages._add(
    {
      id: '500',
      channel_id: '11',
      guild_id: '10',
      author: { id: '50', username: 'bot' },
      application_id: '60',
      components: [
        {
          type: 1,
          components: [
            { type: ComponentType.StringSelect, custom_id: 's', options: [{ label: 'A', value: 'a' }] },
            { type: ComponentType.Button, style: 1, custom_id: 'b', label: 'B' },
          ],
        },
      ],
    },
    false,
  );
  await assert.rejects(msg.selectMenu('s', ['']), { code: 'InteractionSelectValues' });

  const authorless = ch.messages._add(
    {
      id: '501',
      channel_id: '11',
      components: [{ type: 1, components: [{ type: ComponentType.Button, style: 1, custom_id: 'b', label: 'B' }] }],
    },
    false,
  );
  await assert.rejects(authorless.clickButton('b'), { code: 'InteractionApplicationNotFound' });

  // Modal submission ignores Object.prototype keys, drops null from selects, extracts .id, and handles v2 components.
  const modal = new Modal(client, {
    id: 'm1',
    channel_id: '11',
    custom_id: 'form',
    title: 'Form',
    application: { id: '60', name: 'bot' },
    components: [
      { type: 1, components: [{ type: ComponentType.TextInput, custom_id: 'toString' }] },
      { type: 18, component: { type: ComponentType.StringSelect, custom_id: 'tags' } },
      { type: 18, component: { type: ComponentType.UserSelect, custom_id: 'who' } },
      { type: 18, component: { type: ComponentType.Checkbox, custom_id: 'agree', default: true } },
      { type: 18, component: { type: ComponentType.CheckboxGroup, custom_id: 'checks' } },
      { type: 18, component: { type: ComponentType.RadioGroup, custom_id: 'choice' } },
    ],
  });
  const submitting = modal.submit({ tags: null, who: [{ id: '42' }], checks: ['c1'], choice: 'r1' });
  await tick();
  const modalBody = posts.at(-1);
  assert.deepEqual(modalBody.data.components, [
    { type: 1, components: [{ type: ComponentType.TextInput, custom_id: 'toString', value: '' }] },
    { type: 18, component: { type: ComponentType.StringSelect, custom_id: 'tags', values: [] } },
    { type: 18, component: { type: ComponentType.UserSelect, custom_id: 'who', values: ['42'] } },
    { type: 18, component: { type: ComponentType.Checkbox, custom_id: 'agree', value: true } },
    { type: 18, component: { type: ComponentType.CheckboxGroup, custom_id: 'checks', values: ['c1'] } },
    { type: 18, component: { type: ComponentType.RadioGroup, custom_id: 'choice', value: 'r1' } },
  ]);

  // client.destroy() cancels active interaction wait and removes listeners.
  await client.destroy();
  await assert.rejects(submitting, { code: 'InteractionFailed' });
  assert.equal(client.listenerCount(Events.Raw), 0);
  assert.equal(client.listenerCount(Events.MessageCreate), 0);
});

test('Sweepers validates NaN/overflow intervals, sweeps client.presences, and PresenceUpdate/READY_SUPPLEMENTAL stay safe', async () => {
  assert.throws(() => new Client({ sweepers: { messages: { interval: Number.NaN, lifetime: 10 } } }), {
    code: 'InvalidType',
  });
  assert.throws(() => new Client({ sweepers: { messages: { interval: 3_000_000, lifetime: 10 } } }), {
    code: 'InvalidType',
  });

  const client = new Client({
    makeCache: Options.cacheWithLimits({ UserManager: 0 }),
    sweepers: { messages: { interval: Infinity, lifetime: 10 } },
  });
  handlers.READY(client, { d: { user: { id: '1', username: 'me' }, guilds: [] } }, readyShard);

  // Guildless presence update for uncached user is NOT dropped and UserUpdate does not crash under UserManager: 0.
  let friendEvents = 0;
  client.on(Events.UserPresenceUpdate, () => friendEvents++);
  client.actions.PresenceUpdate.handle({ user: { id: '2', username: 'u2' }, status: 'online' });
  assert.equal(client.presences.cache.get('2')?.status, 'online');
  assert.equal(friendEvents, 1);

  // READY_SUPPLEMENTAL clears stale offline friend presences on re-identify.
  handlers.READY_SUPPLEMENTAL(client, { d: { guilds: [], merged_presences: { friends: [] } } });
  assert.equal(client.presences.cache.size, 0);

  // sweepPresences sweeps client.presences as well as guild presences.
  client.presences._add({ user: { id: '2' }, status: 'idle', guild: null });
  assert.equal(
    client.sweepers.sweepPresences(() => true),
    1,
  );
  assert.equal(client.presences.cache.size, 0);

  await client.destroy();
});

test('ClientUserSettings validates before fetching, avoids duplicate echo events, and Protobuf rejects overlong varints', async () => {
  assert.throws(
    () => decode(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01])),
    /overflow|long/,
  );
  assert.throws(() => decode(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02])), /overflow/);

  const client = new Client();
  handlers.READY(client, { d: { user: { id: '1', username: 'me' }, guilds: [] } }, readyShard);
  let gets = 0;
  client.rest.get = async () => {
    gets++;
    return { settings: '' };
  };
  await assert.rejects(client.user.settings.setStatus('bogus'), { code: 'InvalidType' });
  await assert.rejects(client.user.settings.setCustomStatus('Busy'), { code: 'InvalidType' });
  await assert.rejects(client.user.settings.setCustomStatus({ expiresAt: -1 }), { code: 'InvalidType' });
  await assert.rejects(client.user.settings.setCustomStatus({ emoji: { id: 'not-a-number', name: 'x' } }), {
    code: 'InvalidType',
  });
  assert.equal(gets, 0, 'validation rejects before hitting REST GET');

  // Gateway echo with canonical field order does not emit a duplicate userSettingsUpdate.
  const proto = encode([
    {
      field: 11,
      wireType: WireType.LengthDelimited,
      value: encode([
        {
          field: 2,
          wireType: WireType.LengthDelimited,
          value: encode([{ field: 1, wireType: WireType.LengthDelimited, value: Buffer.from('Hi') }]),
        },
        {
          field: 1,
          wireType: WireType.LengthDelimited,
          value: encode([{ field: 1, wireType: WireType.LengthDelimited, value: Buffer.from('online') }]),
        },
      ]),
    },
  ]).toString('base64');
  client.user.settings._patch(proto, false);
  let updates = 0;
  client.on(Events.UserSettingsUpdate, () => updates++);
  client.rest.patch = async (_route, { body }) => ({ settings: body.settings });
  await client.user.settings.setStatus('dnd');
  assert.equal(updates, 1);
  // Echo back the same StatusSettings in sorted field order -> must emit 0 extra events.
  handlers.USER_SETTINGS_PROTO_UPDATE(client, {
    d: { settings: { type: 1, proto: encode(client.user.settings._fields).toString('base64') }, partial: true },
  });
  assert.equal(updates, 1);

  await client.destroy();
});

test('Message, Util, Managers, DataResolver, and MessagePayload edge cases', async () => {
  const client = new Client();
  const guild = client.guilds._add({
    id: '10',
    name: 'G',
    channels: [
      { id: '20', type: ChannelType.GuildText, name: 'general', guild_id: '10' },
      { id: '21', type: ChannelType.GuildText, name: 'other', guild_id: '10' },
      { id: '22', type: ChannelType.GuildCategory, name: 'cat', guild_id: '10' },
    ],
  });

  // Message#_patch preserves nameplate.skuId and caches cross-channel referenced_message in its own channel.
  const msg = new Message(client, {
    id: '100',
    channel_id: '20',
    guild_id: '10',
    author: {
      id: '2',
      username: 'a',
      collectibles: { nameplate: { sku_id: '999', asset: 'x', label: 'l', palette: 'berry' } },
    },
    member: { roles: [] },
    referenced_message: {
      id: '101',
      channel_id: '21',
      guild_id: '10',
      author: { id: '2', username: 'a' },
      content: 'r',
    },
    content: 'hi',
    type: 0,
  });
  assert.equal(msg.author.collectibles?.nameplate?.skuId, '999');
  assert.equal(client.channels.cache.get('20').messages.cache.has('101'), false);
  assert.equal(client.channels.cache.get('21').messages.cache.has('101'), true);
  assert.throws(() => msg.forward('22'), { code: 'InvalidType' });

  // Util fixes: moveElementInArray, parseEmoji, flatten, basename, cleanContent.
  const arr = ['a', 'b', 'c'];
  assert.equal(moveElementInArray(arr, 'missing', 0), -1);
  assert.deepEqual(arr, ['a', 'b', 'c']);
  assert.deepEqual(parseEmoji('100%'), { animated: false, name: '100%', id: undefined });
  assert.deepEqual(flatten({ a: [null, 1] }), { a: [null, 1] });
  assert.equal(basename('https://example.com/pic.png?size=1024#top', '.png'), 'pic');
  const dm = client.channels._add({ id: '123456789012345678', type: ChannelType.DM, recipients: [] });
  assert.equal(cleanContent('<#123456789012345678>', dm), '<#123456789012345678>');

  // Managers: ChannelManager fetch validation + cache:false, resolveId/resolve on Presence/Reaction/Relationship.
  await assert.rejects(client.channels.fetch(null), { code: 'InvalidType' });
  const uncached = client.channels._add(
    { id: '20', type: ChannelType.GuildText, name: 'changed', guild_id: '10' },
    guild,
    { cache: false },
  );
  assert.equal(uncached.name, 'changed');
  assert.equal(client.channels.cache.get('20').name, 'general');

  const pr = new Presence(client, { user: { id: '2' }, status: 'online' });
  assert.equal(client.presences.resolveId(pr), '2');
  const rx = msg.reactions._add({ emoji: { id: null, name: '🔥' }, count: 1, me: false });
  assert.equal(msg.reactions.resolveId(rx), '🔥');
  const user2 = client.users.cache.get('2');
  const rel = client.relationships._add({ id: '2', user_id: '2', type: 1 });
  assert.equal(client.relationships.resolve(user2), rel);

  // fetchMemberList tracks op.range so re-echoed [0, 99] with a new member does not skip [100, 199].
  const sent = [];
  client.ws.shards.set(0, { send: p => sent.push(p) });
  const listPromise = guild.members.fetchMemberList('20', { limit: 3, time: 2000 });
  client.emit(Events.Raw, {
    t: 'GUILD_MEMBER_LIST_UPDATE',
    d: {
      guild_id: '10',
      ops: [{ op: 'SYNC', range: [0, 99], items: [{ member: { user: { id: 'u1', username: 'u1' }, roles: [] } }] }],
    },
  });
  assert.equal(sent.length, 2);
  // Re-echo [0, 99] with a brand-new online member u2 -> must NOT advance to [200, 299]!
  client.emit(Events.Raw, {
    t: 'GUILD_MEMBER_LIST_UPDATE',
    d: {
      guild_id: '10',
      ops: [{ op: 'SYNC', range: [0, 99], items: [{ member: { user: { id: 'u2', username: 'u2' }, roles: [] } }] }],
    },
  });
  assert.equal(sent.length, 2);
  client.emit(Events.Raw, {
    t: 'GUILD_MEMBER_LIST_UPDATE',
    d: {
      guild_id: '10',
      ops: [{ op: 'SYNC', range: [100, 199], items: [{ member: { user: { id: 'u3', username: 'u3' }, roles: [] } }] }],
    },
  });
  assert.equal((await listPromise).size, 3);

  // _fetchMany survives RATE_LIMITED without meta.
  const fetchManyPromise = guild.members.fetch({ query: 'a', time: 50 });
  client.emit(Events.Raw, { t: GatewayDispatchEvents.RateLimited, d: { opcode: 8, retry_after: 1 } });
  await assert.rejects(fetchManyPromise, { code: 'GuildMembersTimeout' });

  // DataResolver: cancels res.body on non-2xx, handles HTTPS://, preserves PNG contentType in resolveImage.
  const origFetch = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = async url => {
    if (url.includes('fail')) {
      return {
        ok: false,
        status: 500,
        body: {
          cancel: async () => {
            cancelled = true;
          },
        },
      };
    }
    return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
      status: 200,
      headers: { 'content-type': 'image/png; charset=binary' },
    });
  };
  try {
    await assert.rejects(resolveFile('HTTPS://example.com/fail'), /HTTP 500/);
    assert.equal(cancelled, true);
    const dataUri = await resolveImage('HTTPS://example.com/ok.png');
    assert.ok(dataUri.startsWith('data:image/png;base64,'));
  } finally {
    globalThis.fetch = origFetch;
  }

  // MessagePayload: accepts Web ReadableStream, rejects empty reply/forward, rejects user components before toJSON.
  const webStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    },
  });
  const resolved = await MessagePayload.resolveFile(webStream);
  assert.deepEqual(resolved.data, Buffer.from([1, 2, 3]));

  const ch20 = client.channels.cache.get('20');
  assert.throws(() => MessagePayload.create(ch20, { reply: {} }).resolveBody(), { code: 'InvalidType' });
  assert.throws(() => MessagePayload.create(ch20, { forward: {} }).resolveBody(), { code: 'InvalidType' });
  let toJsonCalled = false;
  assert.throws(
    () =>
      MessagePayload.create(ch20, {
        components: [
          {
            toJSON() {
              toJsonCalled = true;
              return {};
            },
          },
        ],
      }).resolveBody(),
    { code: 'MessageComponentsUserAccount' },
  );
  assert.equal(toJsonCalled, false);

  // Also test Readable chunk pass-through without breaking.
  const streamResolved = await resolveFile(Readable.from([Buffer.from('ab'), Buffer.from('cd')]));
  assert.equal(streamResolved.data.toString(), 'abcd');

  await client.destroy();
});
