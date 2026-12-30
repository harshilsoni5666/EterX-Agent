'use strict';

const { EventEmitter } = require('node:events');
const {
  isValidDeviceId,
  mergeDeviceLists,
  normalizeAdapter,
  openBluetoothSettings,
  platformLabel,
} = require('./bluetooth-common');
function createPlatformBackend(platform = process.platform) {
  if (platform === 'win32') {
    const { WindowsBluetoothBackend } = require('./bluetooth-windows');
    return new WindowsBluetoothBackend();
  }
  if (platform === 'darwin') {
    const { MacBluetoothBackend } = require('./bluetooth-macos');
    return new MacBluetoothBackend();
  }
  if (platform === 'linux') {
    const { LinuxBluetoothBackend } = require('./bluetooth-linux');
    return new LinuxBluetoothBackend();
  }
  return null;
}

class BluetoothManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.platform = options.platform || process.platform;
    this.backend = options.backend !== undefined ? options.backend : createPlatformBackend(this.platform);
    this.subscribers = new Set();
    this.destroyHandlers = new WeakMap();
    this.busyDeviceId = null;
    this.lastError = '';
    this.permissionHelp = false;
    this.startPromise = null;
    this.refreshPromise = null;

    if (this.backend && typeof this.backend.on === 'function') {
      this.backend.on('change', () => {
        this._broadcast();
      });
    }
  }

  getSnapshot() {
    const raw = this.backend?.getSnapshot?.() || {};
    const adapter = normalizeAdapter(raw.adapter || {
      available: Boolean(this.backend),
      powered: false,
      canTogglePower: false,
      scanning: false,
      reason: this.backend ? undefined : 'unsupported',
    });
    const rawDevices = Array.isArray(raw.devices) ? raw.devices : [];
    const devices = mergeDeviceLists(
      adapter.powered ? rawDevices : rawDevices.map(device => ({ ...device, connected: false })),
    );
    return {
      platform: platformLabel(this.platform),
      adapter,
      devices,
      pairingRequest: adapter.powered ? (raw.pairingRequest || null) : null,
      busyDeviceId: this.busyDeviceId,
      ...(this.lastError ? { error: this.lastError } : {}),
      ...(this.permissionHelp ? { permissionHelp: true } : {}),
      updatedAt: Date.now(),
    };
  }

  _broadcast() {
    if (!this.subscribers.size && !this.listenerCount('state')) return;
    const snapshot = this.getSnapshot();
    this.emit('state', snapshot);
    for (const target of this.subscribers) {
      if (!target || (typeof target.isDestroyed === 'function' && target.isDestroyed())) {
        this.unsubscribe(target);
        continue;
      }
      try {
        target.send('voice-bluetooth-state', snapshot);
      } catch {
        this.unsubscribe(target);
      }
    }
  }

  async _ensureReady() {
    if (!this.backend) return false;
    if (!this.startPromise) {
      const start = Promise.resolve(this.backend.ensureStarted?.()).finally(() => {
        if (this.startPromise === start) this.startPromise = null;
      });
      this.startPromise = start;
    }
    return this.startPromise;
  }

  _refreshDevices() {
    if (this.refreshPromise) return this.refreshPromise;
    const read = this._ensureReady().then(async loaded => {
      // Some backends enumerate every device during startup. Only request
      // another enumeration if the worker was already running or needs one.
      if (loaded !== true && this.refreshPromise === read) await this.backend?.refresh?.();
    }).finally(() => {
      if (this.refreshPromise === read) this.refreshPromise = null;
    });
    this.refreshPromise = read;
    return read;
  }

  _stopIdle() {
    if (this.subscribers.size > 0) return;
    this.startPromise = null;
    this.refreshPromise = null;
    this.busyDeviceId = null;
    this.lastError = '';
    this.permissionHelp = false;
    try {
      this.backend?.stop?.();
    } catch {}
  }

  async subscribe(webContents) {
    if (webContents && typeof webContents.send === 'function') {
      if (!this.subscribers.has(webContents)) {
        this.subscribers.add(webContents);
        if (typeof webContents.once === 'function' && !this.destroyHandlers.has(webContents)) {
          const onDestroyed = () => this.unsubscribe(webContents);
          this.destroyHandlers.set(webContents, onDestroyed);
          webContents.once('destroyed', onDestroyed);
          webContents.on?.('render-process-gone', onDestroyed);
          webContents.on?.('did-start-navigation', (details, url, inPlace, mainFrame) => {
            const navigation = typeof url === 'object' && url ? url : details;
            if ((navigation?.isMainFrame ?? mainFrame) && !(navigation?.isSameDocument ?? inPlace)) onDestroyed();
          });
        }
      }
    }
    try {
      await this._refreshDevices();
    } catch (error) {
      if (this.subscribers.has(webContents)) this.lastError = error?.message || 'Bluetooth devices could not be loaded.';
    }
    return this.getSnapshot();
  }

  unsubscribe(webContents) {
    if (this.subscribers.delete(webContents) && this.subscribers.size === 0) {
      this._stopIdle();
    }
    return true;
  }

  async refresh(scan = false) {
    this.lastError = '';
    this.permissionHelp = false;
    if (!this.backend) return this.getSnapshot();
    try {
      if (scan) await this.startScan();
      else await this._refreshDevices();
      return this.getSnapshot();
    } finally {
      if (!scan && !this.subscribers.size && !this.busyDeviceId && !this.refreshPromise) this._stopIdle();
    }
  }

  async setPower(enabled) {
    this.lastError = '';
    this.permissionHelp = false;
    if (!this.backend) return { ok: false, error: 'Bluetooth control is unavailable on this platform.', state: this.getSnapshot() };
    await this._ensureReady();
    const res = await this.backend.setPower(Boolean(enabled));
    this.lastError = res?.ok ? '' : (res?.error || 'Could not change Bluetooth power.');
    this.permissionHelp = Boolean(res?.permissionHelp);
    this._broadcast();
    return { ok: Boolean(res?.ok), ...(this.lastError ? { error: this.lastError } : {}), state: this.getSnapshot() };
  }

  async startScan() {
    this.lastError = '';
    this.permissionHelp = false;
    if (!this.backend) return { ok: false, error: 'Bluetooth scanning is unavailable on this platform.', state: this.getSnapshot() };
    await this._ensureReady();
    const res = await this.backend.startScan();
    if (!res?.ok) {
      this.lastError = res?.error || 'Could not scan for nearby Bluetooth devices.';
      this.permissionHelp = Boolean(res?.permissionHelp);
    }
    this._broadcast();
    return { ok: Boolean(res?.ok), ...(this.lastError ? { error: this.lastError } : {}), state: this.getSnapshot() };
  }

  async stopScan() {
    if (!this.backend) return { ok: true, state: this.getSnapshot() };
    await this.backend.stopScan?.();
    this._broadcast();
    return { ok: true, state: this.getSnapshot() };
  }

  async _runDeviceAction(id, verb, fn) {
    if (!isValidDeviceId(id, this.platform)) {
      return { ok: false, error: 'Invalid Bluetooth device identifier.', state: this.getSnapshot() };
    }
    if (!this.backend) {
      return { ok: false, error: 'Bluetooth is unavailable on this platform.', state: this.getSnapshot() };
    }
    if (this.busyDeviceId) {
      return { ok: false, error: 'Another Bluetooth device action is already in progress.', state: this.getSnapshot() };
    }
    this.lastError = '';
    this.permissionHelp = false;
    this.busyDeviceId = id;
    this._broadcast();
    try {
      await this._ensureReady();
      const res = await fn(id);
      const ok = typeof res === 'boolean' ? res : Boolean(res?.ok);
      if (!ok) {
        this.lastError = res?.error || `Could not ${verb} this device.`;
        this.permissionHelp = Boolean(res?.permissionHelp);
      }
      return { ok, ...(this.lastError ? { error: this.lastError } : {}), state: this.getSnapshot() };
    } catch (error) {
      this.lastError = error?.message || `Could not ${verb} this device.`;
      return { ok: false, error: this.lastError, state: this.getSnapshot() };
    } finally {
      this.busyDeviceId = null;
      this._broadcast();
      if (!this.subscribers.size) this._stopIdle();
    }
  }

  pair(id) {
    return this._runDeviceAction(id, 'pair', target => this.backend.pair(target));
  }

  async respondPairing(payload) {
    if (!this.backend || !payload || typeof payload.sessionId !== 'string') {
      return { ok: false, state: this.getSnapshot() };
    }
    const res = await this.backend.respondPairing({
      sessionId: payload.sessionId,
      accept: Boolean(payload.accept),
      pin: typeof payload.pin === 'string' ? payload.pin : '',
    });
    this._broadcast();
    return { ok: Boolean(res?.ok), state: this.getSnapshot() };
  }

  connect(id) {
    return this._runDeviceAction(id, 'connect', target => this.backend.connect(target));
  }

  disconnect(id) {
    return this._runDeviceAction(id, 'disconnect', target => this.backend.disconnect(target));
  }

  unpair(id) {
    return this._runDeviceAction(id, 'remove', target => this.backend.unpair(target));
  }

  shutdown() {
    this.subscribers.clear();
    this._stopIdle();
  }
}

const defaultManager = new BluetoothManager();

async function listBluetoothDevices(scan = false) {
  const snapshot = await defaultManager.refresh(scan === true);
  return snapshot.devices;
}

async function connectBluetoothDevice(id) {
  const result = await defaultManager.connect(id);
  return Boolean(result?.ok);
}

module.exports = {
  BluetoothManager,
  defaultManager,
  listBluetoothDevices,
  connectBluetoothDevice,
  openBluetoothSettings,
};
