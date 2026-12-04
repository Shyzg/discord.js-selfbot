'use strict';

const process = require('node:process');
const { setTimeout, clearTimeout } = require('node:timers');
const { Collection } = require('@discordjs/collection');
const { makeURLSearchParams } = require('@discordjs/rest');
const { Routes } = require('discord-api-types/v10');
const BaseClient = require('./BaseClient');
const ActionsManager = require('./actions/ActionsManager');
const ClientVoiceManager = require('./voice/ClientVoiceManager');
const WebSocketManager = require('./websocket/WebSocketManager');
const { DiscordjsError, DiscordjsTypeError, ErrorCodes } = require('../errors');
const BaseGuildEmojiManager = require('../managers/BaseGuildEmojiManager');
const ChannelManager = require('../managers/ChannelManager');
const GuildManager = require('../managers/GuildManager');
const PresenceManager = require('../managers/PresenceManager');
const RelationshipManager = require('../managers/RelationshipManager');
const StreamManager = require('../managers/StreamManager');
const UserManager = require('../managers/UserManager');
const ClientPresence = require('../structures/ClientPresence');
const GuildPreview = require('../structures/GuildPreview');
const GuildTemplate = require('../structures/GuildTemplate');
const Invite = require('../structures/Invite');
const { SoundboardSound } = require('../structures/SoundboardSound');
const { Sticker } = require('../structures/Sticker');
const StickerPack = require('../structures/StickerPack');
const VoiceRegion = require('../structures/VoiceRegion');
const Webhook = require('../structures/Webhook');
const Widget = require('../structures/Widget');
const { resolveInviteCode, resolveGuildTemplateCode } = require('../util/DataResolver');
const Events = require('../util/Events');
const IntentsBitField = require('../util/IntentsBitField');
const { clearInteractions } = require('../util/Interactions');
const Status = require('../util/Status');
const Sweepers = require('../util/Sweepers');
const { ContextProperties, stripRequestBody } = require('../util/UserProperties');

/**
 * The main hub for interacting with the Discord API, and the starting point for any bot.
 * @extends {BaseClient}
 */
class Client extends BaseClient {
  /**
   * @param {ClientOptions} options Options for the client
   */
  constructor(options) {
    super(options);

    this._validateOptions();

    /**
     * The WebSocket manager of the client
     * @type {WebSocketManager}
     */
    this.ws = new WebSocketManager(this);

    /**
     * The action manager of the client
     * @type {ActionsManager}
     * @private
     */
    this.actions = new ActionsManager(this);

    /**
     * The voice manager of the client
     * @type {ClientVoiceManager}
     */
    this.voice = new ClientVoiceManager(this);

    /**
     * The user manager of this client
     * @type {UserManager}
     */
    this.users = new UserManager(this);

    /**
     * A manager of all the guilds the client is currently handling -
     * as long as sharding isn't being used, this will be *every* guild the bot is a member of
     * @type {GuildManager}
     */
    this.guilds = new GuildManager(this);

    /**
     * All of the {@link BaseChannel}s that the client is currently handling -
     * as long as sharding isn't being used, this will be *every* channel in *every* guild the bot
     * is a member of. Note that DM channels will not be initially cached, and thus not be present
     * in the Manager without their explicit fetching or use.
     * @type {ChannelManager}
     */
    this.channels = new ChannelManager(this);

    /**
     * The client user's friends, blocked users and pending friend requests
     * @type {RelationshipManager}
     */
    this.relationships = new RelationshipManager(this);

    /**
     * Presences that belong to no guild: the overall presence of friends, implicit relationships and DM recipients.
     * Their {@link Presence#guild} is `null`; per-guild presences stay in {@link Guild#presences}.
     * @type {PresenceManager}
     */
    this.presences = new PresenceManager(this);

    /**
     * The calls in progress in the client user's DMs and group DMs, keyed by channel id (user accounts only)
     * @type {Collection<Snowflake, Call>}
     */
    this.calls = new Collection();

    /**
     * The Go Live streams this session created or watches, and going live (user accounts only)
     * @type {StreamManager}
     */
    this.streams = new StreamManager(this);

    /**
     * The sweeping functions and their intervals used to periodically sweep caches
     * @type {Sweepers}
     */
    this.sweepers = new Sweepers(this, this.options.sweepers);

    /**
     * The presence of the Client
     * @private
     * @type {ClientPresence}
     */
    this.presence = new ClientPresence(this, this.options.presence);

    /**
     * Authorization token for the logged in account.
     * If present, this defaults to `process.env.DISCORD_TOKEN` when instantiating the client.
     * <warn>This should be kept private at all times.</warn>
     * @type {?string}
     * @name Client#token
     */
    Object.defineProperty(this, 'token', { writable: true, value: process.env.DISCORD_TOKEN ?? null });

    /**
     * User that the client is logged in as
     * @type {?ClientUser}
     */
    this.user = null;

    /**
     * The application of this bot
     * @type {?ClientApplication}
     */
    this.application = null;

    /**
     * Timestamp of the time the client was last {@link Status.Ready} at
     * @type {?number}
     */
    this.readyTimestamp = null;

    this._destroyed = false;
    this._destroying = null;
    this._lifecycleId = 0;
    this._remoteAuth = null;
    this._pendingWaits = new Set();
  }

  /**
   * A manager of all the custom emojis that the client has access to
   * @type {BaseGuildEmojiManager}
   * @readonly
   */
  get emojis() {
    const emojis = new BaseGuildEmojiManager(this);
    for (const guild of this.guilds.cache.values()) {
      if (guild.available) for (const emoji of guild.emojis.cache.values()) emojis.cache.set(emoji.id, emoji);
    }
    return emojis;
  }

  /**
   * Looks up a custom emoji by id across available cached guilds without rebuilding {@link Client#emojis}.
   * @param {?Snowflake} id The emoji id
   * @returns {?GuildEmoji}
   * @private
   */
  _findGuildEmoji(id) {
    if (!id) return null;
    for (const guild of this.guilds.cache.values()) {
      if (!guild.available) continue;
      const emoji = guild.emojis.cache.get(id);
      if (emoji) return emoji;
    }
    return null;
  }

  /**
   * Time at which the client was last regarded as being in the {@link Status.Ready} state
   * (each time the client disconnects and successfully reconnects, this will be overwritten)
   * @type {?Date}
   * @readonly
   */
  get readyAt() {
    return this.readyTimestamp && new Date(this.readyTimestamp);
  }

  /**
   * How long it has been since the client last entered the {@link Status.Ready} state in milliseconds
   * @type {?number}
   * @readonly
   */
  get uptime() {
    return this.readyTimestamp && Date.now() - this.readyTimestamp;
  }

  /**
   * Computes and stores the initial IDENTIFY presence payload from `options.presence`.
   * @returns {Object}
   * @private
   */
  _resolveIdentifyPresence() {
    if (Object.keys(this.options.presence).length) {
      this.options.ws.presence = new ClientPresence(this, this.options.presence)._parse(this.options.presence);
    } else {
      // Match Discord's web client default IDENTIFY presence so connecting doesn't force the account online.
      this.options.ws.presence ??= { activities: [], status: 'unknown', since: 0, afk: false };
    }
    return this.options.ws.presence;
  }

  /**
   * Refreshes the live web-client build number/Chrome version and validates the token over REST via
   * `GET /users/@me?with_analytics_token=true` (matching discord.py-self's `static_login`), priming
   * Cloudflare/Discord session cookies (`__dcfduid`, `__sdcfduid`) and syncing `X-Discord-Locale` before
   * opening the Gateway WebSocket.
   * @returns {Promise<void>}
   * @private
   */
  async _prepareUserSession() {
    if (typeof this.rest?.get !== 'function') return;
    await this._refreshLiveFingerprint();
    try {
      const me = await this.rest.get(Routes.user(), {
        query: makeURLSearchParams({ with_analytics_token: true }),
      });
      if (typeof me?.locale === 'string' && me.locale) this._setUserLocale(me.locale);
    } catch (error) {
      if (error?.status === 401) throw new DiscordjsError(ErrorCodes.TokenInvalid);
      throw error;
    }
  }

  /**
   * Fetches an unauthenticated Discord `X-Fingerprint` via `GET /experiments` (and refreshes live build info /
   * cookies) prior to `/auth/*` requests, as required by docs.discord.food/authentication.
   * @returns {Promise<?string>}
   * @private
   */
  async _fetchAuthFingerprint() {
    if (typeof this.rest?.get !== 'function') return null;
    await this._refreshLiveFingerprint();
    try {
      const data = await this.rest.get('/experiments', {
        auth: false,
        headers: { 'X-Context-Properties': ContextProperties.EMPTY },
      });
      return typeof data?.fingerprint === 'string' && data.fingerprint ? data.fingerprint : null;
    } catch {
      return null;
    }
  }

  /**
   * Logs the client in, establishing a WebSocket connection to Discord.
   * @param {string} [token=this.token] Token of the account to log in with
   * @returns {Promise<string>} Token of the account used
   * @example
   * client.login('my token');
   */
  async login(token = this.token) {
    if (!token || typeof token !== 'string') throw new DiscordjsError(ErrorCodes.TokenInvalid);
    token = token.replace(/^(Bot|Bearer)\s*/i, '');
    if (!token) throw new DiscordjsError(ErrorCodes.TokenInvalid);
    if (this._destroying) await this._destroying;
    const lifecycle = ++this._lifecycleId;
    this.token = token;
    this.rest.setToken(token);
    if (this._destroyed) {
      this._destroyed = false;
      this.sweepers = new Sweepers(this, this.options.sweepers);
      this.rest.setupSweepers?.();
    }
    this.emit(Events.Debug, `Provided token: ${this._censoredToken}`);

    this._resolveIdentifyPresence();

    this.emit(Events.Debug, 'Preparing to connect to the gateway...');

    try {
      await this._prepareUserSession();
      if (this._lifecycleId !== lifecycle) {
        throw new Error(
          this._destroyed
            ? 'Client was destroyed while connecting.'
            : 'Superseded by a new WebSocket connection attempt.',
        );
      }
      await this.ws.connect();
      if (this._lifecycleId !== lifecycle) {
        throw new Error(
          this._destroyed
            ? 'Client was destroyed while connecting.'
            : 'Superseded by a new WebSocket connection attempt.',
        );
      }
      return this.token;
    } catch (error) {
      if (this._lifecycleId === lifecycle) await this.destroy().catch(() => {});
      throw error;
    }
  }

  /**
   * Logs in with an email/phone and password (user accounts only), resolving captcha and MFA challenges
   * through the provided handlers, then connects to the gateway like {@link Client#login}.
   * @param {string} login Email or phone number of the account
   * @param {string} password Password of the account
   * @param {Object} [options] Login options
   * @param {string} [options.totpSecret] A TOTP (authenticator) secret; when MFA is required and TOTP is
   * available, the code is generated automatically, so no `mfa` handler is needed for TOTP.
   * @param {Function} [options.captcha] `async challenge => captchaKey`; resolves a captcha challenge to its
   * solved key. Without it, a captcha challenge throws {@link DiscordjsErrorCodes.CaptchaRequired}.
   * @param {Function} [options.mfa] `async context => ({ method, code })`; returns the MFA method
   * (`'totp'`, `'sms'` or `'backup'`) and its code. `context` exposes `sendSms()` to request an SMS code first.
   * @returns {Promise<string>} Token of the account logged in with
   * @example
   * // email + password + a stored 2FA secret, fully automatic:
   * await client.normalLogin('user@example.com', 'password', { totpSecret: 'JBSWY3DP...' });
   */
  async normalLogin(login, password, { totpSecret, captcha, mfa } = {}) {
    const lifecycle = this._lifecycleId;
    const fingerprint = await this._fetchAuthFingerprint();
    if (this._lifecycleId !== lifecycle) {
      throw new Error('Client was destroyed before login completed.');
    }
    const headers = fingerprint ? { 'X-Fingerprint': fingerprint } : undefined;
    const body = { login, password, undelete: false, login_source: null, gift_code_sku_id: null };
    const token = await this._captchaRequest('post', '/auth/login', { body, auth: false, headers }, captcha)
      .then(data => this._completeMfa(data, { totpSecret, mfa, headers }))
      .catch(stripRequestBody);
    if (this._lifecycleId !== lifecycle) {
      throw new Error('Client was destroyed before login completed.');
    }
    if (!token) throw new DiscordjsError(ErrorCodes.TokenInvalid);
    return this.login(token);
  }

  /**
   * Sends a REST request, retrying it once through the captcha handler when Discord answers with a captcha challenge.
   * @param {string} method The REST method name (`post`, `put`, ...)
   * @param {string} route The route to request
   * @param {Object} options The request options for @discordjs/rest
   * @param {?Function} captcha `async challenge => captchaKey`
   * @returns {Promise<*>} The response
   * @private
   */
  async _captchaRequest(method, route, options, captcha) {
    try {
      return await this.rest[method](route, options);
    } catch (error) {
      const challenge = error?.rawError;
      if (!challenge?.captcha_service) throw error;
      if (!captcha) throw new DiscordjsError(ErrorCodes.CaptchaRequired, challenge.captcha_service);
      // shortcut: a single captcha retry; a second challenge rethrows. Upgrade if Discord chains captchas.
      const headers = { ...options.headers, 'x-captcha-key': await captcha(challenge) };
      if (challenge.captcha_rqtoken) headers['x-captcha-rqtoken'] = challenge.captcha_rqtoken;
      if (challenge.captcha_session_id) headers['x-captcha-session-id'] = challenge.captcha_session_id;
      return this.rest[method](route, { ...options, headers });
    }
  }

  /**
   * Redeems an MFA ticket for a token when the login response requires two-factor authentication.
   * @param {Object} data The login response
   * @param {Object} options `{ totpSecret, mfa, headers }`
   * @returns {Promise<string>} The account token
   * @private
   */
  async _completeMfa(data, { totpSecret, mfa, headers }) {
    if (!data.mfa) return data.token;
    // A stored TOTP secret resolves the common case automatically, without an mfa handler.
    if (totpSecret && data.totp) {
      const { generateTotp } = require('./Totp');
      return this._submitMfa('totp', generateTotp(totpSecret), data, headers);
    }
    if (!mfa) {
      const available = ['totp', 'sms', 'backup', 'webauthn'].filter(name => data[name]);
      throw new DiscordjsError(ErrorCodes.MFARequired, available.join(', '));
    }
    const { method, code } = await mfa({
      ticket: data.ticket,
      totp: Boolean(data.totp),
      sms: Boolean(data.sms),
      backup: Boolean(data.backup),
      webauthn: Boolean(data.webauthn),
      sendSms: () =>
        this.rest
          .post('/auth/mfa/sms/send', { body: { ticket: data.ticket }, auth: false, headers })
          .catch(stripRequestBody),
    });
    if (!['totp', 'sms', 'backup'].includes(method)) {
      throw new DiscordjsTypeError(ErrorCodes.ClientInvalidOption, 'mfa method', "one of 'totp', 'sms', 'backup'");
    }
    return this._submitMfa(method, code, data, headers);
  }

  /**
   * Redeems an MFA method and code for a token.
   * @param {string} method The MFA method (`totp`, `sms` or `backup`)
   * @param {string} code The MFA code
   * @param {Object} data The login response carrying the ticket
   * @param {Object<string, string>} [headers] Auth flow headers (e.g. `X-Fingerprint`)
   * @returns {Promise<string>} The account token
   * @private
   */
  async _submitMfa(method, code, data, headers) {
    const { token } = await this.rest.post(`/auth/mfa/${method}`, {
      body: {
        code,
        ticket: data.ticket,
        login_instance_id: data.login_instance_id,
        login_source: null,
        gift_code_sku_id: null,
      },
      auth: false,
      headers,
    });
    return token;
  }

  /**
   * Logs in by QR code (user accounts only) using Discord's remote-auth flow, then connects like
   * {@link Client#login}. The returned promise resolves once the code is scanned and approved on a device.
   * @param {Object} [handlers] Handlers for the QR login UI
   * @param {Function} [handlers.onQRCode] `url => void`; render this URL as a QR code for the Discord app to scan
   * @param {Function} [handlers.onUserData] `user => void`; optional preview of the account once the QR is scanned
   * @returns {Promise<string>} Token of the account logged in with
   * @example
   * await client.QRLogin({ onQRCode: url => console.log('Scan to log in:', url) });
   */
  async QRLogin(handlers = {}) {
    const lifecycle = this._lifecycleId;
    const RemoteAuth = require('./RemoteAuth');
    this._remoteAuth?.destroy();
    const remoteAuth = new RemoteAuth(this);
    this._remoteAuth = remoteAuth;
    let token;
    try {
      token = await remoteAuth.run(handlers);
    } finally {
      if (this._remoteAuth === remoteAuth) this._remoteAuth = null;
    }
    if (this._lifecycleId !== lifecycle) {
      throw new DiscordjsError(ErrorCodes.RemoteAuthFailed, 'client was destroyed');
    }
    if (!token) throw new DiscordjsError(ErrorCodes.TokenInvalid);
    return this.login(token);
  }

  /**
   * Logs in with a passkey (user accounts only) via Discord's WebAuthn "conditional" flow, then connects
   * like {@link Client#login}. The library signs the challenge itself, so the passkey's private key must be
   * available (a synced/exported software passkey, e.g. a password manager export).
   * @param {Object} passkey The passkey credential
   * @param {string} passkey.credentialId The credential id (a Bitwarden GUID, a `b64.`-prefixed or a base64url id)
   * @param {string|KeyObject} passkey.privateKey The P-256 private key: a PKCS8 DER base64url string (such as a
   * Bitwarden fido2 `keyValue`) or a Node `KeyObject`
   * @param {string} passkey.userHandle The base64url user handle
   * @returns {Promise<string>} Token of the account logged in with
   * @example
   * const pk = bitwardenExport.items[0].login.fido2Credentials[0];
   * await client.passkeyLogin({ credentialId: pk.credentialId, privateKey: pk.keyValue, userHandle: pk.userHandle });
   */
  async passkeyLogin(passkey) {
    const lifecycle = this._lifecycleId;
    const { buildAssertion } = require('./Passkey');
    const fingerprint = await this._fetchAuthFingerprint();
    if (this._lifecycleId !== lifecycle) {
      throw new Error('Client was destroyed before login completed.');
    }
    const headers = fingerprint ? { 'X-Fingerprint': fingerprint } : undefined;
    const start = await this.rest.post('/auth/conditional/start', { auth: false, headers });
    if (this._lifecycleId !== lifecycle) {
      throw new Error('Client was destroyed before login completed.');
    }
    const { challenge, rpId } = JSON.parse(start.challenge).publicKey;
    const credential = buildAssertion(passkey, rpId ?? 'discord.com', challenge);
    const { token } = await this.rest
      .post('/auth/conditional/finish', {
        auth: false,
        headers,
        body: { credential, ticket: start.ticket },
      })
      .catch(stripRequestBody);
    if (this._lifecycleId !== lifecycle) {
      throw new Error('Client was destroyed before login completed.');
    }
    if (!token) throw new DiscordjsError(ErrorCodes.TokenInvalid);
    return this.login(token);
  }

  /**
   * Returns whether the client has logged in, indicative of being able to access
   * properties such as `user` and `application`.
   * @returns {boolean}
   */
  isReady() {
    return !this.ws.destroyed && this.ws.status === Status.Ready;
  }

  /**
   * Logs out, terminates the connection to Discord, and destroys the client.
   * @returns {Promise<void>}
   */
  async destroy() {
    if (this._destroying) return this._destroying;
    const run = (async () => {
      super.destroy();

      this._lifecycleId++;
      this._destroyed = true;
      this._remoteAuth?.destroy();
      this._remoteAuth = null;
      this.sweepers.destroy();
      this.voice.destroy();
      try {
        await this.ws.destroy();
      } finally {
        this.token = null;
        this._clearAccountState();
        this.rest.setToken(null);
        if (this._destroying === run) this._destroying = null;
      }
    })();
    this._destroying = run;
    return run;
  }

  /**
   * Forgets everything cached for the logged-in account, so a later login (possibly as another account) starts clean.
   * @private
   */
  _clearAccountState() {
    for (const cancel of [...this._pendingWaits]) cancel();
    this._pendingWaits.clear();
    this.readyTimestamp = null;
    this.user = null;
    this.application = null;
    this.guilds.cache.clear();
    this.channels.cache.clear();
    this.channels._dmChannels?.clear();
    this.users.cache.clear();
    this.users.notes.clear();
    this.relationships.cache.clear();
    this.presences.cache.clear();
    this.calls.clear();
    this.streams._clear();
    clearInteractions(this);
    this.voice.callChannelId = null;
    this.presence = new ClientPresence(this, this.options.presence);
    delete this.options.ws.presence;
    this._refreshUserHeaders();
  }

  /**
   * Options used when fetching an invite from Discord.
   * @typedef {Object} ClientFetchInviteOptions
   * @property {Snowflake} [guildScheduledEventId] The id of the guild scheduled event to include with
   * the invite
   */

  /**
   * Obtains an invite from Discord.
   * @param {InviteResolvable} invite Invite code or URL
   * @param {ClientFetchInviteOptions} [options] Options for fetching the invite
   * @returns {Promise<Invite>}
   * @example
   * client.fetchInvite('https://discord.gg/djs')
   *   .then(invite => console.log(`Obtained invite with code: ${invite.code}`))
   *   .catch(console.error);
   */
  async fetchInvite(invite, options) {
    const code = resolveInviteCode(invite);
    if (!code) throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'invite', 'InviteResolvable');
    const query = makeURLSearchParams({
      with_counts: true,
      guild_scheduled_event_id: options?.guildScheduledEventId,
    });
    const data = await this.rest.get(Routes.invite(code), { query });
    return new Invite(this, data);
  }

  /**
   * Joins a guild or group DM through an invite (user accounts only).
   * <warn>Discord may flag suspicious join activity and answer with a captcha challenge; pass a `captcha` handler to
   * retry once with the solved key.</warn>
   * @param {InviteResolvable} invite Invite code or URL
   * @param {CaptchaRequestOptions} [options] Options for the request
   * @returns {Promise<Guild|PartialGroupDMChannel|Invite>} The joined guild or group DM once Discord delivers it (within
   * 10 seconds), otherwise the accepted invite
   * @example
   * const guild = await client.acceptInvite('https://discord.gg/djs');
   */
  async acceptInvite(invite, { captcha } = {}) {
    const code = resolveInviteCode(invite);
    if (!code) throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'invite', 'InviteResolvable');
    const sessionId = this.ws.shards.first()?.sessionInfo?.sessionId;
    const body = sessionId ? { session_id: sessionId } : {};
    const inviteObj = invite && typeof invite === 'object' ? invite : null;
    const headers = {
      'X-Context-Properties': ContextProperties.acceptInvite({
        guildId: inviteObj?.guild?.id ?? inviteObj?.guildId,
        channelId: inviteObj?.channel?.id ?? inviteObj?.channelId,
        channelType: inviteObj?.channel?.type,
      }),
    };
    const data = await this._captchaRequest('post', Routes.invite(code), { body, headers }, captcha);
    const guildId = data.guild?.id ?? data.guild_id;
    const joined = guildId
      ? await this._waitForCreate(Events.GuildCreate, guildId, this.guilds)
      : data.channel?.id && (await this._waitForCreate(Events.ChannelCreate, data.channel.id, this.channels));
    // The invite's guild data is partial (no channels), so it is never cached as the guild itself.
    return joined || new Invite(this, data);
  }

  /**
   * Resolves the cached entity with this id, waiting up to 10 seconds for its create event if it is not cached yet.
   * @param {string} event The create event to wait for
   * @param {Snowflake} id The id of the entity
   * @param {CachedManager} manager The manager that caches it
   * @returns {Promise<?*>} The entity, or `null` if it did not arrive in time
   * @private
   */
  _waitForCreate(event, id, manager) {
    const cached = manager.cache.get(id);
    if (cached) return Promise.resolve(cached);
    return new Promise(resolve => {
      const done = entity => {
        clearTimeout(timeout);
        this.off(event, listener);
        this._pendingWaits.delete(cancel);
        this.decrementMaxListeners();
        resolve(entity);
      };
      const cancel = () => done(null);
      const listener = entity => {
        if (entity.id === id) done(entity);
      };
      const timeout = setTimeout(() => done(null), 10_000).unref();
      this._pendingWaits.add(cancel);
      this.incrementMaxListeners();
      this.on(event, listener);
    });
  }

  /**
   * Obtains a template from Discord.
   * @param {GuildTemplateResolvable} template Template code or URL
   * @returns {Promise<GuildTemplate>}
   * @example
   * client.fetchGuildTemplate('https://discord.new/FKvmczH2HyUf')
   *   .then(template => console.log(`Obtained template with code: ${template.code}`))
   *   .catch(console.error);
   */
  async fetchGuildTemplate(template) {
    const code = resolveGuildTemplateCode(template);
    if (!code) throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'template', 'GuildTemplateResolvable');
    const data = await this.rest.get(Routes.template(code));
    return new GuildTemplate(this, data);
  }

  /**
   * Obtains a webhook from Discord.
   * @param {Snowflake} id The webhook's id
   * @param {string} [token] Token for the webhook
   * @returns {Promise<Webhook>}
   * @example
   * client.fetchWebhook('id', 'token')
   *   .then(webhook => console.log(`Obtained webhook with name: ${webhook.name}`))
   *   .catch(console.error);
   */
  async fetchWebhook(id, token) {
    const data = await this.rest.get(Routes.webhook(id, token), { auth: token === undefined });
    return new Webhook(this, { token, ...data });
  }

  /**
   * Obtains the available voice regions from Discord.
   * @returns {Promise<Collection<string, VoiceRegion>>}
   * @example
   * client.fetchVoiceRegions()
   *   .then(regions => console.log(`Available regions are: ${regions.map(region => region.name).join(', ')}`))
   *   .catch(console.error);
   */
  async fetchVoiceRegions() {
    const apiRegions = await this.rest.get(Routes.voiceRegions());
    const regions = new Collection();
    for (const region of apiRegions) regions.set(region.id, new VoiceRegion(region));
    return regions;
  }

  /**
   * Obtains a sticker from Discord.
   * @param {Snowflake} id The sticker's id
   * @returns {Promise<Sticker>}
   * @example
   * client.fetchSticker('id')
   *   .then(sticker => console.log(`Obtained sticker with name: ${sticker.name}`))
   *   .catch(console.error);
   */
  async fetchSticker(id) {
    const data = await this.rest.get(Routes.sticker(id));
    return new Sticker(this, data);
  }

  /**
   * Options for fetching sticker packs.
   * @typedef {Object} StickerPackFetchOptions
   * @property {Snowflake} [packId] The id of the sticker pack to fetch
   */

  /**
   * Obtains the list of available sticker packs.
   * @param {StickerPackFetchOptions} [options={}] Options for fetching sticker packs
   * @returns {Promise<Collection<Snowflake, StickerPack>|StickerPack>}
   * A collection of sticker packs, or a single sticker pack if a packId was provided
   * @example
   * client.fetchStickerPacks()
   *   .then(packs => console.log(`Available sticker packs are: ${packs.map(pack => pack.name).join(', ')}`))
   *   .catch(console.error);
   * @example
   * client.fetchStickerPacks({ packId: '751604115435421716' })
   *   .then(pack => console.log(`Sticker pack name: ${pack.name}`))
   *   .catch(console.error);
   */
  async fetchStickerPacks({ packId } = {}) {
    if (packId) {
      const data = await this.rest.get(Routes.stickerPack(packId));
      return new StickerPack(this, data);
    }

    const data = await this.rest.get(Routes.stickerPacks());
    return new Collection(data.sticker_packs.map(stickerPack => [stickerPack.id, new StickerPack(this, stickerPack)]));
  }

  /**
   * Obtains the list of default soundboard sounds.
   * @returns {Promise<Collection<string, SoundboardSound>>}
   * @example
   * client.fetchDefaultSoundboardSounds()
   *  .then(sounds => console.log(`Available soundboard sounds are: ${sounds.map(sound => sound.name).join(', ')}`))
   *  .catch(console.error);
   */
  async fetchDefaultSoundboardSounds() {
    const data = await this.rest.get(Routes.soundboardDefaultSounds());
    return new Collection(data.map(sound => [sound.sound_id, new SoundboardSound(this, sound)]));
  }

  /**
   * Obtains a guild preview from Discord, available for all guilds the bot is in and all Discoverable guilds.
   * @param {GuildResolvable} guild The guild to fetch the preview for
   * @returns {Promise<GuildPreview>}
   */
  async fetchGuildPreview(guild) {
    const id = this.guilds.resolveId(guild);
    if (!id) throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'guild', 'GuildResolvable');
    const data = await this.rest.get(Routes.guildPreview(id));
    return new GuildPreview(this, data);
  }

  /**
   * Obtains the widget data of a guild from Discord, available for guilds with the widget enabled.
   * @param {GuildResolvable} guild The guild to fetch the widget data for
   * @returns {Promise<Widget>}
   */
  async fetchGuildWidget(guild) {
    const id = this.guilds.resolveId(guild);
    if (!id) throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'guild', 'GuildResolvable');
    const data = await this.rest.get(Routes.guildWidgetJSON(id));
    return new Widget(this, data);
  }

  toJSON() {
    return super.toJSON({
      actions: false,
      presence: false,
    });
  }

  /**
   * Partially censored client token for debug logging purposes.
   * @type {?string}
   * @readonly
   * @private
   */
  get _censoredToken() {
    if (!this.token) return null;

    const parts = this.token.split('.');
    // User MFA tokens have two parts (`mfa.<secret>`) instead of three (`id.ts.hmac`); keep only non-secret prefix parts.
    const keep = parts.length >= 3 ? 2 : parts.length === 2 ? 1 : 0;
    return parts.map((val, i) => (i >= keep ? val.replace(/./g, '*') : val)).join('.');
  }

  /**
   * Validates the client options.
   * @param {ClientOptions} [options=this.options] Options to validate
   * @private
   */
  _validateOptions(options = this.options) {
    // User accounts have no intents; the gateway IDENTIFY omits the field and the library never reads it. Keep a
    // frozen bitfield (empty when none is given) so code ported from bots that reads `options.intents` still works.
    options.intents = new IntentsBitField(options.intents ?? 0).freeze();
    if (typeof options.makeCache !== 'function') {
      throw new DiscordjsTypeError(ErrorCodes.ClientInvalidOption, 'makeCache', 'a function');
    }
    if (!Array.isArray(options.partials)) {
      throw new DiscordjsTypeError(ErrorCodes.ClientInvalidOption, 'partials', 'an Array');
    }
    if (typeof options.failIfNotExists !== 'boolean') {
      throw new DiscordjsTypeError(ErrorCodes.ClientInvalidOption, 'failIfNotExists', 'a boolean');
    }
    if (typeof options.enforceNonce !== 'boolean') {
      throw new DiscordjsTypeError(ErrorCodes.ClientInvalidOption, 'enforceNonce', 'a boolean');
    }
    if (
      (typeof options.allowedMentions !== 'object' && options.allowedMentions !== undefined) ||
      options.allowedMentions === null
    ) {
      throw new DiscordjsTypeError(ErrorCodes.ClientInvalidOption, 'allowedMentions', 'an object');
    }
    if (typeof options.jsonTransformer !== 'function') {
      throw new DiscordjsTypeError(ErrorCodes.ClientInvalidOption, 'jsonTransformer', 'a function');
    }
  }
}

module.exports = Client;

/**
 * @class SnowflakeUtil
 * @classdesc This class is an alias for {@link https://www.npmjs.com/package/@sapphire/snowflake @sapphire/snowflake}'s
 * `DiscordSnowflake` class.
 *
 * Check their documentation
 * {@link https://www.sapphirejs.dev/docs/Documentation/api-utilities/classes/sapphire_snowflake.Snowflake here}
 * ({@link https://www.sapphirejs.dev/docs/Guide/utilities/snowflake guide})
 * to see what you can do.
 * @hideconstructor
 */

/**
 * A {@link https://docs.x.com/resources/fundamentals/x-ids Twitter snowflake},
 * except the epoch is 2015-01-01T00:00:00.000Z.
 *
 * If we have a snowflake '266241948824764416' we can represent it as binary:
 * ```
 * 64                                          22     17     12          0
 *  000000111011000111100001101001000101000000  00001  00000  000000000000
 *  number of milliseconds since Discord epoch  worker  pid    increment
 * ```
 * @typedef {string} Snowflake
 */

/**
 * Emitted for general debugging information.
 * @event Client#debug
 * @param {string} info The debug information
 */

/**
 * Emitted for general warnings.
 * @event Client#warn
 * @param {string} info The warning
 */

/**
 * @external Collection
 * @see {@link https://discord.js.org/docs/packages/collection/stable/Collection:Class}
 */

/**
 * @external ImageURLOptions
 * @see {@link https://discord.js.org/docs/packages/rest/stable/ImageURLOptions:Interface}
 */

/**
 * @external EmojiURLOptions
 * @see {@link https://discord.js.org/docs/packages/rest/stable/EmojiURLOptions:TypeAlias}
 */

/**
 * @external BaseImageURLOptions
 * @see {@link https://discord.js.org/docs/packages/rest/stable/BaseImageURLOptions:Interface}
 */
