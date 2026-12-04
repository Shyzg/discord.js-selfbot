'use strict';

const { Collection } = require('@discordjs/collection');
const { ChannelType, PermissionFlagsBits } = require('discord-api-types/v10');
const timers = require('node:timers');
const BaseManager = require('./BaseManager');
const { DEFAULT_VIEWER_CODECS, VideoCodecs } = require('../client/voice/media/Codecs');
const { loadDavey } = require('../client/voice/media/Dave');
const { MediaConnection } = require('../client/voice/media/MediaConnection');
const { StreamBroadcast } = require('../client/voice/media/StreamBroadcast');
const { StreamViewer } = require('../client/voice/media/StreamViewer');
const { DiscordjsError, DiscordjsTypeError, ErrorCodes } = require('../errors');
const { GoLiveStream } = require('../structures/GoLiveStream');
const { VoiceBasedChannelTypes } = require('../util/Constants');
const Events = require('../util/Events');

const REQUEST_TIMEOUT = 15_000;
const CLOSE_TIMEOUT = 5_000;
const StreamOpcodes = { Create: 18, Delete: 19, Watch: 20 };
const isPositive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;

/**
 * Manages Go Live streams (user accounts only): the streams this session created or watches, going live, and
 * watching.
 * <info>Go Live needs a voice connection in the channel first (with `@discordjs/voice`, see
 * {@link Guild#voiceAdapterCreator}) and the `@snazzah/davey` package for end-to-end encryption. Supports H264,
 * H265, VP8, VP9, AV1 video, simulcast layers, and Ogg Opus stream audio.</info>
 * @extends {BaseManager}
 */
class StreamManager extends BaseManager {
  constructor(client) {
    super(client);

    /**
     * The streams this session created or watches, keyed by stream key
     * @type {Collection<string, GoLiveStream>}
     */
    this.cache = new Collection();

    /**
     * Requests waiting for their stream to open, keyed by stream key
     * @type {Map<string, Object>}
     * @private
     */
    this._pending = new Map();

    /**
     * Streams whose local delete (op 19) has not been acknowledged by STREAM_DELETE yet, keyed by stream key
     * @type {Map<string, Object>}
     * @private
     */
    this._closing = new Map();

    /**
     * Open broadcasts and viewers, keyed by stream key
     * @type {Map<string, StreamSession>}
     * @private
     */
    this._sessions = new Map();

    client.on(Events.ShardDisconnect, () => this._clear('shard_disconnected'));
  }

  /**
   * Options for going live.
   * @typedef {Object} GoLiveOptions
   * @property {number} [width=1280] The width of the video
   * @property {number} [height=720] The height of the video
   * @property {number} [fps=30] The frame rate of the video. An H264 or H265 byte stream is sent at this rate; an IVF
   * input or timed frames keep their own pace, and `fps` is only the rate viewers are told to expect
   * @property {number} [maxBitrate=2500000] The highest bitrate of the video, in bits per second
   * @property {string} [codec='H264'] The codec of the input: `H264`, `H265`, `VP8`, `VP9` or `AV1`
   * @property {StreamLayerOptions[]} [layers=[]] Lower layers to send next to the main one (simulcast), each from an
   * input of its own given to {@link StreamBroadcast#play}
   * @property {?string} [preferredRegion=null] The voice region to prefer for the stream
   */

  /**
   * A lower layer of a broadcast's video.
   * @typedef {Object} StreamLayerOptions
   * @property {number} width The width of the layer's video
   * @property {number} height The height of the layer's video
   * @property {number} [quality=50] The layer's quality, from 1 to 99 and different for each layer; viewers ask for
   * layers by quality, the main one being 100
   * @property {number} [maxBitrate] The highest bitrate of the layer, in bits per second (by default the main layer's,
   * in proportion to the pixels)
   */

  /**
   * Goes live in a guild voice channel, or in a DM or group DM call, the client user is connected to. Play video on
   * the returned broadcast.
   * @param {GuildVoiceChannelResolvable|DMChannel|PartialGroupDMChannel|Snowflake} channel The voice channel or call
   * @param {GoLiveOptions} [options={}] The video options
   * @returns {Promise<StreamBroadcast>}
   * @example
   * const connection = joinVoiceChannel({ channelId, guildId, adapterCreator: guild.voiceAdapterCreator });
   * await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
   * const broadcast = await client.streams.goLive(channelId, { width: 1280, height: 720, fps: 30 });
   * await broadcast.play(ffmpeg.stdout);
   * broadcast.end();
   */
  async goLive(
    channel,
    {
      width = 1280,
      height = 720,
      fps = 30,
      maxBitrate = 2_500_000,
      codec = 'H264',
      layers = [],
      preferredRegion = null,
    } = {},
  ) {
    if (!Object.hasOwn(VideoCodecs, codec)) {
      throw new DiscordjsTypeError(
        ErrorCodes.InvalidType,
        'codec',
        'video codec streams support (H264, H265, VP8, VP9 or AV1)',
      );
    }
    for (const [name, value] of [
      ['width', width],
      ['height', height],
      ['fps', fps],
      ['maxBitrate', maxBitrate],
    ]) {
      if (!isPositive(value)) throw new DiscordjsTypeError(ErrorCodes.InvalidType, name, 'positive number');
    }
    const lower = Array.isArray(layers)
      ? layers.map(layer => ({
          width: layer?.width,
          height: layer?.height,
          quality: layer?.quality ?? 50,
          maxBitrate: layer?.maxBitrate ?? Math.round((maxBitrate * layer?.width * layer?.height) / (width * height)),
        }))
      : null;
    const qualities = lower?.map(layer => layer.quality) ?? [];
    if (
      !lower ||
      lower.some(layer => !(isPositive(layer.width) && isPositive(layer.height) && isPositive(layer.maxBitrate))) ||
      qualities.some(quality => !Number.isInteger(quality) || quality < 1 || quality > 99) ||
      new Set(qualities).size !== qualities.length
    ) {
      throw new DiscordjsTypeError(
        ErrorCodes.InvalidType,
        'layers',
        'list of { width, height, quality, maxBitrate } layers, each with its own quality from 1 to 99',
      );
    }
    const target = this._voiceConnection(channel);
    if (target.type === 'guild') {
      const permissions = target.channel.permissionsFor(this.client.user);
      if (permissions && !permissions.has(PermissionFlagsBits.Stream)) {
        throw new DiscordjsError(ErrorCodes.StreamMissingPermission);
      }
    }
    const davey = this._loadDavey();
    const key = GoLiveStream.formatKey({
      type: target.type,
      guildId: target.guild?.id ?? null,
      channelId: target.channel.id,
      ownerId: this.client.user.id,
    });
    const session = await this._request(
      target.guild,
      key,
      {
        op: StreamOpcodes.Create,
        d: {
          type: target.type,
          guild_id: target.guild?.id ?? null,
          channel_id: target.channel.id,
          preferred_region: preferredRegion,
        },
      },
      created =>
        new StreamBroadcast(this, {
          key,
          guild: target.guild,
          channelId: target.channel.id,
          rtcServerId: created.rtc_server_id,
          sessionId: target.sessionId,
          davey,
          video: { width, height, fps, maxBitrate, codec, layers: lower },
        }),
    );
    return this._open(session);
  }

  /**
   * Options for watching a stream.
   * @typedef {Object} WatchOptions
   * @property {string[]} [codecs=['H264', 'VP8', 'VP9', 'H265', 'AV1']] The video codecs to accept, most wanted first
   * @property {number} [quality=100] When the owner sends several layers, the one to take: the best at or below this
   * quality, else the lowest
   */

  /**
   * Watches another user's Go Live stream in a guild voice channel, or in a DM or group DM call, the client user is
   * connected to. Its frames arrive as `frame` events on the returned viewer.
   * @param {GoLiveStream|VoiceState|CallVoiceState|string} stream The stream, the streaming user's voice state, or the
   * stream key
   * @param {WatchOptions} [options={}] The watch options
   * @returns {Promise<StreamViewer>}
   * @example
   * const viewer = await client.streams.watch(member.voice);
   * viewer.createVideoStream().pipe(ffplay.stdin);
   */
  async watch(stream, { codecs = DEFAULT_VIEWER_CODECS, quality = 100 } = {}) {
    if (!Number.isInteger(quality) || quality < 1 || quality > 100) {
      throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'quality', 'whole number from 1 to 100');
    }
    if (!Array.isArray(codecs) || !codecs.length || codecs.some(name => !Object.hasOwn(VideoCodecs, name))) {
      throw new DiscordjsTypeError(
        ErrorCodes.InvalidType,
        'codecs',
        'list of video codecs streams support (H264, H265, VP8, VP9 or AV1)',
      );
    }
    const key = this._resolveKey(stream);
    const parts = GoLiveStream.parseKey(key);
    if (parts.type === 'test') throw new DiscordjsError(ErrorCodes.StreamTypeUnsupported, parts.type);
    if (parts.ownerId === this.client.user.id) throw new DiscordjsError(ErrorCodes.StreamWatchOwn);
    const target = this._voiceConnection(parts.channelId);
    const davey = this._loadDavey();
    const session = await this._request(
      target.guild,
      key,
      {
        op: StreamOpcodes.Watch,
        d: { stream_key: key },
      },
      created =>
        new StreamViewer(this, {
          key,
          guild: target.guild,
          channelId: target.channel.id,
          rtcServerId: created.rtc_server_id,
          sessionId: target.sessionId,
          davey,
          codecs: [...new Set(codecs)],
          quality,
        }),
    );
    return this._open(session);
  }

  /**
   * Fetches the URL of a stream's preview image. Needs the Connect permission in the stream's channel.
   * @param {GoLiveStream|VoiceState|string} stream The stream, the streaming member's voice state, or the stream key
   * @returns {Promise<string>}
   */
  async fetchPreview(stream) {
    const key = this._resolveKey(stream);
    const parts = GoLiveStream.parseKey(key);
    if (parts.type === 'test') throw new DiscordjsError(ErrorCodes.StreamTypeUnsupported, parts.type);
    const { url } = await this.client.rest.get(`/streams/${key}/preview`);
    return url;
  }

  _resolveKey(stream) {
    if (typeof stream === 'string') return stream;
    if (stream instanceof GoLiveStream) return stream.key;
    const key = stream?.streamKey;
    if (!key) {
      throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'stream', 'GoLiveStream, a streaming voice state or a key');
    }
    return key;
  }

  /**
   * Finds where the client user's voice is: a guild voice channel, or a DM or group DM call.
   * @param {GuildVoiceChannelResolvable|DMChannel|PartialGroupDMChannel|Snowflake} channel The channel
   * @returns {{ channel: Channel, guild: ?Guild, sessionId: string, type: string }}
   * @private
   */
  _voiceConnection(channel) {
    const resolved = this.client.channels.resolve(channel);
    if (VoiceBasedChannelTypes.includes(resolved?.type) && resolved.guild) {
      const state = resolved.guild.voiceStates.cache.get(this.client.user.id);
      if (state?.channelId !== resolved.id || !state.sessionId) {
        throw new DiscordjsError(ErrorCodes.StreamNotInVoiceChannel);
      }
      return { channel: resolved, guild: resolved.guild, sessionId: state.sessionId, type: 'guild' };
    }
    if (resolved?.type === ChannelType.DM || resolved?.type === ChannelType.GroupDM) {
      const state = this.client.calls.get(resolved.id)?.voiceStates.get(this.client.user.id);
      if (!state?.sessionId) throw new DiscordjsError(ErrorCodes.StreamNotInVoiceChannel);
      return { channel: resolved, guild: null, sessionId: state.sessionId, type: 'call' };
    }
    throw new DiscordjsTypeError(ErrorCodes.InvalidType, 'channel', 'voice channel, DM or group DM');
  }

  _loadDavey() {
    if (this._davey) return this._davey;
    try {
      return this._requireDavey();
    } catch {
      throw new DiscordjsError(ErrorCodes.StreamDaveMissing);
    }
  }

  _requireDavey() {
    return loadDavey();
  }

  _createConnection(options) {
    return new MediaConnection({ ...options, client: this.client });
  }

  async _open(session) {
    if (session.ended) throw new DiscordjsError(ErrorCodes.StreamEnded);
    session._opening = true;
    try {
      const server = session.server;
      return await (server?.endpoint ? session._connect(server) : session._waitForServer());
    } catch (error) {
      // Do not leave a stream (or a viewer) behind without media.
      session._close();
      throw error;
    } finally {
      session._opening = false;
    }
  }

  _shard(guild) {
    // Calls have no guild; user accounts run one shard.
    return guild?.shard ?? this.client.ws.shards.first() ?? null;
  }

  _send(guild, payload) {
    const shard = this._shard(guild);
    if (!shard) return false;
    Promise.resolve(shard.send(payload)).catch(error => {
      if (!this.client.ws.destroyed) this.client.emit(Events.ShardError, error, shard.id);
    });
    return true;
  }

  /**
   * Sends op 19 (Delete) and tracks the in-flight close until Discord replies with STREAM_DELETE so an immediate
   * re-create or re-watch does not race with the old delete.
   * @param {?Guild} guild The guild, or `null` for a call
   * @param {string} key The stream key
   * @private
   */
  _closeSession(guild, key) {
    if (!this._send(guild, { op: StreamOpcodes.Delete, d: { stream_key: key } })) return;
    if (this._closing.has(key)) return;
    let resolve;
    const promise = new Promise(done => {
      resolve = done;
    });
    const timer = timers
      .setTimeout(() => {
        this._closing.delete(key);
        this.cache.delete(key);
        resolve();
      }, CLOSE_TIMEOUT)
      .unref();
    this._closing.set(key, { promise, resolve, timer });
  }

  /**
   * Sends a stream op and waits for STREAM_CREATE and STREAM_SERVER_UPDATE (in either order) or STREAM_DELETE.
   * @param {?Guild} guild The guild, or `null` for a call
   * @param {string} key The stream key
   * @param {Object} payload The op
   * @param {Function} createSession Constructs the session once STREAM_CREATE and STREAM_SERVER_UPDATE have arrived
   * @returns {Promise<StreamSession>}
   * @private
   */
  _request(guild, key, payload, createSession) {
    if (this._pending.has(key) || this._sessions.has(key)) {
      return Promise.reject(new DiscordjsError(ErrorCodes.StreamAlreadyOpen));
    }
    if (!this._shard(guild)) {
      return Promise.reject(new DiscordjsError(ErrorCodes.StreamConnectionFailed, 'no active gateway shard'));
    }
    return new Promise((resolve, reject) => {
      const pending = { created: null, server: null, createSession, resolve, reject, timer: null };
      this._pending.set(key, pending);
      const sendRequest = () => {
        if (this._pending.get(key) !== pending) return;
        if (!this._send(guild, payload)) {
          this._pending.delete(key);
          reject(new DiscordjsError(ErrorCodes.StreamConnectionFailed, 'no active gateway shard'));
          return;
        }
        pending.timer = timers
          .setTimeout(() => {
            this._pending.delete(key);
            if (pending.created) {
              this.cache.delete(key);
              this._closeSession(guild, key);
            }
            reject(new DiscordjsError(ErrorCodes.StreamTimeout));
          }, REQUEST_TIMEOUT)
          .unref();
      };
      const closing = this._closing.get(key);
      if (closing) closing.promise.then(sendRequest);
      else sendRequest();
    });
  }

  _settle(key) {
    const pending = this._pending.get(key);
    if (!pending?.created || !pending.server?.endpoint) return;
    timers.clearTimeout(pending.timer);
    const session = pending.createSession(pending.created);
    session.server = pending.server;
    session._opening = true;
    this._sessions.set(key, session);
    this._pending.delete(key);
    pending.resolve(session);
  }

  _onCreate(data) {
    if (this._closing.has(data.stream_key)) return;
    const pending = this._pending.get(data.stream_key);
    if (!pending) return;
    pending.created = data;
    this._settle(data.stream_key);
  }

  _onServerUpdate(data) {
    if (this._closing.has(data.stream_key)) return;
    const pending = this._pending.get(data.stream_key);
    if (pending) {
      pending.server = data;
      this._settle(data.stream_key);
      return;
    }
    this._sessions.get(data.stream_key)?._onServer(data);
  }

  _onDelete(data) {
    const closing = this._closing.get(data.stream_key);
    if (closing) {
      timers.clearTimeout(closing.timer);
      this._closing.delete(data.stream_key);
      closing.resolve();
      // This STREAM_DELETE acknowledged our own op 19; any queued reopen in _pending has not been sent yet.
      if (!this._sessions.has(data.stream_key)) return;
    }
    const pending = this._pending.get(data.stream_key);
    if (pending) {
      timers.clearTimeout(pending.timer);
      this._pending.delete(data.stream_key);
      pending.reject(new DiscordjsError(ErrorCodes.StreamRefused, data.reason ?? 'unknown'));
    }
    this._sessions.get(data.stream_key)?._end(data.reason ?? 'stream_ended');
  }

  /**
   * Ends every session and forgets every stream, for a destroyed client or an account switch.
   * @private
   */
  _clear(reason = 'client_destroyed') {
    for (const closing of this._closing.values()) {
      timers.clearTimeout(closing.timer);
      closing.resolve();
    }
    this._closing.clear();
    for (const pending of this._pending.values()) {
      timers.clearTimeout(pending.timer);
      pending.reject(new DiscordjsError(ErrorCodes.StreamEnded));
    }
    this._pending.clear();
    for (const session of [...this._sessions.values()]) session._end(reason);
    this.cache.clear();
  }
}

module.exports = StreamManager;
