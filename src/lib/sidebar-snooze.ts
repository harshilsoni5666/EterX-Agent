export const INDEFINITE_SNOOZE_UNTIL = 253_402_300_799_000;
export const INDEFINITE_SNOOZE_LABEL = '\u221E';
export const QUEUED_TURN_START_GRACE_MS = 2 * 60 * 1000;
export const MAX_SERVER_RUN_SNOOZE_MS = 8 * 24 * 60 * 60 * 1000;

export type SnoozePresetId =
  | 'later-today'
  | 'in-1-hour'
  | 'in-3-hours'
  | 'tomorrow'
  | 'this-weekend'
  | 'next-week'
  | 'indefinite';

export const DEFAULT_SNOOZE_PRESET_IDS: SnoozePresetId[] = [
  'later-today', 'in-1-hour', 'in-3-hours', 'tomorrow', 'this-weekend', 'next-week', 'indefinite',
];
export const SNOOZE_PRESET_LABELS: Record<SnoozePresetId, string> = {
  'later-today': 'Later today',
  'in-1-hour': 'In 1 hour',
  'in-3-hours': 'In 3 hours',
  tomorrow: 'Tomorrow',
  'this-weekend': 'This weekend',
  'next-week': 'Next week',
  indefinite: 'Indefinitely',
};

export interface SnoozePresetOption {
  id: SnoozePresetId;
  label: string;
  wakeAt: number;
  subtitle: string;
  isIndefinite?: boolean;
}

export interface ChatSnoozeEligibilityInput {
  hasPendingInput?: boolean;
  hasPendingApproval?: boolean;
  pendingGuestCount?: number;
  queuedTurnAt?: number | null;
  now?: number;
}

export interface ChatSnoozeWakeInput {
  focusSettled?: boolean;
  focusUpdatedAt?: number;
  focusWakeAt?: number | null;
  focusWokeDismissedAt?: number;
  questionAt?: number;
  approvalAt?: number;
  guestRequestAt?: number;
  failedAt?: number;
  completedAt?: number;
  running?: boolean;
}

/** Add calendar days in local time so DST transitions preserve wall-clock hour and minute. */
export function addSnoozeDays(base: Date, days: number, hour = base.getHours(), minute = base.getMinutes()): number {
  const next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + days, hour, minute, 0, 0);
  return next.getTime();
}

export function isIndefiniteSnooze(wakeAt: number | null | undefined): boolean {
  return typeof wakeAt === 'number' && Number.isFinite(wakeAt) && wakeAt >= INDEFINITE_SNOOZE_UNTIL;
}

/**
 * Determine whether a chat can currently be snoozed in desktop triage.
 * Idle, paused, settled, and running chats can all be snoozed unless blocked by an active prompt or fresh queue handoff.
 */
export function canSnoozeChat(input: ChatSnoozeEligibilityInput): boolean {
  if (input.hasPendingInput || input.hasPendingApproval) return false;
  if ((input.pendingGuestCount ?? 0) > 0) return false;
  if (input.queuedTurnAt && Number.isFinite(input.queuedTurnAt)) {
    const now = input.now ?? Date.now();
    if (Math.abs(now - input.queuedTurnAt) <= QUEUED_TURN_START_GRACE_MS) return false;
  }
  return true;
}

/**
 * Determine whether a background event during snooze requires waking the user early.
 * Routine background turn completion keeps the chat snoozed until its timer expires; only user-blocking
 * questions, approvals, guest messages, or fresh failures raise a hand.
 */
export function chatRaisedHandWhileSnoozed(input: ChatSnoozeWakeInput): boolean {
  const baseline = input.focusUpdatedAt ?? 0;
  if ((input.questionAt ?? 0) > baseline) return true;
  if ((input.approvalAt ?? 0) > baseline) return true;
  if ((input.guestRequestAt ?? 0) > baseline) return true;
  if ((input.failedAt ?? 0) > baseline) return true;
  return false;
}

/** Resolve the active wake timestamp when a snoozed chat expired naturally or raised a hand early. */
export function resolveChatWokeAt(input: ChatSnoozeWakeInput, now = Date.now()): number | undefined {
  if (input.focusSettled || !input.focusWakeAt || !Number.isFinite(input.focusWakeAt)) return undefined;
  const dismissedAt = input.focusWokeDismissedAt ?? 0;
  if (chatRaisedHandWhileSnoozed(input)) {
    const signalAt = Math.max(
      input.questionAt ?? 0,
      input.approvalAt ?? 0,
      input.guestRequestAt ?? 0,
      input.failedAt ?? 0,
    );
    return signalAt > dismissedAt ? signalAt : undefined;
  }
  if (!isIndefiniteSnooze(input.focusWakeAt) && input.focusWakeAt <= now) {
    return input.focusWakeAt > dismissedAt ? input.focusWakeAt : undefined;
  }
  return undefined;
}

export function isChatEffectivelySnoozed(input: ChatSnoozeWakeInput, now = Date.now()): boolean {
  if (input.focusSettled || !input.focusWakeAt || !Number.isFinite(input.focusWakeAt)) return false;
  if (chatRaisedHandWhileSnoozed(input)) return false;
  return isIndefiniteSnooze(input.focusWakeAt) || input.focusWakeAt > now;
}

export function resolveSnoozeOptions(now = Date.now(), options: {
  includeIndefinite?: boolean;
  maxMs?: number;
  presets?: readonly SnoozePresetId[];
} = {}): SnoozePresetOption[] {
  const current = new Date(now);
  const laterToday = addSnoozeDays(current, 0, 18, 0);
  const tomorrow = addSnoozeDays(current, 1, 9, 0);
  const daysToWeekend = (6 - current.getDay() + 7) % 7 || 7;
  const thisWeekend = addSnoozeDays(current, daysToWeekend, 9, 0);
  const daysToMonday = (8 - current.getDay()) % 7 || 7;
  const nextWeek = addSnoozeDays(current, daysToMonday, 9, 0);

  const candidates: Array<{ id: SnoozePresetId; wakeAt: number; isIndefinite?: boolean }> = [
    ...(laterToday > now + 10 * 60_000 ? [{ id: 'later-today' as const, wakeAt: laterToday }] : []),
    { id: 'in-1-hour', wakeAt: now + 60 * 60_000 },
    { id: 'in-3-hours', wakeAt: now + 3 * 60 * 60_000 },
    { id: 'tomorrow', wakeAt: tomorrow },
    { id: 'this-weekend', wakeAt: thisWeekend },
    { id: 'next-week', wakeAt: nextWeek },
  ];

  if (options.includeIndefinite) {
    candidates.push({ id: 'indefinite', wakeAt: INDEFINITE_SNOOZE_UNTIL, isIndefinite: true });
  }

  const seenMinutes = new Set<number>();
  const resolved: SnoozePresetOption[] = [];
  for (const item of candidates) {
    if (options.presets && !options.presets.includes(item.id)) continue;
    if (!item.isIndefinite) {
      if (item.wakeAt <= now) continue;
      if (options.maxMs && item.wakeAt - now > options.maxMs) continue;
      const minuteKey = Math.floor(item.wakeAt / 60_000);
      if (seenMinutes.has(minuteKey)) continue;
      seenMinutes.add(minuteKey);
    }
    resolved.push({
      ...item,
      label: SNOOZE_PRESET_LABELS[item.id],
      subtitle: item.isIndefinite ? '' : formatSnoozeWakeLabel(item.wakeAt, now),
    });
  }
  return resolved;
}

function formatCompactClock(date: Date): string {
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    .replace(/\b(AM|PM)\b/g, match => match.toLowerCase());
}

export function formatSnoozeWakeLabel(wakeAt: number | undefined, now = Date.now()): string {
  if (!wakeAt || !Number.isFinite(wakeAt)) return '';
  if (isIndefiniteSnooze(wakeAt)) return INDEFINITE_SNOOZE_LABEL;
  const diffMs = wakeAt - now;
  if (diffMs <= 0) return 'Waking';
  const wakeDate = new Date(wakeAt);
  const nowDate = new Date(now);
  const wakeStart = new Date(wakeDate.getFullYear(), wakeDate.getMonth(), wakeDate.getDate()).getTime();
  const nowStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const dayDiff = Math.round((wakeStart - nowStart) / 86_400_000);
  const clock = formatCompactClock(wakeDate);
  if (dayDiff <= 1) return clock;
  if (dayDiff < 7) {
    const weekday = wakeDate.toLocaleDateString([], { weekday: 'short' });
    return `${weekday} ${clock}`;
  }
  const monthDay = wakeDate.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: wakeDate.getFullYear() === nowDate.getFullYear() ? undefined : 'numeric',
  });
  return `${monthDay}, ${clock}`;
}

/** Find the earliest future finite wake timestamp so wake timers can sleep cleanly between deadlines. */
export function getNextFocusWakeDeadline(wakeTimestamps: Iterable<number | null | undefined>, now = Date.now()): number | null {
  let earliest = Infinity;
  for (const ts of wakeTimestamps) {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || isIndefiniteSnooze(ts)) continue;
    if (ts > now && ts < earliest) earliest = ts;
  }
  return Number.isFinite(earliest) ? earliest : null;
}
