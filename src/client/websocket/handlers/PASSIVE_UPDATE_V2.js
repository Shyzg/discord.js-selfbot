'use strict';

// PASSIVE_GUILD_UPDATE_V2 (capability 1 << 14): keeps unsubscribed guilds' voice states, members,
// and channel last-message/pin pointers up to date in batches.
module.exports = (client, { d: data }) => {
  const guild = client.guilds.cache.get(data.guild_id);
  if (!guild) return;

  for (const userId of data.removed_voice_states ?? []) {
    guild.voiceStates.cache.delete(userId);
  }

  for (const channelData of data.updated_channels ?? []) {
    const channel = guild.channels.cache.get(channelData.id) ?? client.channels.cache.get(channelData.id);
    if (!channel) continue;
    if ('last_message_id' in channelData) {
      channel.lastMessageId = channelData.last_message_id ?? null;
    }
    if ('last_pin_timestamp' in channelData) {
      channel.lastPinTimestamp = channelData.last_pin_timestamp ? Date.parse(channelData.last_pin_timestamp) : null;
    }
  }

  for (const memberData of data.updated_members ?? []) {
    if (memberData?.user?.id) {
      guild.members._add(memberData);
    }
  }

  for (const voiceState of data.updated_voice_states ?? []) {
    guild.voiceStates._add({ ...voiceState, guild_id: guild.id });
  }
};
