'use strict';

const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const http = require('node:http');
const { test } = require('node:test');
const { WebSocketShard } = require('@discordjs/ws');
const { ChannelType, GatewayOpcodes, MessageReferenceType } = require('discord-api-types/v10');
const { Client } = require('../src');
const {
  CAPABILITIES,
  ContextProperties,
  DEFAULT_BUILD_NUMBER,
  DEFAULT_CHROME_MAJOR,
  applyUserIdentify,
  buildSecChUa,
  buildUserHeaders,
  buildWebSocketHeaders,
  createUserProperties,
  encodeContextProperties,
  fetchLiveClientInfo,
  fixUserRequestHeaders,
} = require('../src/util/UserProperties');
const { CookieJar, UserSessionTransport } = require('../src/util/UserTransport');
const {
  QOS_HEARTBEAT_OPCODE,
  QOS_HEARTBEAT_VERSION,
  TIME_SPENT_INTERVAL_MS,
  UPDATE_TIME_SPENT_OPCODE,
  patchUserIdentify,
  registerUserClient,
} = require('../src/client/websocket/userIdentify');
const handlers = require('../src/client/websocket/handlers');

const { WebSocketServer } = require(require.resolve('ws', { paths: [require.resolve('@discordjs/ws')] }));

function readyShard() {
  return { id: 0, onReadyPacket() {}, checkReady() {}, send() {} };
}

test('default ClientOptions match Discord internal user client (v9 REST/Gateway, 10 RPS, enforceNonce false)', async () => {
  const client = new Client();
  assert.equal(client.options.ws.version, 9);
  assert.equal(client.options.rest.version, '9');
  assert.equal(client.options.rest.globalRequestsPerSecond, 10);
  assert.equal(client.options.enforceNonce, false);
  assert.equal(client.rest.options.version, '9');
  assert.equal(client.rest.options.globalRequestsPerSecond, 10);
  await client.destroy();
});

test('UserProperties produces complete browser headers, clean superProperties, and separate gateway properties', () => {
  const props = createUserProperties({ chromeMajor: 145, buildNumber: 555555, locale: 'id' });

  // Clean REST superProperties: no device_model_name, empty referrers, no gateway-only keys
  assert.equal('device_model_name' in props.superProperties, false);
  assert.equal(props.superProperties.referrer, '');
  assert.equal(props.superProperties.referring_domain, '');
  assert.equal(props.superProperties.referrer_current, '');
  assert.equal(props.superProperties.referring_domain_current, '');
  assert.equal('is_fast_connect' in props.superProperties, false);
  assert.equal('gateway_connect_reasons' in props.superProperties, false);
  assert.equal(props.superProperties.client_build_number, 555555);
  assert.equal(props.superProperties.browser_version, '145.0.0.0');
  assert.equal(props.superProperties.system_locale, 'id');
  assert.equal(typeof props.initializationTimestamp, 'number');

  // Complete Chrome browser headers
  const headers = props.userHeaders;
  assert.equal(headers.Accept, '*/*');
  assert.equal(headers['Accept-Language'], 'en-US,en;q=0.9');
  assert.equal(headers.Origin, 'https://discord.com');
  assert.equal(headers.Referer, 'https://discord.com/channels/@me');
  assert.equal(headers.Priority, 'u=1, i');
  assert.equal(headers['Sec-CH-UA'], buildSecChUa(145));
  assert.match(headers['Sec-CH-UA'], /"Chromium";v="145"/);
  assert.match(headers['Sec-CH-UA'], /"Google Chrome";v="145"/);
  assert.equal(headers['Sec-CH-UA-Mobile'], '?0');
  assert.equal(headers['Sec-CH-UA-Platform'], '"macOS"');
  assert.equal(headers['Sec-Fetch-Dest'], 'empty');
  assert.equal(headers['Sec-Fetch-Mode'], 'cors');
  assert.equal(headers['Sec-Fetch-Site'], 'same-origin');
  assert.equal(headers['x-discord-locale'], 'id');
  assert.equal(typeof headers['x-discord-timezone'], 'string');
  assert.ok(headers['x-discord-timezone'].length > 0);
  const decodedSuper = JSON.parse(Buffer.from(headers['x-super-properties'], 'base64').toString('utf8'));
  assert.equal(decodedSuper.client_build_number, 555555);
  assert.equal('is_fast_connect' in decodedSuper, false);

  // Gateway-only properties are added only on cloned IDENTIFY.d.properties
  const identifyData = { token: 'T', properties: props.superProperties, shard: [0, 1] };
  applyUserIdentify(identifyData, { installationId: 'inst-123' });
  assert.equal(identifyData.capabilities, 22525);
  assert.equal(identifyData.properties.is_fast_connect, false);
  assert.equal(identifyData.properties.gateway_connect_reasons, 'AppSkeleton');
  assert.equal(identifyData.properties.installation_id, 'inst-123');
  assert.equal('is_fast_connect' in props.superProperties, false, 'REST superProperties must not be mutated');

  // Dynamic per-request header rewriting (/auth/* Referer, locale, X-Installation-ID, Cookie, strip Bot prefix)
  const reqHeaders = {
    ...buildUserHeaders(props.superProperties, { chromeMajor: 145 }),
    Authorization: 'Bot USER.TOKEN',
    'User-Agent': 'DiscordBot (https://discord.js.org, 14.0.0)',
  };
  fixUserRequestHeaders(reqHeaders, {
    userAgent: props.userAgent,
    url: 'https://discord.com/api/v9/auth/login',
    locale: 'en-GB',
    installationId: 'inst-123',
    cookieHeader: '__dcfduid=abc; __sdcfduid=def',
  });
  assert.equal(reqHeaders.Authorization, 'USER.TOKEN');
  assert.equal(reqHeaders['User-Agent'], props.userAgent);
  assert.equal(reqHeaders.Referer, 'https://discord.com/login');
  assert.equal(reqHeaders['x-discord-locale'], 'en-GB');
  assert.equal(reqHeaders['X-Installation-ID'], 'inst-123');
  assert.equal(reqHeaders.Cookie, '__dcfduid=abc; __sdcfduid=def');

  // WebSocket headers include full Chrome upgrade metadata
  const wsHeaders = buildWebSocketHeaders({
    userAgent: props.userAgent,
    chromeMajor: 145,
    cookieHeader: '__dcfduid=abc',
  });
  assert.equal(wsHeaders.Origin, 'https://discord.com');
  assert.equal(wsHeaders['Sec-Fetch-Mode'], 'websocket');
  assert.equal(wsHeaders['Sec-Fetch-Site'], 'cross-site');
  assert.equal(wsHeaders['Sec-CH-UA'], buildSecChUa(145));
  assert.equal(wsHeaders.Cookie, '__dcfduid=abc');
});

test('fetchLiveClientInfo scrapes live BUILD_NUMBER and Chrome stable version with graceful fallback', async () => {
  const scraped = await fetchLiveClientInfo(
    async url => {
      if (url.includes('discord.com/login')) {
        return { ok: true, text: async () => '<script>window.GLOBAL_ENV={"BUILD_NUMBER":"712345"}</script>' };
      }
      return { ok: true, json: async () => ({ versions: [{ version: '148.0.7777.42' }] }) };
    },
    { force: true },
  );
  assert.equal(scraped.buildNumber, 712345);
  assert.equal(scraped.chromeMajor, 148);

  const fallback = await fetchLiveClientInfo(
    async () => {
      throw new Error('offline');
    },
    { force: true },
  );
  assert.equal(fallback.buildNumber, DEFAULT_BUILD_NUMBER);
  assert.equal(fallback.chromeMajor, DEFAULT_CHROME_MAJOR);
});

test('CookieJar captures Set-Cookie headers across requests, respects Max-Age=0 deletion, and clears on reset', async () => {
  const jar = new CookieJar();
  jar.capture({
    'set-cookie': [
      '__dcfduid=aaa; Path=/; HttpOnly; Secure',
      '__sdcfduid=bbb; Path=/; Max-Age=3600',
      '_cfuvid=ccc; Path=/',
    ],
  });
  assert.equal(jar.toHeader(), '__dcfduid=aaa; __sdcfduid=bbb; _cfuvid=ccc');

  jar.capture({ 'set-cookie': ['_cfuvid=; Max-Age=0'] });
  assert.equal(jar.toHeader(), '__dcfduid=aaa; __sdcfduid=bbb');

  // Custom makeRequest integration: BaseClient mirrors cookies into subsequent requests and wipes on destroy()
  const seenHeaders = [];
  const client = new Client({
    rest: {
      makeRequest: async (_url, init) => {
        seenHeaders.push({ ...init.headers });
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers({
            'content-type': 'application/json',
            'set-cookie': '__dcfduid=from-server; Path=/',
          }),
          bodyUsed: false,
          arrayBuffer: async () => Buffer.from('{}'),
          json: async () => ({}),
          text: async () => '{}',
        };
      },
    },
  });
  client.rest.setToken('USER.TOK');
  await client.rest.get('/users/@me');
  await client.rest.get('/users/@me');
  assert.equal(seenHeaders[0].Authorization, 'USER.TOK');
  assert.equal(seenHeaders[0].Cookie, undefined);
  assert.equal(seenHeaders[1].Cookie, '__dcfduid=from-server');
  await client.destroy();
  assert.equal(client._userTransport.cookieJar.toHeader(), null);
});

test('UserSessionTransport (wreq-js) persists HTTP Set-Cookie into WebSocket upgrades with browser headers', async t => {
  const httpHeaders = [];
  const wsUpgradeHeaders = [];

  const server = http.createServer((req, res) => {
    httpHeaders.push({ ...req.headers });
    res.setHeader('Set-Cookie', ['__dcfduid=live-cookie-1; Path=/', '__sdcfduid=live-cookie-2; Path=/']);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, req) => {
    wsUpgradeHeaders.push({ ...req.headers });
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const transport = new UserSessionTransport();

  t.after(async () => {
    await transport.reset();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => server.close(resolve));
  });

  const baseHeaders = buildUserHeaders(
    createUserProperties({ chromeMajor: 146, buildNumber: 685495 }).superProperties,
    {
      chromeMajor: 146,
    },
  );
  const res = await transport.makeRequest(`http://127.0.0.1:${port}/api/v9/users/@me`, {
    method: 'GET',
    headers: { ...baseHeaders, Authorization: 'TEST.USER.TOKEN' },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(httpHeaders[0].authorization, 'TEST.USER.TOKEN');
  assert.equal(httpHeaders[0].origin, 'https://discord.com');
  assert.match(httpHeaders[0]['sec-ch-ua'] ?? '', /"Chromium";v="146"/);

  // Open WebSocket through the same wreq-js session: cookies from HTTP must automatically appear on WS upgrade!
  const ws = transport.createWebSocket(
    `ws://127.0.0.1:${port}/?v=9&encoding=json`,
    buildWebSocketHeaders({ chromeMajor: 146 }),
  );
  const firstFrame = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS timeout')), 5_000);
    ws.addEventListener('message', event => {
      clearTimeout(timer);
      resolve(JSON.parse(event.data));
    });
    ws.addEventListener('error', event => {
      clearTimeout(timer);
      reject(event.error ?? new Error('WS error'));
    });
  });
  ws.close(1000);

  assert.equal(firstFrame.op, 10);
  assert.equal(wsUpgradeHeaders.length, 1);
  assert.match(wsUpgradeHeaders[0].cookie ?? '', /__dcfduid=live-cookie-1/);
  assert.match(wsUpgradeHeaders[0].cookie ?? '', /__sdcfduid=live-cookie-2/);
  assert.equal(wsUpgradeHeaders[0].origin, 'https://discord.com');
  assert.equal(wsUpgradeHeaders[0]['sec-fetch-mode'], 'websocket');
  assert.match(wsUpgradeHeaders[0]['sec-ch-ua'] ?? '', /"Chromium";v="146"/);
});

test('Client#login warms session with GET /users/@me?with_analytics_token=true, syncs locale, and maps 401 to TokenInvalid', async () => {
  const client = new Client();
  const gets = [];
  client.rest.get = async (route, opts) => {
    gets.push([route, opts?.query?.toString()]);
    return { id: '42', locale: 'id' };
  };
  client.ws.connect = async () => {};

  await client.login('VALID.USER.TOKEN');
  assert.deepEqual(gets, [['/users/@me', 'with_analytics_token=true']]);
  assert.equal(client._userLocale, 'id');
  assert.equal(client.rest.options.headers['x-discord-locale'], 'id');

  // 401 on /users/@me fails fast with TokenInvalid before connecting to Gateway
  let wsConnected = false;
  client.ws.connect = async () => {
    wsConnected = true;
  };
  client.rest.get = async () => {
    throw Object.assign(new Error('Unauthorized'), { status: 401 });
  };
  await assert.rejects(() => client.login('BAD.TOKEN'), { code: 'TokenInvalid' });
  assert.equal(wsConnected, false);
  await client.destroy();
});

test('Gateway sends op 40 QOS_HEARTBEAT (with rtc_connected when in voice) and op 41 + rotates heartbeat session every 30m', async t => {
  patchUserIdentify();
  const client = new Client();
  const props = client._userProperties.superProperties;
  const initialHbSession = props.client_heartbeat_session_id;
  registerUserClient(props, client);

  const shard = new WebSocketShard(
    { options: { token: 'T', identifyProperties: props, intents: undefined, shardCount: 1, compression: null } },
    0,
  );
  const sent = [];
  shard.connection = { send: data => sent.push(JSON.parse(data)), readyState: 1 };

  // Simulate IDENTIFY + first heartbeat (no voice active)
  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  client._setInstallationId('apex-install-99');

  await shard.send({ op: GatewayOpcodes.Identify, d: { token: 'T', properties: props, shard: [0, 1] } });
  assert.equal(sent[0].op, GatewayOpcodes.Identify);
  assert.equal(sent[0].d.capabilities, CAPABILITIES);
  assert.equal(sent[0].d.properties.installation_id, 'apex-install-99');
  assert.equal(sent[0].d.properties.is_fast_connect, false);
  assert.equal(sent[0].d.properties.gateway_connect_reasons, 'AppSkeleton');

  await shard.send({ op: GatewayOpcodes.Heartbeat, d: 7 });
  assert.deepEqual(sent[1], {
    op: QOS_HEARTBEAT_OPCODE,
    d: { qos: { ver: QOS_HEARTBEAT_VERSION, active: true, reasons: ['foregrounded'] }, seq: 7 },
  });

  // Activate a voice adapter and advance 30 minutes -> emits op 41, rotates client_heartbeat_session_id, and includes rtc_connected
  client.voice.adapters.set('10', { sendPayload() {}, destroy() {} });
  now += TIME_SPENT_INTERVAL_MS;
  await shard.send({ op: GatewayOpcodes.Heartbeat, d: 12 });

  assert.equal(sent[2].op, UPDATE_TIME_SPENT_OPCODE);
  assert.equal(sent[2].d.session_id, initialHbSession);
  assert.equal(sent[2].d.client_launch_id, props.client_launch_id);
  assert.equal(sent[2].d.initialization_timestamp, client._userProperties.initializationTimestamp);
  assert.notEqual(props.client_heartbeat_session_id, initialHbSession);

  assert.deepEqual(sent[3], {
    op: QOS_HEARTBEAT_OPCODE,
    d: { qos: { ver: QOS_HEARTBEAT_VERSION, active: true, reasons: ['foregrounded', 'rtc_connected'] }, seq: 12 },
  });

  client.voice.adapters.clear();
  await client.destroy();
});

test('READY syncs auth_token, user.locale, apex_experiments.installation; PASSIVE_UPDATE_V2 updates guild state', async () => {
  const client = new Client();
  client.token = 'OLD.TOKEN';
  client.rest.setToken('OLD.TOKEN');
  client._ackToken = 'stale-ack';

  handlers.READY(
    client,
    {
      d: {
        auth_token: 'ROTATED.TOKEN',
        user: { id: '1', username: 'me', locale: 'ja' },
        apex_experiments: { installation: 'apex-inst-42' },
        guilds: [
          {
            id: '10',
            properties: { name: 'G', owner_id: '1' },
            channels: [{ id: '11', type: ChannelType.GuildText, name: 'chat', guild_id: '10' }],
            members: [],
            voice_states: [{ user_id: '99', channel_id: '12', session_id: 'old-vs' }],
          },
        ],
      },
    },
    readyShard(),
  );

  assert.equal(client.token, 'ROTATED.TOKEN');
  assert.equal(client._userLocale, 'ja');
  assert.equal(client._installationId, 'apex-inst-42');
  assert.equal(client._ackToken, null);

  handlers.PASSIVE_UPDATE_V2(client, {
    d: {
      guild_id: '10',
      removed_voice_states: ['99'],
      updated_channels: [{ id: '11', last_message_id: '500', last_pin_timestamp: '2026-01-01T00:00:00.000Z' }],
      updated_members: [{ user: { id: '77', username: 'alice' }, roles: [] }],
      updated_voice_states: [{ user_id: '77', channel_id: '12', session_id: 'new-vs' }],
    },
  });

  const guild = client.guilds.cache.get('10');
  const channel = guild.channels.cache.get('11');
  assert.equal(channel.lastMessageId, '500');
  assert.equal(channel.lastPinTimestamp, Date.parse('2026-01-01T00:00:00.000Z'));
  assert.equal(guild.members.cache.get('77')?.user.username, 'alice');
  assert.equal(guild.voiceStates.cache.has('99'), false);
  assert.equal(guild.voiceStates.cache.get('77')?.sessionId, 'new-vs');
  await client.destroy();
});

test('TextBasedChannel#send uses chat_input context, mobile_network_type, reply metadata, captcha retry, and 2-step Cloud Uploads', async () => {
  const client = new Client();
  const guild = client.guilds._add({
    id: '10',
    name: 'G',
    channels: [{ id: '11', type: ChannelType.GuildText, name: 'general', guild_id: '10' }],
  });
  const channel = guild.channels.cache.get('11');
  const msg = channel.messages._add({
    id: '200',
    channel_id: '11',
    guild_id: '10',
    author: { id: '2', username: 'bob' },
    content: 'hi',
  });

  // 1) Reply sends X-Context-Properties: chat_input, mobile_network_type, complete message_reference, and supports captcha retry
  const posts = [];
  let failCaptcha = true;
  client.rest.post = async (route, opts) => {
    posts.push([route, opts]);
    if (failCaptcha) {
      failCaptcha = false;
      throw Object.assign(new Error('captcha'), {
        rawError: { captcha_service: 'hcaptcha', captcha_sitekey: 'key1', captcha_rqtoken: 'rq1' },
      });
    }
    return { id: '201', channel_id: '11', author: { id: '1', username: 'me' }, content: 'yo' };
  };

  await msg.reply({ content: 'yo', captcha: async ({ captcha_sitekey }) => `tok-${captcha_sitekey}` });
  assert.equal(posts.length, 2);
  assert.equal(posts[0][0], '/channels/11/messages');
  assert.equal(posts[0][1].headers['X-Context-Properties'], ContextProperties.CHAT_INPUT);
  assert.equal(posts[0][1].body.mobile_network_type, 'unknown');
  assert.equal(posts[0][1].body.enforce_nonce, undefined);
  assert.match(posts[0][1].body.nonce, /^\d+$/);
  assert.deepEqual(posts[0][1].body.message_reference, {
    type: MessageReferenceType.Default,
    message_id: '200',
    channel_id: '11',
    guild_id: '10',
  });
  assert.equal(posts[1][1].headers['X-Context-Properties'], ContextProperties.CHAT_INPUT);
  assert.equal(posts[1][1].headers['x-captcha-key'], 'tok-key1');
  assert.equal(posts[1][1].headers['x-captcha-rqtoken'], 'rq1');

  // 2) File attachment uses 2-step Cloud Upload (POST /attachments -> PUT GCS -> JSON uploaded_filename)
  const cloudCalls = [];
  const putCalls = [];
  client._userTransport.makeRequest = async (url, init) => {
    putCalls.push({ url, method: init.method, headers: init.headers, size: init.body.length });
    return { ok: true, status: 200, statusText: 'OK', headers: new Headers() };
  };
  client.rest.post = async (route, opts) => {
    cloudCalls.push([route, opts]);
    if (route === '/channels/11/attachments') {
      return {
        attachments: [
          {
            id: 0,
            upload_url: 'https://discord-attachments-uploads-prd.storage.googleapis.com/slot-0',
            upload_filename: '0/0/hello.txt',
          },
        ],
      };
    }
    return { id: '202', channel_id: '11', author: { id: '1', username: 'me' }, content: 'with file' };
  };

  await channel.send({
    content: 'with file',
    files: [{ attachment: Buffer.from('hello world'), name: 'hello.txt', description: 'greeting' }],
  });

  assert.equal(cloudCalls.length, 2);
  assert.equal(cloudCalls[0][0], '/channels/11/attachments');
  assert.deepEqual(cloudCalls[0][1].body, {
    files: [{ filename: 'hello.txt', file_size: 11, id: '0' }],
  });
  assert.equal(putCalls.length, 1);
  assert.equal(putCalls[0].method, 'PUT');
  assert.equal(putCalls[0].url, 'https://discord-attachments-uploads-prd.storage.googleapis.com/slot-0');
  assert.equal(putCalls[0].headers['Content-Type'], '');
  assert.equal(putCalls[0].size, 11);

  assert.equal(cloudCalls[1][0], '/channels/11/messages');
  assert.equal(cloudCalls[1][1].files, undefined, 'Cloud Upload sends pure JSON without multipart files');
  assert.deepEqual(cloudCalls[1][1].body.attachments, [
    {
      id: '0',
      filename: 'hello.txt',
      uploaded_filename: '0/0/hello.txt',
      description: 'greeting',
      title: undefined,
      waveform: undefined,
      duration_secs: undefined,
    },
  ]);

  await client.destroy();
});

test('X-Context-Properties, X-Fingerprint, ack_token chaining, and v9 reaction endpoints', async () => {
  const client = new Client();
  handlers.READY(client, { d: { user: { id: '1', username: 'me' }, guilds: [] } }, readyShard());

  // 1) createDM sends X-Context-Properties: e30= and supports captcha
  const dmCalls = [];
  client.rest.post = async (route, opts) => {
    dmCalls.push([route, opts]);
    return { id: '300', type: ChannelType.DM, recipients: [{ id: '2', username: 'bob' }] };
  };
  await client.users.createDM('2', { force: true });
  assert.equal(dmCalls[0][1].headers['X-Context-Properties'], ContextProperties.EMPTY);

  // 2) RelationshipManager sends X-Context-Properties on sendFriendRequest, addFriend, block, remove
  const relCalls = [];
  client.rest.post = async (route, opts) => relCalls.push(['POST', route, opts?.headers]);
  client.rest.put = async (route, opts) => relCalls.push(['PUT', route, opts?.headers]);
  client.rest.delete = async (route, opts) => relCalls.push(['DELETE', route, opts?.headers]);
  await client.relationships.sendFriendRequest('bob');
  await client.relationships.addFriend('2');
  await client.relationships.block('2');
  await client.relationships.remove('2');
  assert.deepEqual(relCalls, [
    ['POST', '/users/@me/relationships', { 'X-Context-Properties': ContextProperties.ADD_FRIEND }],
    ['PUT', '/users/@me/relationships/2', { 'X-Context-Properties': ContextProperties.USER_PROFILE }],
    ['PUT', '/users/@me/relationships/2', { 'X-Context-Properties': ContextProperties.CONTEXT_MENU }],
    ['DELETE', '/users/@me/relationships/2', { 'X-Context-Properties': ContextProperties.FRIENDS }],
  ]);

  // 3) acceptInvite sends Accept Invite Page context properties
  client.guilds._add({ id: '10', name: 'Existing' });
  const inviteHeaders = [];
  client.rest.post = async (_route, opts) => {
    inviteHeaders.push(opts?.headers);
    return {
      code: 'abc123',
      guild: { id: '10', name: 'Existing' },
      channel: { id: '55', type: ChannelType.GuildText },
    };
  };
  await client.acceptInvite({
    code: 'abc123',
    guild: { id: '10' },
    channel: { id: '55', type: ChannelType.GuildText },
  });
  assert.equal(
    inviteHeaders[0]['X-Context-Properties'],
    encodeContextProperties({
      location: 'Accept Invite Page',
      location_guild_id: '10',
      location_channel_id: '55',
      location_channel_type: ChannelType.GuildText,
    }),
  );

  // 4) normalLogin and passkeyLogin fetch X-Fingerprint from GET /experiments and forward it
  const authGets = [];
  const authPosts = [];
  client.login = async token => token;
  client.rest.get = async (route, opts) => {
    authGets.push([route, opts]);
    return { fingerprint: '123456.abcdef' };
  };
  client.rest.post = async (route, opts) => {
    authPosts.push([route, opts]);
    if (route === '/auth/login') return { token: 'TOK1', mfa: false };
    if (route === '/auth/conditional/start') {
      return { challenge: JSON.stringify({ publicKey: { challenge: 'YQ', rpId: 'discord.com' } }), ticket: 'pk-t' };
    }
    if (route === '/auth/conditional/finish') return { token: 'TOK2' };
    return {};
  };
  await client.normalLogin('a@b.c', 'secret');
  await client.passkeyLogin({
    credentialId: 'abc',
    privateKey: crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey,
    userHandle: 'dXNlcg',
  });
  assert.equal(authGets[0][0], '/experiments');
  assert.equal(authGets[0][1].auth, false);
  assert.equal(authGets[0][1].headers['X-Context-Properties'], ContextProperties.EMPTY);
  assert.equal(authPosts[0][1].headers['X-Fingerprint'], '123456.abcdef');
  assert.equal(authPosts[1][1].headers['X-Fingerprint'], '123456.abcdef');
  assert.equal(authPosts[2][1].headers['X-Fingerprint'], '123456.abcdef');

  // 5) MessageManager#_ack chains ack_token across consecutive acks; react & remove use v9 reaction type=0
  const dm = client.channels._add({ id: '300', type: ChannelType.DM, recipients: [{ id: '2', username: 'bob' }] });
  const ackBodies = [];
  client.rest.post = async (_route, opts) => {
    ackBodies.push(opts.body);
    return { token: `ack-${ackBodies.length}` };
  };
  await dm.messages._ack('100');
  await dm.messages._ack('101');
  assert.deepEqual(ackBodies, [
    { token: null, flags: 0 },
    { token: 'ack-1', flags: 0 },
  ]);
  assert.equal(client._ackToken, 'ack-2');

  const reactCalls = [];
  client.rest.put = async (route, opts) => reactCalls.push(['PUT', route, opts?.query?.toString()]);
  client.rest.delete = async route => reactCalls.push(['DELETE', route]);
  await dm.messages.react('100', '🔥');
  const msg = dm.messages._add({ id: '100', channel_id: '300', author: { id: '2', username: 'bob' }, content: 'hi' });
  const reaction = msg.reactions._add({ emoji: { name: '🔥', id: null }, count: 2, me: true });
  await reaction.users.remove(client.user);
  await reaction.users.remove('2');

  const encodedFire = encodeURIComponent('🔥');
  assert.deepEqual(reactCalls, [
    ['PUT', `/channels/300/messages/100/reactions/${encodedFire}/@me`, 'type=0'],
    ['DELETE', `/channels/300/messages/100/reactions/${encodedFire}/0/@me`],
    ['DELETE', `/channels/300/messages/100/reactions/${encodedFire}/0/2`],
  ]);

  await client.destroy();
});
