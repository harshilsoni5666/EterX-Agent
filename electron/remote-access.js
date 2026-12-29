'use strict';
const { app, ipcMain, safeStorage, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { createGateway, interfaces } = require('./remote-gateway');
const { normalizeMachinePermissions } = require('./machine-host');
const cloud = require('./remote-cloudflare');
const connectApi = require('./remote-connect');

module.exports = function registerRemoteAccess({ getWindow, getSession, channels, onHostChanged }) {
  let config, gateway, child, monitor, connectHeartbeat, controller, loading, pending, quitting = false;
  let stage = '', error = '', online = false;
  let reconnectTimer, startupRetry, probeTunnel;
  let startupFailures = 0;
  let needsSignIn = false;
  let cancelled = false;
  let savedHost = false;
  let writes = Promise.resolve();
  const file = () => path.join(app.getPath('userData'), 'remote-access.bin');
  const machineIdFile = () => path.join(app.getPath('userData'), 'remote-machine-id');
  const isUuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value.trim());
  async function getOrCreateMachineId(preferredId) {
    if (isUuid(preferredId)) {
      const clean = preferredId.trim().toLowerCase();
      await fs.writeFile(machineIdFile(), clean, { mode: 0o600 }).catch(() => {});
      return clean;
    }
    const existing = await fs.readFile(machineIdFile(), 'utf8').catch(() => '');
    if (isUuid(existing)) return existing.trim().toLowerCase();
    const generated = randomUUID();
    await fs.writeFile(machineIdFile(), generated, { mode: 0o600 }).catch(() => {});
    return generated;
  }
  function dedupeDevices(devices) {
    if (!Array.isArray(devices)) return [];
    const byConnectId = new Map();
    const out = [];
    for (const entry of devices) {
      if (!entry || typeof entry !== 'object') continue;
      const cid = typeof entry.connectDeviceId === 'string' ? entry.connectDeviceId.trim() : '';
      if (!cid) {
        out.push(entry);
        continue;
      }
      const prev = byConnectId.get(cid);
      const entryTs = Number(entry.lastSeen || entry.pairedAt || 0);
      const prevTs = Number(prev?.lastSeen || prev?.pairedAt || 0);
      if (!prev || entryTs >= prevTs) byConnectId.set(cid, entry);
    }
    return [...out, ...byConnectId.values()];
  }
  const progress = label => { stage = label; };
  async function secure() {
    if (!await safeStorage.isAsyncEncryptionAvailable() ||
        (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
      throw new Error('Unlock your system keychain to use Remote Access.');
    }
  }
  async function load() {
    if (!loading) loading = (async () => {
      const raw = await fs.readFile(file()).catch(e => { if (e.code !== 'ENOENT') throw e; });
      savedHost = Boolean(raw);
      if (raw) {
        await secure();
        const { result } = await safeStorage.decryptStringAsync(raw);
        config = JSON.parse(result);
        if (config) {
          config.id = await getOrCreateMachineId(config.id);
          if (Array.isArray(config.devices)) {
            config.devices = dedupeDevices(config.devices);
          }
        }
      }
    })().catch(e => { loading = null; throw e; });
    await loading;
  }
  // A host can still be waiting for the OS keychain, network, or a tunnel.
  // Presence of a saved host only preserves work. Authentication always
  // requires the decrypted config and the existing device authorization.
  function isConfigured() {
    return !quitting && (config === undefined ? savedHost : Boolean(config && !config.disabling));
  }
  async function backgroundEnabled() {
    if (config === undefined && !savedHost) {
      // Closing at login must not wait on a keychain prompt, or turn a
      // temporarily unavailable network into a cancellation of live chats.
      try { await fs.access(file()); savedHost = true; }
      catch (e) { savedHost = e.code !== 'ENOENT'; }
    }
    return isConfigured();
  }
  function serialize(fn) {
    const next = writes.then(fn);
    writes = next.catch(() => {});
    return next;
  }
  async function persist() {
    await secure();
    const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(config));
    await fs.writeFile(file() + '.tmp', encrypted, { mode: 0o600 });
    await fs.rename(file() + '.tmp', file());
  }
  const save = () => serialize(persist);
  function updateDevices(change) {
    return serialize(async () => {
      if (!config || config.disabling) throw new Error('Remote access is off.');
      const previous = config.devices;
      config.devices = change(previous);
      try { await persist(); } catch (e) { config.devices = previous; throw e; }
    });
  }
  function stop(notifyOffline = false) {
    online = false;
    controller?.abort();
    clearTimeout(monitor);
    clearTimeout(reconnectTimer);
    clearTimeout(startupRetry);
    probeTunnel = null;
    clearInterval(connectHeartbeat);
    monitor = null;
    connectHeartbeat = null;
    gateway?.close();
    gateway = null;
    const running = child;
    child = null;
    running?.kill();
    if (notifyOffline && config?.method === 'eterx-connect' && config.sessionToken) {
      return connectApi.offline({ sessionToken: config.sessionToken }).catch(() => {});
    }
  }
  function status() {
    return {
      interfaces: interfaces(), stage, error, online,
      configured: !!config, method: config?.method, url: config?.url, disabling: !!config?.disabling,
      account: config?.accountEmail ? { email: config.accountEmail, name: config.accountName || '' } : null,
      pairing: online ? gateway?.pairing : null,
      endpoints: online ? (gateway?.endpoints || []) : [],
      requireMachineApproval: Boolean(config?.requireMachineApproval),
      privateNetwork: config ? config.privateNetwork !== false : true,
      pendingApprovals: online ? (gateway?.pendingApprovals || []) : [],
      devices: (config?.devices || []).map(({ id, name, pairedAt, lastSeen, kind, proofKeyThumbprint, verificationCode, permissions }) => ({
        id, name, pairedAt, lastSeen, kind,
        ...(kind === 'machine' ? {
          dpop: Boolean(proofKeyThumbprint),
          verificationCode: verificationCode || '',
          permissions: normalizeMachinePermissions(permissions),
        } : {}),
      })),
    };
  }
  async function startTunnel(executable, c, signal) {
    const current = gateway;
    const alive = () => !quitting && !signal.aborted && current === gateway && config === c && !c.disabling;
    let started = false;
    let checking = false;
    let exits = 0;
    const check = async () => {
      if (!alive() || !child || checking || !started) return;
      clearTimeout(monitor);
      checking = true;
      const checkedChild = child;
      const up = await cloud.reachable(c.url, current.instance).catch(() => false);
      checking = false;
      if (!alive() || !child) return;
      if (checkedChild === child) {
        online = up;
        if (up) { exits = 0; error = ''; }
      }
      monitor = setTimeout(check, online ? 30_000 : 10_000);
      monitor.unref?.();
    };
    const retry = () => {
      if (!alive()) return;
      online = false;
      error = 'The remote connector stopped. Reconnecting automatically.';
      clearTimeout(monitor);
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(spawnConnector, Math.min(60_000, 1000 * 2 ** Math.min(exits++, 6)));
      reconnectTimer.unref?.();
    };
    function spawnConnector() {
      if (!alive() || child) return;
      try {
        child = cloud.start(executable, c.connectorToken, exited => {
          if (child !== exited || !alive()) return;
          child = null;
          // A connector restart must leave authenticated LAN sessions and
          // the paired device list intact. Reuse the existing tunnel.
          retry();
        });
        if (started) {
          monitor = setTimeout(check, 1500);
          monitor.unref?.();
        }
      } catch { retry(); }
    }
    progress('Starting connector');
    spawnConnector();
    progress('Checking HTTPS connection');
    await cloud.ready(c.url, current.instance, signal);
    signal.throwIfAborted();
    if (!alive() || !child) throw new Error('The remote connector could not start.');
    started = true;
    error = '';
    probeTunnel = check;
    monitor = setTimeout(check, 30_000);
    monitor.unref?.();
  }

  async function launch() {
    stop(false);
    const c = config;
    controller = new AbortController();
    const { signal } = controller;
    await getSession();
    signal.throwIfAborted();
    if (c.method === 'lan' && !interfaces().some(i => i.address === c.address)) {
      throw new Error('The selected network is offline. Reconnect or disable and choose another network.');
    }
    progress('Starting private gateway');
    gateway = createGateway({ config: c, getSession, updateDevices, channels });
    c.port = await gateway.listen();
    signal.throwIfAborted();
    if (c.method === 'eterx-connect') {
      if (!c.connectSecret || !c.connectSecretDigest) {
        c.connectSecret = randomBytes(32).toString('base64url');
        c.connectSecretDigest = createHash('sha256').update(c.connectSecret).digest('hex');
      }
      const executable = await cloud.connector(app.getPath('userData'), progress);
      signal.throwIfAborted();
      progress('Connecting EterX-Connect tunnel');
      const provisioned = await connectApi.provision({
        sessionToken: c.sessionToken,
        port: c.port,
        desktopId: c.id,
        desktopName: os.hostname(),
        connectSecret: c.connectSecret,
        signal,
      });
      signal.throwIfAborted();
      c.tunnelId = provisioned.tunnelId;
      c.hostname = provisioned.hostname;
      c.url = provisioned.url;
      c.connectorToken = provisioned.tunnelToken;
      await save();
      signal.throwIfAborted();
      const current = gateway;
      await startTunnel(executable, c, signal);
      connectHeartbeat = setInterval(() => {
        if (gateway === current && online && c.sessionToken) {
          void connectApi.heartbeat({ sessionToken: c.sessionToken, desktopName: os.hostname() }).catch(() => {});
        }
      }, 600_000);
      connectHeartbeat.unref?.();
    } else {
      c.url = c.method === 'lan' ? 'http://' + c.address + ':' + c.port : 'https://' + c.hostname;
      await save();
      if (c.method === 'cloudflare') {
        const executable = await cloud.connector(app.getPath('userData'), progress);
        signal.throwIfAborted();
        if (!c.connectorToken) await cloud.provision(c, save, progress);
        signal.throwIfAborted();
        await startTunnel(executable, c, signal);
      }
    }
    signal.throwIfAborted();
    startupFailures = 0;
    online = true;
  }
  async function disable() {
    stop(false);
    if (!config) return;
    config.disabling = true;
    config.devices = [];
    await save();
    if (config.method === 'cloudflare') {
      await cloud.remove(config, save, progress);
    } else if (config.method === 'eterx-connect' && config.sessionToken) {
      progress('Removing EterX-Connect tunnel');
      await connectApi.removeTunnel({ sessionToken: config.sessionToken }).catch(() => {});
      await connectApi.signOut({ sessionToken: config.sessionToken }).catch(() => {});
    }
    await fs.rm(file(), { force: true });
    config = null;
  }
  async function operation(work) {
    if (stage || quitting) throw new Error('Please wait for the current operation.');
    cancelled = false;
    needsSignIn = false;
    clearTimeout(startupRetry);
    error = '';
    stage = 'Preparing';
    controller = new AbortController();
    try { await work(); }
    catch (e) {
      stop(true);
      needsSignIn = e?.status === 401 || e?.status === 403;
      if (e?.name === 'AbortError' || e?.code === 'ABORT_ERR') {
        error = '';
      } else {
        error ||= e.code === 'EADDRINUSE' ? 'Remote port is in use. Close the other application and retry.' : e.message;
      }
    } finally { stage = ''; }
    return status();
  }
  async function handle(input) {
    await load();
    const { action } = input;
    if (action === 'status') return status();
    if (action === 'cancel' && stage && !quitting) {
      cancelled = true;
      controller?.abort();
      pending = null;
      gateway?.cancel();
      return status();
    }
    if (stage || quitting) throw new Error('Please wait for the current operation.');
    if (action === 'disable') return operation(disable);
    if (action === 'reauth' && config?.method === 'eterx-connect') {
      return operation(async () => {
        progress('Sign in with Google in your browser');
        const auth = await connectApi.signIn({
          openExternal: url => shell.openExternal(url),
          desktopName: os.hostname(),
          signal: controller?.signal,
        });
        config.sessionToken = auth.sessionToken;
        config.accountEmail = auth.user?.email || config.accountEmail;
        config.accountName = auth.user?.name || config.accountName;
        await save();
        await launch();
      });
    }
    if (action === 'retry' && config) {
      if (input.token?.trim() && config.method === 'cloudflare') config.token = input.token.trim();
      return operation(config.disabling ? disable : launch);
    }
    if (action === 'zones' && !config) {
      const token = input.token.trim();
      await secure();
      const zones = await cloud.zones(token);
      pending = { token, zones, expires: Date.now() + 600000 };
      const expires = pending.expires;
      setTimeout(() => { if (pending?.expires === expires) pending = null; }, 600000).unref();
      return { ...status(), zones: zones.map(({ id, name }) => ({ id, name })) };
    }
    if (action === 'enable' && !config) {
      const base = { id: await getOrCreateMachineId(), devices: [] };
      if (input.method === 'eterx-connect') {
        return operation(async () => {
          await secure();
          progress('Sign in with Google in your browser');
          const auth = await connectApi.signIn({
            openExternal: url => shell.openExternal(url),
            desktopName: os.hostname(),
            signal: controller.signal,
          });
          const connectSecret = randomBytes(32).toString('base64url');
          const connectSecretDigest = createHash('sha256').update(connectSecret).digest('hex');
          config = {
            ...base,
            method: 'eterx-connect',
            address: '127.0.0.1',
            sessionToken: auth.sessionToken,
            accountEmail: auth.user?.email || '',
            accountName: auth.user?.name || '',
            connectSecret,
            connectSecretDigest,
          };
          try { await save(); } catch (e) { config = null; throw e; }
          await launch();
        });
      }
      if (input.method === 'lan' && interfaces().some(i => i.address === input.address)) {
        config = { ...base, method: 'lan', address: input.address };
      } else if (input.method === 'cloudflare') {
        const zone = pending?.zones.find(z => z.id === input.zone);
        if (!zone || pending.expires < Date.now()) throw new Error('Connect your Cloudflare account again.');
        const prefix = input.prefix.trim().toLowerCase();
        if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(prefix)) throw new Error('Enter one hostname label, such as eterx.');
        config = { ...base, method: 'cloudflare', address: '127.0.0.1', account: zone.account,
          zone: zone.id, token: pending.token, hostname: prefix + '.' + zone.name };
      } else throw new Error('Choose an available network.');
      pending = null;
      return operation(async () => {
        try { await save(); } catch (e) { config = null; throw e; }
        await launch();
        gateway.issue();
      });
    }
    if (action === 'pair' && online) gateway.issue();
    else if (action === 'pair-machine' && online) gateway.issue('machine');
    else if (action === 'set-machine-settings' && config) {
      if (typeof input.requireMachineApproval === 'boolean') config.requireMachineApproval = input.requireMachineApproval;
      if (typeof input.privateNetwork === 'boolean') {
        config.privateNetwork = input.privateNetwork;
        if (gateway) await gateway.setPrivateNetwork(input.privateNetwork);
      }
      await save();
    } else if (action === 'set-machine-permissions' && config) {
      const nextPerms = normalizeMachinePermissions(input.permissions);
      await updateDevices(devices => devices.map(d =>
        d.id === input.id && d.kind === 'machine' ? { ...d, permissions: nextPerms } : d));
    } else if (action === 'approve-machine' && online && gateway) {
      await gateway.approveMachine(input.id);
    } else if (action === 'deny-machine' && online && gateway) {
      gateway.denyMachine(input.id);
    } else if (action === 'revoke-all-machines' && config) {
      const removed = (config.devices || []).filter(d => d.kind === 'machine').map(d => d.id);
      await updateDevices(devices => devices.filter(d => d.kind !== 'machine'));
      for (const id of removed) gateway?.revoke(id);
    } else if (action === 'cancel') { pending = null; gateway?.cancel(); }
    else if (action === 'revoke' && config) {
      await updateDevices(devices => devices.filter(d => d.id !== input.id));
      gateway?.revoke(input.id);
    } else throw new Error('Refresh Remote Access and try again.');
    return status();
  }

  ipcMain.handle('remote-access', async (event, input) => {
    if (!getWindow(event)) throw new Error('Use the desktop app to manage access.');
    await load();
    const wasConfigured = isConfigured();
    try { return await handle(input); }
    finally {
      if (!quitting && wasConfigured !== isConfigured()) onHostChanged?.();
    }
  });

  async function resume({ reloaded = false } = {}) {
    try {
      await load();
      if (!config || quitting || stage || cancelled || needsSignIn) return;
      if (gateway) {
        if (reloaded) gateway.invalidateSession();
        void probeTunnel?.();
        await gateway.setPrivateNetwork(config.privateNetwork !== false);
        return;
      }
      await operation(config.disabling ? disable : launch);
      // A sign-in launch can precede the desktop session cookie or network
      // interface. Wait without requiring the user to open the window.
      if (!config || config.disabling || cancelled || quitting || gateway || stage || needsSignIn) return;
      clearTimeout(startupRetry);
      // A laptop can be offline for hours after logging in. Stay dormant
      // between attempts and let the network-online event wake us early.
      const ceiling = config.method === 'lan' ? 60_000 : 300_000;
      startupRetry = setTimeout(() => void resume(), Math.min(ceiling, 1500 * 2 ** Math.min(startupFailures++, 8)));
      startupRetry.unref?.();
    } catch (e) { error = e.message; }
  }

  return {
    isConfigured,
    backgroundEnabled,
    async machineId() {
      await load();
      return serialize(() => getOrCreateMachineId(config?.id));
    },
    resume,
    shutdown() {
      if (quitting) return;
      quitting = true;
      const offline = stop(true);
      return Promise.allSettled([offline, config && !stage ? save() : writes]);
    },
  };
};
