export const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage';

export type ProviderUsageWindowKind = 'session' | 'weekly' | 'monthly' | 'unknown';

export interface ProviderUsageWindow {
  id: string;
  kind: ProviderUsageWindowKind;
  label: string;
  usedPercent: number;
  resetsAt?: number | null;
  windowDurationMins?: number | null;
  modelFamily?: string;
  scope?: string;
}

export interface ProviderUsageUnavailable {
  reason: 'auth_required' | 'unsupported' | 'probe_failed' | 'old_cli';
  message?: string;
  externalUsage?: { label: string; url: string };
}

export interface ProviderResetCredits {
  availableCount: number;
  nextCreditId?: string;
  nextExpiresAt?: number | null;
}

export interface ProviderUsageLimitsSnapshot {
  status: 'ready' | 'unavailable';
  checkedAt: number;
  windows: ProviderUsageWindow[];
  planLabel?: string;
  resetCredits?: ProviderResetCredits;
  unavailable?: ProviderUsageUnavailable;
  externalUsage?: { label: string; url: string };
}

export interface ProviderLimitObservation {
  kind: 'plan' | 'request';
  code?: string;
  retryAt?: number | null;
  observedAt: number;
  message?: string;
}

export interface UsagePaceEvaluation {
  /**
   * - 'ahead': consuming allowance faster than linear pace (less remaining than expected)
   * - 'on': within +/- 4% of linear pace
   * - 'under': consuming slower than linear pace (extra headroom available)
   */
  status: 'ahead' | 'on' | 'under';
  expectedUsedPercent: number;
  expectedRemainingPercent: number;
  elapsedFraction: number;
  deltaUsedPercent: number;
}

export interface PooledUsageWindow {
  key: string;
  kind: ProviderUsageWindowKind;
  label: string;
  modelFamily?: string;
  averageUsedPercent: number;
  averageRemainingPercent: number;
  bestRemainingPercent: number;
  exhaustedCount: number;
  accountCount: number;
  earliestResetAt: number | null;
}

const KIND_ORDER: Record<ProviderUsageWindowKind, number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  unknown: 3,
};

export function clampPercent(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 10) / 10;
}

export function remainingPercent(usedPercent: number): number {
  return clampPercent(100 - clampPercent(usedPercent));
}

export function paceOf(
  window: Pick<ProviderUsageWindow, 'usedPercent' | 'resetsAt' | 'windowDurationMins'>,
  nowMs = Date.now(),
): UsagePaceEvaluation | null {
  const resetsAt = typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) ? window.resetsAt : null;
  const mins =
    typeof window.windowDurationMins === 'number' && Number.isFinite(window.windowDurationMins) && window.windowDurationMins > 0
      ? window.windowDurationMins
      : null;
  if (!resetsAt || !mins || resetsAt <= nowMs) return null;

  const durationMs = mins * 60_000;
  const startMs = resetsAt - durationMs;
  const elapsedFraction = startMs >= nowMs ? 0 : Math.min(1, Math.max(0, (nowMs - startMs) / durationMs));
  const expectedUsedPercent = clampPercent(elapsedFraction * 100);
  const expectedRemainingPercent = clampPercent(100 - expectedUsedPercent);
  const used = clampPercent(window.usedPercent);
  const deltaUsedPercent = Math.round((used - expectedUsedPercent) * 10) / 10;
  const status: UsagePaceEvaluation['status'] =
    deltaUsedPercent > 4 ? 'ahead' : deltaUsedPercent < -4 ? 'under' : 'on';

  return {
    status,
    expectedUsedPercent,
    expectedRemainingPercent,
    elapsedFraction,
    deltaUsedPercent,
  };
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes < 1) return 'under 1m';
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatResetsIn(resetsAt: number | null | undefined, nowMs = Date.now()): string | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  const diff = resetsAt - nowMs;
  if (diff <= 0) return 'Reset due';
  if (diff < 60_000) return 'Resets soon';
  return `Resets in ${formatDurationCompact(diff)}`;
}

export function formatResetClock(resetsAt: number | null | undefined, nowMs = Date.now()): string | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  const target = new Date(resetsAt);
  const now = new Date(nowMs);
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  if (sameDay) {
    return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(target);
  }
  const withinWeek = resetsAt - nowMs < 6 * 86_400_000;
  return new Intl.DateTimeFormat(
    undefined,
    withinWeek
      ? { weekday: 'short', hour: 'numeric', minute: '2-digit' }
      : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
  ).format(target);
}

export function antigravityWindowGroupRank(
  window: Pick<ProviderUsageWindow, 'id' | 'label' | 'modelFamily'>,
): number {
  const haystack = `${window.modelFamily ?? ''} ${window.id} ${window.label}`.toLowerCase();
  if (haystack.includes('gemini')) return 0;
  if (haystack.includes('3p-') || haystack.includes('claude') || haystack.includes('gpt')) return 1;
  return 2;
}

export function sortProviderWindows(
  provider: string,
  windows: readonly ProviderUsageWindow[],
): ProviderUsageWindow[] {
  return [...windows].sort((a, b) => {
    if (provider === 'antigravity') {
      const rankDiff = antigravityWindowGroupRank(a) - antigravityWindowGroupRank(b);
      if (rankDiff !== 0) return rankDiff;
    }
    const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (kindDiff !== 0) return kindDiff;
    const durA = a.windowDurationMins ?? Number.MAX_SAFE_INTEGER;
    const durB = b.windowDurationMins ?? Number.MAX_SAFE_INTEGER;
    if (durA !== durB) return durA - durB;
    return `${a.modelFamily ?? ''}:${a.label}:${a.id}`.localeCompare(
      `${b.modelFamily ?? ''}:${b.label}:${b.id}`,
    );
  });
}

export function poolProviderWindows(
  provider: string,
  accounts: ReadonlyArray<{
    id: string;
    limits?: ProviderUsageLimitsSnapshot | null;
  }>,
): PooledUsageWindow[] {
  const readyAccounts = accounts.filter(
    account => account.limits?.status === 'ready' && account.limits.windows.length > 0,
  );
  if (readyAccounts.length < 2) return [];

  const buckets = new Map<
    string,
    {
      kind: ProviderUsageWindowKind;
      label: string;
      modelFamily?: string;
      duration: number;
      usedValues: number[];
      resets: number[];
    }
  >();

  for (const account of readyAccounts) {
    for (const window of account.limits!.windows) {
      const family = window.modelFamily?.trim() || '';
      const bucketKey = `${family}::${window.kind}::${window.windowDurationMins ?? window.label}`;
      let entry = buckets.get(bucketKey);
      if (!entry) {
        entry = {
          kind: window.kind,
          label: window.label,
          ...(family ? { modelFamily: family } : {}),
          duration: window.windowDurationMins ?? Number.MAX_SAFE_INTEGER,
          usedValues: [],
          resets: [],
        };
        buckets.set(bucketKey, entry);
      }
      entry.usedValues.push(clampPercent(window.usedPercent));
      if (typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) && window.resetsAt > 0) {
        entry.resets.push(window.resetsAt);
      }
    }
  }

  return Array.from(buckets.entries())
    .filter(([, entry]) => entry.usedValues.length >= 2)
    .map(([key, entry]): PooledUsageWindow => {
      const sum = entry.usedValues.reduce((acc, value) => acc + value, 0);
      const averageUsedPercent = clampPercent(sum / entry.usedValues.length);
      const remainingValues = entry.usedValues.map(remainingPercent);
      const averageRemainingPercent = clampPercent(
        remainingValues.reduce((acc, value) => acc + value, 0) / remainingValues.length,
      );
      const bestRemainingPercent = Math.max(...remainingValues);
      const exhaustedCount = remainingValues.filter(value => value <= 0).length;
      const earliestResetAt = entry.resets.length > 0 ? Math.min(...entry.resets) : null;
      return {
        key,
        kind: entry.kind,
        label: entry.label,
        ...(entry.modelFamily ? { modelFamily: entry.modelFamily } : {}),
        averageUsedPercent,
        averageRemainingPercent,
        bestRemainingPercent,
        exhaustedCount,
        accountCount: entry.usedValues.length,
        earliestResetAt,
      };
    })
    .sort((a, b) => {
      if (provider === 'antigravity') {
        const rankDiff =
          antigravityWindowGroupRank({ id: a.key, label: a.label, modelFamily: a.modelFamily }) -
          antigravityWindowGroupRank({ id: b.key, label: b.label, modelFamily: b.modelFamily });
        if (rankDiff !== 0) return rankDiff;
      }
      const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
      if (kindDiff !== 0) return kindDiff;
      return `${a.modelFamily ?? ''}:${a.label}`.localeCompare(`${b.modelFamily ?? ''}:${b.label}`);
    });
}
