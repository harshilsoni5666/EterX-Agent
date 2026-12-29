'use strict';
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const os = require('node:os');
const {
  HOST_CAPABILITIES,
  PRIVATE_IPV4_RE,
  LINK_LOCAL_RE,
  listPrivateAddresses,
  normalizeMachinePermissions,
  serveMachine,
} = require('./machine-host');
const { createReplayCache, verificationCode, verifyDpopProof } = require('./machine-dpop');

const methods = {
  GET: new Set(['chats', 'agent/active', 'agent/poll', 'agent/approval', 'agent/terminal', 'agent/proxy-manager',
    'agents/list', 'settings/models', 'settings/agents', 'remote/keys', 'scheduled-tasks', 'live/models',
    'connectors/status', 'skills', 'code/files', 'code/browse', 'git', 'usage', 'usage/limits',
    'chat/media', 'preview']),
  POST: new Set(['chats', 'chat/title', 'remote/project', 'remote/keys', 'chat', 'media/upload', 'code/files', 'scheduled-tasks', 'agent/poll', 'agent/stop',
    'agent/steer', 'agent/queue', 'agent/answer', 'agent/approval', 'agent/compact', 'agent/plan-mode',
    'agent/swarm-mode', 'agent/subagent-message', 'agent/proxy', 'agent/proxy-manager']),
  PUT: new Set(['chats', 'agent/approval', 'settings/agents']),
  PATCH: new Set(['scheduled-tasks']),
};
const secret = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest();

function interfaces() {
  return listPrivateAddresses().map(({ name, address }) => ({ name, address }));
}

function normalizeIpv4(raw) {
  if (typeof raw !== 'string') return '';
  const stripped = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  return net.isIPv4(stripped) ? stripped : '';
}

function isPrivatePeer(socket) {
  const local = normalizeIpv4(socket?.localAddress);
  const remote = normalizeIpv4(socket?.remoteAddress);
  if (!local || !remote) return false;
  if (LINK_LOCAL_RE.test(local) || LINK_LOCAL_RE.test(remote)) return false;
  return PRIVATE_IPV4_RE.test(local) && PRIVATE_IPV4_RE.test(remote);
}

function reply(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function buildRequestHtu(req, fallbackOrigin) {
  const pathOnly = String(req.url || '/').split('?')[0];
  try {
    if (fallbackOrigin) {
      const base = new URL(fallbackOrigin);
      return base.origin + pathOnly;
    }
  } catch {}
  const host = String(req.headers.host || '127.0.0.1');
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? 'https' : 'http';
  return proto + '://' + host + pathOnly;
}

function createGateway({ config, getSession, updateDevices, channels }) {
  const sessions = new Map();
  const privateServers = new Map();
  let listenerRevision = 0;
  let binding = null;
  let advertisedEndpoints = [];
  const replayCache = createReplayCache(10000);
  const pendingApprovals = new Map();
  const approvalTtlMs = 10 * 60 * 1000;

  function revokeDevice(id) {
    for (const [res, owner] of sessions) if (owner === id) res.destroy();
  }
  const instance = secret();
  // Do not queue Stop, approval or steering behind long-lived streams.
  // Allocate pools only for the local runtime's actual transport.
  const agents = new Map();
  function pool(isHttps, streaming) {
    const transport = isHttps ? https : http;
    const key = (isHttps ? 'https' : 'http') + (streaming ? ':stream' : ':control');
    let agent = agents.get(key);
    if (!agent) {
      agent = new transport.Agent({
        keepAlive: true, maxSockets: streaming ? 64 : 32,
        maxFreeSockets: streaming ? 4 : 8, keepAliveMsecs: 30_000,
      });
      agents.set(key, agent);
    }
    return agent;
  }
  let cachedSession = null;
  let sessionLookup = null;
  function invalidateSession() {
    cachedSession = null;
    sessionLookup = null;
  }
  const resolveSession = () => {
    const now = Date.now();
    if (cachedSession && cachedSession.expiresAt > now) return cachedSession.value;
    if (!sessionLookup) {
      const lookup = Promise.resolve().then(getSession).then(value => {
        if (!enabled || sessionLookup !== lookup) throw new Error('The desktop session changed.');
        if (value?.origin && value?.cookie) cachedSession = { value, expiresAt: Date.now() + 5000 };
        return value;
      }).finally(() => { if (sessionLookup === lookup) sessionLookup = null; });
      sessionLookup = lookup;
    }
    return sessionLookup;
  };
  let pairing = null;
  let enabled = true;
  let listenedPort = 0;

  function pruneApprovals() {
    const now = Date.now();
    for (const [id, entry] of pendingApprovals) {
      if (entry.expires <= now) pendingApprovals.delete(id);
    }
  }

  function listPendingApprovals() {
    pruneApprovals();
    return [...pendingApprovals.values()]
      .filter(entry => entry.status === 'pending')
      .map(({ id, name, verificationCode: code, createdAt, expires, dpop }) => ({
        id, name, verificationCode: code, createdAt, expires, dpop,
      }));
  }

  async function readPairBody(req, res, limit = 2048) {
    if (!req.headers['content-type']?.startsWith('application/json')) {
      reply(res, 403, { error: 'Invalid pairing content type.' });
      return null;
    }
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > limit) {
        reply(res, 413, { error: 'Request is too large.' });
        return null;
      }
    }
    try {
      const value = JSON.parse(body);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      throw new Error();
    } catch {
      reply(res, 400, { error: 'Invalid request.' });
      return null;
    }
  }

  function checkDpop(req, { accessToken, expectedThumbprint, required = false }) {
    const header = req.headers.dpop;
    if (!header) {
      if (required) return { ok: false, reason: 'dpop_required' };
      return { ok: true, thumbprint: '', verificationCode: '' };
    }
    const candidateUrls = new Set();
    if (config.url) candidateUrls.add(buildRequestHtu(req, config.url));
    if (req.headers.host) {
      const pathOnly = String(req.url || '/').split('?')[0];
      candidateUrls.add('http://' + req.headers.host + pathOnly);
      candidateUrls.add('https://' + req.headers.host + pathOnly);
    }
    let lastError = { ok: false, reason: 'htu_mismatch' };
    for (const htu of candidateUrls) {
      const check = verifyDpopProof(header, {
        htm: req.method,
        htu,
        accessToken,
        expectedThumbprint,
        replayCache,
      });
      if (check.ok) return check;
      lastError = check;
      if (check.reason !== 'htu_mismatch') return check;
    }
    return lastError;
  }

  function buildDevice({ rawName, connectDeviceId, kind, proofKeyThumbprint, token }) {
    const cleanConnectId = typeof connectDeviceId === 'string' && connectDeviceId.trim()
      ? connectDeviceId.replace(/[\x00-\x1f]/g, '').trim().slice(0, 80)
      : '';
    const device = {
      id: randomUUID(),
      name: String(rawName || (kind === 'machine' ? 'Desktop' : 'Phone')).replace(/[\x00-\x1f]/g, '').slice(0, 48),
      digest: hash(token).toString('hex'),
      pairedAt: Date.now(),
      lastSeen: Date.now(),
      ...(kind === 'machine' ? { kind, permissions: normalizeMachinePermissions() } : {}),
      ...(proofKeyThumbprint ? {
        proofKeyThumbprint,
        verificationCode: verificationCode(proofKeyThumbprint),
      } : {}),
      ...(cleanConnectId ? { connectDeviceId: cleanConnectId } : {}),
    };
    return { device, cleanConnectId };
  }

  async function savePairedDevice(device, cleanConnectId) {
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
  }

  async function issuePairedDevice(res, rawName, connectDeviceId, kind, proofKeyThumbprint = '') {
    const token = secret();
    const { device, cleanConnectId } = buildDevice({ rawName, connectDeviceId, kind, proofKeyThumbprint, token });
    await savePairedDevice(device, cleanConnectId);
    if (enabled) {
      reply(res, 201, {
        token,
        deviceId: device.id,
        computerId: config.id,
        name: os.hostname(),
        dpop: Boolean(proofKeyThumbprint),
        ...(proofKeyThumbprint ? { verificationCode: device.verificationCode } : {}),
        ...(kind === 'machine' ? {
          protocolVersion: 2,
          capabilities: HOST_CAPABILITIES,
          endpoints: advertisedEndpoints,
          permissions: device.permissions,
        } : {}),
      });
    }
  }

  async function approvePendingMachine(id) {
    pruneApprovals();
    const entry = pendingApprovals.get(id);
    if (!entry || entry.status !== 'pending') throw new Error('This approval request expired or was already handled.');
    const token = secret();
    const { device } = buildDevice({
      rawName: entry.name,
      connectDeviceId: '',
      kind: 'machine',
      proofKeyThumbprint: entry.proofKeyThumbprint,
      token,
    });
    await savePairedDevice(device, '');
    entry.status = 'approved';
    entry.redeemPayload = {
      token,
      deviceId: device.id,
      computerId: config.id,
      name: os.hostname(),
      dpop: Boolean(entry.proofKeyThumbprint),
      ...(entry.proofKeyThumbprint ? { verificationCode: device.verificationCode } : {}),
      protocolVersion: 2,
      capabilities: HOST_CAPABILITIES,
      endpoints: advertisedEndpoints,
      permissions: device.permissions,
    };
    return listPendingApprovals();
  }

  function denyPendingMachine(id) {
    pruneApprovals();
    const entry = pendingApprovals.get(id);
    if (!entry) return listPendingApprovals();
    entry.status = 'denied';
    entry.redeemPayload = null;
    entry.expires = Math.min(entry.expires, Date.now() + 60_000);
    return listPendingApprovals();
  }

  async function pair(req, res, kind) {
    if (!pairing) return reply(res, 403, { error: 'Request a new code on the computer.' });
    const data = await readPairBody(req, res);
    if (!data) return;
    if (!enabled || !pairing || pairing.kind !== kind || pairing.expires <= Date.now() ||
        (kind === 'machine' && data.computerId !== config.id) || typeof data?.code !== 'string' ||
        !timingSafeEqual(hash(data.code), hash(pairing.code))) {
      return reply(res, 403, { error: 'This code is invalid, expired or already used. Scan a new one.' });
    }
    const dpopCheck = kind === 'machine'
      ? checkDpop(req, { required: false })
      : { ok: true, thumbprint: '', verificationCode: '' };
    if (!dpopCheck.ok) {
      return reply(res, 401, { error: 'Invalid proof key signature (' + dpopCheck.reason + ').' });
    }
    pairing = null;

    if (kind === 'machine' && config.requireMachineApproval === true) {
      pruneApprovals();
      const approvalId = randomUUID();
      const code = dpopCheck.verificationCode || verificationCode(approvalId);
      const entry = {
        id: approvalId,
        name: String(data.name || 'Desktop').replace(/[\x00-\x1f]/g, '').slice(0, 48),
        proofKeyThumbprint: dpopCheck.thumbprint || '',
        dpop: Boolean(dpopCheck.thumbprint),
        verificationCode: code,
        createdAt: Date.now(),
        expires: Date.now() + approvalTtlMs,
        status: 'pending',
        redeemPayload: null,
      };
      pendingApprovals.set(approvalId, entry);
      return reply(res, 202, {
        status: 'approval_pending',
        approvalId,
        computerId: config.id,
        name: os.hostname(),
        dpop: entry.dpop,
        verificationCode: code,
        expires: entry.expires,
      });
    }
    await issuePairedDevice(
      res,
      data.name,
      kind === 'machine' ? '' : data.deviceId || req.headers['x-eterx-device-id'],
      kind,
      dpopCheck.thumbprint || '',
    );
  }

  async function pairStatus(req, res) {
    pruneApprovals();
    const data = await readPairBody(req, res);
    if (!data) return;
    if (data.computerId !== config.id || typeof data.approvalId !== 'string') {
      return reply(res, 403, { error: 'Approval request not found.' });
    }
    const entry = pendingApprovals.get(data.approvalId);
    if (!entry) return reply(res, 404, { error: 'This approval request expired. Create a new link on the host.' });
    if (entry.proofKeyThumbprint) {
      const proof = checkDpop(req, { expectedThumbprint: entry.proofKeyThumbprint, required: true });
      if (!proof.ok) return reply(res, 401, { error: 'Proof key mismatch (' + proof.reason + ').' });
    }
    if (data.cancel === true) {
      pendingApprovals.delete(data.approvalId);
      return reply(res, 200, { status: 'cancelled' });
    }
    if (entry.status === 'pending') {
      return reply(res, 202, { status: 'approval_pending', verificationCode: entry.verificationCode, expires: entry.expires });
    }
    if (entry.status === 'denied') {
      pendingApprovals.delete(data.approvalId);
      return reply(res, 403, { error: 'Pairing was declined on the host computer.' });
    }
    if (entry.status === 'approved' && entry.redeemPayload) {
      const payload = entry.redeemPayload;
      pendingApprovals.delete(data.approvalId);
      return reply(res, 201, payload);
    }
    return reply(res, 404, { error: 'Approval request already redeemed.' });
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

  function extractAuthToken(req) {
    const raw = String(req.headers.authorization || '');
    const dpop = /^DPoP ([\w-]{43})$/.exec(raw);
    if (dpop) return { scheme: 'dpop', token: dpop[1] };
    const bearer = /^Bearer ([\w-]{43})$/.exec(raw);
    if (bearer) return { scheme: 'bearer', token: bearer[1] };
    return null;
  }

  async function handle(req, res) {
    if (!enabled || req.headers.origin || !req.url.startsWith('/api/')) return reply(res, 404, {});
    const route = req.url.split('?')[0].slice(5);
    if (route === 'remote/health' && req.method === 'GET') return reply(res, 200, { instance });
    if (route === 'remote/identity' && req.method === 'GET') {
      return reply(res, 200, {
        id: config.id,
        name: os.hostname(),
        protocolVersion: 2,
        instance,
        capabilities: HOST_CAPABILITIES,
        endpoints: advertisedEndpoints,
      });
    }
    if (route === 'remote/pair' && req.method === 'POST') return pair(req, res, 'phone');
    if (route === 'remote/machine-pair' && req.method === 'POST') return pair(req, res, 'machine');
    if (route === 'remote/machine-pair-status' && req.method === 'POST') return pairStatus(req, res);
    if (route === 'remote/connect-pair' && req.method === 'POST') return connectPair(req, res);

    const auth = extractAuthToken(req);
    const digest = auth && hash(auth.token);
    const device = digest && config.devices.find(d => timingSafeEqual(Buffer.from(d.digest, 'hex'), digest));
    if (!device) return reply(res, 401, { error: 'Access expired or revoked. Pair this device again.' });

    // A machine credential never enters the phone proxy, including settings,
    // provider management, global stop, or any other client's conversations.
    if (device.kind === 'machine') {
      if (route !== 'remote/machine' || req.method !== 'POST') return reply(res, 403, {});
      // DPoP-bound machines must always prove possession of their P-256 key.
      // Never downgrade a DPoP-bound credential to plain Bearer auth.
      if (device.proofKeyThumbprint) {
        if (auth.scheme !== 'dpop') {
          return reply(res, 401, { error: 'DPoP proof required for this machine credential.' });
        }
        const proof = checkDpop(req, {
          accessToken: auth.token,
          expectedThumbprint: device.proofKeyThumbprint,
          required: true,
        });
        if (!proof.ok) {
          return reply(res, 401, { error: 'Invalid DPoP proof (' + proof.reason + ').' });
        }
      }
      const input = await readPairBody(req, res, 512 * 1024);
      if (!input) return;
      if (!enabled || !config.devices.includes(device)) return reply(res, 401, {});
      if (input.computerId !== config.id) return reply(res, 409, { error: 'Machine identity changed.' });
      device.lastSeen = Date.now();
      if (input.action === 'unlink') {
        await updateDevices(devices => devices.filter(d => d.id !== device.id));
        revokeDevice(device.id);
        return reply(res, 200, { success: true });
      }
      const controller = new AbortController();
      sessions.set(res, device.id);
      res.on('close', () => { sessions.delete(res); controller.abort(); });
      try {
        const session = await resolveSession();
        if (!enabled || !config.devices.includes(device)) return reply(res, 401, {});
        const result = await serveMachine(session, device, input, controller.signal, { endpoints: advertisedEndpoints });
        if (!enabled || !config.devices.includes(device)) return reply(res, 401, {});
        return reply(res, 200, result);
      } catch (error) {
        const status = error.status || 503;
        return reply(res, status, { error: error.status ? error.message : 'The desktop runtime is unavailable.' });
      }
    }
    if (auth.scheme !== 'bearer') return reply(res, 401, { error: 'Access expired or revoked. Pair this device again.' });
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
    const session = await resolveSession();
    const { origin, cookie } = session;
    if (res.destroyed || req.aborted) return;
    if (!enabled || !config.devices.includes(device)) return reply(res, 401, {});
    device.lastSeen = Date.now();
    const headers = { cookie, 'x-eterx-client': 'mobile' };
    for (const h of ['accept', 'content-type', 'content-length', 'prefer', 'range']) {
      if (req.headers[h]) headers[h] = req.headers[h];
    }
    const isHttps = origin.startsWith('https:');
    const streaming = route === 'agent/poll' || (route === 'chat' && !/\brespond-async\b/i.test(headers.prefer || ''));
    let response;
    const request = (isHttps ? https : http).request(origin + req.url, {
      // Older phone clients submit task actions with POST. The desktop
      // applies individual actions through the same validated PATCH route.
      method: route === 'scheduled-tasks' && req.method === 'POST' ? 'PATCH' : req.method,
      headers, timeout: 180000,
      agent: pool(isHttps, streaming),
    }, upstream => {
      response = upstream;
      if (!enabled || res.destroyed || !config.devices.includes(device)) {
        upstream.destroy();
        return res.destroy();
      }
      if ((upstream.statusCode === 401 || upstream.statusCode === 403) && cachedSession?.value === session) cachedSession = null;
      if (upstream.statusCode >= 300 && upstream.statusCode < 400) {
        upstream.resume();
        return reply(res, 502, { error: 'Unexpected desktop redirect.' });
      }
      res.setHeader('Cache-Control', 'private, no-store, no-transform');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      if (streaming) {
        res.setHeader('X-Accel-Buffering', 'no');
        res.socket?.setNoDelay(true);
        res.socket?.setKeepAlive(true, 30_000);
      }
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'preference-applied', 'retry-after']) {
        if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
      }
      res.writeHead(upstream.statusCode);
      res.flushHeaders();
      upstream.once('aborted', () => res.destroy());
      upstream.once('error', () => res.destroy()).pipe(res);
    });
    sessions.set(res, device.id);
    res.once('close', () => {
      sessions.delete(res);
      if (res.writableFinished) return;
      req.unpipe(request);
      response?.destroy();
      request.destroy();
    });
    request.once('timeout', () => request.destroy(new Error('Desktop response timed out.')));
    request.once('error', () => {
      if (res.destroyed || res.writableEnded) return;
      if (cachedSession?.value === session) cachedSession = null;
      reply(res, 502, { error: 'Desktop runtime is unavailable.' });
    });
    req.once('error', () => request.destroy()).pipe(request);
  }

  const server = http.createServer({ headersTimeout: 15000, requestTimeout: 120000 }, (req, res) => {
    handle(req, res).catch(() => reply(res, 503, { error: 'Unable to reach the desktop session.' }));
  });
  server.maxConnections = 96;

  function closePrivateListener(address) {
    const entry = privateServers.get(address);
    if (!entry) return;
    privateServers.delete(address);
    try { entry.listener.close(); } catch {}
    for (const socket of entry.sockets) socket.destroy();
  }

  function closePrivateListeners() {
    listenerRevision++;
    binding = null;
    for (const address of privateServers.keys()) closePrivateListener(address);
    advertisedEndpoints = [];
  }

  // Simultaneous PrivateNetworkListener (matches T3 Code's PrivateNetworkListener.ts).
  // Binds per private IPv4 / Tailscale interface and rejects any socket whose local
  // or remote address is not private/Tailscale IPv4 (no link-local 169.254.*).
  function syncPrivateListeners(shouldListen) {
    if (!shouldListen || !enabled || !listenedPort || config.method === 'lan') {
      closePrivateListeners();
      return Promise.resolve([]);
    }
    if (binding) return binding;
    const pending = bindPrivateListeners().finally(() => {
      if (binding === pending) binding = null;
    });
    binding = pending;
    return pending;
  }

  async function bindPrivateListeners() {
    const revision = ++listenerRevision;
    const wantAddresses = listPrivateAddresses({ tailscaleOnly: process.platform === 'linux' });
    const wanted = new Set(wantAddresses.map(iface => iface.address));
    // Reconcile after sleep or VPN changes. Rebinding unchanged addresses
    // would interrupt clients reading a response on the existing socket.
    for (const address of privateServers.keys()) {
      if (!wanted.has(address)) closePrivateListener(address);
    }
    const publish = () => {
      advertisedEndpoints = wantAddresses.filter(iface => privateServers.has(iface.address)).map(iface => ({
        origin: 'http://' + iface.address + ':' + listenedPort,
        kind: iface.kind,
        label: iface.name,
      }));
    };
    publish();
    for (const iface of wantAddresses) {
      if (!enabled || revision !== listenerRevision) return advertisedEndpoints;
      if (privateServers.has(iface.address)) continue;
      const sockets = new Set();
      const listener = net.createServer({ noDelay: true }, socket => {
        if (!enabled || privateServers.get(iface.address)?.listener !== listener || !isPrivatePeer(socket)) {
          socket.destroy();
          return;
        }
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
        server.emit('connection', socket);
      });
      listener.on('error', () => {});
      const boundPort = await new Promise(resolve => {
        const onErr = () => resolve(0);
        listener.once('error', onErr);
        listener.listen(listenedPort, iface.address, () => {
          listener.removeListener('error', onErr);
          const addr = listener.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });
      if (boundPort > 0 && enabled && revision === listenerRevision) {
        privateServers.set(iface.address, { listener, sockets });
      } else {
        try { listener.close(); } catch {}
      }
    }
    if (enabled && revision === listenerRevision) publish();
    return advertisedEndpoints;
  }

  return {
    instance,
    listen: async () => {
      listenedPort = await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port || 0, config.address, () => resolve(server.address().port));
      });
      await syncPrivateListeners(config.privateNetwork !== false);
      return listenedPort;
    },
    setPrivateNetwork: enabledFlag => syncPrivateListeners(Boolean(enabledFlag)),
    invalidateSession,
    get endpoints() {
      return advertisedEndpoints;
    },
    issue(kind = 'phone') { pairing = { kind, code: secret(), expires: Date.now() + 300000 }; },
    cancel() { pairing = null; },
    get pairing() {
      if (!pairing || pairing.expires <= Date.now()) return null;
      if (pairing.kind === 'machine') {
        const query = new URLSearchParams({ host: config.url, name: os.hostname(), id: config.id });
        const fragment = new URLSearchParams({ code: pairing.code });
        return { kind: 'machine', uri: 'eterx://machine?' + query + '#' + fragment, expires: pairing.expires };
      }
      const query = new URLSearchParams({ host: config.url, name: os.hostname(), code: pairing.code });
      return { uri: 'eterx://pair?' + query, expires: pairing.expires };
    },
    get pendingApprovals() {
      return listPendingApprovals();
    },
    approveMachine: approvePendingMachine,
    denyMachine: denyPendingMachine,
    revoke: revokeDevice,
    close() {
      enabled = false;
      pairing = null;
      pendingApprovals.clear();
      invalidateSession();
      for (const res of sessions.keys()) res.destroy();
      sessions.clear();
      closePrivateListeners();
      server.close();
      server.closeAllConnections();
      for (const agent of agents.values()) agent.destroy();
      agents.clear();
    },
  };
}
module.exports = { createGateway, interfaces };
