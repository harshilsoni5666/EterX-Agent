'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const {
  AUDIO_UUID_PATTERN,
  MAC_ADDRESS_PATTERN,
  normalizeAdapter,
  normalizeDevice,
  normalizeMacAddress,
  readCommand,
} = require('./bluetooth-common');

// Strip ANSI/CSI/OSC escape codes from interactive bluetoothctl output.
const ANSI_PATTERN = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[@-Z\\-_])/g;

function stripAnsi(text) {
  return String(text || '').replace(ANSI_PATTERN, '').replace(/\r/g, '');
}

function parseBluezBattery(line) {
  const match = /Battery Percentage:\s*(?:0x[\da-f]+\s*)?\(?(\d{1,3})\)?/i.exec(line);
  return match ? Number(match[1]) : undefined;
}

function parseBluezRssi(line) {
  const paren = /RSSI:\s*0x[\da-f]+\s*\((-?\d+)\)/i.exec(line);
  if (paren) return Number(paren[1]);
  const plain = /RSSI:\s*(-?\d+)/i.exec(line);
  return plain ? Number(plain[1]) : undefined;
}

function parseBluezController(text) {
  const header = /Controller\s+([\da-f:]{17})/i.exec(text);
  if (!header) return null;
  const powered = /^\s*Powered:\s*yes\s*$/im.test(text);
  const discovering = /^\s*Discovering:\s*yes\s*$/im.test(text);
  const discoverable = /^\s*Discoverable:\s*yes\s*$/im.test(text);
  const name = /^\s*(?:Alias|Name):\s*(.+)$/im.exec(text)?.[1]?.trim();
  return {
    available: true,
    powered,
    canTogglePower: true,
    scanning: discovering,
    discoverable,
    address: normalizeMacAddress(header[1]),
    name,
    reason: powered ? undefined : 'off',
  };
}

function parseBluezDeviceInfo(address, infoText, fallbackName = '') {
  const addr = normalizeMacAddress(address);
  if (!addr) return null;
  const alias = /^\s*Alias:\s*(.+)$/im.exec(infoText)?.[1]?.trim();
  const name = /^\s*Name:\s*(.+)$/im.exec(infoText)?.[1]?.trim();
  const icon = /^\s*Icon:\s*(.+)$/im.exec(infoText)?.[1]?.trim();
  const clsHex = /^\s*Class:\s*0x([\da-f]+)/im.exec(infoText)?.[1];
  const cls = clsHex ? parseInt(clsHex, 16) : undefined;
  const codMajor = cls !== undefined ? (cls >> 8) & 0x1f : undefined;
  const codMinor = cls !== undefined ? (cls >> 2) & 0x3f : undefined;
  const paired = /^\s*Paired:\s*yes\s*$/im.test(infoText);
  const connected = /^\s*Connected:\s*yes\s*$/im.test(infoText);
  const battery = parseBluezBattery(infoText);
  const rssi = parseBluezRssi(infoText);
  const uuids = [...infoText.matchAll(/^\s*UUID:\s*(.+)$/gim)].map(m => m[1].trim());
  const services = uuids.join(' ');
  const audio = /^\s*Icon:\s*audio[-\w]+\s*$/im.test(infoText) || AUDIO_UUID_PATTERN.test(services);

  return normalizeDevice({
    id: addr,
    address: addr,
    name: alias || name || fallbackName,
    icon,
    services,
    codMajor,
    codMinor,
    audio,
    paired,
    connected,
    canPair: !paired,
    battery,
    rssi,
  });
}

function parseAgentPrompt(text) {
  const confirmMatch = /\[agent\]\s*Confirm passkey\s+(\d{4,6})\s*\(yes\/no\):/i.exec(text);
  if (confirmMatch) {
    return { kind: 'confirm-pin', pin: confirmMatch[1] };
  }
  const passkeyDisplay = /\[agent\]\s*(?:Passkey|PIN code):\s*([0-9A-Za-z]+)/i.exec(text)
    || /Display(?:Passkey|PinCode)\s+.*?\(([0-9A-Za-z]+)\)/i.exec(text);
  if (passkeyDisplay) {
    return { kind: 'display-pin', pin: passkeyDisplay[1] };
  }
  if (/\[agent\]\s*Enter (?:PIN code|passkey)[^:]*:/i.test(text)) {
    return { kind: 'provide-pin' };
  }
  if (/\[agent\]\s*Authorize service\b[^:]*\(yes\/no\):/i.test(text)) {
    return { kind: 'authorize-service' };
  }
  return null;
}

class LinuxBluetoothBackend extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.startPromise = null;
    this.generation = 0;
    this.buffer = '';
    this.adapter = normalizeAdapter({ available: false, powered: false, canTogglePower: false, scanning: false });
    this.deviceMap = new Map();
    this.pairingRequest = null;
    this.activePairingAddress = null;
    this.scanTimer = null;
    this.infoQueue = new Set();
    this.infoTimer = null;
    this.pendingAction = null;
  }

  _write(cmd) {
    if (!this.child || this.child.killed) return false;
    this.child.stdin.write(`${cmd}\n`);
    return true;
  }

  async ensureStarted() {
    if (this.child && !this.child.killed) return;
    if (this.startPromise) return this.startPromise;

    const generation = this.generation;
    const start = (async () => {
      try {
        const showOut = await readCommand('bluetoothctl', ['show'], 4000);
        if (generation !== this.generation) return true;
        const parsedCtrl = parseBluezController(showOut);
        if (!parsedCtrl) {
          this.adapter = normalizeAdapter({ available: false, powered: false, canTogglePower: false, reason: 'unavailable' });
        } else {
          this.adapter = normalizeAdapter(parsedCtrl);
        }
      } catch {
        if (generation === this.generation) this.adapter = normalizeAdapter({ available: false, powered: false, canTogglePower: false, reason: 'unavailable' });
        return true;
      }

      await this._loadInitialDevices(generation);
      if (generation === this.generation) this._spawnInteractive();
      return true;
    })().finally(() => {
      if (this.startPromise === start) this.startPromise = null;
    });
    this.startPromise = start;
    return start;
  }

  async _loadInitialDevices(generation = this.generation) {
    try {
      const listOut = await readCommand('bluetoothctl', ['devices'], 4000);
      if (generation !== this.generation) return;
      const matches = [...listOut.matchAll(/^Device\s+([\da-f:]{17})\s+(.+)$/gim)]
        .filter(([, addr]) => MAC_ADDRESS_PATTERN.test(addr))
        .slice(0, 40);
      for (let i = 0; i < matches.length; i += 8) {
        const batch = await Promise.allSettled(
          matches.slice(i, i + 8).map(async ([, address, name]) => {
            const info = await readCommand('bluetoothctl', ['info', address], 3000);
            return parseBluezDeviceInfo(address, info, name);
          }),
        );
        if (generation !== this.generation) return;
        for (const item of batch) {
          if (item.status === 'fulfilled' && item.value) {
            this.deviceMap.set(item.value.id, item.value);
          }
        }
      }
      this.emit('change');
    } catch {}
  }

  _spawnInteractive() {
    if (this.child) return;
    const child = spawn('bluetoothctl', [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, LC_ALL: 'C', TERM: 'dumb', NO_COLOR: '1' },
    });
    this.child = child;
    this.buffer = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (this.child !== child) return;
      this.buffer += stripAnsi(chunk);
      this._processBuffer();
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (this.child !== child) return;
      const text = stripAnsi(chunk);
      if (/No default controller available/i.test(text)) {
        this.adapter = normalizeAdapter({ available: false, powered: false, canTogglePower: false, reason: 'unavailable' });
        this.emit('change');
      }
    });
    const detach = () => {
      if (this.child === child) this.child = null;
    };
    child.once('error', detach);
    child.once('exit', detach);
    child.stdin.on('error', () => { /* BlueZ can exit before accepting a command. */ });

    this._write('agent on');
    this._write('default-agent');
  }

  _scheduleInfoRefresh(address) {
    const addr = normalizeMacAddress(address);
    if (!addr) return;
    this.infoQueue.add(addr);
    if (this.infoTimer) return;
    const generation = this.generation;
    this.infoTimer = setTimeout(async () => {
      try {
        // Keep one drain active even when discovery keeps sending changes.
        while (generation === this.generation && this.infoQueue.size) {
          const targets = [];
          for (const address of this.infoQueue) {
            targets.push(address);
            this.infoQueue.delete(address);
            if (targets.length === 4) break;
          }
          const updates = await Promise.allSettled(targets.map(async address => {
            const info = await readCommand('bluetoothctl', ['info', address], 3000);
            return parseBluezDeviceInfo(address, info, this.deviceMap.get(address)?.name);
          }));
          if (generation !== this.generation) return;
          let changed = false;
          for (const item of updates) {
            if (item.status !== 'fulfilled' || !item.value) continue;
            this.deviceMap.set(item.value.id, item.value);
            changed = true;
          }
          if (changed) this.emit('change');
        }
      } finally {
        if (generation === this.generation) this.infoTimer = null;
      }
    }, 150);
  }

  _processBuffer() {
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      this._handleLine(line);
    }

    // Prompts from BlueZ agent arrive without trailing newline.
    const prompt = parseAgentPrompt(this.buffer);
    if (prompt) {
      this.buffer = '';
      if (prompt.kind === 'authorize-service') {
        this._write('yes');
        return;
      }
      if (prompt.kind === 'display-pin') {
        const dev = this.deviceMap.get(this.activePairingAddress);
        this.pairingRequest = {
          sessionId: crypto.randomUUID(),
          deviceId: this.activePairingAddress || '',
          deviceName: dev?.name || this.activePairingAddress || 'Bluetooth device',
          kind: 'display-pin',
          pin: prompt.pin,
        };
        this.emit('change');
        return;
      }
      const dev = this.deviceMap.get(this.activePairingAddress);
      this.pairingRequest = {
        sessionId: crypto.randomUUID(),
        deviceId: this.activePairingAddress || '',
        deviceName: dev?.name || this.activePairingAddress || 'Bluetooth device',
        kind: prompt.kind,
        ...(prompt.pin ? { pin: prompt.pin } : {}),
      };
      this.emit('change');
    }
  }

  _handleLine(line) {
    let changed = false;

    const newDev = /^\[NEW\]\s+Device\s+([\da-f:]{17})\s*(.*)$/i.exec(line);
    if (newDev) {
      const addr = normalizeMacAddress(newDev[1]);
      if (addr) {
        const prev = this.deviceMap.get(addr);
        const next = normalizeDevice({ ...(prev || {}), id: addr, address: addr, name: newDev[2] || prev?.name });
        if (next) this.deviceMap.set(addr, next);
        this._scheduleInfoRefresh(addr);
        changed = true;
      }
    }

    const delDev = /^\[DEL\]\s+Device\s+([\da-f:]{17})/i.exec(line);
    if (delDev) {
      const addr = normalizeMacAddress(delDev[1]);
      if (addr && this.deviceMap.delete(addr)) changed = true;
    }

    const chgDev = /^\[CHG\]\s+Device\s+([\da-f:]{17})\s+(.+)$/i.exec(line);
    if (chgDev) {
      const addr = normalizeMacAddress(chgDev[1]);
      const rest = chgDev[2];
      if (addr) {
        const prev = this.deviceMap.get(addr) || normalizeDevice({ id: addr, address: addr, name: '' });
        if (prev) {
          let updated = { ...prev };
          if (/^Connected:\s*(yes|no)/i.test(rest)) {
            updated.connected = /yes/i.test(rest);
            if (updated.connected) this._scheduleInfoRefresh(addr);
          } else if (/^Paired:\s*(yes|no)/i.test(rest)) {
            updated.paired = /yes/i.test(rest);
            updated.canPair = !updated.paired;
            if (updated.paired && this.pairingRequest?.deviceId === addr) {
              this.pairingRequest = null;
            }
          } else if (/^(?:Name|Alias):\s*(.+)$/i.test(rest)) {
            updated.name = /^(?:Name|Alias):\s*(.+)$/i.exec(rest)[1].trim();
          } else if (/^Icon:\s*(.+)$/i.test(rest)) {
            updated.icon = /^Icon:\s*(.+)$/i.exec(rest)[1].trim();
          } else if (/^RSSI:/i.test(rest)) {
            updated.rssi = parseBluezRssi(rest);
          } else if (/^Battery Percentage:/i.test(rest)) {
            updated.battery = parseBluezBattery(rest);
          }
          const normalized = normalizeDevice(updated);
          if (normalized) {
            this.deviceMap.set(addr, normalized);
            changed = true;
          }
        }
      }
    }

    const chgCtrl = /^\[CHG\]\s+Controller\s+([\da-f:]{17})\s+(.+)$/i.exec(line);
    if (chgCtrl) {
      const rest = chgCtrl[2];
      if (/^Powered:\s*(yes|no)/i.test(rest)) {
        const powered = /yes/i.test(rest);
        this.adapter = normalizeAdapter({
          ...this.adapter,
          available: true,
          powered,
          scanning: powered ? this.adapter.scanning : false,
          reason: powered ? undefined : 'off',
        });
        changed = true;
      } else if (/^Discovering:\s*(yes|no)/i.test(rest)) {
        this.adapter = normalizeAdapter({ ...this.adapter, scanning: /yes/i.test(rest) });
        changed = true;
      }
    }

    if (/No default controller available/i.test(line)) {
      this.adapter = normalizeAdapter({ available: false, powered: false, canTogglePower: false, reason: 'unavailable' });
      changed = true;
    }

    if (changed) this.emit('change');
  }

  getSnapshot() {
    return {
      adapter: this.adapter,
      devices: [...this.deviceMap.values()],
      pairingRequest: this.pairingRequest,
    };
  }

  async refresh() {
    const generation = this.generation;
    const loaded = await this.ensureStarted();
    if (loaded || generation !== this.generation || !this.adapter.available) return this.getSnapshot();
    try {
      const showOut = await readCommand('bluetoothctl', ['show'], 4000);
      if (generation !== this.generation) return this.getSnapshot();
      const ctrl = parseBluezController(showOut);
      if (ctrl) this.adapter = normalizeAdapter({ ...ctrl, scanning: this.adapter.scanning || ctrl.scanning });
      await this._loadInitialDevices();
    } catch {}
    return this.getSnapshot();
  }

  async setPower(enabled) {
    await this.ensureStarted();
    if (!this.adapter.available) return { ok: false, error: 'Bluetooth adapter was not found.' };
    try {
      await readCommand('bluetoothctl', ['power', enabled ? 'on' : 'off'], 6000);
      if (!enabled) await this.stopScan();
      await this.refresh();
      return { ok: this.adapter.powered === Boolean(enabled) };
    } catch (error) {
      const msg = String(error?.stderr || error?.message || '');
      if (/Blocked/i.test(msg)) {
        return { ok: false, error: 'Bluetooth is blocked by rfkill or a hardware switch.' };
      }
      return { ok: false, error: 'Could not change Bluetooth power state.' };
    }
  }

  async startScan() {
    await this.ensureStarted();
    if (!this.adapter.available || !this.adapter.powered) {
      return { ok: false, error: 'Turn on Bluetooth to scan for nearby devices.' };
    }
    this._write('scan on');
    this.adapter = normalizeAdapter({ ...this.adapter, scanning: true });
    this.emit('change');
    clearTimeout(this.scanTimer);
    this.scanTimer = setTimeout(() => { void this.stopScan(); }, 20_000);
    return { ok: true };
  }

  async stopScan() {
    clearTimeout(this.scanTimer);
    this.scanTimer = null;
    if (this.child) this._write('scan off');
    if (this.adapter.scanning) {
      this.adapter = normalizeAdapter({ ...this.adapter, scanning: false });
      this.emit('change');
    }
    return { ok: true };
  }

  async pair(id) {
    const addr = normalizeMacAddress(id);
    if (!addr) return { ok: false, error: 'Invalid Bluetooth device address.' };
    await this.ensureStarted();
    this.activePairingAddress = addr;
    this._write(`pair ${addr}`);
    const deadline = Date.now() + 30_000;
    try {
      while (Date.now() < deadline) {
        const info = await readCommand('bluetoothctl', ['info', addr], 3000).catch(() => '');
        const parsed = parseBluezDeviceInfo(addr, info, this.deviceMap.get(addr)?.name);
        if (parsed?.paired) {
          this.deviceMap.set(addr, parsed);
          this.pairingRequest = null;
          this._write(`trust ${addr}`);
          if (parsed.audio && !parsed.connected) {
            await readCommand('bluetoothctl', ['--timeout', '12', 'connect', addr], 15_000).catch(() => {});
            await this.refresh();
          } else {
            this.emit('change');
          }
          return { ok: true };
        }
        await new Promise(resolve => setTimeout(resolve, 450));
      }
      return { ok: false, error: 'Pairing timed out. Check that the device is in pairing mode.' };
    } finally {
      this.activePairingAddress = null;
      this.pairingRequest = null;
      this.emit('change');
    }
  }

  async respondPairing({ sessionId, accept, pin = '' }) {
    if (!this.pairingRequest || this.pairingRequest.sessionId !== sessionId) return { ok: false };
    const req = this.pairingRequest;
    this.pairingRequest = null;
    this.emit('change');
    if (req.kind === 'provide-pin') {
      const safePin = String(pin || '').replace(/[\r\n]/g, '').slice(0, 32);
      if (accept && safePin) this._write(safePin);
      else this._write('cancel');
      return { ok: true };
    }
    this._write(accept ? 'yes' : 'no');
    return { ok: true };
  }

  async connect(id) {
    const addr = normalizeMacAddress(id);
    if (!addr) return { ok: false, error: 'Invalid Bluetooth device address.' };
    await this.ensureStarted();
    try {
      await readCommand('bluetoothctl', ['trust', addr], 3000).catch(() => {});
      await readCommand('bluetoothctl', ['--timeout', '12', 'connect', addr], 15_000);
      await this.refresh();
      const dev = this.deviceMap.get(addr);
      if (dev?.connected) return { ok: true };
      return { ok: false, error: 'Could not connect. Check that the device is on and within range.' };
    } catch {
      await this.refresh();
      return { ok: false, error: 'Could not connect. Check that the device is on and within range.' };
    }
  }

  async disconnect(id) {
    const addr = normalizeMacAddress(id);
    if (!addr) return { ok: false, error: 'Invalid Bluetooth device address.' };
    try {
      await readCommand('bluetoothctl', ['disconnect', addr], 8000);
      await this.refresh();
      return { ok: !this.deviceMap.get(addr)?.connected };
    } catch {
      return { ok: false, error: 'Could not disconnect this device.' };
    }
  }

  async unpair(id) {
    const addr = normalizeMacAddress(id);
    if (!addr) return { ok: false, error: 'Invalid Bluetooth device address.' };
    try {
      await readCommand('bluetoothctl', ['remove', addr], 8000);
      this.deviceMap.delete(addr);
      this.emit('change');
      return { ok: true };
    } catch {
      return { ok: false, error: 'Could not remove this device.' };
    }
  }

  stop() {
    this.generation++;
    this.startPromise = null;
    this.infoQueue.clear();
    this.pairingRequest = null;
    this.activePairingAddress = null;
    this.buffer = '';
    clearTimeout(this.scanTimer);
    clearTimeout(this.infoTimer);
    this.scanTimer = null;
    this.infoTimer = null;
    if (this.child && !this.child.killed) {
      try {
        this._write('scan off');
        this._write('quit');
      } catch {}
      const c = this.child;
      setTimeout(() => {
        try { if (!c.killed) c.kill(); } catch {}
      }, 250).unref();
    }
    this.child = null;
  }
}

module.exports = {
  LinuxBluetoothBackend,
  parseAgentPrompt,
  parseBluezBattery,
  parseBluezController,
  parseBluezDeviceInfo,
  parseBluezRssi,
  stripAnsi,
};
