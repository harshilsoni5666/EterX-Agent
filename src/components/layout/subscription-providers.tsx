'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUpRight, ChevronRight, Download, LoaderCircle, LogOut, RefreshCw, UserPlus } from 'lucide-react';
import { useChatGptSubscription } from '../../lib/chatgpt-subscription-client';
import { desktopAntigravity, requestAntigravity, useAntigravity } from '../../lib/antigravity-client';
import type { AntigravityAction, AntigravityRequest } from '../../lib/antigravity-contract';
import type { SubscriptionProvider } from '../../lib/agent/model-selector-store';
import { ProviderIconAsset } from '../ui/provider-icon';
import { SubscriptionSettings } from './subscription-settings';
import { NativeSubscriptionSettings } from './native-subscription-settings';
import { SubscriptionLimitSettings } from './subscription-limit-alerts';
import { useNativeProviders } from '../../lib/native-provider-client';
import { SUBSCRIPTION_PROVIDER_NAMES, NATIVE_PROVIDERS } from '../../lib/native-provider-contract';
import styles from './subscription-providers.module.css';

const button = styles.button;
const body = styles.bodyText;

const activityText = {
  installing: 'Downloading Antigravity from Google…',
  'signing-in': 'Waiting for Google sign-in…',
  refreshing: 'Refreshing models…',
  'signing-out': 'Signing out…',
  switching: 'Switching Antigravity accounts…',
  removing: 'Removing account…',
};

function AntigravitySettings() {
  const state = useAntigravity();
  const available = Boolean(desktopAntigravity());
  const [action, setAction] = useState<AntigravityAction | null>(null);
  const [code, setCode] = useState('');
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [browserAccount, setBrowserAccount] = useState<string | null>(null);
  const openedUrl = useRef('');
  const [error, setError] = useState('');
  const busy = Boolean(state?.activity || action);
  const connected = state?.accounts.filter(account => account.connected) ?? [];
  const active = connected.find(account => account.id === state?.activeAccountId);

  useEffect(() => {
    const url = state?.authorizationUrl;
    if (!url || !browserAccount || state?.activityAccountId !== browserAccount || url === openedUrl.current) return;
    const api = (window as Window & { electronAPI?: { openExternal?: (url: string) => Promise<unknown> } }).electronAPI;
    openedUrl.current = url;
    void api?.openExternal?.(url).catch(() => undefined);
  }, [browserAccount, state]);

  async function perform(next: AntigravityAction, options?: Omit<AntigravityRequest, 'action'>) {
    setAction(next);
    setError('');
    try {
      const result = await requestAntigravity(next, options);
      if (next === 'sign-in') {
        setCode('');
        setBrowserAccount(result?.activity === 'signing-in' ? result.activityAccountId : null);
        setAdding(false);
        setLabel('');
      }
      if (next === 'submit-code' || next === 'cancel') setCode('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') : 'Antigravity could not complete the request.');
    } finally { setAction(null); }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (code.trim() && state?.activityAccountId) void perform('submit-code', { code, accountId: state.activityAccountId });
  }

  return <div className={styles.sections}>
    <section data-settings-search-target="antigravity-connection" tabIndex={-1} className={styles.section}>
      <div className={`${styles.sectionHeader} ${styles.withIcon}`}>
        <span className={styles.sectionIcon}>
          <ProviderIconAsset provider="antigravity" className="size-5" />
        </span>
        <div className={styles.sectionCopy}>
          <h4 className={styles.sectionTitle}>Antigravity accounts</h4>
          <p className={styles.sectionDescription}>{connected.length ? connected.length + (connected.length === 1 ? ' account connected' : ' accounts connected')
            : 'Sign in to Antigravity with your Google account.'}</p>
        </div>
        {state?.version && state.supported && (state.accounts.length > 0
          ? <button type="button" className={button} disabled={busy || adding} onClick={() => setAdding(true)}><UserPlus size={14} aria-hidden="true" />Add account</button>
          : <button type="button" className={button} disabled={busy} onClick={() => void perform('sign-in')}>Sign in with Google</button>)}
      </div>

      {!available ? <p className={`${styles.sectionBody} ${body}`}>Open EterX desktop to connect Antigravity.</p>
        : !state ? <p className={`${styles.sectionBody} ${body}`} role="status">Loading the connection…</p>
        : !state.supported ? <p className={`${styles.sectionBody} ${body}`}>Antigravity is unavailable on this platform.</p>
        : <div className={`${styles.sectionBody} space-y-3`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className={styles.rowTitle}>Antigravity runtime</p>
              <p className={`mt-0.5 ${body}`}>{state.version ? `Version ${state.version}` : 'Install the Google runtime to continue.'}</p>
            </div>
            <button type="button" className={button} disabled={busy || state.accounts.some(account => account.runningTurns > 0)}
              onClick={() => void perform('install')}><Download size={14} aria-hidden="true" />{state.version ? 'Update runtime' : 'Install'}</button>
          </div>

          {adding && <form className="space-y-2 rounded-md bg-[var(--settings-canvas)] p-3" onSubmit={event => { event.preventDefault(); void perform('sign-in', { label }); }}>
            <label htmlFor="antigravity-account-label" className={`block ${body}`}>Account label (optional)</label>
            <div className="flex flex-wrap items-center gap-2">
              <input id="antigravity-account-label" value={label} onChange={event => setLabel(event.target.value)} autoComplete="off" maxLength={80}
                placeholder="Personal or work" className={`${styles.field} basis-40`} />
              <button type="submit" disabled={busy} className={button}>Sign in with Google</button>
              <button type="button" disabled={busy} className={button} onClick={() => { setAdding(false); setLabel(''); }}>Cancel</button>
            </div>
          </form>}

          {state.authorizationUrl && <form onSubmit={submit} className="space-y-2 rounded-md bg-[var(--settings-canvas)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h5 className={styles.rowTitle}>Finish Antigravity sign-in</h5>
              <a href={state.authorizationUrl} className={button} target="_blank" rel="noreferrer">Open Antigravity sign-in<ArrowUpRight size={14} aria-hidden="true" /></a>
            </div>
            <label htmlFor="antigravity-sign-in-code" className={`block ${body}`}>Paste the code from the Antigravity sign-in page.</label>
            <div className="flex flex-wrap items-center gap-2">
              <input id="antigravity-sign-in-code" value={code} onChange={event => setCode(event.target.value)} type="password"
                autoComplete="off" spellCheck={false} maxLength={8192} placeholder="Authorization code"
                className={`${styles.field} basis-40`} />
              <button type="submit" className={button} disabled={Boolean(action) || !code.trim()}>Connect</button>
            </div>
          </form>}

          {state.activity && <div className="flex flex-wrap items-center justify-between gap-2">
            <p className={`flex items-center gap-2 ${body}`} role="status"><LoaderCircle size={14} className="animate-spin" aria-hidden="true" />{activityText[state.activity]}</p>
            {(state.activity === 'installing' || state.activity === 'signing-in') && <button type="button" className={button} disabled={Boolean(action)} onClick={() => void perform('cancel')}>Cancel</button>}
          </div>}
        </div>}
      {state?.accounts.length ? <ul className={styles.list} aria-label="Saved Antigravity accounts">
        {state.accounts.map(account => {
          const isActive = active?.id === account.id;
          return <li key={account.id} className={styles.accountRow}>
            <div className="min-w-0">
              <p className={styles.rowTitle}>{account.label}</p>
              <p className={`mt-0.5 ${body}`}>{isActive ? 'Active account' : account.connected ? 'Connected' : 'Sign-in required'}
                {account.runningTurns > 0 && ` · ${account.runningTurns} ${account.runningTurns === 1 ? 'turn' : 'turns'} running`}
              </p>
            </div>
            {state.version && <div className="flex flex-wrap gap-1.5">
              {!account.connected && <button type="button" className={button} disabled={busy} onClick={() => void perform('sign-in', { accountId: account.id })}>Sign in</button>}
              {account.connected && !isActive && <button type="button" className={button} disabled={busy}
                onClick={() => void perform('switch', { accountId: account.id })}>Use account</button>}
              {account.connected && <button type="button" className={button} disabled={busy} onClick={() => void perform('refresh', { accountId: account.id })}>
                <RefreshCw size={13} aria-hidden="true" />Refresh models
              </button>}
              {account.connected ? <button type="button" className={button} disabled={busy || account.runningTurns > 0} onClick={() => void perform('sign-out', { accountId: account.id })}>
                <LogOut size={13} aria-hidden="true" />Sign out
              </button> : <button type="button" className={button} disabled={busy || account.runningTurns > 0} onClick={() => void perform('remove', { accountId: account.id })}>Remove</button>}
            </div>}
          </li>;
        })}
      </ul> : null}
      {(error || state?.error) && <p role="alert" className={`${styles.sectionBody} text-xs text-[var(--destructive)]`}>{error || state?.error}</p>}
    </section>

    {connected.length > 0 && <section data-settings-search-target="antigravity-models" tabIndex={-1} className={styles.section}>
      <div className={styles.sectionHeader}>
        <div>
          <h4 className={styles.sectionTitle}>Available models</h4>
          {active && <p className={styles.sectionDescription}>{state?.models.length ?? 0} for {active.label}</p>}
        </div>
      </div>
      {state?.models.length ? <ul className={`eterx-scrollbar ${styles.list} ${styles.modelList}`}>
        {state.models.map(model => <li className={`${styles.row} ${styles.modelRow}`} key={model.id}>
          <ProviderIconAsset provider="antigravity" className="size-4" />
          <span className={styles.rowTitle}>{model.label}</span>
        </li>)}
      </ul> : <p className={`${styles.sectionBody} ${body}`}>{active ? 'Refresh models to load this account’s catalog.' : 'Choose a connected account to see its models.'}</p>}
    </section>}
  </div>;
}

export function SubscriptionProviders({ provider, onSelect }: { provider: SubscriptionProvider; onSelect: (provider: SubscriptionProvider) => void }) {
  const codex = useChatGptSubscription();
  const antigravity = useAntigravity();
  const native = useNativeProviders();
  const connectedAccounts = antigravity?.version ? antigravity.accounts.filter(account => account.connected).length : 0;
  const providers = [
    { id: 'codex', name: SUBSCRIPTION_PROVIDER_NAMES.codex, connected: codex?.status === 'connected', status: codex?.status === 'connected' ? 'ChatGPT connected' : 'Connect ChatGPT' },
    { id: 'antigravity', name: SUBSCRIPTION_PROVIDER_NAMES.antigravity, connected: connectedAccounts > 0, status: connectedAccounts ? `${connectedAccounts} connected`
      : antigravity?.activity === 'installing' ? 'Installing…' : antigravity?.version ? 'Sign in with Google' : 'Set up' },
    ...NATIVE_PROVIDERS.map(id => {
      const status = native?.providers[id];
      const connected = status?.accounts.filter(account => account.connected).length ?? 0;
      const missingCli = status?.cliChecked && !status.version;
      return { id, name: SUBSCRIPTION_PROVIDER_NAMES[id], connected: connected > 0 && !missingCli,
        status: status?.activity === 'checking-cli' ? 'Checking CLI…' : missingCli ? 'CLI required' : connected ? connected + ' connected'
          : status?.activity === 'sign-in' ? 'Signing in…' : status?.version ? 'Ready to connect' : 'Set up' };
    }),
  ] as const;

  return <div className={styles.container}>
    <div className={styles.layout}>
      <nav className={styles.rail} aria-label="Subscription providers">
        <div className={styles.providers}>
          {providers.map(item => <button key={item.id} type="button" aria-pressed={provider === item.id} onClick={() => onSelect(item.id)}
            className={styles.provider}>
            <ProviderIconAsset provider={item.id} className="size-[18px]" />
            <span className={styles.providerCopy}>
              <span className={styles.providerName}>{item.name}</span>
              <span className={styles.providerStatus}>
                {item.connected && <span className={styles.statusDot} aria-hidden="true" />}{item.status}
              </span>
            </span>
            {provider === item.id && <ChevronRight size={13} className={styles.providerArrow} aria-hidden="true" />}
          </button>)}
        </div>
      </nav>
      <div className={styles.detail} aria-label={(providers.find(item => item.id === provider)?.name || 'Provider') + ' settings'}>
        {provider === 'codex' ? <SubscriptionSettings /> : provider === 'antigravity' ? <AntigravitySettings />
          : <NativeSubscriptionSettings key={provider} provider={provider} />}
      </div>
    </div>
    <SubscriptionLimitSettings onManage={onSelect} />
  </div>;
}
