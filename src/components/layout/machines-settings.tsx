'use client';

import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  ArrowDown, ArrowUp, Check, ChevronRight, ClipboardPaste, Copy, Eye, EyeOff, LaptopMinimal,
  Link2, LoaderCircle, Monitor, Plus, RefreshCw, ShieldAlert, ShieldCheck, Square, Star,
  Trash2, X,
} from 'lucide-react';
import { subscribeVisibleInterval } from '../../lib/app-visibility';
import {
  checkMachines, formatMachineBytes, isMachineTaskLive, machineCommand, machineError,
  machineStatus, refreshMachines, routeKindLabel, sortMachines, useMachines,
  type HostResources, type Machine, type MachinePendingApproval, type MachinePermissions,
  type MachineRoute, type MachineRouteKind,
} from '../../lib/machines';
import styles from './remote-settings.module.css';
import ui from './machines.module.css';

type HostDevice = {
  id: string;
  name: string;
  kind?: 'machine';
  lastSeen: number;
  dpop?: boolean;
  verificationCode?: string;
  permissions?: MachinePermissions;
};

type HostEndpoint = { origin: string; kind: MachineRouteKind; label?: string };

type HostPendingApproval = {
  id: string;
  name: string;
  verificationCode: string;
  createdAt: number;
  expires: number;
  dpop?: boolean;
};

type Host = {
  online: boolean;
  configured: boolean;
  method?: string;
  url?: string;
  endpoints?: HostEndpoint[];
  requireMachineApproval?: boolean;
  privateNetwork?: boolean;
  pendingApprovals?: HostPendingApproval[];
  pairing?: { kind?: 'machine'; uri: string; expires: number };
  devices: HostDevice[];
};

function hostCommand(action: string, extra: Record<string, unknown> = {}) {
  const api = (window as unknown as { electronAPI: { remoteAccess(input: Record<string, unknown>): Promise<Host> } }).electronAPI;
  return api.remoteAccess({ action, ...extra });
}

function ResourceStrip({ resources }: { resources: HostResources }) {
  const memUsed = Math.max(0, resources.totalMemoryBytes - resources.availableMemoryBytes);
  const memPct = resources.totalMemoryBytes > 0 ? Math.min(100, Math.round((memUsed / resources.totalMemoryBytes) * 100)) : 0;
  const cpuPct = resources.cpuUtilization != null ? Math.min(100, Math.round(resources.cpuUtilization * 100)) : null;
  const diskPct = resources.disk && resources.disk.totalBytes > 0
    ? Math.min(100, Math.round((resources.disk.usedBytes / resources.disk.totalBytes) * 100))
    : null;
  const level = (p: number | null) => p === null ? undefined : p >= 90 ? 'high' : p >= 75 ? 'warn' : undefined;
  return <div className={ui.miniLoad} aria-label="Host resources">
    <div className={ui.miniLoadItem}>
      <span><span>CPU</span><strong>{cpuPct === null ? `${resources.cpuCount}c` : `${cpuPct}%`}</strong></span>
      <div className={ui.miniBar} data-level={level(cpuPct)}><i style={{ width: `${cpuPct ?? 0}%` }} /></div>
    </div>
    <div className={ui.miniLoadItem}>
      <span><span>Memory</span><strong>{memPct}%</strong></span>
      <div className={ui.miniBar} data-level={level(memPct)}><i style={{ width: `${memPct}%` }} /></div>
    </div>
    <div className={ui.miniLoadItem}>
      <span><span>Disk</span><strong>{diskPct === null ? '—' : `${diskPct}%`}</strong></span>
      <div className={ui.miniBar} data-level={level(diskPct)}><i style={{ width: `${diskPct ?? 0}%` }} /></div>
    </div>
  </div>;
}

function ShareMachine({ name, onOpenRemote }: { name: string; onOpenRemote: () => void }) {
  const [host, setHost] = useState<Host>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [copied, setCopied] = useState('');
  const [reveal, setReveal] = useState(false);
  const [revoke, setRevoke] = useState('');
  const [revokeAllConfirm, setRevokeAllConfirm] = useState(false);
  const [openPerms, setOpenPerms] = useState('');

  const pairing = host?.pairing?.kind === 'machine' ? host.pairing : undefined;
  const watchingFast = Boolean(pairing || host?.pendingApprovals?.length);
  const seconds = Math.max(0, Math.ceil(((pairing?.expires || 0) - Date.now()) / 1000));
  const machineDevices = (host?.devices || []).filter(device => device.kind === 'machine');

  useEffect(() => {
    if (busy) return;
    let active = true;
    let loading = false;
    const check = async () => {
      if (loading) return;
      loading = true;
      try {
        const next = await hostCommand('status');
        if (active) setHost(next);
      } catch (error) { if (active) setFailure(machineError(error)); }
      finally { loading = false; }
    };
    void check();
    const stop = subscribeVisibleInterval(check, watchingFast ? 1000 : 4000);
    return () => { active = false; stop(); };
  }, [busy, watchingFast]);

  async function act(action: string, extra: Record<string, unknown> = {}) {
    setBusy(true);
    setFailure('');
    setRevoke('');
    setRevokeAllConfirm(false);
    try { setHost(await hostCommand(action, extra)); }
    catch (error) { setFailure(machineError(error)); }
    finally { setBusy(false); }
  }

  return <section className={styles.stack} data-settings-search-target="share-machine" tabIndex={-1}>
    <div className={styles.row}>
      <h3 className={ui.grow}>Share this machine</h3>
      {machineDevices.length > 1 && (
        revokeAllConfirm
          ? <>
              <button type="button" disabled={busy} onClick={() => setRevokeAllConfirm(false)}>Cancel</button>
              <button type="button" disabled={busy} className={styles.danger} onClick={() => void act('revoke-all-machines')}>
                Confirm revoke all ({machineDevices.length})
              </button>
            </>
          : <button type="button" disabled={busy} className={styles.danger} onClick={() => setRevokeAllConfirm(true)}>
              Revoke all
            </button>
      )}
    </div>

    <div className={styles.group}>
      <div className={styles.item + ' ' + ui.wrap}>
        <LaptopMinimal size={19} />
        <span>
          <strong>{name || 'This computer'}</strong>
          <small>
            {host?.online
              ? `${host.url}${host.endpoints?.length ? ` · +${host.endpoints.length} direct route${host.endpoints.length > 1 ? 's' : ''}` : ''}`
              : host?.configured ? 'Remote access is offline' : 'Remote access is off'}
          </small>
        </span>
        {host && (host.online ? <button type="button" disabled={busy} onClick={() => { setReveal(false); void act('pair-machine'); }}>
          <Link2 size={14} />{pairing ? 'New link' : 'Create link'}
        </button> : <button type="button" onClick={onOpenRemote}>Open Remote <ChevronRight size={14} /></button>)}
      </div>

      {host?.configured && <>
        <label className={styles.item + ' ' + ui.agents}>
          <input
            type="checkbox"
            disabled={busy}
            checked={Boolean(host.requireMachineApproval)}
            onChange={e => void act('set-machine-settings', { requireMachineApproval: e.target.checked })}
          />
          <span>
            Require approval for new machines
            <small>Verify a matching XXXX-XXXX code on both desktops before issuing credentials.</small>
          </span>
        </label>
        {host.method !== 'lan' && <label className={styles.item + ' ' + ui.agents}>
          <input
            type="checkbox"
            disabled={busy}
            checked={host.privateNetwork !== false}
            onChange={e => void act('set-machine-settings', { privateNetwork: e.target.checked })}
          />
          <span>
            Direct LAN / Tailscale routes
            <small>Serve private network addresses alongside the tunnel (Tailscale only on Linux).</small>
          </span>
        </label>}
      </>}

      {host?.pendingApprovals?.map(pending => (
        <div key={pending.id} className={ui.approvalCard} role="alert">
          <ShieldAlert size={18} className={ui.warning} />
          <div className={ui.grow}>
            <strong>Approve {pending.name}?</strong>
            <small>Confirm this verification code matches the other desktop:</small>
            <div style={{ marginTop: 6 }}>
              <span className={ui.codeBox}>{pending.verificationCode}</span>
              {pending.dpop && <span className={ui.dpopBadge} style={{ marginLeft: 8 }}><ShieldCheck size={11} />DPoP</span>}
            </div>
          </div>
          <div className={styles.row}>
            <button type="button" disabled={busy} onClick={() => void act('deny-machine', { id: pending.id })}>Deny</button>
            <button type="button" disabled={busy} className={styles.primary} onClick={() => void act('approve-machine', { id: pending.id })}>Approve</button>
          </div>
        </div>
      ))}

      {machineDevices.map(device => {
        const perms = device.permissions || { browse: true, run: true, agents: true };
        const showingPerms = openPerms === device.id;
        return <div key={device.id} className={styles.item + ' ' + ui.card}>
          <div className={styles.row + ' ' + ui.wrap}>
            <Monitor size={17} />
            <span className={ui.identity}>
              <strong>
                {device.name}
                {device.dpop && <span className={ui.dpopBadge}><ShieldCheck size={11} />DPoP</span>}
              </strong>
              <small>
                Last connected {new Date(device.lastSeen).toLocaleString()}
                {device.verificationCode ? ` · ${device.verificationCode}` : ''}
              </small>
            </span>
            <button type="button" disabled={busy} aria-expanded={showingPerms}
              onClick={() => setOpenPerms(showingPerms ? '' : device.id)}>
              Permissions
            </button>
            {revoke === device.id && <button type="button" onClick={() => setRevoke('')}>Cancel</button>}
            <button type="button" disabled={busy} className={styles.danger}
              onClick={() => revoke === device.id ? void act('revoke', { id: device.id }) : setRevoke(device.id)}>
              {revoke === device.id ? 'Confirm revoke' : 'Revoke'}
            </button>
          </div>
          {showingPerms && <div className={ui.permRow} style={{ paddingTop: 6 }}>
            <label><input type="checkbox" disabled={busy} checked={perms.browse}
              onChange={e => void act('set-machine-permissions', { id: device.id, permissions: { ...perms, browse: e.target.checked } })} />
              Browse folders</label>
            <label><input type="checkbox" disabled={busy} checked={perms.run}
              onChange={e => void act('set-machine-permissions', { id: device.id, permissions: { ...perms, run: e.target.checked } })} />
              Run tasks</label>
            <label><input type="checkbox" disabled={busy} checked={perms.agents}
              onChange={e => void act('set-machine-permissions', { id: device.id, permissions: { ...perms, agents: e.target.checked } })} />
              Agent delegation</label>
          </div>}
        </div>;
      })}
    </div>

    <small>
      {host?.online
        ? 'Links keep the one-time secret in the URL fragment (#code=). Creating a link replaces any unused phone or machine code.'
        : 'Enable Remote access on this computer to accept tasks. You can still send tasks to other machines.'}
    </small>

    {pairing && seconds > 0 && <div className={styles.pair}>
      <div className={ui.pairGrid}>
        <div className={ui.qrWrap} aria-label="Machine pairing QR code">
          <QRCodeSVG value={pairing.uri} size={118} level="M" includeMargin={false} />
        </div>
        <div className={styles.stack + ' ' + ui.grow}>
          <strong>Paste or scan in Machines on your other desktop</strong>
          <small>Single use · expires in {Math.floor(seconds / 60)}m {seconds % 60}s</small>
          <div className={styles.row}>
            <input readOnly type={reveal ? 'text' : 'password'} value={pairing.uri}
              onFocus={e => e.target.select()} aria-label="One-time machine link" className={ui.grow} />
            <button type="button" aria-label={reveal ? 'Hide link' : 'Show link'} onClick={() => setReveal(v => !v)}>
              {reveal ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
          <div className={styles.row}>
            <button type="button" className={styles.primary} onClick={() => void navigator.clipboard.writeText(pairing.uri)
              .then(() => setCopied(pairing.uri)).catch(() => setFailure('Select the link above and copy it manually.'))}>
              {copied === pairing.uri ? <><Check size={14} />Copied</> : <><Copy size={14} />Copy link</>}
            </button>
            <button type="button" disabled={busy} onClick={() => void act('cancel')}>Cancel link</button>
          </div>
        </div>
      </div>
    </div>}
    {failure && <p role="alert" className={ui.error}>{failure}</p>}
  </section>;
}

function AddMachine({ onClose }: { onClose: () => void }) {
  const [link, setLink] = useState('');
  const [name, setName] = useState('');
  const [trust, setTrust] = useState(false);
  const [preview, setPreview] = useState<{ id: string; name: string; origin: string; kind: MachineRouteKind }>();
  const [pending, setPending] = useState<MachinePendingApproval>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const insecure = preview?.origin.startsWith('http:');

  useEffect(() => {
    if (!pending) return;
    let active = true;
    const poll = async () => {
      try {
        const res = await machineCommand<{ approvalPending?: boolean; paired?: boolean; approval?: MachinePendingApproval }>('poll-pair', {
          approvalId: pending.approvalId,
        });
        if (!active) return;
        if (res.paired) {
          await refreshMachines();
          onClose();
        } else if (res.approval) {
          setPending(res.approval);
        }
      } catch (failure) {
        if (!active) return;
        setPending(undefined);
        setError(machineError(failure));
      }
    };
    const timer = window.setInterval(() => void poll(), 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, [pending, onClose]);

  async function pasteLink() {
    setError('');
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) setLink(text.trim());
    } catch {
      setError('Clipboard unavailable. Paste manually with Ctrl+V.');
    }
  }

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (!preview) {
        const parsed = await machineCommand<{ id: string; name: string; origin: string; kind: MachineRouteKind }>('inspect', { link });
        setPreview(parsed);
        setName(parsed.name);
      } else {
        const result = await machineCommand<{ approvalPending?: boolean; approval?: MachinePendingApproval }>('pair', {
          link, name, trustNetwork: trust,
        });
        if (result?.approvalPending && result.approval) {
          setPending(result.approval);
        } else {
          await refreshMachines();
          onClose();
        }
      }
    } catch (failure) { setError(machineError(failure)); }
    finally { setBusy(false); }
  }

  if (pending) {
    return <div className={styles.stack + ' ' + ui.form}>
      <div className={styles.row}>
        <LoaderCircle size={16} className="animate-spin" />
        <strong className={ui.grow}>Waiting for approval on {pending.name}</strong>
      </div>
      <p>Confirm this verification code matches the prompt on the host desktop:</p>
      <span className={ui.codeBox}>{pending.verificationCode}</span>
      {error && <p role="alert" className={ui.error}>{error}</p>}
      <div className={styles.row}>
        <button type="button" onClick={() => {
          void machineCommand('cancel-pair', { approvalId: pending.approvalId }).catch(() => {});
          setPending(undefined);
        }}>Cancel request</button>
      </div>
    </div>;
  }

  return <form className={styles.stack + ' ' + ui.form} onSubmit={event => { event.preventDefault(); void submit(); }}>
    <div className={styles.row}>
      <strong className={ui.grow}>Add machine</strong>
      <button type="button" aria-label="Close pairing" disabled={busy} onClick={onClose}><X size={14} /></button>
    </div>
    {!preview ? <>
      <p>On the other desktop, open Settings → Machines → Share this machine. Create a link and paste it here.</p>
      <div className={styles.row}>
        <input autoFocus aria-label="Machine link" type="password" value={link} autoComplete="off"
          placeholder="eterx://machine?…#code=…" disabled={busy} onChange={e => setLink(e.target.value)} className={ui.grow} />
        <button type="button" disabled={busy} onClick={() => void pasteLink()} title="Paste from clipboard">
          <ClipboardPaste size={14} />Paste
        </button>
      </div>
    </> : <>
      <p>Verify this host address before pairing. EterX checks its identity before sending your code.</p>
      <div className={styles.row + ' ' + ui.wrap}>
        <code className={ui.origin}>{preview.origin}</code>
        <span className={ui.routeTag} data-kind={preview.kind}>{routeKindLabel(preview.kind)}</span>
      </div>
      <small className={ui.codeSmall}>Host ID: {preview.id}</small>
      <label className={styles.field}>
        <span>Display name</span>
        <input value={name} maxLength={64} placeholder={preview.name} disabled={busy} onChange={e => setName(e.target.value)} />
      </label>
      {insecure && <label className={ui.agents}>
        <input type="checkbox" checked={trust} onChange={e => setTrust(e.target.checked)} />
        <span>I trust this network. HTTP sends data without TLS encryption. Use Tailscale or HTTPS on shared networks.</span>
      </label>}
    </>}
    {error && <p role="alert" className={ui.error}>{error}</p>}
    <div className={styles.row}>
      <button type="submit" className={styles.primary} disabled={busy || !link.trim() || (insecure && !trust)}>
        {busy && <LoaderCircle size={14} className="animate-spin" />}{preview ? 'Pair machine' : 'Review link'}
      </button>
      {preview && <button type="button" disabled={busy} onClick={() => { setPreview(undefined); setTrust(false); setError(''); }}>Back</button>}
    </div>
  </form>;
}

function RoutesEditor({ machine, busy, onAction }: {
  machine: Machine;
  busy: boolean;
  onAction: (action: string, fields: Record<string, unknown>) => Promise<void>;
}) {
  const routes: MachineRoute[] = machine.routes || [];
  const [newOrigin, setNewOrigin] = useState('');
  const [newTrust, setNewTrust] = useState(false);
  const [adding, setAdding] = useState(false);
  const needsTrust = newOrigin.trim().startsWith('http:');

  return <div className={ui.subBox}>
    <div className={ui.subHeader}>
      <span className={ui.grow}>Routes & failover</span>
      <button type="button" disabled={busy} onClick={() => { setAdding(v => !v); setNewOrigin(''); setNewTrust(false); }}>
        {adding ? 'Cancel' : <><Plus size={12} />Add route</>}
      </button>
    </div>
    <div className={ui.routeList}>
      {routes.map((route, index) => {
        const isHttp = route.origin.startsWith('http:');
        const untrusted = isHttp && !route.trustHttp;
        return <div key={route.id} className={ui.routeRow} data-active={Boolean(route.active)}>
          <div className={ui.routeMeta}>
            <div className={styles.row + ' ' + ui.wrap}>
              <code className={ui.origin}>{route.origin}</code>
              <span className={ui.routeTag} data-kind={route.kind} data-active={Boolean(route.active)}>
                {route.active ? 'In use · ' : ''}{routeKindLabel(route.kind)}
                {route.latencyMs !== undefined ? ` · ${route.latencyMs}ms` : ''}
              </span>
              {route.learned && <span className={ui.routeTag}>discovered</span>}
            </div>
            {untrusted && <small>Plain HTTP discovered automatically — trust only on a private network.</small>}
            {route.lastError && <small className={ui.warning}>{route.lastError}</small>}
          </div>
          <div className={styles.row}>
            {isHttp && (
              <button type="button" disabled={busy}
                onClick={() => void onAction('trust-route', { routeId: route.id, trust: !route.trustHttp })}>
                {route.trustHttp ? 'Disable HTTP' : 'Trust HTTP'}
              </button>
            )}
            <button type="button" disabled={busy || index === 0} aria-label="Move route up"
              onClick={() => void onAction('move-route', { routeId: route.id, direction: 'up' })}>
              <ArrowUp size={13} />
            </button>
            <button type="button" disabled={busy || index === routes.length - 1} aria-label="Move route down"
              onClick={() => void onAction('move-route', { routeId: route.id, direction: 'down' })}>
              <ArrowDown size={13} />
            </button>
            {routes.length > 1 && (
              <button type="button" disabled={busy} className={styles.danger} aria-label="Remove route"
                onClick={() => void onAction('remove-route', { routeId: route.id })}>
                <Trash2 size={13} />
              </button>
            )}
          </div>
        </div>;
      })}
    </div>
    {adding && <div className={styles.stack}>
      <input value={newOrigin} placeholder="https://host.example.com or http://100.x.y.z:port"
        onChange={e => setNewOrigin(e.target.value)} aria-label="New route origin" />
      {needsTrust && <label className={ui.agents}>
        <input type="checkbox" checked={newTrust} onChange={e => setNewTrust(e.target.checked)} />
        <span>I trust this private network for plain HTTP.</span>
      </label>}
      <div className={styles.row}>
        <button type="button" className={styles.primary}
          disabled={busy || !newOrigin.trim() || (needsTrust && !newTrust)}
          onClick={async () => {
            await onAction('add-route', { origin: newOrigin.trim(), trustHttp: newTrust });
            setAdding(false); setNewOrigin(''); setNewTrust(false);
          }}>Save route</button>
      </div>
    </div>}
  </div>;
}

function MachineRow({ machine, runningCount, onWarning }: {
  machine: Machine;
  runningCount: number;
  onWarning: (message: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(machine.name);
  const [agents, setAgents] = useState(machine.agents);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [copiedDiag, setCopiedDiag] = useState(false);

  async function act(action: string, fields: Record<string, unknown> = {}) {
    setBusy(action);
    setError('');
    try {
      const result = await machineCommand<{ unlinked?: boolean }>(action, {
        id: machine.id,
        ...(action === 'edit' ? { name, agents } : {}),
        ...(action === 'remove' ? { force: removing } : {}),
        ...fields,
      });
      if (action === 'remove' && result.unlinked === false) {
        onWarning('Removed locally. Revoke this device on the other desktop when it comes online.');
      }
      if (action === 'edit' || action === 'remove') setEditing(false);
      await refreshMachines();
    } catch (failure) { setError(machineError(failure)); }
    finally { setBusy(''); }
  }

  const statusLabel = machine.status === 'online'
    ? `${machineStatus.online} · ${routeKindLabel(machine.activeRouteKind)}${machine.latencyMs !== undefined ? ` · ${machine.latencyMs}ms` : ''}`
    : machineStatus[machine.status];

  const diagText = machine.diagnosis
    ? [
        `Machine: ${machine.name} (${machine.id})`,
        `Route: ${machine.diagnosis.routeOrigin} (${routeKindLabel(machine.diagnosis.routeKind)})`,
        `Checked: ${new Date(machine.diagnosis.checkedAt).toISOString()}`,
        ...machine.diagnosis.steps.map(s => `- [${s.status}] ${s.label}${s.ms !== undefined ? ` (${s.ms}ms)` : ''}${s.detail ? ': ' + s.detail : ''}`),
      ].join('\n')
    : '';

  return <div className={styles.item + ' ' + ui.card}>
    <div className={styles.row + ' ' + ui.wrap}>
      <Monitor size={18} />
      <span className={ui.identity}>
        <strong>
          {machine.name}
          {machine.dpop && <span className={ui.dpopBadge}><ShieldCheck size={11} />DPoP</span>}
        </strong>
        <small>
          {machine.origin}
          {machine.verificationCode ? ` · ${machine.verificationCode}` : ''}
          {runningCount > 0 ? ` · ${runningCount} active` : ''}
        </small>
      </span>
      <small className={ui.pill} data-status={machine.status}>{statusLabel}</small>
      <button type="button" className={ui.pinBtn} data-pinned={Boolean(machine.pinned)} disabled={!!busy}
        title={machine.pinned ? 'Unpin machine' : 'Pin machine to top'} aria-label={machine.pinned ? 'Unpin ' + machine.name : 'Pin ' + machine.name}
        onClick={() => void act('pin', { pinned: !machine.pinned })}>
        <Star size={14} fill={machine.pinned ? 'currentColor' : 'none'} />
      </button>
      <button type="button" disabled={!!busy} title="Check routes & measure latency" aria-label={'Check ' + machine.name}
        onClick={() => void act('check')}>
        <RefreshCw size={14} className={busy === 'check' ? 'animate-spin' : ''} />
      </button>
      <button type="button" disabled={!!busy} aria-expanded={editing} onClick={() => {
        setName(machine.name); setAgents(machine.agents); setRemoving(false); setEditing(!editing);
      }}>{editing ? 'Close' : 'Manage'}</button>
    </div>
    {(error || machine.error) && <p role="alert" className={ui.error}>{error || machine.error}</p>}
    {editing && <div className={styles.stack} style={{ paddingTop: 10 }}>
      {machine.resources && <ResourceStrip resources={machine.resources} />}
      {machine.resources?.disk && (
        <small>
          Disk free: {formatMachineBytes(machine.resources.disk.freeBytes)} / {formatMachineBytes(machine.resources.disk.totalBytes)}
          {' · '}Uptime: {Math.floor(machine.resources.uptimeSeconds / 3600)}h {Math.floor((machine.resources.uptimeSeconds % 3600) / 60)}m
        </small>
      )}

      {machine.diagnosis && <div className={ui.subBox}>
        <div className={ui.subHeader}>
          <span className={ui.grow}>Connection diagnosis</span>
          <button type="button" disabled={!!busy} onClick={() => {
            void navigator.clipboard.writeText(diagText).then(() => setCopiedDiag(true)).catch(() => {});
          }}>{copiedDiag ? <><Check size={12} />Copied</> : <><Copy size={12} />Copy</>}</button>
        </div>
        <div className={ui.diagList}>
          {machine.diagnosis.steps.map(step => (
            <div key={step.id} className={ui.diagRow} data-state={step.status}>
              {step.status === 'ok' ? <Check size={13} /> : step.status === 'fail' ? <X size={13} /> : <span style={{ width: 13 }} />}
              <span>{step.label}{step.detail ? ` — ${step.detail}` : ''}</span>
              {step.ms !== undefined && <small>{step.ms}ms</small>}
            </div>
          ))}
        </div>
      </div>}

      <RoutesEditor machine={machine} busy={!!busy} onAction={act} />

      <label className={styles.field}>
        <span>Display name</span>
        <input value={name} maxLength={64} onChange={event => setName(event.target.value)} />
      </label>
      <label className={ui.agents}>
        <input type="checkbox" checked={agents} onChange={event => setAgents(event.target.checked)} />
        <span>Allow agent requests<small>When sub-agents are enabled, your local agent can request work here. You approve each assignment before it leaves this computer.</small></span>
      </label>

      {removing && <p>Remove this connection and its local task history? {runningCount > 0 && 'Active tasks may continue on the host.'}</p>}
      <div className={styles.row + ' ' + ui.wrap}>
        {removing ? <button type="button" disabled={!!busy} onClick={() => setRemoving(false)}>Cancel</button>
          : <button type="button" className={styles.primary} disabled={!!busy || !name.trim()} onClick={() => void act('edit')}>Save</button>}
        {runningCount > 0 && !removing && (
          <button type="button" disabled={!!busy} onClick={() => void act('cancel-all')}>
            <Square size={12} />Stop all ({runningCount})
          </button>
        )}
        <button type="button" className={styles.danger} disabled={!!busy} onClick={() => removing ? void act('remove') : setRemoving(true)}>
          <Trash2 size={14} />{removing ? 'Confirm removal' : 'Remove'}
        </button>
      </div>
    </div>}
  </div>;
}

export function MachinesSettings({ onOpenRemote }: { onOpenRemote: () => void }) {
  const state = useMachines();
  const [adding, setAdding] = useState(false);
  const [warning, setWarning] = useState('');
  const machines = useRef(state.machines);
  useEffect(() => { machines.current = state.machines; }, [state.machines]);
  useEffect(() => {
    if (!state.desktop || !state.machines.length) return;
    const check = () => checkMachines(machines.current);
    check();
    return subscribeVisibleInterval(check, 30000);
  }, [state.desktop, state.machines.length]);

  const ordered = sortMachines(state.machines);

  return <section className={styles.root} data-settings-search-target="add-machine" tabIndex={-1}>
    <div className={styles.row}>
      <h2>Machines</h2>
      {state.desktop && !adding && (
        <button type="button" className={styles.primary} onClick={() => { setAdding(true); setWarning(''); }}>
          <Plus size={15} />Add machine
        </button>
      )}
    </div>
    <p>Choose where a task runs from the composer or Work Panel. Credentials are ES256 DPoP-bound and encrypted in your system keychain.</p>
    {state.clientVerificationCode && (
      <small>This desktop’s proof-key fingerprint: <span className={ui.codeSmall}>{state.clientVerificationCode}</span></small>
    )}
    {state.error && <p role="alert" className={ui.error}>{state.error}</p>}
    {warning && <p role="status">{warning}</p>}
    {state.desktop && <>
      {adding && <AddMachine onClose={() => setAdding(false)} />}
      {ordered.length ? <div className={styles.group}>{ordered.map(machine => <MachineRow key={machine.id} machine={machine}
        runningCount={state.tasks.filter(task => task.machineId === machine.id && isMachineTaskLive(task)).length}
        onWarning={setWarning} />)}</div>
        : !adding && <div className={styles.progress}><ShieldCheck size={21} /><span><strong>No linked machines</strong>
          <small>Pair another EterX desktop with a one-time link. Routes auto-failover between direct LAN/Tailscale and HTTPS.</small></span></div>}
      <ShareMachine name={state.localName} onOpenRemote={onOpenRemote} />
    </>}
  </section>;
}
