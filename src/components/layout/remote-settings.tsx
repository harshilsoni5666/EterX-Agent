'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Cloud, ExternalLink, LoaderCircle, Network, QrCode, Smartphone } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import styles from './remote-settings.module.css';

type Zone = { id: string; name: string };
type State = {
  interfaces: { name: string; address: string }[];
  devices: { id: string; name: string; pairedAt: number; lastSeen: number }[];
  configured: boolean; online: boolean; disabling: boolean; stage: string; error: string;
  method?: string; url?: string; zones?: Zone[];
  pairing?: { uri: string; expires: number } | null;
};
type Bridge = {
  remoteAccess?: (input: Record<string, string>) => Promise<State>;
  openExternal: (url: string) => void;
};
const desktop = () => (window as unknown as { electronAPI?: Bridge }).electronAPI;
const explain = (e: unknown) => e instanceof Error ? e.message.replace(/^Error invoking remote method .*?Error: /, '') : 'Could not reach the desktop.';

export function RemoteSettings() {
  const [state, setState] = useState<State>();
  const [method, setMethod] = useState('lan');
  const [address, setAddress] = useState('');
  const [token, setToken] = useState('');
  const [zones, setZones] = useState<Zone[]>([]);
  const [zone, setZone] = useState('');
  const [prefix, setPrefix] = useState('eterx');
  const [busy, setBusy] = useState('');
  const [failure, setFailure] = useState('');
  const [confirm, setConfirm] = useState('');
  const pending = useRef(0);
  useEffect(() => {
    let active = true;
    const refresh = async () => {
      const call = desktop()?.remoteAccess;
      const version = pending.current;
      if (!call) return setFailure('Open Settings in the EterX desktop app to manage remote access.');
      try {
        const next = await call({ action: 'status' });
        if (active && pending.current === version) setState(next);
      } catch (e) { if (active) setFailure(explain(e)); }
    };
    void refresh();
    const interval = setInterval(refresh, busy || state?.pairing || state?.stage ? 800 : 5000);
    return () => { active = false; clearInterval(interval); };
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
      if (next.zones) { setZones(next.zones); setZone(next.zones[0].id); }
      if (action === 'enable' || action === 'disable' || action === 'cancel') setZones([]);
      setToken('');
    } catch (e) { setFailure(explain(e)); }
    finally { pending.current++; setBusy(''); }
  }
  const network = address || state?.interfaces[0]?.address || '';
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
    <p>Use your phone to follow chats, send instructions, review changes and approve actions on this computer.</p>
    {(!state?.configured || locked) && <ol className={styles.steps}>
      {['Connection', 'Set up', 'Pair phone'].map((label, index) => <li key={label} aria-current={phase === index ? 'step' : undefined}>
        <span>{index < phase ? <Check size={12}/> : index + 1}</span>{label}
      </li>)}
    </ol>}
    {(failure || state?.error) && <p role="alert" className={styles.danger}>{failure || state?.error}</p>}
    {locked && <div role="status" className={styles.progress}>
      <LoaderCircle className="animate-spin" size={16}/>{state?.stage || (busy === 'zones' ? 'Loading domains' : 'Updating remote access')}
    </div>}
    {state && !state.configured && <fieldset disabled={locked} className={styles.stack}>
      <div className={styles.group}>
        {[
          { id: 'lan', Icon: Network, title: 'Local network / VPN', text: 'Connect on the same trusted network or through your VPN.' },
          { id: 'cloudflare', Icon: Cloud, title: 'My Cloudflare account', text: 'Connect over HTTPS with a domain managed by Cloudflare.' },
        ].map(({ id, Icon, title, text }) => <button key={id} aria-pressed={method === id} className={styles.choice}
          onClick={() => { setMethod(id); setFailure(''); setToken(''); }}>
          <Icon size={19}/><span><strong>{title}</strong><small>{text}</small></span>{method === id && <Check size={16}/>}
        </button>)}
      </div>
      {!cloud ? <>
        <label>Network
          <select value={network} onChange={e => setAddress(e.target.value)}>
            {!network && <option value="">Join a private network first</option>}
            {state.interfaces.map(n => <option key={n.address} value={n.address}>{n.name} · {n.address}</option>)}
          </select>
        </label>
        <p>Local mode uses HTTP. Choose an encrypted VPN for privacy on shared networks.</p>
      </> : !zones.length ? tokenInput : <>
        <label>Hostname</label>
        <div className={styles.row}>
          <input aria-label="Subdomain" value={prefix} maxLength={63} onChange={e => setPrefix(e.target.value)}/>
          <span>.</span>
          <select aria-label="Domain" value={zone} onChange={e => setZone(e.target.value)}>
            {zones.map(z => <option key={z.id} value={z.id}>{z.name}</option>)}
          </select>
          <button onClick={() => void act('cancel')}>Change account</button>
        </div>
        <p>EterX will install cloudflared on this computer and create a tunnel and DNS record in your account.</p>
      </>}
      <div className={styles.row}>
        <button className={styles.primary} disabled={cloud ? zones.length ? !prefix.trim() : !token.trim() : !network}
          onClick={() => cloud && !zones.length ? void act('zones', { token }) : void act('enable', { method, address: network, zone, prefix })}>
          {cloud && !zones.length ? 'Connect Cloudflare' : cloud ? 'Set up tunnel' : 'Enable remote access'}
        </button>
      </div>
    </fieldset>}
    {state?.configured && !locked && <>
      <div className={styles.group}>
        <div className={styles.item}>
          {state.method === 'lan' ? <Network size={18}/> : <Cloud size={18}/>}
          <span><strong>{state.method === 'lan' ? 'Local network / VPN' : 'Cloudflare Tunnel'}</strong><small>{state.url}</small></span>
          {state.online && !state.pairing && <button onClick={() => void act('pair')}><QrCode size={15}/>Pair phone</button>}
        </div>
      </div>
      {!state.online && <div className={styles.stack}>
        {state.method === 'cloudflare' && <details><summary>Replace Cloudflare token</summary>{tokenInput}</details>}
        <button onClick={() => void act('retry', { token })}>{state.disabling ? 'Retry cleanup' : 'Reconnect'}</button>
      </div>}
      {state.pairing && <div className={styles.pair}>
        <QRCodeSVG value={state.pairing.uri} size={184} marginSize={4} level="M" title="One-time pairing code"/>
        <div className={styles.stack}>
          <strong>Pair your phone</strong>
          <p>Open EterX Remote, choose Add computer, then Scan QR. Confirm the address on your phone.</p>
          <small>Single use · expires in {Math.max(0, Math.ceil((state.pairing.expires - Date.now()) / 1000))}s</small>
          <button onClick={() => void navigator.clipboard.writeText(state.pairing!.uri).catch(() => setFailure('Could not copy the pairing link. Scan the QR code instead.'))}>Copy pairing link</button>
          <div className={styles.row}><button onClick={() => void act('pair')}>New code</button><button onClick={() => void act('cancel')}>Cancel</button></div>
        </div>
      </div>}
      <h3>Paired phones</h3>
      {!state.devices.length && <p>No phones paired yet.</p>}
      <div className={styles.group}>{state.devices.map(d => <div key={d.id} className={styles.item}>
        <Smartphone size={18}/><span><strong>{d.name}</strong><small>Last connected {new Date(d.lastSeen).toLocaleString()}</small></span>
        {confirm === d.id && <button onClick={() => setConfirm('')}>Cancel</button>}
        <button className={styles.danger} onClick={() => confirm === d.id ? void act('revoke', { id: d.id }) : setConfirm(d.id)}>
          {confirm === d.id ? 'Confirm revoke' : 'Revoke'}</button>
      </div>)}</div>
      {!state.disabling && <div className={styles.stack}>
        {confirm === 'disable' && <p>All phones will disconnect and need to pair again.{state.method === 'cloudflare' && ' EterX will delete its tunnel and DNS record.'}</p>}
        <div className={styles.row}>
          <button className={styles.danger} onClick={() => confirm === 'disable' ? void act('disable') : setConfirm('disable')}>
            {confirm === 'disable' ? 'Confirm disable' : 'Disable remote access'}</button>
          {confirm === 'disable' && <button onClick={() => setConfirm('')}>Cancel</button>}
        </div>
      </div>}
    </>}
  </section>;
}
