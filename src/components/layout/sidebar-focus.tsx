import React from 'react';
import { useIsPresent, usePresenceData } from 'framer-motion';
import { AlarmClock, Bot, CircleAlert, CircleCheck, CircleDashed, CirclePause, CircleStop, Clock3, Gauge, GitBranch, GitCommitHorizontal, Hourglass, MessageCircleQuestionMark, RefreshCw, Server, ShieldAlert, Target } from 'lucide-react';
import { parseModelEntryKey, type ModelSelectorEntry } from '../../lib/agent/model-selector-store';
import { parseScheduledTaskCache, readScheduledTaskCache, subscribeScheduledTasks, updateScheduledTaskFocus } from '../../lib/scheduled-task-sync';
import { chatMatchesScope, type ChatScope } from '../../lib/chat-scope';
import { mergeChatCommitReceipts, readChatCommitTraces, type ChatCommitReceipt } from '../../lib/git/chat-commits';
import { canSettleFocusItem, readFocusTrace, resolveFocusModel, type ChatFocusDisposition, type FocusGroup, type FocusStatus } from '../../lib/chat-focus';
import { useLiveChats, type LiveChatLedger } from '../../lib/live-chat-ledger';
import { formatScheduledDateTime, hasActiveTaskSchedule, isScheduledTaskDue, scheduledTaskChatId, type ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import type { IdentityAvatarDescriptor } from '../ui/identity-avatar';
import { assignWorkspaceAvatars, useWorkspaceIcon, WorkspaceAvatar, workspaceIdentity, type WorkspaceIdentity, type WorkspaceSource } from '../ui/workspace-avatar';
import { ProviderIconAsset } from '../ui/provider-icon';
import { useLifecycleElapsedMs } from '../chat/lifecycle-clock';
import { modelLabel, providerLabel } from '../usage/usage-format';
import { FocusRowActions } from './sidebar-focus-actions';
import { FocusChatHover } from './sidebar-focus-hover';

const scheduleStatuses: Partial<Record<ScheduledTaskRecord['status'], FocusStatus>> = {
  running: 'working', scheduled: 'scheduled', queued: 'queued',
  paused: 'paused', failed: 'failed', completed: 'done', cancelled: 'stopped',
};

interface FocusWorkspace extends WorkspaceIdentity {
  avatar?: IdentityAvatarDescriptor;
}

interface FocusChat extends ChatFocusDisposition, WorkspaceSource {
  id: string;
  modelSelection?: string;
}
interface FocusChatDetails {
  group: FocusGroup;
  status?: FocusStatus;
  model?: ModelSelectorEntry | null;
  nextRunAt?: number;
  startedAt?: number;
  settledAt?: number;
  task?: ScheduledTaskRecord;
  question?: any;
  commits: ChatCommitReceipt[];
}

const noSchedules = () => '';
const noSubscription = () => () => {};

function scheduledTaskFocus(task: ScheduledTaskRecord, clock: number): {
  group: FocusGroup;
  status?: FocusStatus;
  attentionStatus?: FocusStatus;
  activityAt: number;
} {
  const due = isScheduledTaskDue(task, clock);
  const lastRun = task.history?.at(-1);
  const activityAt = Math.max(
    task.updatedAt || task.createdAt || 0,
    task.executedAt || 0,
    lastRun?.startedAt || 0,
    lastRun?.completedAt || 0,
    due ? task.scheduledTimestamp : 0,
  );
  let attentionStatus = scheduleStatuses[task.status];
  if (task.runNowRequestedAt || due) attentionStatus = 'queued';
  else if (hasActiveTaskSchedule(task) && lastRun?.status === 'failed') attentionStatus = 'failed';
  else if (hasActiveTaskSchedule(task) && lastRun?.status === 'cancelled') attentionStatus = 'stopped';
  if (task.status === 'running') return { group: 'working', status: 'working', attentionStatus, activityAt };

  // A due occurrence can be settled too. Only newer activity wakes it again.
  if (task.focusSettledAt && activityAt <= task.focusSettledAt) {
    return { group: 'settled', status: 'settled', attentionStatus, activityAt };
  }
  return { group: 'attention', status: attentionStatus, attentionStatus, activityAt };
}

export const formatFocusDate = (at: number) => formatScheduledDateTime(at);

function formatFocusAge(startedAt: number | undefined, now: number) {
  if (!startedAt || !Number.isFinite(startedAt)) return undefined;
  const minutes = Math.max(0, Math.floor((now - startedAt) / 60_000));
  if (minutes < 1) return '<1m';
  if (minutes < 60) return minutes + 'm';
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? hours + 'h' : Math.floor(hours / 24) + 'd';
}

function FocusWorkingDuration({ startedAt }: { startedAt: number }) {
  const elapsedMs = useLifecycleElapsedMs({ active: true, startedAt, allowLiveFallback: false });
  if (elapsedMs === null) return null;
  const seconds = Math.floor(elapsedMs / 1_000);
  const minutes = Math.floor(seconds / 60);
  const label = seconds < 60 ? `${seconds}s` : minutes < 60
    ? `${minutes}m`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return <span aria-hidden="true">{label}</span>;
}

let titleResizeObserver: ResizeObserver | undefined;

function updateTitleFade(element: Element) {
  element.toggleAttribute('data-overflow', element.scrollWidth - element.clientWidth > 1);
}

export function FocusRowTitle({ title }: { title: string }) {
  const titleRef = React.useRef<HTMLSpanElement>(null);
  React.useLayoutEffect(() => {
    const element = titleRef.current;
    if (!element) return;
    updateTitleFade(element);
    if (typeof ResizeObserver === 'undefined') return;
    titleResizeObserver ??= new ResizeObserver(entries => {
      entries.forEach(entry => updateTitleFade(entry.target));
    });
    titleResizeObserver.observe(element);
    return () => titleResizeObserver?.unobserve(element);
  }, [title]);

  return <span ref={titleRef} dir="auto" className="eterx-sidebar-focus-title" title={title}>{title}</span>;
}

export function useFocusDeviceName(enabled: boolean) {
  const [name, setName] = React.useState<string>();
  React.useEffect(() => {
    if (!enabled || name) return;
    const bridge = (window as Window & {
      electronAPI?: { getDeviceName?: () => Promise<string | null> };
    }).electronAPI;
    let mounted = true;
    void bridge?.getDeviceName?.().then(deviceName => {
      const trimmedName = deviceName?.trim();
      if (mounted && trimmedName) setName(trimmedName);
    }).catch(() => undefined);
    return () => { mounted = false; };
  }, [enabled, name]);
  return name ?? 'Local device';
}

export function useSidebarFocus<T extends FocusChat>({
  enabled, ledger, chats, chatScope, runningChats,
}: {
  enabled: boolean;
  ledger: LiveChatLedger;
  chats: T[];
  chatScope: ChatScope;
  runningChats?: Set<string>;
}) {
  const liveChats = useLiveChats(ledger, enabled);
  const snapshot = React.useSyncExternalStore(
    enabled ? subscribeScheduledTasks : noSubscription,
    enabled ? readScheduledTaskCache : noSchedules,
    noSchedules,
  );
  const schedules = React.useMemo(() => parseScheduledTaskCache(snapshot), [snapshot]);

  const [clock, setClock] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!enabled) return;
    let timer: number | undefined;
    const tick = () => {
      window.clearTimeout(timer);
      const now = Date.now();
      setClock(now);
      let next = Infinity;
      for (const chat of chats) if (chat.focusWakeAt && chat.focusWakeAt > now) next = Math.min(next, chat.focusWakeAt);
      for (const task of schedules) {
        if ((task.status === 'scheduled' || task.status === 'queued') && task.scheduledTimestamp > now) {
          next = Math.min(next, task.scheduledTimestamp);
        }
      }
      if (Number.isFinite(next)) timer = window.setTimeout(tick, Math.min(2_147_483_647, next - now));
    };
    tick();
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [enabled, chats, schedules]);

  const getWorkspace = React.useMemo(() => {
    const avatars = assignWorkspaceAvatars(enabled ? chats : [], enabled ? schedules : []);

    return (source: WorkspaceSource): FocusWorkspace => {
      const workspace = workspaceIdentity(source);
      return { ...workspace, avatar: avatars.get(workspace.identity) };
    };
  }, [enabled, chats, schedules]);

  const focusState = React.useMemo(() => {
    const groups: Record<FocusGroup, T[]> = { pinned: [], working: [], attention: [], snoozed: [], settled: [] };
    const details = new Map<string, FocusChatDetails>();
    const unlinkedTasks: Record<FocusGroup, ScheduledTaskRecord[]> = { pinned: [], working: [], attention: [], snoozed: [], settled: [] };
    const taskStates = new Map<string, ReturnType<typeof scheduledTaskFocus>>();
    if (!enabled) return { groups, details, unlinkedTasks, taskStates };

    const byChat = new Map(liveChats.map(chat => [chat.id, chat]));
    const scheduleByChat = new Map<string, ScheduledTaskRecord>();
    const scopedChatIds = new Set(chats.map(chat => chat.id));
    const findScopedChat = (task: ScheduledTaskRecord) => {
      const runChat = scheduledTaskChatId(task);
      if (runChat && scopedChatIds.has(runChat)) return runChat;
      return task.originChatId && scopedChatIds.has(task.originChatId) ? task.originChatId : undefined;
    };
    for (const task of schedules) {
      const state = scheduledTaskFocus(task, clock);
      taskStates.set(task.id, state);
      const chatId = findScopedChat(task);
      if (!chatId) continue;
      const current = scheduleByChat.get(chatId);
      const currentState = current && taskStates.get(current.id);
      if (!currentState || (state.group === 'working' && currentState.group !== 'working') ||
        (state.group === currentState.group && state.activityAt > currentState.activityAt) ||
        (state.group === 'attention' && currentState.group === 'settled')) scheduleByChat.set(chatId, task);
    }
    for (const task of schedules) {
      const chatId = findScopedChat(task);
      if (chatId && scheduleByChat.get(chatId) === task) continue;
      if (chatId || chatMatchesScope(task, chatScope)) {
        const state = taskStates.get(task.id);
        if (state) unlinkedTasks[state.group].push(task);
      }
    }
    for (const tasks of Object.values(unlinkedTasks)) {
      tasks.sort((a, b) => a.scheduledTimestamp - b.scheduledTimestamp);
    }

    for (const chat of chats) {
      const liveChat = byChat.get(chat.id);
      const trace = liveChat ? readFocusTrace(liveChat.traceLogs) : undefined;
      const task = scheduleByChat.get(chat.id);
      const taskState = task && taskStates.get(task.id);
      const awaitingInput = trace?.status === 'input';
      const activityAt = Math.max(trace?.activityAt || 0, taskState?.activityAt || 0);
      const focusUpdatedAt = chat.focusUpdatedAt || 0;
      const runWakeAt = trace?.threadSnooze?.wakeAt;
      const savedWakeAt = !task && chat.focusWakeAt && activityAt <= focusUpdatedAt ? chat.focusWakeAt : undefined;
      const wakeAt = runWakeAt || savedWakeAt;
      const snoozed = !awaitingInput && wakeAt !== undefined && wakeAt > clock;
      const working = !awaitingInput && !snoozed && (runningChats?.has(chat.id) || taskState?.group === 'working');
      const taskSettledAt = taskState?.group === 'settled' ? task?.focusSettledAt || 0 : 0;
      const settledAt = taskSettledAt > focusUpdatedAt ? taskSettledAt : chat.focusSettled ? focusUpdatedAt : 0;
      const settled = !awaitingInput && settledAt > 0 && activityAt <= settledAt;
      const group = working ? 'working' : snoozed ? 'snoozed' : settled ? 'settled' : 'attention';
      const scheduledStatus = taskState?.attentionStatus;
      const hasPendingSchedule = scheduledStatus === 'scheduled' || scheduledStatus === 'queued' ||
        scheduledStatus === 'paused' || scheduledStatus === 'woke';
      const hasCurrentTaskResult = taskState && taskState.activityAt >= (trace?.activityAt || 0);
      const status: FocusStatus | undefined = working ? 'working' : awaitingInput ? 'input' : snoozed ? 'snoozed'
        : settled ? 'settled' : savedWakeAt ? 'woke'
          : hasPendingSchedule || hasCurrentTaskResult ? scheduledStatus : trace?.status || scheduledStatus;

      groups[group].push(chat);
      details.set(chat.id, {
        group,
        status,
        task,
        question: awaitingInput ? trace?.question : undefined,
        model: (task && !working && taskState?.attentionStatus ? parseModelEntryKey(task.model) : null) ||
          resolveFocusModel(trace, liveChat?.modelSelection || chat.modelSelection),
        startedAt: working ? (task?.status === 'running' ? task.history?.at(-1)?.startedAt : trace?.startedAt) : undefined,
        settledAt: group === 'settled' ? settledAt : undefined,
        nextRunAt: wakeAt || (task && (task.runNowRequestedAt ?? (hasActiveTaskSchedule(task) ? task.scheduledTimestamp : undefined))),
        commits: mergeChatCommitReceipts(
          liveChat?.workspaceCommits,
          liveChat ? readChatCommitTraces(liveChat.traceLogs, chat.id) : undefined,
        ),
      });
    }
    groups.snoozed.sort((a, b) => (details.get(a.id)?.nextRunAt || 0) - (details.get(b.id)?.nextRunAt || 0));
    groups.settled.sort((a, b) => (details.get(b.id)?.settledAt || 0) - (details.get(a.id)?.settledAt || 0));
    return { groups, details, unlinkedTasks, taskStates };
  }, [enabled, liveChats, chats, chatScope, runningChats, schedules, clock]);

  return { ...focusState, getWorkspace };
}

const statusStyles = {
  working: { label: 'Working', icon: CircleDashed },
  approval: { label: 'Approval', icon: ShieldAlert },
  input: { label: 'Input', icon: MessageCircleQuestionMark },
  waiting: { label: 'Waiting', icon: Hourglass },
  goal: { label: 'Goal', icon: Target },
  limited: { label: 'Limited', icon: Gauge },
  done: { label: 'Done', icon: CircleCheck },
  failed: { label: 'Failed', icon: CircleAlert },
  stopped: { label: 'Stopped', icon: CircleStop },
  scheduled: { label: 'Scheduled', icon: AlarmClock },
  queued: { label: 'Queued', icon: Clock3 },
  paused: { label: 'Paused', icon: CirclePause },
  snoozed: { label: 'Snoozed', icon: AlarmClock },
  woke: { label: 'Woke', icon: AlarmClock },
  settled: { label: 'Settled', icon: CircleCheck },
  pending: { label: 'Pending', icon: RefreshCw },
} satisfies Record<FocusStatus, { label: string; icon: typeof CircleCheck }>;

function FocusProvider({ model, fallback }: {
  model?: ModelSelectorEntry | null;
  fallback?: 'anthropic' | 'codex';
}) {
  const provider = model?.provider || fallback;
  const [failedProvider, setFailedProvider] = React.useState<string>();
  if (!provider) return null;
  const name = provider === 'anthropic' ? 'Claude' : providerLabel(provider);
  const label = model?.modelId ? name + ' · ' + model.modelId : name;
  return (
    <span role="img" aria-label={label} title={label} className="eterx-sidebar-focus-provider"
      onErrorCapture={() => setFailedProvider(provider)}>
      {failedProvider === provider ? (
        <Bot size={15} strokeWidth={1.7} aria-hidden="true" />
      ) : provider === 'anthropic' ? (
        <span className="eterx-sidebar-focus-claude" aria-hidden="true" />
      ) : (
        <ProviderIconAsset provider={provider} className="size-[18px]"
          color={provider === 'openai' || provider === 'codex' ? 'currentColor' : undefined} />
      )}
    </span>
  );
}

function FocusWorkspaceLabel({ workspace, showCustomIcon = false }: { workspace: FocusWorkspace; showCustomIcon?: boolean }) {
  const preference = useWorkspaceIcon(showCustomIcon ? workspace.path : null);
  return (
    <>
      <WorkspaceAvatar workspace={workspace} descriptor={workspace.avatar} preference={preference} size={18} />
      <span className="eterx-sidebar-focus-workspace" title={workspace.path || workspace.name}>{workspace.name}</span>
    </>
  );
}

export function FocusChatPreview({
  title, workspace, status, settled, date, model, fallback, commits, task, nextRunAt,
}: {
  title: string;
  workspace: FocusWorkspace;
  status?: FocusStatus;
  settled: boolean;
  date?: string;
  model?: ModelSelectorEntry | null;
  fallback?: 'anthropic' | 'codex';
  commits: ChatCommitReceipt[];
  task?: ScheduledTaskRecord;
  nextRunAt?: number;
}) {
  const branch = commits.find(commit => Boolean(commit.branch))?.branch;
  const statusLabel = settled ? 'Settled' : status ? statusStyles[status].label : undefined;
  return (
    <div className="eterx-focus-preview-details">
      <strong>{title}</strong>
      <div className="eterx-focus-preview-line"><FocusWorkspaceLabel workspace={workspace} /></div>
      {branch && (
        <div className="eterx-focus-preview-line" aria-label={'Last commit branch ' + branch}>
          <GitBranch size={15} aria-hidden="true" />
          <span>{branch}</span>
        </div>
      )}
      {(model || fallback) && (
        <div className="eterx-focus-preview-line">
          <FocusProvider model={model} fallback={fallback} />
          <span>{model?.modelId ? modelLabel(model.modelId) : fallback === 'anthropic' ? 'Claude' : 'Codex'}</span>
        </div>
      )}
      {task && task.title !== title && (
        <div className="eterx-focus-preview-line"><AlarmClock size={15} aria-hidden="true" /><span>{task.title}</span></div>
      )}
      {task && (
        <div className="eterx-focus-preview-line"><span>{task.agentName}{task.lastError ? ` · ${task.lastError}` : ''}</span></div>
      )}
      {nextRunAt !== undefined && (
        <div className="eterx-focus-preview-line">
          <AlarmClock size={15} aria-hidden="true" />
          <span>{formatFocusDate(nextRunAt)}{task?.recurrence && !['none', 'once'].includes(task.recurrence) ? ' · ' + task.recurrence : ''}</span>
        </div>
      )}
      {(statusLabel || date) && (
        <div className="eterx-focus-preview-line eterx-focus-preview-date">
          <Clock3 size={15} aria-hidden="true" />
          <span>{[statusLabel, date].filter(Boolean).join(' · ')}</span>
        </div>
      )}
    </div>
  );
}

export function FocusRowContent({
  rowId, workspace, status, age, date, title, deviceName, startedAt, model, fallback, options, commits, actions, input,
}: {
  rowId: string;
  workspace: FocusWorkspace;
  status?: FocusStatus;
  age?: string;
  date?: string;
  title: React.ReactNode;
  deviceName: string;
  startedAt?: number;
  model?: ModelSelectorEntry | null;
  fallback?: 'anthropic' | 'codex';
  options?: React.ReactNode;
  commits?: ChatCommitReceipt[];
  actions?: React.ReactNode;
  input?: React.ReactNode;
}) {
  const present = useIsPresent();
  const exitStatuses = usePresenceData() as ReadonlyMap<string, FocusStatus | undefined> | undefined;
  const displayStatus = present ? status : exitStatuses?.get(rowId) || status;
  const indicator = displayStatus && displayStatus !== 'settled' && statusStyles[displayStatus];
  const Icon = indicator ? indicator.icon : null;
  return (
    <span className="eterx-sidebar-focus-card">
      <span className="eterx-sidebar-focus-row-header">
        <FocusWorkspaceLabel workspace={workspace} showCustomIcon />
        <span className="eterx-focus-row-end" data-has-input={present && Boolean(input) || undefined}
          data-has-actions={present && Boolean(actions) || undefined}>
          {present && input ? input : (
            <span className="eterx-focus-row-result">
              {indicator && Icon ? (
                <span className="eterx-sidebar-focus-status" data-status={displayStatus} title={date}>
                  <span className="eterx-sidebar-focus-status-icon" aria-hidden="true">
                    <Icon size={displayStatus === 'working' ? 16 : 15} strokeWidth={1.9} />
                  </span>
                  {indicator.label}
                  {displayStatus === 'working' && startedAt !== undefined && startedAt > 0 && (
                    <FocusWorkingDuration startedAt={startedAt} />
                  )}
                </span>
              ) : age && <span className="eterx-sidebar-focus-age" title={date}>{age}</span>}
            </span>
          )}
          {present && actions}
        </span>
      </span>
      <span className="eterx-sidebar-focus-title-line">{title}</span>
      <span className="eterx-sidebar-focus-row-footer">
        <span className="eterx-sidebar-focus-machine" title={deviceName}>
          <Server size={15} strokeWidth={1.65} aria-hidden="true" />
          <span className="eterx-sidebar-focus-detail">{deviceName}</span>
        </span>
        {!!commits?.length && (
          <button
            type="button"
            data-focus-commit-badge
            aria-label={commits.length + (commits.length === 1 ? ' chat commit' : ' chat commits')}
            className="eterx-sidebar-focus-commits"
            onClick={event => event.stopPropagation()}
          >
            <GitCommitHorizontal size={14} aria-hidden="true" />
            {commits.length}
          </button>
        )}
        {options}
        <FocusProvider model={model} fallback={fallback} />
      </span>
    </span>
  );
}

export function FocusTaskRow({ task, workspace, status, deviceName, now, onOpen }: {
  task: ScheduledTaskRecord;
  workspace: FocusWorkspace;
  status?: FocusStatus;
  deviceName: string;
  now: number;
  onOpen: (task: ScheduledTaskRecord) => void;
}) {
  const nextRunAt = task.runNowRequestedAt ?? (hasActiveTaskSchedule(task) ? task.scheduledTimestamp : undefined);
  const lastRun = task.history?.at(-1);
  const model = parseModelEntryKey(nextRunAt !== undefined ? task.model : lastRun?.model) || parseModelEntryKey(task.model);
  const settledAt = status === 'settled' ? task.focusSettledAt ?? undefined : undefined;
  const eventAt = settledAt ?? nextRunAt ?? lastRun?.completedAt ?? lastRun?.startedAt ?? task.updatedAt ?? task.createdAt;
  const eventTime = formatFocusDate(eventAt);
  return (
    <FocusChatHover
      commits={[]}
      disabled={false}
      preview={
        <FocusChatPreview title={task.title} workspace={workspace} status={status} settled={status === 'settled'}
          model={model} commits={[]} task={task} nextRunAt={nextRunAt}
          date={nextRunAt === undefined ? eventTime : undefined} />
      }
    >
      <div
        role="button"
        tabIndex={0}
        aria-label={'Open scheduled task ' + task.title}
        className="eterx-sidebar-focus-row"
        data-focus-status={status}
        onClick={event => {
          if (event.currentTarget.contains(event.target as Node)) onOpen(task);
        }}
        onKeyDown={event => {
          if (event.target !== event.currentTarget || !['Enter', ' '].includes(event.key)) return;
          event.preventDefault();
          onOpen(task);
        }}
      >
        <FocusRowContent
          rowId={'task:' + task.id}
          workspace={workspace}
          status={status}
          age={formatFocusAge(settledAt, now)}
          date={eventTime}
          title={<FocusRowTitle title={task.title} />}
          deviceName={deviceName}
          startedAt={lastRun?.startedAt}
          model={model}
          actions={(
            <FocusRowActions
              task={task}
              onViewTask={onOpen}
              settled={status === 'settled'}
              onSettle={canSettleFocusItem(status) ? () => updateScheduledTaskFocus(task.id, { action: status === 'settled' ? 'restore' : 'settle' }) : undefined}
            />
          )}
        />
      </div>
    </FocusChatHover>
  );
}
