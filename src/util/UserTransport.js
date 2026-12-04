'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { STATUS_CODES } = require('node:http');
const { createSession } = require('wreq-js');

const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
const connectingClientStore = new AsyncLocalStorage();
const NativeWebSocket = globalThis.WebSocket;

/**
 * Returns true when `globalThis.WebSocket` is still the runtime's built-in WebSocket (not replaced by a mock).
 * Captured eagerly at module load time so lazy-loaded callers (e.g. `RemoteAuth`, `MediaConnection`) still detect
 * test doubles installed after package import.
 * @returns {boolean}
 * @private
 */
function isNativeWebSocket() {
  return globalThis.WebSocket === NativeWebSocket;
}

/**
 * Lightweight per-client in-memory cookie jar used for custom/mocked REST transports
 * and for mirroring cookies alongside the native wreq-js session jar.
 * @private
 */
class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  capture(headers) {
    if (!headers) return;
    let raw = [];
    if (typeof headers.getSetCookie === 'function') {
      raw = headers.getSetCookie();
    } else if (typeof headers.get === 'function') {
      const value = headers.get('set-cookie');
      if (value) raw = [value];
    } else {
      const value = headers['set-cookie'] ?? headers['Set-Cookie'];
      if (Array.isArray(value)) raw = value;
      else if (typeof value === 'string') raw = [value];
    }

    for (const entry of raw) {
      const parts = String(entry).split(';');
      const pair = parts[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let expired = false;
      for (let i = 1; i < parts.length; i++) {
        const attr = parts[i].trim().toLowerCase();
        if (attr.startsWith('max-age=')) {
          const secs = Number(attr.slice('max-age='.length));
          if (Number.isFinite(secs) && secs <= 0) expired = true;
        } else if (attr.startsWith('expires=')) {
          const ts = Date.parse(parts[i].trim().slice('expires='.length));
          if (Number.isFinite(ts) && ts <= Date.now()) expired = true;
        }
      }
      if (expired || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  toHeader() {
    if (!this.cookies.size) return null;
    const pairs = [];
    for (const [name, value] of this.cookies) pairs.push(`${name}=${value}`);
    return pairs.join('; ');
  }

  clear() {
    this.cookies.clear();
  }
}

function normalizeHeaders(headers) {
  if (!headers) return {};
  if (typeof headers.entries === 'function') return Object.fromEntries(headers.entries());
  return { ...headers };
}

function toResponseHeaders(wreqHeaders) {
  const out = new globalThis.Headers();
  if (typeof wreqHeaders?.toTuples === 'function') {
    for (const [k, v] of wreqHeaders.toTuples()) out.append(k, v);
  } else if (wreqHeaders && typeof wreqHeaders[Symbol.iterator] === 'function') {
    for (const [k, v] of wreqHeaders) out.append(k, v);
  }
  return out;
}

/**
 * Synchronous WHATWG-compatible WebSocket shim backed by an async `wreq-js` session WebSocket,
 * so `@discordjs/ws`, `RemoteAuth`, and `MediaConnection` can construct it synchronously while
 * still sharing the client's Chrome TLS fingerprint and cookie jar.
 * @private
 */
class SessionWebSocketAdapter extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(transport, url, headers) {
    super();
    this.url = String(url);
    this.protocol = '';
    this.extensions = '';
    this.readyState = SessionWebSocketAdapter.CONNECTING;
    this._binaryType = 'arraybuffer';
    this._socket = null;
    this._closed = false;
    this._pendingClose = null;
    this._pendingSends = [];
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;

    transport
      .openWebSocket(this.url, headers, this._binaryType)
      .then(socket => this._attach(socket))
      .catch(error => this._failConnect(error));
  }

  get binaryType() {
    return this._binaryType;
  }

  set binaryType(value) {
    this._binaryType = value;
    if (this._socket) this._socket.binaryType = value;
  }

  _emit(type, event) {
    this.dispatchEvent(event);
    const handler = this[`on${type}`];
    if (typeof handler === 'function') handler.call(this, event);
  }

  _attach(socket) {
    this._socket = socket;
    socket.binaryType = this._binaryType;
    this.protocol = socket.protocol ?? '';
    this.extensions = socket.extensions ?? '';

    if (this._closed) {
      const { code, reason } = this._pendingClose ?? { code: 1000, reason: '' };
      this._pendingClose = null;
      try {
        socket.close(code, reason);
      } catch {}
      this._finalizeClose(code ?? 1000, reason ?? '', true);
      return;
    }

    this.readyState = SessionWebSocketAdapter.OPEN;
    socket.onmessage = event => {
      if (this._closed) return;
      const msg = new MessageEvent('message', { data: event.data });
      this._emit('message', msg);
    };
    socket.onerror = event => {
      const err = new Event('error');
      err.error = event?.error instanceof Error ? event.error : new Error(event?.message || 'WebSocket error');
      err.message = err.error.message;
      this._emit('error', err);
    };
    socket.onclose = event => {
      this._finalizeClose(event?.code ?? 1006, event?.reason ?? '', Boolean(event?.wasClean));
    };

    this._emit('open', new Event('open'));
    if (this._pendingSends.length) {
      const queued = this._pendingSends.splice(0);
      for (const data of queued) {
        if (this.readyState === SessionWebSocketAdapter.OPEN) socket.send(data);
      }
    }
  }

  _failConnect(error) {
    if (this._closed) {
      this._finalizeClose(this._pendingClose?.code ?? 1000, this._pendingClose?.reason ?? '', true);
      return;
    }
    const err = new Event('error');
    err.error = error instanceof Error ? error : new Error(String(error));
    err.message = err.error.message;
    this._emit('error', err);
    this._finalizeClose(1006, err.message, false);
  }

  _finalizeClose(code, reason, wasClean) {
    if (this.readyState === SessionWebSocketAdapter.CLOSED) return;
    this._closed = true;
    this.readyState = SessionWebSocketAdapter.CLOSED;
    this._pendingSends.length = 0;
    const ev = new Event('close');
    ev.code = code;
    ev.reason = reason;
    ev.wasClean = wasClean;
    this._emit('close', ev);
  }

  send(data) {
    if (this._closed || this.readyState === SessionWebSocketAdapter.CLOSED) return;
    if (this._socket && this.readyState === SessionWebSocketAdapter.OPEN) {
      this._socket.send(data);
    } else {
      this._pendingSends.push(data);
    }
  }

  close(code = 1000, reason = '') {
    if (this._closed || this.readyState === SessionWebSocketAdapter.CLOSED) return;
    this._closed = true;
    this.readyState = SessionWebSocketAdapter.CLOSING;
    if (this._socket) {
      try {
        this._socket.close(code, reason);
      } catch {
        this._finalizeClose(code, reason, false);
      }
    } else {
      this._pendingClose = { code, reason };
    }
  }
}

/**
 * Per-client Chrome TLS/HTTP2 session + cookie jar powered by `wreq-js`.
 * Shared between REST requests and Gateway / RemoteAuth / Go Live WebSockets so
 * Cloudflare & Discord cookies and TLS fingerprints stay consistent across the session.
 * @private
 */
class UserSessionTransport {
  constructor({ browser = 'chrome', os = 'macos' } = {}) {
    this.browser = browser;
    this.os = os;
    this.cookieJar = new CookieJar();
    this._session = null;
    this._sessionPromise = null;
    this._generation = 0;
  }

  async _getSession() {
    if (this._session && !this._session.closed) return this._session;
    if (!this._sessionPromise) {
      const generation = this._generation;
      this._sessionPromise = createSession({ browser: this.browser, os: this.os }).then(
        session => {
          if (this._generation !== generation) {
            session.close().catch(() => {});
            return this._getSession();
          }
          this._session = session;
          this._sessionPromise = null;
          return session;
        },
        error => {
          if (this._generation === generation) this._sessionPromise = null;
          throw error;
        },
      );
    }
    return this._sessionPromise;
  }

  /**
   * Executes a `@discordjs/rest`-compatible request over the wreq-js Chrome session.
   * @param {string} url Request URL
   * @param {Object} [init={}] Request options
   * @returns {Promise<Object>} ResponseLike expected by `@discordjs/rest`
   */
  async makeRequest(url, init = {}) {
    const session = await this._getSession();
    const headers = normalizeHeaders(init.headers);
    const res = await session.fetch(url, {
      method: init.method ?? 'GET',
      headers,
      body: init.body ?? null,
      signal: init.signal ?? null,
      disableDefaultHeaders: true,
    });
    const responseHeaders = toResponseHeaders(res.headers);
    this.cookieJar.capture(responseHeaders);
    return {
      body: res.body,
      arrayBuffer: () => res.arrayBuffer(),
      json: () => res.json(),
      text: () => res.text(),
      get bodyUsed() {
        return res.bodyUsed;
      },
      headers: responseHeaders,
      status: res.status,
      statusText: res.statusText || STATUS_CODES[res.status] || '',
      ok: res.ok,
    };
  }

  /**
   * Opens an awaited wreq-js WebSocket sharing this session's TLS profile and cookie jar.
   * @param {string} url WebSocket URL
   * @param {Object<string, string>} [headers] Handshake headers
   * @param {'arraybuffer'|'nodebuffer'|'blob'} [binaryType='arraybuffer'] Binary payload mode
   * @returns {Promise<Object>}
   */
  async openWebSocket(url, headers = {}, binaryType = 'arraybuffer') {
    const session = await this._getSession();
    return session.websocket(url, {
      headers,
      binaryType,
      maxMessageSize: MAX_WS_MESSAGE_BYTES,
      maxFrameSize: MAX_WS_MESSAGE_BYTES,
    });
  }

  /**
   * Creates a synchronous WHATWG WebSocket adapter backed by this session.
   * @param {string} url WebSocket URL
   * @param {Object<string, string>} [headers] Handshake headers
   * @returns {SessionWebSocketAdapter}
   */
  createWebSocket(url, headers = {}) {
    return new SessionWebSocketAdapter(this, url, headers);
  }

  /**
   * Drops the native session and all stored cookies (called on destroy or account switch).
   */
  reset() {
    this._generation++;
    this.cookieJar.clear();
    const session = this._session;
    this._session = null;
    this._sessionPromise = null;
    if (session && !session.closed) {
      session.close().catch(() => {});
    }
  }
}

let wsHookInstalled = false;

/**
 * Wraps the `ws` package's `WebSocket` export before `@discordjs/ws` captures it, so user shards
 * connect through their client's Chrome TLS + cookie-jar session while bot shards and unrelated
 * `ws` callers remain untouched.
 * @private
 */
function installGatewayWebSocketHook() {
  if (wsHookInstalled) return;
  wsHookInstalled = true;
  let wsModule;
  try {
    const wsPkg = require.resolve('ws', { paths: [require.resolve('@discordjs/ws')] });
    wsModule = require(wsPkg);
  } catch {
    return;
  }
  const OriginalWebSocket = wsModule.WebSocket ?? wsModule;
  function GatewayWebSocket(url, protocols, options) {
    const client = connectingClientStore.getStore();
    if (client && typeof client._createGatewayWebSocket === 'function') {
      return client._createGatewayWebSocket(url, options);
    }
    return new OriginalWebSocket(url, protocols, options);
  }
  Object.setPrototypeOf(GatewayWebSocket, OriginalWebSocket);
  GatewayWebSocket.prototype = OriginalWebSocket.prototype;
  wsModule.WebSocket = GatewayWebSocket;
}

module.exports = {
  CookieJar,
  SessionWebSocketAdapter,
  UserSessionTransport,
  connectingClientStore,
  installGatewayWebSocketHook,
  isNativeWebSocket,
  MAX_WS_MESSAGE_BYTES,
};
