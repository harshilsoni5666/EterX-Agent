'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const {
  isValidDeviceId,
  normalizeAdapter,
  normalizeBatteryDetails,
  normalizeDevice,
  normalizeMacAddress,
  readCommand,
} = require('./bluetooth-common');

function parseSystemProfilerBluetooth(rawJson) {
  const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson || '{}') : (rawJson || {});
  const adapters = Array.isArray(parsed.SPBluetoothDataType) ? parsed.SPBluetoothDataType : [];
  let adapterInfo = null;
  const devices = [];

  for (const entry of adapters) {
    if (!entry || typeof entry !== 'object') continue;
    const ctrl = entry.controller_properties || entry;
    const powered = ctrl.controller_state === 'attrib_on' || ctrl.controller_power === 'attrib_on';
    adapterInfo = {
      available: true,
      powered,
      canTogglePower: true,
      address: normalizeMacAddress(ctrl.controller_address),
      discoverable: ctrl.controller_discoverable === 'attrib_on',
      reason: powered ? undefined : 'off',
    };

    for (const key of ['device_connected', 'device_not_connected']) {
      const bucket = entry[key];
      const rows = Array.isArray(bucket) ? bucket : bucket ? [bucket] : [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        for (const [name, details] of Object.entries(row)) {
          if (!details || typeof details !== 'object') continue;
          const address = normalizeMacAddress(details.device_address);
          const batteryDetails = normalizeBatteryDetails({
            main: parsePercent(details.device_batteryLevelMain),
            left: parsePercent(details.device_batteryLevelLeft),
            right: parsePercent(details.device_batteryLevelRight),
            case: parsePercent(details.device_batteryLevelCase),
          });
          devices.push(normalizeDevice({
            id: address || name,
            address,
            name,
            minorType: details.device_minorType,
            services: details.device_services,
            connected: key === 'device_connected',
            paired: true,
            canPair: false,
            rssi: details.device_rssi,
            batteryDetails,
          }));
        }
      }
    }
  }

  return {
    adapter: adapterInfo || { available: false, powered: false, canTogglePower: false, reason: 'unavailable' },
    devices: devices.filter(Boolean),
  };
}

function parsePercent(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return undefined;
  const m = /(\d{1,3})\s*%?/.exec(value);
  return m ? Number(m[1]) : undefined;
}

const JXA_STATUS = `
ObjC.import('IOBluetooth');
var ctrl = $.IOBluetoothHostController.defaultController;
var devices = [];
var paired = ObjC.unwrap($.IOBluetoothDevice.pairedDevices) || [];
for (var i = 0; i < paired.length; i++) {
  var d = paired[i];
  devices.push({
    id: ObjC.unwrap(d.addressString) || '',
    address: ObjC.unwrap(d.addressString) || '',
    name: ObjC.unwrap(d.name) || '',
    connected: Boolean(d.isConnected),
    paired: Boolean(d.isPaired),
    codMajor: Number(d.deviceClassMajor),
    codMinor: Number(d.deviceClassMinor),
    rssi: Number(d.RSSI)
  });
}
JSON.stringify({
  available: Boolean(ctrl),
  powered: Boolean(ctrl && Number(ctrl.powerState) === 1),
  address: ctrl && ctrl.addressAsString ? ObjC.unwrap(ctrl.addressAsString) : '',
  name: ctrl && ctrl.nameAsString ? ObjC.unwrap(ctrl.nameAsString) : '',
  devices: devices
});
`;

function jxaSetPower(enabled) {
  const state = enabled ? 1 : 0;
  return `
ObjC.import('IOBluetooth');
ObjC.bindFunction('IOBluetoothPreferenceSetControllerPowerState', ['void', ['int']]);
ObjC.bindFunction('IOBluetoothPreferenceGetControllerPowerState', ['int', []]);
$.IOBluetoothPreferenceSetControllerPowerState(${state});
delay(0.25);
JSON.stringify({ powered: Number($.IOBluetoothPreferenceGetControllerPowerState()) === 1 });
`;
}

function jxaDeviceAction(address, action) {
  const safeAddr = JSON.stringify(address);
  return `
ObjC.import('IOBluetooth');
var d = $.IOBluetoothDevice.deviceWithAddressString(${safeAddr});
if (!d) {
  JSON.stringify({ ok: false, error: 'Device not found.' });
} else if (${JSON.stringify(action)} === 'connect') {
  var rc = Number(d.openConnection);
  JSON.stringify({ ok: rc === 0 || Boolean(d.isConnected), code: rc, connected: Boolean(d.isConnected) });
} else if (${JSON.stringify(action)} === 'disconnect') {
  var rc = Number(d.closeConnection);
  JSON.stringify({ ok: rc === 0 || !Boolean(d.isConnected), code: rc, connected: Boolean(d.isConnected) });
} else if (${JSON.stringify(action)} === 'unpair') {
  if (typeof d.remove === 'function') {
    d.remove();
    JSON.stringify({ ok: !Boolean(d.isPaired) });
  } else {
    JSON.stringify({ ok: false, error: 'macOS prevented removing this device in-app.' });
  }
}
`;
}

const JXA_SCAN_SCRIPT = `
ObjC.import('Foundation');
ObjC.import('IOBluetooth');
var found = {};
var inquiryDone = false;
ObjC.registerSubclass({
  name: 'EterxBtInquiryDelegate',
  superclass: 'NSObject',
  protocols: ['IOBluetoothDeviceInquiryDelegate'],
  methods: {
    'deviceInquiryDeviceFound:device:': {
      types: ['void', ['id', 'id', 'id']],
      implementation: function(inquiry, device) {
        var addr = ObjC.unwrap(device.addressString) || '';
        if (!addr) return;
        var item = {
          id: addr,
          address: addr,
          name: ObjC.unwrap(device.name) || '',
          paired: Boolean(device.isPaired),
          connected: Boolean(device.isConnected),
          codMajor: Number(device.deviceClassMajor),
          codMinor: Number(device.deviceClassMinor),
          rssi: Number(device.RSSI)
        };
        found[addr] = item;
        var out = $.NSString.stringWithString(JSON.stringify({ event: 'device', device: item }) + '\\n');
        $.NSFileHandle.fileHandleWithStandardOutput.writeData(out.dataUsingEncoding($.NSUTF8StringEncoding));
      }
    },
    'deviceInquiryDeviceNameUpdated:device:devicesRemaining:': {
      types: ['void', ['id', 'id', 'id', 'unsigned int']],
      implementation: function(inquiry, device) {
        var addr = ObjC.unwrap(device.addressString) || '';
        if (!addr) return;
        var item = {
          id: addr,
          address: addr,
          name: ObjC.unwrap(device.name) || '',
          paired: Boolean(device.isPaired),
          connected: Boolean(device.isConnected),
          codMajor: Number(device.deviceClassMajor),
          codMinor: Number(device.deviceClassMinor),
          rssi: Number(device.RSSI)
        };
        found[addr] = item;
        var out = $.NSString.stringWithString(JSON.stringify({ event: 'device', device: item }) + '\\n');
        $.NSFileHandle.fileHandleWithStandardOutput.writeData(out.dataUsingEncoding($.NSUTF8StringEncoding));
      }
    },
    'deviceInquiryComplete:error:aborted:': {
      types: ['void', ['id', 'id', 'int', 'bool']],
      implementation: function(inquiry, error) {
        inquiryDone = true;
        var out = $.NSString.stringWithString(JSON.stringify({ event: 'done', error: Number(error) }) + '\\n');
        $.NSFileHandle.fileHandleWithStandardOutput.writeData(out.dataUsingEncoding($.NSUTF8StringEncoding));
      }
    }
  }
});
var delegate = $.EterxBtInquiryDelegate.alloc.init;
var inquiry = $.IOBluetoothDeviceInquiry.inquiryWithDelegate(delegate);
inquiry.inquiryLength = 10;
inquiry.updateNewDeviceNames = true;
var rc = Number(inquiry.start);
if (rc !== 0) {
  console.log(JSON.stringify({ event: 'error', code: rc }));
} else {
  var deadline = Date.now() + 11500;
  while (!inquiryDone && Date.now() < deadline) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.25));
  }
  inquiry.stop;
}
`;

class MacBluetoothBackend extends EventEmitter {
  constructor() {
    super();
    this.pollTimer = null;
    this.generation = 0;
    this.refreshPromise = null;
    this.scanChild = null;
    this.pairedDevices = [];
    this.discoveredByAddr = new Map();
    this.adapter = normalizeAdapter({ available: true, powered: false, canTogglePower: true, scanning: false });
    this.blueutilPath = undefined;
    this.lastFingerprint = '';
  }

  async _findBlueutil() {
    if (this.blueutilPath !== undefined) return this.blueutilPath;
    for (const candidate of ['/opt/homebrew/bin/blueutil', '/usr/local/bin/blueutil', 'blueutil']) {
      try {
        await readCommand(candidate, ['--version'], 1500);
        this.blueutilPath = candidate;
        return candidate;
      } catch {}
    }
    this.blueutilPath = null;
    return null;
  }

  async _jxa(script, timeout = 8000) {
    const out = await readCommand('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], timeout);
    return JSON.parse(String(out || '{}').trim() || '{}');
  }

  async refresh(afterChange = false) {
    // A device action needs a read started after the change. Normal polls
    // share a slow system_profiler invocation instead of spawning another.
    const generation = this.generation;
    if (afterChange && this.refreshPromise) await this.refreshPromise.catch(() => {});
    if (generation !== this.generation) return this.getSnapshot();
    if (!this.refreshPromise) {
      const read = this._readSnapshot(generation).finally(() => {
        if (this.refreshPromise === read) this.refreshPromise = null;
      });
      this.refreshPromise = read;
    }
    return this.refreshPromise;
  }

  async _readSnapshot(generation) {
    const [profilerResult, jxaResult] = await Promise.allSettled([
      readCommand('/usr/sbin/system_profiler', ['SPBluetoothDataType', '-detailLevel', 'basic', '-json'], 8000)
        .then(parseSystemProfilerBluetooth),
      this._jxa(JXA_STATUS, 5000),
    ]);

    if (generation !== this.generation) return this.getSnapshot();
    const profiler = profilerResult.status === 'fulfilled' ? profilerResult.value : null;
    const jxa = jxaResult.status === 'fulfilled' ? jxaResult.value : null;

    const powered = jxa?.powered ?? profiler?.adapter?.powered ?? false;
    const available = jxa?.available ?? profiler?.adapter?.available ?? true;
    this.adapter = normalizeAdapter({
      available,
      powered,
      canTogglePower: true,
      scanning: Boolean(this.scanChild),
      name: jxa?.name || profiler?.adapter?.name,
      address: jxa?.address || profiler?.adapter?.address,
      discoverable: profiler?.adapter?.discoverable,
      reason: !available ? 'unavailable' : powered ? undefined : 'off',
    });

    const combined = [
      ...(profiler?.devices || []),
      ...(Array.isArray(jxa?.devices) ? jxa.devices : []),
    ];
    this.pairedDevices = combined.map(normalizeDevice).filter(Boolean);
    if (!powered) this.discoveredByAddr.clear();

    const snapshot = this.getSnapshot();
    const fp = JSON.stringify({ adapter: snapshot.adapter, devices: snapshot.devices });
    if (fp !== this.lastFingerprint) {
      this.lastFingerprint = fp;
      this.emit('change');
    }
    return snapshot;
  }

  getSnapshot() {
    const map = new Map();
    for (const d of [...this.pairedDevices, ...this.discoveredByAddr.values()]) {
      const key = d.address || d.id.toLowerCase();
      const prev = map.get(key);
      if (!prev) {
        map.set(key, d);
        continue;
      }
      map.set(key, normalizeDevice({
        ...prev,
        ...d,
        batteryDetails: d.batteryDetails || prev.batteryDetails,
        battery: d.battery ?? prev.battery,
        paired: prev.paired || d.paired,
        connected: prev.connected || d.connected,
        audio: prev.audio || d.audio,
      }));
    }
    return {
      adapter: this.adapter,
      devices: [...map.values()].filter(Boolean),
      pairingRequest: null,
    };
  }

  async ensureStarted() {
    if (this.pollTimer) return false;
    const generation = this.generation;
    await this.refresh();
    if (generation === this.generation && !this.pollTimer) {
      this.pollTimer = setInterval(() => {
        void this.refresh().catch(() => {});
      }, 2500);
      if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
    }
    return true;
  }

  async setPower(enabled) {
    try {
      const result = await this._jxa(jxaSetPower(Boolean(enabled)), 6000);
      if (result.powered === Boolean(enabled)) {
        await this.refresh(true);
        return { ok: true };
      }
    } catch {}
    const blueutil = await this._findBlueutil();
    if (blueutil) {
      try {
        await readCommand(blueutil, ['--power', enabled ? '1' : '0'], 6000);
        await this.refresh(true);
        return { ok: true };
      } catch {}
    }
    await this.refresh(true);
    if (this.adapter.powered === Boolean(enabled)) return { ok: true };
    return {
      ok: false,
      permissionHelp: true,
      error: 'macOS restricted Bluetooth power control here. Toggle Bluetooth from Control Center or System Settings.',
    };
  }

  async startScan() {
    if (this.scanChild) return { ok: true };
    const generation = this.generation;
    await this.refresh();
    if (generation !== this.generation) return { ok: false, error: 'Bluetooth settings were closed.' };
    if (this.scanChild) return { ok: true };
    if (!this.adapter.powered) {
      return { ok: false, error: 'Turn on Bluetooth to scan for nearby devices.' };
    }
    this.discoveredByAddr.clear();
    const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA_SCAN_SCRIPT], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    this.scanChild = child;
    this.adapter = normalizeAdapter({ ...this.adapter, scanning: true });
    this.emit('change');

    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (this.scanChild !== child) return;
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.event === 'device' && msg.device) {
            const dev = normalizeDevice({ ...msg.device, canPair: !msg.device.paired });
            if (dev) {
              this.discoveredByAddr.set(dev.address || dev.id, dev);
              this.emit('change');
            }
          }
        } catch {}
      }
    });

    const finishScan = () => {
      if (this.scanChild === child) {
        this.scanChild = null;
        this.adapter = normalizeAdapter({ ...this.adapter, scanning: false });
        this.emit('change');
        void this.refresh(true).catch(() => {});
      }
    };
    child.once('error', finishScan);
    child.once('exit', finishScan);
    return { ok: true };
  }

  async stopScan() {
    if (this.scanChild) {
      const child = this.scanChild;
      this.scanChild = null;
      try { child.kill(); } catch {}
      this.adapter = normalizeAdapter({ ...this.adapter, scanning: false });
      this.emit('change');
    }
    return { ok: true };
  }

  async pair(id) {
    const addr = normalizeMacAddress(id);
    if (!isValidDeviceId(id, 'darwin') || !addr) {
      return { ok: false, error: 'Invalid Bluetooth device address.' };
    }
    const blueutil = await this._findBlueutil();
    if (blueutil) {
      try {
        await readCommand(blueutil, ['--pair', addr], 20_000);
        await readCommand(blueutil, ['--connect', addr], 12_000).catch(() => {});
        await this.refresh(true);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error.message || 'Could not pair device.' };
      }
    }
    // Attempt native IOBluetooth connection/SDP pairing via JXA
    try {
      const res = await this._jxa(jxaDeviceAction(addr.replace(/:/g, '-'), 'connect'), 15_000);
      await this.refresh(true);
      if (res.ok) return { ok: true };
    } catch {}
    return {
      ok: false,
      permissionHelp: true,
      error: 'macOS requires pairing new Bluetooth devices through System Settings → Bluetooth.',
    };
  }

  async respondPairing() {
    return { ok: false };
  }

  async connect(id) {
    const addr = normalizeMacAddress(id);
    if (!addr) return { ok: false, error: 'Invalid Bluetooth device address.' };
    const macAddr = addr.replace(/:/g, '-');
    try {
      const res = await this._jxa(jxaDeviceAction(macAddr, 'connect'), 14_000);
      if (res.ok) {
        await this.refresh(true);
        return { ok: true };
      }
    } catch {}
    const blueutil = await this._findBlueutil();
    if (blueutil) {
      try {
        await readCommand(blueutil, ['--connect', addr], 14_000);
        await this.refresh(true);
        return { ok: true };
      } catch {}
    }
    await this.refresh(true);
    return { ok: false, error: 'Could not connect. Check that the device is on and within range.' };
  }

  async disconnect(id) {
    const addr = normalizeMacAddress(id);
    if (!addr) return { ok: false, error: 'Invalid Bluetooth device address.' };
    const macAddr = addr.replace(/:/g, '-');
    try {
      const res = await this._jxa(jxaDeviceAction(macAddr, 'disconnect'), 10_000);
      if (res.ok) {
        await this.refresh(true);
        return { ok: true };
      }
    } catch {}
    const blueutil = await this._findBlueutil();
    if (blueutil) {
      try {
        await readCommand(blueutil, ['--disconnect', addr], 10_000);
        await this.refresh(true);
        return { ok: true };
      } catch {}
    }
    await this.refresh(true);
    return { ok: false, error: 'Could not disconnect this device.' };
  }

  async unpair(id) {
    const addr = normalizeMacAddress(id);
    if (!addr) return { ok: false, error: 'Invalid Bluetooth device address.' };
    const blueutil = await this._findBlueutil();
    if (blueutil) {
      try {
        await readCommand(blueutil, ['--unpair', addr], 10_000);
        this.discoveredByAddr.delete(addr);
        await this.refresh(true);
        return { ok: true };
      } catch {}
    }
    try {
      const res = await this._jxa(jxaDeviceAction(addr.replace(/:/g, '-'), 'unpair'), 8000);
      if (res.ok) {
        this.discoveredByAddr.delete(addr);
        await this.refresh(true);
        return { ok: true };
      }
      return { ok: false, permissionHelp: true, error: res.error || 'Could not remove device.' };
    } catch {
      return { ok: false, permissionHelp: true, error: 'Open macOS Bluetooth settings to forget this device.' };
    }
  }

  stop() {
    this.generation++;
    this.refreshPromise = null;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    void this.stopScan();
  }
}

module.exports = {
  MacBluetoothBackend,
  parseSystemProfilerBluetooth,
};
