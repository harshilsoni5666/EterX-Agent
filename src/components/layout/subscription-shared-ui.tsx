'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { subscribeVisibleInterval } from '../../lib/app-visibility';
import * as Select from '@radix-ui/react-select';
import {
  ArrowUpRight,
  ArrowRightLeft,
  Check,
  ChevronDown,
  CircleGauge,
  Clock3,
  LogOut,
  Minus,
  MoreHorizontal,
  RefreshCw,
  RotateCw,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import type { AntigravityAccount } from '../../lib/antigravity-contract';
import type { ChatGptObservedUsage } from '../../lib/chatgpt-subscription-client';
import type { NativeProviderAccount } from '../../lib/native-provider-contract';
import type { CodexCliUsageSnapshot } from '../../lib/usage/codex-limits';
import {
  clampPercent,
  formatResetClock,
  formatResetsIn,
  paceOf,
  remainingPercent,
  sortProviderWindows,
  type ProviderLimitObservation,
  type ProviderResetCredits,
  type ProviderUsageLimitsSnapshot,
  type ProviderUsageWindow,
} from '../../lib/usage/provider-limits';
import { IdentityAvatar } from '../ui/identity-avatar';
import { exactCount, modelLabel } from '../usage/usage-format';
import settingsPanelStyles from './settings-panel.module.css';
import styles from './subscription-providers.module.css';

const SETTINGS_DROPDOWN_OPEN_EVENT = 'eterx-settings-dropdown-open';
const menuItem = 'flex min-h-8 cursor-pointer items-center gap-2.5 rounded-[7px] px-2.5 py-1.5 text-[12.5px] font-medium text-[var(--settings-text)] outline-none transition-colors data-[highlighted]:bg-[var(--settings-surface-hover)] data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50';
const timestampFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export type ScopedLimitsProvider = 'codex' | 'antigravity' | 'claude-code';

export type SubscriptionLimitsRemotePayload = {
  updatedAt: number;
  codex: Partial<CodexCliUsageSnapshot> | null;
  antigravity: {
    activeAccountId: string | null;
    version: string | null;
    accounts: AntigravityAccount[];
  } | null;
  native?: Record<string, { activeAccountId?: string | null; accounts?: NativeProviderAccount[] }> | null;
};

const remoteCache = new Map<ScopedLimitsProvider, SubscriptionLimitsRemotePayload>();

export function useSubscriptionLimitsData(
  provider: ScopedLimitsProvider | null,
  revisionKey?: string | number | null,
) {
  const [remote, setRemote] = useState<SubscriptionLimitsRemotePayload | null>(() =>
    provider ? remoteCache.get(provider) ?? null : null,
  );
  const [loading, setLoading] = useState<boolean>(() => Boolean(provider && !remoteCache.has(provider)));
  const [now, setNow] = useState(Date.now);
  const abortRef = useRef<AbortController | null>(null);
  const activeProviderRef = useRef<ScopedLimitsProvider | null>(provider);
  activeProviderRef.current = provider;

  useEffect(() => {
    setRemote(provider ? remoteCache.get(provider) ?? null : null);
    setLoading(Boolean(provider && !remoteCache.has(provider)));
  }, [provider]);

  const fetchLimits = useCallback(async (target: ScopedLimitsProvider, force: boolean) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (!force && !remoteCache.has(target)) setLoading(true);
    try {
      const query = `provider=${encodeURIComponent(target)}${force ? '&force=1' : ''}`;
      const response = await fetch(`/api/usage/limits?${query}`, {
        method: force ? 'POST' : 'GET',
        cache: force ? 'no-store' : 'no-cache',
        signal: controller.signal,
      });
      if (!response.ok) return false;
      const data = (await response.json()) as SubscriptionLimitsRemotePayload;
      if (controller.signal.aborted) return false;
      const previous = remoteCache.get(target);
      const next = previous && previous.updatedAt > data.updatedAt ? previous : data;
      remoteCache.set(target, next);
      if (activeProviderRef.current === target) {
        setRemote(next);
        setNow(Date.now());
      }
      return !force || data.codex?.limits?.status === 'ready';
    } catch {
      // Preserve last known local snapshot on transient read failure or abort.
      return false;
    } finally {
      if (activeProviderRef.current === target && abortRef.current === controller) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!provider) return;
    void fetchLimits(provider, false);
    return () => {
      abortRef.current?.abort();
    };
  }, [provider, revisionKey, fetchLimits]);

  useEffect(() => {
    if (!provider) return;
    return subscribeVisibleInterval(() => setNow(Date.now()), 30_000);
  }, [provider]);

  return { remote, loading, now, refreshCodex: provider === 'codex' ? () => fetchLimits(provider, true) : undefined };
}

// Viewing another account never writes provider state. Follow an external
// switch immediately, even before the next effect or usage refresh runs.
export function useSubscriptionAccountView<T extends { id: string }>(
  connected: readonly T[],
  activeId: string | null | undefined,
) {
  const active = connected.find(account => account.id === activeId);
  const [preview, setPreview] = useState<{ id: string; activeId?: string } | null>(null);
  const selected = preview && preview.activeId === active?.id
    ? connected.find(account => account.id === preview.id)
    : undefined;
  useEffect(() => {
    if (preview && !selected) setPreview(null);
  }, [preview, selected]);

  return {
    active,
    viewed: selected ?? active ?? connected[0],
    view: (id: string) => setPreview(id === active?.id ? null : { id, activeId: active?.id }),
  };
}

export function nativeAccountToLimitsSnapshot(
  account: NativeProviderAccount | null | undefined,
): ProviderUsageLimitsSnapshot | null {
  if (!account?.limits?.length) return null;
  const windows: ProviderUsageWindow[] = account.limits.map((window, index) => {
    const isSession = /five|5[\s-]*h|session/i.test(window.label);
    const isWeekly = !isSession && /week|7[\s-]*d/i.test(window.label);
    return {
      id: window.id || `${window.label.toLowerCase().replace(/\s+/g, '-')}:${index}`,
      kind: window.kind ?? (isSession ? 'session' : isWeekly ? 'weekly' : 'monthly'),
      label: window.label,
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt ?? null,
      windowDurationMins:
        window.windowDurationMins ?? (isSession ? 300 : isWeekly ? 10080 : null),
      ...(window.modelFamily ? { modelFamily: window.modelFamily } : {}),
    };
  });
  return {
    status: 'ready',
    checkedAt: account.limitsUpdatedAt ?? Date.now(),
    windows,
  };
}

function formatObservedTime(time: number | null | undefined) {
  if (!time || !Number.isFinite(time) || Math.abs(time) > 8.64e15) return null;
  return { iso: new Date(time).toISOString(), label: timestampFormat.format(time) };
}

export type AccountHeadroomSummary = {
  label: string;
  tone: 'normal' | 'low' | 'critical';
};

export function summarizeAccountHeadroom(
  snapshot: ProviderUsageLimitsSnapshot | null | undefined,
  now = Date.now(),
  limitObservation?: ProviderLimitObservation | null,
): AccountHeadroomSummary | null {
  if (limitObservation && (!limitObservation.retryAt || limitObservation.retryAt > now)) {
    return {
      label: limitObservation.kind === 'plan' ? 'Quota reached' : 'Rate limited',
      tone: 'critical',
    };
  }
  if (snapshot?.status !== 'ready' || !snapshot.windows.length) return null;
  let lowest = Infinity;
  for (const window of snapshot.windows) {
    if (window.resetsAt && window.resetsAt <= now) continue;
    const left = remainingPercent(window.usedPercent);
    if (left < lowest) lowest = left;
  }
  if (!Number.isFinite(lowest)) return null;
  if (lowest <= 0) return { label: 'Limit reached', tone: 'critical' };
  const label = `${lowest}% left`;
  return { label, tone: lowest <= 20 ? 'low' : 'normal' };
}

export type SubscriptionAccountOption = {
  id: string;
  label: string;
  avatarName: string;
  plan?: string | null;
  description?: string;
  headroom?: AccountHeadroomSummary | null;
};

export function SubscriptionAccountControls({
  providerName, activeId, viewedId, options, onView, onActivate, disabled, runningTurns = 0,
  viewedInUse, onReconnect, onSignOut, signOutLabel = 'Sign out',
}: {
  providerName: string;
  activeId?: string;
  viewedId: string;
  options: SubscriptionAccountOption[];
  onView: (id: string) => void;
  onActivate: () => void;
  disabled: boolean;
  runningTurns?: number;
  viewedInUse: boolean;
  onReconnect?: () => void;
  onSignOut: () => void;
  signOutLabel?: string;
}) {
  const active = options.find(option => option.id === activeId);
  const viewed = options.find(option => option.id === viewedId);
  const previewing = activeId !== viewedId;
  return (
    <div className={styles.accountSwitcherRow}>
      <div className={styles.accountSwitcherLead}>
        <span className={styles.accountSwitcherLabel}>{options.length > 1 || previewing ? 'View account' : 'Active account'}</span>
        <SubscriptionAccountSelect
          value={viewedId}
          activeId={activeId}
          options={options}
          ariaLabel={`View ${providerName} account`}
          onChange={onView}
        />
      </div>
      <div className={styles.accountActions}>
        {previewing ? (
          <button type="button" className={styles.primary} disabled={disabled} onClick={onActivate}>
            <ArrowRightLeft size={14} aria-hidden="true" /> Use account
          </button>
        ) : options.length > 1 && (
          <span className={styles.activeBadge}><span className={styles.accountOptionDot} />Active</span>
        )}
        <DropdownMenu.Root key={viewedId} modal={false}>
          <DropdownMenu.Trigger asChild>
            <button type="button" disabled={disabled} className={`${styles.button} ${styles.iconButton}`}
              aria-label={`Options for ${viewed?.label}`}>
              <MoreHorizontal size={15} aria-hidden="true" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content align="end" sideOffset={6} collisionPadding={12} data-settings-select-menu="true"
              className={`${settingsPanelStyles.selectMenuPortal} min-w-44 max-w-[min(320px,calc(100vw-24px))]`}>
              <DropdownMenu.Label className="px-2.5 py-1.5 text-xs text-[var(--settings-muted)]">
                <span className="block truncate">{viewed?.label}</span>
                {viewedInUse && <span className="mt-1 block">Available when this account’s turns finish</span>}
              </DropdownMenu.Label>
              {onReconnect && (
                <DropdownMenu.Item className={menuItem} disabled={disabled || viewedInUse} onSelect={onReconnect}>
                  <RefreshCw size={14} aria-hidden="true" /> Reconnect
                </DropdownMenu.Item>
              )}
              <DropdownMenu.Item className={menuItem} disabled={disabled || viewedInUse} onSelect={onSignOut}>
                <LogOut size={14} aria-hidden="true" /> {signOutLabel}
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      {(previewing || runningTurns > 0) && (
        <div className={styles.accountContext}>
          <span className={styles.bodyText} role="status">
            {previewing && (active ? <><strong>{active.label}</strong> is still active. </> : 'No active account. ')}
            {runningTurns > 0 && (previewing
              ? 'Running turns keep their accounts. Switching applies to new turns.'
              : `${runningTurns} ${runningTurns === 1 ? 'turn is' : 'turns are'} running. You can check limits without switching accounts.`)}
          </span>
          {previewing && active && (
            <button type="button" className={`${styles.button} ${styles.quietButton}`} onClick={() => onView(active.id)}>
              Back to active
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function SubscriptionAccountSelect({
  value,
  activeId,
  options,
  onChange,
  ariaLabel,
  placeholder = 'Select account',
}: {
  value: string;
  activeId?: string;
  options: SubscriptionAccountOption[];
  onChange: (accountId: string) => void;
  ariaLabel: string;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const instanceRef = useRef<object>({});
  const selected = options.find(option => option.id === value) ?? options[0];

  useEffect(() => {
    const closeOtherDropdowns = (event: Event) => {
      const source = (event as CustomEvent<object>).detail;
      if (source !== instanceRef.current) setOpen(false);
    };
    window.addEventListener(SETTINGS_DROPDOWN_OPEN_EVENT, closeOtherDropdowns);
    return () => window.removeEventListener(SETTINGS_DROPDOWN_OPEN_EVENT, closeOtherDropdowns);
  }, []);

  if (!options.length) return null;

  return (
    <div className={styles.accountSelectWrap}>
      <Select.Root
        value={selected?.id ?? value}
        open={open}
        onOpenChange={next => {
          if (next) {
            window.dispatchEvent(new CustomEvent(SETTINGS_DROPDOWN_OPEN_EVENT, { detail: instanceRef.current }));
          }
          setOpen(next);
        }}
        onValueChange={next => {
          if (next && next !== value) onChange(next);
        }}
      >
        <Select.Trigger
          aria-label={selected ? `${ariaLabel}, ${selected.label}${selected.id === activeId ? ', active' : ''}` : ariaLabel}
          className={`eterx-settings-select-trigger ${settingsPanelStyles.selectTrigger} ${styles.accountSelectTrigger}`}
        >
          <span className={styles.accountTriggerContent}>
            <Select.Value placeholder={placeholder}>
              {selected ? (
                <span className={styles.accountTriggerValue}>
                  <IdentityAvatar identity={selected.id} name={selected.avatarName} size={20} />
                  <span className={styles.accountTriggerLabel} title={selected.label}>
                    {selected.label}
                  </span>
                  {selected.plan && (
                    <span className={settingsPanelStyles.selectOptionTag}>{selected.plan}</span>
                  )}
                </span>
              ) : undefined}
            </Select.Value>
          </span>
          <Select.Icon asChild>
            <ChevronDown className={settingsPanelStyles.selectChevron} aria-hidden="true" />
          </Select.Icon>
        </Select.Trigger>
        <Select.Portal>
          <Select.Content
            position="popper"
            side="bottom"
            align="start"
            sideOffset={5}
            collisionPadding={12}
            data-settings-select-menu="true"
            className={`eterx-settings-select-menu ${settingsPanelStyles.selectMenuPortal}`}
            style={{
              minWidth: 'min(max(var(--radix-select-trigger-width), 280px), calc(100vw - 24px))',
              maxWidth: 'min(420px, calc(100vw - 24px))',
              maxHeight: 'min(19rem, var(--radix-select-content-available-height))',
            }}
          >
            <Select.Viewport className={`${settingsPanelStyles.selectViewport} eterx-scrollbar`}>
              {options.map(option => {
                const isSelected = option.id === (selected?.id ?? value);
                return (
                  <Select.Item
                    key={option.id}
                    value={option.id}
                    textValue={option.label}
                    data-active={isSelected}
                    className={`eterx-settings-select-option ${settingsPanelStyles.selectOption} ${styles.accountSelectOption}`}
                  >
                    <IdentityAvatar identity={option.id} name={option.avatarName} size={26} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2">
                        <span className={styles.accountOptionTitle}>
                          {option.id === activeId && (
                            <span className={styles.accountOptionDot} aria-hidden="true" />
                          )}
                          <Select.ItemText>
                            {option.label}
                            <span className="sr-only"> {[option.plan, option.description, option.headroom?.label].filter(Boolean).join(', ')}</span>
                          </Select.ItemText>
                        </span>
                        {option.plan && (
                          <span className={settingsPanelStyles.selectOptionTag}>{option.plan}</span>
                        )}
                      </span>
                      {(option.description || option.headroom) && (
                        <span className={`${settingsPanelStyles.selectDescription} ${styles.accountOptionMeta}`}>
                          {option.description && <span className="min-w-0 truncate">{option.description}</span>}
                          {option.headroom && (
                            <span className={styles.accountOptionHeadroom} data-tone={option.headroom.tone}>
                              {option.headroom.label}
                            </span>
                          )}
                        </span>
                      )}
                    </span>
                    <Select.ItemIndicator className={settingsPanelStyles.selectCheck}>
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    </Select.ItemIndicator>
                  </Select.Item>
                );
              })}
            </Select.Viewport>
          </Select.Content>
        </Select.Portal>
      </Select.Root>
    </div>
  );
}

const OBSERVATION_LABELS: Record<ChatGptObservedUsage['status'], string> = {
  completed: 'Last request completed',
  'plan-limit': 'Plan or app limit reached',
  'rate-limited': 'Request rate limited',
  unavailable: 'Usage check temporarily unavailable',
  ineligible: 'Plan usage unavailable for this account',
};

function CompactQuotaCard({
  window: quotaWindow,
  now,
}: {
  window: ProviderUsageWindow;
  now: number;
}) {
  const used = clampPercent(quotaWindow.usedPercent);
  const left = remainingPercent(used);
  const label = [quotaWindow.modelFamily, quotaWindow.label, quotaWindow.scope].filter(Boolean).join(' · ');
  const pace = paceOf(quotaWindow, now);
  const Trend = pace?.status === 'ahead' ? TrendingUp : pace?.status === 'under' ? TrendingDown : Minus;
  const paceLabel = pace
    ? pace.status === 'ahead'
      ? 'Ahead of pace'
      : pace.status === 'under'
        ? 'Under pace'
        : 'On pace'
    : null;
  const resetsIn = formatResetsIn(quotaWindow.resetsAt, now);
  const resetMeta = formatObservedTime(quotaWindow.resetsAt);
  const severity = left <= 0 ? 'critical' : left <= 20 ? 'low' : 'normal';
  const details = [
    `${left}% left`,
    `${used}% used`,
    left === 0 && 'Limit reached',
    paceLabel,
    pace && `Even pace: ${Math.round(pace.expectedRemainingPercent)}% left`,
    resetsIn,
    resetMeta && `Resets ${resetMeta.label}`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className={styles.usageCard} data-severity={severity} title={details}>
      <div className={styles.usageCardHead}>
        <span className={styles.usageCardTitle}>{label}</span>
        <span className={styles.usageCardStat}>
          <strong>{left}%</strong>
          <span>left</span>
        </span>
      </div>
      <div
        className={styles.usageTrack}
        role="progressbar"
        aria-label={`${label} remaining`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={left}
        aria-valuetext={details}
      >
        <div className={styles.usageFill} style={{ width: `${left}%` }} />
        {pace && pace.expectedRemainingPercent > 0 && pace.expectedRemainingPercent < 100 && (
          <span
            data-settings-shadow="true"
            className={styles.usagePaceTick}
            style={{ left: `${pace.expectedRemainingPercent}%` }}
            aria-hidden="true"
          />
        )}
      </div>
      <div className={styles.usageCardFoot}>
        <span className={styles.usageReset}>
          {resetsIn && resetMeta ? (
            <>
              <RotateCw size={11} aria-hidden="true" />
              <time dateTime={resetMeta.iso} title={`Resets ${resetMeta.label}`}>
                {resetsIn}
              </time>
            </>
          ) : (
            <span>{used}% used</span>
          )}
        </span>
        {paceLabel && (
          <span className={styles.usagePace} data-status={pace?.status}>
            <Trend size={12} strokeWidth={2} aria-hidden="true" />
            <span>{pace?.status === 'ahead' ? 'Ahead' : pace?.status === 'under' ? 'Under' : 'On pace'}</span>
          </span>
        )}
      </div>
    </div>
  );
}

function ResetCreditsBar({ credits, now }: { credits?: ProviderResetCredits; now: number }) {
  if (!credits || credits.availableCount <= 0) return null;
  const expiresIn = credits.nextExpiresAt ? formatResetsIn(credits.nextExpiresAt, now) : null;
  const expiresMeta = formatObservedTime(credits.nextExpiresAt);
  return (
    <div className={styles.usageCredits}>
      <Sparkles size={13} aria-hidden="true" />
      <span>
        <strong>{exactCount(credits.availableCount)}</strong> rate-limit reset{' '}
        {credits.availableCount === 1 ? 'credit' : 'credits'} available
        {expiresIn && expiresMeta && (
          <>
            {' · next '}
            {expiresIn.replace(/^Resets /i, 'expires ')} (
            <time dateTime={expiresMeta.iso}>{expiresMeta.label}</time>)
          </>
        )}
      </span>
    </div>
  );
}

export function SubscriptionUsageLimitsCard({
  provider,
  title = 'Usage limits',
  accountLabel,
  planLabel,
  snapshot,
  loading = false,
  onRefresh,
  usageUrl,
  usageLinkLabel = 'Open usage',
  searchTarget,
  now,
  observedUsage,
  limitObservation,
  lastTurnSummary,
  spendControlReached,
  emptyMessage,
}: {
  provider: string;
  title?: string;
  accountLabel?: string | null;
  planLabel?: string | null;
  snapshot?: ProviderUsageLimitsSnapshot | null;
  loading?: boolean;
  onRefresh?: () => Promise<boolean>;
  usageUrl?: string;
  usageLinkLabel?: string;
  searchTarget?: string;
  now: number;
  observedUsage?: ChatGptObservedUsage | null;
  limitObservation?: ProviderLimitObservation | null;
  lastTurnSummary?: { model: string; input: number | null; output: number | null } | null;
  spendControlReached?: boolean;
  emptyMessage?: string;
}) {
  // Parents key the card by account. A late refresh for one account must
  // never leave a spinner or error on the next account the user views.
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  async function refresh() {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    setRefreshFailed(false);
    try {
      setRefreshFailed(!await onRefresh());
    } catch {
      setRefreshFailed(true);
    } finally {
      setRefreshing(false);
    }
  }
  const sortedWindows = useMemo(
    () => (snapshot?.status === 'ready' ? sortProviderWindows(provider, snapshot.windows) : []),
    [provider, snapshot],
  );
  const checkedAt = snapshot?.checkedAt ?? observedUsage?.observedAt ?? null;
  const checkedMeta = formatObservedTime(checkedAt);
  const checkedClock = formatResetClock(checkedAt, now);

  const activeRetryAt =
    (limitObservation?.retryAt && limitObservation.retryAt > now ? limitObservation.retryAt : null) ??
    (observedUsage?.retryAt && observedUsage.retryAt > now ? observedUsage.retryAt : null);
  const activeRetryMeta = formatObservedTime(activeRetryAt);
  const hasLimitWarning = Boolean(
    activeRetryAt ||
      spendControlReached ||
      (observedUsage && observedUsage.status !== 'completed') ||
      (limitObservation && (!limitObservation.retryAt || limitObservation.retryAt > now)),
  );
  const warningLabel = spendControlReached
    ? 'Spend control reached'
    : limitObservation?.kind === 'plan' || observedUsage?.status === 'plan-limit'
      ? 'Quota reached'
      : limitObservation?.kind === 'request' || observedUsage?.status === 'rate-limited'
        ? 'Rate limited'
        : observedUsage && observedUsage.status !== 'completed'
          ? OBSERVATION_LABELS[observedUsage.status]
          : null;

  const turnCounts = lastTurnSummary
    ? [
        lastTurnSummary.input === null ? '' : `${exactCount(lastTurnSummary.input)} in`,
        lastTurnSummary.output === null ? '' : `${exactCount(lastTurnSummary.output)} out`,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  const subtitleParts = [
    accountLabel || null,
    checkedClock ? `Checked ${checkedClock}` : null,
  ].filter(Boolean);

  return (
    <section
      data-settings-search-target={searchTarget}
      tabIndex={searchTarget ? -1 : undefined}
      className={styles.section}
      aria-label={`${title}${accountLabel ? ` for ${accountLabel}` : ''}`}
    >
      <div className={`${styles.sectionHeader} ${styles.withIcon}`}>
        <span className={styles.sectionIcon}>
          <CircleGauge className="size-4" aria-hidden="true" />
        </span>
        <div className={styles.sectionCopy}>
          <div className={styles.usageTitleRow}>
            <h4 className={styles.sectionTitle}>{title}</h4>
            {planLabel && <span className={styles.usagePlanTag}>{planLabel}</span>}
            {hasLimitWarning && warningLabel && (
              <span className={styles.usageAlertTag}>
                <Clock3 size={11} aria-hidden="true" />
                {warningLabel}
                {activeRetryAt ? ` · ${formatResetsIn(activeRetryAt, now)?.replace(/^Resets in /, 'retry in ') ?? formatResetClock(activeRetryAt, now)}` : ''}
              </span>
            )}
          </div>
          {subtitleParts.length > 0 && (
            <p className={styles.sectionDescription}>
              {subtitleParts.join(' · ')}
              {checkedMeta && <span className="sr-only"> ({checkedMeta.label})</span>}
            </p>
          )}
        </div>
        <div className={styles.usageHeaderActions}>
          {onRefresh && (
            <button
              type="button"
              className={styles.button}
              disabled={refreshing}
              onClick={() => void refresh()}
            >
              <RefreshCw
                size={13}
                aria-hidden="true"
                className={refreshing ? 'animate-spin' : undefined}
              />
              Refresh
            </button>
          )}
          {usageUrl && (
            <a
              href={usageUrl}
              target="_blank"
              rel="noreferrer"
              className={`${styles.button} ${styles.quietButton}`}
            >
              {usageLinkLabel}
              <ArrowUpRight size={13} aria-hidden="true" />
            </a>
          )}
        </div>
      </div>

      {refreshFailed && (
        <p className={`${styles.sectionBody} ${styles.bodyText}`} role="status">
          Couldn’t refresh limits for this account. Try again later.
        </p>
      )}
      {loading && sortedWindows.length === 0 ? (
        <div className={styles.usageGrid} aria-busy="true" aria-label="Loading usage limits">
          {[0, 1].map(item => (
            <div key={item} className={styles.usageSkeletonCard}>
              <div className={styles.usageSkeletonRow}>
                <span className={styles.usageSkeletonBar} style={{ width: '44%' }} />
                <span className={styles.usageSkeletonBar} style={{ width: '22%' }} />
              </div>
              <span className={styles.usageSkeletonTrack} />
              <span className={styles.usageSkeletonBar} style={{ width: '38%', height: 9 }} />
            </div>
          ))}
        </div>
      ) : sortedWindows.length > 0 ? (
        <>
          <div className={styles.usageGrid} data-provider={provider}>
            {sortedWindows.map(window => (
              <CompactQuotaCard key={window.id} window={window} now={now} />
            ))}
          </div>
          <ResetCreditsBar credits={snapshot?.resetCredits} now={now} />
        </>
      ) : observedUsage ? (
        <div className={styles.statusRow} role="status">
          <span
            className={styles.usageStatusBadge}
            data-tone={observedUsage.status === 'completed' && !activeRetryAt ? 'positive' : 'warning'}
          >
            <span className={styles.usageStatusDot} aria-hidden="true" />
            {OBSERVATION_LABELS[observedUsage.status]}
          </span>
          <span className={styles.bodyText}>
            {activeRetryMeta
              ? `Retry after ${activeRetryMeta.label}`
              : emptyMessage || 'Live window percentages appear after a matching session or header.'}
          </span>
        </div>
      ) : lastTurnSummary ? (
        <div className={styles.statusRow}>
          <span className={styles.bodyText}>
            Last turn: <strong className="font-medium text-[var(--settings-text)]">{modelLabel(lastTurnSummary.model)}</strong>
            {turnCounts ? ` · ${turnCounts} tokens` : ''}
          </span>
          {emptyMessage && <span className={styles.bodyText}>{emptyMessage}</span>}
        </div>
      ) : (
        <div className={styles.statusRow}>
          <p className={styles.bodyText} role="status">
            {snapshot?.status === 'unavailable'
              ? snapshot.unavailable?.message || 'Usage limits are temporarily unavailable.'
              : emptyMessage || 'Usage limits will appear once reported by the provider.'}
          </p>
        </div>
      )}
    </section>
  );
}
