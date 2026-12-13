import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Clock3, RefreshCw, Sparkles } from 'lucide-react';
import {
  getDesktopSubscription,
  useChatGptSubscription,
  type ChatGptAccount,
  type ChatGptObservedUsage,
} from '../../lib/chatgpt-subscription-client';
import { requestAntigravity, useAntigravity } from '../../lib/antigravity-client';
import { requestNativeProvider, useNativeProviders } from '../../lib/native-provider-client';
import {
  NATIVE_PROVIDER_INFO,
  NATIVE_PROVIDERS,
  type NativeProvider,
  type NativeProviderAccount,
} from '../../lib/native-provider-contract';
import type { AntigravityAccount } from '../../lib/antigravity-contract';
import type { SubscriptionProvider } from '../../lib/agent/model-selector-store';
import type { CodexCliUsageSnapshot } from '../../lib/usage/codex-limits';
import {
  clampPercent,
  formatResetClock,
  formatResetsIn,
  paceOf,
  poolProviderWindows,
  remainingPercent,
  sortProviderWindows,
  type ProviderResetCredits,
  type ProviderUsageLimitsSnapshot,
  type ProviderUsageWindow,
} from '../../lib/usage/provider-limits';
import { ProviderIconAsset } from '../ui/provider-icon';
import { exactCount, modelLabel } from './usage-format';
import styles from './usage-dashboard.module.css';

const manageUsageUrl = 'https://chatgpt.com/settings/usage';
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

type QuotaDisplayMode = 'remaining' | 'used';

interface RemoteLimitsPayload {
  updatedAt: number;
  codex: CodexCliUsageSnapshot | null;
  antigravity: {
    activeAccountId: string | null;
    version: string | null;
    accounts: AntigravityAccount[];
  } | null;
}

const observationLabels: Record<ChatGptObservedUsage['status'], string> = {
  completed: 'Last request completed',
  'plan-limit': 'Plan or app limit reached',
  'rate-limited': 'Last request rate limited',
  unavailable: 'Usage status temporarily unavailable',
  ineligible: 'Plan unavailable for this account',
};

const connectionLabels: Record<ChatGptAccount['status'], string> = {
  connected: 'No request observed yet',
  disconnected: 'Signed out',
  'consent-required': 'Plan permission needed',
  pending: 'Sign-in incomplete',
};

function observedTime(time: number | null | undefined) {
  if (!time || !Number.isFinite(time) || Math.abs(time) > 8.64e15) return null;
  return { iso: new Date(time).toISOString(), label: timestamp.format(time) };
}

function clientMatchesCodexAccount(
  account: Pick<ChatGptAccount, 'id' | 'email'>,
  cli: Pick<CodexCliUsageSnapshot, 'accountId' | 'email'> | null | undefined,
  totalConnectedAccounts: number,
): boolean {
  if (!cli || (!cli.accountId && !cli.email)) return false;
  const acctId = String(account.id ?? '').trim();
  const suffix = acctId.includes(':') ? acctId.split(':').pop()?.trim() : '';
  if (cli.accountId && suffix) return suffix === cli.accountId.trim();
  const acctEmail = String(account.email ?? '').trim().toLowerCase();
  const cliEmail = String(cli.email ?? '').trim().toLowerCase();
  if (acctEmail && cliEmail) return acctEmail === cliEmail;
  return !acctEmail && !cliEmail && totalConnectedAccounts === 1;
}

export function QuotaWindowRow({
  window,
  mode,
  now,
  showFamilyBadge = false,
}: {
  window: ProviderUsageWindow;
  mode: QuotaDisplayMode;
  now: number;
  showFamilyBadge?: boolean;
}) {
  const used = clampPercent(window.usedPercent);
  const left = remainingPercent(used);
  const pace = paceOf(window, now);
  const resetsIn = formatResetsIn(window.resetsAt, now);
  const resetClock = formatResetClock(window.resetsAt, now);
  const resetMeta = observedTime(window.resetsAt);
  const exhausted = left <= 0;
  const barPercent = mode === 'remaining' ? left : used;
  const markerLeft = pace
    ? mode === 'remaining'
      ? pace.expectedRemainingPercent
      : pace.expectedUsedPercent
    : null;

  const tone: 'positive' | 'warning' | 'neutral' =
    exhausted || left <= 15 || pace?.status === 'ahead'
      ? 'warning'
      : 'positive';
  const fillTone = exhausted ? 'empty' : tone === 'warning' ? 'warning' : 'positive';

  const paceLabel = exhausted
    ? 'Limit reached'
    : pace?.status === 'ahead'
      ? 'Ahead of pace'
      : pace?.status === 'under'
        ? 'Under pace'
        : pace?.status === 'on'
          ? 'On pace'
          : null;

  return (
    <div className={styles.quotaRow}>
      <div className={styles.quotaRowHead}>
        <div className={styles.quotaLabelGroup}>
          <strong>{window.label}</strong>
          {showFamilyBadge && window.modelFamily && (
            <span className={styles.limitPill}>{window.modelFamily}</span>
          )}
          {window.scope && <span className={styles.limitPill}>{window.scope}</span>}
        </div>
        <div className={styles.quotaStats}>
          {paceLabel && (
            <span
              className={styles.limitPill}
              data-tone={exhausted || pace?.status === 'ahead' ? 'warning' : pace?.status === 'under' ? 'positive' : undefined}
              title={
                pace
                  ? `Cycle target: ~${Math.round(mode === 'remaining' ? pace.expectedRemainingPercent : pace.expectedUsedPercent)}% ${mode}`
                  : undefined
              }
            >
              {paceLabel}
            </span>
          )}
          <span className={styles.quotaPrimaryStat} data-tone={tone}>
            {mode === 'remaining' ? `${left}% left` : `${used}% used`}
          </span>
          <span className={styles.note}>
            {mode === 'remaining' ? `${used}% used` : `${left}% left`}
          </span>
        </div>
      </div>

      <div
        className={styles.quotaTrack}
        role="progressbar"
        aria-label={`${window.modelFamily ? `${window.modelFamily} ` : ''}${window.label} ${mode}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(barPercent)}
      >
        <div
          className={styles.quotaFill}
          data-tone={fillTone}
          style={{ width: `${Math.max(0, Math.min(100, barPercent))}%` }}
        />
        {markerLeft !== null && markerLeft > 0 && markerLeft < 100 && (
          <span
            className={styles.quotaPaceTick}
            style={{ left: `${markerLeft}%` }}
            title={`Even pace target: ${Math.round(markerLeft)}% ${mode}`}
          />
        )}
      </div>

      {(resetsIn || resetClock) && (
        <div className={styles.quotaMeta}>
          <span className={styles.quotaCountdown}>
            <Clock3 size={11} aria-hidden="true" />
            <span>{resetsIn ?? 'Reset scheduled'}</span>
          </span>
          {resetClock && resetMeta && (
            <time dateTime={resetMeta.iso}>Resets {resetClock}</time>
          )}
        </div>
      )}
    </div>
  );
}

export function PooledSummaryStrip({
  provider,
  accounts,
  mode,
  now,
}: {
  provider: string;
  accounts: ReadonlyArray<{ id: string; limits?: ProviderUsageLimitsSnapshot | null }>;
  mode: QuotaDisplayMode;
  now: number;
}) {
  const pooled = useMemo(() => poolProviderWindows(provider, accounts), [provider, accounts]);
  if (pooled.length === 0) return null;

  return (
    <div className={styles.pooledStrip} aria-label="Pooled account allowance">
      {pooled.map(item => {
        const value = mode === 'remaining' ? item.averageRemainingPercent : item.averageUsedPercent;
        const resetsIn = formatResetsIn(item.earliestResetAt, now);
        return (
          <div key={item.key} className={styles.pooledCard}>
            <div className={styles.pooledCardHead}>
              <strong>
                {item.modelFamily ? `${item.modelFamily} · ` : ''}
                {item.label} pool
              </strong>
              <span>{item.accountCount} accounts</span>
            </div>
            <div className={styles.pooledCardValue}>
              <strong>
                {Math.round(value)}% {mode === 'remaining' ? 'avg left' : 'avg used'}
              </strong>
              <span className={styles.note}>
                Best {Math.round(item.bestRemainingPercent)}% left
                {item.exhaustedCount > 0 ? ` · ${item.exhaustedCount} exhausted` : ''}
              </span>
            </div>
            {resetsIn && <span className={styles.note}>Earliest cycle: {resetsIn.toLowerCase()}</span>}
          </div>
        );
      })}
    </div>
  );
}

export function ResetCreditsNotice({ credits, now }: { credits?: ProviderResetCredits; now: number }) {
  if (!credits || credits.availableCount <= 0) return null;
  const expiresLabel = credits.nextExpiresAt ? formatResetsIn(credits.nextExpiresAt, now) : null;
  const expiresMeta = observedTime(credits.nextExpiresAt);
  return (
    <div className={styles.creditNotice}>
      <Sparkles size={14} aria-hidden="true" />
      <span>
        <strong>{exactCount(credits.availableCount)}</strong> rate-limit reset{' '}
        {credits.availableCount === 1 ? 'credit' : 'credits'} available
        {expiresLabel && expiresMeta && (
          <>
            {' · '}next {expiresLabel.replace(/^Resets /i, 'expires ')} (
            <time dateTime={expiresMeta.iso}>{expiresMeta.label}</time>)
          </>
        )}
      </span>
    </div>
  );
}

export function GroupedQuotaWindows({
  provider,
  snapshot,
  mode,
  now,
}: {
  provider: string;
  snapshot: ProviderUsageLimitsSnapshot;
  mode: QuotaDisplayMode;
  now: number;
}) {
  const sorted = useMemo(
    () => sortProviderWindows(provider, snapshot.windows),
    [provider, snapshot.windows],
  );

  if (provider === 'antigravity') {
    const groups: Array<{ family: string; windows: ProviderUsageWindow[] }> = [];
    for (const window of sorted) {
      const family = window.modelFamily || 'Quota';
      const existing = groups.find(group => group.family === family);
      if (existing) existing.windows.push(window);
      else groups.push({ family, windows: [window] });
    }
    return (
      <div className={styles.windowGrid}>
        {groups.map(group => (
          <div key={group.family} className={styles.familySection}>
            <div className={styles.familyTitle}>
              <span>{group.family} models</span>
              <span>{group.windows.length === 1 ? '1 window' : `${group.windows.length} windows`}</span>
            </div>
            {group.windows.map(window => (
              <QuotaWindowRow key={window.id} window={window} mode={mode} now={now} />
            ))}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className={styles.windowGrid}>
      {sorted.map(window => (
        <QuotaWindowRow key={window.id} window={window} mode={mode} now={now} />
      ))}
    </div>
  );
}

function AntigravityAccountUsage({
  account,
  active,
  mode,
  now,
  refreshing,
  onRefresh,
}: {
  account: AntigravityAccount;
  active: boolean;
  mode: QuotaDisplayMode;
  now: number;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const turn = account.lastTurn;
  const turnTime = observedTime(turn?.completedAt);
  const counts = turn
    ? [
        turn.inputTokens === null ? '' : `${exactCount(turn.inputTokens)} input`,
        turn.outputTokens === null ? '' : `${exactCount(turn.outputTokens)} output`,
      ].filter(Boolean)
    : [];
  const limits = account.limits;
  const activeLimit = account.limit && (!account.limit.retryAt || account.limit.retryAt > now)
    ? account.limit
    : null;
  const limitRetry = observedTime(activeLimit?.retryAt ?? undefined);
  const checkedMeta = observedTime(limits?.checkedAt);

  return (
    <div className={styles.accountSubCard}>
      <div className={styles.accountSubHead}>
        <div className={styles.accountMetaStack}>
          <div className={styles.limitAccount}>
            <strong>{account.label}</strong>
            {active && <small className={styles.limitCurrent}>Current</small>}
            {account.runningTurns > 0 && (
              <span className={styles.limitPill} data-tone="positive">
                {account.runningTurns === 1 ? '1 turn active' : `${account.runningTurns} turns active`}
              </span>
            )}
            {activeLimit && (
              <span className={styles.limitPill} data-tone="warning">
                {activeLimit.kind === 'plan' ? 'Quota reached' : 'Rate limited'}
                {limitRetry ? ` · until ${formatResetClock(activeLimit.retryAt, now)}` : ''}
              </span>
            )}
          </div>
          <span className={styles.note}>
            {turn
              ? `${modelLabel(turn.model)}${counts.length ? ` · ${counts.join(' · ')} tokens` : ' · No token counts'}`
              : 'No recent turns'}
            {turnTime && (
              <>
                {' · '}
                <time dateTime={turnTime.iso}>{turnTime.label}</time>
              </>
            )}
            {checkedMeta && (
              <>
                {' · Limits checked '}
                <time dateTime={checkedMeta.iso}>{formatResetClock(limits?.checkedAt, now) ?? checkedMeta.label}</time>
              </>
            )}
          </span>
        </div>

        <button type="button" className={styles.actionButton} disabled={refreshing} onClick={onRefresh}>
          <RefreshCw size={13} aria-hidden="true" className={refreshing ? styles.spinning : undefined} />
          Refresh limits
        </button>
      </div>

      {limits?.status === 'ready' && limits.windows.length > 0 ? (
        <GroupedQuotaWindows provider="antigravity" snapshot={limits} mode={mode} now={now} />
      ) : limits?.status === 'unavailable' ? (
        <p className={styles.limitEmpty} role="status">
          {limits.unavailable?.message || 'Antigravity quota limits are temporarily unavailable.'}
        </p>
      ) : (
        <p className={styles.limitEmpty}>Loading Antigravity quota windows…</p>
      )}
    </div>
  );
}

export function connectedAntigravityAccounts(
  desktop: RemoteLimitsPayload['antigravity'],
  remote: RemoteLimitsPayload['antigravity'],
) {
  // The desktop connection owns sign-in state. A slower usage response can only
  // contribute a newer reading for the same connected profile.
  const source = desktop ?? remote;
  if (!source?.version) return [];
  return source.accounts.filter(account => account.connected).map(account => {
    const limits = remote?.accounts.find(candidate => candidate.connected && candidate.id === account.id)?.limits;
    return limits && (!account.limits || limits.checkedAt > account.limits.checkedAt)
      ? { ...account, limits }
      : account;
  }).sort((a, b) => Number(b.id === source.activeAccountId) - Number(a.id === source.activeAccountId));
}

function AntigravityLimits({
  accounts,
  activeAccountId,
  mode,
  now,
  refreshing,
  onRefreshAll,
  onManage,
}: {
  accounts: AntigravityAccount[];
  activeAccountId: string | null;
  mode: QuotaDisplayMode;
  now: number;
  refreshing: boolean;
  onRefreshAll: () => void;
  onManage: () => void;
}) {
  const [accountRefreshing, setAccountRefreshing] = useState<string | null>(null);

  return (
    <section className={styles.limitPanel} aria-label="Antigravity account limits">
      <div className={styles.limitHead}>
        <div className={styles.limitIdentity}>
          <div className={styles.limitProviderIcon}>
            <ProviderIconAsset provider="antigravity" />
          </div>
          <div>
            <h2>Antigravity</h2>
            <p className={styles.note}>Gemini and third-party model allowances, pace, and reset countdowns</p>
          </div>
        </div>
        <div className={styles.limitHeadActions}>
          {accounts.length > 0 && (
            <button
              type="button"
              className={styles.actionButton}
              disabled={refreshing}
              onClick={onRefreshAll}
            >
              <RefreshCw size={13} aria-hidden="true" className={refreshing ? styles.spinning : undefined} />
              Refresh
            </button>
          )}
          <button type="button" className={styles.actionButton} onClick={onManage}>
            {accounts.length ? 'Manage accounts' : 'Connect Antigravity'}
          </button>
        </div>
      </div>

      {!accounts.length ? (
        <p className={styles.limitEmpty}>Sign in with Google to view Antigravity quota windows in EterX.</p>
      ) : (
        <>
          <PooledSummaryStrip provider="antigravity" accounts={accounts} mode={mode} now={now} />
          {accounts.map(account => (
            <AntigravityAccountUsage
              key={account.id}
              account={account}
              active={account.id === activeAccountId}
              mode={mode}
              now={now}
              refreshing={refreshing || accountRefreshing === account.id}
              onRefresh={() => {
                setAccountRefreshing(account.id);
                void requestAntigravity('refresh-usage', { accountId: account.id })
                  .catch(() => null)
                  .then(result => { if (!result) onRefreshAll(); })
                  .finally(() => setAccountRefreshing(current => (current === account.id ? null : current)));
              }}
            />
          ))}
        </>
      )}
    </section>
  );
}

function nativeAccountToSnapshot(account: NativeProviderAccount): ProviderUsageLimitsSnapshot | null {
  if (!account.limits?.length) return null;
  const windows: ProviderUsageWindow[] = account.limits.map((window, index) => ({
    id: window.id || `${window.label.toLowerCase().replace(/\s+/g, '-')}:${index}`,
    kind: window.kind ?? (/five|5\s*h/i.test(window.label) ? 'session' : /week|7\s*d/i.test(window.label) ? 'weekly' : 'monthly'),
    label: window.label,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt ?? null,
    windowDurationMins:
      window.windowDurationMins ??
      (/five|5\s*h/i.test(window.label) ? 300 : /week|7\s*d/i.test(window.label) ? 10080 : null),
    ...(window.modelFamily ? { modelFamily: window.modelFamily } : {}),
  }));
  return {
    status: 'ready',
    checkedAt: account.limitsUpdatedAt ?? Date.now(),
    windows,
  };
}

function NativeProviderLimits({
  provider,
  mode,
  now,
  onManage,
}: {
  provider: NativeProvider;
  mode: QuotaDisplayMode;
  now: number;
  onManage: () => void;
}) {
  const state = useNativeProviders()?.providers[provider];
  const meta = NATIVE_PROVIDER_INFO[provider];
  const accounts = useMemo(
    () => state?.accounts.filter(account => account.connected) ?? [],
    [state?.accounts],
  );
  const [error, setError] = useState('');
  const [refreshingId, setRefreshingId] = useState<string | null>(null);

  const pooledInput = useMemo(
    () => accounts.map(account => ({ id: account.id, limits: nativeAccountToSnapshot(account) })),
    [accounts],
  );

  return (
    <section className={styles.limitPanel} aria-label={`${meta.name} usage`}>
      <div className={styles.limitHead}>
        <div className={styles.limitIdentity}>
          <div className={styles.limitProviderIcon}>
            <ProviderIconAsset provider={provider} />
          </div>
          <div>
            <h2>{meta.name}</h2>
            <p className={styles.note}>Account allowances, turn activity, and rate limits</p>
          </div>
        </div>
        <div className={styles.limitHeadActions}>
          {accounts.length > 0 && (
            <a className={styles.actionButton} href={meta.usageUrl} target="_blank" rel="noreferrer">
              {provider === 'grok-build' ? 'Open Grok' : 'Open usage'}
              <ArrowUpRight size={13} aria-hidden="true" />
            </a>
          )}
          <button type="button" className={styles.actionButton} onClick={onManage}>
            {accounts.length ? 'Manage accounts' : `Connect ${meta.name}`}
          </button>
        </div>
      </div>

      {!accounts.length && (
        <p className={styles.limitEmpty}>Connect an account in Subscription settings to see its usage.</p>
      )}

      {accounts.length > 1 && <PooledSummaryStrip provider={provider} accounts={pooledInput} mode={mode} now={now} />}

      {accounts.map(account => {
        const last = account.lastTurn;
        const retry = observedTime(account.limit?.retryAt);
        const counts = last
          ? [
              last.input === null ? '' : `${exactCount(last.input)} input`,
              last.output === null ? '' : `${exactCount(last.output)} output`,
            ]
              .filter(Boolean)
              .join(' · ')
          : '';
        const snapshot = nativeAccountToSnapshot(account);

        return (
          <div key={account.id} className={styles.accountSubCard}>
            <div className={styles.accountSubHead}>
              <div className={styles.accountMetaStack}>
                <div className={styles.limitAccount}>
                  <strong>{account.label}</strong>
                  {account.id === state?.activeAccountId && <small className={styles.limitCurrent}>Current</small>}
                  {account.runningTurns > 0 && (
                    <span className={styles.limitPill} data-tone="positive">
                      {account.runningTurns === 1 ? 'Turn active' : `${account.runningTurns} turns active`}
                    </span>
                  )}
                  {account.limit && (
                    <span className={styles.limitPill} data-tone="warning">
                      {account.limit.kind === 'plan' ? 'Plan limit reported' : 'Request limit reported'}
                      {retry && (
                        <>
                          {' · '}
                          <time dateTime={retry.iso}>{retry.label}</time>
                        </>
                      )}
                    </span>
                  )}
                </div>
                <span className={styles.note}>
                  {last
                    ? `${modelLabel(last.model)} · ${counts ? `${counts} tokens` : 'No token counts reported'}`
                    : 'No recent turns'}
                </span>
              </div>

              {provider === 'claude-code' && (
                <button
                  type="button"
                  className={styles.actionButton}
                  disabled={Boolean(state?.activity) || refreshingId === account.id}
                  onClick={() => {
                    setError('');
                    setRefreshingId(account.id);
                    void requestNativeProvider({ provider, action: 'refresh', accountId: account.id })
                      .catch(() => setError('Could not refresh Claude Code plan limits.'))
                      .finally(() => setRefreshingId(current => (current === account.id ? null : current)));
                  }}
                >
                  <RefreshCw size={13} aria-hidden="true" className={refreshingId === account.id ? styles.spinning : undefined} />
                  Refresh limits
                </button>
              )}
            </div>

            {snapshot ? (
              <GroupedQuotaWindows provider={provider} snapshot={snapshot} mode={mode} now={now} />
            ) : (
              <p className={styles.limitEmpty}>
                {provider === 'claude-code'
                  ? 'Run a turn or click Refresh limits to populate plan windows.'
                  : 'Detailed quota windows are managed in your provider dashboard.'}
              </p>
            )}
          </div>
        );
      })}

      {(error || state?.error) && (
        <p className={styles.limitEmpty} role="status">
          {error || state?.error}
        </p>
      )}
    </section>
  );
}

export function UsageLimits({ onManageSubscription }: { onManageSubscription: (provider: SubscriptionProvider) => void }) {
  const state = useChatGptSubscription();
  const antigravity = useAntigravity();
  const nativeProviders = useNativeProviders();
  const desktop = getDesktopSubscription();
  const [now, setNow] = useState(Date.now);
  const [mode, setMode] = useState<QuotaDisplayMode>('remaining');
  const [remote, setRemote] = useState<RemoteLimitsPayload | null>(null);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const antigravityAccounts = useMemo(
    () => connectedAntigravityAccounts(antigravity, remote?.antigravity ?? null),
    [antigravity, remote?.antigravity],
  );

  const loadRemoteLimits = useCallback(async (force = false) => {
    try {
      const response = await fetch(force ? '/api/usage/limits?force=1' : '/api/usage/limits', {
        method: force ? 'POST' : 'GET',
        cache: 'no-store',
      });
      if (!response.ok) return;
      const data = (await response.json()) as RemoteLimitsPayload;
      setRemote(previous => previous && previous.updatedAt > data.updatedAt ? previous : data);
      setNow(Date.now());
    } catch {
      // Keep last known local state on transient read failure.
    }
  }, []);

  useEffect(() => {
    void loadRemoteLimits(false);
  }, [loadRemoteLimits, antigravity?.usageRevision, nativeProviders?.usageRevision, state?.usage?.observedAt]);

  const accounts = useMemo(
    () =>
      [...(state?.accounts ?? [])].sort(
        (a, b) => Number(b.id === state?.activeAccountId) - Number(a.id === state?.activeAccountId),
      ),
    [state?.accounts, state?.activeAccountId],
  );
  const connectedAccounts = accounts.filter(account => account.status === 'connected');
  const connectedCount = connectedAccounts.length;

  const rows = useMemo(() => {
    const cli = remote?.codex;
    return accounts.map(account => {
      const active = account.id === state?.activeAccountId;
      const usage = account.status === 'connected' ? account.usage ?? (active ? state?.usage : null) : null;
      const matchedCli =
        account.status === 'connected' && clientMatchesCodexAccount(account, cli, connectedCount)
          ? cli
          : null;
      const headerSnapshot: ProviderUsageLimitsSnapshot | null =
        usage?.windows && usage.windows.length > 0
          ? {
              status: 'ready',
              checkedAt: usage.observedAt,
              windows: sortProviderWindows('codex', usage.windows),
              ...(usage.planLabel ? { planLabel: usage.planLabel } : {}),
            }
          : null;
      const limitsSnapshot =
        matchedCli?.limits.status === 'ready'
          ? matchedCli.limits
          : headerSnapshot ?? matchedCli?.limits ?? null;

      return {
        account,
        active,
        usage,
        planLabel: matchedCli?.planLabel ?? usage?.planLabel ?? headerSnapshot?.planLabel,
        limitsSnapshot,
      };
    });
  }, [accounts, connectedCount, remote?.codex, state?.activeAccountId, state?.usage]);

  const showStandaloneCliRow = useMemo(() => {
    const cli = remote?.codex;
    if (!cli || cli.limits.status !== 'ready') return false;
    return !rows.some(
      row => row.account.status === 'connected' && clientMatchesCodexAccount(row.account, cli, connectedCount),
    );
  }, [connectedCount, remote?.codex, rows]);

  const nextTickAt = useMemo(() => {
    const timestamps: number[] = [];
    for (const row of rows) {
      if (row.usage?.retryAt && row.usage.retryAt > now) timestamps.push(row.usage.retryAt);
      for (const window of row.limitsSnapshot?.windows ?? []) {
        if (window.resetsAt && window.resetsAt > now) timestamps.push(window.resetsAt);
      }
    }
    for (const account of antigravityAccounts) {
      if (account.limit?.retryAt && account.limit.retryAt > now) timestamps.push(account.limit.retryAt);
      for (const window of account.limits?.windows ?? []) {
        if (window.resetsAt && window.resetsAt > now) timestamps.push(window.resetsAt);
      }
    }
    return timestamps.length ? Math.min(...timestamps) : Infinity;
  }, [antigravityAccounts, now, rows]);

  useEffect(() => {
    const hasResetCountdown = Number.isFinite(nextTickAt);
    const delayMs = hasResetCountdown
      ? Math.min(30_000, Math.max(1_000, nextTickAt - Date.now() + 150))
      : 60_000;
    const timeout = window.setTimeout(() => {
      const time = Date.now();
      setNow(time);
      if (time >= nextTickAt) void loadRemoteLimits(true);
    }, delayMs);
    return () => window.clearTimeout(timeout);
  }, [loadRemoteLimits, nextTickAt, now]);

  const handleRefreshAll = useCallback(async () => {
    if (refreshingAll) return;
    setRefreshingAll(true);
    try {
      await loadRemoteLimits(true);
    } finally {
      setRefreshingAll(false);
    }
  }, [loadRemoteLimits, refreshingAll]);

  const openAiPooledInput = useMemo(
    () => [
      ...rows.map(row => ({ id: row.account.id, limits: row.limitsSnapshot })),
      ...(showStandaloneCliRow && remote?.codex ? [{ id: 'cli', limits: remote.codex.limits }] : []),
    ],
    [remote?.codex, rows, showStandaloneCliRow],
  );

  const activeAlertCount = useMemo(() => {
    let count = 0;
    for (const row of rows) {
      const retry = row.usage?.retryAt && row.usage.retryAt > now;
      if (retry || (row.usage && row.usage.status !== 'completed')) count++;
    }
    for (const account of antigravityAccounts) {
      if (account.connected && (account.limit?.retryAt ?? 0) > now) count++;
    }
    return count;
  }, [antigravityAccounts, now, rows]);

  const updatedMeta = observedTime(remote?.updatedAt);

  return (
    <div className={styles.limits}>
      <div className={styles.limitToolbar}>
        <div className={styles.limitToolbarStats}>
          <span className={styles.limitPill}>
            {exactCount(connectedCount + antigravityAccounts.length)} active accounts
          </span>
          {activeAlertCount > 0 && (
            <span className={styles.limitPill} data-tone="warning">
              {exactCount(activeAlertCount)} active limit {activeAlertCount === 1 ? 'notice' : 'notices'}
            </span>
          )}
          {updatedMeta && (
            <span>
              Checked <time dateTime={updatedMeta.iso}>{formatResetClock(remote?.updatedAt, now) ?? updatedMeta.label}</time>
            </span>
          )}
        </div>
        <div className={styles.limitToolbarActions}>
          <div className={styles.segments} role="group" aria-label="Quota display format">
            <button
              type="button"
              aria-pressed={mode === 'remaining'}
              onClick={() => setMode('remaining')}
            >
              Remaining
            </button>
            <button
              type="button"
              aria-pressed={mode === 'used'}
              onClick={() => setMode('used')}
            >
              Used
            </button>
          </div>
          <button
            type="button"
            className={styles.actionButton}
            disabled={refreshingAll}
            onClick={() => void handleRefreshAll()}
          >
            <RefreshCw size={13} aria-hidden="true" className={refreshingAll ? styles.spinning : undefined} />
            Refresh limits
          </button>
        </div>
      </div>

      <section className={styles.limitPanel} aria-label="ChatGPT subscription limits">
        <div className={styles.limitHead}>
          <div className={styles.limitIdentity}>
            <div className={styles.limitProviderIcon}>
              <ProviderIconAsset provider="codex" />
            </div>
            <div>
              <h2>ChatGPT subscription</h2>
              <p className={styles.note}>Session windows, weekly allowance, reset credits, and account health</p>
            </div>
          </div>
          <div className={styles.limitHeadActions}>
            <a href={manageUsageUrl} target="_blank" rel="noreferrer" className={styles.actionButton}>
              ChatGPT usage
              <ArrowUpRight size={14} aria-hidden="true" />
            </a>
            <button type="button" className={styles.actionButton} onClick={() => onManageSubscription('codex')}>
              {accounts.length ? 'Manage accounts' : 'Connect account'}
            </button>
          </div>
        </div>

        {desktop && !state && !showStandaloneCliRow ? (
          <p role="status" className={styles.limitEmpty}>
            Reading subscription connections…
          </p>
        ) : !rows.length && !showStandaloneCliRow ? (
          <p className={styles.limitEmpty}>
            {!state?.available
              ? 'Subscription status is available through the EterX desktop connection.'
              : 'Connect a ChatGPT account in Subscription settings to view plan status and remaining allowance.'}
          </p>
        ) : (
          <>
            <PooledSummaryStrip provider="codex" accounts={openAiPooledInput} mode={mode} now={now} />
            {rows.map(({ account, active, usage, planLabel, limitsSnapshot }) => {
              const lastSeen = observedTime(usage?.observedAt);
              const retry = usage?.retryAt && usage.retryAt > now ? observedTime(usage.retryAt) : null;
              const tone =
                usage?.status === 'completed' && !retry
                  ? 'positive'
                  : retry || (usage && usage.status !== 'completed')
                    ? 'warning'
                    : 'neutral';

              return (
                <div key={account.id} className={styles.accountSubCard}>
                  <div className={styles.accountSubHead}>
                    <div className={styles.accountMetaStack}>
                      <div className={styles.limitAccount}>
                        <strong>{account.label}</strong>
                        {active && account.status === 'connected' && (
                          <small className={styles.limitCurrent}>Current</small>
                        )}
                        {planLabel && (
                          <span className={styles.limitPill} data-tone="sub">
                            {planLabel}
                          </span>
                        )}
                        <span className={styles.limitStatus} data-tone={tone}>
                          <i className={styles.rowDot} aria-hidden="true" />
                          {usage ? observationLabels[usage.status] : connectionLabels[account.status]}
                        </span>
                      </div>
                      <span className={styles.note}>
                        {account.email || 'Connected ChatGPT profile'}
                        {lastSeen && (
                          <>
                            {' · '}
                            <time dateTime={lastSeen.iso}>{lastSeen.label}</time>
                          </>
                        )}
                      </span>
                    </div>

                    {retry && (
                      <div className={styles.limitRetry}>
                        <Clock3 size={13} aria-hidden="true" />
                        <span>
                          Retry {formatResetsIn(usage?.retryAt, now)?.toLowerCase() ?? 'at '} (
                          <time dateTime={retry.iso}>{retry.label}</time>)
                        </span>
                      </div>
                    )}
                  </div>

                  {limitsSnapshot?.status === 'ready' && limitsSnapshot.windows.length > 0 ? (
                    <>
                      <GroupedQuotaWindows provider="codex" snapshot={limitsSnapshot} mode={mode} now={now} />
                      <ResetCreditsNotice credits={limitsSnapshot.resetCredits} now={now} />
                    </>
                  ) : account.status === 'connected' ? (
                    <p className={styles.limitEmpty}>
                      Live session percentages appear when a matching local CLI session or response header is present. Check ChatGPT usage for the full breakdown.
                    </p>
                  ) : null}
                </div>
              );
            })}

            {showStandaloneCliRow && remote?.codex && (
              <div className={styles.accountSubCard}>
                <div className={styles.accountSubHead}>
                  <div className={styles.accountMetaStack}>
                    <div className={styles.limitAccount}>
                      <strong>Local OpenAI CLI</strong>
                      {remote.codex.planLabel && (
                        <span className={styles.limitPill} data-tone="sub">
                          {remote.codex.planLabel}
                        </span>
                      )}
                      {remote.codex.spendControlReached && (
                        <span className={styles.limitPill} data-tone="warning">
                          Spend control reached
                        </span>
                      )}
                    </div>
                    <span className={styles.note}>
                      {remote.codex.email || 'Signed in locally'} · Source: {remote.codex.source}
                    </span>
                  </div>
                </div>
                <GroupedQuotaWindows
                  provider="codex"
                  snapshot={remote.codex.limits}
                  mode={mode}
                  now={now}
                />
                <ResetCreditsNotice credits={remote.codex.limits.resetCredits} now={now} />
              </div>
            )}
          </>
        )}
      </section>

      <AntigravityLimits
        accounts={antigravityAccounts}
        activeAccountId={(antigravity ?? remote?.antigravity)?.activeAccountId ?? null}
        mode={mode}
        now={now}
        refreshing={refreshingAll}
        onRefreshAll={() => void handleRefreshAll()}
        onManage={() => onManageSubscription('antigravity')}
      />

      {NATIVE_PROVIDERS.map(provider => (
        <NativeProviderLimits
          key={provider}
          provider={provider}
          mode={mode}
          now={now}
          onManage={() => onManageSubscription(provider)}
        />
      ))}
    </div>
  );
}
