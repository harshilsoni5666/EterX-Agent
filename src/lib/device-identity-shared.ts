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
  platform: string;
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

/** Trim a candidate device name and return null when empty. */
export function normalizeDeviceName(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

/** Check whether an unknown value is a supported device machine kind. */
export function isDeviceMachineKind(value: unknown): value is DeviceMachineKind {
  return typeof value === 'string' && VALID_MACHINE_KINDS.has(value as DeviceMachineKind);
}
