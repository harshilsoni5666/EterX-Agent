import { setImmediate } from 'node:timers/promises';
import { PollingConcurrencyGate } from './polling-coordinator';

// The desktop's existing long polls drive discovery. One schedule per account
// is shared by all windows. User actions and turns always take precedence.
const REFRESH_MS = 15 * 60_000;
const slots = new PollingConcurrencyGate(2);

export type CatalogPoll = {
  controller?: AbortController;
  next?: number;
  failures?: number;
};

export function catalogRefreshed(poll: CatalogPoll) {
  poll.failures = 0;
  poll.next = Date.now() + REFRESH_MS;
}

export function pollSubscriptionCatalog(
  poll: CatalogPoll,
  timeout: number,
  refresh: (signal: AbortSignal) => Promise<void>,
  onPendingChange?: () => void,
) {
  if (poll.controller || (poll.next ?? 0) > Date.now()) return false;
  const controller = new AbortController();
  poll.controller = controller;
  onPendingChange?.();
  // Return the disk snapshot before loading SDKs or starting CLI processes.
  void setImmediate().then(() => slots.acquire(controller.signal)).then(async release => {
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
      signal.throwIfAborted();
      await refresh(signal);
      signal.throwIfAborted();
      catalogRefreshed(poll);
    } finally { release(); }
  }).catch(() => {
    if (controller.signal.aborted) return;
    // Probes never start sign-in, change the connection, or replace a usable
    // snapshot with an error. Back off independently for each failing account.
    const failures = poll.failures ?? 0;
    poll.next = Date.now() + Math.min(REFRESH_MS, 30_000 * 2 ** failures);
    poll.failures = Math.min(5, failures + 1);
  }).finally(() => {
    if (poll.controller === controller) {
      poll.controller = undefined;
      onPendingChange?.();
    }
  });
  return true;
}
