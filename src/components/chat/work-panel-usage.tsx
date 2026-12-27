'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { isAccountModelProvider } from '../../lib/agent/model-selector-store';
import { desktopAntigravity, requestAntigravity, useAntigravity } from '../../lib/antigravity-client';
import type { AntigravityAccount } from '../../lib/antigravity-contract';
import { useChatGptSubscription } from '../../lib/chatgpt-subscription-client';
import { codexAccountLimits, codexUsageAccountId } from '../../lib/usage/codex-account';
import { useNativeProviders } from '../../lib/native-provider-client';
import {
  isNativeProvider,
  type NativeProvider,
  type NativeProviderAccount,
  type NativeUsageWindow,
} from '../../lib/native-provider-contract';
import {
  formatResetsIn,
  paceOf,
  remainingPercent,
  sortProviderWindows,
  type ProviderUsageLimitsSnapshot,
  type ProviderUsageWindow,
} from '../../lib/usage/provider-limits';
import { syncWorkPanelOverflows } from './work-panel-layout';
import { isAppVisible, subscribeVisibleInterval } from '../../lib/app-visibility';

export type WorkPanelUsageState = {
  isSubscription: boolean;
  accountId: string | null;
  windows?: ProviderUsageWindow[];
};

type ScopedRemoteProvider = 'codex' | 'antigravity' | 'claude-code';

type RemoteCodexPayload = {
  accountId?: string | null;
  email?: string | null;
  planLabel?: string;
  limits?: ProviderUsageLimitsSnapshot | null;
};

type RemoteAntigravityPayload = {
  activeAccountId?: string | null;
  version?: string | null;
  accounts?: AntigravityAccount[];
};

type RemoteNativeProviderPayload = {
  activeAccountId?: string | null;
  accounts?: NativeProviderAccount[];
};

export type RemoteWorkPanelLimits = {
  updatedAt: number;
  codex?: RemoteCodexPayload | null;
  antigravity?: RemoteAntigravityPayload | null;
  native?: Partial<Record<NativeProvider, RemoteNativeProviderPayload>> | null;
};

const IDLE_REFRESH_MS = 60_000;
const STALE_REFRESH_MS = 45_000;
const FOCUS_STALE_MS = 30_000;
const BUSY_REFRESH_MS = 15_000;
const ANTIGRAVITY_BUSY_REFRESH_MS = 20_000;
const RESET_RETRY_COOLDOWN_MS = 15_000;
const MIN_POLL_COOLDOWN_MS = 8_000;
const MIN_FORCE_COOLDOWN_MS = 1_500;

const remoteListeners = new Set<() => void>();
const remoteInFlight = new Map<ScopedRemoteProvider, Promise<void>>();
const remotePendingForce = new Map<ScopedRemoteProvider, string | null | undefined>();
const remoteLastAttempt = new Map<ScopedRemoteProvider, number>();
const remoteLastResetRefresh = new Map<ScopedRemoteProvider, number>();
let remoteSnapshot: RemoteWorkPanelLimits | null = null;

function subscribeRemoteLimits(listener: () => void) {
  remoteListeners.add(listener);
  return () => { remoteListeners.delete(listener); };
}

const readRemoteLimits = () => remoteSnapshot;
const serverRemoteLimits = () => null;

function emitRemoteLimits() {
  for (const listener of remoteListeners) listener();
}

function isScopedRemoteProvider(provider: string | undefined): provider is ScopedRemoteProvider {
  return provider === 'codex' || provider === 'antigravity' || provider === 'claude-code';
}

function mergeAntigravityRemote(
  previous: RemoteAntigravityPayload | null | undefined,
  incoming: RemoteAntigravityPayload | null | undefined,
): RemoteAntigravityPayload | null | undefined {
  if (!incoming?.accounts?.length) return previous;
  const byId = new Map<string, AntigravityAccount>();
  for (const account of previous?.accounts ?? []) byId.set(account.id, account);
  for (const account of incoming.accounts) {
    const existing = byId.get(account.id);
    if (!existing) {
      byId.set(account.id, account);
      continue;
    }
    const existingReady = existing.limits?.status === 'ready' && existing.limits.windows.length > 0;
    const incomingReady = account.limits?.status === 'ready' && account.limits.windows.length > 0;
    const keepExistingLimits =
      existingReady && (!incomingReady || (account.limits?.checkedAt ?? 0) < (existing.limits?.checkedAt ?? 0));
    byId.set(account.id, keepExistingLimits ? { ...account, limits: existing.limits } : account);
  }
  return {
    activeAccountId: incoming.activeAccountId ?? previous?.activeAccountId ?? null,
    version: incoming.version ?? previous?.version ?? null,
    accounts: [...byId.values()],
  };
}

function mergeNativeRemote(
  previous: RemoteNativeProviderPayload | null | undefined,
  incoming: RemoteNativeProviderPayload | null | undefined,
): RemoteNativeProviderPayload | null | undefined {
  if (!incoming?.accounts?.length) return previous;
  const byId = new Map<string, NativeProviderAccount>();
  for (const account of previous?.accounts ?? []) byId.set(account.id, account);
  for (const account of incoming.accounts) {
    const existing = byId.get(account.id);
    if (!existing) {
      byId.set(account.id, account);
      continue;
    }
    const existingHas = Boolean(existing.limits?.length);
    const incomingHas = Boolean(account.limits?.length);
    const keepExistingLimits =
      existingHas && (!incomingHas || (account.limitsUpdatedAt ?? 0) < (existing.limitsUpdatedAt ?? 0));
    byId.set(
      account.id,
      keepExistingLimits
        ? { ...account, limits: existing.limits, limitsUpdatedAt: existing.limitsUpdatedAt }
        : account,
    );
  }
  return {
    activeAccountId: incoming.activeAccountId ?? previous?.activeAccountId ?? null,
    accounts: [...byId.values()],
  };
}

function mergeRemoteLimitsPayload(provider: ScopedRemoteProvider, payload: RemoteWorkPanelLimits) {
  const prev = remoteSnapshot;
  let changed = false;
  let nextCodex = prev?.codex ?? null;
  let nextAntigravity = prev?.antigravity ?? null;
  let nextNative = prev?.native ? { ...prev.native } : {};

  if (provider === 'codex' && payload.codex?.limits?.status === 'ready' && payload.codex.limits.windows.length > 0) {
    const prevCodex = prev?.codex;
    const sameAccount =
      (prevCodex?.accountId ?? null) === (payload.codex.accountId ?? null) &&
      (prevCodex?.email ?? '').trim().toLowerCase() === (payload.codex.email ?? '').trim().toLowerCase();
    const prevChecked = sameAccount && prevCodex?.limits?.status === 'ready' ? prevCodex.limits.checkedAt : -1;
    if (!sameAccount || payload.codex.limits.checkedAt >= prevChecked) {
      nextCodex = payload.codex;
      changed = true;
    }
  }
  if (provider === 'antigravity' && payload.antigravity?.accounts?.length) {
    nextAntigravity = mergeAntigravityRemote(prev?.antigravity, payload.antigravity) ?? nextAntigravity;
    changed = true;
  }
  if (provider === 'claude-code' && payload.native?.['claude-code']?.accounts?.length) {
    const merged = mergeNativeRemote(prev?.native?.['claude-code'], payload.native['claude-code']);
    if (merged) {
      nextNative = { ...nextNative, 'claude-code': merged };
      changed = true;
    }
  }

  if (!changed) return;
  remoteSnapshot = {
    updatedAt: Math.max(prev?.updatedAt ?? 0, payload.updatedAt || Date.now()),
    codex: nextCodex,
    antigravity: nextAntigravity,
    native: nextNative,
  };
  emitRemoteLimits();
}

function refreshWorkPanelLimits(
  provider: ScopedRemoteProvider,
  options?: { force?: boolean; accountId?: string | null },
) {
  const force = Boolean(options?.force);
  const running = remoteInFlight.get(provider);
  if (running) {
    if (force) remotePendingForce.set(provider, options?.accountId);
    return running;
  }
  const now = Date.now();
  const minCooldown = force ? MIN_FORCE_COOLDOWN_MS : MIN_POLL_COOLDOWN_MS;
  if (now - (remoteLastAttempt.get(provider) ?? 0) < minCooldown) {
    return Promise.resolve();
  }
  remoteLastAttempt.set(provider, now);

  let task: Promise<void> | undefined;
  task = (async () => {
    try {
      if (provider === 'antigravity' && force && desktopAntigravity()) {
        const result = await requestAntigravity(
          'refresh-usage',
          options?.accountId ? { accountId: options.accountId } : undefined,
        ).catch(() => null);
        if (result) return;
      }
      const query = `provider=${encodeURIComponent(provider)}${force ? '&force=1' : ''}`;
      const response = await fetch(`/api/usage/limits?${query}`, {
        method: force ? 'POST' : 'GET',
        cache: 'no-store',
      });
      if (!response.ok) return;
      const data = (await response.json()) as RemoteWorkPanelLimits;
      mergeRemoteLimitsPayload(provider, data);
    } catch {
      // Preserve the last known snapshot across transient network failures.
    } finally {
      if (remoteInFlight.get(provider) === task) remoteInFlight.delete(provider);
      if (remotePendingForce.has(provider)) {
        const queuedAccountId = remotePendingForce.get(provider);
        remotePendingForce.delete(provider);
        void refreshWorkPanelLimits(provider, { force: true, accountId: queuedAccountId });
      }
    }
  })();

  remoteInFlight.set(provider, task);
  return task;
}

function normalizeNativeWindows(windows: readonly NativeUsageWindow[] | undefined): ProviderUsageWindow[] | undefined {
  if (!windows?.length) return undefined;
  return windows.map((window, index) => {
    const isSession = /five|5[\s-]*h|session/i.test(window.label);
    const isWeekly = !isSession && /week|7[\s-]*d/i.test(window.label);
    return {
      id: window.id || `${window.label.toLowerCase().replace(/\s+/g, '-')}:${index}`,
      kind: window.kind ?? (isSession ? 'session' : isWeekly ? 'weekly' : 'monthly'),
      label: window.label,
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt ?? null,
      windowDurationMins: window.windowDurationMins
        ?? (isSession ? 300 : isWeekly ? 10080 : null),
      ...(window.modelFamily ? { modelFamily: window.modelFamily } : {}),
    };
  });
}

type UsageSources = {
  subscription: ReturnType<typeof useChatGptSubscription>;
  antigravity: ReturnType<typeof useAntigravity>;
  native: ReturnType<typeof useNativeProviders>;
  remote?: RemoteWorkPanelLimits | null;
};

type ResolvedUsageDetails = WorkPanelUsageState & {
  checkedAt: number | null;
  runningTurns: number;
};

function resolveWorkPanelUsageDetails(provider: string | undefined, sources: UsageSources): ResolvedUsageDetails {
  const { subscription, antigravity, native, remote } = sources;

  if (!provider || !isAccountModelProvider(provider)) {
    return { isSubscription: false, accountId: null, checkedAt: null, runningTurns: 0 };
  }
  if (provider === 'codex') {
    if (subscription?.status !== 'connected') {
      return { isSubscription: false, accountId: null, checkedAt: null, runningTurns: 0 };
    }
    const account = subscription.accounts.find(item => item.id === subscription.activeAccountId);
    const cli = remote?.codex;
    if (account) {
      if (account.status !== 'connected') {
        return { isSubscription: false, accountId: null, checkedAt: null, runningTurns: 0 };
      }
      const { snapshot } = codexAccountLimits(account, subscription.activeAccountId, subscription.usage,
        codexUsageAccountId(subscription.accounts, cli) === account.id ? cli : null);
      const windows = snapshot?.status === 'ready' ? snapshot.windows : undefined;
      return {
        isSubscription: true,
        accountId: account.id,
        windows: windows?.length ? sortProviderWindows('codex', windows) : undefined,
        checkedAt: windows?.length ? snapshot?.checkedAt ?? null : null,
        runningTurns: 0,
      };
    }
    if (!subscription.accounts.length) {
      const localWindows = subscription.usage?.windows?.length ? subscription.usage.windows : undefined;
      const localAt = localWindows ? subscription.usage?.observedAt ?? 0 : -1;
      const remoteWindows =
        cli?.limits?.status === 'ready' && cli.limits.windows.length > 0 ? cli.limits.windows : undefined;
      const remoteAt = remoteWindows ? cli!.limits!.checkedAt : -1;
      const useRemote = Boolean(remoteWindows && (!localWindows || remoteAt > localAt));
      const windows = useRemote ? remoteWindows : localWindows;
      const checkedAt = useRemote ? remoteAt : localWindows ? localAt : null;
      return {
        isSubscription: true,
        accountId: subscription.activeAccountId ?? null,
        windows: windows?.length ? sortProviderWindows('codex', windows) : undefined,
        checkedAt,
        runningTurns: 0,
      };
    }
    return { isSubscription: false, accountId: null, checkedAt: null, runningTurns: 0 };
  }
  if (provider === 'antigravity') {
    const account = antigravity?.accounts.find(item => item.connected && item.id === antigravity.activeAccountId);
    if (!account) return { isSubscription: false, accountId: null, checkedAt: null, runningTurns: 0 };
    const remoteAccount = remote?.antigravity?.accounts?.find(item => item.connected && item.id === account.id);
    const localLimits = account.limits?.status === 'ready' && account.limits.windows.length > 0 ? account.limits : undefined;
    const remoteLimits =
      remoteAccount?.limits?.status === 'ready' && remoteAccount.limits.windows.length > 0
        ? remoteAccount.limits
        : undefined;
    const chosen =
      remoteLimits && (!localLimits || remoteLimits.checkedAt > localLimits.checkedAt)
        ? remoteLimits
        : localLimits;
    return {
      isSubscription: true,
      accountId: account.id,
      windows: chosen?.windows.length ? sortProviderWindows('antigravity', chosen.windows) : undefined,
      checkedAt: chosen?.checkedAt ?? null,
      runningTurns: Math.max(account.runningTurns ?? 0, remoteAccount?.runningTurns ?? 0),
    };
  }
  if (isNativeProvider(provider)) {
    const state = native?.providers[provider];
    const account = state?.accounts.find(item => item.connected && item.id === state.activeAccountId);
    if (!account || account.method === 'api-key') {
      return { isSubscription: false, accountId: null, checkedAt: null, runningTurns: 0 };
    }
    const remoteAccount = remote?.native?.[provider]?.accounts?.find(item => item.connected && item.id === account.id);
    const localHas = Boolean(account.limits?.length);
    const remoteHas = Boolean(remoteAccount?.limits?.length);
    const useRemote =
      remoteHas && (!localHas || (remoteAccount?.limitsUpdatedAt ?? 0) > (account.limitsUpdatedAt ?? 0));
    const chosenLimits = useRemote ? remoteAccount?.limits : account.limits;
    const windows = normalizeNativeWindows(chosenLimits);
    const checkedAt = useRemote
      ? remoteAccount?.limitsUpdatedAt ?? null
      : localHas
        ? account.limitsUpdatedAt ?? null
        : null;
    return {
      isSubscription: true,
      accountId: account.id,
      windows: windows?.length ? sortProviderWindows(provider, windows) : undefined,
      checkedAt,
      runningTurns: Math.max(account.runningTurns ?? 0, remoteAccount?.runningTurns ?? 0),
    };
  }
  return { isSubscription: false, accountId: null, checkedAt: null, runningTurns: 0 };
}

export function resolveWorkPanelUsage(provider: string | undefined, sources: UsageSources): WorkPanelUsageState {
  const details = resolveWorkPanelUsageDetails(provider, sources);
  if (!details.isSubscription) return { isSubscription: false, accountId: null };
  return {
    isSubscription: true,
    accountId: details.accountId,
    windows: details.windows,
  };
}

function windowsSignature(windows: readonly ProviderUsageWindow[] | undefined): string {
  if (!windows?.length) return '';
  return windows
    .map(w => `${w.id}|${w.kind}|${w.label}|${w.modelFamily ?? ''}|${w.usedPercent}|${w.resetsAt ?? ''}|${w.windowDurationMins ?? ''}`)
    .join(';');
}

function hasExpiredReset(windows: readonly ProviderUsageWindow[] | undefined, now: number): boolean {
  if (!windows?.length) return false;
  return windows.some(w => typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) && w.resetsAt > 0 && w.resetsAt <= now);
}

function earliestFutureReset(windows: readonly ProviderUsageWindow[] | undefined, now: number): number | null {
  if (!windows?.length) return null;
  let min = Infinity;
  for (const w of windows) {
    if (typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) && w.resetsAt > now && w.resetsAt < min) {
      min = w.resetsAt;
    }
  }
  return Number.isFinite(min) ? min : null;
}

// Reuses module-level account/limit stores immediately across fast chat switches and refreshes live when active, stale, or reset.
export function useWorkPanelUsage(
  provider?: string,
  options?: { active?: boolean },
): WorkPanelUsageState {
  const subscription = useChatGptSubscription();
  const antigravity = useAntigravity();
  const native = useNativeProviders();
  const remote = useSyncExternalStore(subscribeRemoteLimits, readRemoteLimits, serverRemoteLimits);

  const details = useMemo(
    () => resolveWorkPanelUsageDetails(provider, { subscription, antigravity, native, remote }),
    [provider, subscription, antigravity, native, remote],
  );

  // Stabilize the windows reference so streaming chat tokens don't thrash layout overflow checks.
  const cachedRef = useRef<{ sig: string; windows: ProviderUsageWindow[] | undefined }>({
    sig: '',
    windows: undefined,
  });
  const sig = windowsSignature(details.windows);
  if (cachedRef.current.sig !== sig) {
    cachedRef.current = { sig, windows: details.windows };
  }
  const stableWindows = cachedRef.current.windows;

  const isBusy = Boolean(options?.active || details.runningTurns > 0);
  const wasBusyRef = useRef<{ provider?: string; accountId: string | null; busy: boolean }>({
    provider: undefined,
    accountId: null,
    busy: false,
  });
  const latestRef = useRef({
    checkedAt: details.checkedAt,
    accountId: details.accountId,
    windows: stableWindows,
  });
  latestRef.current = {
    checkedAt: details.checkedAt,
    accountId: details.accountId,
    windows: stableWindows,
  };

  useEffect(() => {
    if (!details.isSubscription || !isScopedRemoteProvider(provider)) {
      wasBusyRef.current = { provider, accountId: details.accountId, busy: false };
      return;
    }

    const triggerIfNeeded = (staleThresholdMs: number, forceIfExpired = true) => {
      if (!isAppVisible()) return;
      const now = Date.now();
      const { checkedAt, accountId, windows } = latestRef.current;
      const expired = hasExpiredReset(windows, now);
      if (expired && forceIfExpired) {
        if (now - (remoteLastResetRefresh.get(provider) ?? 0) >= RESET_RETRY_COOLDOWN_MS) {
          remoteLastResetRefresh.set(provider, now);
          void refreshWorkPanelLimits(provider, { force: true, accountId });
        }
        return;
      }
      if (!windows?.length || !checkedAt || now - checkedAt >= staleThresholdMs) {
        void refreshWorkPanelLimits(provider, { accountId });
      }
    };

    const previous = wasBusyRef.current;
    wasBusyRef.current = { provider, accountId: details.accountId, busy: isBusy };
    const finishedTurnForSameAccount =
      previous.busy && !isBusy && previous.provider === provider && previous.accountId === details.accountId;

    if (finishedTurnForSameAccount) {
      void refreshWorkPanelLimits(provider, { force: true, accountId: latestRef.current.accountId });
    } else {
      triggerIfNeeded(isBusy ? BUSY_REFRESH_MS : STALE_REFRESH_MS);
    }

    const pollMs = isBusy
      ? (provider === 'antigravity' ? ANTIGRAVITY_BUSY_REFRESH_MS : BUSY_REFRESH_MS)
      : IDLE_REFRESH_MS;
    const onVisibilityOrFocus = () => triggerIfNeeded(FOCUS_STALE_MS);
    const stopPolling = subscribeVisibleInterval(() => {
      const now = Date.now();
      const { accountId, windows } = latestRef.current;
      if (hasExpiredReset(windows, now)) {
        if (now - (remoteLastResetRefresh.get(provider) ?? 0) >= RESET_RETRY_COOLDOWN_MS) {
          remoteLastResetRefresh.set(provider, now);
          void refreshWorkPanelLimits(provider, { force: true, accountId });
        }
        return;
      }
      void refreshWorkPanelLimits(provider, { force: isBusy, accountId });
    }, pollMs, onVisibilityOrFocus);
    window.addEventListener('focus', onVisibilityOrFocus);

    return () => {
      stopPolling();
      window.removeEventListener('focus', onVisibilityOrFocus);
    };
  }, [details.isSubscription, details.accountId, provider, isBusy]);

  useEffect(() => {
    if (!details.isSubscription || !isScopedRemoteProvider(provider)) return;
    const nextReset = earliestFutureReset(stableWindows, Date.now());
    if (!nextReset) return;
    const delay = Math.max(500, Math.min(2_147_483_647, nextReset - Date.now() + 500));
    const timeout = window.setTimeout(() => {
      if (!isAppVisible()) return;
      const now = Date.now();
      if (now - (remoteLastResetRefresh.get(provider) ?? 0) < RESET_RETRY_COOLDOWN_MS) return;
      remoteLastResetRefresh.set(provider, now);
      void refreshWorkPanelLimits(provider, { force: true, accountId: latestRef.current.accountId });
    }, delay);
    return () => window.clearTimeout(timeout);
  }, [details.isSubscription, details.accountId, provider, stableWindows]);

  return useMemo<WorkPanelUsageState>(
    () => (
      details.isSubscription
        ? { isSubscription: true, accountId: details.accountId, windows: stableWindows }
        : { isSubscription: false, accountId: null }
    ),
    [details.isSubscription, details.accountId, stableWindows],
  );
}

function matchesModelFamily(window: ProviderUsageWindow, modelId: string): boolean {
  const model = modelId.trim().toLowerCase();
  if (!model) return false;
  const family = `${window.modelFamily ?? ''} ${window.id}`.toLowerCase();
  if (model.includes('gemini')) return family.includes('gemini');
  if (model.includes('claude') || model.includes('opus') || model.includes('sonnet') || model.includes('haiku')) {
    return family.includes('claude') || family.includes('3p-');
  }
  if (model.includes('gpt') || model.includes('openai') || /\bo[134](?:\b|-)/.test(model)) {
    return family.includes('gpt') || family.includes('3p-');
  }
  const token = window.modelFamily?.trim().toLowerCase();
  return Boolean(token && model.includes(token));
}

function visibleWorkPanelWindows(windows: ProviderUsageWindow[], modelId?: string): ProviderUsageWindow[] {
  if (!modelId) return windows;
  const families = new Set(windows.map(item => item.modelFamily?.trim().toLowerCase()).filter(Boolean));
  if (families.size < 2) return windows;
  const matched = windows.filter(item => item.modelFamily && matchesModelFamily(item, modelId));
  return matched.length > 0 ? matched : windows;
}

function isFiveHourWindow(item: ProviderUsageWindow): boolean {
  if (item.windowDurationMins === 300) return true;
  if (item.kind === 'session' && item.windowDurationMins == null) return true;
  return /(?:^|[\s_(/-])(?:5|five)[\s_-]*(?:h|hr|hrs|hour|hours)(?:$|[\s_)/-])/i.test(item.label);
}

function isGenericWeeklyWindow(item: ProviderUsageWindow): boolean {
  const raw = item.label.trim();
  if (/^(?:weekly|7[\s-]*d(?:ay)?s?)(?:\s+(?:limit|window))?$/i.test(raw)) return true;
  if (item.kind === 'weekly' || item.kind === 'unknown' || !item.kind) {
    if (/(?:^|\s)(?:weekly|7[\s-]*d(?:ay)?s?)(?:\s+(?:limit|window))?$/i.test(raw)) return true;
  }
  return (
    item.windowDurationMins === 10080 &&
    !/\b(?:weekly|7[\s-]*d(?:ay)?s?)\s+(?!limit\b|window\b)\S+/i.test(raw)
  );
}

function formatWorkPanelLabel(item: ProviderUsageWindow): string {
  if (isFiveHourWindow(item)) return '5 hour limit';
  if (isGenericWeeklyWindow(item)) return 'Weekly';
  return item.label.trim() || (item.kind === 'weekly' ? 'Weekly' : item.kind === 'monthly' ? 'Monthly' : item.modelFamily || 'Limit');
}

export function WorkPanelUsage({ windows, modelId }: { windows: ProviderUsageWindow[]; modelId?: string }) {
  const sectionRef = useRef<HTMLElement>(null);
  const [now, setNow] = useState(Date.now);
  const visible = useMemo(() => visibleWorkPanelWindows(windows, modelId), [windows, modelId]);
  const rows = useMemo(() => {
    const baseLabels = visible.map(formatWorkPanelLabel);
    const counts = new Map<string, number>();
    for (const base of baseLabels) counts.set(base, (counts.get(base) ?? 0) + 1);
    return visible.map((item, index) => {
      const base = baseLabels[index]!;
      const fullLabel = item.modelFamily ? `${item.modelFamily} ${base}` : base;
      const label = (counts.get(base) ?? 0) > 1 && item.modelFamily ? fullLabel : base;
      return { item, label, fullLabel };
    });
  }, [visible]);

  useEffect(() => {
    const nextReset = earliestFutureReset(visible, Date.now());
    const delay = nextReset ? Math.min(30_000, Math.max(1_000, nextReset - Date.now() + 250)) : 60_000;
    const timeout = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timeout);
  }, [visible, now]);

  useLayoutEffect(() => {
    syncWorkPanelOverflows(sectionRef.current);
  }, [rows]);

  return <section ref={sectionRef} className="eterx-work-panel-limits" aria-label="Usage limits">
    {rows.map(({ item, label, fullLabel }, index) => {
      const remaining = Math.round(remainingPercent(item.usedPercent));
      const pace = paceOf(item, now);
      const description = fullLabel + ', ' + remaining + '% remaining';
      return <div key={item.id ?? index} title={[description, formatResetsIn(item.resetsAt, now)].filter(Boolean).join('\n')}>
        <span className="eterx-work-panel-label" data-work-panel-fade="">{label}</span>
        <div className="eterx-work-panel-track" role="meter" aria-label={fullLabel + ' remaining'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining}>
          <span style={{ width: remaining + '%' }} />
          {pace && pace.expectedRemainingPercent > 0 && pace.expectedRemainingPercent < 100 && <i style={{ left: pace.expectedRemainingPercent + '%' }} />}
        </div>
        <span>{remaining}%</span>
      </div>;
    })}
  </section>;
}
