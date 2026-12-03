'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, CircleCheck, Download, LoaderCircle, LogOut, RefreshCw, UserPlus } from 'lucide-react';
import { desktopNativeProvider, requestNativeProvider, useNativeProviders } from '../../lib/native-provider-client';
import { NATIVE_PROVIDER_INFO, type NativeProvider, type NativeProviderRequest } from '../../lib/native-provider-contract';
import { ProviderIconAsset } from '../ui/provider-icon';
import { SubscriptionCliSetup } from './subscription-cli-setup';
import styles from './subscription-providers.module.css';

const button = styles.button;
const field = styles.field;
const muted = styles.bodyText;

export function NativeSubscriptionSettings({ provider }: { provider: NativeProvider }) {
  const state = useNativeProviders()?.providers[provider];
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
  const connected = state?.accounts.filter(account => account.connected) ?? [];
  const busy = sending || Boolean(state?.activity);
  const inUse = state?.accounts.some(account => account.runningTurns > 0);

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
          <h4 className={styles.sectionTitle}>{meta.name}</h4>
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
          {cli ? <SubscriptionCliSetup name={meta.name} version={state.version} updateVersion={updateVersion} executable={state.binaryPath}
            checked={cliChecked} checking={state.activity === 'checking-cli'} installing={installing}
            disabled={busy || Boolean(inUse)}
            onFind={() => void perform({ action: 'detect' })}
            onUsePath={binaryPath => void perform({ action: 'binary', binaryPath })}
            installAction={installAction}
          /> : <p className={`${styles.sectionBody} ${muted}`}>The Cursor runtime is included with EterX.</p>}
          {connecting && <form className={`${styles.sectionBody} space-y-3`} onSubmit={event => {
            event.preventDefault();
            void perform({ action: 'sign-in', accountId, label: label.trim(), apiKey: method === 'api-key' ? apiKey.trim() : undefined });
          }}>
            {!accountId && <label className={'flex flex-col gap-1.5 ' + muted}>
              Account label (optional)
              <input className={field} value={label} maxLength={80} autoComplete="off" placeholder="Personal or work" onChange={event => setLabel(event.target.value)} />
            </label>}
            {meta.apiKey && <div className="flex flex-wrap gap-2" aria-label="Sign-in method">
              <button type="button" aria-pressed={method === 'browser'} className={button} onClick={() => { setMethod('browser'); setApiKey(''); }}>Browser sign-in</button>
              <button type="button" aria-pressed={method === 'api-key'} className={button} onClick={() => setMethod('api-key')}>API key</button>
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
          </form>}
          {state.activity && state.activity !== 'checking-cli' && state.activity !== 'installing' && <div className={`${styles.sectionBody} space-y-2`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className={'flex items-center gap-2 ' + muted} role="status">
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                {state.activity === 'sign-in' ? 'Waiting for ' + meta.auth + ' sign-in…' : state.activity === 'refresh' ? 'Refreshing provider…' : 'Signing out…'}
              </p>
              {state.activity === 'sign-in' && <button type="button" className={button} disabled={sending}
                onClick={() => void perform({ action: 'cancel' })}>Cancel</button>}
            </div>
            {state.authorizationUrl && <div className="flex flex-wrap items-center gap-2">
              <a href={state.authorizationUrl} target="_blank" rel="noreferrer" className={button}>
                Open {meta.auth} sign-in<ArrowUpRight size={13} aria-hidden="true" />
              </a>
              {state.deviceCode && <p className={muted}>Enter code <code className="select-all rounded bg-[var(--muted)] px-2 py-1 font-semibold text-[var(--foreground)]">{state.deviceCode}</code></p>}
            </div>}
          </div>}
          {state.accounts.length > 0 && <ul className={styles.list} aria-label={meta.name + ' accounts'}>
            {state.accounts.map(account => {
              const active = claudeCode && account.connected && account.id === state.activeAccountId;
              return <li className={styles.accountRow} key={account.id}>
                <div className="min-w-0">
                  <p className={`flex items-center gap-1.5 ${styles.rowTitle}`}>
                    {account.connected && <CircleCheck size={13} className="text-emerald-500" aria-hidden="true" />}{account.label}
                  </p>
                  <p className={'mt-0.5 ' + muted}>{active ? 'Active account' : account.connected ? (account.method === 'api-key' ? 'API key connected' : 'Connected') : 'Sign-in required'}
                    {account.runningTurns > 0 && ' · ' + account.runningTurns + (account.runningTurns === 1 ? ' turn running' : ' turns running')}</p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {!account.connected && <button className={button} type="button" disabled={busy || !runtimeAvailable}
                    onClick={() => {
                      if (account.linkedCli) void perform({ action: 'link-cli', accountId: account.id });
                      else add(account.id);
                    }}>Reconnect</button>}
                  {claudeCode && account.connected && !active && <button className={button} type="button" disabled={busy}
                    onClick={() => void perform({ action: 'switch', accountId: account.id })}>Use account</button>}
                  {account.connected && <button className={button} type="button" disabled={busy || !runtimeAvailable}
                    onClick={() => void perform({ action: 'refresh', accountId: account.id })}><RefreshCw size={13} aria-hidden="true" />Refresh models</button>}
                  {(account.connected || account.linkedCli) && <button className={button} type="button" disabled={busy || account.runningTurns > 0}
                    onClick={() => void perform({ action: 'sign-out', accountId: account.id })}><LogOut size={13} aria-hidden="true" />
                    {account.linkedCli ? 'Disconnect' : 'Sign out'}</button>}
                </div>
              </li>;
            })}
          </ul>}
        </>}
      {(error || state?.error) && <p role="alert" className={`${styles.sectionBody} text-xs text-[var(--destructive)]`}>{error || state?.error}</p>}
    </section>
    {connected.length > 0 && <section tabIndex={-1} data-settings-search-target={provider + '-models'} className={styles.section}>
      <header className={styles.sectionHeader}>
        <div>
          <h4 className={styles.sectionTitle}>Available models</h4>
          <p className={styles.sectionDescription}>{claudeCode
            ? state?.activeAccountId ? `${state.models.length} for the active account` : 'Choose an active account'
            : `${state?.models.length ?? 0} across connected accounts`}</p>
        </div>
      </header>
      {state?.models.length ? <ul className={`eterx-scrollbar ${styles.list} ${styles.modelList}`}>
        {state.models.map(model => <li key={model.id} className={`${styles.row} ${styles.modelRow}`}>
          <ProviderIconAsset provider={provider} className="size-4" /><span className={styles.rowTitle}>{model.label}</span>
        </li>)}
      </ul> : state?.activeAccountId && <p className={`${styles.sectionBody} ${muted}`}>No models are available for this account.</p>}
    </section>}
  </div>;
}
