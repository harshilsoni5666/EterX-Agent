import path from 'node:path';
import fs from 'fs-extra';
import { getEterxWorkspaceDir } from '../agent/storage-paths';

export interface TrackedProcessAttribution {
  pid: number;
  chatId?: string;
  source: 'agent' | 'terminal';
  parentPid: number;
  startedAt: number;
}

const globalForAttribution = globalThis as typeof globalThis & {
  __eterxPidAttributions?: Map<number, TrackedProcessAttribution>;
};

function getMap(): Map<number, TrackedProcessAttribution> {
  if (!globalForAttribution.__eterxPidAttributions) {
    globalForAttribution.__eterxPidAttributions = new Map();
  }
  return globalForAttribution.__eterxPidAttributions;
}

export function registerProcessAttribution(entry: TrackedProcessAttribution): void {
  if (!Number.isInteger(entry.pid) || entry.pid <= 0) return;
  getMap().set(entry.pid, entry);
}

export function unregisterProcessAttribution(pid?: number): void {
  if (!Number.isInteger(pid) || !pid || pid <= 0) return;
  getMap().delete(pid);
}

export function getRegisteredProcessAttributions(): Map<number, TrackedProcessAttribution> {
  return getMap();
}

export async function readTerminalAttributions(): Promise<TrackedProcessAttribution[]> {
  const dir = getEterxWorkspaceDir('temp', 'preview-processes');
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  const entries = await Promise.all(files.filter(file => /^[0-9a-f-]{36}\.json$/.test(file)).map(async file => {
    const value = await fs.readJson(path.join(dir, file)).catch(() => null);
    if (value?.source !== 'terminal' || !Number.isInteger(value.pid) || !Number.isInteger(value.parentPid) ||
      typeof value.chatId !== 'string' || !Number.isFinite(value.startedAt)) return null;
    return value as TrackedProcessAttribution;
  }));
  return entries.filter((value): value is TrackedProcessAttribution => value !== null);
}
