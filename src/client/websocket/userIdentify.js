'use strict';

// Must run before `@discordjs/ws` is loaded so user shards open sockets through the Chrome TLS + cookie session.
const { connectingClientStore, installGatewayWebSocketHook } = require('../../util/UserTransport');
installGatewayWebSocketHook();

const { GatewayOpcodes } = require('discord-api-types/v10');
const { WebSocketShard, WebSocketShardEvents } = require('@discordjs/ws');
const { applyUserIdentify } = require('../../util/UserProperties');

// User-account gateway close code for exceeding the concurrent session limit; @discordjs/ws does not list it.
const TOO_MANY_SESSIONS_CLOSE_CODE = 4015;
const QOS_HEARTBEAT_OPCODE = 40;
const QOS_HEARTBEAT_VERSION = 27;
const UPDATE_TIME_SPENT_OPCODE = 41;
const TIME_SPENT_INTERVAL_MS = 30 * 60_000;

function isUserShard(options) {
  return options?.intents === undefined && Boolean(options?.identifyProperties);
}

let patched = false;
const userClients = new WeakMap();
const shardTimeSpentAt = new WeakMap();

/**
 * Associates a user shard's `identifyProperties` object with its owning `Client` so rotated tokens,
 * live client properties, session cookies, QoS heartbeats, and `installation_id` stay synced on the gateway.
 * @param {Object} identifyProperties The per-client `superProperties` object passed to @discordjs/ws
 * @param {Client} client The owning client
 * @returns {void}
 * @private
 */
function registerUserClient(identifyProperties, client) {
  userClients.set(identifyProperties, client);
}

/**
 * Patches @discordjs/ws so user-account shards:
 * - connect via the client's Chrome TLS + browser-header + cookie-jar session;
 * - send official web-client IDENTIFY (`capabilities`, `client_state`, gateway properties, no `shard`);
 * - use the latest rotated token on IDENTIFY and RESUME;
 * - send user QoS Heartbeats (op 40) instead of bot Heartbeats (op 1), and emit op 41 + rotate
 *   `client_heartbeat_session_id` every 30 minutes;
 * - stop auto-reconnecting on user close code 4015 (Too Many Sessions).
 * Bot shards in the same process are untouched.
 * @returns {void}
 * @private
 */
function patchUserIdentify() {
  if (patched) return;
  patched = true;

  const originalInternalConnect = WebSocketShard.prototype.internalConnect;
  WebSocketShard.prototype.internalConnect = function internalConnect() {
    const options = this.strategy?.options;
    const client = isUserShard(options) ? userClients.get(options.identifyProperties) : null;
    if (client) {
      return connectingClientStore.run(client, () => originalInternalConnect.call(this));
    }
    return originalInternalConnect.call(this);
  };

  const originalSend = WebSocketShard.prototype.send;
  WebSocketShard.prototype.send = function send(payload) {
    const options = this.strategy?.options;
    if (isUserShard(options) && payload) {
      const client = userClients.get(options.identifyProperties);

      if (payload.op === GatewayOpcodes.Heartbeat) {
        if (!this.connection) {
          return Promise.reject(new Error("WebSocketShard wasn't connected"));
        }
        const now = Date.now();
        const lastTimeSpent = shardTimeSpentAt.get(this) ?? now;
        if (!shardTimeSpentAt.has(this)) {
          shardTimeSpentAt.set(this, now);
        } else if (now - lastTimeSpent >= TIME_SPENT_INTERVAL_MS && client?._userProperties) {
          shardTimeSpentAt.set(this, now);
          const props = client._userProperties.superProperties;
          this.connection.send(
            JSON.stringify({
              op: UPDATE_TIME_SPENT_OPCODE,
              d: {
                initialization_timestamp: client._userProperties.initializationTimestamp,
                session_id: props.client_heartbeat_session_id,
                client_launch_id: props.client_launch_id,
              },
            }),
          );
          client._updateUserProperties?.({ rotateHeartbeatSession: true });
        }

        const reasons = ['foregrounded'];
        if (client?.voice?.adapters?.size) reasons.push('rtc_connected');
        this.connection.send(
          JSON.stringify({
            op: QOS_HEARTBEAT_OPCODE,
            d: {
              qos: { ver: QOS_HEARTBEAT_VERSION, active: true, reasons },
              seq: payload.d ?? null,
            },
          }),
        );
        return Promise.resolve();
      }

      if (payload.d) {
        if (payload.op === GatewayOpcodes.Identify) {
          if (client?._userProperties?.superProperties) {
            payload.d.properties = client._userProperties.superProperties;
          }
          applyUserIdentify(payload.d, { installationId: client?._installationId });
          if (client?.token) payload.d.token = client.token;
          shardTimeSpentAt.set(this, Date.now());
        } else if (payload.op === GatewayOpcodes.Resume && client?.token) {
          payload.d.token = client.token;
        }
      }
    }
    return originalSend.call(this, payload);
  };

  const originalOnClose = WebSocketShard.prototype.onClose;
  WebSocketShard.prototype.onClose = function onClose(code) {
    shardTimeSpentAt.delete(this);
    if (code === TOO_MANY_SESSIONS_CLOSE_CODE && isUserShard(this.strategy?.options)) {
      this.emit(WebSocketShardEvents.Closed, code);
      this.emit(WebSocketShardEvents.Error, new Error('Too many sessions'));
      return this.destroy({ code });
    }
    return originalOnClose.call(this, code);
  };
}

module.exports = {
  patchUserIdentify,
  registerUserClient,
  TOO_MANY_SESSIONS_CLOSE_CODE,
  QOS_HEARTBEAT_OPCODE,
  QOS_HEARTBEAT_VERSION,
  UPDATE_TIME_SPENT_OPCODE,
  TIME_SPENT_INTERVAL_MS,
};
