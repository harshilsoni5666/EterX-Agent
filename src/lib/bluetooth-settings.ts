export type BluetoothCategory =
  | 'headphones'
  | 'headset'
  | 'earbuds'
  | 'speaker'
  | 'microphone'
  | 'keyboard'
  | 'mouse'
  | 'gamepad'
  | 'phone'
  | 'computer'
  | 'wearable'
  | 'other';

export type BluetoothBatteryDetails = {
  main?: number;
  left?: number;
  right?: number;
  case?: number;
};

export type BluetoothDevice = {
  id: string;
  address?: string;
  name: string;
  category?: BluetoothCategory;
  audio: boolean;
  paired: boolean;
  connected: boolean;
  canPair?: boolean;
  rssi?: number;
  battery?: number;
  batteryDetails?: BluetoothBatteryDetails;
  profiles?: string[];
};

export type BluetoothAdapterState = {
  available: boolean;
  powered: boolean;
  canTogglePower: boolean;
  scanning: boolean;
  discoverable?: boolean;
  name?: string;
  address?: string;
  reason?: string;
};

export type BluetoothPairingRequest = {
  sessionId: string;
  deviceId: string;
  deviceName: string;
  kind: 'confirm-pin' | 'display-pin' | 'provide-pin' | 'confirm-only';
  pin?: string;
};

export type BluetoothActionResult = {
  ok: boolean;
  error?: string;
  permissionHelp?: boolean;
  state?: BluetoothSnapshot;
};

export type BluetoothSnapshot = {
  platform: 'windows' | 'macos' | 'linux' | 'unknown';
  adapter: BluetoothAdapterState;
  devices: BluetoothDevice[];
  pairingRequest: BluetoothPairingRequest | null;
  busyDeviceId?: string | null;
  error?: string;
  permissionHelp?: boolean;
  updatedAt?: number;
};

export type AudioOption = { value: string; label: string };

const nameKey = (name: string) =>
  name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Matches a Bluetooth device name against browser MediaDeviceInfo options.
 * For speaker outputs, prefers high-quality Stereo/A2DP endpoints over Hands-Free when both exist.
 */
export function matchingAudioEndpoint(
  deviceName: string,
  choices: readonly AudioOption[],
  kind: 'audioinput' | 'audiooutput',
): AudioOption | undefined {
  const key = nameKey(deviceName);
  if (!key) return undefined;

  const exact = choices.find(choice => nameKey(choice.label) === key);
  if (exact) return exact;

  const keyTokens = key.split(' ').filter(Boolean);
  if (keyTokens.length === 0) return undefined;

  const candidates = choices.filter(choice => {
    const labelKey = nameKey(choice.label);
    if (key.length >= 3 && ` ${labelKey} `.includes(` ${key} `)) return true;
    if (keyTokens.length >= 2) {
      const labelTokens = new Set(labelKey.split(' '));
      return keyTokens.every(token => labelTokens.has(token));
    }
    return false;
  });

  if (candidates.length <= 1) return candidates[0];

  if (kind === 'audiooutput') {
    const stereo = candidates.find(c => !/\bhands.?free\b|\bhfp\b|\bhsp\b/i.test(c.label));
    if (stereo) return stereo;
  }
  return candidates[0];
}

export function formatBatteryLabel(device: Pick<BluetoothDevice, 'connected' | 'battery' | 'batteryDetails'>): string | null {
  if (!device.connected) return null;
  const details = device.batteryDetails;
  if (details && (details.left !== undefined || details.right !== undefined)) {
    const parts: string[] = [];
    if (details.left !== undefined) parts.push(`L ${details.left}%`);
    if (details.right !== undefined) parts.push(`R ${details.right}%`);
    if (details.case !== undefined) parts.push(`Case ${details.case}%`);
    if (parts.length > 0) return parts.join(' · ');
  }
  if (typeof device.battery === 'number' && Number.isFinite(device.battery)) {
    return `${Math.round(device.battery)}%`;
  }
  return null;
}

export function formatSignalLabel(rssi?: number): string | null {
  if (typeof rssi !== 'number' || !Number.isFinite(rssi)) return null;
  if (rssi >= -60) return 'Strong signal';
  if (rssi >= -76) return 'Good signal';
  return 'Weak signal';
}

export function formatPairingPin(pin?: string): string {
  const raw = String(pin || '').trim();
  if (/^\d{6}$/.test(raw)) return `${raw.slice(0, 3)} ${raw.slice(3)}`;
  return raw;
}

export function deviceCategoryLabel(category?: BluetoothCategory): string {
  switch (category) {
    case 'headphones': return 'Headphones';
    case 'headset': return 'Headset';
    case 'earbuds': return 'Earbuds';
    case 'speaker': return 'Speaker';
    case 'microphone': return 'Microphone';
    case 'keyboard': return 'Keyboard';
    case 'mouse': return 'Mouse';
    case 'gamepad': return 'Controller';
    case 'phone': return 'Phone';
    case 'computer': return 'Computer';
    case 'wearable': return 'Wearable';
    default: return 'Bluetooth device';
  }
}

export function formatDeviceSubtitle(
  device: BluetoothDevice,
  options: {
    hasAudioEndpoint: boolean;
    busyAction?: 'connecting' | 'disconnecting' | 'pairing' | 'removing' | null;
    adapterPowered: boolean;
  },
): string {
  if (options.busyAction === 'connecting') return 'Connecting…';
  if (options.busyAction === 'disconnecting') return 'Disconnecting…';
  if (options.busyAction === 'pairing') return 'Pairing…';
  if (options.busyAction === 'removing') return 'Removing…';

  if (device.paired) {
    if (!options.adapterPowered) return `Paired · ${deviceCategoryLabel(device.category)}`;
    if (device.connected) {
      if (options.hasAudioEndpoint) return 'Connected · Ready for audio';
      if (device.audio) return 'Connected · Audio active';
      return `Connected · ${deviceCategoryLabel(device.category)}`;
    }
    return `Paired · ${deviceCategoryLabel(device.category)}`;
  }

  const signal = formatSignalLabel(device.rssi);
  const category = deviceCategoryLabel(device.category);
  return signal ? `${category} · ${signal}` : `${category} · Available to pair`;
}

export function partitionBluetoothDevices<T extends BluetoothDevice>(
  devices: readonly T[],
  showAllDevices: boolean,
): {
  myDevices: T[];
  nearbyDevices: T[];
  hiddenNonAudioCount: number;
} {
  const paired = devices.filter(device => device.paired);
  const unpaired = devices.filter(device => !device.paired);
  const hasAudioDevices = devices.some(device => device.audio || device.connected);

  const visibleFilter = (device: T) =>
    showAllDevices || !hasAudioDevices || device.audio || device.connected;

  const myDevices = paired.filter(visibleFilter);
  const nearbyDevices = unpaired.filter(visibleFilter);
  const hiddenNonAudioCount = devices.filter(device => !device.audio && !device.connected).length;

  return { myDevices, nearbyDevices, hiddenNonAudioCount };
}
