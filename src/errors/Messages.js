'use strict';

const DjsErrorCodes = require('./ErrorCodes');

const Messages = {
  [DjsErrorCodes.ClientInvalidOption]: (prop, must) => `The ${prop} option must be ${must}`,
  [DjsErrorCodes.CaptchaRequired]: service =>
    `Discord requires a captcha (${service}) for this request; pass a \`captcha\` handler to solve it.`,
  [DjsErrorCodes.MFARequired]: methods =>
    `Two-factor authentication is required (${methods}); provide an \`mfa\` handler to normalLogin.`,
  [DjsErrorCodes.RemoteAuthFailed]: reason => `Remote (QR) authentication failed: ${reason}.`,

  [DjsErrorCodes.TokenInvalid]: 'An invalid token was provided.',

  [DjsErrorCodes.BitFieldInvalid]: bit => `Invalid bitfield flag or number: ${bit}.`,

  [DjsErrorCodes.ColorRange]: 'Color must be within the range 0 - 16777215 (0xFFFFFF).',
  [DjsErrorCodes.ColorConvert]: color => `Unable to convert "${color}" to a number.`,

  [DjsErrorCodes.InviteOptionsMissingChannel]:
    'A valid guild channel must be provided when GuildScheduledEvent is EXTERNAL.',

  [DjsErrorCodes.FileNotFound]: file => `File could not be found: ${file}`,

  [DjsErrorCodes.UserNoDMChannel]: 'No DM Channel exists!',

  [DjsErrorCodes.VoiceNotStageChannel]: 'You are only allowed to do this in stage channels.',

  [DjsErrorCodes.VoiceStateNotOwn]:
    'You cannot self-deafen/mute/request to speak on VoiceStates that do not belong to the ClientUser.',
  [DjsErrorCodes.VoiceStateInvalidType]: name => `${name} must be a boolean.`,

  [DjsErrorCodes.ReqResourceType]: 'The resource must be a string, Buffer or a valid file stream.',

  [DjsErrorCodes.MessageContentType]: 'Message content must be a string.',
  [DjsErrorCodes.MessageComponentsUserAccount]: 'User accounts cannot send components; only bots and webhooks can.',
  [DjsErrorCodes.MessageEmbedsUserAccount]: 'User accounts cannot send embeds; only bots and webhooks can.',
  [DjsErrorCodes.MessageNotFound]: 'Could not find the requested message.',
  [DjsErrorCodes.MessageNonceRequired]: 'Message nonce is required when enforceNonce is true.',
  [DjsErrorCodes.MessageNonceType]: 'Message nonce must be an integer or a string.',

  [DjsErrorCodes.InteractionApplicationNotFound]: bot => `No application of the bot ${bot} is usable in this channel.`,
  [DjsErrorCodes.InteractionCommandNotFound]: command => `No slash command "${command}" was found for this bot.`,
  [DjsErrorCodes.InteractionCommandOption]: (option, problem) => `The command option "${option}" ${problem}.`,
  [DjsErrorCodes.InteractionComponentNotFound]: customId =>
    `This message has no enabled button or select menu with the custom id "${customId}".`,
  [DjsErrorCodes.InteractionSelectValues]: problem => `Invalid select menu values: ${problem}.`,
  [DjsErrorCodes.InteractionFailed]: reasonCode => `The interaction failed (reason code ${reasonCode}).`,
  [DjsErrorCodes.InteractionTimeout]: 'The application did not respond to the interaction in time.',

  [DjsErrorCodes.StreamKeyInvalid]: key => `"${key}" is not a valid stream key.`,
  [DjsErrorCodes.StreamNotInVoiceChannel]:
    'Connect to the voice channel or call first (for example with @discordjs/voice): going live and watching need a voice connection in it.',
  [DjsErrorCodes.StreamMissingPermission]: 'Going live needs the Stream (Video) permission in this voice channel.',
  [DjsErrorCodes.StreamTypeUnsupported]: type => `Only guild and call streams can be watched, not ${type} streams.`,
  [DjsErrorCodes.StreamWatchOwn]: 'You cannot watch your own stream.',
  [DjsErrorCodes.StreamDaveMissing]:
    'Go Live media needs the @snazzah/davey package (DAVE end-to-end encryption); install it next to this one.',
  [DjsErrorCodes.StreamAlreadyOpen]: 'This stream is already open, or opening, in this client.',
  [DjsErrorCodes.StreamRefused]: reason => `Discord did not open the stream (${reason}).`,
  [DjsErrorCodes.StreamTimeout]: 'Discord did not open the stream in time.',
  [DjsErrorCodes.StreamConnectionFailed]: reason => `The stream's media connection closed (${reason}).`,
  [DjsErrorCodes.StreamCodecUnsupported]: (codec, sent) =>
    `The stream server asked for ${codec} video, but the broadcast sends ${sent}.`,
  [DjsErrorCodes.StreamAlreadyPlaying]: 'This broadcast is already playing an input.',
  [DjsErrorCodes.StreamEnded]: 'This stream session has ended.',
  [DjsErrorCodes.StreamInputInvalid]: expected => `The input is not ${expected}.`,
  [DjsErrorCodes.StreamLayerInputsMismatch]: (declared, given) =>
    `The broadcast declares ${declared} lower layer(s), but play() got ${given} input(s) for them.`,

  [DjsErrorCodes.BanResolveId]: (ban = false) => `Couldn't resolve the user id to ${ban ? 'ban' : 'unban'}.`,
  [DjsErrorCodes.FetchBanResolveId]: "Couldn't resolve the user id to fetch the ban.",

  [DjsErrorCodes.PruneDaysType]: 'Days must be a number',

  [DjsErrorCodes.GuildChannelResolve]: 'Could not resolve channel to a guild channel.',
  [DjsErrorCodes.GuildVoiceChannelResolve]: 'Could not resolve channel to a guild voice channel.',
  [DjsErrorCodes.GuildChannelOrphan]: 'Could not find a parent to this guild channel.',
  [DjsErrorCodes.GuildChannelUnowned]: "The fetched channel does not belong to this manager's guild.",
  [DjsErrorCodes.GuildOwned]: 'Guild is owned by the client.',
  [DjsErrorCodes.GuildMembersTimeout]: "Members didn't arrive in time.",
  [DjsErrorCodes.GuildMembersMissingPermissions]:
    'Fetching every member needs Manage Roles, Kick Members or Ban Members; use GuildMemberManager#fetchMemberList.',
  [DjsErrorCodes.GuildSoundboardSoundsTimeout]: "Soundboard sounds didn't arrive in time.",
  [DjsErrorCodes.GuildUncachedMe]: 'The client user as a member of this guild is uncached.',
  [DjsErrorCodes.ChannelNotCached]: 'Could not find the channel where this message came from in the cache!',
  [DjsErrorCodes.StageChannelResolve]: 'Could not resolve channel to a stage channel.',
  [DjsErrorCodes.GuildScheduledEventResolve]: 'Could not resolve the guild scheduled event.',
  [DjsErrorCodes.FetchOwnerId]: type =>
    `Couldn't resolve the ${type} ownerId to fetch the ${type} ${type === 'group DM' ? 'owner' : 'member'}.`,

  [DjsErrorCodes.InvalidType]: (name, expected, an = false) => `Supplied ${name} is not a${an ? 'n' : ''} ${expected}.`,
  [DjsErrorCodes.InvalidElement]: (type, name, elem) => `Supplied ${type} ${name} includes an invalid element: ${elem}`,

  [DjsErrorCodes.MessageThreadParent]: 'The message was not sent in a guild text or news channel',
  [DjsErrorCodes.MessageExistingThread]: 'The message already has a thread',
  [DjsErrorCodes.ThreadInvitableType]: type => `Invitable cannot be edited on ${type}`,

  [DjsErrorCodes.WebhookMessage]: 'The message was not sent by a webhook.',
  [DjsErrorCodes.WebhookTokenUnavailable]: 'This action requires a webhook token, but none is available.',
  [DjsErrorCodes.WebhookURLInvalid]: 'The provided webhook URL is not valid.',
  [DjsErrorCodes.WebhookApplication]: 'This message webhook belongs to an application and cannot be fetched.',
  [DjsErrorCodes.MessageReferenceMissing]: 'The message does not reference another message',

  [DjsErrorCodes.EmojiType]: 'Emoji must be a string or GuildEmoji/ReactionEmoji',
  [DjsErrorCodes.EmojiManaged]: 'Emoji is managed and has no Author.',
  [DjsErrorCodes.MissingManageGuildExpressionsPermission]: guild =>
    `Client must have Create Guild Expressions or Manage Guild Expressions permission in guild ${guild} to see emoji authors.`,

  [DjsErrorCodes.NotGuildSoundboardSound]: action =>
    `Soundboard sound is a default (non-guild) soundboard sound and can't be ${action}.`,
  [DjsErrorCodes.NotGuildSticker]: 'Sticker is a standard (non-guild) sticker and has no author.',

  [DjsErrorCodes.ReactionResolveUser]: "Couldn't resolve the user id to remove from the reaction.",

  [DjsErrorCodes.InviteResolveCode]: 'Could not resolve the code to fetch the invite.',

  [DjsErrorCodes.InviteNotFound]: 'Could not find the requested invite.',

  [DjsErrorCodes.MemberFetchNonceLength]: 'Nonce length must not exceed 32 characters.',

  [DjsErrorCodes.NotImplemented]: (what, name) => `Method ${what} not implemented on ${name}.`,

  [DjsErrorCodes.SweepFilterReturn]: 'The return value of the sweepFilter function was not false or a Function',

  [DjsErrorCodes.GuildForumMessageRequired]: 'You must provide a message to create a guild forum thread',

  [DjsErrorCodes.BulkBanUsersOptionEmpty]: 'Option "users" array or collection is empty',

  [DjsErrorCodes.PollAlreadyExpired]: 'This poll has already expired.',
};

module.exports = Messages;
