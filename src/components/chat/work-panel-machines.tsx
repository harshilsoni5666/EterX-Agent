'use client';

import { useEffect, useMemo, useState } from 'react';
import * as Dropdown from '@radix-ui/react-dropdown-menu';
import {
  Check, ChevronDown, CircleAlert, LaptopMinimal, ListChecks, Loader2, Monitor, Plus, RefreshCw,
  Settings2, ShieldCheck, Square, Star,
} from 'lucide-react';
import { subscribeVisibleInterval, useAppVisibility } from '../../lib/app-visibility';
import {
  checkMachines, formatElapsedCompact, formatMachineBytes, isMachineTaskLive, machineCommand,
  openMachineDialog, routeKindLabel, setMachinePinned, sortMachines, taskStatus, useMachines,
  type HostResources, type MachineTask,
} from '../../lib/machines';
import { isPinnedMachineBoundary, machineRouteMeta } from '../layout/machine-picker';
import { ActivityDisclosure } from './activity-disclosure';
import ui from '../layout/machines.module.css';

function percent(used: number, total: number) {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((used / total) * 100)));
}

function formatExactBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const tb = 1024 ** 4;
  const gb = 1024 ** 3;
  const mb = 1024 ** 2;
  if (bytes >= tb) return `${(bytes / tb).toFixed(2)} TB`;
  if (bytes >= gb) return `${(bytes / gb).toFixed(1)} GB`;
  if (bytes >= mb) return `${Math.round(bytes / mb)} MB`;
  return formatMachineBytes(bytes);
}

/**
 * Matches T3 Code's top-of-panel machine row (`BranchToolbar panelSection="machine"`,
 * e.g. `[LaptopIcon] zbook`). Shows the current machine and opens a full-width switcher
 * to run on a paired remote machine, pin favorites, inspect tasks, or open Settings -> Machines.
 */
export function WorkPanelMachineRow({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const { desktop, localName, machines, tasks } = useMachines();
  const [open, setOpen] = useState(false);
  const ordered = useMemo(() => sortMachines(machines), [machines]);
  const liveCount = useMemo(() => tasks.filter(isMachineTaskLive).length, [tasks]);
  const waitingCount = useMemo(() => tasks.filter(task => isMachineTaskLive(task) && task.needsInput).length, [tasks]);

  if (!desktop) return null;
  const label = localName || 'This machine';
  const taskBadge = waitingCount || liveCount;

  return <div className={ui.wpMachineRowWrap}>
    <Dropdown.Root modal={false} open={open} onOpenChange={next => {
      setOpen(next);
      if (next && machines.length) checkMachines(machines);
    }}>
      <Dropdown.Trigger asChild>
        <button type="button" className="eterx-work-panel-row"
          aria-label={`Run on ${label}`}
          title={`${label}${ordered.length ? ` · ${ordered.length} paired machine${ordered.length > 1 ? 's' : ''}` : ''}`}>
          <LaptopMinimal size={16} aria-hidden="true" />
          <span className="eterx-work-panel-label" data-work-panel-fade="">{label}</span>
          {waitingCount > 0
            ? <span className="eterx-work-panel-failed">{waitingCount} input</span>
            : liveCount > 0 && <span className="eterx-work-panel-status">{liveCount} running</span>}
          <ChevronDown size={14} data-open={open} aria-hidden="true" />
        </button>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className={`${ui.menu} ${ui.wpMenu}`} side="bottom" align="start" sideOffset={4} collisionPadding={10}>
          <Dropdown.Label>Run on</Dropdown.Label>
          <Dropdown.Item>
            <LaptopMinimal size={15} aria-hidden="true" />
            <span className={ui.grow}>{label}</span>
            <Check size={14} strokeWidth={2.05} aria-hidden="true" />
          </Dropdown.Item>
          {ordered.length > 0 && <>
            <Dropdown.Separator />
            {ordered.map((machine, index) => (
              <div key={machine.id}>
                {isPinnedMachineBoundary(ordered, index) && <Dropdown.Separator />}
                <Dropdown.Item className={ui.wpMenuRow}
                  onSelect={() => openMachineDialog({ page: 'new', id: machine.id })}>
                  <span className={ui.wpDot} data-status={machine.status} aria-hidden="true" />
                  <span className={ui.grow} title={machine.name}>{machine.name}</span>
                  {machine.dpop && <ShieldCheck size={12} className={ui.wpShield} aria-hidden="true" />}
                  <span className={ui.railMeta} data-status={machine.status}>{machineRouteMeta(machine)}</span>
                  <button type="button" className={ui.pinToggle} data-pinned={Boolean(machine.pinned)}
                    aria-label={machine.pinned ? `Unpin ${machine.name}` : `Pin ${machine.name}`}
                    title={machine.pinned ? 'Unpin machine' : 'Pin machine'}
                    onPointerDown={event => { event.stopPropagation(); event.preventDefault(); }}
                    onClick={event => {
                      event.stopPropagation();
                      event.preventDefault();
                      void setMachinePinned(machine.id, !machine.pinned).catch(() => {});
                    }}>
                    <Star size={12} fill={machine.pinned ? 'currentColor' : 'none'} aria-hidden="true" />
                  </button>
                </Dropdown.Item>
              </div>
            ))}
          </>}
          {(tasks.length > 0 || onOpenSettings) && <Dropdown.Separator />}
          {tasks.length > 0 && (
            <Dropdown.Item onSelect={() => openMachineDialog({ page: 'history' })}>
              <ListChecks size={15} aria-hidden="true" />
              <span className={ui.grow}>Machine tasks</span>
              {taskBadge > 0
                ? <b className={ui.badge} data-waiting={waitingCount > 0}>{taskBadge}</b>
                : <small>{tasks.length}</small>}
            </Dropdown.Item>
          )}
          {onOpenSettings && (
            <Dropdown.Item onSelect={onOpenSettings}>
              {ordered.length ? <Settings2 size={15} aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
              <span>{ordered.length ? 'Manage machines' : 'Add machine'}</span>
            </Dropdown.Item>
          )}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  </div>;
}

/**
 * Matches T3 Code's `ThreadDetailsMachineLoad`: compact 3-row CPU / Memory / Disk
 * section directly beneath Context with no heading, thin muted bars, and tabular values.
 */
export function WorkPanelMachineLoad({ present }: { present: boolean }) {
  const { desktop } = useMachines();
  const visible = useAppVisibility();
  const [resources, setResources] = useState<HostResources | null>(null);

  const active = Boolean(desktop && present && visible);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const sample = () => {
      void machineCommand<HostResources>('local-resources')
        .then(next => { if (!cancelled) setResources(next); })
        .catch(() => {});
    };
    sample();
    return subscribeVisibleInterval(sample, 5000);
  }, [active]);

  if (!desktop || !resources) return null;

  const memUsed = Math.max(0, resources.totalMemoryBytes - resources.availableMemoryBytes);
  const memPct = percent(memUsed, resources.totalMemoryBytes);
  const cpuPct = resources.cpuUtilization != null ? Math.round(resources.cpuUtilization * 100) : null;
  const diskPct = resources.disk ? percent(resources.disk.usedBytes, resources.disk.totalBytes) : null;
  const tone = (p: number | null) => p === null ? undefined : p >= 90 ? 'error' : p >= 75 ? 'warning' : undefined;

  return <section className={ui.wpLoad} aria-label="Machine load">
    <div className={ui.wpLoadLine} data-tone={tone(cpuPct)}
      title={`${resources.cpuCount} logical CPUs${resources.platform !== 'win32' && resources.loadAverage !== null ? ` · load ${resources.loadAverage.toFixed(2)}` : ''}`}>
      <span>CPU</span>
      <div className={ui.wpLoadTrack} role="meter" aria-label="CPU" aria-valuemin={0} aria-valuemax={100} aria-valuenow={cpuPct ?? 0}>
        <i style={{ width: `${cpuPct ?? 0}%` }} />
      </div>
      <span>{cpuPct === null ? '—' : `${cpuPct}%`}</span>
    </div>
    <div className={ui.wpLoadLine} data-tone={tone(memPct)}
      title={`${formatExactBytes(resources.availableMemoryBytes)} available`}>
      <span>Memory</span>
      <div className={ui.wpLoadTrack} role="meter" aria-label="Memory" aria-valuemin={0} aria-valuemax={100} aria-valuenow={memPct}>
        <i style={{ width: `${memPct}%` }} />
      </div>
      <span>{`${formatExactBytes(memUsed)} / ${formatExactBytes(resources.totalMemoryBytes)}`}</span>
    </div>
    {resources.disk && <div className={ui.wpLoadLine} data-tone={tone(diskPct)}
      title={`${formatExactBytes(resources.disk.freeBytes)} free`}>
      <span>Disk</span>
      <div className={ui.wpLoadTrack} role="meter" aria-label="Disk" aria-valuemin={0} aria-valuemax={100} aria-valuenow={diskPct ?? 0}>
        <i style={{ width: `${diskPct ?? 0}%` }} />
      </div>
      <span>{`${formatExactBytes(resources.disk.usedBytes)} / ${formatExactBytes(resources.disk.totalBytes)}`}</span>
    </div>}
  </section>;
}

function TaskRow({ task, machineName, now, onStop }: {
  task: MachineTask;
  machineName: string;
  now: number;
  onStop?: () => void;
}) {
  const live = isMachineTaskLive(task);
  const elapsed = formatElapsedCompact((task.endedAt || now) - task.createdAt);
  const label = taskStatus(task);
  return <div className={ui.wpTaskWrap}>
    <button type="button" className="eterx-work-panel-row"
      title={`${task.title}\n${machineName} · ${label}`}
      onClick={() => openMachineDialog({ page: 'task', id: task.id })}>
      {task.needsInput || task.status === 'failed'
        ? <CircleAlert size={14} className={ui.warning} aria-hidden="true" />
        : task.offline
          ? <RefreshCw size={13} aria-hidden="true" />
          : live
            ? <Loader2 size={14} className="motion-safe:animate-spin" aria-hidden="true" />
            : <Monitor size={14} aria-hidden="true" />}
      <span className="eterx-work-panel-label" data-work-panel-fade="">{task.title}</span>
      <span className="eterx-work-panel-meta">{task.needsInput ? 'Input' : elapsed}</span>
    </button>
    {live && onStop && <button type="button" className="eterx-work-panel-icon-button" title="Stop remote task"
      aria-label={'Stop task on ' + machineName} onClick={onStop}><Square size={11} aria-hidden="true" /></button>}
  </div>;
}

/**
 * Paired remote machines & delegated tasks section. Renders only when at least one
 * remote machine is paired or a remote task exists, keeping single-machine panels minimal.
 */
export function WorkPanelMachines({ chatId, present, onOpenSettings }: {
  chatId: string;
  present: boolean;
  onOpenSettings?: () => void;
}) {
  const { desktop, machines, tasks } = useMachines();
  const visible = useAppVisibility();
  const [open, setOpen] = useState(true);
  const [otherOpen, setOtherOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const orderedMachines = useMemo(() => sortMachines(machines), [machines]);
  const chatTasks = useMemo(() => tasks.filter(task => task.parent === chatId).slice(0, 8), [tasks, chatId]);
  const otherLiveTasks = useMemo(
    () => tasks.filter(task => task.parent !== chatId && isMachineTaskLive(task)).slice(0, 6),
    [tasks, chatId],
  );
  const hasLiveTask = useMemo(() => tasks.some(isMachineTaskLive), [tasks]);
  const liveCount = useMemo(() => tasks.filter(isMachineTaskLive).length, [tasks]);
  const waitingCount = useMemo(() => tasks.filter(task => isMachineTaskLive(task) && task.needsInput).length, [tasks]);

  useEffect(() => {
    if (!desktop || !present || !visible || !open || !hasLiveTask) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [desktop, present, visible, open, hasLiveTask]);

  if (!desktop || (!orderedMachines.length && !chatTasks.length && !otherLiveTasks.length)) return null;

  return <section className="eterx-work-panel-section" aria-label="Remote machines">
    <div className="eterx-work-panel-agent-toolbar">
      <button type="button" className="eterx-work-panel-row" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <Monitor size={15} aria-hidden="true" />
        <span className="eterx-work-panel-label" data-work-panel-fade="">Machines</span>
        {waitingCount > 0
          ? <span className="eterx-work-panel-failed">{waitingCount} input</span>
          : liveCount > 0
            ? <span className="eterx-work-panel-status">{liveCount} running</span>
            : <span className="eterx-work-panel-meta">{orderedMachines.length}</span>}
        <ChevronDown size={14} data-open={open} aria-hidden="true" />
      </button>
      {onOpenSettings && <button type="button" className="eterx-work-panel-icon-button" title="Manage machines"
        aria-label="Manage machines" onClick={onOpenSettings}><Plus size={14} aria-hidden="true" /></button>}
    </div>
    <ActivityDisclosure id="eterx-work-panel-machines" open={open}>
      {orderedMachines.length > 0 && <div className={ui.wpList}>
        {orderedMachines.map(machine => {
          const routeInfo = machine.status === 'online'
            ? `${routeKindLabel(machine.activeRouteKind)}${machine.latencyMs !== undefined ? ` · ${machine.latencyMs}ms` : ''}`
            : machine.status === 'revoked' ? 'Revoked' : machine.status === 'offline' ? 'Offline' : 'Idle';
          return <button key={machine.id} type="button" className="eterx-work-panel-row"
            title={`${machine.name} · ${routeInfo}${machine.dpop ? ' · DPoP verified' : ''}\nClick to run a task on this machine`}
            onClick={() => openMachineDialog({ page: 'new', id: machine.id })}>
            <span className={ui.wpDot} data-status={machine.status} aria-hidden="true" />
            <span className="eterx-work-panel-label" data-work-panel-fade="">{machine.name}</span>
            {machine.dpop && <ShieldCheck size={12} className={ui.wpShield} aria-hidden="true" />}
            <span className="eterx-work-panel-meta">{routeInfo}</span>
          </button>;
        })}
      </div>}

      {chatTasks.length > 0 && <div className={ui.wpList}>
        {chatTasks.map(task => {
          const name = machines.find(m => m.id === task.machineId)?.name || 'Remote';
          return <TaskRow key={task.id} task={task} machineName={name} now={now}
            onStop={() => void machineCommand('stop', { id: task.id }).catch(() => {})} />;
        })}
      </div>}

      {otherLiveTasks.length > 0 && <>
        <button type="button" className="eterx-work-panel-row" aria-expanded={otherOpen} onClick={() => setOtherOpen(v => !v)}>
          <Monitor size={14} aria-hidden="true" />
          <span className="eterx-work-panel-label" data-work-panel-fade="">Other chats</span>
          <span className="eterx-work-panel-status">{otherLiveTasks.length} active</span>
          <ChevronDown size={13} data-open={otherOpen} aria-hidden="true" />
        </button>
        <ActivityDisclosure id="eterx-work-panel-machines-other" open={otherOpen}>
          <div className={ui.wpList}>
            {otherLiveTasks.map(task => {
              const name = machines.find(m => m.id === task.machineId)?.name || 'Remote';
              return <TaskRow key={task.id} task={task} machineName={name} now={now}
                onStop={() => void machineCommand('stop', { id: task.id }).catch(() => {})} />;
            })}
          </div>
        </ActivityDisclosure>
      </>}
    </ActivityDisclosure>
  </section>;
}
