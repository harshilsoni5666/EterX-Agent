import { isModelProvider, parseModelEntryKey, type ModelSelectorEntry } from './agent/model-selector-store';
import { isConclusiveSettledAnswerTrace, isFeedTurnBoundary, isTerminalWorkTrace } from './chat-feed-lifecycle';
import { getAskUserResponseKey, isAskUserPrompt, isPendingAskUser } from './ask-user';
import type { ThreadSnoozeState } from './agent/thread-snooze';

export interface ChatFocusDisposition {
  keepOpen?: boolean;
  focusSettled?: boolean;
  focusUpdatedAt?: number;
  focusWakeAt?: number | null;
  focusWokeDismissedAt?: number;
}

export type ChatFocusUpdate = Pick<ChatFocusDisposition, 'focusSettled' | 'focusWakeAt' | 'focusWokeDismissedAt'>;

export interface ChatFocusMutation {
  previous: ChatFocusDisposition;
  updatedAt: number;
  saved: Promise<boolean>;
  save: () => Promise<boolean>;
}

export function mergeChatFocusDisposition(
  durable: ChatFocusDisposition,
  incoming: ChatFocusDisposition,
): ChatFocusDisposition {
  const winner = Number(incoming.focusUpdatedAt || 0) >= Number(durable.focusUpdatedAt || 0)
    ? incoming : durable;
  const dismissedAt = Math.max(Number(durable.focusWokeDismissedAt || 0), Number(incoming.focusWokeDismissedAt || 0)) || undefined;
  return {
    keepOpen: winner.keepOpen ?? durable.keepOpen,
    focusSettled: winner.focusSettled,
    focusUpdatedAt: winner.focusUpdatedAt,
    focusWakeAt: winner.focusWakeAt,
    ...(dismissedAt ? { focusWokeDismissedAt: dismissedAt } : {}),
  };
}

export const FOCUS_GROUPS = [
  { id: 'pinned', label: 'Pinned', empty: 'Pinned chats stay at the top.' },
  { id: 'attention', label: 'Attention Needed', empty: 'Nothing needs your attention.' },
  { id: 'working', label: 'Working', empty: 'No chats or scheduled tasks are running.' },
  { id: 'snoozed', label: 'Snoozed', empty: 'No chats are snoozed.' },
  { id: 'settled', label: 'Settled', empty: 'Chats and tasks you settle will appear here.' },
] as const;

export type FocusGroup = typeof FOCUS_GROUPS[number]['id'];
export type FocusStatus =
  | 'working'
  | 'approval'
  | 'input'
  | 'waiting'
  | 'goal'
  | 'limited'
  | 'done'
  | 'failed'
  | 'stopped'
  | 'scheduled'
  | 'queued'
  | 'paused'
  | 'snoozed'
  | 'woke'
  | 'settled'
  | 'pending';

export interface FocusQuestionTarget {
  chatId: string;
  responseKey: string;
}

export function canSettleFocusItem(status?: FocusStatus): boolean {
  return status !== 'working' && status !== 'input' && status !== 'approval';
}

interface FocusTraceState {
  activityAt: number;
  startedAt: number;
  questionAt?: number;
  failedAt?: number;
  lastQuestionAt?: number;
  lastFailedAt?: number;
  queuedTurnAt?: number;
  status?: 'input' | 'done' | 'failed' | 'stopped';
  question?: any;
  pendingQuestions: ReadonlyMap<string, any>;
  turnModel?: ModelSelectorEntry;
  previousModel?: ModelSelectorEntry;
  providerHistory: ModelSelectorEntry[];
  runningSubagents: number;
  isRateLimited: boolean;
  snoozableRunId?: string;
  threadSnooze?: ThreadSnoozeState;
}

const traceCache = new WeakMap<readonly unknown[], FocusTraceState>();
const modelTraceTypes = new Set(['model_selection', 'model_usage', 'context_usage']);
const stoppedStatuses = new Set(['stopped', 'cancelled', 'canceled', 'aborted']);

function readTraceModel(log: any): ModelSelectorEntry | undefined {
  if (!modelTraceTypes.has(log?.type) || log.phase === 'chat_title' || log.auxiliaryRuntime) return;
  const provider = log.provider;
  const modelId = String(log.model || log.modelId || '').trim();
  if (isModelProvider(provider) && modelId) return { provider, modelId };
}

function isMainTrace(log: any) {
  return log && !log.subAgentId && !log.subAgentChatId && !log.isSubAgent
    && (!log.subAgent || log.subAgent === 'Main') && !log.terminalTask && !log.auxiliaryRuntime;
}

export function readFocusTrace(logs: any[]): FocusTraceState {
  const cached = traceCache.get(logs);
  if (cached) return cached;
  const boundary = logs.findLastIndex(log => isMainTrace(log) && isFeedTurnBoundary(log) &&
    !log._queuedFollowUp && !log.isLive);
  const turn = logs[boundary];
  const runId = turn?.runId || turn?.turnId;
  const startAt = Number(turn?.timestamp || 0);
  const belongsToRun = (log: any) => Boolean(runId && (
    log.runId === runId || log.turnId === runId || log.rootRunId === runId || log.rootTurnId === runId));
  // A steering message can start a new display phase inside the same run.
  const firstRunTurn = runId && logs.find(log => isMainTrace(log) && log.type === 'user_action' &&
    !log._queuedFollowUp && !log.isLive && belongsToRun(log));
  const startedAt = Number(firstRunTurn?.timestamp) || startAt;
  const turnLogs = logs.slice(boundary + 1).filter(log => log &&
    (!runId || (!log.runId && !log.turnId) || belongsToRun(log)));
  const mainLogs = turnLogs.filter(isMainTrace);
  const terminal = mainLogs.findLast(isTerminalWorkTrace);
  const answer = mainLogs.findLast(isConclusiveSettledAnswerTrace);
  const snoozableRunId = !terminal && turn?.chatMode !== true && typeof runId === 'string' ? runId : undefined;
  let threadSnooze: ThreadSnoozeState | undefined;
  const pendingQuestions = new Map<string, any>();
  if (!terminal) {
    // An agent can keep a question open across a live steering boundary.
    const questions = new Map<string, any>();
    logs.forEach((log, index) => {
      // Steering can open a new visible turn without replacing the run.
      if (snoozableRunId && log?.type === 'thread_snooze' && log.runId === snoozableRunId) {
        threadSnooze = log.threadSnooze ?? undefined;
        return;
      }
      if (!isAskUserPrompt(log) ||
        !(belongsToRun(log) || index > boundary && (!runId || (!log.runId && !log.turnId)))) return;
      const key = getAskUserResponseKey(log);
      const previous = questions.get(key);
      if (!previous || isPendingAskUser(previous)) questions.set(key, log);
    });
    for (const [key, log] of questions) {
      if (isPendingAskUser(log)) pendingQuestions.set(key, log);
    }
  }
  const question = Array.from(pendingQuestions.values()).at(-1);
  const questionAt = Number(question?.timestamp || 0) || undefined;
  const terminalKind = String(terminal?.status || terminal?.type || '').toLowerCase();
  const failed = terminal && (terminalKind === 'error' || terminalKind === 'failed' || terminal.type === 'error');
  const failedAt = failed ? Number(terminal?.endTime || terminal?.timestamp || startAt) || undefined : undefined;
  const lastQuestion = logs.findLast(isAskUserPrompt);
  const lastFailed = logs.findLast(log => isMainTrace(log) && isTerminalWorkTrace(log) &&
    (log.type === 'error' || ['error', 'failed'].includes(String(log.status).toLowerCase())));
  const lastQuestionAt = Number(lastQuestion?.timestamp) || questionAt;
  const lastFailedAt = Number(lastFailed?.endTime || lastFailed?.timestamp) || failedAt;
  const isRateLimited = Boolean(failed && /429|rate[_\s-]?limit|usage[_\s-]?limit|quota/i.test(String(terminal?.text || terminal?.error || terminal?.code || '')));
  const queuedTurn = logs.findLast(log => isMainTrace(log) && log?._queuedFollowUp === true);
  const queuedTurnAt = queuedTurn ? Number(queuedTurn.timestamp || 0) || undefined : undefined;
  const stopped = terminal && stoppedStatuses.has(terminalKind);
  const status = failed ? 'failed' : stopped ? 'stopped' : question ? 'input' : terminal || answer ? 'done' : undefined;
  const outcome = terminal || answer;
  const activityAt = Math.max(startAt, Number(outcome?.endTime || outcome?.timestamp || 0), questionAt || 0);
  const turnModel = readTraceModel(mainLogs.findLast(log => readTraceModel(log))) || parseModelEntryKey(turn?.modelSelection) || undefined;
  const previousModel = turnModel || boundary < 0 ? undefined : readTraceModel(
    logs.slice(0, boundary).findLast(log => isMainTrace(log) && readTraceModel(log)),
  );
  const activeProviders = new Set<string>();
  const providerHistory: ModelSelectorEntry[] = [];
  const activeProvider = (turnModel || previousModel)?.provider;
  if (activeProvider) activeProviders.add(activeProvider);
  for (let idx = logs.length - 1; idx >= 0 && providerHistory.length < 3; idx -= 1) {
    const entry = readTraceModel(logs[idx]);
    if (entry && !activeProviders.has(entry.provider)) {
      activeProviders.add(entry.provider);
      providerHistory.unshift(entry);
    }
  }

  let runningSubagents = 0;
  if (!terminal) {
    const activeWorkers = new Set<string>();
    for (const log of turnLogs) {
      const workerKey = String(log?.subAgentChatId || log?.subAgentId || log?.subAgent || '').trim();
      if (!workerKey || workerKey === 'Main') continue;
      if (log.type === 'sub_agent_spawn') activeWorkers.add(workerKey);
      else if (log.type === 'sub_agent_complete' || log.type === 'sub_agent_error') activeWorkers.delete(workerKey);
    }
    runningSubagents = activeWorkers.size;
  }

  const state: FocusTraceState = {
    activityAt,
    startedAt,
    questionAt,
    failedAt,
    lastQuestionAt,
    lastFailedAt,
    queuedTurnAt,
    status,
    question,
    pendingQuestions,
    turnModel,
    previousModel,
    providerHistory,
    runningSubagents,
    isRateLimited,
    snoozableRunId,
    threadSnooze,
  };
  traceCache.set(logs, state);
  return state;
}

export function resolveFocusModel(trace: FocusTraceState | undefined, modelSelection: string | undefined) {
  return trace?.turnModel || parseModelEntryKey(modelSelection) || trace?.previousModel;
}
