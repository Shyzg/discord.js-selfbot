'use strict';

const { Buffer } = require('node:buffer');
const { randomUUID } = require('node:crypto');

// Fallback Discord web-client identity (captured 2026-12-03); refreshed dynamically from live endpoints on login.
const DEFAULT_CHROME_MAJOR = 159;
const DEFAULT_BUILD_NUMBER = 685495;
const LIVE_INFO_TTL_MS = 30 * 60_000;
const LIVE_FETCH_TIMEOUT_MS = 5_000;
const BUILD_NUMBER_RE = /"BUILD_NUMBER":\s*"(\d+)"/;

const GREASY_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASED_VERSIONS = ['8', '99', '24'];
const BRAND_ORDERS_3 = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

function formatChromiumUserAgent(majorVersion = DEFAULT_CHROME_MAJOR) {
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`;
}

/**
 * Generates a Chromium-accurate greased `Sec-CH-UA` header matching the given Chrome major version.
 * Adapted from Chromium's `user_agent_utils.cc` (same deterministic order as discord.py-self).
 * @param {number} [majorVersion=DEFAULT_CHROME_MAJOR] Chrome major version
 * @returns {string}
 * @private
 */
function buildSecChUa(majorVersion = DEFAULT_CHROME_MAJOR) {
  const seed = Number.isInteger(majorVersion) && majorVersion > 0 ? majorVersion : DEFAULT_CHROME_MAJOR;
  const greasyBrand = `Not${GREASY_CHARS[seed % GREASY_CHARS.length]}A${GREASY_CHARS[(seed + 1) % GREASY_CHARS.length]}Brand`;
  const greasyVersion = GREASED_VERSIONS[seed % GREASED_VERSIONS.length];
  const entries = [
    [greasyBrand, greasyVersion],
    ['Chromium', String(seed)],
    ['Google Chrome', String(seed)],
  ];
  const order = BRAND_ORDERS_3[seed % BRAND_ORDERS_3.length];
  const shuffled = new Array(3);
  for (let i = 0; i < 3; i++) shuffled[order[i]] = entries[i];
  return shuffled.map(([brand, version]) => `"${brand}";v="${version}"`).join(', ');
}

const USER_AGENT = formatChromiumUserAgent(DEFAULT_CHROME_MAJOR);

// The web client sets these launch_signature bits only when it detects a client mod (Vencord, BetterDiscord, ...),
// so a fully random UUID reports mods: https://docs.discord.food/reference#launch-signature
const LAUNCH_SIGNATURE_MOD_BITS = [119, 108, 100, 91, 84, 75, 61, 55, 48, 38, 24, 11].reduce(
  (mask, bit) => mask | (1n << BigInt(bit)),
  0n,
);

function launchSignature() {
  const hex = (BigInt(`0x${randomUUID().replaceAll('-', '')}`) & ~LAUNCH_SIGNATURE_MOD_BITS)
    .toString(16)
    .padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function encodeBase64Json(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64');
}

/**
 * Encodes an `X-Context-Properties` header value from a plain context object.
 * @param {Object} data Context properties payload
 * @returns {string} Base64-encoded JSON
 * @private
 */
function encodeContextProperties(data) {
  return encodeBase64Json(data);
}

const ContextProperties = {
  EMPTY: encodeBase64Json({}),
  CHAT_INPUT: encodeBase64Json({ location: 'chat_input' }),
  ADD_FRIEND: encodeBase64Json({ location: 'Add Friend' }),
  USER_PROFILE: encodeBase64Json({ location: 'User Profile' }),
  FRIENDS: encodeBase64Json({ location: 'Friends' }),
  CONTEXT_MENU: encodeBase64Json({ location: 'ContextMenu' }),
  NEW_GROUP_DM: encodeBase64Json({ location: 'New Group DM' }),
  acceptInvite({ guildId, channelId, channelType } = {}) {
    const data = { location: 'Accept Invite Page' };
    if (guildId != null) data.location_guild_id = String(guildId);
    if (channelId != null) data.location_channel_id = String(channelId);
    if (channelType != null) data.location_channel_type = Number(channelType);
    return encodeBase64Json(data);
  },
};

function buildUserHeaders(props, { chromeMajor = DEFAULT_CHROME_MAJOR, locale = props.system_locale } = {}) {
  return {
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    Origin: 'https://discord.com',
    Referer: 'https://discord.com/channels/@me',
    Priority: 'u=1, i',
    'Sec-CH-UA': buildSecChUa(chromeMajor),
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': '"macOS"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    'x-super-properties': encodeBase64Json(props),
    'x-discord-locale': locale,
    'x-discord-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

function buildWebSocketHeaders({
  userAgent = USER_AGENT,
  chromeMajor = DEFAULT_CHROME_MAJOR,
  origin = 'https://discord.com',
  cookieHeader = null,
} = {}) {
  const headers = {
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    Origin: origin,
    Priority: 'u=0, i',
    'Sec-CH-UA': buildSecChUa(chromeMajor),
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': '"macOS"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'websocket',
    'Sec-Fetch-Site': 'cross-site',
    'User-Agent': userAgent,
  };
  if (cookieHeader) headers.Cookie = cookieHeader;
  return headers;
}

/**
 * Builds a fresh web-client fingerprint (`x-super-properties` + browser headers for REST and
 * `properties` for gateway IDENTIFY) with per-launch UUIDs so separate `Client` instances never share session ids.
 * @param {Object} [options] Optional overrides (`buildNumber`, `chromeMajor`, `locale`)
 * @returns {{ superProperties: Object, userHeaders: Object<string, string>, userAgent: string, chromeMajor: number, initializationTimestamp: number }}
 * @private
 */
function createUserProperties({
  buildNumber = DEFAULT_BUILD_NUMBER,
  chromeMajor = DEFAULT_CHROME_MAJOR,
  locale = 'en-US',
} = {}) {
  const userAgent = formatChromiumUserAgent(chromeMajor);
  const props = {
    os: 'Mac OS X',
    browser: 'Chrome',
    device: '',
    system_locale: locale,
    has_client_mods: false,
    browser_user_agent: userAgent,
    browser_version: `${chromeMajor}.0.0.0`,
    os_version: '10.15.7',
    referrer: '',
    referring_domain: '',
    referrer_current: '',
    referring_domain_current: '',
    release_channel: 'stable',
    client_build_number: buildNumber,
    client_event_source: null,
    client_launch_id: randomUUID(),
    launch_signature: launchSignature(),
    client_heartbeat_session_id: randomUUID(),
    client_app_state: 'focused',
  };
  return {
    superProperties: props,
    userHeaders: buildUserHeaders(props, { chromeMajor, locale }),
    userAgent,
    chromeMajor,
    initializationTimestamp: Date.now(),
  };
}

let cachedLiveInfo = null;
let inflightLiveInfo = null;

/**
 * Dynamically scrapes Discord's current web `BUILD_NUMBER` and Chrome's latest stable macOS major version,
 * caching the result in-process for 30 minutes and falling back to the bundled snapshot on failure.
 * Passing `fetcher` routes the Discord `/login` fetch through the client's session (warming up Cloudflare cookies too).
 * @param {Function} [fetcher] Async `(url, init) => ResponseLike`
 * @returns {Promise<{ buildNumber: number, chromeMajor: number }>}
 * @private
 */
async function fetchLiveClientInfo(fetcher, { force = false } = {}) {
  const now = Date.now();
  if (!force && cachedLiveInfo && cachedLiveInfo.expiresAt > now) {
    return { buildNumber: cachedLiveInfo.buildNumber, chromeMajor: cachedLiveInfo.chromeMajor };
  }
  if (!force && inflightLiveInfo) return inflightLiveInfo;

  const doFetch = fetcher ?? globalThis.fetch;
  const run = (async () => {
    let buildNumber = DEFAULT_BUILD_NUMBER;
    let chromeMajor = DEFAULT_CHROME_MAJOR;

    const [loginResult, chromeResult] = await Promise.allSettled([
      doFetch('https://discord.com/login', {
        method: 'GET',
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(LIVE_FETCH_TIMEOUT_MS),
      }).then(res => (res.ok ? res.text() : null)),
      doFetch('https://versionhistory.googleapis.com/v1/chrome/platforms/mac/channels/stable/versions', {
        method: 'GET',
        signal: AbortSignal.timeout(LIVE_FETCH_TIMEOUT_MS),
      }).then(res => (res.ok ? res.json() : null)),
    ]);

    if (loginResult.status === 'fulfilled' && typeof loginResult.value === 'string') {
      const match = BUILD_NUMBER_RE.exec(loginResult.value);
      if (match) {
        const parsed = Number.parseInt(match[1], 10);
        if (Number.isSafeInteger(parsed) && parsed > 0) buildNumber = parsed;
      }
    }

    if (chromeResult.status === 'fulfilled' && chromeResult.value?.versions?.[0]?.version) {
      const major = Number.parseInt(String(chromeResult.value.versions[0].version).split('.')[0], 10);
      if (Number.isSafeInteger(major) && major >= 100) chromeMajor = major;
    }

    cachedLiveInfo = { buildNumber, chromeMajor, expiresAt: Date.now() + LIVE_INFO_TTL_MS };
    return { buildNumber, chromeMajor };
  })();

  if (!force) {
    inflightLiveInfo = run.finally(() => {
      inflightLiveInfo = null;
    });
    return inflightLiveInfo;
  }

  return run;
}

const AUTH_ROUTE_RE = /\/(?:auth\/|users\/@me\/remote-auth\/)/;

/**
 * Rewrites the per-request headers @discordjs/rest computes so they match a user account: strips the `Bot ` scheme
 * prefix, replaces the `DiscordBot` User-Agent with the browser User-Agent, aligns `Referer` on login endpoints,
 * injects dynamic session headers (`X-Discord-Locale`, `X-Installation-ID`), and attaches cookies when needed.
 * Mutates and returns the given headers object.
 * @param {Object<string, string>} headers The mutable headers object passed to `makeRequest`
 * @param {Object} [context] Optional dynamic request context
 * @param {string} [context.userAgent] Active browser User-Agent
 * @param {string} [context.url] Full request URL
 * @param {?string} [context.locale] Account locale from READY / `/users/@me`
 * @param {?string} [context.installationId] Apex installation id from READY
 * @param {?string} [context.cookieHeader] Serialized Cookie header for non-wreq transports
 * @param {boolean} [context.customReferer=false] Whether the user explicitly configured a custom Referer
 * @returns {Object<string, string>}
 * @private
 */
function fixUserRequestHeaders(headers, context = {}) {
  if (!headers) return headers;
  if (typeof headers.Authorization === 'string') {
    headers.Authorization = headers.Authorization.replace(/^Bot /, '');
  }
  headers['User-Agent'] = context.userAgent ?? USER_AGENT;
  if (context.url && !context.customReferer && AUTH_ROUTE_RE.test(context.url)) {
    headers.Referer = 'https://discord.com/login';
  }
  if (context.locale) {
    headers['x-discord-locale'] = context.locale;
  }
  if (context.installationId) {
    headers['X-Installation-ID'] = context.installationId;
  }
  if (context.cookieHeader && !headers.Cookie && !headers.cookie) {
    headers.Cookie = context.cookieHeader;
  }
  return headers;
}

/**
 * Rethrows a REST error without its `requestBody`. @discordjs/rest errors keep the body they sent, which for login
 * and account requests holds the password, MFA code or login ticket, so logging such an error would print it.
 * Use it as the `.catch` of every request whose body carries a secret.
 * @param {*} error The rejected request's error
 * @returns {never}
 * @private
 */
function stripRequestBody(error) {
  if (error?.requestBody) delete error.requestBody;
  throw error;
}

// Matches discord.py-self's official client Capabilities.default() bitmask (22525) for anti-spam parity:
// LAZY_USER_NOTES (0) | VERSIONED_READ_STATES (2) | VERSIONED_USER_GUILD_SETTINGS (3) |
// DEDUPE_USER_OBJECTS (4) | PRIORITIZED_READY_PAYLOAD (5) | MULTIPLE_GUILD_EXPERIMENT_POPULATIONS (6) |
// NON_CHANNEL_READ_STATES (7) | AUTH_TOKEN_REFRESH (8) | USER_SETTINGS_PROTO (9) |
// CLIENT_STATE_V2 (10) | AUTO_CALL_CONNECT (12) | PASSIVE_GUILD_UPDATE_V2 (14).
const CAPABILITIES =
  (1 << 0) |
  (1 << 2) |
  (1 << 3) |
  (1 << 4) |
  (1 << 5) |
  (1 << 6) |
  (1 << 7) |
  (1 << 8) |
  (1 << 9) |
  (1 << 10) |
  (1 << 12) |
  (1 << 14);

/**
 * Rewrites a gateway IDENTIFY `d` to match the web client for user accounts: adds `capabilities`,
 * `client_state`, and gateway-only properties (`is_fast_connect`, `gateway_connect_reasons`, optional
 * `installation_id`), and removes the bot-only `shard` field. Mutates and returns `d`.
 * @param {Object} d The IDENTIFY data object built by @discordjs/ws
 * @param {Object} [extra] Optional dynamic gateway fields (`installationId`)
 * @returns {Object}
 * @private
 */
function applyUserIdentify(d, extra = {}) {
  d.capabilities = CAPABILITIES;
  d.client_state = { guild_versions: {} };
  if (d.properties && typeof d.properties === 'object') {
    d.properties = {
      ...d.properties,
      is_fast_connect: false,
      gateway_connect_reasons: 'AppSkeleton',
      ...(extra.installationId ? { installation_id: extra.installationId } : {}),
    };
  }
  delete d.shard;
  return d;
}

module.exports = {
  DEFAULT_CHROME_MAJOR,
  DEFAULT_BUILD_NUMBER,
  USER_AGENT,
  CAPABILITIES,
  ContextProperties,
  formatChromiumUserAgent,
  buildSecChUa,
  buildUserHeaders,
  buildWebSocketHeaders,
  encodeContextProperties,
  createUserProperties,
  fetchLiveClientInfo,
  fixUserRequestHeaders,
  stripRequestBody,
  applyUserIdentify,
};
