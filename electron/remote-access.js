'use strict';
const { app, ipcMain, safeStorage } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { createGateway, interfaces } = require('./remote-gateway');
const cloud = require('./remote-cloudflare');

module.exports = function registerRemoteAccess({ getWindow, getSession, channels }) {
  let config, gateway, child, monitor, controller, loading, pending, quitting = false;
  let stage = '', error = '', online = false;
  let writes = Promise.resolve();
  const file = () => path.join(app.getPath('userData'), 'remote-access.bin');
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
      if (raw) {
        await secure();
        const { result } = await safeStorage.decryptStringAsync(raw);
        config = JSON.parse(result);
      }
    })().catch(e => { loading = null; throw e; });
    await loading;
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
  function stop() {
    online = false;
    controller?.abort();
    clearInterval(monitor);
    gateway?.close();
    gateway = null;
    const running = child;
    child = null;
    running?.kill();
  }
  function status() {
    return {
      interfaces: interfaces(), stage, error, online,
      configured: !!config, method: config?.method, url: config?.url, disabling: !!config?.disabling,
      pairing: online ? gateway?.pairing : null,
      devices: (config?.devices || []).map(({ id, name, pairedAt, lastSeen }) => ({ id, name, pairedAt, lastSeen })),
    };
  }
  async function launch() {
    stop();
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
    c.url = c.method === 'lan' ? 'http://' + c.address + ':' + c.port : 'https://' + c.hostname;
    await save();
    if (c.method === 'cloudflare') {
      const executable = await cloud.connector(app.getPath('userData'), progress);
      signal.throwIfAborted();
      if (!c.connectorToken) await cloud.provision(c, save, progress);
      signal.throwIfAborted();
      progress('Starting connector');
      child = cloud.start(executable, c.connectorToken, exited => {
        if (child !== exited) return;
        stop();
        error = 'The connector stopped. Retry to reconnect.';
      });
      progress('Checking HTTPS connection');
      const current = gateway;
      await cloud.ready(c.url, current.instance, signal);
      signal.throwIfAborted();
      monitor = setInterval(async () => {
        const up = await cloud.reachable(c.url, current.instance);
        if (gateway === current) online = up;
      }, 30000);
    }
    signal.throwIfAborted();
    online = true;
  }
  async function disable() {
    stop();
    if (!config) return;
    config.disabling = true;
    config.devices = [];
    await save();
    if (config.method === 'cloudflare') await cloud.remove(config, save, progress);
    await fs.rm(file(), { force: true });
    config = null;
  }
  async function operation(work) {
    if (stage || quitting) throw new Error('Please wait for the current operation.');
    error = '';
    stage = 'Preparing';
    try { await work(); }
    catch (e) {
      stop();
      error ||= e.code === 'EADDRINUSE' ? 'Remote port is in use. Close the other application and retry.' : e.message;
    } finally { stage = ''; }
    return status();
  }
  async function handle(input) {
    await load();
    const { action } = input;
    if (action === 'status') return status();
    if (stage || quitting) throw new Error('Please wait for the current operation.');
    if (action === 'disable') return operation(disable);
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
      const base = { id: randomUUID(), devices: [] };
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
    else if (action === 'cancel') { pending = null; gateway?.cancel(); }
    else if (action === 'revoke' && config) {
      await updateDevices(devices => devices.filter(d => d.id !== input.id));
      gateway?.revoke(input.id);
    } else throw new Error('Refresh Remote Access and try again.');
    return status();
  }

  ipcMain.handle('remote-access', async (event, input) => {
    if (!getWindow(event)) throw new Error('Use the desktop app to manage access.');
    return handle(input);
  });
  return {
    async resume() {
      try {
        await load();
        if (config && !gateway && !stage && !quitting) await operation(config.disabling ? disable : launch);
      } catch (e) { error = e.message; }
    },
    shutdown() {
      if (quitting) return;
      quitting = true;
      stop();
      if (config && !stage) void save().catch(() => {});
    },
  };
};
