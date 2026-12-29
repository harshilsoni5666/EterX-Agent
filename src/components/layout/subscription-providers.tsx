'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Check, Copy, Download, LoaderCircle, RefreshCw, Trash2, UserPlus } from 'lucide-react';
import { useChatGptSubscription } from '../../lib/chatgpt-subscription-client';
import { desktopAntigravity, requestAntigravity, useAntigravity } from '../../lib/antigravity-client';
import type { AntigravityAction, AntigravityRequest } from '../../lib/antigravity-contract';
import type { SubscriptionProvider } from '../../lib/agent/model-selector-store';
import { safeCopyTextToClipboard } from '../ui/copy-button';
import { IdentityAvatar } from '../ui/identity-avatar';
import { ProviderIconAsset } from '../ui/provider-icon';
import { Tooltip } from '../ui/tooltip';
import { SubscriptionSettings } from './subscription-settings';
import { NativeSubscriptionSettings } from './native-subscription-settings';
import { SubscriptionCliSetup } from './subscription-cli-setup';
import { SubscriptionLimitSettings } from './subscription-limit-alerts';
import {
  SubscriptionAccountControls,
  SubscriptionUsageLimitsCard,
  summarizeAccountHeadroom,
  useSubscriptionAccountView,
  useSubscriptionLimitsData,
} from './subscription-shared-ui';
import { useNativeProviders } from '../../lib/native-provider-client';
import { SUBSCRIPTION_PROVIDER_NAMES, NATIVE_PROVIDERS } from '../../lib/native-provider-contract';
import { formatSubscriptionAccountLabel, isGenericSubscriptionLabel } from '../../lib/subscription-account-label';
import styles from './subscription-providers.module.css';

const button = styles.button;
const body = styles.bodyText;

const activityText = {
  'signing-in': 'Signing in to Antigravity…',
  refreshing: 'Refreshing models…',
  'signing-out': 'Signing out…',
  switching: 'Switching Antigravity accounts…',
  removing: 'Removing account…',
};

function AntigravitySignInForm({ authorizationUrl, disabled, onConnect, onCancel }: {
  authorizationUrl: string;
  disabled: boolean;
  onConnect: (code: string) => void;
  onCancel: () => void;
}) {
  const [code, setCode] = useState('');
  const [copied, setCopied] = useState(false);
  const [linkError, setLinkError] = useState('');

  async function openBrowser() {
    setLinkError('');
    const api = (window as Window & { electronAPI?: { openExternal?: (url: string) => Promise<void> } }).electronAPI;
    try {
      if (!api?.openExternal) throw new Error('Browser opening is unavailable.');
      await api.openExternal(authorizationUrl);
    } catch {
      setLinkError('Could not open the browser. Copy the sign-in link to continue.');
    }
  }

  async function copyLink() {
    const success = await safeCopyTextToClipboard(authorizationUrl);
    setCopied(success);
    setLinkError(success ? '' : 'Could not copy the sign-in link. Try opening it in your browser.');
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = code.trim();
    if (!disabled && value) onConnect(value);
  }

  return <form onSubmit={submit} aria-labelledby="antigravity-sign-in-title" className={styles.signInForm}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className={styles.sectionCopy}>
        <h5 id="antigravity-sign-in-title" className={styles.sectionTitle}>Account</h5>
        <p className={styles.sectionDescription}>Sign in with Google, then paste your code below.</p>
      </div>
      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        <button type="button" className={button} disabled={disabled} onClick={openBrowser}>Open browser</button>
        <Tooltip text={copied ? 'Link copied' : 'Copy sign-in link'} showOnFocus>
          <button type="button" className={`${button} ${styles.iconButton} ${styles.signInQuietButton}`}
            aria-label="Copy sign-in link" disabled={disabled} onClick={copyLink}>
            {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
          </button>
        </Tooltip>
        <button type="button" className={`${button} ${styles.signInQuietButton}`} disabled={disabled} onClick={onCancel}>Cancel</button>
      </div>
    </div>
    <label className={styles.signInCode}>
      <span className={styles.rowTitle}>Code from the Antigravity page</span>
      <input value={code} onChange={event => setCode(event.target.value)} type="password" autoComplete="off"
        spellCheck={false} maxLength={8192} disabled={disabled} className={styles.field} />
    </label>
    <button type="submit" className={`${button} justify-self-start`} disabled={disabled || !code.trim()}>Connect</button>
    <span className="sr-only" role="status">{copied ? 'Sign-in link copied.' : ''}</span>
    {linkError && <p className="text-xs text-[var(--settings-danger)]" role="alert">{linkError}</p>}
  </form>;
}

function AntigravitySettings() {
  const state = useAntigravity();
  const available = Boolean(desktopAntigravity());
  const [action, setAction] = useState<AntigravityAction | null>(null);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const checkedOnOpen = useRef(false);
  const [error, setError] = useState('');
  const busy = Boolean(state?.activity || action);
  const connected = useMemo(
    () => state?.accounts.filter(account => account.connected) ?? [],
    [state?.accounts],
  );
  const disconnected = useMemo(
    () => state?.accounts.filter(account => !account.connected) ?? [],
    [state?.accounts],
  );
  const { active, viewed, view } = useSubscriptionAccountView(connected, state?.activeAccountId);
  const runningTurns = state?.accounts.reduce((sum, account) => sum + account.runningTurns, 0) ?? 0;
  const inUse = runningTurns > 0;
  const checked = Boolean(state?.cliChecked || state?.error || error);
  const installing = state?.activity === 'installing';
  const signInAccountId = state?.activity === 'signing-in' ? state.activityAccountId : null;
  const authorizationUrl = signInAccountId ? state?.authorizationUrl : null;

  const { remote, loading: limitsLoading, now } =
    useSubscriptionLimitsData(connected.length > 0 ? 'antigravity' : null);

  useEffect(() => {
    if (!state?.supported || state.version || state.activity || inUse || checkedOnOpen.current) return;
    checkedOnOpen.current = true;
    void requestAntigravity('detect').catch(() => setError('Could not check for the installed Antigravity CLI.'));
  }, [inUse, state]);

  async function perform(next: AntigravityAction, options?: Omit<AntigravityRequest, 'action'>) {
    setAction(next);
    setError('');
    try {
      await requestAntigravity(next, options);
      if (next === 'sign-in') {
        setAdding(false);
        setLabel('');
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') : 'Antigravity could not complete the request.');
    } finally { setAction(null); }
  }

  const accountOptions = useMemo(
    () => connected.map(account => {
      const isCurrent = active?.id === account.id;
      const customLabel = !isGenericSubscriptionLabel(account.label, account.email) ? account.label.trim() : '';
      const descParts = [
        isCurrent ? 'Active account' : 'Connected',
        account.runningTurns > 0 ? `${account.runningTurns} ${account.runningTurns === 1 ? 'turn' : 'turns'} running` : null,
        customLabel || null,
      ].filter(Boolean);
      const remoteAccount = remote?.antigravity?.accounts.find(item => item.connected && item.id === account.id &&
        (!item.email || !account.email || item.email === account.email));
      const snapshot = remoteAccount?.limits && (!account.limits || remoteAccount.limits.checkedAt > account.limits.checkedAt)
        ? remoteAccount.limits
        : account.limits ?? remoteAccount?.limits ?? null;
      return {
        id: account.id,
        label: (account.email?.trim() || account.label.trim() || 'Google account'),
        avatarName: account.email || account.label || 'Google account',
        plan: account.planLabel ?? null,
        description: descParts.join(' · '),
        headroom: summarizeAccountHeadroom(snapshot, now, account.limit),
        snapshot,
      };
    }),
    [active?.id, connected, now, remote?.antigravity?.accounts],
  );

  const viewedOption = accountOptions.find(option => option.id === viewed?.id);

  const activeDisplayName = active
    ? formatSubscriptionAccountLabel({
      email: active.email,
      planLabel: active.planLabel,
      fallback: active.label,
    })
    : '';

  return <div className={styles.sections}>
    <section data-settings-search-target="antigravity-connection" tabIndex={-1} className={styles.section}>
      <div className={`${styles.sectionHeader} ${styles.withIcon}`}>
        <span className={styles.sectionIcon}>
          <ProviderIconAsset provider="antigravity" className="size-5" />
        </span>
        <div className={styles.sectionCopy}>
          <div className={styles.usageTitleRow}>
            <h4 className={styles.sectionTitle}>Antigravity accounts</h4>
            {available && state?.supported && (
              <span className={styles.sectionStatusPill} data-tone={connected.length > 0 ? 'success' : state?.cliChecked && !state?.version ? 'warning' : 'neutral'}>
                {connected.length > 0 && <span className={styles.statusDot} aria-hidden="true" />}
                {connected.length > 0 ? 'Connected' : state?.cliChecked && !state?.version ? 'CLI required' : 'Not connected'}
              </span>
            )}
          </div>
          <p className={styles.sectionDescription}>{connected.length ? connected.length + (connected.length === 1 ? ' account connected' : ' accounts connected')
            : 'Sign in to Antigravity with your Google account.'}</p>
        </div>
        {state?.version && state.supported && (state.accounts.length > 0
          ? <button type="button" className={button} disabled={busy || adding} onClick={() => setAdding(true)}><UserPlus size={14} aria-hidden="true" />Add account</button>
          : <button type="button" className={styles.primary} disabled={busy} onClick={() => void perform('sign-in')}>Sign in with Google</button>)}
      </div>

      {!available ? <p className={`${styles.sectionBody} ${body}`}>Open EterX desktop to connect Antigravity.</p>
        : !state ? <p className={`${styles.sectionBody} ${body}`} role="status">Loading the connection…</p>
        : !state.supported ? <p className={`${styles.sectionBody} ${body}`}>Antigravity is unavailable on this platform.</p>
        : <>
          {viewed && state.version && (
            <SubscriptionAccountControls
              providerName="Antigravity"
              activeId={active?.id}
              viewedId={viewed.id}
              options={accountOptions}
              disabled={busy}
              runningTurns={runningTurns}
              onView={view}
              onActivate={() => void perform('switch', { accountId: viewed.id })}
              viewedInUse={viewed.runningTurns > 0}
              onSignOut={() => void perform('sign-out', { accountId: viewed.id })}
            />
          )}

          <SubscriptionCliSetup name="Antigravity" version={state.version} updateVersion={state.cliUpdateVersion} executable={state.binaryPath}
            checked={checked} checking={state.activity === 'checking-cli'} installing={installing} download={state.download} disabled={busy || Boolean(inUse)}
            onFind={() => void perform('detect')} onUsePath={binaryPath => void perform('binary', { binaryPath })}
            installAction={installing
              ? <button type="button" className={button} disabled={Boolean(action)} onClick={() => void perform('cancel')}>Cancel download</button>
              : checked && (!state.version || state.cliUpdateVersion || !state.managedCli) &&
                <button type="button" className={state.version && !state.cliUpdateVersion ? button : styles.primary} disabled={busy || inUse}
                  title={inUse ? 'Available after the current turns finish' : undefined} onClick={() => void perform('install')}>
                  <Download size={14} aria-hidden="true" />{state.cliUpdateVersion ? 'Update CLI' : state.version ? 'Install for EterX' : 'Download CLI'}
                </button>}
          />

          {(adding || (authorizationUrl && signInAccountId) || (state.activity && state.activity !== 'checking-cli' && state.activity !== 'installing' && !authorizationUrl)) && (
            <div className={`${styles.sectionBody} space-y-3`}>
              {adding && <form className="space-y-2 rounded-lg border border-[var(--settings-border)] bg-[var(--settings-canvas)] p-3" onSubmit={event => { event.preventDefault(); void perform('sign-in', { label }); }}>
                {active && <p className={body}>Your current account stays active until you switch.</p>}
                <label htmlFor="antigravity-account-label" className={`block ${body}`}>Account label (optional)</label>
                <div className="flex flex-wrap items-center gap-2">
                  <input id="antigravity-account-label" value={label} onChange={event => setLabel(event.target.value)} autoComplete="off" maxLength={80}
                    placeholder="Personal or work" className={`${styles.field} basis-40`} />
                  <button type="submit" disabled={busy || !state.version} className={styles.primary}>Sign in with Google</button>
                  <button type="button" disabled={busy} className={button} onClick={() => { setAdding(false); setLabel(''); }}>Cancel</button>
                </div>
              </form>}

              {authorizationUrl && signInAccountId && <AntigravitySignInForm key={authorizationUrl}
                authorizationUrl={authorizationUrl} disabled={Boolean(action)}
                onConnect={code => void perform('submit-code', { accountId: signInAccountId, code })}
                onCancel={() => void perform('cancel')} />}

              {state.activity && state.activity !== 'checking-cli' && state.activity !== 'installing' && !authorizationUrl && <div className="flex flex-wrap items-center justify-between gap-2">
                <p className={`flex items-center gap-2 ${body}`} role="status"><LoaderCircle size={14} className="animate-spin" aria-hidden="true" />{activityText[state.activity]}</p>
                {state.activity === 'signing-in' && <button type="button" className={button} disabled={Boolean(action)} onClick={() => void perform('cancel')}>Cancel</button>}
              </div>}
            </div>
          )}

          {disconnected.length > 0 && (
            <div>
              {viewed && <div className={styles.secondaryAccountHeader}>Needs attention</div>}
              <ul className={styles.list} aria-label="Disconnected Antigravity accounts">
                {disconnected.map(account => {
                  const displayName = formatSubscriptionAccountLabel({
                    email: account.email,
                    planLabel: account.planLabel,
                    fallback: account.label,
                  });
                  const customLabel = !isGenericSubscriptionLabel(account.label, account.email) ? account.label.trim() : '';
                  return <li key={account.id} className={styles.accountRow}>
                    <div className="flex min-w-0 flex-1 basis-40 items-center gap-2.5">
                      <IdentityAvatar identity={account.id} name={account.email || account.label} size={30} />
                      <div className="min-w-0">
                        <p className={styles.rowTitle} title={displayName}>{displayName}</p>
                        <p className={`mt-0.5 ${body}`}>
                          {customLabel && `${customLabel} · `}Sign-in required
                          {account.runningTurns > 0 && ` · ${account.runningTurns} ${account.runningTurns === 1 ? 'turn' : 'turns'} running`}
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {state.version && <button type="button" className={button} disabled={busy} onClick={() => void perform('sign-in', { accountId: account.id })}>Sign in</button>}
                      <button type="button" className={`${button} ${styles.quietButton}`} disabled={busy || account.runningTurns > 0} onClick={() => void perform('remove', { accountId: account.id })}>
                        <Trash2 size={13} aria-hidden="true" />Remove
                      </button>
                    </div>
                  </li>;
                })}
              </ul>
            </div>
          )}
        </>}
      {(error || state?.error) && <p role="alert" className={`${styles.sectionBody} text-xs text-[var(--settings-danger)]`}>{error || state?.error}</p>}
    </section>

    {state?.version && viewed && (
      <SubscriptionUsageLimitsCard
        key={viewed.id}
        provider="antigravity"
        accountLabel={viewedOption?.label}
        planLabel={viewed.planLabel}
        snapshot={viewedOption?.snapshot}
        loading={limitsLoading && !viewedOption?.snapshot}
        now={now}
        limitObservation={viewed.limit}
        lastTurnSummary={viewed.lastTurn ? {
          model: viewed.lastTurn.model,
          input: viewed.lastTurn.inputTokens,
          output: viewed.lastTurn.outputTokens,
        } : null}
        emptyMessage="Antigravity quota windows will appear once loaded."
        onRefresh={async () => {
          const result = await requestAntigravity('refresh-usage', { accountId: viewed.id });
          const updated = result?.accounts.find(item => item.id === viewed.id && item.connected)?.limits;
          return updated?.status === 'ready' && updated.checkedAt > (viewed.limits?.checkedAt ?? 0);
        }}
      />
    )}

    {state?.version && connected.length > 0 && <section data-settings-search-target="antigravity-models" tabIndex={-1} className={styles.section}>
      <div className={styles.sectionHeader}>
        <div className={styles.sectionCopy}>
          <h4 className={styles.sectionTitle}>Available models</h4>
          {active && <p className={styles.sectionDescription}>{state?.models.length ?? 0} for {activeDisplayName}</p>}
        </div>
        {active && <button type="button" className={button} disabled={busy || active.runningTurns > 0}
          onClick={() => void perform('refresh', { accountId: active.id })}>
          <RefreshCw size={13} aria-hidden="true" className={state.activity === 'refreshing' ? 'animate-spin' : undefined} />
          Refresh models
        </button>}
      </div>
      {state?.models.length ? <ul className={`eterx-scrollbar ${styles.modelGrid}`}>
        {state.models.map(model => <li className={styles.modelGridItem} key={model.id}>
          <ProviderIconAsset provider="antigravity" className="size-4 shrink-0" />
          <div className={styles.modelGridCopy}>
            <span className={styles.rowTitle} title={model.label}>{model.label}</span>
          </div>
        </li>)}
      </ul> : <p className={`${styles.sectionBody} ${body}`}>{state?.catalogPending ? 'Loading models…' : active ? 'Refresh models to load this account’s catalog.' : 'Choose a connected account to see its models.'}</p>}
    </section>}
  </div>;
}

export function SubscriptionProviders({ provider, onSelect }: { provider: SubscriptionProvider; onSelect: (provider: SubscriptionProvider) => void }) {
  const codex = useChatGptSubscription();
  const antigravity = useAntigravity();
  const native = useNativeProviders();
  const connectedAccounts = antigravity?.version ? antigravity.accounts.filter(account => account.connected).length : 0;
  const codexConnected = Boolean(codex?.available && codex?.status === 'connected');
  const codexStatus = native?.codexCli?.activity === 'installing' ? 'Downloading CLI…'
    : native?.codexCli?.cliUpdateVersion ? 'Update available'
    : codexConnected ? 'Connected'
    : codex?.authorizing ? 'Signing in…'
    : codex?.accountAction === 'resetting' ? 'Resetting…'
    : codex?.available === false && codex?.storageIssue
      ? (codex.storageIssue.kind === 'unavailable' ? 'Storage unavailable'
        : codex.storageIssue.kind === 'bridge-unavailable' ? 'Bridge offline'
        : 'Recovery needed')
    : codex?.status === 'consent-required' ? 'Permission needed'
    : 'Not connected';

  const providers = useMemo(() => [
    { id: 'codex' as const, name: SUBSCRIPTION_PROVIDER_NAMES.codex, connected: codexConnected, status: codexStatus },
    {
      id: 'antigravity' as const,
      name: SUBSCRIPTION_PROVIDER_NAMES.antigravity,
      connected: connectedAccounts > 0,
      status: antigravity?.activity === 'checking-cli' ? 'Checking CLI…'
        : antigravity?.activity === 'installing'
          ? (antigravity.download?.phase === 'verifying' ? 'Verifying…'
            : antigravity.download?.phase === 'extracting' ? 'Extracting…'
              : antigravity.download?.percent != null ? `Downloading ${antigravity.download.percent}%`
                : 'Downloading…')
          : antigravity?.cliUpdateVersion ? 'Update available'
            : connectedAccounts ? `${connectedAccounts} connected`
              : antigravity?.error && !antigravity?.activity ? 'Needs attention'
                : antigravity?.version ? 'Ready to connect'
                  : antigravity?.cliChecked ? 'CLI required' : 'Not connected',
    },
    ...NATIVE_PROVIDERS.map(id => {
      const status = native?.providers[id];
      const connected = status?.accounts.filter(account => account.connected).length ?? 0;
      const missingCli = status?.cliChecked && !status.version;
      return {
        id,
        name: SUBSCRIPTION_PROVIDER_NAMES[id],
        connected: connected > 0 && !missingCli,
        status: status?.activity === 'checking-cli' ? 'Checking CLI…'
          : status?.activity === 'installing' ? 'Downloading…'
            : status?.cliUpdateVersion ? 'Update available'
              : missingCli ? 'CLI required'
                : connected ? `${connected} connected`
                  : status?.activity === 'sign-in' ? 'Signing in…'
                    : status?.error && !status?.activity ? 'Needs attention'
                      : status?.version ? 'Ready to connect' : 'Not connected',
      };
    }),
  ], [antigravity, codexConnected, codexStatus, connectedAccounts, native]);

  const trackRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [indicator, setIndicator] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });
  const [animated, setAnimated] = useState(false);

  const measureIndicator = useCallback(() => {
    const activeEl = tabRefs.current[provider];
    if (!activeEl) return;
    const left = activeEl.offsetLeft;
    const width = activeEl.offsetWidth;
    setIndicator(prev => {
      if (prev.ready && prev.left === left && prev.width === width) return prev;
      return { left, width, ready: true };
    });
  }, [provider]);

  useLayoutEffect(() => {
    measureIndicator();
  }, [measureIndicator]);

  useEffect(() => {
    if (!indicator.ready) return;
    const raf = window.requestAnimationFrame(() => setAnimated(true));
    return () => window.cancelAnimationFrame(raf);
  }, [indicator.ready]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureIndicator());
    observer.observe(track);
    for (const el of Object.values(tabRefs.current)) {
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [measureIndicator]);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % providers.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + providers.length) % providers.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = providers.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const target = providers[nextIndex];
    if (!target) return;
    onSelect(target.id);
    tabRefs.current[target.id]?.focus();
  };

  const activeProviderName = providers.find(item => item.id === provider)?.name || 'Provider';

  return <div className={styles.container}>
    <nav className={styles.providerBar} aria-label="Subscription providers">
      <div ref={trackRef} className={styles.providerTrack} role="tablist" aria-label="Subscription providers">
        <span
          aria-hidden="true"
          data-settings-shadow="true"
          className={styles.providerIndicator}
          data-animated={animated}
          style={{
            opacity: indicator.ready ? 1 : 0,
            width: indicator.width,
            transform: `translate3d(${indicator.left}px, 0, 0)`,
          }}
        />
        {providers.map((item, index) => {
          const isSelected = provider === item.id;
          return (
            <button
              key={item.id}
              ref={el => { tabRefs.current[item.id] = el; }}
              type="button"
              role="tab"
              aria-selected={isSelected}
              aria-label={`${item.name} (${item.status})`}
              data-tip={`${item.name} · ${item.status}`}
              tabIndex={isSelected ? 0 : -1}
              onClick={() => onSelect(item.id)}
              onKeyDown={event => handleTabKeyDown(event, index)}
              className={styles.providerTab}
            >
              <span className={styles.providerIconWrap}>
                <ProviderIconAsset provider={item.id} className="size-[16px]" />
              </span>
              <span className={styles.providerLabel}>{item.name}</span>
              {item.connected && <span className={styles.providerConnectedDot} aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </nav>

    <div
      key={provider}
      role="tabpanel"
      className={styles.detail}
      aria-label={`${activeProviderName} settings`}
    >
      {provider === 'codex' ? <SubscriptionSettings /> : provider === 'antigravity' ? <AntigravitySettings />
        : <NativeSubscriptionSettings key={provider} provider={provider} />}
    </div>

    <SubscriptionLimitSettings onManage={onSelect} />
  </div>;
}
