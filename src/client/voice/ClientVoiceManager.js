'use strict';

const { GatewayOpcodes } = require('discord-api-types/v10');
const Events = require('../../util/Events');
const Status = require('../../util/Status');

/**
 * Manages voice connections for the client
 */
class ClientVoiceManager {
  constructor(client) {
    /**
     * The client that instantiated this voice manager
     * @type {Client}
     * @readonly
     * @name ClientVoiceManager#client
     */
    Object.defineProperty(this, 'client', { value: client });

    /**
     * Maps guild ids (and, for DM and group DM calls, channel ids) to voice adapters created for use with
     * `@discordjs/voice`.
     * @type {Map<Snowflake, Object>}
     */
    this.adapters = new Map();

    /**
     * The DM or group DM call the client user's voice is in, so a leave (which names no channel) finds its adapter
     * @type {?Snowflake}
     * @private
     */
    this.callChannelId = null;

    client.on(Events.ShardDisconnect, (_, shardId) => {
      for (const [id, adapter] of this.adapters.entries()) {
        const guild = client.guilds.cache.get(id);
        // Calls have no guild; user accounts run one shard.
        if (!guild || guild.shardId === shardId) adapter.destroy();
      }
      this.callChannelId = null;
    });
  }

  onVoiceServer(payload) {
    if (payload.guild_id) {
      this.adapters.get(payload.guild_id)?.onVoiceServerUpdate(payload);
      return;
    }
    // A call's voice server names its channel; @discordjs/voice takes the voice server id from guild_id.
    if (payload.channel_id) {
      this.adapters.get(payload.channel_id)?.onVoiceServerUpdate({ ...payload, guild_id: payload.channel_id });
    }
  }

  onVoiceStateUpdate(payload) {
    if (payload.guild_id && payload.session_id && payload.user_id === this.client.user?.id) {
      this.adapters.get(payload.guild_id)?.onVoiceStateUpdate(payload);
    }
  }

  /**
   * Passes the client user's own voice state in a DM or group DM call to that call's adapter.
   * @param {Object} payload The VOICE_STATE_UPDATE data
   * @private
   */
  onCallVoiceStateUpdate(payload) {
    if (!payload.session_id || payload.user_id !== this.client.user?.id) return;
    const channelId = payload.channel_id ?? this.callChannelId;
    this.callChannelId = payload.channel_id ?? null;
    if (channelId) this.adapters.get(channelId)?.onVoiceStateUpdate({ ...payload, guild_id: channelId });
  }

  /**
   * Creates the `@discordjs/voice` adapter of a DM or group DM call.
   * @param {Snowflake} channelId The id of the DM or group DM
   * @returns {Function}
   * @private
   */
  createCallAdapter(channelId) {
    return methods => {
      this.adapters.set(channelId, methods);
      return {
        sendPayload: data => {
          const shard = this.client.ws.shards.first();
          if (shard?.status !== Status.Ready) return false;
          // joinVoiceChannel puts the guildId it was given (the channel id here) in op 4; a call has no guild.
          const payload =
            data?.op === GatewayOpcodes.VoiceStateUpdate ? { ...data, d: { ...data.d, guild_id: null } } : data;
          Promise.resolve(shard.send(payload)).catch(error => {
            if (!this.client.ws.destroyed) this.client.emit(Events.ShardError, error, shard.id);
          });
          return true;
        },
        destroy: () => {
          if (this.adapters.get(channelId) === methods) this.adapters.delete(channelId);
        },
      };
    };
  }

  destroy() {
    for (const adapter of this.adapters.values()) {
      adapter.destroy();
    }
    this.adapters.clear();
    this.callChannelId = null;
  }
}

module.exports = ClientVoiceManager;
