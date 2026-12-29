import fs from 'fs-extra';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { getEterxDataDir } from './agent/storage-paths';
import { notifyDesktopWork } from './agent/desktop-runtime-events';
import { finishScheduledTaskRun, normalizeScheduledTask, type ScheduledTaskOutcome, type ScheduledTaskRecord } from './scheduled-tasks';
import { recordTelemetry } from './telemetry/runtime';

const STORE_DIR = path.join(getEterxDataDir(), 'scheduled-tasks');
const STORE_PATH = path.join(STORE_DIR, 'tasks.json');
const STORE_BACKUP_PATH = path.join(STORE_DIR, 'tasks.backup.json');
export const MAX_SCHEDULED_TASKS = 2000;

const preserveCorruptTasks = async (source: string) => {
  if (source !== STORE_PATH || !fs.existsSync(source)) return;
  const preserved = path.join(STORE_DIR, `tasks.corrupt-${Date.now()}.json`);
  await fs.move(source, preserved, { overwrite: false }).catch(() => {});
};

export interface ScheduledTaskSnapshot {
  version: 1;
  savedAt: number;
  tasks: ScheduledTaskRecord[];
}

interface StoreState {
  cache: ScheduledTaskSnapshot | null;
  fingerprint: string;
  writes: Promise<unknown>;
}

const storeGlobal = globalThis as typeof globalThis & { __eterxScheduledTaskStores?: Map<string, StoreState> };
const stores = storeGlobal.__eterxScheduledTaskStores ??= new Map();
const store = stores.get(STORE_PATH) ?? { cache: null, fingerprint: '', writes: Promise.resolve() };
stores.set(STORE_PATH, store);

const emptySnapshot = (): ScheduledTaskSnapshot => ({ version: 1, savedAt: 0, tasks: [] });

function normalizeSnapshot(value: any): ScheduledTaskSnapshot {
  return {
    version: 1,
    savedAt: Number.isFinite(Number(value?.savedAt)) ? Number(value.savedAt) : 0,
    tasks: Array.isArray(value?.tasks)
      ? value.tasks.filter((task: any) => task && typeof task === 'object').map(normalizeScheduledTask).slice(0, MAX_SCHEDULED_TASKS)
      : [],
  };
}

async function readSnapshot(source: string): Promise<ScheduledTaskSnapshot | null> {
  try {
    const stats = await fs.stat(source);
    const fingerprint = `${source}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
    if (store.cache && store.fingerprint === fingerprint) return store.cache;
    const raw = JSON.parse(await fs.readFile(source, 'utf8'));
    if (!raw || !Array.isArray(raw.tasks)) throw new SyntaxError('Invalid scheduled task snapshot');
    store.cache = normalizeSnapshot(raw);
    store.fingerprint = fingerprint;
    return store.cache;
  } catch (error: any) {
    if (error?.code === 'ENOENT') return null;
    if (!(error instanceof SyntaxError)) throw error;
    await preserveCorruptTasks(source);
    return null;
  }
}

async function readDisk(): Promise<ScheduledTaskSnapshot> {
  return await readSnapshot(STORE_PATH) ?? await readSnapshot(STORE_BACKUP_PATH) ?? emptySnapshot();
}

async function writeAtomic(snapshot: ScheduledTaskSnapshot): Promise<void> {
  await fs.ensureDir(STORE_DIR);
  const temporary = path.join(STORE_DIR, `.tasks.${process.pid}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, JSON.stringify(snapshot), { mode: 0o600, flag: 'wx' });
    await fs.copyFile(STORE_PATH, STORE_BACKUP_PATH).catch(() => {});
    await fs.rename(temporary, STORE_PATH);
    store.fingerprint = '';
    notifyDesktopWork('schedules');
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

export function loadScheduledTaskSnapshot(): Promise<ScheduledTaskSnapshot>;
export function loadScheduledTaskSnapshot(knownSavedAt: number): Promise<ScheduledTaskSnapshot | null>;
export async function loadScheduledTaskSnapshot(knownSavedAt?: number): Promise<ScheduledTaskSnapshot | null> {
  const read = store.writes.catch(() => {}).then(async () => {
    const current = await readDisk();
    // All writes advance savedAt even within a single millisecond. Compare
    // under the same write chain before cloning up to 2,000 task histories.
    if (current.savedAt > 0 && current.savedAt === knownSavedAt) return null;
    return structuredClone(current);
  });
  store.writes = read;
  return read;
}

export async function saveScheduledTaskSnapshot(tasks: ScheduledTaskRecord[], savedAt = Date.now()): Promise<ScheduledTaskSnapshot> {
  const next = normalizeSnapshot({ tasks, savedAt });
  const write = store.writes.catch(() => {}).then(async () => {
    const current = await readDisk();
    if (next.savedAt < current.savedAt) return structuredClone(current);
    next.savedAt = Math.max(next.savedAt, current.savedAt + 1);
    await writeAtomic(next);
    return next;
  });
  store.writes = write;
  return write;
}

export async function mutateScheduledTasks(
  mutation: (tasks: ScheduledTaskRecord[], snapshot: ScheduledTaskSnapshot) => ScheduledTaskRecord[] | null | void,
  options: { legacyImport?: boolean } = {},
): Promise<ScheduledTaskSnapshot> {
  const write = store.writes.catch(() => {}).then(async () => {
    const current = await readDisk();
    const working = structuredClone(current);
    const result = mutation(working.tasks, working);
    if (result === null) return structuredClone(current);
    const next = normalizeSnapshot({ tasks: result ?? working.tasks, savedAt: Math.max(Date.now(), current.savedAt + 1) });
    await writeAtomic(next);
    if (!options.legacyImport) observeScheduleChanges(current.tasks, next.tasks);
    return next;
  });
  store.writes = write;
  return write;
}

function observeScheduleChanges(previous: ScheduledTaskRecord[], current: ScheduledTaskRecord[]) {
  const prior = new Map(previous.map(task => [task.id, task]));
  for (const task of current) {
    const before = prior.get(task.id);
    const scheduleMode = task.executionMode ?? 'agent';
    if (!before) {
      recordTelemetry('schedule.created', { scheduleMode }, { key: JSON.stringify([task.id, task.createdAt]) });
      continue;
    }
    const run = task.history?.at(-1);
    const last = before.history?.at(-1);
    if (last?.status !== 'running' || !run || run.id !== last.id || run.completedAt === undefined ||
      (run.status !== 'completed' && run.status !== 'failed' && run.status !== 'cancelled')) continue;
    recordTelemetry('schedule.run.finished', {
      scheduleMode, scheduleTrigger: run.requestedAt === undefined ? 'scheduled' : 'manual', terminalStatus: run.status,
    }, {
      key: run.id, at: run.completedAt, dimensions: { origin: 'scheduled' },
      measurements: { durationMs: Math.max(0, run.completedAt - run.startedAt), durationReports: 1 },
    });
  }
}

export function settleScheduledTaskRun(id: string, runId: string, status: ScheduledTaskOutcome, at: number, error?: string) {
  return mutateScheduledTasks(tasks => {
    const task = tasks.find(item => item.id === id);
    const run = task?.history?.at(-1);
    if (task?.status !== 'running' || run?.id !== runId) return null;
    finishScheduledTaskRun(task, run, status, Math.max(at, run.startedAt), error?.slice(0, 2000));
  });
}
