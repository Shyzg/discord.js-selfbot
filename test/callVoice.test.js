'use strict';

// Voice in DM and group DM calls through @discordjs/voice, and Go Live streams in calls.
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { ChannelType } = require('discord-api-types/v10');
const { Client, Events, StreamBroadcast, StreamViewer } = require('../src');
const handlers = require('../src/client/websocket/handlers');
const Status = require('../src/util/Status');

const readyShard = { id: 0, checkReady() {} };
const voiceState = (userId, extra = {}) => ({
  user_id: userId,
  session_id: `session-${userId}`,
  self_mute: false,
  self_deaf: true,
  self_video: false,
  mute: false,
  deaf: false,
  ...extra,
});

function callClient() {
  const client = new Client();
  handlers.READY(
    client,
    {
      d: {
        user: { id: '1', username: 'me' },
        guilds: [],
        users: [{ id: '2', username: 'friend' }],
        private_channels: [{ id: '100', type: ChannelType.DM, recipient_ids: ['2'] }],
      },
    },
    readyShard,
  );
  const ops = [];
  client.ws.shards.set(0, { id: 0, status: Status.Ready, send: payload => ops.push(payload) });
  const dispatch = (t, d) => handlers[t](client, { t, d }, readyShard);
  return { client, ops, dispatch };
}

test('a DM voice adapter joins with no guild and gets its call’s voice packets, before the call is cached too', () => {
  const { client, ops, dispatch } = callClient();
  const dm = client.channels.cache.get('100');
  const received = [];
  const adapter = dm.voiceAdapterCreator({
    onVoiceServerUpdate: data => received.push(['server', data.guild_id, data.endpoint]),
    onVoiceStateUpdate: data => received.push(['state', data.guild_id, data.channel_id, data.session_id]),
    destroy() {},
  });

  // @discordjs/voice puts the guildId it was given (the channel id) in op 4.
  assert.equal(
    adapter.sendPayload({ op: 4, d: { guild_id: '100', channel_id: '100', self_deaf: true, self_mute: false } }),
    true,
  );
  assert.deepEqual(ops, [{ op: 4, d: { guild_id: null, channel_id: '100', self_deaf: true, self_mute: false } }]);

  // The own voice state arrives before CALL_CREATE, and the server names the channel instead of a guild.
  dispatch('VOICE_STATE_UPDATE', voiceState('1', { channel_id: '100' }));
  dispatch('VOICE_SERVER_UPDATE', {
    token: 'voice-token',
    guild_id: null,
    channel_id: '100',
    endpoint: 'c-voice.example',
  });
  // Someone else's voice state is not the adapter's business.
  dispatch('VOICE_STATE_UPDATE', voiceState('2', { channel_id: '100' }));
  // A leave names no channel: it goes to the call the client user was in.
  dispatch('VOICE_STATE_UPDATE', voiceState('1', { channel_id: null }));
  assert.deepEqual(received, [
    ['state', '100', '100', 'session-1'],
    ['server', '100', 'c-voice.example'],
    ['state', '100', null, 'session-1'],
  ]);

  adapter.destroy();
  assert.equal(client.voice.adapters.has('100'), false);
  client.ws.shards.get(0).status = Status.Connecting;
  assert.equal(dm.voiceAdapterCreator({}).sendPayload({ op: 4, d: {} }), false, 'no shard to send on');
});

function withFakeMedia(client) {
  client.streams._davey = { DAVE_PROTOCOL_VERSION: 1 };
  const media = [];
  client.streams._createConnection = options => {
    const connection = new EventEmitter();
    Object.assign(connection, {
      options,
      stats: {},
      connect: () => setImmediate(() => connection.emit('ready', { videoCodec: 'H264', daveProtocolVersion: 1 })),
      sendFrame: () => true,
      destroy() {},
    });
    media.push(connection);
    return connection;
  };
  return media;
}

test('Go Live in a DM call: call keys, op 18 with no guild, and watching a call stream by its voice state', async () => {
  const { client, ops, dispatch } = callClient();
  const media = withFakeMedia(client);
  const dm = client.channels.cache.get('100');
  await assert.rejects(client.streams.goLive(dm), { code: 'StreamNotInVoiceChannel' });

  dispatch('CALL_CREATE', {
    channel_id: '100',
    message_id: '500',
    ringing: [],
    voice_states: [voiceState('1', { channel_id: '100' }), voiceState('2', { channel_id: '100', self_stream: true })],
  });
  const friend = client.calls.get('100').voiceStates.get('2');
  assert.equal(friend.streamKey, 'call:100:2');
  assert.equal(client.calls.get('100').voiceStates.get('1').streamKey, null);

  const live = client.streams.goLive(dm, { width: 640, height: 360, fps: 15 });
  await tick();
  assert.deepEqual(ops.pop(), {
    op: 18,
    d: { type: 'call', guild_id: null, channel_id: '100', preferred_region: null },
  });
  dispatch('STREAM_CREATE', {
    stream_key: 'call:100:1',
    rtc_server_id: '700',
    region: 'rotterdam',
    viewer_ids: [],
    paused: false,
  });
  dispatch('STREAM_SERVER_UPDATE', {
    stream_key: 'call:100:1',
    endpoint: 'rtc.example',
    token: 'stream-token',
    guild_id: null,
  });
  const broadcast = await live;
  assert.ok(broadcast instanceof StreamBroadcast);
  assert.deepEqual([broadcast.guild, broadcast.channelId], [null, '100']);
  assert.deepEqual(
    [media[0].options.serverId, media[0].options.sessionId, media[0].options.daveGroupId],
    ['700', 'session-1', '699'],
  );
  assert.equal(client.streams.cache.get('call:100:1').type, 'call');

  const watching = client.streams.watch(friend);
  await tick();
  assert.deepEqual(ops.pop(), { op: 20, d: { stream_key: 'call:100:2' } });
  dispatch('STREAM_CREATE', {
    stream_key: 'call:100:2',
    rtc_server_id: '800',
    region: 'rotterdam',
    viewer_ids: [],
    paused: false,
  });
  dispatch('STREAM_SERVER_UPDATE', {
    stream_key: 'call:100:2',
    endpoint: 'rtc.example',
    token: 'stream-token',
    guild_id: null,
  });
  const viewer = await watching;
  assert.ok(viewer instanceof StreamViewer);
  assert.equal(media[1].options.role, 'viewer');

  viewer.stop();
  broadcast.end();
  assert.deepEqual(ops.splice(-2), [
    { op: 19, d: { stream_key: 'call:100:2' } },
    { op: 19, d: { stream_key: 'call:100:1' } },
  ]);
});

test('group DM calls take the same path, and a shard disconnect drops call adapters', async () => {
  const { client, ops, dispatch } = callClient();
  client.channels._add({ id: '300', type: ChannelType.GroupDM, recipients: [{ id: '2', username: 'friend' }] });
  const group = client.channels.cache.get('300');
  let destroyed = 0;
  let adapter = null;
  // @discordjs/voice destroys its connection, which then destroys the adapter.
  adapter = group.voiceAdapterCreator({
    onVoiceServerUpdate() {},
    onVoiceStateUpdate() {},
    destroy: () => {
      destroyed++;
      adapter.destroy();
    },
  });
  adapter.sendPayload({ op: 4, d: { guild_id: '300', channel_id: '300', self_deaf: true, self_mute: true } });
  assert.deepEqual(ops.pop(), { op: 4, d: { guild_id: null, channel_id: '300', self_deaf: true, self_mute: true } });

  withFakeMedia(client);
  dispatch('CALL_CREATE', {
    channel_id: '300',
    message_id: '501',
    ringing: [],
    voice_states: [voiceState('1', { channel_id: '300' })],
  });
  const live = client.streams.goLive(group);
  await tick();
  assert.deepEqual(ops.pop(), {
    op: 18,
    d: { type: 'call', guild_id: null, channel_id: '300', preferred_region: null },
  });
  dispatch('STREAM_DELETE', { stream_key: 'call:300:1', reason: 'unauthorized' });
  await assert.rejects(live, { code: 'StreamRefused' });

  client.emit(Events.ShardDisconnect, { code: 1000 }, 0);
  assert.equal(destroyed, 1);
  assert.equal(client.voice.adapters.has('300'), false);

  client.voice.callChannelId = '300';
  client._clearAccountState();
  assert.equal(client.voice.callChannelId, null, 'an account switch forgets the call the old account was in');
});
