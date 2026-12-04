'use strict';

// Must run before `@discordjs/ws` is loaded so user shards open sockets through the Chrome TLS + cookie session.
require('../../util/UserTransport').installGatewayWebSocketHook();

const EventEmitter = require('node:events');
const process = require('node:process');
const { setImmediate, clearTimeout } = require('node:timers');
const { Collection } = require('@discordjs/collection');
const {
  WebSocketManager: WSWebSocketManager,
  WebSocketShardEvents: WSWebSocketShardEvents,
  CompressionMethod,
  CloseCodes,
} = require('@discordjs/ws');
const { GatewayCloseCodes, GatewayDispatchEvents } = require('discord-api-types/v10');
const WebSocketShard = require('./WebSocketShard');
const { patchUserIdentify, registerUserClient, TOO_MANY_SESSIONS_CLOSE_CODE } = require('./userIdentify');
const PacketHandlers = require('./handlers');
const { DiscordjsError, ErrorCodes } = require('../../errors');
const Events = require('../../util/Events');
const Status = require('../../util/Status');
const WebSocketShardEvents = require('../../util/WebSocketShardEvents');

let zlib;
let deprecationEmitted = false;

try {
  zlib = require('zlib-sync');
} catch {}

const BeforeReadyWhitelist = [
  GatewayDispatchEvents.Ready,
  GatewayDispatchEvents.Resumed,
  GatewayDispatchEvents.GuildCreate,
  GatewayDispatchEvents.GuildDelete,
  GatewayDispatchEvents.GuildMembersChunk,
  GatewayDispatchEvents.GuildMemberAdd,
  GatewayDispatchEvents.GuildMemberRemove,
];

const WaitingForGuildEvents = [GatewayDispatchEvents.GuildCreate, GatewayDispatchEvents.GuildDelete];

const UNRECOVERABLE_CLOSE_CODES = [
  GatewayCloseCodes.AuthenticationFailed,
  GatewayCloseCodes.InvalidShard,
  GatewayCloseCodes.ShardingRequired,
  GatewayCloseCodes.InvalidAPIVersion,
  GatewayCloseCodes.InvalidIntents,
  GatewayCloseCodes.DisallowedIntents,
  TOO_MANY_SESSIONS_CLOSE_CODE,
];

// The web client connects straight to this address and never calls the bot-only GET /gateway/bot, so neither do we.
// This is the shape @discordjs/ws expects from that endpoint: one session, available to start.
const GATEWAY_INFORMATION = {
  url: 'wss://gateway.discord.gg',
  shards: 1,
  session_start_limit: { total: 1, remaining: 1, reset_after: 0, max_concurrency: 1 },
};

const reasonIsDeprecated = 'the reason property is deprecated, use the code property to determine the reason';

/**
 * The WebSocket manager for this client.
 * <info>This class forwards raw dispatch events,
 * read more about it here {@link https://discord.com/developers/docs/topics/gateway}</info>
 * @extends {EventEmitter}
 */
class WebSocketManager extends EventEmitter {
  constructor(client) {
    super();

    /**
     * The client that instantiated this WebSocketManager
     * @type {Client}
     * @readonly
     * @name WebSocketManager#client
     */
    Object.defineProperty(this, 'client', { value: client });

    /**
     * The gateway this manager uses
     * @type {?string}
     */
    this.gateway = null;

    /**
     * A collection of all shards this manager handles
     * @type {Collection<number, WebSocketShard>}
     */
    this.shards = new Collection();

    /**
     * An array of queued events before this WebSocketManager became ready
     * @type {Object[]}
     * @private
     * @name WebSocketManager#packetQueue
     */
    Object.defineProperty(this, 'packetQueue', { value: [] });
    Object.defineProperty(this, '_packetQueueIndex', { value: 0, writable: true });
    Object.defineProperty(this, '_drainingPacketQueue', { value: false, writable: true });
    Object.defineProperty(this, '_destroying', { value: null, writable: true });
    Object.defineProperty(this, '_cancelConnect', { value: null, writable: true });

    /**
     * The current status of this WebSocketManager
     * @type {Status}
     */
    this.status = Status.Idle;

    /**
     * If this manager was destroyed. It will prevent shards from reconnecting
     * @type {boolean}
     * @private
     */
    this.destroyed = false;

    /**
     * The internal WebSocketManager from `@discordjs/ws`.
     * @type {WSWebSocketManager}
     * @private
     */
    this._ws = null;
  }

  /**
   * The average ping of all WebSocketShards
   * @type {number}
   * @readonly
   */
  get ping() {
    const sum = this.shards.reduce((a, b) => a + b.ping, 0);
    return sum / this.shards.size;
  }

  /**
   * Emits a debug message.
   * @param {string[]} messages The debug message
   * @param {?number} [shardId] The id of the shard that emitted this message, if any
   * @private
   */
  debug(messages, shardId) {
    this.client.emit(
      Events.Debug,
      `[WS => ${typeof shardId === 'number' ? `Shard ${shardId}` : 'Manager'}] ${messages.join('\n\t')}`,
    );
  }

  /**
   * Connects this manager to the gateway.
   * @private
   */
  async connect() {
    if (this._destroying) await this._destroying;
    if (this._cancelConnect) {
      this._cancelConnect(new Error('Superseded by a new WebSocket connection attempt.'));
      this._cancelConnect = null;
    }
    const invalidToken = new DiscordjsError(ErrorCodes.TokenInvalid);
    const { ws } = this.client.options;
    if (this._ws) {
      this.client.voice.destroy();
      await this.destroy();
      this.client._clearAccountState();
    }
    // A previous destroy() must not leave this new session marked as destroyed
    this.destroyed = false;
    const presence = this.client._resolveIdentifyPresence();
    const wsOptions = {
      // User accounts send no intents (undefined is dropped from the IDENTIFY by JSON.stringify).
      intents: undefined,
      rest: this.client.rest,
      largeThreshold: ws.large_threshold,
      version: ws.version,
      // A user account has one gateway session; a second "shard" would be a duplicate session getting every event.
      shardIds: [0],
      shardCount: 1,
      initialPresence: presence,
      retrieveSessionInfo: shardId => this.shards.get(shardId).sessionInfo,
      updateSessionInfo: (shardId, sessionInfo) => {
        this.shards.get(shardId).sessionInfo = sessionInfo;
      },
      // A user READY lists every guild, channel and role (often megabytes), and the web client always compresses:
      // fall back to node:zlib when the optional native zlib-sync is not installed.
      compression: zlib ? CompressionMethod.ZlibSync : CompressionMethod.ZlibNative,
    };
    // Spoof the web-client IDENTIFY (properties here, capabilities/client_state via the shard-send patch).
    wsOptions.identifyProperties = this.client._userProperties.superProperties;
    patchUserIdentify();
    registerUserClient(wsOptions.identifyProperties, this.client);
    const internalWs = new WSWebSocketManager(wsOptions);
    this._ws = internalWs;
    // setToken keeps the token in a private field instead of the inspectable options object
    internalWs.setToken(this.client.token);
    // Every gateway lookup in @discordjs/ws (connect, shard URL, identify throttle) goes through this method.
    internalWs.fetchGatewayInformation = async () => GATEWAY_INFORMATION;
    this.attachEvents();

    this.gateway = `${GATEWAY_INFORMATION.url}/`;
    this.totalShards = 1;
    let shard = this.shards.get(0);
    if (!shard) {
      shard = new WebSocketShard(this, 0);
      this.shards.set(0, shard);

      shard.on(WebSocketShardEvents.AllReady, unavailableGuilds => {
        /**
         * Emitted when a shard turns ready.
         * @event Client#shardReady
         * @param {number} id The shard id that turned ready
         * @param {?Set<Snowflake>} unavailableGuilds Set of unavailable guild ids, if any
         */
        this.client.emit(Events.ShardReady, shard.id, unavailableGuilds);

        this.checkShardsReady();
      });
    }
    shard.status = Status.Connecting;

    let cancelConnect;
    const aborted = new Promise((_, reject) => {
      cancelConnect = reject;
    });
    this._cancelConnect = cancelConnect;
    try {
      const connecting = internalWs.connect().catch(error => {
        // With no /gateway/bot request to reject it early, a bad token surfaces as the gateway closing with 4004.
        throw error.message === 'Authentication failed' ? invalidToken : error;
      });
      // Silence late rejection from internalWs.connect() if destroy() cancelled the wait first.
      connecting.catch(() => {});
      await Promise.race([connecting, aborted]);
    } finally {
      if (this._cancelConnect === cancelConnect) this._cancelConnect = null;
    }
  }

  /**
   * Attaches event handlers to the internal WebSocketShardManager from `@discordjs/ws`.
   * @private
   */
  attachEvents() {
    const ws = this._ws;
    const isStale = () => this.destroyed || this._ws !== ws;

    ws.on(WSWebSocketShardEvents.Debug, (message, shardId) => {
      if (isStale()) return;
      this.debug([message], shardId);
    });
    ws.on(WSWebSocketShardEvents.Dispatch, (data, shardId) => {
      if (isStale()) return;
      this.client.emit(Events.Raw, data, shardId);
      this.emit(data.t, data.d, shardId);
      const shard = this.shards.get(shardId);
      if (!shard) return;
      this.handlePacket(data, shard);
      if (shard.status === Status.WaitingForGuilds && WaitingForGuildEvents.includes(data.t)) {
        shard.gotGuild(data.d.id);
      }
    });

    ws.on(WSWebSocketShardEvents.Ready, (data, shardId) => {
      if (isStale()) return;
      this.shards.get(shardId)?.onReadyPacket(data);
    });

    ws.on(WSWebSocketShardEvents.Closed, (code, shardId) => {
      if (isStale()) return;
      const shard = this.shards.get(shardId);
      if (!shard) return;
      if (shard.readyTimeout) {
        clearTimeout(shard.readyTimeout);
        shard.readyTimeout = null;
      }
      shard.emit(WebSocketShardEvents.Close, { code, reason: reasonIsDeprecated, wasClean: true });
      if (UNRECOVERABLE_CLOSE_CODES.includes(code)) {
        shard.status = Status.Disconnected;
        this.status = Status.Disconnected;
        this.client.calls.clear();
        /**
         * Emitted when a shard's WebSocket disconnects and will no longer reconnect.
         * @event Client#shardDisconnect
         * @param {CloseEvent} event The WebSocket close event
         * @param {number} id The shard id that disconnected
         */
        this.client.emit(Events.ShardDisconnect, { code, reason: reasonIsDeprecated, wasClean: true }, shardId);
        const closeName =
          GatewayCloseCodes[code] ??
          CloseCodes[code] ??
          (code === TOO_MANY_SESSIONS_CLOSE_CODE ? 'TooManySessions' : 'Unknown');
        this.debug([`Shard not recoverable: ${code} (${closeName})`], shardId);
        return;
      }

      shard.status = Status.Connecting;
      /**
       * Emitted when a shard is attempting to reconnect or re-identify.
       * @event Client#shardReconnecting
       * @param {number} id The shard id that is attempting to reconnect
       */
      this.client.emit(Events.ShardReconnecting, shardId);
    });
    ws.on(WSWebSocketShardEvents.Hello, shardId => {
      if (isStale()) return;
      const shard = this.shards.get(shardId);
      if (!shard) return;
      if (shard.sessionInfo) {
        shard.closeSequence = shard.sessionInfo.sequence;
        shard.status = Status.Resuming;
      } else {
        shard.status = Status.Identifying;
      }
    });

    ws.on(WSWebSocketShardEvents.Resumed, shardId => {
      if (isStale()) return;
      const shard = this.shards.get(shardId);
      if (!shard) return;
      shard.status = Status.Ready;
      /**
       * Emitted when the shard resumes successfully
       * @event WebSocketShard#resumed
       */
      shard.emit(WebSocketShardEvents.Resumed);
    });

    ws.on(WSWebSocketShardEvents.HeartbeatComplete, ({ heartbeatAt, latency }, shardId) => {
      if (isStale()) return;
      this.debug([`Heartbeat acknowledged, latency of ${latency}ms.`], shardId);
      const shard = this.shards.get(shardId);
      if (!shard) return;
      shard.lastPingTimestamp = heartbeatAt;
      shard.ping = latency;
    });

    const onError = (error, shardId) => {
      if (isStale()) return;
      /**
       * Emitted whenever a shard's WebSocket encounters a connection error.
       * @event Client#shardError
       * @param {Error} error The encountered error
       * @param {number} shardId The shard that encountered this error
       */
      this.client.emit(Events.ShardError, error, shardId);
    };
    ws.on(WSWebSocketShardEvents.Error, onError);
    // @discordjs/ws v2 reports WebSocket connection errors as SocketError instead of Error
    ws.on(WSWebSocketShardEvents.SocketError, onError);
  }

  /**
   * Broadcasts a packet to every shard this manager handles.
   * @param {Object} packet The packet to send
   * @private
   */
  broadcast(packet) {
    if (!this._ws) return;
    for (const shardId of this.shards.keys()) {
      Promise.resolve(this._ws.send(shardId, packet)).catch(error => {
        if (!this.destroyed) this.client.emit(Events.ShardError, error, shardId);
      });
    }
  }

  /**
   * Destroys this manager and all its shards.
   * @private
   */
  async destroy() {
    if (this._destroying) return this._destroying;
    if (this.destroyed && !this._ws && !this._cancelConnect) return undefined;
    // TODO: Make a util for getting a stack
    this.debug([Object.assign(new Error(), { name: 'Manager was destroyed:' }).stack]);
    this.destroyed = true;
    const cancel = this._cancelConnect;
    this._cancelConnect = null;
    cancel?.(new Error('WebSocketManager was destroyed while connecting.'));
    const ws = this._ws;
    this._ws = null;
    ws?.removeAllListeners();
    const cleanup = (async () => {
      try {
        await ws?.destroy({ code: CloseCodes.Normal, reason: 'Manager was destroyed' });
      } finally {
        // Release the gateway manager, token, and stale session state so a later login() starts cleanly
        this.status = Status.Idle;
        this.packetQueue.length = 0;
        this._packetQueueIndex = 0;
        this._drainingPacketQueue = false;
        for (const shard of this.shards.values()) {
          if (shard.readyTimeout) {
            clearTimeout(shard.readyTimeout);
            shard.readyTimeout = null;
          }
          shard.sessionInfo = null;
          shard.expectedGuilds = null;
          shard.closeSequence = 0;
          shard.ping = -1;
          shard.lastPingTimestamp = -1;
          shard.status = Status.Disconnected;
        }
        if (this._destroying === cleanup) this._destroying = null;
      }
    })();
    this._destroying = cleanup;
    return cleanup;
  }

  /**
   * Processes a packet and queues it if this WebSocketManager is not ready.
   * @param {Object} [packet] The packet to be handled
   * @param {WebSocketShard} [shard] The shard that will handle this packet
   * @returns {boolean}
   * @private
   */
  handlePacket(packet, shard) {
    if (packet && this.status !== Status.Ready) {
      if (!BeforeReadyWhitelist.includes(packet.t)) {
        this.packetQueue.push({ packet, shard });
        return false;
      }
      if (PacketHandlers[packet.t]) {
        PacketHandlers[packet.t](this.client, packet, shard);
      }
      return true;
    }

    const hasQueued = this._packetQueueIndex < this.packetQueue.length;
    if (hasQueued || this._drainingPacketQueue) {
      if (packet) {
        this.packetQueue.push({ packet, shard });
      }
      if (!this._drainingPacketQueue && this._packetQueueIndex < this.packetQueue.length) {
        this._drainingPacketQueue = true;
        setImmediate(() => this._drainPacketQueue());
      }
      return !packet;
    }

    if (packet && PacketHandlers[packet.t]) {
      PacketHandlers[packet.t](this.client, packet, shard);
    }

    return true;
  }

  /**
   * Drains queued gateway packets in FIFO order in bounded batches once the manager is ready.
   * @private
   */
  _drainPacketQueue() {
    if (this.destroyed || this.status !== Status.Ready || this._packetQueueIndex >= this.packetQueue.length) {
      if (this._packetQueueIndex >= this.packetQueue.length) {
        this.packetQueue.length = 0;
        this._packetQueueIndex = 0;
      }
      this._drainingPacketQueue = false;
      return;
    }

    const deadline = Date.now() + 8;
    let processed = 0;
    try {
      while (
        this._packetQueueIndex < this.packetQueue.length &&
        !this.destroyed &&
        this.status === Status.Ready &&
        processed < 64
      ) {
        const item = this.packetQueue[this._packetQueueIndex++];
        processed++;
        if (PacketHandlers[item.packet.t]) {
          PacketHandlers[item.packet.t](this.client, item.packet, item.shard);
        }
        if (Date.now() >= deadline) break;
      }
    } finally {
      if (this._packetQueueIndex >= this.packetQueue.length) {
        this.packetQueue.length = 0;
        this._packetQueueIndex = 0;
        this._drainingPacketQueue = false;
      } else if (!this.destroyed && this.status === Status.Ready) {
        setImmediate(() => this._drainPacketQueue());
      } else {
        this._drainingPacketQueue = false;
      }
    }
  }

  /**
   * Checks whether the client is ready to be marked as ready.
   * @private
   */
  checkShardsReady() {
    if (this.status === Status.Ready) return;
    if (this.shards.size !== this.totalShards || this.shards.some(shard => shard.status !== Status.Ready)) {
      return;
    }

    this.triggerClientReady();
  }

  /**
   * Causes the client to be marked as ready and emits the ready event.
   * @private
   */
  triggerClientReady() {
    this.status = Status.Ready;

    this.client.readyTimestamp = Date.now();

    /**
     * Emitted when the client becomes ready to start working.
     * @event Client#ready
     * @deprecated Use {@link Client#event:clientReady} instead.
     * @param {Client} client The client
     */
    if (this.client.emit('ready', this.client) && !deprecationEmitted) {
      deprecationEmitted = true;

      process.emitWarning(
        'The ready event has been renamed to clientReady to distinguish it from the gateway READY event and will only emit under that name in v15. Please use clientReady instead.',
        'DeprecationWarning',
      );
    }

    /**
     * Emitted when the client becomes ready to start working.
     * @event Client#clientReady
     * @param {Client} client The client
     */
    this.client.emit(Events.ClientReady, this.client);

    this.handlePacket();
  }
}

module.exports = WebSocketManager;
