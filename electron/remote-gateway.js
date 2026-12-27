'use strict';
const http = require('node:http');
const https = require('node:https');
const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const os = require('node:os');

const methods = {
  GET: new Set(['chats', 'agent/active', 'agent/approval', 'agent/terminal', 'agent/proxy-manager',
    'agents/list', 'settings/models', 'settings/agents', 'remote/keys', 'scheduled-tasks', 'live/models',
    'connectors/status', 'skills', 'code/files', 'code/browse', 'git', 'usage', 'usage/limits',
    'chat/media', 'preview']),
  POST: new Set(['chats', 'chat/title', 'remote/project', 'remote/keys', 'chat', 'media/upload', 'code/files', 'scheduled-tasks', 'agent/poll', 'agent/stop',
    'agent/steer', 'agent/queue', 'agent/answer', 'agent/approval', 'agent/compact', 'agent/plan-mode',
    'agent/swarm-mode', 'agent/subagent-message', 'agent/proxy', 'agent/proxy-manager']),
  PUT: new Set(['chats', 'agent/approval', 'settings/agents']),
};
const secret = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest();
function interfaces() {
  return Object.entries(os.networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses || []).filter(a => !a.internal && a.family === 'IPv4' &&
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(a.address))
      .map(a => ({ name, address: a.address })));
}

function reply(res, status, data) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function createGateway({ config, getSession, updateDevices, channels }) {
  const sessions = new Map();
  function revokeDevice(id) {
    for (const [res, owner] of sessions) if (owner === id) res.destroy();
  }
  const instance = secret();
  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 30_000 });
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 30_000 });
  let cachedSession = null;
  const resolveSession = async () => {
    const now = Date.now();
    if (cachedSession && cachedSession.expiresAt > now) return cachedSession.value;
    const value = await getSession();
    if (enabled && value?.origin && value?.cookie) {
      cachedSession = { value, expiresAt: now + 5_000 };
    }
    return value;
  };
  let pairing = null;
  let enabled = true;
  async function readPairBody(req, res) {
    if (!req.headers['content-type']?.startsWith('application/json')) {
      reply(res, 403, { error: 'Invalid pairing content type.' });
      return null;
    }
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 2048) {
        reply(res, 413, { error: 'Pairing request is too large.' });
        return null;
      }
    }
    try { return JSON.parse(body); } catch {
      reply(res, 400, { error: 'Invalid request.' });
      return null;
    }
  }

  async function issuePairedDevice(res, rawName, connectDeviceId) {
    const token = secret();
    const cleanConnectId = typeof connectDeviceId === 'string' && connectDeviceId.trim()
      ? connectDeviceId.replace(/[\x00-\x1f]/g, '').trim().slice(0, 80)
      : '';
    const device = {
      id: randomUUID(),
      name: String(rawName || 'Phone').replace(/[\x00-\x1f]/g, '').slice(0, 48),
      digest: hash(token).toString('hex'),
      pairedAt: Date.now(),
      lastSeen: Date.now(),
      ...(cleanConnectId ? { connectDeviceId: cleanConnectId } : {}),
    };
    const replacedIds = [];
    await updateDevices(devices => {
      const kept = [];
      for (const existing of devices) {
        if (cleanConnectId && existing?.connectDeviceId === cleanConnectId) {
          if (existing?.id) replacedIds.push(existing.id);
          continue;
        }
        kept.push(existing);
      }
      return [...kept, device];
    });
    for (const oldId of replacedIds) {
      revokeDevice(oldId);
    }
    if (enabled) reply(res, 201, { token, deviceId: device.id, computerId: config.id, name: os.hostname() });
  }

  async function pair(req, res) {
    if (!pairing) return reply(res, 403, { error: 'Request a new code on the computer.' });
    const data = await readPairBody(req, res);
    if (!data) return;
    if (!enabled || !pairing || pairing.expires <= Date.now() || typeof data?.code !== 'string' ||
        !timingSafeEqual(hash(data.code), hash(pairing.code))) {
      return reply(res, 403, { error: 'This code is invalid, expired or already used. Scan a new one.' });
    }
    pairing = null;
    await issuePairedDevice(res, data.name, data.deviceId || req.headers['x-eterx-device-id']);
  }

  async function connectPair(req, res) {
    if (config.method !== 'eterx-connect' || !config.connectSecretDigest) {
      return reply(res, 403, { error: 'EterX-Connect auto-pairing is not active on this computer.' });
    }
    const data = await readPairBody(req, res);
    if (!data) return;
    if (!enabled || typeof data?.secret !== 'string' || data.secret.length < 32 ||
        !timingSafeEqual(hash(data.secret), Buffer.from(config.connectSecretDigest, 'hex'))) {
      return reply(res, 403, { error: 'EterX-Connect device verification failed.' });
    }
    await issuePairedDevice(res, data.name || 'EterX Remote', data.deviceId || req.headers['x-eterx-device-id']);
  }

  async function handle(req, res) {
    if (!enabled || req.headers.origin || !req.url.startsWith('/api/')) return reply(res, 404, {});
    const route = req.url.split('?')[0].slice(5);
    if (route === 'remote/health' && req.method === 'GET') return reply(res, 200, { instance });
    if (route === 'remote/pair' && req.method === 'POST') return pair(req, res);
    if (route === 'remote/connect-pair' && req.method === 'POST') return connectPair(req, res);
    const bearer = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || '');
    const digest = bearer && hash(bearer[1]);
    const device = digest && config.devices.find(d => timingSafeEqual(Buffer.from(d.digest, 'hex'), digest));
    if (!device) return reply(res, 401, { error: 'Access expired or revoked. Pair this phone again.' });
    if (route === 'remote/channels' && (req.method === 'GET' || req.method === 'PUT')) {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const id = req.method === 'PUT' && params.get('platform');
      if (req.method === 'PUT' && (!id || !['true', 'false'].includes(params.get('enabled')))) return reply(res, 400, {});
      try {
        const state = await channels(id, params.get('enabled') === 'true');
        if (enabled && config.devices.includes(device)) return reply(res, 200, state);
        return reply(res, 401, {});
      } catch { return reply(res, 409, { error: 'Check channel configuration on the computer.' }); }
    }
    if (route === 'remote/sidebar' && ['GET', 'PUT'].includes(req.method)) {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const id = params.get('id');
      const field = params.get('field');
      const value = params.get('enabled');
      const write = req.method === 'PUT';
      if (write && (!id || !/^[a-zA-Z0-9_:.\-]{1,200}$/.test(id) ||
          !['pinned-chat', 'archived-chat'].includes(field) || !['true', 'false'].includes(value))) return reply(res, 400, {});
      const { sidebar } = await resolveSession();
      if (!enabled || !config.devices.includes(device)) return reply(res, 401, {});
      const state = await sidebar(write ? { id, field, enabled: value === 'true' } : null);
      if (!enabled || !config.devices.includes(device)) return reply(res, 401, {});
      return state ? reply(res, 200, state) : reply(res, 503, { error: 'Open the desktop sidebar and retry.' });
    }
    if (route === 'remote/models' && req.method === 'GET') {
      const { readCatalog } = await resolveSession();
      const catalog = await readCatalog();
      if (!enabled || !config.devices.includes(device)) return reply(res, 401, {});
      if (!Array.isArray(catalog?.models)) return reply(res, 503, { error: 'The model picker is still loading on the computer.' });
      return reply(res, 200, catalog);
    }
    if (route === 'remote/providers' && ['GET', 'POST'].includes(req.method)) {
      let body = null;
      if (req.method === 'POST') {
        if (!req.headers['content-type']?.startsWith('application/json')) return reply(res, 400, { error: 'Invalid request.' });
        let raw = '';
        req.setEncoding('utf8');
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 16384) return reply(res, 413, { error: 'Request body is too large.' });
        }
        try { body = raw ? JSON.parse(raw) : {}; } catch { return reply(res, 400, { error: 'Invalid JSON body.' }); }
      }
      const { providers } = await resolveSession();
      if (!enabled || !config.devices.includes(device)) return reply(res, 401, {});
      let state;
      try {
        state = await providers(body);
      } catch (error) {
        return reply(res, Number(error?.status) || 409, {
          error: String(error?.message || 'Could not update the provider connection.'),
        });
      }
      if (!enabled || !config.devices.includes(device)) return reply(res, 401, {});
      return state ? reply(res, 200, state) : reply(res, 503, { error: 'Providers are still initializing on the computer.' });
    }
    if (!Object.hasOwn(methods, req.method) || !methods[req.method].has(route)) return reply(res, 404, {});
    // Forward only known paths to the current desktop runtime. Never trust client cookies or forwarding headers.
    const { origin, cookie } = await resolveSession();
    if (!enabled || !config.devices.includes(device)) return reply(res, 401, {});
    device.lastSeen = Date.now();
    const headers = { cookie, 'x-eterx-client': 'mobile' };
    for (const h of ['accept', 'content-type', 'content-length', 'prefer', 'range']) {
      if (req.headers[h]) headers[h] = req.headers[h];
    }
    const isHttps = origin.startsWith('https:');
    const request = (isHttps ? https : http).request(origin + req.url, {
      method: req.method, headers, timeout: 180000,
      agent: isHttps ? httpsAgent : httpAgent,
    }, upstream => {
      if (upstream.statusCode === 401 || upstream.statusCode === 403) cachedSession = null;
      if (upstream.statusCode >= 300 && upstream.statusCode < 400) {
        upstream.resume();
        return reply(res, 502, { error: 'Unexpected desktop redirect.' });
      }
      res.setHeader('Cache-Control', 'private, no-store, no-transform');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
        if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
      }
      res.writeHead(upstream.statusCode);
      res.flushHeaders();
      upstream.on('error', () => res.destroy()).pipe(res);
    });
    sessions.set(res, device.id);
    res.on('close', () => {
      sessions.delete(res);
      if (!res.writableEnded) request.destroy();
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => {
      cachedSession = null;
      reply(res, 502, { error: 'Desktop runtime is unavailable.' });
    });
    req.on('error', () => request.destroy()).pipe(request);
  }
  const server = http.createServer({ headersTimeout: 15000, requestTimeout: 120000 }, (req, res) => {
    handle(req, res).catch(() => reply(res, 503, { error: 'Unable to reach the desktop session.' }));
  });
  server.maxConnections = 96;
  return {
    instance,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port || 0, config.address, () => resolve(server.address().port));
    }),
    issue() { pairing = { code: secret(), expires: Date.now() + 300000 }; },
    cancel() { pairing = null; },
    get pairing() {
      if (!pairing || pairing.expires <= Date.now()) return null;
      const query = new URLSearchParams({ host: config.url, name: os.hostname(), code: pairing.code });
      return { uri: 'eterx://pair?' + query, expires: pairing.expires };
    },
    revoke: revokeDevice,
    close() {
      enabled = false;
      pairing = null;
      cachedSession = null;
      server.close();
      server.closeAllConnections();
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
}
module.exports = { createGateway, interfaces };
