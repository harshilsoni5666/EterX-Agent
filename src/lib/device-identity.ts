import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type DeviceMachineKind =
  | 'server'
  | 'laptop'
  | 'desktop'
  | 'linux'
  | 'cloud'
  | 'mac-mini'
  | 'mac-studio';

export interface LocalDeviceIdentity {
  name: string;
  kind: DeviceMachineKind;
  platform: NodeJS.Platform;
}

const VALID_MACHINE_KINDS = new Set<DeviceMachineKind>([
  'server',
  'laptop',
  'desktop',
  'linux',
  'cloud',
  'mac-mini',
  'mac-studio',
]);

// SMBIOS 3.x System Enclosure chassis types.
const DMI_CHASSIS_KINDS: Readonly<Record<string, DeviceMachineKind>> = {
  '3': 'desktop',
  '4': 'desktop',
  '5': 'desktop',
  '6': 'desktop',
  '7': 'desktop',
  '8': 'laptop',
  '9': 'laptop',
  '10': 'laptop',
  '13': 'desktop',
  '14': 'laptop',
  '15': 'desktop',
  '16': 'desktop',
  '17': 'server',
  '18': 'server',
  '19': 'server',
  '20': 'server',
  '21': 'server',
  '22': 'server',
  '23': 'server',
  '24': 'server',
  '28': 'server',
  '31': 'laptop',
  '32': 'laptop',
  '35': 'desktop',
};

const VIRTUALIZATION_MARKERS = [
  'qemu',
  'kvm',
  'bochs',
  'vmware',
  'virtualbox',
  'innotek',
  'xen',
  'parallels',
  'amazon ec2',
  'google compute engine',
  'digitalocean',
  'hetzner',
  'linode',
  'vultr',
  'scaleway',
  'openstack',
  'cloud',
  'virtual machine',
];

export function normalizeDeviceName(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function isDeviceMachineKind(value: unknown): value is DeviceMachineKind {
  return typeof value === 'string' && VALID_MACHINE_KINDS.has(value as DeviceMachineKind);
}

export function machineKindFromAppleProductName(name: string): DeviceMachineKind | null {
  const normalized = name.trim().toLowerCase().replaceAll(/\s+/g, '');
  if (normalized.startsWith('macmini')) return 'mac-mini';
  if (normalized.startsWith('macstudio')) return 'mac-studio';
  if (normalized.startsWith('macbook')) return 'laptop';
  if (normalized.startsWith('imac') || normalized.startsWith('macpro')) return 'desktop';
  return null;
}

export function machineKindFromDmi(input: {
  chassisType: string | null;
  sysVendor: string | null;
  productName: string | null;
}): DeviceMachineKind | null {
  const productName = input.productName ?? '';
  const vendorAndProduct = `${input.sysVendor ?? ''} ${productName}`.toLowerCase();
  if (VIRTUALIZATION_MARKERS.some(marker => vendorAndProduct.includes(marker))) {
    return 'cloud';
  }
  const appleKind = machineKindFromAppleProductName(productName);
  if (appleKind) return appleKind;
  return input.chassisType ? (DMI_CHASSIS_KINDS[input.chassisType] ?? null) : null;
}

export function parseLinuxMachineInfoValue(raw: string, key: string): string | null {
  for (const line of raw.split(/\r?\n/g)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.startsWith(`${key}=`)) continue;
    const value = trimmed.slice(key.length + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      return normalizeDeviceName(value.slice(1, -1));
    }
    return normalizeDeviceName(value);
  }
  return null;
}

export function qualifyLocalHostname(input: {
  friendlyName?: string | null;
  hostname?: string | null;
  isWsl?: boolean;
  wslDistro?: string | null;
  override?: string | null;
}): string {
  const override = normalizeDeviceName(input.override);
  if (override) return override;
  const friendly = normalizeDeviceName(input.friendlyName);
  if (friendly) return friendly;
  const hostname = normalizeDeviceName(input.hostname);
  if (hostname) {
    if (input.isWsl) {
      const distro = normalizeDeviceName(input.wslDistro);
      return distro ? `${hostname} WSL (${distro})` : `${hostname} WSL`;
    }
    return hostname;
  }
  return 'Local device';
}

async function readTrimmedFile(path: string): Promise<string | null> {
  try {
    return normalizeDeviceName(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

async function runTrimmedCommand(command: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: 1500,
      windowsHide: true,
    });
    return normalizeDeviceName(stdout);
  } catch {
    return null;
  }
}

async function detectPlatformIdentity(platform: NodeJS.Platform): Promise<{
  friendlyName: string | null;
  isWsl: boolean;
  kind: DeviceMachineKind;
}> {
  const overrideKind = normalizeDeviceName(process.env.ETERX_MACHINE_KIND);
  const forcedKind = isDeviceMachineKind(overrideKind) ? overrideKind : null;

  if (platform === 'darwin') {
    const [computerName, ioreg, hwModel] = await Promise.all([
      runTrimmedCommand('scutil', ['--get', 'ComputerName']),
      forcedKind ? Promise.resolve(null) : runTrimmedCommand('ioreg', ['-rd1', '-n', 'product']),
      forcedKind ? Promise.resolve(null) : runTrimmedCommand('sysctl', ['-n', 'hw.model']),
    ]);
    const productName = ioreg?.match(/"product-name"\s*=\s*<"([^"]+)">/)?.[1] ?? hwModel;
    const detected = productName ? machineKindFromAppleProductName(productName) : null;
    return {
      friendlyName: computerName,
      isWsl: false,
      kind: forcedKind ?? detected ?? 'server',
    };
  }

  if (platform === 'linux') {
    const [kernelRelease, machineInfo, chassisType, sysVendor, productName] = await Promise.all([
      readTrimmedFile('/proc/sys/kernel/osrelease'),
      readTrimmedFile('/etc/machine-info'),
      forcedKind ? Promise.resolve(null) : readTrimmedFile('/sys/class/dmi/id/chassis_type'),
      forcedKind ? Promise.resolve(null) : readTrimmedFile('/sys/class/dmi/id/sys_vendor'),
      forcedKind ? Promise.resolve(null) : readTrimmedFile('/sys/class/dmi/id/product_name'),
    ]);
    const isWsl = Boolean(kernelRelease?.toLowerCase().includes('microsoft'));
    const prettyHostname = machineInfo
      ? parseLinuxMachineInfoValue(machineInfo, 'PRETTY_HOSTNAME')
      : await runTrimmedCommand('hostnamectl', ['--pretty']);
    const detected = isWsl ? 'linux' : machineKindFromDmi({ chassisType, sysVendor, productName });
    return {
      friendlyName: prettyHostname,
      isWsl,
      kind: forcedKind ?? detected ?? 'server',
    };
  }

  return {
    friendlyName: null,
    isWsl: false,
    kind: forcedKind ?? 'server',
  };
}

let cachedIdentity: LocalDeviceIdentity | null = null;
let inflightIdentity: Promise<LocalDeviceIdentity> | null = null;

/** Resolve the host machine's display name and icon classification once per process. */
export async function resolveLocalDeviceIdentity(): Promise<LocalDeviceIdentity> {
  if (cachedIdentity) return cachedIdentity;
  if (inflightIdentity) return inflightIdentity;

  inflightIdentity = (async () => {
    const platform = process.platform;
    const details = await detectPlatformIdentity(platform);
    const hostname = normalizeDeviceName(os.hostname()) ?? normalizeDeviceName(process.env.COMPUTERNAME);
    const identity: LocalDeviceIdentity = {
      name: qualifyLocalHostname({
        friendlyName: details.friendlyName,
        hostname,
        isWsl: details.isWsl,
        wslDistro: process.env.WSL_DISTRO_NAME,
        override: process.env.ETERX_DEVICE_NAME,
      }),
      kind: details.kind,
      platform,
    };
    cachedIdentity = identity;
    return identity;
  })().finally(() => {
    inflightIdentity = null;
  });

  return inflightIdentity;
}
