'use client';

export type ManagedTerminalTask = {
  id: string;
  command: string;
  program?: string;
  args?: string[];
  description?: string;
  status: 'running' | 'completed' | 'failed' | 'killed' | 'unknown';
  cwd: string;
  startedAt: number;
  completedAt?: number;
  exitCode: number | null;
  background?: boolean;
  initialOutput?: string;
};
export type ManagedTerminalSnapshot = ManagedTerminalTask & {
  taskId: string;
  output: string;
  outputStart: number;
  outputEnd: number;
  running: boolean;
  hasMoreOutput?: boolean;
  outputReadError?: string;
  outputPersistenceError?: string;
  statusPersistenceError?: string;
};

async function request(url: string, options?: RequestInit) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  options?.signal?.addEventListener('abort', abort, { once: true });
  if (options?.signal?.aborted) controller.abort();
  const timer = setTimeout(abort, options?.method === 'POST' ? 15_000 : 8_000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Terminal request failed (${response.status}).`);
    return data;
  } catch (error) {
    if (controller.signal.aborted && !options?.signal?.aborted) throw new Error('Terminal connection is taking longer than expected.');
    throw error;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', abort);
  }
}
export const managedTerminalCache = new Map<string, ManagedTerminalTask[]>();
type SharedRead<T> = { controller: AbortController; promise: Promise<T>; readers: number };
const pendingLists = new Map<string, SharedRead<ManagedTerminalTask[]>>();
const pendingSnapshots = new Map<string, SharedRead<ManagedTerminalSnapshot>>();

// A menu and a dock can ask for the same data. Each consumer can leave
// independently, and the last one out cancels the fetch.
async function sharedRead<T>(pending: Map<string, SharedRead<T>>, key: string,
  signal: AbortSignal | undefined, load: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  let read = pending.get(key);
  if (!read) {
    const controller = new AbortController();
    const promise = load(controller.signal).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key);
    });
    read = { controller, promise, readers: 0 };
    pending.set(key, read);
  }
  const current = read;
  current.readers++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (--current.readers === 0 && pending.get(key) === current) {
      pending.delete(key);
      current.controller.abort();
    }
  };
  signal?.addEventListener('abort', release, { once: true });
  try {
    const result = await current.promise;
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    return result;
  } finally {
    signal?.removeEventListener('abort', release);
    release();
  }
}

function sameTask(a: ManagedTerminalTask, b: ManagedTerminalTask) {
  return a.id === b.id && a.status === b.status && a.exitCode === b.exitCode &&
    a.startedAt === b.startedAt && a.completedAt === b.completedAt && a.cwd === b.cwd &&
    a.command === b.command && a.description === b.description && a.program === b.program &&
    a.background === b.background && a.initialOutput === b.initialOutput &&
    a.args?.length === b.args?.length && !a.args?.some((arg, i) => arg !== b.args?.[i]);
}

export function listManagedTerminals(chatId: string, signal?: AbortSignal): Promise<ManagedTerminalTask[]> {
  return sharedRead(pendingLists, chatId, signal, async sharedSignal => {
    const tasks: ManagedTerminalTask[] = (await request(`/api/agent/terminal?${new URLSearchParams({ chatId })}`, { signal: sharedSignal })).tasks;
    const cached = managedTerminalCache.get(chatId);
    if (pendingLists.get(chatId)?.controller.signal !== sharedSignal) return cached ?? tasks;
    const result = cached && tasks.length === cached.length && tasks.every((task, i) => sameTask(task, cached[i])) ? cached : tasks;
    managedTerminalCache.delete(chatId);
    managedTerminalCache.set(chatId, result);
    if (managedTerminalCache.size > 64) managedTerminalCache.delete(managedTerminalCache.keys().next().value!);
    return result;
  });
}

export function readManagedTerminal(chatId: string, taskId: string, sinceOffset: number, signal?: AbortSignal): Promise<ManagedTerminalSnapshot> {
  const query = new URLSearchParams({ chatId, taskId, sinceOffset: String(sinceOffset), view: 'dock' }).toString();
  return sharedRead(pendingSnapshots, query, signal, async sharedSignal => {
    const { task } = await request(`/api/agent/terminal?${query}`, { signal: sharedSignal });
    return { ...task, id: task.taskId };
  });
}
export async function stopManagedTerminal(chatId: string, taskId: string): Promise<ManagedTerminalSnapshot> {
  const task = (await request('/api/agent/terminal', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId, taskId, view: 'dock' }),
  })).task;
  pendingLists.delete(chatId);
  const cached = managedTerminalCache.get(chatId);
  if (cached) managedTerminalCache.set(chatId, cached.map(item => item.id === taskId
    ? { ...item, status: task.status, completedAt: task.completedAt, exitCode: task.exitCode } : item));
  window.dispatchEvent(new CustomEvent('eterx-terminal-task-changed', { detail: { chatId, taskId } }));
  return { ...task, id: taskId };
}
