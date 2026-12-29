'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Download, LoaderCircle, LogOut, RefreshCw, Trash2, UserPlus } from 'lucide-react';
import { desktopNativeProvider, refreshClaudeAccountUsage, requestNativeProvider, useNativeProviders } from '../../lib/native-provider-client';
import { NATIVE_PROVIDER_INFO, type NativeProvider, type NativeProviderRequest } from '../../lib/native-provider-contract';
import { formatSubscriptionAccountLabel, isGenericSubscriptionLabel } from '../../lib/subscription-account-label';
import { IdentityAvatar } from '../ui/identity-avatar';
import { ProviderIconAsset } from '../ui/provider-icon';
import { SubscriptionCliSetup } from './subscription-cli-setup';
import {
  SubscriptionAccountControls,
  SubscriptionUsageLimitsCard,
  nativeAccountToLimitsSnapshot,
  summarizeAccountHeadroom,
  useSubscriptionAccountView,
  useSubscriptionLimitsData,
} from './subscription-shared-ui';
import styles from './subscription-providers.module.css';

const button = styles.button;
const field = styles.field;
const muted = styles.bodyText;

export function NativeSubscriptionSettings({ provider }: { provider: NativeProvider }) {
  const native = useNativeProviders();
  const state = native?.providers[provider];
  const meta = NATIVE_PROVIDER_INFO[provider];
  const cli = provider !== 'cursor';
  const claudeCode = provider === 'claude-code';
  const [connecting, setConnecting] = useState(false);
  const [accountId, setAccountId] = useState<string>();
  const [label, setLabel] = useState('');
  const [method, setMethod] = useState<'browser' | 'api-key'>('browser');
  const [apiKey, setApiKey] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const watching = useRef(false);
  const startedSignIn = useRef(false);
  const opened = useRef('');

  const connected = useMemo(
    () => state?.accounts.filter(account => account.connected) ?? [],
    [state?.accounts],
  );
  const disconnected = useMemo(
    () => state?.accounts.filter(account => !account.connected) ?? [],
    [state?.accounts],
  );
  const { active: activeAccount, viewed, view } = useSubscriptionAccountView(connected, state?.activeAccountId);
  const busy = sending || Boolean(state?.activity);
  const runningTurns = state?.accounts.reduce((sum, account) => sum + account.runningTurns, 0) ?? 0;
  const inUse = runningTurns > 0;

  const { remote, loading: limitsLoading, now } =
    useSubscriptionLimitsData(claudeCode && connected.length > 0 ? 'claude-code' : null);

  useEffect(() => {
    if (!cli || !state || state.activity || state.version || inUse || watching.current) return;
    watching.current = true;
    void requestNativeProvider({ action: 'detect', provider }).catch(() => setError('Could not check for the installed CLI.'));
  }, [cli, inUse, provider, state]);

  useEffect(() => {
    const url = state?.authorizationUrl;
    if (!url || !startedSignIn.current || opened.current === url) return;
    opened.current = url;
    const bridge = (window as Window & { electronAPI?: { openExternal?: (url: string) => Promise<unknown> } }).electronAPI;
    void bridge?.openExternal?.(url)?.catch(() => undefined);
  }, [state?.authorizationUrl]);

  async function perform(request: Omit<NativeProviderRequest, 'provider'>) {
    setSending(true);
    setError('');
    try {
      if (request.action === 'sign-in') { startedSignIn.current = true; opened.current = ''; }
      await requestNativeProvider({ ...request, provider });
      if (request.action === 'sign-in') { setConnecting(false); setLabel(''); setApiKey(''); }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') : 'Could not update the connection.';
      setError(message);
    } finally { setSending(false); }
  }

  function add(id?: string) {
    setConnecting(true);
    setAccountId(id);
    setApiKey('');
    setMethod('browser');
  }

  const accountOptions = useMemo(
    () => connected.map(account => {
      const isCurrent = activeAccount?.id === account.id;
      const customLabel = !isGenericSubscriptionLabel(account.label, account.email) ? account.label.trim() : '';
      const descParts = [
        isCurrent ? 'Active account' : account.method === 'api-key' ? 'API key connected' : 'Connected',
        account.runningTurns > 0 ? `${account.runningTurns} ${account.runningTurns === 1 ? 'turn' : 'turns'} running` : null,
        customLabel || null,
      ].filter(Boolean);
      const localSnapshot = nativeAccountToLimitsSnapshot(account);
      const remoteAccount = claudeCode
        ? remote?.native?.['claude-code']?.accounts?.find(item => item.connected && item.id === account.id &&
          (!item.email || !account.email || item.email === account.email))
        : undefined;
      const remoteSnapshot = nativeAccountToLimitsSnapshot(remoteAccount);
      const snapshot = remoteSnapshot && (!localSnapshot || remoteSnapshot.checkedAt > localSnapshot.checkedAt)
        ? remoteSnapshot
        : localSnapshot ?? remoteSnapshot ?? null;
      return {
        id: account.id,
        label: account.email?.trim() || account.label.trim() || `${meta.name} account`,
        avatarName: account.email || account.label || meta.name,
        plan: account.planLabel ?? null,
        description: descParts.join(' · '),
        headroom: summarizeAccountHeadroom(snapshot, now, account.limit),
        snapshot,
      };
    }),
    [activeAccount?.id, claudeCode, connected, meta.name, now, remote?.native],
  );

  const activeDisplayName = activeAccount
    ? formatSubscriptionAccountLabel({
      email: activeAccount.email,
      planLabel: activeAccount.planLabel,
      fallback: activeAccount.label,
    })
    : '';

  const viewedOption = accountOptions.find(option => option.id === viewed?.id);

  const signinCopy = claudeCode ? 'Sign in through Claude Code' : 'Sign in with ' + meta.auth;
  const runtimeAvailable = Boolean(state?.version);
  const installing = state?.activity === 'installing';
  const cliChecked = Boolean(state?.cliChecked || error || state?.error);
  const updateVersion = state?.cliUpdateVersion;
  const needsInstall = !runtimeAvailable && cliChecked && state?.activity !== 'checking-cli';
  const installAction = installing
    ? <button type="button" className={button} disabled={sending} onClick={() => void perform({ action: 'cancel' })}>Cancel download</button>
    : state?.canInstallCli && (needsInstall || updateVersion)
      ? <button type="button" className={styles.primary} disabled={busy || inUse}
        title={inUse ? 'Available after the current turns finish' : undefined} onClick={() => void perform({ action: 'install' })}>
        <Download size={14} aria-hidden="true" />{updateVersion ? 'Update CLI' : 'Download CLI'}
      </button>
      : needsInstall
        ? <a href={meta.setupUrl} target="_blank" rel="noreferrer" className={button}>Installation guide<ArrowUpRight size={13} aria-hidden="true" /></a>
        : undefined;

  return <div className={styles.sections}>
    <section tabIndex={-1} data-settings-search-target={provider + '-connection'} className={styles.section}>
      <header className={`${styles.sectionHeader} ${styles.withIcon}`}>
        <div className={styles.sectionIcon}>
          <ProviderIconAsset provider={provider} className="size-5" />
        </div>
        <div className={styles.sectionCopy}>
          <div className={styles.usageTitleRow}>
            <h4 className={styles.sectionTitle}>{meta.name}</h4>
            {desktopNativeProvider() && state && (
              <span className={styles.sectionStatusPill} data-tone={connected.length > 0 && !needsInstall ? 'success' : needsInstall ? 'warning' : 'neutral'}>
                {connected.length > 0 && !needsInstall && <span className={styles.statusDot} aria-hidden="true" />}
                {connected.length > 0 && !needsInstall ? 'Connected' : needsInstall ? 'CLI required' : 'Not connected'}
              </span>
            )}
          </div>
          <p className={styles.sectionDescription}>{connected.length ? connected.length + (connected.length === 1 ? ' account connected' : ' accounts connected')
            : cli ? 'Connect an account to choose its models.' : 'Connect with your Cursor account or an API key.'}</p>
        </div>
        {runtimeAvailable && <div className="flex flex-wrap gap-1.5">
          {claudeCode && !state?.accounts.some(account => account.linkedCli) && <button type="button" className={button}
            disabled={busy || connecting} onClick={() => void perform({ action: 'link-cli' })}>Use existing sign-in</button>}
          <button type="button" className={connected.length ? button : styles.primary} disabled={busy || connecting} onClick={() => add()}>
            <UserPlus size={14} aria-hidden="true" />{state?.accounts.length ? 'Add account' : 'Connect account'}
          </button>
        </div>}
      </header>
      {!desktopNativeProvider() ? <p className={`${styles.sectionBody} ${muted}`}>Open EterX desktop to connect this provider.</p>
        : !state ? <p role="status" className={`${styles.sectionBody} ${muted}`}>Loading provider settings…</p>
        : <>
          {viewed && (
            <SubscriptionAccountControls
              providerName={meta.name}
              activeId={activeAccount?.id}
              viewedId={viewed.id}
              options={accountOptions}
              disabled={busy}
              runningTurns={runningTurns}
              onView={view}
              onActivate={() => void perform({ action: 'switch', accountId: viewed.id })}
              viewedInUse={viewed.runningTurns > 0}
              signOutLabel={viewed.linkedCli ? 'Disconnect' : 'Sign out'}
              onSignOut={() => void perform({ action: 'sign-out', accountId: viewed.id })}
            />
          )}

          {cli ? <SubscriptionCliSetup name={meta.name} version={state.version} updateVersion={updateVersion} executable={state.binaryPath}
            checked={cliChecked} checking={state.activity === 'checking-cli'} installing={installing}
            disabled={busy || Boolean(inUse)}
            onFind={() => void perform({ action: 'detect' })}
            onUsePath={binaryPath => void perform({ action: 'binary', binaryPath })}
            installAction={installAction}
          /> : <p className={`${styles.sectionBody} ${muted}`}>The Cursor runtime is included with EterX.</p>}

          {connecting && <div className={styles.sectionBody}>
            <form className={styles.signInForm} onSubmit={event => {
              event.preventDefault();
              void perform({ action: 'sign-in', accountId, label: label.trim(), apiKey: method === 'api-key' ? apiKey.trim() : undefined });
            }}>
              {activeAccount && <p className={muted}>Your current account stays active until you switch.</p>}
              {!accountId && <label className={'flex flex-col gap-1.5 ' + muted}>
                Account label (optional)
                <input className={field} value={label} maxLength={80} autoComplete="off" placeholder="Personal or work" onChange={event => setLabel(event.target.value)} />
              </label>}
              {meta.apiKey && <div className={styles.runtimeSegment} role="group" aria-label="Sign-in method">
                <button type="button" aria-pressed={method === 'browser'} data-settings-shadow={method === 'browser' ? 'true' : undefined} className={styles.runtimeSegmentButton} onClick={() => { setMethod('browser'); setApiKey(''); }}>Browser sign-in</button>
                <button type="button" aria-pressed={method === 'api-key'} data-settings-shadow={method === 'api-key' ? 'true' : undefined} className={styles.runtimeSegmentButton} onClick={() => setMethod('api-key')}>API key</button>
              </div>}
              {method === 'api-key' && <label className={'flex flex-col gap-1.5 ' + muted}>
                Cursor API key
                <input className={field} value={apiKey} type="password" maxLength={4096} autoComplete="off" spellCheck={false}
                  onChange={event => setApiKey(event.target.value)} />
              </label>}
              {claudeCode && <p className={muted}>Your installed Claude Code CLI opens the browser and keeps your sign-in in its own profile.</p>}
              <div className="flex flex-wrap gap-2">
                <button className={styles.primary} type="submit" disabled={busy || !runtimeAvailable || (method === 'api-key' && !apiKey.trim())}>
                  {method === 'api-key' ? 'Connect API key' : signinCopy}
                </button>
                <button className={button} type="button" onClick={() => { setConnecting(false); setApiKey(''); setLabel(''); }} disabled={sending}>Cancel</button>
              </div>
            </form>
          </div>}

          {state.activity && state.activity !== 'checking-cli' && state.activity !== 'installing' && <div className={`${styles.sectionBody} space-y-2`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className={'flex items-center gap-2 ' + muted} role="status">
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                {state.activity === 'sign-in' ? 'Waiting for ' + meta.auth + ' sign-in…'
                  : state.activity === 'refresh' ? 'Refreshing provider…'
                  : state.activity === 'remove' ? 'Removing account…'
                  : state.activity === 'clear' ? 'Clearing accounts…'
                  : 'Signing out…'}
              </p>
              {state.activity === 'sign-in' && <button type="button" className={button} disabled={sending}
                onClick={() => void perform({ action: 'cancel' })}>Cancel</button>}
            </div>
            {state.authorizationUrl && <div className="flex flex-wrap items-center gap-2">
              <a href={state.authorizationUrl} target="_blank" rel="noreferrer" className={button}>
                Open {meta.auth} sign-in<ArrowUpRight size={13} aria-hidden="true" />
              </a>
              {state.deviceCode && <p className={muted}>Enter code <code className="select-all rounded border border-[var(--settings-border)] bg-[var(--settings-control)] px-2 py-0.5 font-mono font-semibold text-[var(--settings-text)]">{state.deviceCode}</code></p>}
            </div>}
          </div>}

          {disconnected.length > 0 && <div>
            {viewed && <div className={styles.secondaryAccountHeader}>Needs attention</div>}
            <ul className={styles.list} aria-label={`${meta.name} accounts needing attention`}>
              {disconnected.map(account => {
                const displayName = formatSubscriptionAccountLabel({
                  email: account.email,
                  planLabel: account.planLabel,
                  fallback: account.label,
                });
                const customLabel = !isGenericSubscriptionLabel(account.label, account.email) ? account.label.trim() : '';
                return <li className={styles.accountRow} key={account.id}>
                  <div className="flex min-w-0 flex-1 basis-40 items-center gap-2.5">
                    <IdentityAvatar identity={account.id} name={account.email || account.label} size={30} />
                    <div className="min-w-0">
                      <p className={styles.rowTitle} title={displayName}>{displayName}</p>
                      <p className={'mt-0.5 ' + muted}>
                        {customLabel && `${customLabel} · `}Sign-in required
                        {account.runningTurns > 0 && ' · ' + account.runningTurns + (account.runningTurns === 1 ? ' turn running' : ' turns running')}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button className={button} type="button" disabled={busy || !runtimeAvailable}
                      onClick={() => {
                        if (account.linkedCli) void perform({ action: 'link-cli', accountId: account.id });
                        else add(account.id);
                      }}>Reconnect</button>
                    {account.linkedCli ? <button className={`${button} ${styles.quietButton}`} type="button" disabled={busy || account.runningTurns > 0}
                      onClick={() => void perform({ action: 'sign-out', accountId: account.id })}><LogOut size={13} aria-hidden="true" />Disconnect</button>
                      : <button className={`${button} ${styles.quietButton}`} type="button" disabled={busy || account.runningTurns > 0}
                        onClick={() => void perform({ action: 'remove', accountId: account.id })}><Trash2 size={13} aria-hidden="true" />Remove</button>}
                  </div>
                </li>;
              })}
            </ul>
          </div>}
        </>}
      {(error || state?.error) && <p role="alert" className={`${styles.sectionBody} text-xs text-[var(--settings-danger)]`}>{error || state?.error}</p>}
    </section>

    {viewed && (
      <SubscriptionUsageLimitsCard
        key={viewed.id}
        provider={provider}
        accountLabel={viewedOption?.label}
        planLabel={viewed.planLabel}
        snapshot={viewedOption?.snapshot}
        loading={claudeCode && limitsLoading && !viewedOption?.snapshot}
        now={now}
        limitObservation={viewed.limit}
        lastTurnSummary={viewed.lastTurn}
        usageUrl={meta.usageUrl}
        usageLinkLabel={provider === 'grok-build' ? 'Open Grok' : 'Open usage'}
        emptyMessage={claudeCode
          ? 'Run a turn or click Refresh to populate Claude Code plan limits.'
          : 'Detailed quota windows are managed in your provider dashboard.'}
        onRefresh={claudeCode ? () => refreshClaudeAccountUsage(viewed.id) : undefined}
      />
    )}

    {connected.length > 0 && <section tabIndex={-1} data-settings-search-target={provider + '-models'} className={styles.section}>
      <header className={styles.sectionHeader}>
        <div className={styles.sectionCopy}>
          <h4 className={styles.sectionTitle}>Available models</h4>
          <p className={styles.sectionDescription}>{claudeCode
            ? state?.activeAccountId && activeAccount
              ? `${state.models.length} for ${activeDisplayName}`
              : 'Choose an active account'
            : `${state?.models.length ?? 0} across connected accounts`}</p>
        </div>
        {activeAccount && <button type="button" className={button}
          disabled={busy || !runtimeAvailable || activeAccount.runningTurns > 0}
          onClick={() => void perform({ action: 'refresh', accountId: activeAccount.id })}>
          <RefreshCw size={13} aria-hidden="true" className={state?.activity === 'refresh' ? 'animate-spin' : undefined} />
          Refresh models
        </button>}
      </header>
      {state?.models.length ? <ul className={`eterx-scrollbar ${styles.modelGrid}`}>
        {state.models.map(model => <li key={model.id} className={styles.modelGridItem}>
          <ProviderIconAsset provider={provider} className="size-4 shrink-0" />
          <div className={styles.modelGridCopy}>
            <span className={styles.rowTitle} title={model.label}>{model.label}</span>
          </div>
        </li>)}
      </ul> : state?.activeAccountId && <p className={`${styles.sectionBody} ${muted}`}>{state.catalogPending ? 'Loading models…' : 'No models are available for this account.'}</p>}
    </section>}
  </div>;
}
