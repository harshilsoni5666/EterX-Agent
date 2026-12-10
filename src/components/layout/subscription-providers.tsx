'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, ChevronRight, Copy, Download, LoaderCircle, LogOut, RefreshCw, UserPlus } from 'lucide-react';
import { useChatGptSubscription } from '../../lib/chatgpt-subscription-client';
import { desktopAntigravity, requestAntigravity, useAntigravity } from '../../lib/antigravity-client';
import type { AntigravityAction, AntigravityRequest } from '../../lib/antigravity-contract';
import type { SubscriptionProvider } from '../../lib/agent/model-selector-store';
import { safeCopyTextToClipboard } from '../ui/copy-button';
import { ProviderIconAsset } from '../ui/provider-icon';
import { Tooltip } from '../ui/tooltip';
import { SubscriptionSettings } from './subscription-settings';
import { NativeSubscriptionSettings } from './native-subscription-settings';
import { SubscriptionCliSetup } from './subscription-cli-setup';
import { SubscriptionLimitSettings } from './subscription-limit-alerts';
import { useNativeProviders } from '../../lib/native-provider-client';
import { SUBSCRIPTION_PROVIDER_NAMES, NATIVE_PROVIDERS } from '../../lib/native-provider-contract';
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
  const connected = state?.accounts.filter(account => account.connected) ?? [];
  const active = connected.find(account => account.id === state?.activeAccountId);
  const inUse = state?.accounts.some(account => account.runningTurns > 0);
  const checked = Boolean(state?.cliChecked || state?.error || error);
  const installing = state?.activity === 'installing';
  const signInAccountId = state?.activity === 'signing-in' ? state.activityAccountId : null;
  const authorizationUrl = signInAccountId ? state?.authorizationUrl : null;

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
          : <button type="button" className={styles.primary} disabled={busy} onClick={() => void perform('sign-in')}>Sign in with Google</button>)}
      </div>

      {!available ? <p className={`${styles.sectionBody} ${body}`}>Open EterX desktop to connect Antigravity.</p>
        : !state ? <p className={`${styles.sectionBody} ${body}`} role="status">Loading the connection…</p>
        : !state.supported ? <p className={`${styles.sectionBody} ${body}`}>Antigravity is unavailable on this platform.</p>
        : <>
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
          <div className={`${styles.sectionBody} space-y-3 empty:hidden`}>
            {adding && <form className="space-y-2 rounded-md bg-[var(--settings-canvas)] p-3" onSubmit={event => { event.preventDefault(); void perform('sign-in', { label }); }}>
              <label htmlFor="antigravity-account-label" className={`block ${body}`}>Account label (optional)</label>
              <div className="flex flex-wrap items-center gap-2">
                <input id="antigravity-account-label" value={label} onChange={event => setLabel(event.target.value)} autoComplete="off" maxLength={80}
                  placeholder="Personal or work" className={`${styles.field} basis-40`} />
                <button type="submit" disabled={busy || !state.version} className={button}>Sign in with Google</button>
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
        </>}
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

    {state?.version && connected.length > 0 && <section data-settings-search-target="antigravity-models" tabIndex={-1} className={styles.section}>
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
    { id: 'antigravity', name: SUBSCRIPTION_PROVIDER_NAMES.antigravity, connected: connectedAccounts > 0,
      status: antigravity?.activity === 'checking-cli' ? 'Checking CLI…'
        : antigravity?.activity === 'installing'
          ? (antigravity.download?.phase === 'verifying' ? 'Verifying…'
            : antigravity.download?.phase === 'extracting' ? 'Extracting…'
              : antigravity.download?.percent != null ? `Downloading ${antigravity.download.percent}%`
                : 'Downloading…')
          : antigravity?.cliUpdateVersion ? 'Update available' : connectedAccounts ? `${connectedAccounts} connected` : antigravity?.version ? 'Ready to connect'
            : antigravity?.cliChecked ? 'CLI required' : 'Set up' },
    ...NATIVE_PROVIDERS.map(id => {
      const status = native?.providers[id];
      const connected = status?.accounts.filter(account => account.connected).length ?? 0;
      const missingCli = status?.cliChecked && !status.version;
      return { id, name: SUBSCRIPTION_PROVIDER_NAMES[id], connected: connected > 0 && !missingCli,
        status: status?.activity === 'checking-cli' ? 'Checking CLI…' : status?.activity === 'installing' ? 'Downloading…'
          : status?.cliUpdateVersion ? 'Update available' : missingCli ? 'CLI required' : connected ? connected + ' connected'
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
