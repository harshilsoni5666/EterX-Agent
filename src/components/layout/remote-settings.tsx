'use client';

import { useEffect, useId, useRef, useState } from 'react';
import * as Select from '@radix-ui/react-select';
import { Check, ChevronDown, ChevronRight, ChevronUp, Cloud, ExternalLink, Globe, LoaderCircle, Network, QrCode, ShieldCheck, Smartphone, Wifi } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import styles from './remote-settings.module.css';
import { isAppVisible, subscribeVisibleInterval } from '../../lib/app-visibility';

type Zone = { id: string; name: string };
type State = {
  interfaces: { name: string; address: string }[];
  devices: { id: string; name: string; pairedAt: number; lastSeen: number; kind?: 'machine' }[];
  configured: boolean; online: boolean; disabling: boolean; stage: string; error: string;
  method?: string; url?: string; zones?: Zone[];
  account?: { email: string; name?: string } | null;
  pairing?: { uri: string; expires: number; kind?: 'machine' } | null;
};
type Bridge = {
  remoteAccess?: (input: Record<string, string>) => Promise<State>;
  getBackgroundSettings?: () => Promise<{ keepRuntime: boolean }>;
  onBackgroundSettingsChange?: (listener: (value: { keepRuntime: boolean }) => void) => () => void;
  setBackgroundMode?: (mode: 'runtime', enabled: boolean) => Promise<{ ok: boolean; error?: string; policy: { keepRuntime: boolean } }>;
  openExternal: (url: string) => void;
};
const desktop = () => (window as unknown as { electronAPI?: Bridge }).electronAPI;
const explain = (e: unknown) => e instanceof Error ? e.message.replace(/^Error invoking remote method .*?Error: /, '') : 'Could not reach the desktop.';

function RemoteSelect({ label, value, options, disabled, placeholder, align = 'start', className, onChange }: {
  label: string;
  value: string;
  options: { value: string; name: string; address?: string }[];
  disabled: boolean;
  placeholder?: string;
  align?: 'start' | 'center' | 'end';
  className?: string;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const selected = options.find(option => option.value === value);
  const SelectedIcon = selected ? (!selected.address ? Globe : /wi-?fi|wlan/i.test(selected.name) ? Wifi : Network) : null;
  const isDisabled = disabled || !options.length;
  return <div className={className ? `${styles.field} ${className}` : styles.field}>
    <label htmlFor={id} className={label === 'Domain' ? 'sr-only' : styles.fieldLabel}>{label}</label>
    <Select.Root value={value} onValueChange={onChange} disabled={isDisabled}>
      <Select.Trigger id={id} className={styles.trigger}>
        {selected && SelectedIcon ? (
          <Select.Value>
            <span className={styles.value}>
              <SelectedIcon size={15} className={styles.valueIcon} aria-hidden="true" />
              <span className={styles.valueName}>{selected.name}</span>
              {selected.address && <span className={styles.address}>{selected.address}</span>}
            </span>
          </Select.Value>
        ) : (
          <Select.Value placeholder={placeholder} />
        )}
        <Select.Icon asChild><ChevronDown size={15} className={styles.chevron} aria-hidden="true" /></Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content position="popper" align={align} sideOffset={6} collisionPadding={12} data-settings-select-menu="true" className={styles.menu}>
          <Select.ScrollUpButton className={styles.scrollButton}>
            <ChevronUp size={14} aria-hidden="true" />
          </Select.ScrollUpButton>
          <Select.Viewport className={styles.viewport}>
            {options.map(option => {
              const Icon = !option.address ? Globe : /wi-?fi|wlan/i.test(option.name) ? Wifi : Network;
              const active = option.value === value;
              return <Select.Item
                key={option.value}
                value={option.value}
                textValue={option.address ? `${option.name} ${option.address}` : option.name}
                data-active={active}
                className={styles.option}
              >
                <Icon size={15} className={styles.optionIcon} aria-hidden="true" />
                <span className={styles.optionCopy}>
                  <Select.ItemText>{option.name}</Select.ItemText>
                  {option.address && <span className={styles.optionAddress}>{option.address}</span>}
                </span>
                <Select.ItemIndicator asChild>
                  <Check size={14} className={styles.check} aria-hidden="true" />
                </Select.ItemIndicator>
              </Select.Item>;
            })}
          </Select.Viewport>
          <Select.ScrollDownButton className={styles.scrollButton}>
            <ChevronDown size={14} aria-hidden="true" />
          </Select.ScrollDownButton>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  </div>;
}

function PairPhone({ pairing, onAction }: {
  pairing: NonNullable<State['pairing']>;
  onAction: (action: 'pair' | 'cancel') => void;
}) {
  const [copied, setCopied] = useState('');
  const [failed, setFailed] = useState(false);
  const params = new URL(pairing.uri).searchParams;
  const address = params.get('host') ?? '';
  const code = params.get('code') ?? '';
  const seconds = Math.max(0, Math.ceil((pairing.expires - Date.now()) / 1000));
  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      setFailed(false);
    } catch { setFailed(true); }
  }
  const copyButton = (label: string, value: string) => (
    <button disabled={!seconds || !value} onClick={() => void copy(label, value)}>
      {copied === label ? <><Check size={14}/>Copied {label}</> : 'Copy ' + label}
    </button>
  );
  return <div className={styles.pair}>
    <QRCodeSVG value={pairing.uri} size={184} marginSize={4} level="M" title="One-time EterX pairing code"/>
    <div className={styles.stack}>
      <strong>Pair your phone</strong>
      <p>In EterX Remote, tap Add computer, then Tap to scan. Check that the address matches before you pair.</p>
      <small>Single use · expires in {Math.floor(seconds / 60)}m {seconds % 60}s</small>
      {copyButton('pairing link', pairing.uri)}
      <details className={styles.details}>
        <summary className={styles.summary}>
          <ChevronRight size={14} className={styles.disclosureIcon} aria-hidden="true" />
          <span>Enter the address and code manually</span>
        </summary>
        <div className={`${styles.stack} ${styles.detailsBody}`}>
          <div>Address<code>{address}</code></div>
          <div>One-time code<code>{code}</code></div>
          <div className={styles.row}>{copyButton('address', address)}{copyButton('code', code)}</div>
        </div>
      </details>
      {failed && <p role="alert" className={styles.danger}>Clipboard unavailable. Scan the QR code or enter the details above.</p>}
      <div className={styles.row}><button onClick={() => onAction('pair')}>New code</button><button onClick={() => onAction('cancel')}>Cancel</button></div>
    </div>
  </div>;
}

export function RemoteSettings() {
  const [state, setState] = useState<State>();
  const [keepRunning, setKeepRunning] = useState<boolean>();
  const [savingBackground, setSavingBackground] = useState(false);
  const [method, setMethod] = useState('eterx-connect');
  const [address, setAddress] = useState('');
  const [token, setToken] = useState('');
  const [zones, setZones] = useState<Zone[]>([]);
  const [zone, setZone] = useState('');
  const [prefix, setPrefix] = useState('eterx');
  const [busy, setBusy] = useState('');
  const [failure, setFailure] = useState('');
  const [confirm, setConfirm] = useState('');
  const pending = useRef(0);
  const hostnameInputId = useId();
  useEffect(() => {
    const bridge = desktop();
    if (!bridge?.getBackgroundSettings || !bridge.setBackgroundMode) return;
    let active = true;
    let updated = false;
    const off = bridge.onBackgroundSettingsChange?.(policy => {
      updated = true;
      if (active) setKeepRunning(policy.keepRuntime);
    });
    void bridge.getBackgroundSettings().then(policy => {
      if (active && !updated) setKeepRunning(policy.keepRuntime);
    }).catch(() => {});
    return () => { active = false; off?.(); };
  }, []);
  async function keepRemoteAvailable() {
    const save = desktop()?.setBackgroundMode;
    if (!save || savingBackground) return;
    setSavingBackground(true);
    setFailure('');
    try {
      const result = await save('runtime', true);
      setKeepRunning(result.policy.keepRuntime);
      if (!result.ok) setFailure(result.error || 'Could not update background settings.');
    } catch (error) { setFailure(explain(error)); }
    finally { setSavingBackground(false); }
  }
  useEffect(() => {
    let active = true;
    let loading = false;
    const refresh = async () => {
      if (!active || loading || !isAppVisible()) return;
      const call = desktop()?.remoteAccess;
      const version = pending.current;
      if (!call) return setFailure('Open Settings in the EterX desktop app to manage remote access.');
      loading = true;
      try {
        const next = await call({ action: 'status' });
        if (active && pending.current === version) setState(next);
      } catch (e) { if (active && pending.current === version) setFailure(explain(e)); }
      finally { loading = false; }
    };
    void refresh();
    const stopPolling = subscribeVisibleInterval(refresh, busy || state?.pairing || state?.stage ? 800 : 5000);
    return () => { active = false; stopPolling(); };
  }, [busy, !!state?.pairing, !!state?.stage]);

  async function act(action: string, fields: Record<string, string> = {}) {
    const call = desktop()?.remoteAccess;
    if (!call || busy) return;
    pending.current++;
    setBusy(action);
    setFailure('');
    setConfirm('');
    try {
      const next = await call({ action, ...fields });
      setState(next);
      if (next.zones) { setZones(next.zones); setZone(next.zones[0]?.id ?? ''); }
      if (action === 'enable' || action === 'disable' || action === 'cancel') setZones([]);
      setToken('');
    } catch (e) { setFailure(explain(e)); }
    finally { pending.current++; setBusy(''); }
  }
  async function cancelOperation() {
    const call = desktop()?.remoteAccess;
    if (!call) return;
    try { setState(await call({ action: 'cancel' })); } catch (e) { setFailure(explain(e)); }
  }
  const network = (address ? state?.interfaces.find(n => n.address === address) : state?.interfaces[0])?.address ?? '';
  const connectMode = method === 'eterx-connect';
  const cloud = method === 'cloudflare';
  const locked = !!busy || !!state?.stage;
  const phase = state?.online ? 2 : locked || state?.configured || zones.length ? 1 : 0;
  const tokenInput = <div className={styles.stack}>
    <p>Use a scoped token with Account → Cloudflare Tunnel → Edit and Zone → DNS → Edit. EterX reads your zone names to list domains.</p>
    <div className={styles.row}>
      <input aria-label="Cloudflare API token" type="password" autoComplete="off" placeholder="Cloudflare API token" value={token} onChange={e => setToken(e.target.value)} />
      <button onClick={() => desktop()?.openExternal('https://dash.cloudflare.com/profile/api-tokens')}>Create token <ExternalLink size={13}/></button>
    </div>
  </div>;
  return <section className={styles.root} data-settings-search-target="remote-access" tabIndex={-1}>
    <div className={styles.row}>
      <h2>Remote access</h2>
      {state && <span className={state.online ? styles.online : ''}>{state.online ? '● Online' : state.configured ? 'Offline' : 'Off'}</span>}
    </div>
    <p>Use your phone to follow chats, or pair another desktop in Machines to run tasks on this computer.</p>
    {(!state?.configured || locked) && <ol className={styles.steps}>
      {['Connection', 'Set up', 'Pair phone'].map((label, index) => <li key={label} aria-current={phase === index ? 'step' : undefined}>
        <span>{index < phase ? <Check size={12}/> : index + 1}</span>{label}
      </li>)}
    </ol>}
    {(failure || state?.error) && <p role="alert" className={styles.danger}>{failure || state?.error}</p>}
    {locked && <div role="status" className={styles.progress}>
      <LoaderCircle className="animate-spin" size={16}/>
      <span style={{ flex: 1 }}>{state?.stage || (busy === 'zones' ? 'Loading domains' : 'Updating remote access')}</span>
      {state?.stage && <button type="button" onClick={() => void cancelOperation()}>Cancel</button>}
    </div>}
    {state && !state.configured && <fieldset disabled={locked} className={styles.stack}>
      <div className={styles.group}>
        {[
          { id: 'eterx-connect', Icon: ShieldCheck, title: 'Sign in with EterX-Connect', text: 'Sign in with Google for automatic HTTPS remote access—no Cloudflare account needed.' },
          { id: 'cloudflare', Icon: Cloud, title: 'My Cloudflare account', text: 'Connect over HTTPS with a domain managed by Cloudflare.' },
          { id: 'lan', Icon: Network, title: 'Local network / VPN', text: 'Connect on the same trusted network or through your VPN.' },
        ].map(({ id, Icon, title, text }) => <button key={id} aria-pressed={method === id} className={styles.choice}
          onClick={() => { setMethod(id); setFailure(''); setToken(''); }}>
          <Icon size={19}/><span><strong>{title}</strong><small>{text}</small></span>{method === id && <Check size={16}/>}
        </button>)}
      </div>
      {connectMode ? (
        <>
          <p>EterX will open Google sign-in in your browser, assign your private EterX-Connect HTTPS tunnel automatically, and sync with EterX Remote when signed into the same Google account.</p>
          <p><strong>Early access:</strong> EterX-Connect is currently available to approved testers. To request access, open Help → Feedback / Bug Report from the EterX top menu and include the email address associated with your account. We’ll review your request and add approved testers.</p>
        </>
      ) : !cloud ? <>
        <RemoteSelect label="Network" value={network} onChange={setAddress} disabled={locked}
          placeholder={state.interfaces.length ? 'Choose a network' : 'Join a private network first'}
          options={state.interfaces.map(n => ({ ...n, value: n.address }))} />
        <p>Local mode uses HTTP. Choose an encrypted VPN for privacy on shared networks.</p>
      </> : !zones.length ? tokenInput : <>
        <div className={styles.field}>
          <label htmlFor={hostnameInputId} className={styles.fieldLabel}>Hostname</label>
          <div className={styles.hostnameRow}>
            <input id={hostnameInputId} className={styles.hostnameInput} aria-label="Subdomain" value={prefix} maxLength={63} onChange={e => setPrefix(e.target.value)}/>
            <span className={styles.hostnameDot} aria-hidden="true">.</span>
            <RemoteSelect label="Domain" value={zone} onChange={setZone} disabled={locked} align="end" className={styles.domainField}
              options={zones.map(z => ({ name: z.name, value: z.id }))} />
            <button onClick={() => void act('cancel')}>Change account</button>
          </div>
        </div>
        <p>EterX will install cloudflared on this computer and create a tunnel and DNS record in your account.</p>
      </>}
      <div className={styles.row}>
        <button className={styles.primary} disabled={connectMode ? false : cloud ? zones.length ? !prefix.trim() : !token.trim() : !network}
          onClick={() => {
            if (connectMode) void act('enable', { method: 'eterx-connect' });
            else if (cloud && !zones.length) void act('zones', { token });
            else void act('enable', { method, address: network, zone, prefix });
          }}>
          {connectMode ? 'Sign in with EterX-Connect' : cloud && !zones.length ? 'Connect Cloudflare' : cloud ? 'Set up tunnel' : 'Enable remote access'}
        </button>
      </div>
    </fieldset>}
    {state?.configured && !locked && <>
      {keepRunning !== undefined && <div className={styles.item}>
        <Smartphone size={18}/>
        <span>
          <strong>{keepRunning ? 'Available in the background' : 'Closing the last window disconnects paired devices'}</strong>
          <small>{keepRunning
            ? 'Active chats and live streams stay available to paired devices, even if you connect after closing the window. Quit EterX to disconnect.'
            : 'Keep EterX running after closing to continue remote chats. This uses the app’s Background companion setting.'}</small>
        </span>
        {!keepRunning && <button disabled={savingBackground} onClick={() => void keepRemoteAvailable()}>
          {savingBackground ? 'Saving…' : 'Keep running'}
        </button>}
      </div>}
      <div className={styles.group}>
        <div className={styles.item}>
          {state.method === 'lan' ? <Network size={18}/> : state.method === 'eterx-connect' ? <ShieldCheck size={18}/> : <Cloud size={18}/>}
          <span>
            <strong>
              {state.method === 'lan' ? 'Local network / VPN' : state.method === 'eterx-connect' ? 'EterX-Connect' : 'Cloudflare Tunnel'}
            </strong>
            {!!state.account?.email && <small>Signed in as {state.account.email}</small>}
            <small>{state.url}</small>
          </span>
          {state.online && !state.pairing && <button onClick={() => void act('pair')}><QrCode size={15}/>Pair phone</button>}
        </div>
      </div>
      {!state.online && <div className={styles.stack}>
        {state.method === 'cloudflare' && (
          <details className={styles.details}>
            <summary className={styles.summary}>
              <ChevronRight size={14} className={styles.disclosureIcon} aria-hidden="true" />
              <span>Replace Cloudflare token</span>
            </summary>
            <div className={styles.detailsBody}>{tokenInput}</div>
          </details>
        )}
        <div className={styles.row}>
          {state.method === 'eterx-connect' && <button onClick={() => void act('reauth')}>Sign in again</button>}
          <button onClick={() => void act('retry', { token })}>{state.disabling ? 'Retry cleanup' : 'Reconnect'}</button>
        </div>
      </div>}
      {state.pairing?.kind === 'machine' ? <p>A machine link is active. Open Machines to copy or cancel it.</p>
        : state.pairing && <PairPhone key={state.pairing.expires} pairing={state.pairing} onAction={action => void act(action)}/>}
      <h3>Paired devices</h3>
      {!state.devices.length && <p>{state.method === 'eterx-connect' ? 'Sign in with EterX-Connect on your phone to connect automatically, or tap Pair phone for QR.' : 'No devices paired yet.'}</p>}
      <div className={styles.group}>{state.devices.map(d => <div key={d.id} className={styles.item}>
        {d.kind === 'machine' ? <Network size={18}/> : <Smartphone size={18}/>}<span><strong>{d.name}</strong><small>Last connected {new Date(d.lastSeen).toLocaleString()}</small></span>
        {confirm === d.id && <button onClick={() => setConfirm('')}>Cancel</button>}
        <button className={styles.danger} onClick={() => confirm === d.id ? void act('revoke', { id: d.id }) : setConfirm(d.id)}>
          {confirm === d.id ? 'Confirm revoke' : 'Revoke'}</button>
      </div>)}</div>
      {!state.disabling && <div className={styles.stack}>
        {confirm === 'disable' && <p>All devices will disconnect and need to pair again.{(state.method === 'cloudflare' || state.method === 'eterx-connect') && ' EterX will delete its tunnel and DNS record.'}</p>}
        <div className={styles.row}>
          <button className={styles.danger} onClick={() => confirm === 'disable' ? void act('disable') : setConfirm('disable')}>
            {confirm === 'disable' ? 'Confirm disable' : 'Disable remote access'}</button>
          {confirm === 'disable' && <button onClick={() => setConfirm('')}>Cancel</button>}
        </div>
      </div>}
    </>}
  </section>;
}
