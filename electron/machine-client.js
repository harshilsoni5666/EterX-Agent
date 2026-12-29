'use strict';
const fs = require('node:fs/promises');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { hostname } = require('node:os');
const {
  PRIVATE_IPV4_RE,
  TAILSCALE_IPV4_RE,
  LINK_LOCAL_RE,
  readHostResources,
  validId,
} = require('./machine-host');
const { createDpopIdentity, signDpopProof, verificationCode } = require('./machine-dpop');

const SECRET_RE = /^[\w-]{43}$/;
const CHECKED_IDENTITY_TTL_MS = 5000;
const ROUTE_KIND_RANK = { lan: 0, tailscale: 1, https: 2 };
const active = task => ['starting', 'running', 'stopping'].includes(task.status);
const cleanName = value => String(value || '').replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 64);
const errorText = error => error instanceof Error ? error.message : 'Could not reach the machine.';
const brief = task => ({
  id: task.id, machineId: task.machineId, threadId: task.threadId, parent: task.parent, agent: task.agent,
  status: task.status, title: task.prompt.slice(0, 100), createdAt: task.createdAt, endedAt: task.endedAt,
  workspacePath: task.workspacePath, modelKey: task.modelKey, routeKind: task.routeKind,
});

function inferRouteKind(origin) {
  try {
    const url = new URL(origin);
    if (url.protocol === 'https:') return 'https';
    if (TAILSCALE_IPV4_RE.test(url.hostname) || url.hostname.endsWith('.ts.net')) return 'tailscale';
    return 'lan';
  } catch {
    return 'lan';
  }
}

function validateRouteOrigin(rawOrigin) {
  let host;
  try { host = new URL(String(rawOrigin || '').trim()); } catch { throw new Error('Enter a valid route address.'); }
  if (host.username || host.password || host.pathname !== '/' || host.search || host.hash) {
    throw new Error('Route must be an origin without path, query, or credentials.');
  }
  const isHttps = host.protocol === 'https:';
  const isPrivateHttp = host.protocol === 'http:' && Boolean(host.port) && net.isIPv4(host.hostname) &&
    !LINK_LOCAL_RE.test(host.hostname) && PRIVATE_IPV4_RE.test(host.hostname);
  if (!isHttps && !isPrivateHttp) {
    throw new Error('Routes must use HTTPS, or HTTP with a port on a private LAN/Tailscale IPv4 address.');
  }
  return { origin: host.origin, kind: inferRouteKind(host.origin), isHttps };
}

function parseMachineLink(link) {
  try {
    if (typeof link !== 'string' || link.length > 4096) throw new Error();
    const uri = new URL(link.trim());
    const hostRaw = uri.searchParams.get('host');
    const hashParams = new URLSearchParams(uri.hash ? uri.hash.slice(1) : '');
    // Prefer URL fragment (#code=...) matching T3 Code hygiene, with legacy ?code= fallback.
    const code = hashParams.get('code') || uri.searchParams.get('code');
    const id = uri.searchParams.get('id');
    if (uri.protocol !== 'eterx:' || uri.host !== 'machine' || uri.username || uri.password ||
        uri.pathname || !validId(id) || !SECRET_RE.test(code || '')) throw new Error();
    const validated = validateRouteOrigin(hostRaw);
    return {
      id,
      origin: validated.origin,
      kind: validated.kind,
      code,
      name: cleanName(uri.searchParams.get('name')),
    };
  } catch {
    throw new Error('Paste a machine link from Settings → Machines on the other EterX desktop.');
  }
}

function encryptedStore(file, safeStorage) {
  async function secure() {
    if (!await safeStorage.isAsyncEncryptionAvailable() || (process.platform === 'linux' &&
        ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))) {
      throw new Error('Unlock the system keychain to manage machines.');
    }
  }
  return {
    secure,
    async read() {
      const bytes = await fs.readFile(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (!bytes) return { machines: [], tasks: [] };
      await secure();
      return JSON.parse((await safeStorage.decryptStringAsync(bytes)).result);
    },
    async write(state) {
      await secure();
      const bytes = await safeStorage.encryptStringAsync(JSON.stringify(state));
      await fs.writeFile(file + '.tmp', bytes, { mode: 0o600 });
      await fs.rename(file + '.tmp', file);
    },
  };
}

function jitteredBackoffMs(attempt, random = Math.random) {
  const ceiling = Math.min(60_000, 1_000 * Math.pow(2, Math.max(0, Math.min(attempt, 10))));
  return Math.round(ceiling / 2 + (ceiling / 2) * random());
}

function routeUsable(route) {
  if (!route || typeof route.origin !== 'string') return false;
  if (route.origin.startsWith('https:')) return true;
  return route.trustHttp === true;
}

function normalizeMachine(raw) {
  const routes = Array.isArray(raw.routes) && raw.routes.length
    ? raw.routes.filter(r => r && typeof r.origin === 'string').map(r => ({
        id: r.id || randomUUID(),
        origin: r.origin,
        kind: r.kind || inferRouteKind(r.origin),
        trustHttp: r.origin.startsWith('https:') ? false : r.trustHttp === true,
        learned: r.learned === true,
        label: r.label ? cleanName(r.label) : '',
      }))
    : [{
        id: 'primary',
        origin: raw.origin,
        kind: inferRouteKind(raw.origin),
        trustHttp: raw.origin.startsWith('http:'),
        learned: false,
        label: '',
      }];
  return {
    ...raw,
    routes,
    origin: routes[0]?.origin || raw.origin,
    pinned: raw.pinned === true,
    dpop: raw.dpop === true,
    verificationCode: raw.verificationCode || '',
    lastWorkspacePath: typeof raw.lastWorkspacePath === 'string' ? raw.lastWorkspacePath : '',
    lastModelKey: typeof raw.lastModelKey === 'string' ? raw.lastModelKey : '',
  };
}

function mergeDiscoveredEndpoints(routes, endpoints) {
  if (!Array.isArray(endpoints) || !endpoints.length) return routes;
  const known = new Set(routes.map(route => route.origin));
  const additions = [];
  for (const endpoint of endpoints) {
    if (!endpoint || typeof endpoint.origin !== 'string') continue;
    let validated;
    try { validated = validateRouteOrigin(endpoint.origin); } catch { continue; }
    if (known.has(validated.origin)) continue;
    known.add(validated.origin);
    additions.push({
      id: randomUUID(),
      origin: validated.origin,
      kind: endpoint.kind === 'tailscale' ? 'tailscale' : validated.kind,
      // Never auto-trust a learned plain-HTTP route for sending credentials paired over HTTPS.
      trustHttp: false,
      learned: true,
      label: cleanName(endpoint.label),
    });
  }
  return additions.length ? [...routes, ...additions] : routes;
}

async function readBoundedJson(response, maxBytes = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const part of response.body || []) {
    size += part.byteLength;
    if (size > maxBytes) throw new Error('Machine response was too large.');
    chunks.push(part);
  }
  let result;
  try {
    const bytes = chunks.length === 1
      ? Buffer.from(chunks[0].buffer, chunks[0].byteOffset, chunks[0].byteLength)
      : Buffer.concat(chunks, size);
    result = JSON.parse(bytes.toString('utf8'));
  } catch { /* tunnel error HTML */ }
  return result;
}

async function defaultHttpPost(origin, routePath, auth, body, signal, timeoutMs) {
  const controller = AbortSignal.timeout(timeoutMs || (body?.action === 'start' ? 40000 : 12000));
  const headers = { 'content-type': 'application/json' };
  if (auth?.token) {
    headers.authorization = (auth.scheme === 'dpop' ? 'DPoP ' : 'Bearer ') + auth.token;
  }
  if (auth?.dpopProof) {
    headers.dpop = auth.dpopProof;
  }
  const response = await fetch(origin + routePath, {
    method: 'POST', redirect: 'error', credentials: 'omit',
    signal: signal ? AbortSignal.any([controller, signal]) : controller,
    headers,
    body: JSON.stringify(body),
  }).catch(() => { throw new Error('Machine offline. Check its network and Remote access.'); });
  const result = await readBoundedJson(response);
  if (!response.ok) {
    const reason = response.status === 401
      ? (typeof result?.error === 'string' && result.error.includes('DPoP') ? result.error : 'Access revoked. Remove this machine and pair again.')
      : typeof result?.error === 'string' ? result.error.slice(0, 1000) : 'Host unavailable. Check Remote access.';
    throw Object.assign(new Error(reason), { status: response.status, rejected: Boolean(result?.error) });
  }
  if (!result || typeof result !== 'object') throw new Error('Unexpected machine response.');
  return { status: response.status, data: result };
}

async function defaultHttpGet(origin, routePath, signal, timeoutMs = 6000) {
  const controller = AbortSignal.timeout(timeoutMs);
  const response = await fetch(origin + routePath, {
    method: 'GET', redirect: 'error', credentials: 'omit',
    signal: signal ? AbortSignal.any([controller, signal]) : controller,
  }).catch(() => { throw new Error('Machine offline. Check its network and Remote access.'); });
  const result = await readBoundedJson(response, 256 * 1024);
  if (!response.ok) {
    throw Object.assign(new Error('Identity endpoint unavailable.'), { status: response.status });
  }
  return result;
}

// Adapted from T3 Code's client-runtime supervisor + RemoteDelegation follower:
// - Identity-first check before sending credentials on any route (no plain-HTTP cache).
// - ES256 DPoP proof-of-possession per paired desktop (zero downgrade to Bearer).
// - Multi-route failover + latency diagnosis + jittered backoff + wake() probes.
// - Durable persist-before-dispatch so ambiguous starts only poll, never replay.
function createMachineClient({
  store, localId, notify = () => {}, request, getRequest, now = Date.now, confirmDelegate, onTaskEvent,
}) {
  // Support legacy test injection of request(origin, token, body, signal) cleanly.
  const isLegacyRequest = typeof request === 'function' && request.length <= 4;
  const httpPost = isLegacyRequest
    ? async (origin, routePath, auth, body, signal) => {
        const data = await request(origin, auth?.token || null, body, signal);
        return { status: data?.status === 'approval_pending' ? 202 : 200, data };
      }
    : (request || defaultHttpPost);
  const httpGet = isLegacyRequest
    ? null
    : (getRequest || defaultHttpGet);

  let state;
  let loading;
  let closed = false;
  let writes = Promise.resolve();
  const live = new Map();
  const connections = new Map();
  const routeStats = new Map();
  const diagnoses = new Map();
  const verifiedIdentities = new Map();
  const pendingPairs = new Map();
  const timers = new Map();
  const pending = new Set();
  const stopping = new Map();
  const routeProbes = new WeakMap();
  const notifiedTasks = new Map();
  const lifetime = new AbortController();

  const lookup = id => {
    const machine = state.machines.find(item => item.id === id);
    if (!machine) throw new Error('Machine is no longer paired.');
    return machine;
  };
  const findTask = id => {
    const task = state.tasks.find(item => item.id === id);
    if (!task) throw new Error('Machine task not found.');
    return task;
  };
  function commit(change) {
    const next = writes.then(async () => {
      const updated = change(state);
      if (updated === state) return;
      await store.write(updated);
      state = updated;
      notify();
    });
    writes = next.catch(() => {});
    return next;
  }
  function emitTaskEvent(type, task, machine) {
    const key = task.id + ':' + type;
    if (notifiedTasks.get(task.id) === type) return;
    notifiedTasks.set(task.id, type);
    if (notifiedTasks.size > 300) {
      const oldest = notifiedTasks.keys().next().value;
      if (oldest) notifiedTasks.delete(oldest);
    }
    try { onTaskEvent?.({ type, key, task: brief(task), machine: machine ? { id: machine.id, name: machine.name } : undefined }); } catch {}
  }

  function load() {
    return loading ??= store.read().then(async saved => {
      const normalized = {
        ...saved,
        machines: Array.isArray(saved?.machines) ? saved.machines.map(normalizeMachine) : [],
        tasks: Array.isArray(saved?.tasks) ? saved.tasks : [],
      };
      if (!normalized.dpop?.privatePkcs8 || !normalized.dpop?.publicJwk) {
        normalized.dpop = createDpopIdentity();
        // Best-effort persist; if keychain isn't ready yet we still hold it in memory for this session.
        await store.write(normalized).catch(() => {});
      }
      state = normalized;
      for (const task of normalized.tasks.filter(active)) schedule(task.id, 0);
    }).catch(error => { loading = null; throw error; });
  }

  function routeKey(machineId, origin) {
    return machineId + '\0' + origin;
  }

  function orderedUsableRoutes(machine) {
    const activeRouteId = connections.get(machine.id)?.activeRouteId;
    const usable = machine.routes.filter(routeUsable);
    return [...usable].sort((a, b) => {
      // Try last working route first only among already-online routes, otherwise follow route order + kind rank.
      if (a.id === activeRouteId) return -1;
      if (b.id === activeRouteId) return 1;
      return machine.routes.indexOf(a) - machine.routes.indexOf(b);
    });
  }

  function snapshot() {
    return {
      localName: hostname(),
      clientVerificationCode: state?.dpop?.thumbprint ? (state.dpop.verificationCode || verificationCode(state.dpop.thumbprint)) : '',
      machines: (state?.machines || []).map(machine => {
        const conn = connections.get(machine.id);
        const activeRoute = machine.routes.find(r => r.id === conn?.activeRouteId) || machine.routes[0];
        return {
          id: machine.id,
          name: machine.name,
          origin: activeRoute?.origin || machine.origin,
          agents: Boolean(machine.agents),
          pinned: Boolean(machine.pinned),
          dpop: Boolean(machine.dpop),
          verificationCode: machine.verificationCode || '',
          lastWorkspacePath: machine.lastWorkspacePath || '',
          lastModelKey: machine.lastModelKey || '',
          capabilities: conn?.capabilities || machine.capabilities || null,
          permissions: conn?.permissions || machine.permissions || null,
          resources: conn?.resources || null,
          status: 'unknown',
          ...conn,
          routes: machine.routes.map(route => ({
            ...route,
            active: route.id === conn?.activeRouteId,
            ...routeStats.get(routeKey(machine.id, route.origin)),
          })),
          diagnosis: diagnoses.get(machine.id) || null,
        };
      }),
      tasks: (state?.tasks || []).map(task => {
        const view = live.get(task.id);
        return {
          ...brief(task),
          needsInput: !!(view?.approvals?.length || view?.questions?.length),
          offline: !!view?.error,
          retryAt: view?.retryAt,
          phase: view?.phase,
        };
      }),
    };
  }

  function buildAuth(origin, routePath, token, useDpop) {
    if (!token) {
      return state?.dpop && useDpop
        ? { dpopProof: signDpopProof(state.dpop, { htm: 'POST', htu: origin + routePath, now }) }
        : {};
    }
    if (useDpop && state?.dpop) {
      return {
        scheme: 'dpop',
        token,
        dpopProof: signDpopProof(state.dpop, { htm: 'POST', htu: origin + routePath, accessToken: token, now }),
      };
    }
    return { scheme: 'bearer', token };
  }

  async function verifyIdentityOnRoute(machineId, route) {
    if (!httpGet) return { ok: true, skipped: true, latencyMs: 0, endpoints: [] };
    const isHttps = route.origin.startsWith('https:');
    const cacheKey = routeKey(machineId, route.origin);
    if (isHttps) {
      const cached = verifiedIdentities.get(cacheKey);
      if (cached && cached.expiresAt > now()) {
        // Single-use cache entry matching T3 Code's CHECKED_DESCRIPTOR_TTL invariant.
        verifiedIdentities.delete(cacheKey);
        return cached.result;
      }
    }
    const startedAt = now();
    try {
      const info = await httpGet(route.origin, '/api/remote/identity', lifetime.signal, 5000);
      const latencyMs = Math.max(0, now() - startedAt);
      if (!info || typeof info !== 'object' || info.id !== machineId) {
        throw Object.assign(new Error('Another machine answered at ' + route.origin + '. Credentials were not sent.'), { status: 409, rejected: true });
      }
      const result = { ok: true, latencyMs, capabilities: info.capabilities, endpoints: info.endpoints || [] };
      return result;
    } catch (error) {
      if (error.status === 404) {
        // Older host without /api/remote/identity — allow check/call to proceed over HTTPS or explicitly trusted HTTP.
        return { ok: true, legacy: true, latencyMs: Math.max(0, now() - startedAt), endpoints: [] };
      }
      throw error;
    }
  }

  async function mergeLearned(machineId, endpoints) {
    if (!Array.isArray(endpoints) || !endpoints.length) return;
    const machine = state.machines.find(item => item.id === machineId);
    if (!machine) return;
    const merged = mergeDiscoveredEndpoints(machine.routes, endpoints);
    if (merged === machine.routes) return;
    await commit(current => {
      const paired = current.machines.find(item => item.id === machineId);
      if (!paired || paired.token !== machine.token) return current;
      const routes = paired === machine ? merged : mergeDiscoveredEndpoints(paired.routes, endpoints);
      if (routes === paired.routes) return current;
      return { ...current, machines: current.machines.map(item => item === paired ? { ...item, routes } : item) };
    }).catch(() => {});
  }

  async function sendOnRoute(machine, route, input) {
    const { id, token } = machine;
    const startedAt = now();
    const idCheck = await verifyIdentityOnRoute(id, route);
    // Pairing or network trust can change during an identity lookup.
    const latest = lookup(id);
    if (closed || latest.token !== token ||
        !latest.routes.some(entry => entry.origin === route.origin && routeUsable(entry))) {
      throw Object.assign(new Error('Machine access changed.'), { status: 409, rejected: true });
    }
    const idMs = idCheck.latencyMs;
    const authStartedAt = now();
    const auth = buildAuth(route.origin, '/api/remote/machine', token, Boolean(machine.dpop));
    const response = await httpPost(route.origin, '/api/remote/machine', auth, { ...input, computerId: id }, lifetime.signal);
    const totalMs = Math.max(0, now() - startedAt);
    const authMs = Math.max(0, now() - authStartedAt);
    const result = response.data;
    if (lookup(id).token !== token) throw new Error('Machine pairing changed.');
    if (input.action === 'check' && result.id !== id) throw new Error('Machine identity changed.');

    if (route.origin.startsWith('https:') && !idCheck.legacy) {
      verifiedIdentities.set(routeKey(id, route.origin), {
        expiresAt: now() + CHECKED_IDENTITY_TTL_MS,
        result: { ok: true, latencyMs: idMs, capabilities: result.capabilities || idCheck.capabilities, endpoints: result.endpoints || idCheck.endpoints || [] },
      });
    }
    routeStats.set(routeKey(id, route.origin), { status: 'online', latencyMs: totalMs, lastSeen: now(), lastError: '' });
    const prevConn = connections.get(id);
    const changed = prevConn?.status !== 'online' || prevConn?.activeRouteId !== route.id;
    connections.set(id, {
      status: 'online',
      lastSeen: now(),
      latencyMs: totalMs,
      activeRouteId: route.id,
      activeRouteKind: route.kind,
      capabilities: result.capabilities || idCheck.capabilities || prevConn?.capabilities,
      permissions: result.permissions || prevConn?.permissions,
      resources: result.resources || prevConn?.resources,
    });
    if (input.action === 'check') {
      diagnoses.set(id, {
        checkedAt: now(),
        routeOrigin: route.origin,
        routeKind: route.kind,
        latencyMs: totalMs,
        steps: [
          { id: 'identity', label: 'Identity check', status: idCheck.legacy ? 'skipped' : 'ok', ms: idMs, detail: idCheck.legacy ? 'Legacy host without identity endpoint' : 'Matched ' + id.slice(0, 8) },
          { id: 'auth', label: machine.dpop ? 'Authentication & DPoP' : 'Authentication', status: 'ok', ms: authMs, detail: machine.dpop ? 'ES256 proof verified' : 'Bearer credential accepted' },
          { id: 'runtime', label: 'Host runtime', status: 'ok', ms: totalMs, detail: result.name || 'Ready' },
        ],
      });
    }
    if (result.endpoints?.length) void mergeLearned(id, result.endpoints);
    else if (idCheck.endpoints?.length) void mergeLearned(id, idCheck.endpoints);
    if (changed) notify();
    return { result, route };
  }

  async function send(machine, input) {
    if (closed) throw new Error('EterX is closing.');
    const routes = orderedUsableRoutes(machine);
    if (!routes.length) {
      throw new Error('No trusted route available. Trust a route or pair over HTTPS.');
    }
    let lastError;
    for (const route of routes) {
      try {
        const { result } = await sendOnRoute(machine, route, input);
        return result;
      } catch (error) {
        routeStats.set(routeKey(machine.id, route.origin), {
          status: error.status === 401 ? 'revoked' : 'offline',
          lastError: errorText(error),
          lastSeen: routeStats.get(routeKey(machine.id, route.origin))?.lastSeen,
        });
        lastError = error;
        // Stop immediately on auth/identity/validation errors — never failover across hosts for those.
        if (error.status && error.status < 502) break;
      }
    }
    if (state.machines.find(item => item.id === machine.id)?.token === machine.token &&
        (!lastError.status || lastError.status === 401 || lastError.status >= 500)) {
      const prev = connections.get(machine.id);
      connections.set(machine.id, {
        ...prev,
        status: lastError.status === 401 ? 'revoked' : 'offline',
        lastSeen: prev?.lastSeen,
        error: errorText(lastError),
      });
      if (input.action === 'check') {
        const route = routes[0];
        const identityFailed = lastError.status === 409;
        const authFailed = lastError.status === 401;
        diagnoses.set(machine.id, {
          checkedAt: now(),
          routeOrigin: route.origin,
          routeKind: route.kind,
          steps: [
            { id: 'identity', label: 'Identity check', status: identityFailed ? 'fail' : authFailed ? 'ok' : 'fail', detail: identityFailed ? errorText(lastError) : authFailed ? 'Matched host' : errorText(lastError) },
            { id: 'auth', label: machine.dpop ? 'Authentication & DPoP' : 'Authentication', status: authFailed ? 'fail' : 'skipped', detail: authFailed ? errorText(lastError) : undefined },
            { id: 'runtime', label: 'Host runtime', status: 'skipped' },
          ],
        });
      }
      notify();
    }
    throw lastError;
  }

  function probeAllRoutes(machine) {
    const pendingProbe = routeProbes.get(machine);
    if (pendingProbe) return pendingProbe;
    const probe = probeRoutes(machine).finally(() => routeProbes.delete(machine));
    routeProbes.set(machine, probe);
    return probe;
  }

  async function probeRoutes(machine) {
    const usable = machine.routes.filter(routeUsable);
    if (!usable.length) return send(machine, { action: 'check' });
    const results = await Promise.all(usable.map(async route => {
      try {
        const out = await sendOnRoute(machine, route, { action: 'check' });
        return { ok: true, route, latencyMs: routeStats.get(routeKey(machine.id, route.origin))?.latencyMs ?? 99999, out };
      } catch (error) {
        routeStats.set(routeKey(machine.id, route.origin), {
          status: error.status === 401 ? 'revoked' : 'offline',
          lastError: errorText(error),
          lastSeen: routeStats.get(routeKey(machine.id, route.origin))?.lastSeen,
        });
        return { ok: false, route, error };
      }
    }));
    const winners = results.filter(item => item.ok).sort((a, b) => {
      const rankDiff = (ROUTE_KIND_RANK[a.route.kind] ?? 3) - (ROUTE_KIND_RANK[b.route.kind] ?? 3);
      if (Math.abs(a.latencyMs - b.latencyMs) > 25) return a.latencyMs - b.latencyMs;
      return rankDiff || a.latencyMs - b.latencyMs;
    });
    if (winners.length) {
      const best = winners[0];
      const prev = connections.get(machine.id);
      connections.set(machine.id, {
        ...prev,
        status: 'online',
        lastSeen: now(),
        latencyMs: best.latencyMs,
        activeRouteId: best.route.id,
        activeRouteKind: best.route.kind,
        error: '',
      });
      notify();
      return best.out.result;
    }
    const authError = results.find(item => item.error?.status === 401)?.error;
    const identityError = results.find(item => item.error?.status === 409)?.error;
    const chosen = authError || identityError || results[0].error;
    const prev = connections.get(machine.id);
    connections.set(machine.id, {
      ...prev,
      status: chosen?.status === 401 ? 'revoked' : 'offline',
      error: errorText(chosen),
    });
    diagnoses.set(machine.id, {
      checkedAt: now(),
      routeOrigin: usable[0].origin,
      routeKind: usable[0].kind,
      steps: [
        { id: 'identity', label: 'Identity check', status: authError ? 'ok' : 'fail', detail: errorText(chosen) },
        { id: 'auth', label: machine.dpop ? 'Authentication & DPoP' : 'Authentication', status: authError ? 'fail' : 'skipped', detail: authError ? errorText(authError) : undefined },
        { id: 'runtime', label: 'Host runtime', status: 'skipped' },
      ],
    });
    notify();
    throw chosen;
  }

  async function finalizePairedMachine({ id, origin, kind, name, result, trustHttp }) {
    if (result.computerId !== id || !validId(result.deviceId) || !SECRET_RE.test(result.token)) {
      throw new Error('Invalid machine identity.');
    }
    const baseRoutes = [{
      id: randomUUID(),
      origin,
      kind,
      trustHttp: origin.startsWith('http:') ? Boolean(trustHttp) : false,
      learned: false,
      label: '',
    }];
    const routes = mergeDiscoveredEndpoints(baseRoutes, result.endpoints);
    const machine = {
      id,
      origin,
      routes,
      token: result.token,
      name: cleanName(name) || cleanName(result.name) || 'Machine',
      agents: false,
      pinned: false,
      dpop: Boolean(result.dpop),
      verificationCode: result.verificationCode || (result.dpop && state.dpop?.verificationCode) || '',
      capabilities: result.capabilities || null,
      permissions: result.permissions || null,
      lastWorkspacePath: '',
      lastModelKey: '',
    };
    try {
      await commit(current => {
        if (current.machines.some(item => item.id === id)) throw new Error('Already paired.');
        return { ...current, machines: [...current.machines, machine] };
      });
    } catch (error) {
      const auth = buildAuth(origin, '/api/remote/machine', machine.token, machine.dpop);
      await httpPost(origin, '/api/remote/machine', auth, { computerId: id, action: 'unlink' }, lifetime.signal).catch(() => {});
      throw error;
    }
    connections.set(id, {
      status: 'online',
      lastSeen: now(),
      activeRouteId: routes[0].id,
      activeRouteKind: routes[0].kind,
      capabilities: machine.capabilities,
      permissions: machine.permissions,
    });
    notify();
    return snapshot();
  }

  async function pair(input) {
    const parsed = parseMachineLink(input.link);
    const { id, origin, kind, code } = parsed;
    if (id === await localId()) throw new Error('Choose a different computer. This is your own pairing link.');
    if (state.machines.some(machine => machine.id === id)) throw new Error('Already paired. Remove this machine before pairing it again.');
    if (origin.startsWith('http:') && input.trustNetwork !== true) throw new Error('Confirm that you trust this network first.');
    await store.secure();
    if (!state.dpop) {
      await commit(current => ({ ...current, dpop: current.dpop || createDpopIdentity() }));
    }
    // Verify the remote host's identity before sending the one-time pairing code or DPoP proof.
    await verifyIdentityOnRoute(id, { origin, kind });
    const auth = buildAuth(origin, '/api/remote/machine-pair', null, true);
    const response = await httpPost(origin, '/api/remote/machine-pair', auth, {
      computerId: id, code, name: hostname(),
    }, lifetime.signal);
    if (response.status === 202 && response.data?.status === 'approval_pending') {
      const approvalId = response.data.approvalId;
      const pendingInfo = {
        approvalId,
        id,
        origin,
        kind,
        name: cleanName(input.name) || cleanName(response.data.name) || parsed.name || 'Machine',
        trustHttp: origin.startsWith('http:') && input.trustNetwork === true,
        verificationCode: response.data.verificationCode || state.dpop.verificationCode,
        expires: response.data.expires || now() + 600_000,
      };
      pendingPairs.set(approvalId, pendingInfo);
      return { approvalPending: true, approval: { ...pendingInfo } };
    }
    return finalizePairedMachine({
      id, origin, kind, name: input.name || parsed.name, result: response.data,
      trustHttp: input.trustNetwork === true,
    });
  }

  async function pollPair(input) {
    const entry = pendingPairs.get(input.approvalId);
    if (!entry) throw new Error('Approval request expired. Paste a new link.');
    const auth = buildAuth(entry.origin, '/api/remote/machine-pair-status', null, true);
    try {
      const response = await httpPost(entry.origin, '/api/remote/machine-pair-status', auth, {
        computerId: entry.id,
        approvalId: entry.approvalId,
        cancel: input.cancel === true,
      }, lifetime.signal);
      if (input.cancel === true) {
        pendingPairs.delete(entry.approvalId);
        return { cancelled: true };
      }
      if (response.status === 202 && response.data?.status === 'approval_pending') {
        return { approvalPending: true, approval: { ...entry, expires: response.data.expires || entry.expires } };
      }
      pendingPairs.delete(entry.approvalId);
      const stateSnapshot = await finalizePairedMachine({
        id: entry.id, origin: entry.origin, kind: entry.kind, name: entry.name,
        result: response.data, trustHttp: entry.trustHttp,
      });
      return { paired: true, state: stateSnapshot };
    } catch (error) {
      if (error.status === 403 || error.status === 404 || error.status === 401) {
        pendingPairs.delete(entry.approvalId);
      }
      throw error;
    }
  }

  const update = (id, fields) => commit(current => {
    const task = current.tasks.find(item => item.id === id);
    if (!task || !active(task) || (fields.status === 'running' && task.status !== 'starting')) return current;
    return { ...current, tasks: current.tasks.map(item => item === task ? { ...task, ...fields } : item) };
  });
  function markStopping(tasks) {
    const ids = new Set(tasks.map(task => task.id));
    return commit(current => {
      let changed = false;
      const next = current.tasks.map(task => {
        if (!ids.has(task.id) || !active(task) || task.status === 'stopping') return task;
        changed = true;
        return { ...task, status: 'stopping' };
      });
      return changed ? { ...current, tasks: next } : current;
    });
  }
  const target = task => ({ threadId: task.threadId, runId: task.id });
  function requestStop(machine, task) {
    const inFlight = stopping.get(task.id);
    if (inFlight) return inFlight;
    const request = send(machine, { action: 'stop', ...target(task) }).finally(() => stopping.delete(task.id));
    stopping.set(task.id, request);
    return request;
  }
  function schedule(id, delay) {
    if (closed) return;
    clearTimeout(timers.get(id));
    const timer = setTimeout(() => {
      timers.delete(id);
      void follow(id);
    }, delay);
    timer.unref?.();
    timers.set(id, timer);
  }
  async function settle(task, fields) {
    const endedAt = now();
    await update(task.id, { ...fields, endedAt });
    live.delete(task.id);
    clearTimeout(timers.get(task.id));
    timers.delete(task.id);
    const machine = state.machines.find(item => item.id === task.machineId);
    if (fields.status === 'completed' || fields.status === 'failed') {
      emitTaskEvent(fields.status, { ...task, ...fields, endedAt }, machine);
    }
  }

  async function follow(id) {
    const task = state.tasks.find(item => item.id === id);
    if (!task || !active(task) || pending.has(id) || closed) return;
    const view = live.get(id) || { after: -1, activity: [], activityEntries: [], questions: [], approvals: [], attempts: 0 };
    pending.add(id);
    try {
      const machine = lookup(task.machineId);
      const result = await send(machine, { action: 'poll', ...target(task), after: view.after });
      if (closed || !state.tasks.some(item => item.id === id && active(item))) return;
      if (result.status === 'idle') {
        if (now() - task.createdAt < 60000) { schedule(id, 2000); return; }
        return await settle(task, { status: 'failed', error: 'The host has no record of this run. Check it before sending again.' });
      }
      if (result.runId !== id || !['running', 'completed', 'stopped', 'failed'].includes(result.status)) {
        throw new Error('The host returned a different run.');
      }
      if (result.status !== 'running') {
        return await settle(task, { status: result.status, answer: String(result.answer || ''), error: String(result.error || '') });
      }
      if (findTask(id).status === 'starting') await update(id, { status: 'running' });
      if (findTask(id).status === 'stopping') await requestStop(machine, task);
      if (!view.error && result.after === view.after && result.phase === view.phase &&
          !result.questions?.length && !result.activityEntries?.length && !result.activity?.length &&
          isDeepStrictEqual(result.approvals || [], view.approvals)) {
        schedule(id, 450);
        return;
      }
      const questions = new Map(view.questions.map(q => [q.responseKey, q]));
      for (const question of result.questions || []) {
        if (question.questionStatus === 'pending') questions.set(question.responseKey, question);
        else questions.delete(question.responseKey);
      }
      const nextEntries = Array.isArray(result.activityEntries)
        ? [...(view.activityEntries || []), ...result.activityEntries].slice(-30)
        : (view.activityEntries || []);
      const next = {
        after: Number.isSafeInteger(result.after) ? result.after : view.after,
        phase: result.phase,
        questions: [...questions.values()],
        approvals: result.approvals || [],
        activity: [...view.activity, ...(result.activity || [])].slice(-12),
        activityEntries: nextEntries,
        attempts: 0,
      };
      const needsInput = Boolean(next.approvals.length || next.questions.length);
      if (needsInput) emitTaskEvent('needs-input', findTask(id), machine);
      else if (notifiedTasks.get(id) === 'needs-input') notifiedTasks.delete(id);
      live.set(id, next);
      if (next.after !== view.after || !isDeepStrictEqual(next, view)) notify();
      schedule(id, 450);
    } catch (error) {
      if (closed || !state.tasks.some(item => item.id === id && active(item))) return;
      if (error.status === 401) {
        try { await settle(task, { status: 'failed', error: 'Access revoked. Check the task on the host.' }); return; }
        catch { /* Keep following if the local save was interrupted. */ }
      }
      const attempts = (view.attempts || 0) + 1;
      const delayMs = jitteredBackoffMs(attempts);
      live.set(id, { ...view, attempts, retry: delayMs, retryAt: now() + delayMs, error: errorText(error) });
      notify();
      schedule(id, delayMs);
    } finally { pending.delete(id); }
  }

  async function launch(input, agent = false) {
    const previous = input.previousId ? findTask(input.previousId) : null;
    const machine = lookup(previous?.machineId || input.machineId);
    if (agent && !machine.agents) throw new Error('Agent access to this machine is off.');
    if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 100000) throw new Error('Enter a task of up to 100,000 characters.');
    const task = {
      id: randomUUID(), machineId: machine.id, threadId: previous?.threadId || randomUUID(),
      parent: previous?.parent || String(input.parent || ''), agent, prompt: input.prompt.trim(),
      workspacePath: previous?.workspacePath ?? String(input.workspacePath || '').trim(),
      modelKey: previous?.modelKey || input.modelKey, status: 'starting', createdAt: now(),
      routeKind: connections.get(machine.id)?.activeRouteKind || machine.routes[0]?.kind,
    };
    if (typeof task.modelKey !== 'string' || !task.modelKey) throw new Error('Choose a model from the host.');
    await commit(current => {
      const paired = lookup(machine.id);
      if (paired.token !== machine.token || (agent && !paired.agents)) throw new Error('Machine access changed.');
      if (previous && current.tasks.find(item => item.threadId === task.threadId)?.id !== previous.id) throw new Error('Open the latest turn to continue.');
      const running = current.tasks.filter(active);
      if (running.some(item => item.threadId === task.threadId)) throw new Error('This thread already has an active run.');
      if (running.length >= 20) throw new Error('Wait for a machine task to finish.');
      return {
        ...current,
        machines: current.machines.map(item => item.id === machine.id ? {
          ...item,
          lastWorkspacePath: task.workspacePath,
          lastModelKey: task.modelKey,
        } : item),
        tasks: [task, ...current.tasks.filter((item, i) => i < 99 || active(item))],
      };
    });
    // Keep the same newest complete turns and JSON size limit, measuring
    // each turn at most once even when a single answer fills the budget.
    const turns = [];
    let historySize = 2;
    for (const item of state.tasks) {
      if (item.threadId !== task.threadId || item.id === task.id) continue;
      const pair = [{ role: 'user', content: item.prompt }, { role: 'model', content: item.answer || '' }];
      if (historySize + item.prompt.length + (item.answer?.length || 0) > 250000) break;
      historySize += JSON.stringify(pair).length - 2 + (turns.length ? 1 : 0);
      if (historySize > 250000) break;
      turns.push(pair);
      if (turns.length === 10) break;
    }
    const history = turns.reverse().flat();
    pending.add(task.id);
    try {
      const result = await send(machine, {
        action: 'start', ...target(task), prompt: task.prompt, history,
        modelKey: task.modelKey, workspacePath: task.workspacePath, delegated: agent,
      });
      if (result.runId !== task.id || result.status !== 'started') throw new Error('Missing run receipt.');
      if (findTask(task.id).status === 'starting') {
        await update(task.id, { status: 'running', routeKind: connections.get(machine.id)?.activeRouteKind || task.routeKind });
      }
    } catch (error) {
      if (error.rejected && error.status !== 502 && error.status !== 504) {
        await settle(task, { status: 'failed', error: errorText(error) });
      } else {
        live.set(task.id, {
          after: -1, questions: [], approvals: [], activity: [], activityEntries: [], attempts: 0,
          error: 'Checking whether the host accepted this task…',
        });
      }
    } finally {
      pending.delete(task.id);
      if (active(findTask(task.id))) schedule(task.id, 0);
    }
    return brief(findTask(task.id));
  }

  function wake() {
    if (!state || closed) return;
    for (const task of state.tasks.filter(active)) {
      const view = live.get(task.id);
      if (view) live.set(task.id, { ...view, attempts: 0, retryAt: undefined });
      schedule(task.id, 0);
    }
    for (const machine of state.machines) {
      if (connections.get(machine.id)?.status !== 'revoked') {
        void probeAllRoutes(machine).catch(() => {});
      }
    }
  }

  async function dispatch(input) {
    await load();
    const { action, id } = input;
    if (action === 'list') return snapshot();
    if (action === 'local-resources') return readHostResources();
    if (action === 'inspect') {
      const parsed = parseMachineLink(input.link);
      return { id: parsed.id, origin: parsed.origin, kind: parsed.kind, name: parsed.name };
    }
    if (action === 'pair') return pair(input);
    if (action === 'poll-pair' || action === 'cancel-pair') {
      return pollPair({ approvalId: input.approvalId, cancel: action === 'cancel-pair' });
    }
    if (action === 'check') {
      const machine = lookup(id);
      await probeAllRoutes(machine);
      for (const task of state.tasks.filter(item => item.machineId === id && active(item))) schedule(task.id, 0);
      return snapshot();
    }
    if (action === 'models' || action === 'browse' || action === 'resources') {
      return send(lookup(id), { action, path: input.path });
    }
    if (action === 'edit') {
      const name = cleanName(input.name);
      if (!name) throw new Error('Enter a machine name.');
      await commit(current => {
        lookup(id);
        return {
          ...current,
          machines: current.machines.map(item =>
            item.id === id ? { ...item, name, agents: input.agents === true, pinned: input.pinned !== undefined ? input.pinned === true : item.pinned } : item),
        };
      });
      return snapshot();
    }
    if (action === 'pin') {
      await commit(current => {
        lookup(id);
        return {
          ...current,
          machines: current.machines.map(item => item.id === id ? { ...item, pinned: input.pinned === true } : item),
        };
      });
      return snapshot();
    }
    if (action === 'add-route') {
      const validated = validateRouteOrigin(input.origin);
      const trustHttp = validated.isHttps ? false : input.trustHttp === true;
      await commit(current => {
        const machine = lookup(id);
        if (machine.routes.some(route => route.origin === validated.origin)) throw new Error('That route already exists.');
        return {
          ...current,
          machines: current.machines.map(item => item.id === id ? {
            ...item,
            routes: [...item.routes, {
              id: randomUUID(), origin: validated.origin, kind: validated.kind,
              trustHttp, learned: false, label: cleanName(input.label),
            }],
          } : item),
        };
      });
      return snapshot();
    }
    if (action === 'trust-route') {
      await commit(current => {
        const machine = lookup(id);
        if (!machine.routes.some(route => route.id === input.routeId)) throw new Error('Route not found.');
        return {
          ...current,
          machines: current.machines.map(item => item.id === id ? {
            ...item,
            routes: item.routes.map(route => route.id === input.routeId ? { ...route, trustHttp: input.trust === true } : route),
          } : item),
        };
      });
      return snapshot();
    }
    if (action === 'remove-route') {
      await commit(current => {
        const machine = lookup(id);
        const remaining = machine.routes.filter(route => route.id !== input.routeId);
        if (!remaining.length) throw new Error('Keep at least one route for this machine.');
        return {
          ...current,
          machines: current.machines.map(item => item.id === id ? { ...item, routes: remaining, origin: remaining[0].origin } : item),
        };
      });
      return snapshot();
    }
    if (action === 'move-route') {
      await commit(current => {
        const machine = lookup(id);
        const index = machine.routes.findIndex(route => route.id === input.routeId);
        const swapWith = input.direction === 'up' ? index - 1 : index + 1;
        if (index < 0 || swapWith < 0 || swapWith >= machine.routes.length) return current;
        const next = [...machine.routes];
        const [moved] = next.splice(index, 1);
        next.splice(swapWith, 0, moved);
        return {
          ...current,
          machines: current.machines.map(item => item.id === id ? { ...item, routes: next, origin: next[0].origin } : item),
        };
      });
      return snapshot();
    }
    if (action === 'cancel-all') {
      const machine = lookup(id);
      const running = state.tasks.filter(task => task.machineId === id && active(task));
      if (!running.length) return snapshot();
      await markStopping(running);
      await send(machine, { action: 'cancel-all', threads: running.map(target) }).catch(() => {});
      for (const task of running) schedule(task.id, 0);
      return snapshot();
    }
    if (action === 'remove') {
      const machine = lookup(id);
      await commit(current => {
        if (current.tasks.some(task => task.machineId === id && active(task)) && !input.force) {
          throw new Error('Stop its active tasks before removing this machine.');
        }
        return {
          ...current,
          machines: current.machines.filter(item => item.id !== id),
          tasks: current.tasks.filter(item => item.machineId !== id),
        };
      });
      connections.delete(id);
      diagnoses.delete(id);
      const remaining = new Set(state.tasks.map(task => task.id));
      for (const taskId of live.keys()) if (!remaining.has(taskId)) live.delete(taskId);
      for (const [taskId, timer] of timers) {
        if (!remaining.has(taskId)) {
          clearTimeout(timer);
          timers.delete(taskId);
        }
      }
      const route = orderedUsableRoutes(machine)[0] || machine.routes[0];
      const auth = buildAuth(route.origin, '/api/remote/machine', machine.token, Boolean(machine.dpop));
      const unlinked = await httpPost(route.origin, '/api/remote/machine', auth, { computerId: id, action: 'unlink' }, lifetime.signal)
        .then(() => true, error => error.status === 401);
      return { ...snapshot(), unlinked };
    }
    if (action === 'start') return launch(input);
    const task = findTask(id);
    if (action === 'detail') {
      const view = live.get(id);
      return {
        ...task,
        ...view,
        elapsedMs: Math.max(0, (task.endedAt || now()) - task.createdAt),
      };
    }
    if (action === 'forget') {
      await commit(current => {
        if (current.tasks.some(item => item.threadId === task.threadId && active(item))) throw new Error('Stop the task first.');
        return { ...current, tasks: current.tasks.filter(item => item.threadId !== task.threadId) };
      });
      return snapshot();
    }
    if (!active(task)) throw new Error('This run has ended.');
    if (action === 'stop') {
      await markStopping([task]);
      // Do not wait for a long poll to return before sending Stop. Keep
      // following the exact run until its host reports a terminal state.
      if (findTask(id).status === 'stopping') {
        void requestStop(lookup(task.machineId), task).catch(() => {}).finally(() => schedule(id, 0));
      }
      return { success: true };
    }
    const machine = lookup(task.machineId);
    if (action === 'steer') {
      return send(machine, { action, ...target(task), id: randomUUID(), message: input.message });
    }
    if (action === 'approve') return send(machine, { action, ...target(task), id: input.approvalId, decision: input.decision });
    if (action === 'answer') return send(machine, { action, ...target(task), responseKey: input.responseKey, answers: input.answers, dismiss: input.dismiss });
    throw new Error('Unknown machine action.');
  }

  // A local agent has no pairing, file discovery or approval powers. It
  // can only follow or cancel tasks it delegated from its own chat.
  async function agentRequest(input, signal) {
    await load();
    const { parent, mode, machineId, agentId } = input;
    if (typeof parent !== 'string' || !parent || parent.startsWith('machine-')) throw new Error('A local parent chat is required.');
    if (mode === 'machines') {
      return snapshot().machines.filter(machine => machine.agents)
        .map(({ id, name, status, activeRouteKind, latencyMs, dpop, pinned }) => ({
          machineId: id, name, status, activeRouteKind, latencyMs, dpop, pinned,
        }));
    }
    if (mode === 'machine_tasks') {
      return state.tasks.filter(task => task.agent && task.parent === parent).slice(0, 20).map(task => {
        const view = live.get(task.id);
        return {
          agentId: task.id,
          machineId: task.machineId,
          status: task.status,
          title: task.prompt.slice(0, 100),
          needsInput: !!(view?.approvals?.length || view?.questions?.length),
          error: task.error || view?.error,
        };
      });
    }
    if (mode === 'delegate') {
      const machine = lookup(machineId);
      if (!machine.agents) throw new Error('Enable agent requests for this machine in Settings.');
      const catalog = await send(machine, { action: 'models' });
      const model = catalog.models.find(entry => entry.key === (machine.lastModelKey || catalog.selected))
        || catalog.models.find(entry => entry.key === catalog.selected)
        || catalog.models[0];
      if (!model) throw new Error('Configure a model on the destination machine first.');
      const prompt = String(input.request || '').trim();
      const workspacePath = String(input.workspacePath || '').trim();
      if (!prompt || prompt.length > 4000 || workspacePath.length > 1024) throw new Error('Provide a focused assignment up to 4,000 characters.');
      signal.throwIfAborted();
      const activeRoute = machine.routes.find(r => r.id === connections.get(machine.id)?.activeRouteId) || machine.routes[0];
      if (!await confirmDelegate?.({
        name: machine.name,
        origin: activeRoute?.origin || machine.origin,
        verificationCode: machine.verificationCode || '',
        dpop: Boolean(machine.dpop),
        prompt,
        workspacePath,
        model: model.key,
        signal,
      })) {
        throw new Error('The user declined remote delegation.');
      }
      signal.throwIfAborted();
      const result = await launch({ machineId, modelKey: model.key, parent, workspacePath, prompt }, true);
      return [{ agentId: result.id, machineId, status: result.status, error: findTask(result.id).error }];
    }
    const task = findTask(agentId);
    if (!task.agent || task.parent !== parent || !lookup(task.machineId).agents) throw new Error('This chat cannot control that task.');
    if (mode === 'machine_stop') {
      if (active(task)) await dispatch({ action: 'stop', id: agentId });
    } else if (mode !== 'machine_status') throw new Error('Unknown machine operation.');
    const current = findTask(agentId);
    const view = live.get(agentId);
    const offset = Math.max(0, Number(input.resultOffset) || 0);
    return [{
      agentId,
      machineId: task.machineId,
      status: current.status,
      phase: view?.phase,
      elapsedMs: Math.max(0, (current.endedAt || now()) - current.createdAt),
      retryAt: view?.retryAt,
      answer: current.answer?.slice(offset, offset + 24000),
      nextOffset: current.answer?.length > offset + 24000 ? offset + 24000 : null,
      error: current.error || view?.error,
      needsInput: !!(view?.approvals?.length || view?.questions?.length),
      activity: view?.activity?.at(-1),
    }];
  }

  return {
    dispatch, load, agentRequest, wake,
    close() {
      closed = true;
      lifetime.abort();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      pendingPairs.clear();
      return writes;
    },
  };
}

async function handleAgentRequest(request, response, execute) {
  const controller = new AbortController();
  response.once('close', () => controller.abort());
  response.setHeader('content-type', 'application/json');
  try {
    let body = '';
    request.setEncoding('utf8');
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 32000) throw new Error('Machine request too large.');
    }
    const agents = await execute(JSON.parse(body), controller.signal);
    response.end(JSON.stringify({ agents }));
  } catch (error) {
    response.statusCode = 400;
    response.end(JSON.stringify({ error: errorText(error) }));
  }
}

module.exports = {
  createMachineClient,
  encryptedStore,
  parseMachineLink,
  validateRouteOrigin,
  jitteredBackoffMs,
  handleAgentRequest,
};
