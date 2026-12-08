'use strict';

const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const MAC_ADDRESS_PATTERN = /^(?:[\da-f]{2}[:\-]){5}[\da-f]{2}$/i;
const WINDOWS_DEVICE_ID_PATTERN = /^Bluetooth(?:LE)?#[\w#:{}.-]+$/i;
const AUDIO_UUID_PATTERN = /0000(?:1108|110a|110b|110c|110d|110e|1112|111e|111f|184e|1850|1853)-0000-1000-8000-00805f9b34fb/i;
const AUDIO_NAME_HINT = /\b(?:airpods|airdopes|earbuds?|buds|headset|headphones?|earphones?|speaker|soundbar|rockerz|wh-\d+|wf-\d+|qc\d+|beats|jbl|bose|sennheiser|sony|anker|soundcore|jabra|plantronics|poly|mic(?:rophone)?|audio)\b/i;

const VALID_CATEGORIES = new Set([
  'headphones',
  'headset',
  'earbuds',
  'speaker',
  'microphone',
  'keyboard',
  'mouse',
  'gamepad',
  'phone',
  'computer',
  'wearable',
  'other',
]);

const AUDIO_CATEGORIES = new Set(['headphones', 'headset', 'earbuds', 'speaker', 'microphone']);

function normalizeMacAddress(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!MAC_ADDRESS_PATTERN.test(trimmed)) return undefined;
  return trimmed.replace(/-/g, ':').toLowerCase();
}

function extractMacFromId(id) {
  if (typeof id !== 'string') return undefined;
  const direct = normalizeMacAddress(id);
  if (direct) return direct;
  const match = /-((?:[\da-f]{2}[:\-]){5}[\da-f]{2})$/i.exec(id.trim());
  return match ? normalizeMacAddress(match[1]) : undefined;
}

function isValidDeviceId(id, platform = process.platform) {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 260) return false;
  if (platform === 'win32') {
    return WINDOWS_DEVICE_ID_PATTERN.test(trimmed) || MAC_ADDRESS_PATTERN.test(trimmed);
  }
  return MAC_ADDRESS_PATTERN.test(trimmed);
}

function classifyFromCod(major, minor) {
  const maj = Number(major);
  const min = Number(minor);
  // CoD major 4 = Audio/Video (or Windows raw CoD bitmask 1024)
  if (maj === 4 || maj === 1024) {
    if (min === 1) return { category: 'headset', audio: true };
    if (min === 2) return { category: 'headset', audio: true };
    if (min === 4) return { category: 'microphone', audio: true };
    if (min === 5) return { category: 'speaker', audio: true };
    if (min === 6) return { category: 'headphones', audio: true };
    if (min === 7 || min === 8 || min === 10) return { category: 'speaker', audio: true };
    return { category: 'headphones', audio: true };
  }
  if (maj === 2 || maj === 512) return { category: 'phone', audio: false };
  if (maj === 1 || maj === 256) return { category: 'computer', audio: false };
  if (maj === 5 || maj === 1280) {
    if (min === 16 || min === 1 || min === 2) return { category: 'keyboard', audio: false };
    if (min === 32 || min === 3) return { category: 'mouse', audio: false };
    if (min === 4 || min === 8 || min === 12) return { category: 'gamepad', audio: false };
    return { category: 'other', audio: false };
  }
  if (maj === 7 || maj === 1792) return { category: 'wearable', audio: false };
  return null;
}

function classifyBluetoothCategory(hints = {}) {
  const { category, icon, aepCategory, minorType, services, name, codMajor, codMinor } = hints;
  if (typeof category === 'string' && VALID_CATEGORIES.has(category)) {
    return { category, audio: Boolean(hints.audio || AUDIO_CATEGORIES.has(category)) };
  }

  const descriptor = `${icon || ''} ${aepCategory || ''} ${minorType || ''} ${services || ''}`.toLowerCase();
  if (/headset|hands.?free|\bhfp\b|\bhsp\b|communication\.headset/.test(descriptor)) {
    return { category: 'headset', audio: true };
  }
  if (/earbud|earphone|in.?ear/.test(descriptor)) {
    return { category: 'earbuds', audio: true };
  }
  if (/headphone|a2dp|audio.?sink|audio-headphones/.test(descriptor)) {
    return { category: 'headphones', audio: true };
  }
  if (/loudspeaker|speaker|audio-card|audio\.speaker/.test(descriptor)) {
    return { category: 'speaker', audio: true };
  }
  if (/microphone|audio\.microphone/.test(descriptor)) {
    return { category: 'microphone', audio: true };
  }
  if (/keyboard/.test(descriptor)) return { category: 'keyboard', audio: false };
  if (/mouse|trackpad/.test(descriptor)) return { category: 'mouse', audio: false };
  if (/gamepad|joystick|controller|gaming/.test(descriptor)) return { category: 'gamepad', audio: false };
  if (/phone|smartphone|iphone|android/.test(descriptor)) return { category: 'phone', audio: false };
  if (/computer|laptop|desktop/.test(descriptor)) return { category: 'computer', audio: false };
  if (/watch|wearable/.test(descriptor)) return { category: 'wearable', audio: false };

  const cod = classifyFromCod(codMajor, codMinor);
  if (cod) return cod;

  if (AUDIO_UUID_PATTERN.test(String(services || '')) || AUDIO_NAME_HINT.test(String(name || ''))) {
    const lowerName = String(name || '').toLowerCase();
    if (/speaker|soundbar/.test(lowerName)) return { category: 'speaker', audio: true };
    if (/buds|airdopes|airpods|ear/.test(lowerName)) return { category: 'earbuds', audio: true };
    if (/mic/.test(lowerName)) return { category: 'microphone', audio: true };
    return { category: 'headphones', audio: true };
  }

  return { category: 'other', audio: Boolean(hints.audio) };
}

function clampPercent(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) return undefined;
  return Math.round(parsed);
}

function normalizeBatteryDetails(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const main = clampPercent(raw.main);
  const left = clampPercent(raw.left);
  const right = clampPercent(raw.right);
  const caseLevel = clampPercent(raw.case);
  const details = {};
  if (main !== undefined) details.main = main;
  if (left !== undefined) details.left = left;
  if (right !== undefined) details.right = right;
  if (caseLevel !== undefined) details.case = caseLevel;
  return Object.keys(details).length > 0 ? details : undefined;
}

function normalizeRssi(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < -127 || parsed > 20 || parsed === 0) return undefined;
  return Math.round(parsed);
}

function normalizeDevice(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 160) : '';
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 260) : '';
  const address = normalizeMacAddress(raw.address) || extractMacFromId(id);
  const label = name || (address ? `Bluetooth (${address.toUpperCase()})` : '');
  if (!label) return null;

  const classified = classifyBluetoothCategory({ ...raw, name: label });
  const connected = Boolean(raw.connected);
  const paired = Boolean(raw.paired);
  const batteryDetails = connected ? normalizeBatteryDetails(raw.batteryDetails) : undefined;
  const battery = connected
    ? (clampPercent(raw.battery) ?? batteryDetails?.main
      ?? (batteryDetails?.left !== undefined && batteryDetails?.right !== undefined
        ? Math.min(batteryDetails.left, batteryDetails.right)
        : batteryDetails?.left ?? batteryDetails?.right))
    : undefined;
  const rssi = (connected || !paired) ? normalizeRssi(raw.rssi) : undefined;
  const profiles = Array.isArray(raw.profiles)
    ? [...new Set(raw.profiles.filter(p => typeof p === 'string' && p.trim()).map(p => p.trim()))]
    : undefined;

  return {
    id: id || address || label.toLowerCase(),
    ...(address ? { address } : {}),
    name: label,
    category: classified.category,
    audio: Boolean(raw.audio || classified.audio),
    paired,
    connected,
    canPair: raw.canPair === undefined ? !paired : Boolean(raw.canPair),
    ...(rssi !== undefined ? { rssi } : {}),
    ...(battery !== undefined ? { battery } : {}),
    ...(batteryDetails ? { batteryDetails } : {}),
    ...(profiles && profiles.length > 0 ? { profiles } : {}),
    ...(typeof raw.lastSeen === 'number' ? { lastSeen: raw.lastSeen } : {}),
  };
}

function mergeDeviceLists(devices) {
  const byKey = new Map();
  for (const raw of devices) {
    const normalized = normalizeDevice(raw);
    if (!normalized) continue;
    const key = normalized.address || normalized.id.toLowerCase();
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, normalized);
      continue;
    }
    const mergedName = normalized.name.startsWith('Bluetooth (') && !prev.name.startsWith('Bluetooth (')
      ? prev.name
      : normalized.name;
    const mergedCategory = normalized.category !== 'other' ? normalized.category : prev.category;
    const mergedProfiles = normalized.profiles || prev.profiles
      ? [...new Set([...(prev.profiles || []), ...(normalized.profiles || [])])]
      : undefined;
    byKey.set(key, {
      id: prev.id.includes('#') ? prev.id : normalized.id,
      ...(normalized.address || prev.address ? { address: normalized.address || prev.address } : {}),
      name: mergedName,
      category: mergedCategory,
      audio: Boolean(prev.audio || normalized.audio),
      paired: Boolean(prev.paired || normalized.paired),
      connected: Boolean(prev.connected || normalized.connected),
      canPair: normalized.paired || prev.paired ? false : Boolean(prev.canPair || normalized.canPair),
      ...(normalized.rssi !== undefined || prev.rssi !== undefined ? { rssi: normalized.rssi ?? prev.rssi } : {}),
      ...(normalized.battery !== undefined || prev.battery !== undefined ? { battery: normalized.battery ?? prev.battery } : {}),
      ...(normalized.batteryDetails || prev.batteryDetails ? { batteryDetails: normalized.batteryDetails || prev.batteryDetails } : {}),
      ...(mergedProfiles && mergedProfiles.length > 0 ? { profiles: mergedProfiles } : {}),
      ...(Math.max(prev.lastSeen || 0, normalized.lastSeen || 0) > 0
        ? { lastSeen: Math.max(prev.lastSeen || 0, normalized.lastSeen || 0) }
        : {}),
    });
  }

  return [...byKey.values()].sort((a, b) => (
    Number(b.connected) - Number(a.connected)
    || Number(b.paired) - Number(a.paired)
    || Number(b.audio) - Number(a.audio)
    || (b.rssi ?? -999) - (a.rssi ?? -999)
    || a.name.localeCompare(b.name)
  ));
}

function normalizeAdapter(raw = {}) {
  return {
    available: raw.available !== false,
    powered: Boolean(raw.powered),
    canTogglePower: Boolean(raw.canTogglePower),
    scanning: Boolean(raw.scanning),
    discoverable: Boolean(raw.discoverable),
    ...(typeof raw.name === 'string' && raw.name.trim() ? { name: raw.name.trim() } : {}),
    ...(normalizeMacAddress(raw.address) ? { address: normalizeMacAddress(raw.address) } : {}),
    ...(typeof raw.reason === 'string' && raw.reason.trim() ? { reason: raw.reason.trim() } : {}),
  };
}

function platformLabel(platform = process.platform) {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  if (platform === 'linux') return 'linux';
  return 'unknown';
}

async function readCommand(command, args, timeout = 6000) {
  const { stdout } = await execFileAsync(command, args, {
    timeout,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  return stdout;
}

async function openBluetoothSettings(shell, platform = process.platform) {
  if (platform === 'win32') {
    await shell.openExternal('ms-settings:bluetooth');
    return true;
  }
  if (platform === 'darwin') {
    await shell.openExternal('x-apple.systempreferences:com.apple.BluetoothSettings');
    return true;
  }
  if (platform !== 'linux') return false;
  const kde = [['kcmshell6', 'kcm_bluetooth'], ['kcmshell5', 'kcm_bluetooth']];
  const gnome = ['gnome-control-center', 'bluetooth'];
  const launchers = /kde|plasma/i.test(process.env.XDG_CURRENT_DESKTOP || '') ? [...kde, gnome] : [gnome, ...kde];
  launchers.push(['blueman-manager']);
  for (const [command, ...args] of launchers) {
    const launched = await new Promise(resolve => {
      const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => {
        child.unref();
        resolve(true);
      }, 400);
      child.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.once('exit', code => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
    if (launched) return true;
  }
  return false;
}

module.exports = {
  AUDIO_UUID_PATTERN,
  MAC_ADDRESS_PATTERN,
  WINDOWS_DEVICE_ID_PATTERN,
  classifyBluetoothCategory,
  extractMacFromId,
  isValidDeviceId,
  mergeDeviceLists,
  normalizeAdapter,
  normalizeBatteryDetails,
  normalizeDevice,
  normalizeMacAddress,
  normalizeRssi,
  openBluetoothSettings,
  platformLabel,
  readCommand,
};
