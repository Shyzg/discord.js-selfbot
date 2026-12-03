'use strict';

const { ChannelType, Routes } = require('discord-api-types/v10');
const CachedManager = require('./CachedManager');
const { DiscordjsTypeError, ErrorCodes } = require('../errors');
const { BaseChannel } = require('../structures/BaseChannel');
const { createChannel } = require('../util/Channels');
const { ThreadChannelTypes } = require('../util/Constants');
const Events = require('../util/Events');

/**
 * A manager of channels belonging to a client
 * @extends {CachedManager}
 */
class ChannelManager extends CachedManager {
  static _warnOnCacheOverride = true;

  constructor(client, iterable) {
    super(client, BaseChannel);
    Object.defineProperty(this, '_dmChannels', { value: new Map() });
    if (iterable) {
      for (const item of iterable) this._add(item);
    }
  }

  _indexDM(channel) {
    if (channel?.type !== ChannelType.DM) return;
    const ids = channel.recipientIds ?? [];
    if (ids.length === 1) {
      this._dmChannels.set(ids[0], channel.id);
    } else {
      for (const recipientId of ids) {
        if (recipientId !== this.client.user?.id) this._dmChannels.set(recipientId, channel.id);
      }
    }
  }

  /**
   * The cache of Channels
   * @type {Collection<Snowflake, BaseChannel>}
   * @name ChannelManager#cache
   */

  _add(data, guild, { cache = true, allowUnknownGuild = false } = {}) {
    if (data instanceof BaseChannel) {
      if (cache && !allowUnknownGuild) {
        this.cache.set(data.id, data);
        this._indexDM(data);
      }
      return data;
    }
    const existing = this.cache.get(data.id);
    if (existing) {
      if (cache) {
        existing._patch(data);
        this._indexDM(existing);
        guild?.channels?._add(existing);
        if (ThreadChannelTypes.includes(existing.type)) {
          existing.parent?.threads?._add(existing);
        }
        return existing;
      }
      return createChannel(this.client, data, guild, { allowUnknownGuild, cache: false });
    }

    const channel = createChannel(this.client, data, guild, { allowUnknownGuild, cache });

    if (!channel) {
      this.client.emit(Events.Debug, `Failed to find guild, or unknown type for channel ${data.id} ${data.type}`);
      return null;
    }

    if (cache && !allowUnknownGuild) {
      this.cache.set(channel.id, channel);
      this._indexDM(channel);
    }

    return channel;
  }

  _remove(id) {
    const channel = this.cache.get(id);
    channel?.guild?.channels.cache.delete(id);

    for (const [code, invite] of channel?.guild?.invites.cache ?? []) {
      if (invite.channelId === id) channel.guild.invites.cache.delete(code);
    }

    if (channel?.type === ChannelType.DM) {
      for (const recipientId of channel.recipientIds ?? []) {
        if (this._dmChannels.get(recipientId) === id) this._dmChannels.delete(recipientId);
      }
    }

    channel?.parent?.threads?.cache.delete(id);
    this.cache.delete(id);

    if (channel?.threads) {
      for (const threadId of channel.threads.cache.keys()) {
        this.cache.delete(threadId);
        channel.guild?.channels.cache.delete(threadId);
      }
    }
  }

  /**
   * Data that can be resolved to give a Channel object. This can be:
   * * A Channel object
   * * A Snowflake
   * @typedef {BaseChannel|Snowflake} ChannelResolvable
   */

  /**
   * Resolves a ChannelResolvable to a Channel object.
   * @method resolve
   * @memberof ChannelManager
   * @instance
   * @param {ChannelResolvable} channel The channel resolvable to resolve
   * @returns {?BaseChannel}
   */

  /**
   * Resolves a ChannelResolvable to a channel id string.
   * @method resolveId
   * @memberof ChannelManager
   * @instance
   * @param {ChannelResolvable} channel The channel resolvable to resolve
   * @returns {?Snowflake}
   */

  /**
   * Options for fetching a channel from Discord
   * @typedef {BaseFetchOptions} FetchChannelOptions
   * @property {boolean} [allowUnknownGuild=false] Allows the channel to be returned even if the guild is not in cache,
   * it will not be cached. <warn>Many of the properties and methods on the returned channel will throw errors</warn>
   */

  /**
   * Obtains a channel from Discord, or the channel cache if it's already available.
   * @param {Snowflake} id The channel's id
   * @param {FetchChannelOptions} [options] Additional options for this fetch
   * @returns {Promise<?BaseChannel>}
   * @example
   * // Fetch a channel by its id
   * client.channels.fetch('222109930545610754')
   *   .then(channel => console.log(channel.name))
   *   .catch(console.error);
   */
  async fetch(id, { allowUnknownGuild = false, cache = true, force = false } = {}) {
    if (typeof id !== 'string' || !id) {
      throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'id', 'Snowflake');
    }
    if (!force) {
      const existing = this.cache.get(id);
      if (existing && !existing.partial) return existing;
    }

    const data = await this.client.rest.get(Routes.channel(id));
    return this._add(data, null, { cache, allowUnknownGuild });
  }
}

module.exports = ChannelManager;
