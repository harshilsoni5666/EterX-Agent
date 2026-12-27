/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

function clampIndex(index: number, total: number): number {
  if (total <= 0 || !Number.isFinite(index) || index < 0) return 0;
  return Math.min(Math.trunc(index), total - 1);
}

export function stepThreadFindIndex(index: number, total: number, delta: number): number {
  if (total <= 0) return 0;
  const clamped = clampIndex(index, total);
  return (((clamped + delta) % total) + total) % total;
}

export function formatThreadFindCount(index: number, total: number): string {
  return total <= 0 ? '0/0' : `${clampIndex(index, total) + 1}/${total}`;
}

export interface ThreadFindAnnouncement {
  readonly navigationId: number;
  readonly text: string;
  readonly settled: boolean;
}

export function nextThreadFindAnnouncement(
  previous: ThreadFindAnnouncement | null,
  next: ThreadFindAnnouncement,
): ThreadFindAnnouncement {
  if (!next.settled) return previous ?? { ...next, text: '' };
  if (previous?.navigationId !== next.navigationId) return next;
  if (previous.settled) return previous;
  return previous.text === next.text ? previous : next;
}
