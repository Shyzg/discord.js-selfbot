'use strict';

const EventEmitter = require('node:events');
const { REST } = require('@discordjs/rest');
const { Routes } = require('discord-api-types/v10');
const { DiscordjsTypeError, ErrorCodes } = require('../errors');
const Options = require('../util/Options');
const { flatten } = require('../util/Util');

/**
 * The base class for all clients.
 * @extends {EventEmitter}
 */
class BaseClient extends EventEmitter {
  constructor(options = {}) {
    super({ captureRejections: true });

    if (typeof options !== 'object' || options === null) {
      throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'options', 'object', true);
    }

    for (const key of ['presence', 'sweepers', 'ws', 'rest']) {
      const value = options[key];
      if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value))) {
        throw new DiscordjsTypeError(ErrorCodes.ClientInvalidOption, key, 'an object');
      }
    }

    const defaultOptions = Options.createDefault();
    /**
     * The options the client was instantiated with
     * @type {ClientOptions}
     */
    this.options = {
      ...defaultOptions,
      ...options,
      presence: {
        ...defaultOptions.presence,
        ...options.presence,
      },
      sweepers: {
        ...defaultOptions.sweepers,
        ...options.sweepers,
      },
      ws: {
        ...defaultOptions.ws,
        ...options.ws,
      },
      rest: {
        ...defaultOptions.rest,
        ...options.rest,
      },
    };

    this._initUserHeaders(typeof options.rest?.makeRequest === 'function');

    /**
     * The REST manager of the client
     * @type {REST}
     */
    this.rest = new REST(this.options.rest);
  }

  /**
   * Attaches a per-client Chrome TLS/HTTP2 session, cookie jar, and web-client headers to outgoing REST requests
   * and strips the `Bot ` scheme. Overridden as a no-op by {@link WebhookClient}, which does not authenticate as a
   * user account.
   * @param {boolean} [hasCustomMakeRequest=false] Whether the caller supplied a custom `rest.makeRequest`
   * @private
   */
  _initUserHeaders(hasCustomMakeRequest = false) {
    const { createUserProperties, fixUserRequestHeaders } = require('../util/UserProperties');
    const { UserSessionTransport } = require('../util/UserTransport');
    const userProperties = createUserProperties();
    const transport = new UserSessionTransport({ browser: 'chrome', os: 'macos' });
    const customHeaders = { ...this.options.rest.headers };
    const customReferer = Object.keys(customHeaders).some(k => k.toLowerCase() === 'referer');

    Object.defineProperty(this, '_userProperties', { value: userProperties, writable: true });
    Object.defineProperty(this, '_userTransport', { value: transport, writable: true });
    Object.defineProperty(this, '_hasCustomMakeRequest', { value: hasCustomMakeRequest });
    Object.defineProperty(this, '_customRestHeaders', { value: customHeaders });
    Object.defineProperty(this, '_customReferer', { value: customReferer });
    Object.defineProperty(this, '_userLocale', { value: null, writable: true });
    Object.defineProperty(this, '_installationId', { value: null, writable: true });
    Object.defineProperty(this, '_ackToken', { value: null, writable: true });

    const customInner = hasCustomMakeRequest ? this.options.rest.makeRequest : null;
    this.options.rest.headers = { ...userProperties.userHeaders, ...customHeaders };
    this.options.rest.makeRequest = async (url, init) => {
      const currentProps = this._userProperties;
      fixUserRequestHeaders(init.headers, {
        userAgent: currentProps.userAgent,
        url,
        locale: this._userLocale,
        installationId: this._installationId,
        cookieHeader: customInner ? this._userTransport.cookieJar.toHeader() : null,
        customReferer: this._customReferer,
      });
      if (customInner) {
        const res = await customInner(url, init);
        this._userTransport.cookieJar.capture(res?.headers);
        return res;
      }
      return this._userTransport.makeRequest(url, init);
    };
  }

  /**
   * Re-encodes REST headers after updating build number, Chrome version, locale, or rotating the heartbeat session id.
   * @param {Object} [updates] Fields to apply (`buildNumber`, `chromeMajor`, `locale`, `rotateHeartbeatSession`)
   * @private
   */
  _updateUserProperties(updates = {}) {
    if (!this._userProperties) return;
    const { randomUUID } = require('node:crypto');
    const { buildUserHeaders, formatChromiumUserAgent } = require('../util/UserProperties');
    const props = this._userProperties.superProperties;

    if (typeof updates.buildNumber === 'number' && Number.isSafeInteger(updates.buildNumber)) {
      props.client_build_number = updates.buildNumber;
    }
    if (typeof updates.chromeMajor === 'number' && Number.isSafeInteger(updates.chromeMajor)) {
      this._userProperties.chromeMajor = updates.chromeMajor;
      this._userProperties.userAgent = formatChromiumUserAgent(updates.chromeMajor);
      props.browser_version = `${updates.chromeMajor}.0.0.0`;
      props.browser_user_agent = this._userProperties.userAgent;
    }
    if (typeof updates.locale === 'string' && updates.locale) {
      this._userLocale = updates.locale;
      props.system_locale = updates.locale;
    }
    if (updates.rotateHeartbeatSession) {
      props.client_heartbeat_session_id = randomUUID();
    }

    const userHeaders = buildUserHeaders(props, {
      chromeMajor: this._userProperties.chromeMajor,
      locale: this._userLocale ?? props.system_locale,
    });
    this._userProperties.userHeaders = userHeaders;
    const headers = { ...userHeaders, ...this._customRestHeaders };
    this.options.rest.headers = headers;
    if (this.rest?.options) this.rest.options.headers = headers;
  }

  /**
   * Updates `X-Discord-Locale` to match the logged-in account's real locale from `/users/@me` or `READY`.
   * @param {string} locale IANA/Discord locale (e.g. `'en-US'`, `'id'`)
   * @private
   */
  _setUserLocale(locale) {
    if (typeof locale === 'string' && locale && locale !== this._userLocale) {
      this._updateUserProperties({ locale });
    }
  }

  /**
   * Stores the Apex `installation_id` received from `READY` for `X-Installation-ID` and re-IDENTIFY.
   * @param {?string} installationId The installation id
   * @private
   */
  _setInstallationId(installationId) {
    if (typeof installationId === 'string' && installationId) {
      this._installationId = installationId;
    }
  }

  /**
   * Fetches Discord's live `BUILD_NUMBER` and Chrome's latest stable version, updating this client's fingerprint
   * and warming up Cloudflare cookies on the native Chrome session. Skipped when `rest.makeRequest` is mocked.
   * @returns {Promise<void>}
   * @private
   */
  async _refreshLiveFingerprint() {
    if (!this._userProperties || this._hasCustomMakeRequest) return;
    if (typeof this.rest?.get !== 'function' || Object.hasOwn(this.rest, 'get')) return;
    const { fetchLiveClientInfo } = require('../util/UserProperties');
    try {
      const info = await fetchLiveClientInfo((url, init) => this._userTransport.makeRequest(url, init));
      this._updateUserProperties({ buildNumber: info.buildNumber, chromeMajor: info.chromeMajor });
    } catch {
      // Keep fallback snapshot when offline or blocked.
    }
  }

  /**
   * Builds browser-aligned WebSocket handshake headers matching this client's active Chrome version and cookies.
   * @param {Object} [options] Optional overrides (`origin`, `includeCookies`)
   * @returns {Object<string, string>}
   * @private
   */
  _getWebSocketHeaders({ origin = 'https://discord.com', includeCookies = false } = {}) {
    const { buildWebSocketHeaders } = require('../util/UserProperties');
    return buildWebSocketHeaders({
      userAgent: this._userProperties?.userAgent,
      chromeMajor: this._userProperties?.chromeMajor,
      origin,
      cookieHeader: includeCookies ? this._userTransport?.cookieJar.toHeader() : null,
    });
  }

  /**
   * Opens a WebSocket sharing this client's Chrome TLS fingerprint and session cookie jar.
   * @param {string} url WebSocket URL
   * @returns {Object} WHATWG-compatible WebSocket adapter
   * @private
   */
  _createGatewayWebSocket(url) {
    return this._userTransport.createWebSocket(url, this._getWebSocketHeaders());
  }

  /**
   * Regenerates per-launch web-client UUIDs, closes the previous TLS/cookie session, and rebuilds REST headers
   * when switching accounts or resetting after destroy.
   * @private
   */
  _refreshUserHeaders() {
    if (!this._userProperties) return;
    const { createUserProperties } = require('../util/UserProperties');
    this._userTransport?.reset();
    this._userLocale = null;
    this._installationId = null;
    this._ackToken = null;
    const userProperties = createUserProperties();
    this._userProperties = userProperties;
    const headers = { ...userProperties.userHeaders, ...this._customRestHeaders };
    this.options.rest.headers = headers;
    if (this.rest?.options) this.rest.options.headers = headers;
  }

  /**
   * Destroys all assets used by the base client.
   * @returns {void}
   */
  destroy() {
    this.rest.clearHashSweeper();
    this.rest.clearHandlerSweeper();
    this._userTransport?.reset();
  }

  /**
   * Options used for deleting a webhook.
   * @typedef {Object} WebhookDeleteOptions
   * @property {string} [token] Token of the webhook
   * @property {string} [reason] The reason for deleting the webhook
   */

  /**
   * Deletes a webhook.
   * @param {Snowflake} id The webhook's id
   * @param {WebhookDeleteOptions} [options] Options for deleting the webhook
   * @returns {Promise<void>}
   */
  async deleteWebhook(id, { token, reason } = {}) {
    await this.rest.delete(Routes.webhook(id, token), { auth: !token, reason });
  }

  /**
   * Increments max listeners by one, if they are not zero.
   * @private
   */
  incrementMaxListeners() {
    const maxListeners = this.getMaxListeners();
    if (maxListeners !== 0) {
      this.setMaxListeners(maxListeners + 1);
    }
  }

  /**
   * Decrements max listeners by one, if they are not zero.
   * @private
   */
  decrementMaxListeners() {
    const maxListeners = this.getMaxListeners();
    if (maxListeners !== 0) {
      this.setMaxListeners(maxListeners - 1);
    }
  }

  toJSON(...props) {
    return flatten(this, ...props);
  }

  async [Symbol.asyncDispose]() {
    await this.destroy();
  }
}

module.exports = BaseClient;

/**
 * @external REST
 * @see {@link https://discord.js.org/docs/packages/rest/stable/REST:Class}
 */
