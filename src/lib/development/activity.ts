import type { CheckState, WorkItem } from './types';

export type PullStatus = {
  item: WorkItem;
  head: string;
  base: string;
  mergeability: string;
  reviews: string;
  comments: number;
  checks: Record<CheckState, number> | null;
};

export type PullActivityEvent = { at: number; text: string };
export type PullWatch = { enabled: boolean; checkedAt: number; last?: PullStatus; events: PullActivityEvent[]; error?: string };

export function checkSummary(counts: PullStatus['checks']) {
  if (!counts) return 'Checks unavailable';
  const values = [
    counts.failed ? `${counts.failed} failed` : '',
    counts.pending ? `${counts.pending} pending` : '',
    counts.passed ? `${counts.passed} passed` : '',
    counts.skipped ? `${counts.skipped} skipped` : '',
  ].filter(Boolean);
  return values.join(' · ') || 'No checks reported';
}

export function pullActivity(previous: PullStatus, current: PullStatus) {
  const events: string[] = [];
  if (previous.item.state !== current.item.state) events.push(`Status changed to ${current.item.status.toLowerCase()}.`);
  if (previous.head && current.head && previous.head !== current.head) events.push(`New revision ${current.head.slice(0, 8)}.`);
  if (previous.base !== current.base) events.push(`Target branch changed to ${current.base}.`);
  if (previous.mergeability !== current.mergeability) {
    if (current.mergeability === 'conflict') events.push('The branches have merge conflicts.');
    else if (previous.mergeability === 'conflict') events.push('The provider no longer reports merge conflicts.');
    else if (current.mergeability === 'blocked') events.push('The provider is blocking the merge.');
  }
  if (current.reviews && previous.reviews !== current.reviews) events.push(`Reviews updated · ${current.reviews}.`);
  if (current.comments > previous.comments) {
    const count = current.comments - previous.comments;
    events.push(`${count} new ${count === 1 ? 'comment' : 'comments'}.`);
  }
  if (current.checks && JSON.stringify(previous.checks) !== JSON.stringify(current.checks)) events.push(`Checks updated · ${checkSummary(current.checks)}.`);
  return events;
}
