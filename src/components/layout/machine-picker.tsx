'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dropdown from '@radix-ui/react-dropdown-menu';
import { subscribeVisibleInterval } from '../../lib/app-visibility';
import * as Dialog from '@radix-ui/react-dialog';
import {
  ArrowLeft, ArrowRight, ArrowUp, Check, ChevronDown, ChevronRight, CircleAlert, Clock3,
  Copy, Folder, FolderGit2, FolderOpen, LaptopMinimal, ListChecks, LoaderCircle, Monitor, Plus,
  RefreshCw, Search, Settings2, ShieldCheck, Square, Star, Trash2, X,
} from 'lucide-react';
import { AskUserPrompt } from '../chat/ask-user-prompt';
import {
  checkMachines, formatElapsedCompact, isMachineTaskLive, machineCommand, machineError,
  machineStatus, openMachineDialog, refreshMachines, routeKindLabel, setMachinePinned, sortMachines,
  subscribeMachineDialog, taskStatus, useMachines,
  type HostResources, type Machine, type MachineCatalog, type MachineDetail,
  type MachineDialogRequest, type MachineFolders, type MachineTask,
} from '../../lib/machines';
import ui from './machines.module.css';

type DialogHostProps = {
  parent: string;
  readDraft: () => string;
  onInsert: (text: string) => void;
};
type View = { page: 'new'; id: string; initial: string } | { page: 'task'; id: string } | { page: 'history' };
type HistoryFilter = 'all' | 'active' | 'input' | 'chat';

export function isPinnedMachineBoundary(machines: readonly Machine[], index: number) {
  return index > 0 && Boolean(machines[index - 1]?.pinned) && !machines[index]?.pinned;
}

export function machineRouteMeta(machine: Machine) {
  if (machine.status === 'online') {
    return `${routeKindLabel(machine.activeRouteKind)}${machine.latencyMs !== undefined ? ` · ${machine.latencyMs}ms` : ''}`;
  }
  if (machine.status === 'revoked') return 'Revoked';
  if (machine.status === 'offline') return 'Offline';
  return 'Idle';
}

function TaskIcon({ task }: { task: MachineTask }) {
  if (task.needsInput || task.status === 'failed') return <CircleAlert size={15} className={ui.warning} />;
  if (task.offline) return <RefreshCw size={14} />;
  if (isMachineTaskLive(task)) return <LoaderCircle size={15} className="animate-spin" />;
  return task.status === 'completed' ? <Check size={16} className={ui.done} /> : <Square size={13} />;
}

function MiniHostLoad({ resources }: { resources: HostResources }) {
  const memUsed = Math.max(0, resources.totalMemoryBytes - resources.availableMemoryBytes);
  const memPct = resources.totalMemoryBytes > 0 ? Math.min(100, Math.round((memUsed / resources.totalMemoryBytes) * 100)) : 0;
  const cpuPct = resources.cpuUtilization != null ? Math.min(100, Math.round(resources.cpuUtilization * 100)) : null;
  const diskPct = resources.disk && resources.disk.totalBytes > 0
    ? Math.min(100, Math.round((resources.disk.usedBytes / resources.disk.totalBytes) * 100))
    : null;
  const level = (p: number | null) => p === null ? undefined : p >= 90 ? 'high' : p >= 75 ? 'warn' : undefined;
  return <div className={ui.miniLoad} aria-label="Remote host load">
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

function HostFolders({ id, path, onSelect, onCancel }: {
  id: string; path: string; onSelect: (path: string) => void; onCancel: () => void;
}) {
  const [directory, setDirectory] = useState<MachineFolders>();
  const [input, setInput] = useState(path);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const attempt = useRef(0);
  const browse = useCallback(async (nextPath: string) => {
    const request = ++attempt.current;
    setError('');
    setLoading(true);
    try {
      const result = await machineCommand<MachineFolders>('browse', { id, path: nextPath });
      if (request !== attempt.current) return;
      setDirectory(result);
      setInput(result.current || '');
    } catch (failure) { if (request === attempt.current) setError(machineError(failure)); }
    finally { if (request === attempt.current) setLoading(false); }
  }, [id]);
  useEffect(() => { void browse(path); }, [browse, path]);
  return <div className={ui.stack}>
    <div className={ui.row}>
      <button type="button" onClick={() => void browse(directory?.parent || '')} title="Up one folder" aria-label="Up one folder" disabled={loading}><ArrowLeft size={15} /></button>
      <form className={ui.path} onSubmit={e => { e.preventDefault(); void browse(input.trim()); }}>
        <input aria-label="Remote path" value={input} placeholder="Enter a folder path on the host" onChange={e => setInput(e.target.value)} />
        <button type="submit" disabled={loading} aria-label="Open folder"><ArrowRight size={15} /></button>
      </form>
    </div>
    {error && <p role="alert" className={ui.error}>{error}</p>}
    <div className={ui.folders}>
      {loading ? <span role="status">Loading folders…</span> : <>
        {(directory?.folders ?? directory?.roots ?? []).map(entry => <button key={entry.path} type="button" onClick={() => void browse(entry.path)}>
          {'isProject' in entry && entry.isProject ? <FolderGit2 size={16} /> : <Folder size={16} />}
          <span className={ui.grow}>{entry.name}</span><ChevronRight size={14} />
        </button>)}
        {!directory?.folders?.length && !directory?.roots?.length && !error && <small>No subfolders</small>}
      </>}
    </div>
    <div className={ui.actions}>
      <button type="button" onClick={onCancel}>Cancel</button>
      <button type="button" className={ui.primary} disabled={!directory?.current || directory.current !== input || loading || !!error}
        onClick={() => onSelect(directory!.current!)}>Use this folder</button>
    </div>
  </div>;
}

function NewTask({ machine, initial, parent, onSent }: {
  machine: Machine; initial: string; parent: string; onSent: (task: MachineTask) => void;
}) {
  const [prompt, setPrompt] = useState(initial);
  const [folder, setFolder] = useState(machine.lastWorkspacePath || '');
  const [browsing, setBrowsing] = useState(false);
  const [catalog, setCatalog] = useState<MachineCatalog>();
  const [modelKey, setModelKey] = useState(machine.lastModelKey || '');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);

  const models = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await machineCommand<MachineCatalog>('models', { id: machine.id });
      setCatalog(next);
      setModelKey(current => next.models.find(model => model.key === current)?.key
        || next.models.find(model => model.key === machine.lastModelKey)?.key
        || next.models.find(model => model.key === next.selected)?.key
        || next.models[0]?.key || '');
      if (!next.models.length) setError('Connect a model on ' + machine.name + ' and refresh.');
    } catch (failure) { setError(machineError(failure)); setCatalog(undefined); setModelKey(''); }
    finally { setLoading(false); }
  }, [machine.id, machine.lastModelKey, machine.name]);

  useEffect(() => { void models(); }, [models]);

  async function send() {
    if (sending || loading || !modelKey || !prompt.trim()) return;
    setSending(true);
    setError('');
    try {
      onSent(await machineCommand<MachineTask>('start', { machineId: machine.id, parent, workspacePath: folder, modelKey, prompt }));
    } catch (failure) { setError(machineError(failure)); }
    finally { setSending(false); }
  }

  if (browsing) return <HostFolders id={machine.id} path={folder}
    onSelect={nextPath => { setFolder(nextPath); setBrowsing(false); }} onCancel={() => setBrowsing(false)} />;

  const statusText = machine.status === 'online'
    ? `${routeKindLabel(machine.activeRouteKind)}${machine.latencyMs !== undefined ? ` · ${machine.latencyMs}ms` : ''}`
    : machineStatus[machine.status];

  return <div className={ui.stack}>
    <div className={ui.host}>
      <span className={ui.hostIcon}><Monitor size={19} /></span>
      <div className={ui.grow}>
        <strong>
          {machine.name}
          {machine.dpop && <span className={ui.dpopBadge}><ShieldCheck size={11} />DPoP</span>}
        </strong>
        <small>{machine.origin}{machine.verificationCode ? ` · ${machine.verificationCode}` : ''}</small>
      </div>
      <span className={ui.pill} data-status={machine.status}>{statusText}</span>
    </div>
    {machine.resources && <MiniHostLoad resources={machine.resources} />}
    <div className={ui.fields}>
      <div className={ui.stackSmall}>
        <span>Workspace</span>
        <div className={ui.row}>
          <button type="button" className={ui.folder} disabled={sending} onClick={() => setBrowsing(true)} title={folder || 'Choose a folder on the host'}>
            <FolderOpen size={15} /><span>{folder || 'Default workspace'}</span><ChevronDown size={14} />
          </button>
          {folder && <button type="button" aria-label="Reset workspace" disabled={sending} onClick={() => setFolder('')}><X size={14} /></button>}
        </div>
      </div>
      <div className={ui.stackSmall}>
        <label htmlFor="machine-model">Host model</label>
        <div className={ui.row}>
          <select id="machine-model" value={modelKey} disabled={sending || loading || !catalog?.models.length} onChange={e => setModelKey(e.target.value)}>
            {!catalog?.models.length && <option value="">{loading ? 'Loading…' : 'No models'}</option>}
            {catalog?.models.map(model => <option key={model.key} value={model.key}>{model.label || model.modelId} · {model.provider}</option>)}
          </select>
          <button type="button" aria-label="Refresh models" disabled={sending || loading} onClick={() => void models()}><RefreshCw size={14} className={loading ? 'animate-spin' : ''} /></button>
        </div>
      </div>
    </div>
    <label className={ui.stackSmall}>Assignment
      <textarea autoFocus disabled={sending} value={prompt} rows={6} maxLength={100000}
        onChange={e => setPrompt(e.target.value)} placeholder={'What should EterX do on ' + machine.name + '?'}
        onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void send(); } }} />
    </label>
    {error && <p role="alert" className={ui.error}>{error}</p>}
    <div className={ui.actions}>
      <small className={ui.grow}>Only this assignment goes to the host. Local files and chat history stay here.</small>
      <button type="button" className={ui.primary} disabled={sending || loading || !modelKey || !prompt.trim()} onClick={() => void send()}>
        {sending ? <LoaderCircle size={15} className="animate-spin" /> : <ArrowUp size={15} />}
        {sending ? 'Sending…' : parent ? 'Delegate task' : 'Run task'}
      </button>
    </div>
  </div>;
}

function RemoteTask({ task, machine, latest, onInsert, onSent, onForget }: {
  task: MachineTask; machine: Machine; latest: boolean; onInsert: (text: string) => void;
  onSent: (task: MachineTask) => void; onForget: () => void;
}) {
  const [detail, setDetail] = useState<MachineDetail>();
  const [error, setError] = useState('');
  const [followUp, setFollowUp] = useState('');
  const [busy, setBusy] = useState('');
  const [copied, setCopied] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const active = isMachineTaskLive(task);

  useEffect(() => {
    let stale = false;
    void machineCommand<MachineDetail>('detail', { id: task.id }).then(next => {
      if (!stale) setDetail(next);
    }).catch(failure => { if (!stale) setError(machineError(failure)); });
    return () => { stale = true; };
  }, [task]);

  useEffect(() => {
    if (!active) return;
    return subscribeVisibleInterval(() => setNow(Date.now()), 1000);
  }, [active]);

  async function act(action: string, fields: Record<string, unknown> = {}) {
    if (busy) return;
    setBusy(action);
    setError('');
    try {
      const result = await machineCommand<MachineTask>(action, { id: task.id, ...fields });
      if (action === 'forget') onForget();
      if (action === 'start') onSent(result);
      if (action === 'steer') setFollowUp('');
      await refreshMachines();
    } catch (failure) { setError(machineError(failure)); }
    finally { setBusy(''); }
  }

  const elapsedMs = task.endedAt ? Math.max(0, task.endedAt - task.createdAt) : Math.max(0, now - task.createdAt);
  const retryInSec = task.retryAt ? Math.max(0, Math.ceil((task.retryAt - now) / 1000)) : 0;
  const result = detail?.answer;
  const entries = detail?.activityEntries?.length
    ? detail.activityEntries.slice(-8)
    : (detail?.activity || []).slice(-6).map((text, index) => ({ type: 'progress', text, timestamp: index }));

  return <div className={ui.stack}>
    <div className={ui.host}>
      <span className={ui.hostIcon}><Monitor size={19} /></span>
      <div className={ui.grow}>
        <strong>
          {machine.name}
          {machine.dpop && <span className={ui.dpopBadge}><ShieldCheck size={11} />DPoP</span>}
        </strong>
        <small>
          {task.workspacePath || 'Default workspace'} · {task.modelKey}
          {task.routeKind ? ` · ${routeKindLabel(task.routeKind)}` : ''}
          {' · '}{formatElapsedCompact(elapsedMs)}
        </small>
      </div>
      <div role="status" className={ui.row}>
        <TaskIcon task={task} />
        {taskStatus(task)}{retryInSec > 0 ? ` (${retryInSec}s)` : ''}
      </div>
    </div>

    {machine.resources && active && <MiniHostLoad resources={machine.resources} />}
    <div className={ui.assignment}>{detail?.prompt || task.title}</div>

    {entries.length > 0 && <div className={ui.activity} aria-label="Task activity">
      {entries.map((entry, index) => (
        <div key={`${entry.timestamp}-${index}`} className={ui.activityEntry}>
          <span className={ui.activityTag}>{entry.type.replace('_', ' ')}</span>
          <span>{entry.text}</span>
        </div>
      ))}
    </div>}

    {active && detail?.approvals?.map(approval => <div key={approval.id} className={ui.approval}>
      <strong><ShieldCheck size={16} /> {approval.label} on {machine.name}</strong>
      <small>{approval.workspace}</small>
      <pre>{approval.preview}</pre>
      <div className={ui.actions}>
        <button type="button" disabled={!!busy} onClick={() => void act('approve', { approvalId: approval.id, decision: 'reject' })}>Reject</button>
        <button type="button" disabled={!!busy} className={ui.primary} onClick={() => void act('approve', { approvalId: approval.id, decision: 'approve-once' })}>Approve once</button>
      </div>
    </div>)}

    {active && detail?.questions?.map(q => <AskUserPrompt key={q.responseKey}
      timestamp={q.timestamp} question={q.question} mode={q.mode} questions={q.questions} options={q.options}
      required={q.required} urgent={q.urgent} context={q.context} defaultValue={q.defaultValue} placeholder={q.placeholder}
      responseKey={q.responseKey} sourceTitle={machine.name}
      submitRemote={input => machineCommand('answer', { id: task.id, responseKey: q.responseKey, ...input })} />)}

    {result && <div className={ui.stackSmall}>
      <div className={ui.result}>{result}</div>
      <div className={ui.actions}>
        <button type="button" onClick={() => void navigator.clipboard.writeText(result).then(() => setCopied(true)).catch(() => setError('Clipboard unavailable. Select the answer to copy it.'))}>
          {copied ? <Check size={14} /> : <Copy size={14} />}{copied ? 'Copied' : 'Copy'}
        </button>
        <button type="button" onClick={() => onInsert('Result from ' + machine.name + '\n' + result)}>Insert in chat <ArrowRight size={14} /></button>
      </div>
    </div>}

    {(error || detail?.error) && <p role="alert" className={ui.error}>{error || detail?.error}</p>}

    {latest && task.status !== 'stopping' && <div className={ui.stackSmall}>
      <textarea aria-label={active ? 'Steer task' : 'Follow-up message'} rows={2} value={followUp} maxLength={100000} disabled={!!busy}
        placeholder={active ? 'Send guidance to the running agent…' : 'Continue on ' + machine.name + '…'}
        onChange={e => setFollowUp(e.target.value)}
        onKeyDown={e => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && followUp.trim() && !busy && task.status !== 'starting') {
            e.preventDefault();
            void (active ? act('steer', { message: followUp }) : act('start', { previousId: task.id, prompt: followUp }));
          }
        }} />
    </div>}

    <div className={ui.actions}>
      {active ? <button type="button" className={ui.stop} disabled={!!busy || task.status === 'stopping'}
        onClick={() => void act('stop')}><Square size={12} />{task.status === 'stopping' ? 'Stopping…' : 'Stop task'}</button>
        : latest && <button type="button" className={ui.stop} disabled={!!busy} onClick={() => confirm ? void act('forget') : setConfirm(true)}>
          <Trash2 size={14} />{confirm ? 'Remove all turns here?' : 'Remove history'}</button>}
      {confirm && <button type="button" onClick={() => setConfirm(false)}>Cancel</button>}
      <span className={ui.grow} />
      {task.offline && <button type="button" disabled={!!busy} onClick={() => void act('check', { id: machine.id })}>Reconnect</button>}
      {latest && task.status !== 'stopping' && <button type="button" className={ui.primary} disabled={!!busy || !followUp.trim() || task.status === 'starting'}
        onClick={() => active ? void act('steer', { message: followUp }) : void act('start', { previousId: task.id, prompt: followUp })}>
        <ArrowUp size={14} />{active ? 'Steer' : 'Follow up'}
      </button>}
    </div>
  </div>;
}

/**
 * Compact inline remote-task strip shown above the composer / in the chat feed
 * whenever this chat owns active, waiting, or failed remote tasks (T3 parity).
 */
export function MachineChatStrip({ parent }: { parent: string }) {
  const { desktop, machines, tasks } = useMachines();
  const visible = useMemo(() => {
    if (!desktop || !parent) return [];
    return tasks
      .filter(task => task.parent === parent && (isMachineTaskLive(task) || task.status === 'failed'))
      .slice(0, 4);
  }, [desktop, parent, tasks]);

  if (!visible.length) return null;
  return <div className={ui.feedStrip} aria-label="Remote tasks in this chat">
    {visible.map(task => {
      const name = machines.find(m => m.id === task.machineId)?.name || 'Remote';
      return <button key={task.id} type="button" className={ui.feedChip}
        data-waiting={Boolean(task.needsInput)} data-failed={task.status === 'failed'}
        title={`${name}: ${task.title}`}
        onClick={() => openMachineDialog({ page: 'task', id: task.id })}>
        <TaskIcon task={task} />
        <span className={ui.feedChipLabel}>{name} · {taskStatus(task)}</span>
      </button>;
    })}
  </div>;
}

/**
 * Embedded "Run on" section used inside the new chat status rail's unified Run on + Workspace menu.
 * Mirrors T3 Code's RunContextSelector: local machine checked, paired hosts with pin/status/latency,
 * recent task history access, and Manage/Add machine.
 */
export function RunOnMenuSection({
  onSelectLocal,
  onSelectMachine,
  onOpenHistory,
  onManage,
}: {
  onSelectLocal: () => void;
  onSelectMachine: (machineId: string) => void;
  onOpenHistory: () => void;
  onManage: () => void;
}) {
  const { desktop, localName, machines, tasks } = useMachines();
  const orderedMachines = useMemo(() => sortMachines(machines), [machines]);
  const running = useMemo(() => tasks.filter(isMachineTaskLive), [tasks]);
  const waiting = useMemo(() => running.filter(item => item.needsInput).length, [running]);

  useEffect(() => {
    if (desktop && machines.length) checkMachines(machines);
  }, [desktop, machines]);

  if (!desktop) return null;
  const hostLabel = localName || 'This machine';
  const taskBadge = waiting || running.length;

  return <div className={ui.railSection} role="group" aria-label="Run on">
    <div className="eterx-status-menu-label">Run on</div>
    <div className={ui.railRow} data-selected="true">
      <button type="button" className={ui.railRowMain} onClick={onSelectLocal}>
        <LaptopMinimal size={14} aria-hidden="true" />
        <span className={ui.railRowLabel} title={hostLabel}>{hostLabel}</span>
        <Check size={14} strokeWidth={2.05} aria-hidden="true" />
      </button>
    </div>
    {orderedMachines.map((item, index) => (
      <div key={item.id}>
        {isPinnedMachineBoundary(orderedMachines, index) && <div className={ui.railSubSep} />}
        <div className={ui.railRow}>
          <button type="button" className={ui.railRowMain} onClick={() => onSelectMachine(item.id)}>
            <span className={ui.wpDot} data-status={item.status} aria-hidden="true" />
            <span className={ui.railRowLabel} title={item.name}>{item.name}</span>
            {item.dpop && <ShieldCheck size={12} className={ui.wpShield} aria-hidden="true" />}
            <span className={ui.railMeta} data-status={item.status}>{machineRouteMeta(item)}</span>
          </button>
          <button type="button" className={ui.pinToggle} data-pinned={Boolean(item.pinned)}
            aria-label={item.pinned ? `Unpin ${item.name}` : `Pin ${item.name}`}
            title={item.pinned ? 'Unpin machine' : 'Pin machine'}
            onClick={event => {
              event.stopPropagation();
              void setMachinePinned(item.id, !item.pinned).catch(() => {});
            }}>
            <Star size={12} fill={item.pinned ? 'currentColor' : 'none'} aria-hidden="true" />
          </button>
        </div>
      </div>
    ))}
    {tasks.length > 0 && (
      <div className={ui.railRow}>
        <button type="button" className={ui.railRowMain} onClick={onOpenHistory}>
          <ListChecks size={14} aria-hidden="true" />
          <span className={ui.railRowLabel}>Machine tasks</span>
          {taskBadge > 0
            ? <b className={ui.badge} data-waiting={waiting > 0}>{taskBadge}</b>
            : <span className={ui.railMeta}>{tasks.length}</span>}
        </button>
      </div>
    )}
    <div className={ui.railRow}>
      <button type="button" className={ui.railRowMain} onClick={onManage}>
        {machines.length ? <Settings2 size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
        <span className={ui.railRowLabel}>{machines.length ? 'Manage machines' : 'Add machine'}</span>
      </button>
    </div>
  </div>;
}

/**
 * Headless dialog host for starting/viewing remote machine tasks triggered from the
 * Work Panel, the new chat Run on menu, or the active-task chat strip.
 */
export function MachineDialogHost({ parent, readDraft, onInsert }: DialogHostProps) {
  const { desktop, machines, tasks, error } = useMachines();
  const [view, setView] = useState<View>();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<HistoryFilter>('all');

  useEffect(() => subscribeMachineDialog((req: MachineDialogRequest) => {
    if (req.page === 'new') setView({ page: 'new', id: req.id, initial: req.initial ?? readDraft() });
    else if (req.page === 'task') setView({ page: 'task', id: req.id });
    else setView({ page: 'history' });
  }), [readDraft]);

  const recent = useMemo(() => [...tasks].sort((a, b) =>
    Number(!!b.needsInput) - Number(!!a.needsInput)
    || Number(b.parent === parent) - Number(a.parent === parent)
    || b.createdAt - a.createdAt), [parent, tasks]);
  const filteredHistory = useMemo(() => {
    const q = query.trim().toLowerCase();
    return recent.filter(item => {
      if (filter === 'active' && !isMachineTaskLive(item)) return false;
      if (filter === 'input' && !item.needsInput) return false;
      if (filter === 'chat' && item.parent !== parent) return false;
      if (!q) return true;
      const hostName = machines.find(host => host.id === item.machineId)?.name || '';
      return item.title.toLowerCase().includes(q) || hostName.toLowerCase().includes(q);
    });
  }, [filter, machines, parent, query, recent]);

  if (!desktop) return null;

  const task = view?.page === 'task' ? tasks.find(item => item.id === view.id) : undefined;
  const machine = machines.find(item => item.id === (view?.page === 'new' ? view.id : task?.machineId));
  const onSent = (sent: MachineTask) => {
    void refreshMachines();
    setView({ page: 'task', id: sent.id });
  };
  const history = () => setView({ page: 'history' });
  const newTask = (id: string, initial = '') => setView({ page: 'new', id, initial });
  const title = view?.page === 'new' && machine ? 'Run on another machine' : task && machine ? 'Machine task' : 'Machine tasks';

  return <Dialog.Root open={!!view} onOpenChange={open => { if (!open) setView(undefined); }}>
    <Dialog.Portal>
      <Dialog.Overlay className={ui.overlay} />
      <Dialog.Content className={ui.panel} aria-describedby={undefined}
        onKeyDown={event => event.stopPropagation()}>
        <div className={ui.heading}>
          <Dialog.Title>{title}</Dialog.Title>
          {view?.page !== 'history' && !!tasks.length && <button type="button" onClick={history}><Clock3 size={14} />History</button>}
          {view?.page !== 'new' && machine && <button type="button" onClick={() => newTask(machine.id)}><Plus size={14} />New</button>}
          <Dialog.Close aria-label="Close machine tasks"><X size={17} /></Dialog.Close>
        </div>
        <div className={ui.body}>
          {error && <p role="alert" className={ui.error}>{error}</p>}
          {view?.page === 'new' && machine ? <NewTask key={machine.id} machine={machine} initial={view.initial} parent={parent} onSent={onSent} />
            : task && machine ? <RemoteTask key={task.id} task={task} machine={machine}
              latest={tasks.find(item => item.threadId === task.threadId)?.id === task.id}
              onInsert={text => { onInsert(text); setView(undefined); }} onSent={onSent} onForget={history} />
            : <div className={ui.stack}>
              {tasks.length > 0 && <>
                <div className={ui.row}>
                  <Search size={14} />
                  <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Filter by task or machine…" aria-label="Filter machine tasks" />
                </div>
                <div className={ui.filterBar} role="tablist" aria-label="Filter tasks">
                  {([['all', 'All'], ['active', 'Active'], ['input', 'Needs input'], ['chat', 'This chat']] as const).map(([key, label]) => (
                    <button key={key} type="button" role="tab" aria-selected={filter === key}
                      className={ui.filterChip} data-active={filter === key} onClick={() => setFilter(key)}>
                      {label}
                    </button>
                  ))}
                </div>
              </>}
              <div className={ui.history}>
                {filteredHistory.map(item => <button key={item.id} type="button" onClick={() => setView({ page: 'task', id: item.id })}>
                  <TaskIcon task={item} />
                  <span className={ui.grow}>{item.title}<small>
                    {machines.find(host => host.id === item.machineId)?.name}
                    {item.routeKind ? ` · ${routeKindLabel(item.routeKind)}` : ''}
                    {' · '}{taskStatus(item)} · {new Date(item.createdAt).toLocaleString()}
                    {item.parent && item.parent === parent ? ' · This chat' : ''}
                  </small></span>
                  <ChevronRight size={14} />
                </button>)}
                {!filteredHistory.length && <small>{tasks.length ? 'No matching tasks.' : 'No saved machine tasks.'}</small>}
              </div>
            </div>}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
