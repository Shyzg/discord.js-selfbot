'use strict';

// A user account never has client.application, so reading a custom-emoji reaction must not look up application emojis.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ChannelType } = require('discord-api-types/v10');
const { Client, Events, ReactionEmoji, Status } = require('../src');
const handlers = require('../src/client/websocket/handlers');
const reactionAddHandler = handlers.MESSAGE_REACTION_ADD;
const reactionRemoveHandler = handlers.MESSAGE_REACTION_REMOVE;

test('reaction.emoji on a custom emoji returns a ReactionEmoji instead of throwing', () => {
  const client = new Client();
  client.user = { id: '1' };
  client.guilds._add({
    id: '10',
    properties: { name: 'G' },
    channels: [{ id: '20', type: ChannelType.GuildText, name: 'general' }],
  });
  client.channels.cache
    .get('20')
    .messages._add({ id: '30', channel_id: '20', author: { id: '2', username: 'a' }, content: 'hi', type: 0 });

  let emoji;
  client.on(Events.MessageReactionAdd, reaction => (emoji = reaction.emoji));
  reactionAddHandler(client, {
    d: {
      channel_id: '20',
      message_id: '30',
      guild_id: '10',
      user_id: '2',
      emoji: { id: '99', name: 'pepe' },
      member: { user: { id: '2', username: 'a' }, roles: [] },
    },
  });

  assert.equal(client.application, null);
  assert.ok(emoji instanceof ReactionEmoji);
  assert.equal(emoji.name, 'pepe');
});

test('reaction.emoji looks up guild caches directly without rebuilding client.emojis', () => {
  const client = new Client();
  client.user = { id: '1' };
  const guild = client.guilds._add({
    id: '10',
    properties: { name: 'G' },
    channels: [{ id: '20', type: ChannelType.GuildText, name: 'general' }],
    emojis: [{ id: '77', name: 'local' }],
  });
  client.channels.cache
    .get('20')
    .messages._add({ id: '30', channel_id: '20', author: { id: '2', username: 'a' }, content: 'hi', type: 0 });
  Object.defineProperty(client, 'emojis', {
    get() {
      throw new Error('client.emojis getter should not be called');
    },
  });

  const external = client.channels.cache
    .get('20')
    .messages.cache.get('30')
    .reactions._add({ emoji: { id: '999', name: 'ext' }, count: 1, me: false });
  assert.ok(external.emoji instanceof ReactionEmoji);

  const local = client.channels.cache
    .get('20')
    .messages.cache.get('30')
    .reactions._add({ emoji: { id: '77', name: 'local' }, count: 1, me: false });
  assert.equal(local.emoji, guild.emojis.cache.get('77'));
});

test('removing the logged-in user reaction decrements counts, updates burst state, and clears cache at zero', () => {
  const client = new Client();
  client.user = { id: '1' };
  client.users._add({ id: '1', username: 'me', discriminator: '0' });
  client.users._add({ id: '2', username: 'other', discriminator: '0' });
  const dm = client.channels._add({ id: '20', type: ChannelType.DM, recipients: [{ id: '2', username: 'other' }] });
  const msg = dm.messages._add({
    id: '30',
    channel_id: '20',
    author: { id: '2', username: 'other' },
    content: 'hi',
    type: 0,
    reactions: [],
  });

  reactionAddHandler(client, {
    d: { channel_id: '20', message_id: '30', user_id: '1', emoji: { id: null, name: '👍' }, burst: false },
  });
  let reaction = msg.reactions.cache.get('👍');
  assert.equal(reaction.count, 1);
  assert.equal(reaction.countDetails.normal, 1);
  assert.equal(reaction.me, true);

  // Adding a burst reaction on top of our own normal reaction must still increment count and burst count
  reactionAddHandler(client, {
    d: { channel_id: '20', message_id: '30', user_id: '1', emoji: { id: null, name: '👍' }, burst: true },
  });
  assert.equal(reaction.count, 2);
  assert.equal(reaction.countDetails.normal, 1);
  assert.equal(reaction.countDetails.burst, 1);
  assert.equal(reaction.meBurst, true);

  // Removing burst leaves normal intact
  reactionRemoveHandler(client, {
    d: { channel_id: '20', message_id: '30', user_id: '1', emoji: { id: null, name: '👍' }, burst: true },
  });
  assert.equal(reaction.count, 1);
  assert.equal(reaction.countDetails.burst, 0);
  assert.equal(reaction.countDetails.normal, 1);
  assert.equal(reaction.meBurst, false);
  assert.equal(reaction.me, true);

  // Removing normal drops count to 0 and evicts from cache
  reactionRemoveHandler(client, {
    d: { channel_id: '20', message_id: '30', user_id: '1', emoji: { id: null, name: '👍' }, burst: false },
  });
  assert.equal(reaction.count, 0);
  assert.equal(reaction.countDetails.normal, 0);
  assert.equal(reaction.me, false);
  assert.equal(msg.reactions.cache.has('👍'), false);

  // Stale self removal when me is already false must not decrement another user's reaction
  reaction = msg.reactions._add({
    emoji: { id: null, name: '🔥' },
    count: 1,
    count_details: { burst: 0, normal: 1 },
    me: false,
    me_burst: false,
  });
  reactionRemoveHandler(client, {
    d: { channel_id: '20', message_id: '30', user_id: '1', emoji: { id: null, name: '🔥' }, burst: false },
  });
  assert.equal(reaction.count, 1);
  assert.equal(reaction.countDetails.normal, 1);
});

test('MESSAGE_REACTION_ADD through ws.handlePacket with a shard emits MessageReactionAdd and feeds ReactionCollector', async () => {
  const client = new Client();
  client.user = { id: '1' };
  client.ws.status = Status.Ready;
  client.guilds._add({
    id: '10',
    properties: { name: 'G' },
    channels: [{ id: '20', type: ChannelType.GuildText, name: 'general' }],
  });
  const msg = client.channels.cache
    .get('20')
    .messages._add({ id: '30', channel_id: '20', author: { id: '2', username: 'a' }, content: 'hi', type: 0 });

  let emitted = 0;
  client.on(Events.MessageReactionAdd, () => emitted++);
  const collector = msg.createReactionCollector();
  let collected = 0;
  collector.on('collect', () => collected++);

  client.ws.handlePacket(
    {
      t: 'MESSAGE_REACTION_ADD',
      d: {
        channel_id: '20',
        message_id: '30',
        guild_id: '10',
        user_id: '2',
        emoji: { id: null, name: '👍' },
        member: { user: { id: '2', username: 'a' }, roles: [] },
      },
    },
    { id: 0 },
  );
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(emitted, 1);
  assert.equal(collected, 1);
  collector.stop();
});

test('MessageManager#react and Message#react resolve custom emoji Snowflake IDs without sending undefined:<id>', async () => {
  const client = new Client();
  client.user = { id: '1' };
  client.guilds._add({
    id: '10',
    properties: { name: 'G' },
    channels: [{ id: '20', type: ChannelType.GuildText, name: 'general' }],
    emojis: [{ id: '123456789012345678', name: 'party', animated: true }],
  });
  const ch = client.channels.cache.get('20');
  const msg = ch.messages._add({ id: '30', channel_id: '20', author: { id: '2', username: 'a' }, content: 'hi' });
  const routes = [];
  client.rest.put = async route => {
    routes.push(route);
  };

  const cachedReaction = await msg.react('123456789012345678');
  await ch.messages.react('30', '987654321098765432');

  assert.equal(routes[0], '/channels/20/messages/30/reactions/a%3Aparty%3A123456789012345678/@me');
  assert.equal(routes[1], '/channels/20/messages/30/reactions/_%3A987654321098765432/@me');
  assert.equal(cachedReaction.emoji.name, 'party');
  assert.equal(cachedReaction.emoji.animated, true);
});
