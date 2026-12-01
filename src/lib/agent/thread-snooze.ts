export const MAX_THREAD_SNOOZE_MS = 8 * 24 * 60 * 60 * 1000;

export interface ThreadSnoozeState {
  wakeAt: number;
  phase: 'snoozing' | 'snoozed';
}

interface ThreadSnoozeTrace {
  type: 'thread_snooze';
  id: string;
  runId: string;
  timestamp: number;
  threadSnooze: ThreadSnoozeState | null;
}

class ThreadSnooze {
  private state: ThreadSnoozeState | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly waiters = new Set<() => void>();
  private finished = false;

  constructor(private readonly publish: (state: ThreadSnoozeState | null) => void) {}

  setWakeTime(wakeAt: number | null) {
    if (wakeAt === null) {
      if (this.state) {
        this.release();
        this.publish(null);
      }
      return;
    }
    if (this.state?.wakeAt === wakeAt) return;
    clearTimeout(this.timer);
    this.state = { wakeAt, phase: this.state?.phase ?? 'snoozing' };
    this.timer = setTimeout(() => this.setWakeTime(null), Math.max(0, wakeAt - Date.now()));
    this.timer.unref?.();
    this.publish(this.state);
  }

  async wait(signal?: AbortSignal) {
    while (this.state && !signal?.aborted) {
      if (this.state.wakeAt <= Date.now()) {
        this.setWakeTime(null);
        continue;
      }
      if (this.state.phase === 'snoozing') {
        this.state = { ...this.state, phase: 'snoozed' };
        this.publish(this.state);
      }
      await new Promise<void>(resolve => {
        const release = () => {
          this.waiters.delete(release);
          signal?.removeEventListener('abort', release);
          resolve();
        };
        this.waiters.add(release);
        signal?.addEventListener('abort', release, { once: true });
        if (signal?.aborted || !this.state) release();
      });
    }
    if (this.finished || signal?.aborted) throw new Error('CANCELLED_BY_USER');
  }

  finish() {
    this.finished = true;
    this.release();
  }

  private release() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.state = null;
    for (const release of this.waiters) release();
  }
}

// Route bundles share the same live run even when Next evaluates them separately.
const server = globalThis as typeof globalThis & { eterxThreadRuns?: Map<string, ThreadSnooze> };
const threadRuns = server.eterxThreadRuns ??= new Map();
const runKey = (chatId: string, runId: string) => JSON.stringify([chatId, runId]);

export function registerSnoozableThreadRun(
  chatId: string,
  runId: string,
  signal: AbortSignal,
  onTrace: (trace: ThreadSnoozeTrace) => void,
) {
  const key = runKey(chatId, runId);
  if (signal.aborted || threadRuns.has(key)) return null;
  let sequence = 0;
  const run = new ThreadSnooze(state => onTrace({
    type: 'thread_snooze',
    id: `thread-snooze:${runId}:${++sequence}`,
    runId,
    timestamp: Date.now(),
    threadSnooze: state,
  }));
  const finish = () => {
    signal.removeEventListener('abort', finish);
    if (threadRuns.get(key) === run) threadRuns.delete(key);
    run.finish();
  };
  threadRuns.set(key, run);
  signal.addEventListener('abort', finish, { once: true });
  return finish;
}

export function setThreadRunWakeTime(chatId: string, runId: string, wakeAt: number | null) {
  const run = threadRuns.get(runKey(chatId, runId));
  if (!run) return false;
  run.setWakeTime(wakeAt);
  return true;
}

export function waitForThreadResume(context: {
  ownerChatId?: string;
  chatId?: string;
  projectId?: string;
  runId?: string;
  abortSignal?: AbortSignal;
}) {
  const chatId = context.ownerChatId || context.chatId || context.projectId;
  const run = chatId && context.runId ? threadRuns.get(runKey(chatId, context.runId)) : undefined;
  return run?.wait(context.abortSignal);
}
