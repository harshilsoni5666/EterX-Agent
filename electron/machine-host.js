'use strict';
const path = require('node:path');
const { stat, statfs } = require('node:fs/promises');
const os = require('node:os');
const { machinePollFrame } = require('./machine-poll');

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const validId = value => typeof value === 'string' && uuid.test(value);
const PRIVATE_IPV4_RE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
const TAILSCALE_IPV4_RE = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const LINK_LOCAL_RE = /^169\.254\./;

let lastCpuSample = null;
function readCpuTotals() {
  const cpus = os.cpus();
  if (!Array.isArray(cpus) || !cpus.length) return null;
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu.times || {};
    idle += Number(times.idle || 0);
    total += Number(times.user || 0) + Number(times.nice || 0) + Number(times.sys || 0) +
      Number(times.idle || 0) + Number(times.irq || 0);
  }
  return { idle, total, count: cpus.length };
}

function computeCpuRatio(prev, next) {
  if (!prev || !next || next.total <= prev.total) return null;
  const ratio = 1 - (next.idle - prev.idle) / (next.total - prev.total);
  if (!Number.isFinite(ratio)) return null;
  return Math.max(0, Math.min(1, ratio));
}

async function sampleCpuUtilization() {
  try {
    const first = readCpuTotals();
    if (!first) return null;
    if (lastCpuSample && first.count === lastCpuSample.count && first.total > lastCpuSample.total) {
      const ratio = computeCpuRatio(lastCpuSample, first);
      lastCpuSample = first;
      return ratio;
    }
    // On the very first sample, take a short 150ms delta so CPU% is immediately real instead of null.
    await new Promise(resolve => setTimeout(resolve, 150));
    const second = readCpuTotals();
    if (!second) return null;
    lastCpuSample = second;
    return computeCpuRatio(first, second);
  } catch {
    return null;
  }
}

// Several paired clients can request a status check and resource snapshot
// together. Share that work, including the initial CPU sampling interval.
// Cache only one path so a different volume never inherits its disk figures.
let hostSample = null;
function readHostResources(targetPath = os.homedir()) {
  const now = performance.now();
  if (hostSample?.path === targetPath && now < hostSample.until) return hostSample.promise;
  const sample = { path: targetPath, until: Infinity };
  sample.promise = collectHostResources(targetPath).then(value => {
    sample.until = performance.now() + 250;
    return value;
  }, error => {
    if (hostSample === sample) hostSample = null;
    throw error;
  });
  hostSample = sample;
  return sample.promise;
}

async function collectHostResources(targetPath) {
  const cpu = sampleCpuUtilization();
  const totalMemoryBytes = Math.max(0, Number(os.totalmem() || 0));
  const freeMemoryBytes = Math.max(0, Number(os.freemem() || 0));
  const loadAverage = typeof os.loadavg === 'function' ? os.loadavg()[0] : null;
  let disk = null;
  try {
    if (typeof statfs === 'function') {
      const fsStat = await statfs(targetPath);
      const blockSize = Number(fsStat.bsize || 0);
      const totalBytes = blockSize * Number(fsStat.blocks || 0);
      const freeBytes = blockSize * Number(fsStat.bavail ?? fsStat.bfree ?? 0);
      if (totalBytes > 0) {
        disk = { totalBytes, freeBytes, usedBytes: Math.max(0, totalBytes - freeBytes) };
      }
    }
  } catch {
    disk = null;
  }
  const cpuUtilization = await cpu;
  return {
    sampledAt: Date.now(),
    cpuCount: lastCpuSample?.count ?? os.availableParallelism?.() ?? 1,
    cpuUtilization,
    loadAverage: typeof loadAverage === 'number' && Number.isFinite(loadAverage) ? loadAverage : null,
    totalMemoryBytes,
    availableMemoryBytes: freeMemoryBytes,
    disk,
    platform: process.platform,
    arch: process.arch,
    uptimeSeconds: Math.floor(os.uptime()),
  };
}

function listPrivateAddresses({ tailscaleOnly = false } = {}) {
  const out = [];
  const seen = new Set();
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    for (const addr of addresses || []) {
      if (!addr || addr.internal || addr.family !== 'IPv4') continue;
      if (LINK_LOCAL_RE.test(addr.address) || !PRIVATE_IPV4_RE.test(addr.address)) continue;
      const isTailscale = TAILSCALE_IPV4_RE.test(addr.address) || /^tailscale/i.test(name);
      if (tailscaleOnly && !isTailscale) continue;
      if (seen.has(addr.address)) continue;
      seen.add(addr.address);
      out.push({ name, address: addr.address, kind: isTailscale ? 'tailscale' : 'lan' });
    }
  }
  return out;
}

function normalizeMachinePermissions(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    browse: source.browse !== false,
    run: source.run !== false,
    agents: source.agents !== false,
  };
}

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}
function message(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 100000) fail('Enter a task of up to 100,000 characters.');
  return value.trim();
}
function sanitizeHistory(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('Invalid conversation history.');
  const recent = value.slice(-20);
  const cleaned = [];
  let bytes = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const item = recent[i];
    if (!item || typeof item !== 'object' || !['user', 'model'].includes(item.role) || typeof item.content !== 'string') {
      fail('Invalid conversation history entry.');
    }
    const content = item.content.slice(0, 100000);
    if (bytes + content.length > 260000) break;
    bytes += content.length;
    cleaned.unshift({ role: item.role, content });
  }
  return cleaned;
}

const HOST_CAPABILITIES = Object.freeze({
  dpop: true,
  multiRoute: true,
  permissions: true,
  deviceApproval: true,
  resources: true,
  cancelAll: true,
});

// Only the host constructs requests to its runtime. Neither the route, owner
// cookie, chat namespace, permissions nor pinned execution options come from a peer.
async function serveMachine(session, device, input, signal, meta = {}) {
  const permissions = normalizeMachinePermissions(device?.permissions);
  const call = async (route, data) => {
    const response = await fetch(session.origin + '/api/' + route, {
      method: data ? 'POST' : 'GET',
      headers: {
        cookie: session.cookie, 'x-eterx-client': 'machine', 'content-type': 'application/json', prefer: 'respond-async',
      },
      body: data ? JSON.stringify(data) : undefined, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });
    const result = await response.json();
    if (!response.ok) fail(String(result.error || result.reason || 'The host rejected this request.').slice(0, 1000),
      response.status === 401 ? 503 : response.status);
    return result;
  };
  const action = input.action;
  if (action === 'check') {
    const resources = await readHostResources().catch(() => null);
    return {
      name: os.hostname(),
      id: input.computerId,
      protocolVersion: 2,
      capabilities: HOST_CAPABILITIES,
      permissions,
      endpoints: Array.isArray(meta.endpoints) ? meta.endpoints : [],
      resources,
    };
  }
  if (action === 'resources') {
    return readHostResources();
  }
  if (action === 'browse') {
    if (!permissions.browse) fail('Folder browsing is disabled for this machine on the host.', 403);
    if (input.path && (typeof input.path !== 'string' || !path.isAbsolute(input.path))) fail('Enter a path on this machine.');
    return call('code/browse?path=' + encodeURIComponent(input.path || ''));
  }
  if (action === 'models' || action === 'start') {
    if (action === 'start' && !permissions.run) fail('Running tasks is disabled for this machine on the host.', 403);
    if (action === 'start' && input.delegated === true && !permissions.agents) {
      fail('Agent-delegated tasks are disabled for this machine on the host.', 403);
    }
    const catalog = await session.readCatalog();
    if (!Array.isArray(catalog?.models)) fail('The model picker on the host is still loading.', 503);
    if (action === 'models') {
      return {
        selected: catalog.selected,
        models: catalog.models.map(({ key, label, provider, modelId }) => ({ key, label, provider, modelId })),
      };
    }
    const model = catalog.models.find(entry => entry.key === input.modelKey);
    if (!model) fail('This model is unavailable on the host. Refresh its models and choose again.', 409);
    if (!validId(input.threadId) || !validId(input.runId)) fail('Invalid machine task.');
    const workspacePath = input.workspacePath;
    if (workspacePath && (typeof workspacePath !== 'string' || !path.isAbsolute(workspacePath) ||
        !(await stat(workspacePath).catch(() => null))?.isDirectory())) {
      fail('The selected folder is unavailable on this machine.', 409);
    }
    return call('chat', {
      projectId: 'machine-' + device.id + '-' + input.threadId, runId: input.runId,
      prompt: message(input.prompt), history: sanitizeHistory(input.history), userId: 'default',
      mode: model.provider === 'gemini' ? 'think' : model.provider,
      selectedModel: { provider: model.provider, modelId: model.modelId }, strictModelSelection: true,
      modelWireCapabilities: model.wireCapabilities, thinkingLevel: model.thinking?.defaultLevel || 'low',
      permissionMode: 'ask',
      pinnedContext: {
        ...(workspacePath ? { workspacePath, paths: [workspacePath], isFocusedWorkspace: true } : {}),
        triggerDelegatedBy: device.name, disableSubAgents: true, allowAgentSpawning: false,
        allowHostControl: false, computerUseEnabled: false, allowBrowserControl: false, allowDeviceControl: false,
      },
    });
  }
  if (action === 'cancel-all') {
    const items = Array.isArray(input.threads) ? input.threads.slice(0, 40) : [];
    let stopped = 0;
    const seen = new Set();
    let cursor = 0;
    const stopNext = async () => {
      while (cursor < items.length && !signal.aborted) {
        const item = items[cursor++];
        if (!item || !validId(item.threadId) || !validId(item.runId)) continue;
        const chatId = 'machine-' + device.id + '-' + item.threadId;
        const key = chatId + ':' + item.runId;
        if (seen.has(key)) continue;
        seen.add(key);
        await call('agent/stop', { chatId, runId: item.runId }).then(() => { stopped++; }).catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: Math.min(items.length, 4) }, stopNext));
    return { success: true, stopped };
  }

  if (!validId(input.threadId) || !validId(input.runId)) fail('Invalid machine task.');
  const chatId = 'machine-' + device.id + '-' + input.threadId;
  const runId = input.runId;
  if (action === 'poll') {
    const after = Number.isSafeInteger(input.after) ? input.after : -1;
    const result = await call('agent/poll?' + new URLSearchParams({ chatId, runId, after: String(after), wait: '1600', view: 'machine' }));
    const state = result.machineFrame || result;
    if (state.status !== 'idle' && state.runId !== runId) fail('The remote run changed.', 409);
    if (result.machineFrame) return result.machineFrame;
    // Allow a desktop upgrade to finish against an older local runtime.
    const running = state.status === 'running';
    const approvals = running ? (await call('agent/approval?chatId=' + chatId)).pending : [];
    return machinePollFrame(state, after, approvals);
  }
  if (action === 'stop') return call('agent/stop', { chatId, runId });
  if (action === 'steer') {
    if (!permissions.run) fail('Running tasks is disabled for this machine on the host.', 403);
    if (!validId(input.id)) fail('Invalid message ID.');
    return call('agent/steer', { chatId, runId, message: message(input.message), id: input.id });
  }
  if (action === 'approve') {
    if (!permissions.run) fail('Running tasks is disabled for this machine on the host.', 403);
    if (!['approve-once', 'reject'].includes(input.decision)) fail('Choose a one-time decision.');
    return call('agent/approval', { chatId, id: input.id, decision: input.decision });
  }
  if (action === 'answer') {
    if (!permissions.run) fail('Running tasks is disabled for this machine on the host.', 403);
    return call('agent/answer', { chatId, responseKey: input.responseKey, answers: input.answers, dismiss: input.dismiss });
  }
  fail('Unknown machine operation.');
}

module.exports = {
  HOST_CAPABILITIES,
  PRIVATE_IPV4_RE,
  TAILSCALE_IPV4_RE,
  LINK_LOCAL_RE,
  listPrivateAddresses,
  normalizeMachinePermissions,
  readHostResources,
  serveMachine,
  validId,
};
