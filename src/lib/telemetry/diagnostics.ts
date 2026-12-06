import { appendFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { getEterxDataDir } from '../agent/storage-paths';
import type { Dimensions } from './protocol';

export type TaskVolume = {
  kind: 'task';
  outcome: 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  origin?: Dimensions['origin'];
  mode?: Dimensions['mode'];
  sourceEvents: number;
  sourceJsonBytes: number;
  queuedEvents: number;
  queuedJsonBytes: number;
  providerRequests: number;
  childRequests: number;
};

type Diagnostic = TaskVolume | {
  kind: 'delivery';
  attempt: number;
  attemptedEvents: number;
  acknowledgedEvents: number;
  droppedEvents: number;
  retryEvents: number;
  jsonBodyBytes: number;
  gzipBodyBytes: number;
  failure?: string;
} | {
  kind: 'retention';
  expiredEvents: number;
  evictedEvents: number;
};

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_PENDING = 256;
const local = globalThis as typeof globalThis & {
  __eterxTelemetryDiagnostics?: { queue: string[]; writing: boolean };
};
const state = local.__eterxTelemetryDiagnostics ??= { queue: [], writing: false };

async function flush() {
  try {
    const file = path.join(getEterxDataDir(), 'telemetry', 'volume.jsonl');
    while (state.queue.length) {
      const lines = state.queue.splice(0).join('');
      const info = await stat(file).catch(() => undefined);
      if (info && info.size + Buffer.byteLength(lines, 'utf8') > MAX_BYTES) {
        await rename(file, path.join(path.dirname(file), 'volume.previous.jsonl'));
      }
      await appendFile(file, lines, { encoding: 'utf8', mode: 0o600 });
    }
  } catch {
    // Losing a diagnostic never affects the durable delivery queue.
    state.queue.length = 0;
  } finally {
    state.writing = false;
  }
}

/** This log contains sizes and counters only. It is never part of a PostHog batch. */
export function logTelemetryVolume(entry: Diagnostic) {
  if (state.queue.length >= MAX_PENDING) return;
  state.queue.push(JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  if (state.writing) return;
  state.writing = true;
  void flush();
}
