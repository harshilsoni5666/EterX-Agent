const CHECK_INTERVAL = 15 * 60_000;
const RETRY_INTERVAL = 2 * 60_000;

export type CliReleasePoll = {
  nextCheck?: number;
  pending?: boolean;
  latest?: string;
};

export function pollCliRelease(poll: CliReleasePoll, check: (signal: AbortSignal) => Promise<void>) {
  if (poll.pending || (poll.nextCheck ?? 0) > Date.now()) return;
  poll.pending = true;
  poll.nextCheck = Date.now() + CHECK_INTERVAL;
  void check(AbortSignal.timeout(20_000)).catch(() => {
    if (poll.nextCheck) poll.nextCheck = Date.now() + RETRY_INTERVAL;
  }).finally(() => { poll.pending = false; });
}
