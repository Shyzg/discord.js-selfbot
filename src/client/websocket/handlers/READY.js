'use strict';

const Events = require('../../../util/Events');

let ClientUser;

module.exports = (client, { d: data }, shard) => {
  // AUTH_TOKEN_REFRESH (capability 1 << 8): Discord may issue a refreshed auth token in READY.
  if (typeof data.auth_token === 'string' && data.auth_token) {
    client.token = data.auth_token;
    client.rest.setToken(data.auth_token);
  }
  if (typeof data.user?.locale === 'string' && data.user.locale) {
    client._setUserLocale?.(data.user.locale);
  }
  if (typeof data.apex_experiments?.installation === 'string' && data.apex_experiments.installation) {
    client._setInstallationId?.(data.apex_experiments.installation);
  }
  client._ackToken = null;

  if (client.user && client.user.id === data.user.id) {
    client.user._patch(data.user);
  } else {
    ClientUser ??= require('../../../structures/ClientUser');
    client.user = new ClientUser(client, data.user);
    client.users.cache.set(client.user.id, client.user);
  }

  // DEDUPE_USER_OBJECTS: each user arrives once in `users`; the rest of READY (and READY_SUPPLEMENTAL) names them by id.
  const users = new Map((data.users ?? []).map(user => [user.id, user]));
  for (const user of users.values()) client.users._add(user);
  // Open DMs and group DMs. Uncached, a new message in one of them would have no channel and be dropped.
  for (const channel of data.private_channels ?? []) {
    const recipients = channel.recipient_ids?.map(id => users.get(id) ?? { id }) ?? channel.recipients;
    client.channels._add({ ...channel, recipients });
  }
  // A READY (also after a re-identify) is the full relationship, session and settings state, so it replaces caches.
  client.relationships._setAll(data.relationships ?? []);
  client.user._setSessions(data.sessions ?? []);
  if (data.user_settings_proto !== undefined) {
    try {
      client.user.settings._patch(data.user_settings_proto);
    } catch (error) {
      client.emit(Events.Debug, `[READY] failed to decode user_settings_proto: ${error.message}`);
    }
  }
  // Calls that ended while disconnected must go; the ones still running come back as CALL_CREATE (AUTO_CALL_CONNECT).
  client.calls.clear();
  client.voice.callChannelId = null;
  // Streams belong to the old session: a new one never hears that they ended.
  client.streams._clear('session_replaced');

  // Drop guilds the account left or was removed from while disconnected before re-subscribing.
  const currentGuildIds = new Set(data.guilds.map(guild => guild.id));
  for (const [id, guild] of [...client.guilds.cache]) {
    if (currentGuildIds.has(id)) continue;
    for (const channelId of guild.channels.cache.keys()) {
      client.channels._remove(channelId);
    }
    client.voice.adapters.get(id)?.destroy();
    client.voice.adapters.delete(id);
    client.guilds.cache.delete(id);
  }

  for (const [index, guild] of data.guilds.entries()) {
    guild.shardId = shard.id;
    const cached = client.guilds._add(guild);
    // User READY moves members into `merged_members` (one array per guild, `user_id` instead of `user`).
    const me = data.merged_members?.[index]?.find(member => member.user_id === data.user.id);
    if (me) cached.members._add({ ...me, user: data.user });
  }

  // A re-identify starts a session without the guild subscriptions of the old one; send them again.
  const subscribed = [...client.guilds.cache.filter(guild => guild._subscription).values()];
  if (subscribed.length) {
    client.guilds._sendSubscriptions(subscribed).catch(error => client.emit(Events.ShardError, error, shard.id));
  }

  shard.checkReady();
};
