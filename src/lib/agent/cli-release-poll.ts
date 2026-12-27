const CHECK_INTERVAL = 15 * 60_000;
const BASE_RETRY_INTERVAL = 2 * 60_000;
const MAX_RETRY_INTERVAL = 15 * 60_000;

export type CliReleasePoll = {
  nextCheck?: number;
  pending?: boolean;
  latest?: string;
  failures?: number;
};

export function pollCliRelease(
  poll: CliReleasePoll,
  check: (signal: AbortSignal) => Promise<void>,
  timeoutMs = 20_000,
) {
  if (poll.pending || (poll.nextCheck ?? 0) > Date.now()) return;
  poll.pending = true;
  poll.nextCheck = Date.now() + CHECK_INTERVAL;
  void check(AbortSignal.timeout(timeoutMs)).then(() => {
    poll.failures = 0;
  }).catch(() => {
    const failures = poll.failures ?? 0;
    const delay = Math.min(MAX_RETRY_INTERVAL, BASE_RETRY_INTERVAL * 2 ** failures);
    poll.failures = Math.min(5, failures + 1);
    if (poll.nextCheck) poll.nextCheck = Date.now() + delay;
  }).finally(() => { poll.pending = false; });
}
