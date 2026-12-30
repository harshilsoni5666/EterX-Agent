'use client';

import { useSyncExternalStore } from 'react';
import type { PendingToolApproval } from './chat-permissions';
import type { AskUserInput } from './ask-user';

export type MachineRouteKind = 'https' | 'tailscale' | 'lan';

export type MachineRoute = {
  id: string;
  origin: string;
  kind: MachineRouteKind;
  trustHttp?: boolean;
  learned?: boolean;
  label?: string;
  active?: boolean;
  status?: 'online' | 'offline' | 'revoked';
  latencyMs?: number;
  lastSeen?: number;
  lastError?: string;
};

export type MachineDiagnosisStep = {
  id: 'identity' | 'auth' | 'runtime';
  label: string;
  status: 'ok' | 'fail' | 'skipped';
  ms?: number;
  detail?: string;
};

export type MachineDiagnosis = {
  checkedAt: number;
  routeOrigin: string;
  routeKind: MachineRouteKind;
  latencyMs?: number;
  steps: MachineDiagnosisStep[];
};

export type MachinePermissions = {
  browse: boolean;
  run: boolean;
  agents: boolean;
};

export type HostResources = {
  sampledAt: number;
  cpuCount: number;
  cpuUtilization: number | null;
  loadAverage: number | null;
  totalMemoryBytes: number;
  availableMemoryBytes: number;
  disk: { totalBytes: number; freeBytes: number; usedBytes: number } | null;
  platform: string;
  arch: string;
  uptimeSeconds: number;
};

export type Machine = {
  id: string;
  name: string;
  origin: string;
  agents: boolean;
  pinned?: boolean;
  dpop?: boolean;
  verificationCode?: string;
  lastWorkspacePath?: string;
  lastModelKey?: string;
  activeRouteId?: string;
  activeRouteKind?: MachineRouteKind;
  latencyMs?: number;
  routes?: MachineRoute[];
  diagnosis?: MachineDiagnosis | null;
  permissions?: MachinePermissions | null;
  resources?: HostResources | null;
  status: 'unknown' | 'online' | 'offline' | 'revoked';
  error?: string;
  lastSeen?: number;
};

export type MachineTaskActivity = {
  type: string;
  text: string;
  timestamp: number;
};

export type MachineTask = {
  id: string;
  machineId: string;
  threadId: string;
  parent: string;
  agent: boolean;
  status: 'starting' | 'running' | 'stopping' | 'completed' | 'failed' | 'stopped';
  title: string;
  createdAt: number;
  endedAt?: number;
  workspacePath: string;
  modelKey: string;
  routeKind?: MachineRouteKind;
  phase?: string;
  retryAt?: number;
  needsInput?: boolean;
  offline?: boolean;
};

export type MachineDetail = MachineTask & {
  prompt: string;
  answer?: string;
  error?: string;
  elapsedMs?: number;
  activity?: string[];
  activityEntries?: MachineTaskActivity[];
  phase?: string;
  retryAt?: number;
  approvals?: PendingToolApproval[];
  questions?: Array<AskUserInput & { responseKey: string; timestamp: number }>;
};

export type MachineCatalog = {
  selected?: string;
  models: Array<{ key: string; label: string; modelId: string; provider: string }>;
};

export type MachineFolders = {
  current?: string;
  parent?: string;
  roots?: { name: string; path: string }[];
  folders?: { name: string; path: string; isProject?: boolean }[];
};

export type MachinePendingApproval = {
  approvalId: string;
  id: string;
  origin: string;
  kind: MachineRouteKind;
  name: string;
  verificationCode: string;
  expires: number;
};

export type MachineState = {
  localName: string;
  clientVerificationCode?: string;
  machines: Machine[];
  tasks: MachineTask[];
  error?: string;
  desktop?: boolean;
};

export type MachineDialogRequest =
  | { page: 'new'; id: string; initial?: string }
  | { page: 'task'; id: string }
  | { page: 'history' };

type Bridge = {
  machines?: (input: Record<string, unknown>) => Promise<unknown>;
  onMachinesChanged?: (notify: () => void) => () => void;
};

const desktop = () => (window as unknown as { electronAPI?: Bridge }).electronAPI;
export const machineError = (failure: unknown) => failure instanceof Error
  ? failure.message.replace(/^Error invoking remote method .*?Error: /, '') : 'Could not reach the desktop.';
export const isMachineTaskLive = (task: MachineTask) => ['starting', 'running', 'stopping'].includes(task.status);

export async function machineCommand<T>(action: string, fields: Record<string, unknown> = {}): Promise<T> {
  const invoke = desktop()?.machines;
  if (!invoke) throw new Error('Open the EterX desktop app to use Machines.');
  return await invoke({ ...fields, action }) as T;
}

// A single subscription across settings, composer, work panel, and task viewer.
const empty: MachineState = { localName: '', machines: [], tasks: [] };
const listeners = new Set<() => void>();
let state = empty;
let version = 0;
let unsubscribe: (() => void) | undefined;

export async function refreshMachines() {
  const request = ++version;
  const next = await machineCommand<MachineState>('list').catch(error => ({ ...state, error: machineError(error) }));
  if (request !== version) return;
  state = { ...next, desktop: Boolean(desktop()?.machines) };
  listeners.forEach(listener => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  if (listeners.size === 1) {
    unsubscribe = desktop()?.onMachinesChanged?.(() => void refreshMachines());
    void refreshMachines();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  };
};

export function useMachines() {
  return useSyncExternalStore(subscribe, () => state, () => empty);
}

// Cross-component opener so Work Panel and chat feed chips open one active MachineDialogHost.
const openListeners = new Set<(view: MachineDialogRequest) => void>();
export function openMachineDialog(view: MachineDialogRequest) {
  const target = openListeners.values().next().value;
  target?.(view);
}
export function subscribeMachineDialog(listener: (view: MachineDialogRequest) => void) {
  openListeners.add(listener);
  return () => { openListeners.delete(listener); };
}

export async function setMachinePinned(id: string, pinned: boolean) {
  await machineCommand('pin', { id, pinned });
  await refreshMachines();
}

export function sortMachines(machines: Machine[]) {
  return [...machines].sort((a, b) =>
    Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
    || Number(b.status === 'online') - Number(a.status === 'online')
    || a.name.localeCompare(b.name));
}

export function checkMachines(machines: Machine[]) {
  for (const machine of machines) {
    if (machine.status !== 'revoked' && (!machine.lastSeen || Date.now() - machine.lastSeen > 10000)) {
      void machineCommand('check', { id: machine.id }).catch(() => {});
    }
  }
}

export function routeKindLabel(kind?: MachineRouteKind) {
  return kind === 'tailscale' ? 'Tailscale' : kind === 'lan' ? 'LAN' : 'HTTPS';
}

export function formatMachineBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

export function formatElapsedCompact(ms: number) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  if (totalSeconds < 3600) return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
  return `${Math.floor(totalSeconds / 3600)}h ${Math.floor((totalSeconds % 3600) / 60)}m`;
}

export const machineStatus = { unknown: 'Not checked', online: 'Online', offline: 'Offline', revoked: 'Access revoked' };
export const taskStatus = (task: MachineTask) => task.offline ? 'Reconnecting' : task.needsInput ? 'Needs input' : ({
  starting: 'Starting', running: 'Running', stopping: 'Stopping', completed: 'Completed', failed: 'Failed', stopped: 'Stopped',
})[task.status];
