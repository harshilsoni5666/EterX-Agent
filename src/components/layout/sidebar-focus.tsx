import React from 'react';
import { useIsPresent, usePresenceData } from 'framer-motion';
import {
  AlarmClock, AlarmClockOff, ArrowRightLeft, Bot, CircleAlert, CircleCheck, CircleDashed, CircleDotDashed, CirclePause, CircleStop,
  Clock3, Cloud, ExternalLink, FolderGit2, FolderInput, Gauge, GitBranch, GitCommitHorizontal, GitPullRequest,
  Laptop, MessageCircleQuestionMark, Monitor, Pin, PinOff, RefreshCw, Server, ShieldAlert,
  SquareDashed, SquarePen, Target, Terminal, Undo2,
} from 'lucide-react';
import type { FocusDropVerb } from './desktop-focus-list';
import { appStorage, appStorageReady } from '../../lib/client-storage';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';
import { isDeviceMachineKind, normalizeDeviceName, type DeviceMachineKind } from '../../lib/device-identity-shared';
import { parseModelEntryKey, type ModelSelectorEntry } from '../../lib/agent/model-selector-store';
import { parseScheduledTaskCache, readScheduledTaskCache, subscribeScheduledTasks, updateScheduledTaskFocus } from '../../lib/scheduled-task-sync';
import { chatMatchesScope, type ChatScope } from '../../lib/chat-scope';
import { mergeChatCommitReceipts, readChatCommitTraces, type ChatCommitReceipt } from '../../lib/git/chat-commits';
import { canSettleFocusItem, readFocusTrace, resolveFocusModel, type ChatFocusDisposition, type FocusGroup, type FocusStatus } from '../../lib/chat-focus';
import type { DevelopmentLink } from '../../lib/development/links';
import { formatSnoozeWakeLabel, getNextFocusWakeDeadline, isChatEffectivelySnoozed, isIndefiniteSnooze, QUEUED_TURN_START_GRACE_MS, resolveChatWokeAt } from '../../lib/sidebar-snooze';
import { sortChatsWithOrderKeys, WorkingExitGraceTracker } from '../../lib/sidebar-sort';
import type { ChatDevelopmentSummary, WorkspaceBranchInfo } from '../../lib/sidebar-focus-signals';
import type { DesktopSidebarPreferences, SidebarRowPlacement, SidebarRowTokenId } from '../../lib/sidebar-triage';
import { useLiveChats, type LiveChatLedger } from '../../lib/live-chat-ledger';
import { formatScheduledDateTime, hasActiveTaskSchedule, isScheduledTaskDue, scheduledTaskChatId, type ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import type { IdentityAvatarDescriptor } from '../ui/identity-avatar';
import { assignWorkspaceAvatars, useWorkspaceIcon, WorkspaceAvatar, workspaceIdentity, type WorkspaceIdentity, type WorkspaceSource } from '../ui/workspace-avatar';
import { ProviderIconAsset } from '../ui/provider-icon';
import { useLifecycleElapsedMs } from '../chat/lifecycle-clock';
import { modelLabel, providerLabel } from '../usage/usage-format';
import { FocusRowActions, FocusWokeBadge } from './sidebar-focus-actions';
import { FocusChatHover } from './sidebar-focus-hover';

export type FocusRowVariant = 'card' | 'slim' | 'folder' | 'folder-multiline';

const scheduleStatuses: Partial<Record<ScheduledTaskRecord['status'], FocusStatus>> = {
  running: 'working', scheduled: 'scheduled', queued: 'queued',
  paused: 'paused', failed: 'failed', completed: 'done', cancelled: 'stopped',
};

export interface FocusWorkspace extends WorkspaceIdentity {
  avatar?: IdentityAvatarDescriptor;
  isNoProject?: boolean;
}

export interface FocusChat extends ChatFocusDisposition, WorkspaceSource {
  id: string;
  updatedAt: number;
  modelSelection?: string;
}

export interface FocusChatDetails {
  group: FocusGroup;
  status?: FocusStatus;
  model?: ModelSelectorEntry | null;
  providerHistory?: ModelSelectorEntry[];
  runningSubagents: number;
  isLiveRun?: boolean;
  queuedTurnAt?: number;
  wokeAt?: number;
  nextRunAt?: number;
  runWakeAt?: number;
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

export const formatFocusDate = (at: number) => (
  isIndefiniteSnooze(at) ? 'Indefinitely' : formatScheduledDateTime(at)
);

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

export function FocusRowTitle({ title, wrapTwoLines = false }: { title: string; wrapTwoLines?: boolean }) {
  return (
    <span
      dir="auto"
      className={`eterx-sidebar-focus-title${wrapTwoLines ? ' eterx-sidebar-focus-title-wrap' : ''}`}
      title={title}
    >
      {title}
    </span>
  );
}

const FOCUS_DEVICE_CACHE_KEY = 'eterx.focus.deviceInfo';

interface FocusDeviceInfo {
  name: string;
  kind: DeviceMachineKind;
}

let cachedFocusDeviceInfo: FocusDeviceInfo | null = null;

function readStoredFocusDeviceInfo(): FocusDeviceInfo | null {
  if (cachedFocusDeviceInfo) return cachedFocusDeviceInfo;
  try {
    const raw = appStorage.getItem(FOCUS_DEVICE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { name?: unknown; kind?: unknown };
    const name = typeof parsed?.name === 'string' ? normalizeDeviceName(parsed.name) : null;
    if (!name) return null;
    const info: FocusDeviceInfo = {
      name,
      kind: isDeviceMachineKind(parsed.kind) ? parsed.kind : 'server',
    };
    cachedFocusDeviceInfo = info;
    return info;
  } catch {
    return null;
  }
}

function persistFocusDeviceInfo(info: FocusDeviceInfo) {
  cachedFocusDeviceInfo = info;
  try {
    appStorage.setItem(FOCUS_DEVICE_CACHE_KEY, JSON.stringify(info));
  } catch {
    // Storage quota errors must never break sidebar rendering.
  }
}

export function FocusMachineIcon({
  kind = 'server',
  size = 13.5,
  className,
}: {
  kind?: DeviceMachineKind;
  size?: number;
  className?: string;
}) {
  if (kind === 'laptop') return <Laptop size={size} strokeWidth={1.65} className={className} aria-hidden="true" />;
  if (kind === 'desktop' || kind === 'mac-mini' || kind === 'mac-studio') {
    return <Monitor size={size} strokeWidth={1.65} className={className} aria-hidden="true" />;
  }
  if (kind === 'cloud') return <Cloud size={size} strokeWidth={1.65} className={className} aria-hidden="true" />;
  return <Server size={size} strokeWidth={1.65} className={className} aria-hidden="true" />;
}

/** Resolve the host machine's real name and icon classification across Electron and local web runtime. */
export function useFocusDeviceInfo(enabled: boolean): FocusDeviceInfo {
  const [info, setInfo] = React.useState<FocusDeviceInfo | null>(() => readStoredFocusDeviceInfo());

  React.useEffect(() => {
    if (!enabled) return;
    let mounted = true;

    void appStorageReady.then(() => {
      if (!mounted) return;
      const stored = readStoredFocusDeviceInfo();
      if (stored) {
        setInfo(current => (current?.name === stored.name && current?.kind === stored.kind ? current : stored));
      }
    });

    const bridge = (window as Window & {
      electronAPI?: { getDeviceName?: () => Promise<string | null> };
    }).electronAPI;

    const applyUpdate = (nextName: string | null | undefined, nextKind?: DeviceMachineKind) => {
      if (!mounted) return;
      const cleanName = normalizeDeviceName(nextName);
      if (!cleanName) return;
      setInfo(current => {
        const merged: FocusDeviceInfo = {
          name: cleanName,
          kind: nextKind ?? current?.kind ?? 'server',
        };
        if (current?.name === merged.name && current?.kind === merged.kind) return current;
        persistFocusDeviceInfo(merged);
        return merged;
      });
    };

    void bridge?.getDeviceName?.().then(deviceName => applyUpdate(deviceName)).catch(() => undefined);

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    void fetch('/api/device', {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller?.signal,
    })
      .then(async response => {
        if (!response.ok) return null;
        return response.json() as Promise<{ name?: string; kind?: unknown }>;
      })
      .then(payload => {
        if (!payload) return;
        const kind = isDeviceMachineKind(payload.kind) ? payload.kind : undefined;
        applyUpdate(payload.name, kind);
      })
      .catch(() => undefined);

    return () => {
      mounted = false;
      controller?.abort();
    };
  }, [enabled]);

  return info ?? { name: 'Local device', kind: 'server' };
}

export function useFocusDeviceName(enabled: boolean) {
  return useFocusDeviceInfo(enabled).name;
}

export function useSidebarFocus<T extends FocusChat>({
  enabled,
  desktop,
  ledger,
  chats,
  chatScope,
  runningChats,
  pinnedChatIds,
  pinOrderKeys,
  activeOrderKeys,
  pendingTriageIds,
  workingShelfEnabled = true,
  sortMode = 'recent',
}: {
  enabled: boolean;
  desktop: boolean;
  ledger: LiveChatLedger;
  chats: T[];
  chatScope: ChatScope;
  runningChats?: Set<string>;
  pinnedChatIds?: ReadonlySet<string>;
  pinOrderKeys?: ReadonlyMap<string, string>;
  activeOrderKeys?: ReadonlyMap<string, string>;
  pendingTriageIds?: ReadonlySet<string>;
  workingShelfEnabled?: boolean;
  sortMode?: 'recent' | 'oldest' | 'title';
}) {
  const liveChats = useLiveChats(ledger, enabled);
  const snapshot = React.useSyncExternalStore(
    enabled ? subscribeScheduledTasks : noSubscription,
    enabled ? readScheduledTaskCache : noSchedules,
    noSchedules,
  );
  const schedules = React.useMemo(() => parseScheduledTaskCache(snapshot), [snapshot]);
  const workingGraceRef = React.useRef<WorkingExitGraceTracker | null>(null);
  if (!workingGraceRef.current) workingGraceRef.current = new WorkingExitGraceTracker();

  const [clockTick, setClockTick] = React.useState(0);

  const getWorkspace = React.useMemo(() => {
    const avatars = assignWorkspaceAvatars(enabled ? chats : [], enabled ? schedules : []);

    return (source: WorkspaceSource): FocusWorkspace => {
      const workspace = workspaceIdentity(source);
      const isNoProject = !source.workspacePath?.trim() && !source.importFolder?.trim();
      return {
        ...workspace,
        name: desktop && isNoProject ? 'No project' : workspace.name,
        avatar: avatars.get(workspace.identity),
        isNoProject: desktop && isNoProject,
      };
    };
  }, [desktop, enabled, chats, schedules]);

  const focusState = React.useMemo(() => {
    const clock = Math.max(Date.now(), clockTick);
    const groups: Record<FocusGroup, T[]> = { pinned: [], working: [], attention: [], snoozed: [], settled: [] };
    const details = new Map<string, FocusChatDetails>();
    const unlinkedTasks: Record<FocusGroup, ScheduledTaskRecord[]> = { pinned: [], working: [], attention: [], snoozed: [], settled: [] };
    const taskStates = new Map<string, ReturnType<typeof scheduledTaskFocus>>();
    if (!enabled) return { groups, details, unlinkedTasks, taskStates, nextDeadline: null, clock };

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
      if (desktop && pendingTriageIds?.has('task:' + task.id) && state.group !== 'working') {
        state.group = 'settled';
        state.status = 'pending';
      }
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
        if (state) unlinkedTasks[state.group === 'working' && !workingShelfEnabled ? 'attention' : state.group].push(task);
      }
    }
    for (const tasks of Object.values(unlinkedTasks)) {
      tasks.sort((a, b) => a.scheduledTimestamp - b.scheduledTimestamp);
    }

    const preliminary = chats.map(chat => {
      const liveChat = byChat.get(chat.id);
      const trace = liveChat ? readFocusTrace(liveChat.traceLogs) : undefined;
      const task = scheduleByChat.get(chat.id);
      const taskState = task && taskStates.get(task.id);
      const awaitingInput = trace?.status === 'input';
      const activityAt = Math.max(trace?.activityAt || 0, taskState?.activityAt || 0);
      const focusUpdatedAt = chat.focusUpdatedAt || 0;
      const runWakeAt = trace?.threadSnooze?.wakeAt;
      const savedWakeAt = desktop ? chat.focusWakeAt ?? undefined
        : !task && chat.focusWakeAt && activityAt <= focusUpdatedAt ? chat.focusWakeAt : undefined;
      const wakeAt = runWakeAt || savedWakeAt;
      const isPinned = Boolean(pinnedChatIds?.has(chat.id));
      const snoozeInput = {
        focusSettled: chat.focusSettled,
        focusUpdatedAt,
        focusWakeAt: wakeAt,
        focusWokeDismissedAt: chat.focusWokeDismissedAt,
        questionAt: trace?.lastQuestionAt,
        failedAt: Math.max(trace?.lastFailedAt ?? 0, task?.history?.findLast(run => run.status === 'failed')?.completedAt ?? 0),
      };
      const snoozed = !awaitingInput && (
        runWakeAt ? runWakeAt > clock : desktop ? isChatEffectivelySnoozed(snoozeInput, clock)
          : wakeAt !== undefined && wakeAt > clock
      );
      const isLiveRun = Boolean(runningChats?.has(chat.id) || taskState?.group === 'working');
      const taskSettledAt = taskState?.group === 'settled' ? task?.focusSettledAt || 0 : 0;
      const settledAt = taskSettledAt > focusUpdatedAt ? taskSettledAt : chat.focusSettled ? focusUpdatedAt : 0;
      const settled = !awaitingInput && settledAt > 0 && activityAt <= settledAt;

      return {
        chat, liveChat, trace, task, taskState, awaitingInput, activityAt,
        runWakeAt, wakeAt, snoozeInput, snoozed, isLiveRun, settledAt, settled, isPinned,
      };
    });

    const grace = desktop ? workingGraceRef.current!.evaluate(
      preliminary.map(item => ({
        id: item.chat.id,
        isWorking: !item.awaitingInput && !item.snoozed && item.isLiveRun,
        lastEndedAt: item.activityAt,
        forceImmediateExit: item.awaitingInput || item.snoozed || item.settled || item.trace?.status === 'failed',
      })),
      clock,
    ) : null;

    for (const item of preliminary) {
      const {
        chat, liveChat, trace, task, taskState, awaitingInput,
        runWakeAt, wakeAt, snoozeInput, snoozed, isLiveRun, settledAt, settled, isPinned,
      } = item;
      const working = !awaitingInput && !snoozed && (isLiveRun || grace?.workingIds.has(chat.id));
      const wokeAt = !working && !snoozed && !settled
        ? desktop ? resolveChatWokeAt(snoozeInput, clock) : wakeAt
        : undefined;
      const isPending = Boolean(pendingTriageIds?.has(chat.id));

      const group: FocusGroup = isPinned && !snoozed && (!settled || working)
        ? 'pinned'
        : working && workingShelfEnabled
          ? 'working'
          : snoozed
            ? 'snoozed'
            : settled
              ? 'settled'
              : 'attention';

      const scheduledStatus = taskState?.attentionStatus;
      const hasPendingSchedule = scheduledStatus === 'scheduled' || scheduledStatus === 'queued'
        || scheduledStatus === 'paused' || scheduledStatus === 'woke';
      const hasCurrentTaskResult = taskState && taskState.activityAt >= (trace?.activityAt || 0);
      const runningSubagents = trace?.runningSubagents ?? 0;

      const status: FocusStatus | undefined = isPending
        ? 'pending'
        : working
          ? 'working'
          : awaitingInput
            ? 'input'
            : snoozed
              ? 'snoozed'
              : settled
                ? 'settled'
                : desktop && trace?.isRateLimited
                  ? 'limited'
                  : wokeAt !== undefined && (!desktop || trace?.status !== 'failed')
                    ? 'woke'
                    : desktop && runningSubagents > 0
                      ? 'waiting'
                      : hasPendingSchedule || hasCurrentTaskResult
                        ? scheduledStatus
                        : trace?.status || scheduledStatus;

      groups[group].push(chat);
      details.set(chat.id, {
        group,
        status,
        model: (task && !working && taskState?.attentionStatus ? parseModelEntryKey(task.model) : null)
          || resolveFocusModel(trace, liveChat?.modelSelection || chat.modelSelection),
        providerHistory: desktop ? trace?.providerHistory : undefined,
        runningSubagents: desktop ? runningSubagents : 0,
        isLiveRun,
        queuedTurnAt: trace?.queuedTurnAt,
        wokeAt,
        startedAt: working ? (task?.status === 'running' ? task.history?.at(-1)?.startedAt : trace?.startedAt) : undefined,
        settledAt: group === 'settled' ? settledAt : undefined,
        runWakeAt,
        nextRunAt: (snoozed ? wakeAt : undefined) || (task && (task.runNowRequestedAt ?? (hasActiveTaskSchedule(task) ? task.scheduledTimestamp : undefined))),
        task,
        question: awaitingInput ? trace?.question : undefined,
        commits: mergeChatCommitReceipts(
          liveChat?.workspaceCommits,
          liveChat ? readChatCommitTraces(liveChat.traceLogs, chat.id) : undefined,
        ),
      });
    }

    if (pinOrderKeys) {
      groups.pinned = sortChatsWithOrderKeys(groups.pinned, chat => pinOrderKeys.get(chat.id), sortMode);
    }
    if (activeOrderKeys) {
      groups.attention = sortChatsWithOrderKeys(groups.attention, chat => activeOrderKeys.get(chat.id), sortMode);
    }
    if (desktop) {
      groups.snoozed.sort((a, b) => (details.get(a.id)?.nextRunAt || 0) - (details.get(b.id)?.nextRunAt || 0));
      groups.settled.sort((a, b) => (details.get(b.id)?.settledAt || 0) - (details.get(a.id)?.settledAt || 0));
    }
    const nextDeadline = getNextFocusWakeDeadline([
      ...preliminary.map(item => item.wakeAt),
      ...preliminary.map(item => item.trace?.queuedTurnAt ? item.trace.queuedTurnAt + QUEUED_TURN_START_GRACE_MS + 1 : undefined),
      ...schedules.map(task => task.status === 'scheduled' || task.status === 'queued' ? task.scheduledTimestamp : undefined),
      grace?.nextCheckAt,
    ], clock);
    return { groups, details, unlinkedTasks, taskStates, nextDeadline, clock };
  }, [
    desktop, enabled, liveChats, chats, chatScope, runningChats, schedules, clockTick,
    pinnedChatIds, pinOrderKeys, activeOrderKeys, pendingTriageIds, workingShelfEnabled, sortMode,
  ]);

  const { nextDeadline } = focusState;
  React.useEffect(() => {
    if (!enabled) return;
    const refresh = () => { if (isAppVisible()) setClockTick(Date.now()); };
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!isAppVisible() || nextDeadline === null) return;
      timer = window.setTimeout(refresh, Math.min(2_147_483_647, Math.max(40, nextDeadline - Date.now())));
    };
    const stopVisibility = subscribeAppVisibility(() => {
      schedule();
      refresh();
    });
    schedule();
    window.addEventListener('focus', refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      stopVisibility();
    };
  }, [enabled, nextDeadline]);
  React.useEffect(() => {
    if (!enabled || !desktop) workingGraceRef.current?.clear();
  }, [desktop, enabled]);

  return { ...focusState, getWorkspace };
}

const statusStyles = {
  working: { label: 'Working', icon: CircleDashed },
  approval: { label: 'Approval', icon: ShieldAlert },
  input: { label: 'Input', icon: MessageCircleQuestionMark },
  waiting: { label: 'Waiting', icon: CircleDotDashed },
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

function FocusProvider({
  model,
  fallback,
  faded = false,
}: {
  model?: ModelSelectorEntry | null;
  fallback?: 'anthropic' | 'codex';
  faded?: boolean;
}) {
  const provider = model?.provider || fallback;
  const [failedProvider, setFailedProvider] = React.useState<string>();
  if (!provider) return null;
  const name = provider === 'anthropic' ? 'Claude' : providerLabel(provider);
  const label = model?.modelId ? name + ' · ' + model.modelId : name;
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={`eterx-sidebar-focus-provider${faded ? ' eterx-sidebar-focus-provider-prior' : ''}`}
      onErrorCapture={() => setFailedProvider(provider)}
    >
      {failedProvider === provider ? (
        <Bot size={14} strokeWidth={1.7} aria-hidden="true" />
      ) : provider === 'anthropic' ? (
        <span className="eterx-sidebar-focus-claude" aria-hidden="true" />
      ) : (
        <ProviderIconAsset
          provider={provider}
          className={faded ? 'size-[12px]' : 'size-[15px]'}
          color={provider === 'openai' || provider === 'codex' ? 'currentColor' : undefined}
        />
      )}
    </span>
  );
}

function FocusProviderStack({
  model,
  fallback,
  history,
}: {
  model?: ModelSelectorEntry | null;
  fallback?: 'anthropic' | 'codex';
  history?: ModelSelectorEntry[];
}) {
  const prior = history?.filter(item => item.provider !== (model?.provider || fallback)).slice(-2) ?? [];
  if (!model && !fallback && prior.length === 0) return null;
  return (
    <span className="eterx-focus-provider-stack">
      {prior.map(item => (
        <FocusProvider key={`${item.provider}:${item.modelId}`} model={item} faded />
      ))}
      <FocusProvider model={model} fallback={fallback} />
    </span>
  );
}

function FocusWorkspaceLabel({
  workspace,
  showCustomIcon = false,
  showName = true,
  dimIcon = false,
  showIcon = true,
}: {
  workspace: FocusWorkspace;
  showCustomIcon?: boolean;
  showName?: boolean;
  dimIcon?: boolean;
  showIcon?: boolean;
}) {
  const preference = useWorkspaceIcon(showIcon && showCustomIcon ? workspace.path : null);
  return (
    <span className={`eterx-focus-workspace-label${dimIcon ? ' eterx-focus-workspace-dim' : ''}`}>
      {showIcon && (workspace.isNoProject ? (
        <SquareDashed size={15} strokeWidth={1.75} className="eterx-focus-no-project-icon" aria-hidden="true" />
      ) : (
        <WorkspaceAvatar workspace={workspace} descriptor={workspace.avatar} preference={preference} size={16} />
      ))}
      {showName && (
        <span className="eterx-sidebar-focus-workspace" title={workspace.path || workspace.name}>
          {workspace.name}
        </span>
      )}
    </span>
  );
}

export function FocusChatPreview({
  title,
  workspace,
  deviceName,
  deviceKind = 'server',
  status,
  settled,
  date,
  model,
  providerHistory,
  fallback,
  commits,
  task,
  nextRunAt,
  branchInfo,
  worktree,
  terminalCount = 0,
  developmentSummary,
  hasUnsentDraft,
  onOpenDevelopmentLink,
}: {
  title: string;
  workspace: FocusWorkspace;
  deviceName?: string;
  deviceKind?: DeviceMachineKind;
  status?: FocusStatus;
  settled: boolean;
  date?: string;
  model?: ModelSelectorEntry | null;
  providerHistory?: ModelSelectorEntry[];
  fallback?: 'anthropic' | 'codex';
  commits: ChatCommitReceipt[];
  task?: ScheduledTaskRecord;
  nextRunAt?: number;
  branchInfo?: WorkspaceBranchInfo;
  worktree?: boolean;
  terminalCount?: number;
  developmentSummary?: ChatDevelopmentSummary;
  hasUnsentDraft?: boolean;
  onOpenDevelopmentLink?: (link: DevelopmentLink) => void;
}) {
  const commitBranch = commits.find(commit => Boolean(commit.branch))?.branch;
  const activeBranch = branchInfo?.branch || commitBranch;
  const branchMismatch = Boolean(commitBranch && branchInfo?.branch && commitBranch !== branchInfo.branch);
  const statusLabel = settled ? 'Settled' : status ? statusStyles[status].label : undefined;
  const previousProviderNames = providerHistory
    ?.filter(item => item.provider !== (model?.provider || fallback))
    .map(item => (item.provider === 'anthropic' ? 'Claude' : providerLabel(item.provider))) ?? [];
  const hasFooterLinks = Boolean(
    (developmentSummary?.pullRequests.length ?? 0) > 0 || (developmentSummary?.issues.length ?? 0) > 0,
  );

  return (
    <div className="eterx-focus-preview-details">
      <strong>{title}</strong>
      <div className="eterx-focus-preview-body">
        <div className="eterx-focus-preview-line"><FocusWorkspaceLabel workspace={workspace} showCustomIcon /></div>
        {deviceName && (
          <div className="eterx-focus-preview-line">
            <FocusMachineIcon kind={deviceKind} size={13} />
            <span>{deviceName}</span>
          </div>
        )}
        {activeBranch && (
          <div className="eterx-focus-preview-line" aria-label={'Git branch ' + activeBranch}>
            <GitBranch size={13} aria-hidden="true" />
            <span>{activeBranch}</span>
          </div>
        )}
        {worktree && (
          <div className="eterx-focus-preview-line">
            <FolderGit2 size={13} aria-hidden="true" />
            <span>Git worktree checkout</span>
          </div>
        )}
        {branchMismatch && (
          <div className="eterx-focus-preview-line eterx-focus-preview-warning">
            <CircleAlert size={13} aria-hidden="true" />
            <span>You’re currently checked out on another branch ({branchInfo?.branch}).</span>
          </div>
        )}
        {(model || fallback) && (
          <div className="eterx-focus-preview-line">
            <FocusProvider model={model} fallback={fallback} />
            <span>{model?.modelId ? modelLabel(model.modelId) : fallback === 'anthropic' ? 'Claude' : 'Codex'}</span>
          </div>
        )}
        {previousProviderNames.length > 0 && (
          <div className="eterx-focus-preview-line">
            <ArrowRightLeft size={13} aria-hidden="true" />
            <span>Handed off from {previousProviderNames.join(', ')}</span>
          </div>
        )}
        {terminalCount > 0 && (
          <div className="eterx-focus-preview-line">
            <Terminal size={13} aria-hidden="true" />
            <span>{terminalCount} {terminalCount === 1 ? 'terminal process running' : 'terminal processes running'}</span>
          </div>
        )}
        {hasUnsentDraft && (
          <div className="eterx-focus-preview-line eterx-focus-preview-warning">
            <SquarePen size={13} aria-hidden="true" />
            <span>Unsent draft in composer</span>
          </div>
        )}
        {task && task.title !== title && (
          <div className="eterx-focus-preview-line"><AlarmClock size={13} aria-hidden="true" /><span>{task.title}</span></div>
        )}
        {task && (
          <div className="eterx-focus-preview-line"><span>{task.agentName}{task.lastError ? ` · ${task.lastError}` : ''}</span></div>
        )}
        {nextRunAt !== undefined && (
          <div className="eterx-focus-preview-line">
            <AlarmClock size={13} aria-hidden="true" />
            <span>{formatFocusDate(nextRunAt)}{task?.recurrence && !['none', 'once'].includes(task.recurrence) ? ' · ' + task.recurrence : ''}</span>
          </div>
        )}
        {(statusLabel || date) && (
          <div className="eterx-focus-preview-line eterx-focus-preview-date">
            <Clock3 size={13} aria-hidden="true" />
            <span>{[statusLabel, date].filter(Boolean).join(' · ')}</span>
          </div>
        )}
      </div>
      {hasFooterLinks && (
        <div className="eterx-focus-preview-footer">
          {developmentSummary?.pullRequests.slice(0, 3).map(link => (
            <button
              key={`pr:${link.target.key}:${link.item.id}`}
              type="button"
              className="eterx-focus-preview-link"
              onClick={event => {
                event.stopPropagation();
                if (onOpenDevelopmentLink) onOpenDevelopmentLink(link);
                else if (link.item.url) window.open(link.item.url, '_blank', 'noopener');
              }}
            >
              <GitPullRequest size={13} aria-hidden="true" />
              <span className="truncate">{link.item.label || `#${link.item.id}`} · {link.item.title}</span>
              <ExternalLink size={11.5} className="ms-auto shrink-0 opacity-60" aria-hidden="true" />
            </button>
          ))}
          {developmentSummary?.issues.slice(0, 2).map(link => (
            <button
              key={`issue:${link.target.key}:${link.item.id}`}
              type="button"
              className="eterx-focus-preview-link"
              onClick={event => {
                event.stopPropagation();
                onOpenDevelopmentLink?.(link);
              }}
            >
              <CircleAlert size={13} aria-hidden="true" />
              <span className="truncate">{link.item.label || link.item.id} · {link.item.title}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function SyncedTerminalIcon() {
  const [delay] = React.useState(() => (typeof performance !== 'undefined' ? `-${Math.round(performance.now() % 2000)}ms` : '0ms'));
  return <Terminal size={12.5} aria-hidden="true" style={{ animationDelay: delay }} />;
}

export function FocusRowContent({
  rowId,
  titleLabel,
  variant = 'card',
  layout,
  recede = false,
  pinned = false,
  onUnpin,
  workspace,
  status,
  age,
  date,
  nextRunAt,
  now,
  title,
  deviceName,
  deviceKind = 'server',
  startedAt,
  model,
  providerHistory,
  fallback,
  branchInfo,
  worktree,
  developmentSummary,
  terminalCount = 0,
  runningSubagents = 0,
  hasUnsentDraft = false,
  jumpHint,
  commits,
  actions,
  input,
  onDismissWoke,
  onOpenTerminal,
  onOpenDevelopmentLink,
  isDragging = false,
  dragCount = 1,
  dropVerb = null,
  dragTargetGroup = null,
}: {
  rowId: string;
  titleLabel?: string;
  variant?: FocusRowVariant;
  layout?: DesktopSidebarPreferences;
  recede?: boolean;
  pinned?: boolean;
  onUnpin?: () => void;
  workspace: FocusWorkspace;
  status?: FocusStatus;
  age?: string;
  date?: string;
  nextRunAt?: number;
  now?: number;
  title: React.ReactNode;
  deviceName: string;
  deviceKind?: DeviceMachineKind;
  startedAt?: number;
  model?: ModelSelectorEntry | null;
  providerHistory?: ModelSelectorEntry[];
  fallback?: 'anthropic' | 'codex';
  branchInfo?: WorkspaceBranchInfo;
  worktree?: boolean;
  developmentSummary?: ChatDevelopmentSummary;
  terminalCount?: number;
  runningSubagents?: number;
  hasUnsentDraft?: boolean;
  jumpHint?: number;
  commits?: ChatCommitReceipt[];
  actions?: React.ReactNode;
  input?: React.ReactNode;
  onDismissWoke?: () => void;
  onOpenTerminal?: () => void;
  onOpenDevelopmentLink?: (link: DevelopmentLink) => void;
  isDragging?: boolean;
  dragCount?: number;
  dropVerb?: FocusDropVerb | null;
  dragTargetGroup?: FocusGroup | null;
}) {
  const present = useIsPresent();
  const exitStatuses = usePresenceData() as ReadonlyMap<string, FocusStatus | undefined> | undefined;
  const displayStatus = present ? status : exitStatuses?.get(rowId) || status;
  const indicator = displayStatus && displayStatus !== 'settled' ? statusStyles[displayStatus] : undefined;
  const Icon = indicator ? indicator.icon : null;
  const primaryPr = developmentSummary?.pullRequests[0];
  const issueCount = developmentSummary?.issues.length ?? 0;
  const prCount = developmentSummary?.pullRequests.length ?? 0;
  const wakeLabel = displayStatus === 'snoozed' && nextRunAt ? formatSnoozeWakeLabel(nextRunAt, now) : undefined;
  const commitBranch = commits?.find(commit => commit.branch)?.branch;
  const branch = branchInfo?.branch || commitBranch;
  const branchDescription = commitBranch && branchInfo?.branch && commitBranch !== branchInfo.branch
    ? `Checked out on ${branchInfo.branch}. This chat last committed on ${commitBranch}.`
    : branchInfo?.detached ? `Detached at ${branch}` : branch;
  const showPinIndicator = pinned && (!isDragging || (dragTargetGroup === 'pinned' && dropVerb === null));
  const pinIndicator = showPinIndicator ? (
    <span
      role="button"
      tabIndex={-1}
      data-slot="thread-pin-indicator"
      className="eterx-focus-pin-indicator"
      aria-label={`Unpin ${titleLabel ?? rowId}`}
      title="Unpin"
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation();
        onUnpin?.();
      }}
    >
      <Pin className="eterx-focus-pin-icon" size={11.5} strokeWidth={2} aria-hidden="true" />
      <PinOff className="eterx-focus-unpin-icon" size={11.5} strokeWidth={2} aria-hidden="true" />
    </span>
  ) : null;

  const dragBadge = isDragging ? (
    <span className="eterx-focus-drag-badges">
      {dragCount > 1 && (
        <span className="eterx-focus-drag-count" aria-label={`${dragCount} selected chats`}>
          {dragCount}
        </span>
      )}
      {dropVerb && (
        <span className="eterx-focus-drop-verb-badge" role="status">
          {dropVerb === 'pin' ? <><Pin size={11.5} aria-hidden="true" /><span>Pin</span></>
            : dropVerb === 'unpin' ? <><PinOff size={11.5} aria-hidden="true" /><span>Unpin</span></>
              : dropVerb === 'settle' ? <><CircleCheck size={11.5} aria-hidden="true" /><span>Settle</span></>
                : dropVerb === 'unsettle' ? <><Undo2 size={11.5} aria-hidden="true" /><span>Un-settle</span></>
                  : dropVerb === 'wake' ? <><AlarmClockOff size={11.5} aria-hidden="true" /><span>Wake</span></>
                    : dropVerb === 'snooze' ? <><AlarmClock size={11.5} aria-hidden="true" /><span>Snooze</span></>
                      : <><FolderInput size={11.5} aria-hidden="true" /><span>Move</span></>}
        </span>
      )}
    </span>
  ) : null;

  const draftIndicator = hasUnsentDraft ? (
    <span className="eterx-focus-draft-pill" role="img" aria-label="Unsent draft" title="Unsent draft">
      <SquarePen size={12.5} aria-hidden="true" />
    </span>
  ) : null;

  if (variant !== 'card') {
    const slimTime = displayStatus === 'snoozed' ? wakeLabel : indicator?.label || age;
    const isFolder = variant === 'folder' || variant === 'folder-multiline';
    return (
      <span className="eterx-sidebar-focus-card eterx-sidebar-focus-card-slim" data-variant={variant} data-recede={recede || undefined}>
        {variant === 'slim' && <FocusWorkspaceLabel workspace={workspace} showCustomIcon showName={false} dimIcon />}
        {draftIndicator}
        <span className="eterx-sidebar-focus-slim-title">{title}</span>
        {pinIndicator}
        {jumpHint !== undefined && (
          <span className="eterx-focus-jump-hint" aria-hidden="true">{jumpHint}</span>
        )}
        <span className="eterx-focus-row-end eterx-focus-slim-end" data-has-actions={!isDragging && present && Boolean(actions) || undefined}>
          {dragBadge || (present && input ? input : <span className="eterx-focus-row-result">
            {displayStatus === 'woke' && onDismissWoke ? (
              <FocusWokeBadge title={titleLabel ?? rowId} date={date} onDismiss={onDismissWoke} />
            ) : displayStatus === 'snoozed' && wakeLabel ? (
              <span className="eterx-sidebar-focus-status eterx-focus-slim-snooze" data-status="snoozed" title={date}>
                <AlarmClock size={12} aria-hidden="true" />
                <span>{wakeLabel}</span>
              </span>
            ) : isFolder && indicator && Icon ? (
              <span className="eterx-sidebar-focus-status" data-status={displayStatus} title={date}>
                <span className="eterx-sidebar-focus-status-icon" aria-hidden="true">
                  <Icon size={12.5} strokeWidth={1.9} />
                </span>
                <span>{indicator.label}</span>
              </span>
            ) : slimTime ? (
              <span className="eterx-sidebar-focus-age" title={date}>{slimTime}</span>
            ) : null}
          </span>)}
          {!isDragging && present && actions}
        </span>
      </span>
    );
  }

  const statusEnd = (
    <span className="eterx-focus-row-end" data-has-input={!isDragging && present && Boolean(input) || undefined}
          data-has-actions={!isDragging && present && Boolean(actions) || undefined}>
          {dragBadge || (present && input ? input : (
            <span className="eterx-focus-row-result">
              {displayStatus === 'woke' && onDismissWoke ? (
                <FocusWokeBadge title={titleLabel ?? rowId} date={date} onDismiss={onDismissWoke} />
              ) : indicator && Icon ? (
                <span className="eterx-sidebar-focus-status" data-status={displayStatus} title={date}>
                  <span className="eterx-sidebar-focus-status-icon" aria-hidden="true">
                    <Icon size={displayStatus === 'working' ? 14.5 : 14} strokeWidth={1.9} />
                  </span>
                  {displayStatus === 'snoozed' && wakeLabel ? wakeLabel : indicator.label}
                  {displayStatus === 'working' && startedAt !== undefined && startedAt > 0 && (
                    <FocusWorkingDuration startedAt={startedAt} />
                  )}
                </span>
              ) : age && (!layout || layout.rowPlacement.time === 'top') && <span className="eterx-sidebar-focus-age" title={date}>{age}</span>}
            </span>
          ))}
          {!isDragging && present && actions}
    </span>
  );
  const device = (
    <span className="eterx-sidebar-focus-machine" title={deviceName}>
      <FocusMachineIcon kind={deviceKind} size={13.5} />
      <span className="eterx-sidebar-focus-detail">{deviceName}</span>
    </span>
  );
  const provider = (model || fallback || !!providerHistory?.length)
    ? <FocusProviderStack model={model} fallback={fallback} history={providerHistory} /> : null;
  const commitBadge = !!commits?.length && (
    <button
      type="button"
      data-focus-commit-badge
      aria-label={commits.length + (commits.length === 1 ? ' chat commit' : ' chat commits')}
      className="eterx-sidebar-focus-commits"
      onClick={event => event.stopPropagation()}
    >
      <GitCommitHorizontal size={13} aria-hidden="true" />
      {commits.length}
    </button>
  );

  const branchBadge = (branch || worktree) ? (
    <span className="eterx-focus-branch-chip" title={branchDescription ?? 'Git worktree'}>
      <GitBranch size={12} aria-hidden="true" />
      <span>{branch || 'Worktree'}</span>
      {worktree && branch && <span className="sr-only"> (worktree)</span>}
    </span>
  ) : null;

  if (!layout) return (
    <span className="eterx-sidebar-focus-card">
      <span className="eterx-sidebar-focus-row-header">{draftIndicator}<FocusWorkspaceLabel workspace={workspace} />{pinIndicator}{statusEnd}</span>
      <span className="eterx-sidebar-focus-title-line">{title}</span>
      <span className="eterx-sidebar-focus-row-footer">
        {device}
        {(branchBadge || commitBadge || provider) && <span className="eterx-focus-footer-end">{commitBadge}{branchBadge}{provider}</span>}
      </span>
    </span>
  );

  const tokens: Partial<Record<SidebarRowTokenId, React.ReactNode>> = {
    projectIcon: <FocusWorkspaceLabel workspace={workspace} showCustomIcon showName={false} />,
    projectName: <FocusWorkspaceLabel workspace={workspace} showIcon={false} />,
    title,
    device,
    branch: branchBadge,
    subagents: runningSubagents > 0 && (
          <span className="eterx-focus-meta-chip" title={`${runningSubagents} running subagent${runningSubagents === 1 ? '' : 's'}`}>
            <Bot size={13} aria-hidden="true" />
            <span>{runningSubagents}</span>
          </span>
    ),
    terminals: terminalCount > 0 && onOpenTerminal && (
          <button
            type="button"
            className="eterx-focus-terminal-chip"
            title={`${terminalCount} active terminal${terminalCount === 1 ? '' : 's'} · Open terminal`}
            aria-label={`Open chat terminal (${terminalCount} active)`}
            onPointerDown={event => event.stopPropagation()}
            onClick={event => {
              event.stopPropagation();
              onOpenTerminal();
            }}
          >
            <SyncedTerminalIcon />
            {terminalCount > 1 && <span>{terminalCount}</span>}
          </button>
    ),
    pullRequest: primaryPr && onOpenDevelopmentLink && (
          <button
            type="button"
            className="eterx-focus-dev-chip"
            data-pr-state={primaryPr.item.state}
            title={`${primaryPr.item.label || `#${primaryPr.item.id}`} · ${primaryPr.item.title}`}
            onPointerDown={event => event.stopPropagation()}
            onClick={event => {
              event.stopPropagation();
              onOpenDevelopmentLink(primaryPr);
            }}
          >
            <GitPullRequest size={12.5} aria-hidden="true" />
            <span>{prCount > 1 ? `${primaryPr.item.label || `#${primaryPr.item.id}`} +${prCount - 1}` : (primaryPr.item.label || `#${primaryPr.item.id}`)}</span>
          </button>
    ),
    issues: issueCount > 0 && developmentSummary && onOpenDevelopmentLink && (
          <button
            type="button"
            className="eterx-focus-dev-chip"
            title={developmentSummary.issues[0].item.title}
            onPointerDown={event => event.stopPropagation()}
            onClick={event => {
              event.stopPropagation();
              onOpenDevelopmentLink(developmentSummary.issues[0]);
            }}
          >
            <CircleAlert size={12.5} aria-hidden="true" />
            <span>{issueCount > 1 ? `+${issueCount}` : developmentSummary.issues[0].item.label}</span>
          </button>
    ),
    commits: commitBadge,
    provider,
    time: layout.rowPlacement.time !== 'top' && age ? <span className="eterx-sidebar-focus-age" title={date}>{age}</span> : null,
  };
  const TRAILING_FOOTER_ORDER: readonly SidebarRowTokenId[] = ['commits', 'branch', 'provider', 'time'];
  const renderTokens = (line: SidebarRowPlacement, filter?: (token: SidebarRowTokenId) => boolean) => (Object.keys(tokens) as SidebarRowTokenId[])
    .filter(token => tokens[token] && layout.rowPlacement[token] === line && (!filter || filter(token)))
    .map(token => <React.Fragment key={token}>{tokens[token]}</React.Fragment>);
  const isTrailingFooterToken = (token: SidebarRowTokenId) => TRAILING_FOOTER_ORDER.includes(token);
  const top = renderTokens('top');
  const middle = renderTokens('middle');
  const bottomLead = renderTokens('bottom', token => !isTrailingFooterToken(token));
  const bottomTrail = TRAILING_FOOTER_ORDER
    .filter(token => tokens[token] && layout.rowPlacement[token] === 'bottom')
    .map(token => <React.Fragment key={token}>{tokens[token]}</React.Fragment>);

  return (
    <span className="eterx-sidebar-focus-card" data-compact={layout.compactRows || undefined} data-recede={recede || undefined}>
      <span className="eterx-sidebar-focus-row-header">
        {draftIndicator}
        {top}
        {pinIndicator}
        {jumpHint !== undefined && <span className="eterx-focus-jump-hint" aria-hidden="true">{jumpHint}</span>}
        {statusEnd}
      </span>
      {(!layout.fitRows || middle.length > 0) && <span className="eterx-sidebar-focus-title-line">{middle}</span>}
      {(!layout.fitRows || bottomLead.length > 0 || bottomTrail.length > 0) && (
        <span className="eterx-sidebar-focus-row-footer">
          {bottomLead}
          {bottomTrail.length > 0 && <span className="eterx-focus-footer-end">{bottomTrail}</span>}
        </span>
      )}
    </span>
  );
}

export function FocusTaskRow({
  task,
  workspace,
  status,
  variant = 'card',
  layout,
  deviceName,
  deviceKind = 'server',
  now,
  onOpen,
  onSettle,
}: {
  task: ScheduledTaskRecord;
  workspace: FocusWorkspace;
  status?: FocusStatus;
  variant?: FocusRowVariant;
  layout?: DesktopSidebarPreferences;
  deviceName: string;
  deviceKind?: DeviceMachineKind;
  now: number;
  onOpen: (task: ScheduledTaskRecord) => void;
  onSettle?: (task: ScheduledTaskRecord, settled: boolean) => Promise<void>;
}) {
  const nextRunAt = task.runNowRequestedAt ?? (hasActiveTaskSchedule(task) ? task.scheduledTimestamp : undefined);
  const lastRun = task.history?.at(-1);
  const model = parseModelEntryKey(nextRunAt !== undefined ? task.model : lastRun?.model) || parseModelEntryKey(task.model);
  const settledAt = status === 'settled' ? task.focusSettledAt ?? undefined : undefined;
  const eventAt = settledAt ?? nextRunAt ?? lastRun?.completedAt ?? lastRun?.startedAt ?? task.updatedAt ?? task.createdAt;
  const eventTime = formatFocusDate(eventAt);
  return (
    <FocusChatHover
      desktop={!!layout}
      commits={[]}
      disabled={false}
      preview={
        <FocusChatPreview
          title={task.title}
          workspace={workspace}
          deviceName={deviceName}
          deviceKind={deviceKind}
          status={status}
          settled={status === 'settled'}
          model={model}
          commits={[]}
          task={task}
          nextRunAt={nextRunAt}
          date={nextRunAt === undefined ? eventTime : undefined}
        />
      }
    >
      <div
        role="button"
        tabIndex={0}
        data-sidebar-row="thread"
        data-sidebar-tree-item="true"
        data-row-key={'task:' + task.id}
        aria-label={'Open scheduled task ' + task.title}
        className={`eterx-sidebar-focus-row${variant === 'slim' ? ' eterx-sidebar-focus-row-slim' : ''}`}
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
          titleLabel={task.title}
          layout={layout}
          variant={variant}
          recede={status === 'working' || status === 'settled' || status === 'snoozed'}
          workspace={workspace}
          status={status}
          age={formatFocusAge(settledAt, now)}
          date={eventTime}
          now={now}
          title={<FocusRowTitle title={task.title} wrapTwoLines={variant === 'card' && layout?.titleWrapTwoLines} />}
          deviceName={deviceName}
          deviceKind={deviceKind}
          startedAt={lastRun?.startedAt}
          model={model}
          actions={(
            <FocusRowActions
              title={task.title}
              compact={variant === 'slim'}
              settled={status === 'settled'}
              disabled={status === 'pending'}
              onSettle={canSettleFocusItem(status) ? () => onSettle
                ? onSettle(task, status !== 'settled')
                : updateScheduledTaskFocus(task.id, { action: status === 'settled' ? 'restore' : 'settle' }) : undefined}
            />
          )}
        />
      </div>
    </FocusChatHover>
  );
}
