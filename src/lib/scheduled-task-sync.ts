import { appStorage, appStorageReady, subscribeAppStorageKeys } from './client-storage';
import { requestJson } from './request-json';
import type { ScheduledTaskSnapshot } from './scheduled-task-store';
import { normalizeScheduledTask, SCHEDULED_TASKS_STORAGE_KEY, type ScheduledFocusUpdate, type ScheduledTaskAction, type ScheduledTaskRecord } from './scheduled-tasks';

export const SCHEDULED_TASKS_WAKE_EVENT = 'eterx-scheduled-tasks-wake';

let latestSnapshot: ScheduledTaskSnapshot | undefined;
let latestTasksJson = '';
let refreshInFlight: Promise<ScheduledTaskRecord[]> | undefined;
const taskWrites = new Set<Promise<unknown>>();

export function subscribeScheduledTasks(onChange: () => void) {
  return subscribeAppStorageKeys([SCHEDULED_TASKS_STORAGE_KEY], onChange);
}

export function readScheduledTaskCache() {
  return appStorage.getItem(SCHEDULED_TASKS_STORAGE_KEY) || '';
}

export function readPublishedScheduledTasks(): readonly ScheduledTaskRecord[] | undefined {
  return latestSnapshot?.tasks;
}

export function parseScheduledTaskCache(raw: string): ScheduledTaskRecord[] {
  try {
    const records: unknown = JSON.parse(raw || '[]');
    return Array.isArray(records) ? records.filter(task => task && typeof task.id === 'string').map(normalizeScheduledTask) : [];
  } catch {
    return [];
  }
}

function publish(snapshot: ScheduledTaskSnapshot) {
  if (!latestSnapshot || snapshot.savedAt > latestSnapshot.savedAt ||
    (!snapshot.savedAt && !latestSnapshot.savedAt && (snapshot.tasks.length > 0 || latestSnapshot.tasks.length > 0))) {
    latestSnapshot = snapshot;
    latestTasksJson = JSON.stringify(snapshot.tasks);
  }
  if (readScheduledTaskCache() !== latestTasksJson) {
    appStorage.setItem(SCHEDULED_TASKS_STORAGE_KEY, latestTasksJson);
  }
  return latestSnapshot.tasks;
}

export class ScheduledTaskRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function requestSnapshot(init: RequestInit, known?: ScheduledTaskSnapshot) {
  const url = known?.savedAt ? `/api/scheduled-tasks?since=${known.savedAt}` : '/api/scheduled-tasks';
  const response = await requestJson(url, { cache: 'no-store', ...init }, 15_000);
  if (response.status === 204 && known) return known;
  const snapshot = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(snapshot?.tasks) || !Number.isFinite(snapshot?.savedAt)) {
    throw new ScheduledTaskRequestError(snapshot?.error || 'Unable to sync scheduled tasks.', response.status);
  }
  return snapshot as ScheduledTaskSnapshot;
}

export function refreshScheduledTasks() {
  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      await appStorageReady;
      let snapshot = await requestSnapshot({ method: 'GET' }, latestSnapshot);
      if (!snapshot.savedAt && !snapshot.tasks.length) {
        const legacyTasks = parseScheduledTaskCache(readScheduledTaskCache());
        if (legacyTasks.length) snapshot = await requestSnapshot({
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tasks: legacyTasks }),
        });
      }
      return publish(snapshot);
    })().finally(() => { refreshInFlight = undefined; });
  }
  return refreshInFlight;
}

export function updateScheduledTask(action: ScheduledTaskAction) {
  const pending = (async () => {
    if (!latestSnapshot) await refreshScheduledTasks();
    const snapshot = await requestSnapshot({
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action),
    });
    publish(snapshot);
    if (['create', 'edit', 'resume', 'reschedule', 'pause', 'cancel-run', 'cancel-schedule', 'delete'].includes(action.action)) {
      window.dispatchEvent(new Event(SCHEDULED_TASKS_WAKE_EVENT));
    }
    return snapshot.tasks.find(task => task.id === action.id);
  })();
  taskWrites.add(pending);
  void pending.then(() => taskWrites.delete(pending), () => taskWrites.delete(pending));
  return pending;
}

export async function updateScheduledTaskFocus(id: string, update: ScheduledFocusUpdate) {
  await updateScheduledTask({ id, ...update });
}

export function runScheduledTaskNow(id: string) {
  return updateScheduledTaskFocus(id, { action: 'reschedule', at: 'now' });
}

export async function flushScheduledTaskWrites(): Promise<boolean> {
  while (taskWrites.size) await Promise.allSettled([...taskWrites]);
  return true;
}
