import fs from 'fs-extra';
import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'path';
import { getEterxWorkspaceDir } from './storage-paths';
import { stableScopeSegment } from './context-scope';
import { closeThoughtStreamsForBoundary, mergeThoughtStreamTrace } from '../thought-stream-lifecycle';
import {
  isStreamFinalEvent,
  mergeAnswerText,
  mergeStreamingText,
  mergeVisibleNarrativeText,
  normalizeStreamTimestamp,
} from '../streaming-lifecycle';
import { isUserVisibleTrace } from './trace-visibility';
import { compactTraceEvent, retainedSlice } from './trace-payload';
import { replaceJsonSnapshot } from './atomic-json';
import {
  areLikelySameFeedActionLifecycle,
  getFeedActionLifecycleCandidateKeys,
  getFeedActionSingletonIdentity,
  getFeedTraceWorkerScope,
  haveConflictingFeedActionInvocations,
  isFeedTraceExplicitlySettled,
  isFeedTraceOpen,
  isFeedTurnBoundary,
  upsertAskUserTrace,
} from '../chat-feed-lifecycle';
import { formatUnknownError } from './error-format';
import { sameUserAdmission } from '../steering-delivery';
import { contextUsageScopeKey, isPendingContextCompaction, mergeContextCompactionSnapshot, mergeContextUsageSnapshot, upsertContextUsageSnapshot } from '../context-usage-snapshot';
import { reconcileModelUsageLogs, upsertModelUsageReceipt } from '../model-usage';
import { taskPlanTraceIdentity } from '../task-plan-trace';
import { trimTraceRowsWithBoundary } from '../trace-retention';

/**
 * TaskStore — Persistent Server-Side Task State
 *
 * Saves task execution state (trace logs, status, final answer) to disk.
 *
 * What this DOES:
 * - Allows the polling UI to retrieve streamed trace events and the final answer
 *   even after a page reload or network blip.
 * - Persists the last known status and answer for completed/stopped/failed tasks.
 * - Each chat's task state is fully independent (keyed by chatId).
 *
 * What this does NOT do:
 * - Running tasks are NOT resumed after a process restart. The Node.js
 *   process dies with the task; records predating this process are recovered
 *   as interrupted, without counting time while the application was closed.
 *
 * Storage: .workspaces/.tasks/{chatId}.json
 */

const TASKS_DIR = getEterxWorkspaceDir('.tasks');
// Module reloads are not process restarts. Using module evaluation time could
// mark a still-running task as orphaned after a development hot reload.
const TASK_STORE_PROCESS_STARTED_AT = Date.now() - process.uptime() * 1_000;
const MAX_TASK_CACHE_ENTRIES = 80;
// Match the live registry budget so settling or reloading a run never causes
// the visible timeline to collapse from hundreds of events to a short tail.
const MAX_RUNNING_TRACE_LOGS = 2000;
const MAX_COMPLETED_TRACE_LOGS = MAX_RUNNING_TRACE_LOGS;
const MAX_PERSISTED_CONSOLE_CHARS = 120_000;
const MAX_FINAL_ANSWER_CHARS = 100000;
const WORK_NOTE_PHASE_BOUNDARY_TYPES = new Set([
  'command', 'tool_call', 'exploration', 'file_edit', 'browser',
  'communication', 'progress', 'ask_user', 'steering_received',
  'sub_agent_spawn', 'sub_agent_action', 'sub_agent_complete',
  'sub_agent_error', 'answer',
]);
const PERSISTED_ACTION_TRACE_TYPES = new Set([
  'command', 'tool_call', 'exploration', 'file_edit', 'browser',
  'communication', 'sub_agent_action',
]);

const normalizedPersistedActionType = (value: unknown): string => {
  const type = String(value || '').trim().toLowerCase();
  return type === 'tool_call' ? 'command' : type;
};

const persistedActionIdentities = (log: any): Set<string> => {
  const strongIdentities = [
    // Registry snapshot replacement assigns a fresh delivery cursor but keeps
    // the first cursor as the immutable action lifecycle origin. Persisted
    // and live copies must therefore correlate on the origin, not only on the
    // newest transport index or provider IDs (which can be regenerated).
    // `_traceIdx` is a delivery cursor and can be reassigned by polling or
    // restore. Only the explicitly preserved origin is a lifecycle identity.
    ['origin', log?._originTraceIdx],
    ['singleton', getFeedActionSingletonIdentity(log)],
    ['tool', log?.toolCallId],
    ['trace', log?.traceId],
    ['response', log?.responseKey],
    ['event', log?.id],
  ]
    .map(([kind, value]) => {
      const normalized = String(value ?? '').trim();
      return normalized ? `${kind}:${normalized}` : '';
    })
    .filter(Boolean);
  if (strongIdentities.length > 0) return new Set(strongIdentities);

  // A provider/background stream can contain several actions. It becomes a
  // safe legacy lifecycle key only when scoped by this action's immutable
  // command/tool/file content and its original start marker.
  const streamId = String(log?.streamId || '').trim();
  const normalize = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const tool = normalize(log?.tool || log?.toolName || log?.name);
  const operation = [
    log?.command,
    log?.filepath || log?.filename,
    log?.query || log?.searchQuery,
  ].map(normalize).filter(Boolean);
  const content = (operation.length > 0
    ? [tool, ...operation]
    : [tool, normalize(log?.secondary)])
    .filter(Boolean)
    .join('|')
    .slice(0, 640);
  const start = String(log?.streamStartedAt ?? log?.startTime ?? '').trim();
  return streamId && content
    ? new Set([`stream:${streamId}:${start}:${content}`])
    : new Set();
};

const isOpenPersistedWorkNote = (log: any): boolean => {
  if (
    !log ||
    log.type !== 'work_note' ||
    log._streamingCancelled === true ||
    isStreamFinalEvent(log) ||
    ['complete', 'error', 'stopped', 'cancelled', 'canceled', 'closed'].includes(String(log.status || '').toLowerCase())
  ) return false;
  return log.isStreaming === true ||
    log.isLiveTyping === true ||
    log.isDelta === true ||
    log.streamState === 'open' ||
    ['running', 'working', 'pending', 'streaming', 'spawning', 'started'].includes(String(log.status || '').toLowerCase());
};

export interface PersistedTask {
  taskId: string;
  chatId: string;
  runId?: string;
  prompt: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  traceLogs: any[];
  finalAnswer: string;
  startedAt: number;
  completedAt?: number;
  lastUpdatedAt: number;
}

const DEBOUNCE_MS = 500;
const MAX_PARALLEL_TASK_WRITES = 4;

interface PollHeader {
  terminalTurnId: string;
  recoveredBoundary: boolean;
  maxIndex: number;
}

// Take a slot before allocating JSON. While another chat has the disk,
// keep just the pending task reference so newer updates can coalesce.
function createTaskWriter() {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (write: () => Promise<void>): Promise<void> => {
    if (active < MAX_PARALLEL_TASK_WRITES) active++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      await write();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

// The registry and the stop, handoff and poll routes may load different
// bundles. They must all drain the same writers and see the same active run.
function createStoreState() {
  return {
    writeTimers: new Map<string, NodeJS.Timeout>(),
    writeChains: new Map<string, Promise<void>>(),
    pendingWriteTasks: new Map<string, PersistedTask>(),
    withWriteSlot: createTaskWriter(),
    taskCache: new Map<string, PersistedTask>(),
    taskReads: new Map<string, Promise<PersistedTask | null>>(),
    dirty: new WeakMap<PersistedTask, number>(),
    normalized: new WeakSet<PersistedTask>(),
    canonicalThoughts: new WeakSet<any[]>(),
    openThoughts: new WeakMap<any[], Set<number>>(),
    pollHeaders: new WeakMap<any[], PollHeader>(),
    failures: new WeakMap<PersistedTask, number>(),
    damaged: new Set<string>(),
    recovery: null as Promise<void> | null,
    cleaning: false,
  };
}
const storeGlobal = globalThis as typeof globalThis & { __eterxTaskStore?: ReturnType<typeof createStoreState> };
const store = storeGlobal.__eterxTaskStore ??= createStoreState();
const withWriteSlot = store.withWriteSlot ??= createTaskWriter();
const canonicalThoughts = store.canonicalThoughts ??= new WeakSet<any[]>();
const openThoughts = store.openThoughts ??= new WeakMap<any[], Set<number>>();
const pollHeaders = store.pollHeaders ??= new WeakMap<any[], PollHeader>();
const { writeTimers, writeChains, pendingWriteTasks, taskCache, taskReads, dirty, normalized } = store;

async function ensureDir() {
  await fs.ensureDir(TASKS_DIR);
}

function isPathInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function resolveUnder(parent: string, ...segments: string[]): string {
  const resolved = path.resolve(parent, ...segments);
  if (!isPathInside(parent, resolved)) {
    throw new Error(`Resolved path escapes expected directory: ${resolved}`);
  }
  return resolved;
}

function getTaskPath(chatId: string): string {
  const safe = stableScopeSegment(chatId, 120);
  return resolveUnder(TASKS_DIR, `${safe}.json`);
}

function getLegacyTaskPath(chatId: string): string {
  const safe = chatId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || '_global';
  return resolveUnder(TASKS_DIR, `${safe}.json`);
}

function serializeTask(task: PersistedTask): string {
  // Keep the lifecycle fields first. Maintenance can read just this prefix
  // without decoding large prompts, tool output or entire trace arrays.
  const { status, startedAt, completedAt, lastUpdatedAt, taskId, ...rest } = task;
  return JSON.stringify({ status, startedAt, completedAt, lastUpdatedAt, taskId, ...rest });
}

async function writeSerializedJsonAtomic(filePath: string, serialized: string): Promise<void> {
  await replaceJsonSnapshot(filePath, serialized, async () => {
    const backup = store.damaged.has(filePath) ? `${filePath}.corrupt-${Date.now()}` : `${filePath}.backup`;
    // Node falls back to an independent ordinary copy on filesystems
    // without copy-on-write support.
    await fs.copyFile(filePath, backup, fsConstants.COPYFILE_FICLONE).catch(() => {});
  });
  store.damaged.delete(filePath);
}

async function readTaskWithBackup(filePath: string): Promise<PersistedTask> {
  try {
    return await fs.readJson(filePath) as PersistedTask;
  } catch (error: any) {
    // Never move a primary out of the way on a transient read error. Preserve
    // the known-good backup when the recovered task is next written.
    if (!(error instanceof SyntaxError) && error?.code !== 'ENOENT') throw error;
    const recovered = await fs.readJson(`${filePath}.backup`).catch((backupError: NodeJS.ErrnoException) => {
      // Missing recovery data must not turn a corrupt primary into an
      // absent task and accidentally resurrect an older legacy run.
      if (backupError?.code === 'ENOENT' && error instanceof SyntaxError) throw error;
      throw backupError;
    }) as PersistedTask;
    if (error instanceof SyntaxError) store.damaged.add(filePath);
    return recovered;
  }
}

async function readForMaintenance(filePath: string, cutoff?: number): Promise<PersistedTask | null> {
  const file = await open(filePath, 'r');
  try {
    const prefix = Buffer.allocUnsafe(256);
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
    const head = prefix.toString('utf8', 0, bytesRead);
    const end = head.indexOf(',"taskId":');
    if (head.startsWith('{"status":') && end > 0) {
      const header = JSON.parse(head.slice(0, end) + '}');
      if (header.status === 'running') {
        if (header.startedAt >= TASK_STORE_PROCESS_STARTED_AT) return null;
      } else if (['completed', 'failed', 'stopped'].includes(header.status)) {
        if (cutoff === undefined || (header.completedAt || header.lastUpdatedAt || header.startedAt) >= cutoff) return null;
      }
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  } finally {
    await file.close();
  }
  // Older records have no fixed prefix. Expired and interrupted records also
  // need a complete read before any recovery or removal.
  return readTaskWithBackup(filePath);
}

function getConsoleTraceOutput(trace: any): string {
  const candidates = [trace?.output, trace?.content, trace?.outputPreview];
  const value = candidates.find(candidate => candidate !== undefined && candidate !== null && String(candidate).length > 0)
    ?? candidates.find(candidate => candidate !== undefined && candidate !== null);
  return String(value ?? '');
}

/**
 * Persist one bounded, offset-aware snapshot per terminal stream. Live traces
 * arrive as deltas; consolidating them here keeps disk polling linear while
 * retaining enough offset information for reconnects to append idempotently.
 */
function mergePersistedConsoleTrace(previous: any, incoming: any): any {
  const previousText = getConsoleTraceOutput(previous);
  const incomingText = getConsoleTraceOutput(incoming);
  const previousStart = Number(previous?.outputStart);
  const previousEnd = Number(previous?.outputEnd);
  const incomingStart = Number(incoming?.outputStart);
  const incomingEnd = Number(incoming?.outputEnd);
  let mergedOutput = incomingText;
  let mergedStart = Number.isFinite(incomingStart) ? incomingStart : undefined;
  const mergedEnd = Number.isFinite(incomingEnd)
    ? incomingEnd
    : Number.isFinite(previousEnd)
      ? previousEnd
      : undefined;

  if (incoming?.isDelta === true) {
    if (Number.isFinite(previousEnd) && Number.isFinite(incomingStart) && Number.isFinite(incomingEnd)) {
      if (incomingEnd <= previousEnd) return previous;
      if (incomingStart <= previousEnd) {
        const overlap = Math.max(0, previousEnd - incomingStart);
        mergedOutput = `${previousText}${incomingText.slice(overlap)}`;
        mergedStart = Number.isFinite(previousStart)
          ? previousStart
          : Math.max(0, previousEnd - previousText.length);
      }
      // A real gap means the earlier snapshot is no longer contiguous. Keep
      // the new range; the client uses outputStart to render a reconnect note.
    } else {
      mergedOutput = mergeStreamingText(previousText, incomingText, true);
      mergedStart = Number.isFinite(previousStart) ? previousStart : mergedStart;
    }
  } else {
    const sameLogicalEnd = Number.isFinite(previousEnd) && Number.isFinite(incomingEnd) && previousEnd === incomingEnd;
    const incomingWasCompacted = incoming?._contentStripped === true;
    if (sameLogicalEnd && incomingWasCompacted && previousText.length > incomingText.length) {
      mergedOutput = previousText;
      mergedStart = Number.isFinite(previousStart) ? previousStart : mergedStart;
    } else {
      mergedOutput = mergeStreamingText(previousText, incomingText, false);
    }
  }

  if (mergedOutput.length > MAX_PERSISTED_CONSOLE_CHARS) {
    const removedChars = mergedOutput.length - MAX_PERSISTED_CONSOLE_CHARS;
    mergedOutput = mergedOutput.slice(removedChars);
    mergedStart = typeof mergedStart === 'number' && Number.isFinite(mergedStart)
      ? mergedStart + removedChars
      : typeof mergedEnd === 'number' && Number.isFinite(mergedEnd)
        ? Math.max(0, mergedEnd - mergedOutput.length)
        : undefined;
  }

  return {
    ...previous,
    ...incoming,
    id: previous.id || incoming.id,
    _feedPresentationId: previous._feedPresentationId || incoming._feedPresentationId,
    _feedBoundaryId: previous._feedBoundaryId || incoming._feedBoundaryId,
    _feedBoundaryOrder: previous._feedBoundaryOrder ?? incoming._feedBoundaryOrder,
    _feedEventOrder: previous._feedEventOrder ?? incoming._feedEventOrder,
    _originTraceIdx: previous._originTraceIdx ?? previous._traceIdx ?? incoming._originTraceIdx ?? incoming._traceIdx,
    _traceIdx: previous._traceIdx ?? incoming._traceIdx,
    _pollIdx: incoming._traceIdx ?? incoming._pollIdx ?? previous._pollIdx ?? previous._traceIdx,
    output: mergedOutput,
    content: undefined,
    outputPreview: undefined,
    ...(mergedStart !== undefined ? { outputStart: mergedStart } : {}),
    ...(mergedEnd !== undefined ? { outputEnd: mergedEnd } : {}),
    startTime: previous.startTime || previous.timestamp || incoming.startTime || incoming.timestamp,
  };
}

const persistedActionReplaySignature = (log: any): string => {
  const scope = String(log?.turnId || log?.runId || '').trim();
  const startedAt = Number(log?.startTime || log?.timestamp || 0);
  const endedAt = Number(log?.endTime || 0);
  const duration = Number(log?.durationMs || 0);
  if (!scope || !(startedAt > 0 || endedAt > 0 || duration > 0)) return '';
  const content = [
    log?.command,
    log?.tool,
    log?.name,
    log?.filepath || log?.filename,
    log?.query || log?.searchQuery,
    log?.secondary,
    log?.text,
  ].map(value => String(value ?? '').replace(/\s+/g, ' ').trim()).join('|');
  return [
    scope,
    normalizedPersistedActionType(log?.type),
    String(log?._originTraceIdx ?? log?.toolCallId ?? log?.traceId ?? log?.responseKey ?? ''),
    content,
    startedAt,
    endedAt,
    duration,
    String(log?.status || ''),
    String(log?.exitCode ?? ''),
  ].join('::');
};

function canonicalizePersistedActionLogs(traceLogs: any[]): any[] {
  const canonical: any[] = [];
  const actionIndexes = new Map<string, number>();
  const likelyActionIndexes = new Map<string, Set<number>>();
  const taskPlanIndexes = new Map<string, number>();
  const latestTaskPlanByTurn = new Map<string, number>();
  const contextUsageIndexes = new Map<string, number>();
  const registerLikelyAction = (log: any, index: number) => {
    getFeedActionLifecycleCandidateKeys(log).forEach(key => {
      const indexes = likelyActionIndexes.get(key) || new Set<number>();
      indexes.add(index);
      likelyActionIndexes.set(key, indexes);
    });
  };
  const findLikelyActionIndex = (log: any): number | undefined => {
    const candidates = new Set<number>();
    getFeedActionLifecycleCandidateKeys(log).forEach(key => {
      likelyActionIndexes.get(key)?.forEach(index => candidates.add(index));
    });
    for (const index of candidates) {
      if (areLikelySameFeedActionLifecycle(canonical[index], log)) return index;
    }
    return undefined;
  };

  for (const log of reconcileModelUsageLogs(Array.isArray(traceLogs) ? traceLogs : [])) {
    if (String(log?.type || '') === 'context_usage') {
      const usageKey = contextUsageScopeKey(log);
      const existingUsageIndex = usageKey ? contextUsageIndexes.get(usageKey) : undefined;
      const previous = existingUsageIndex === undefined ? null : canonical[existingUsageIndex];
      const merged = mergeContextUsageSnapshot(previous, log);
      if (merged === previous) continue;
      if (existingUsageIndex !== undefined) canonical[existingUsageIndex] = null;
      const nextIndex = canonical.length;
      canonical.push(merged);
      if (usageKey) contextUsageIndexes.set(usageKey, nextIndex);
      continue;
    }
    if (String(log?.type || '') === 'task_plan') {
      const scope = String(log?.turnId || log?.runId || '').trim();
      const turnKey = scope ? JSON.stringify([scope, getFeedTraceWorkerScope(log)]) : '';
      const identity = taskPlanTraceIdentity(log);
      const planKey = identity ? JSON.stringify([turnKey, identity]) : '';
      const latestIndex = latestTaskPlanByTurn.get(turnKey);
      const compatibleIndex = latestIndex !== undefined && (!identity || !taskPlanTraceIdentity(canonical[latestIndex]))
        ? latestIndex : undefined;
      const existingPlanIndex = taskPlanIndexes.get(planKey) ?? compatibleIndex;
      if (existingPlanIndex !== undefined) {
        const previous = canonical[existingPlanIndex];
        canonical[existingPlanIndex] = {
          ...previous,
          ...log,
          id: previous?.id || log?.id,
          planId: previous?.planId || log?.planId,
          ownerTraceId: previous?.ownerTraceId || log?.ownerTraceId,
          _feedPresentationId: previous?._feedPresentationId || log?._feedPresentationId,
          _feedBoundaryId: previous?._feedBoundaryId || log?._feedBoundaryId,
          _feedBoundaryOrder: previous?._feedBoundaryOrder ?? log?._feedBoundaryOrder,
          _feedEventOrder: previous?._feedEventOrder ?? log?._feedEventOrder,
          _traceIdx: previous?._traceIdx ?? log?._traceIdx,
          startTime: previous?.startTime || previous?.timestamp || log?.startTime || log?.timestamp,
          timestamp: Math.max(Number(previous?.timestamp || 0), Number(log?.timestamp || 0)),
        };
        if (planKey) taskPlanIndexes.set(planKey, existingPlanIndex);
        continue;
      }
      if (planKey) taskPlanIndexes.set(planKey, canonical.length);
      if (turnKey) latestTaskPlanByTurn.set(turnKey, canonical.length);
      canonical.push(log);
      continue;
    }
    if (!PERSISTED_ACTION_TRACE_TYPES.has(String(log?.type || ''))) {
      canonical.push(log);
      continue;
    }
    const scope = String(log?.turnId || log?.runId || 'unscoped').trim();
    const type = normalizedPersistedActionType(log?.type);
    const strongKeys = [...persistedActionIdentities(log)].map(identity => `${ scope }:${ type }:${ identity }`);
    const replaySignature = persistedActionReplaySignature(log);
    const correlatedIndex = strongKeys
      .map(key => actionIndexes.get(key))
      .find(index => index !== undefined) ?? (
        replaySignature ? actionIndexes.get(`replay:${ replaySignature }`) : undefined
      ) ?? findLikelyActionIndex(log);
    const existingIndex = correlatedIndex !== undefined &&
      haveConflictingFeedActionInvocations(canonical[correlatedIndex], log)
      ? undefined
      : correlatedIndex;
    if (existingIndex === undefined) {
      const index = canonical.length;
      strongKeys.forEach(key => actionIndexes.set(key, index));
      if (replaySignature) actionIndexes.set(`replay:${ replaySignature }`, index);
      canonical.push(log);
      registerLikelyAction(log, index);
      continue;
    }

    const previous = canonical[existingIndex];
    const previousSettled = isFeedTraceExplicitlySettled(previous);
    const incomingOpen = isFeedTraceOpen(log);
    const sameTemporalLifecycle = Boolean(
      (Number(previous?.startTime || previous?.timestamp || 0) &&
        Number(previous?.startTime || previous?.timestamp || 0) === Number(log?.startTime || log?.timestamp || 0)) ||
      (Number(previous?.endTime || 0) && Number(previous?.endTime || 0) === Number(log?.endTime || 0)) ||
      (previous?._traceIdx !== undefined && previous?._traceIdx === log?._traceIdx)
    );
    const sameLogicalLifecycle = areLikelySameFeedActionLifecycle(previous, log);
    if (!isFeedTraceOpen(previous) && !isFeedTraceOpen(log) && !sameTemporalLifecycle && !sameLogicalLifecycle) {
      const index = canonical.length;
      strongKeys.forEach(key => actionIndexes.set(key, index));
      if (replaySignature) actionIndexes.set(`replay:${ replaySignature }`, index);
      canonical.push(log);
      registerLikelyAction(log, index);
      continue;
    }

    canonical[existingIndex] = {
      ...previous,
      ...log,
      id: previous?.id || log?.id,
      _feedPresentationId: previous?._feedPresentationId || log?._feedPresentationId,
      _feedBoundaryId: previous?._feedBoundaryId || log?._feedBoundaryId,
      _feedBoundaryOrder: previous?._feedBoundaryOrder ?? log?._feedBoundaryOrder,
      _feedEventOrder: previous?._feedEventOrder ?? log?._feedEventOrder,
      _originTraceIdx: previous?._originTraceIdx ?? previous?._traceIdx ?? log?._originTraceIdx ?? log?._traceIdx,
      _traceIdx: previous?._traceIdx ?? log?._traceIdx,
      _pollIdx: log?._pollIdx ?? log?._traceIdx ?? previous?._pollIdx ?? previous?._traceIdx,
      startTime: previous?.startTime || previous?.timestamp || log?.startTime || log?.timestamp,
      endTime: Math.max(Number(previous?.endTime || 0), Number(log?.endTime || 0)) || log?.endTime,
      timestamp: Math.max(Number(previous?.timestamp || 0), Number(log?.timestamp || 0)),
      ...(previousSettled && incomingOpen ? {
        isStreaming: false,
        isLiveTyping: false,
        isLive: false,
        isDelta: false,
        streamState: 'closed',
        status: previous?.status,
        state: previous?.state,
        phase: previous?.phase,
        exitCode: previous?.exitCode,
        durationMs: previous?.durationMs,
        endTime: previous?.endTime,
      } : {}),
    };
    strongKeys.forEach(key => actionIndexes.set(key, existingIndex));
    if (replaySignature) actionIndexes.set(`replay:${ replaySignature }`, existingIndex);
    registerLikelyAction(canonical[existingIndex], existingIndex);
  }

  return canonical.filter(Boolean);
}

function trimTask(task: PersistedTask, compactAll = false, reconcileActions = true): void {
  if (reconcileActions || compactAll) {
    task.prompt = String(task.prompt || '').replace(/\u0000/g, '');
    task.finalAnswer = retainedSlice(String(task.finalAnswer || ''), 0, MAX_FINAL_ANSWER_CHARS);
  }
  const limit = task.status === 'running' ? MAX_RUNNING_TRACE_LOGS : MAX_COMPLETED_TRACE_LOGS;
  if (!Array.isArray(task.traceLogs)) task.traceLogs = [];
  if (reconcileActions || compactAll) task.traceLogs = canonicalizePersistedActionLogs(task.traceLogs);
  if (task.traceLogs.length > limit) {
    task.traceLogs = trimTraceRowsWithBoundary(task.traceLogs, limit);
    normalized.delete(task);
  }
  if (compactAll) task.traceLogs = task.traceLogs.map(compactTraceEvent);
  if (compactAll || reconcileActions) normalized.add(task);
}

function settleOrphanedLiveTraces(traceLogs: any[], completedAt: number, interrupted = true): any[] {
  return (Array.isArray(traceLogs) ? traceLogs : []).map((trace: any) => {
    if (isPendingContextCompaction(trace)) {
      return { ...trace, interrupted: true, endTime: trace.endTime || completedAt };
    }
    const isLive = !isStreamFinalEvent(trace) && (
      trace?.isLive === true ||
      trace?.isStreaming === true ||
      trace?.isLiveTyping === true ||
      trace?.isDelta === true ||
      trace?.streamState === 'open' ||
      ['running', 'working', 'pending', 'streaming', 'spawning', 'started'].includes(
        String(trace?.status || '').trim().toLowerCase()
      )
    );
    const canRemainLive = [
      'console_output', 'work_note', 'thought_stream', 'answer', 'command',
      'tool_call', 'exploration', 'file_edit', 'file_preview', 'progress', 'browser',
      'communication', 'sub_agent_action',
    ].includes(String(trace?.type || ''));
    if (!isLive || !canRemainLive) return trace;
    const startedAt = Number(trace.startTime || trace.timestamp || completedAt);
    const settled = {
      ...trace,
      isLive: false,
      isStreaming: false,
      isLiveTyping: false,
      isDelta: false,
      streamState: 'closed',
      status: ['running', 'working', 'pending', 'streaming', 'spawning', 'started'].includes(
        String(trace?.status || '').trim().toLowerCase()
      ) ? interrupted ? 'stopped' : 'completed' : trace?.status,
      endTime: completedAt,
      durationMs: Math.max(0, completedAt - startedAt),
      interrupted,
    };
    return trace.type === 'console_output'
      ? { ...settled, exitCode: typeof trace.exitCode === 'number' ? trace.exitCode : interrupted ? 1 : 0 }
      : settled;
  });
}

function lastRecordedTaskActivity(task: PersistedTask): number {
  let latest = Math.max(
    normalizeStreamTimestamp(task.startedAt, 0),
    normalizeStreamTimestamp(task.lastUpdatedAt, 0),
  );
  for (const trace of Array.isArray(task.traceLogs) ? task.traceLogs : []) {
    latest = Math.max(latest, ...[trace?.startTime, trace?.timestamp, trace?.endTime]
      .map(value => normalizeStreamTimestamp(value, 0)));
  }
  // A recovery timestamp is an observation of a crash, not its occurrence.
  return latest || TASK_STORE_PROCESS_STARTED_AT;
}

function interruptTask(task: PersistedTask) {
  task.status = 'failed';
  task.finalAnswer = 'Agent interrupted because EterX was closed or restarted. Previous activity is preserved above.';
  task.completedAt = lastRecordedTaskActivity(task);
  task.lastUpdatedAt = Date.now();
  task.traceLogs = settleOrphanedLiveTraces(task.traceLogs, task.completedAt);
}

function canExpire(chatId: string, task: PersistedTask) {
  const current = taskCache.get(chatId);
  return !taskReads.has(chatId) && !writeTimers.has(chatId) && !writeChains.has(chatId) &&
    !pendingWriteTasks.has(chatId) && (!current || (current.taskId === task.taskId &&
      current.status !== 'running' && !dirty.has(current) && current.lastUpdatedAt === task.lastUpdatedAt));
}

function rememberTask(chatId: string, task: PersistedTask): void {
  taskCache.delete(chatId);
  taskCache.set(chatId, task);
  pruneTaskCache(chatId);
}

function pruneTaskCache(protectedChatId?: string): void {
  while (taskCache.size > MAX_TASK_CACHE_ENTRIES) {
    let oldestChatId: string | null = null;
    let oldestUpdatedAt = Number.POSITIVE_INFINITY;

    for (const [id, cached] of taskCache.entries()) {
      if (id === protectedChatId || cached.status === 'running' || dirty.has(cached)) continue;
      // A busy workspace can exceed the cache target with live chats alone.
      // Never evict a just-finished transcript before its scheduled write has
      // taken a snapshot, or completion/steering rows can disappear on reload.
      if (writeTimers.has(id) || writeChains.has(id) || pendingWriteTasks.has(id)) continue;
      const updatedAt = cached.completedAt || cached.lastUpdatedAt || cached.startedAt || 0;
      if (updatedAt < oldestUpdatedAt) {
        oldestUpdatedAt = updatedAt;
        oldestChatId = id;
      }
    }

    if (!oldestChatId) break;
    taskCache.delete(oldestChatId);
  }
}

/**
 * Flush a task to disk immediately (bypassing debounce).
 */
async function flushToDisk(chatId: string, throwOnError = false, changed = true): Promise<void> {
  const task = taskCache.get(chatId);
  if (!task) return;
  if (changed) dirty.set(task, (dirty.get(task) || 0) + 1);
  if (!dirty.has(task)) return writeChains.get(chatId);

  // Keep one reference to the newest pending task. A slow write can overlap
  // several live updates, so serialize only when a snapshot can be written.
  pendingWriteTasks.set(chatId, task);
  let nextWrite = writeChains.get(chatId);
  if (!nextWrite) {
    nextWrite = (async () => {
      while (pendingWriteTasks.has(chatId)) {
        // Rejoin at the end of the queue between revisions. A noisy chat
        // cannot monopolize a writer while another waits for its first save.
        await withWriteSlot(async () => {
          const latest = pendingWriteTasks.get(chatId);
          if (!latest) return;
          pendingWriteTasks.delete(chatId);
          const revision = dirty.get(latest);
          if (!revision) return;
          if (!normalized.has(latest)) trimTask(latest);
          const snapshot = serializeTask(latest);
          await writeSerializedJsonAtomic(getTaskPath(chatId), snapshot);
          store.failures.delete(latest);
          if (dirty.get(latest) === revision) dirty.delete(latest);
        });
      }
    })();
    writeChains.set(chatId, nextWrite);
  }

  try {
    await nextWrite;
  } catch (err: any) {
    if (writeChains.get(chatId) === nextWrite) {
      console.warn(`[TaskStore] ⚠️ Failed to persist task for ${chatId}: ${err.message}`);
      const current = taskCache.get(chatId);
      if (current && dirty.has(current) && !pendingWriteTasks.has(chatId)) {
        const failures = (store.failures.get(current) || 0) + 1;
        store.failures.set(current, failures);
        if (failures <= 2) armWriteTimer(chatId);
      }
    }
    if (throwOnError) throw err;
  } finally {
    if (writeChains.get(chatId) === nextWrite) {
      writeChains.delete(chatId);
      pruneTaskCache();
    }
    if (pendingWriteTasks.has(chatId) && taskCache.has(chatId)) void flushToDisk(chatId, false, false);
  }
}

/**
 * Schedule a throttled write to disk. Continuous trace streams are snapshotted
 * at least once per interval instead of postponing persistence indefinitely.
 */
function scheduleDiskWrite(chatId: string): void {
  const task = taskCache.get(chatId);
  if (!task) return;
  dirty.set(task, (dirty.get(task) || 0) + 1);
  armWriteTimer(chatId);
}

function armWriteTimer(chatId: string): void {
  if (writeTimers.has(chatId)) return;

  writeTimers.set(chatId, setTimeout(() => {
    writeTimers.delete(chatId);
    void flushToDisk(chatId, false, false);
  }, DEBOUNCE_MS));
  writeTimers.get(chatId)?.unref?.();
}

async function readPersistedTask(chatId: string): Promise<PersistedTask | null> {
  try {
    const taskPath = getTaskPath(chatId);
    const legacyTaskPath = getLegacyTaskPath(chatId);
    let readableTaskPath = taskPath;
    let task: PersistedTask;
    try {
      // Read directly. A missing primary can still have a valid backup.
      task = await readTaskWithBackup(taskPath);
    } catch (error: any) {
      if (error?.code !== 'ENOENT' || legacyTaskPath === taskPath) throw error;
      readableTaskPath = legacyTaskPath;
      task = await readTaskWithBackup(legacyTaskPath);
    }
    if (String(task.chatId || '') !== chatId) return null;
    // A new run may have been admitted while this disk read was pending.
    const admitted = taskCache.get(chatId);
    if (admitted) return admitted;
    const interrupted = task.status === 'running' && task.startedAt < TASK_STORE_PROCESS_STARTED_AT;
    if (interrupted) interruptTask(task);
    trimTask(task, true);
    rememberTask(chatId, task);
    // Migrate a verified legacy record to its collision-proof namespace.
    if (interrupted || readableTaskPath !== taskPath || store.damaged.has(taskPath)) await flushToDisk(chatId);
    return task;
  } catch {
    return null;
  }
}

export const taskStore = {
  async flushPendingWrites(chatIds?: string[]): Promise<void> {
    const ids = [...new Set(chatIds ?? taskCache.keys())].filter(id => {
      const task = taskCache.get(id);
      return writeChains.has(id) || (task && dirty.has(task));
    });
    // Bound simultaneous JSON snapshots during shutdown. A failed disk must
    // not prevent the remaining chats from getting their final write.
    let cursor = 0;
    let failure: unknown;
    await Promise.all(Array.from({ length: Math.min(ids.length, MAX_PARALLEL_TASK_WRITES) }, async () => {
      while (cursor < ids.length) {
        const chatId = ids[cursor++];
        clearTimeout(writeTimers.get(chatId));
        writeTimers.delete(chatId);
        try {
          await flushToDisk(chatId, true, false);
          await writeChains.get(chatId);
        } catch (error) {
          failure ??= error;
        }
      }
    }));
    if (failure) throw failure;
  },

  /**
   * A desktop close kills the Node process. No in-memory execution can exist
   * after restart, so persisted running tasks must never be presented as live.
   */
  async recoverOrphanedRunningTasks(): Promise<void> {
    if (store.recovery) return store.recovery;
    store.recovery = (async () => {
      try {
        if (!(await fs.pathExists(TASKS_DIR))) return;
        const files = await fs.readdir(TASKS_DIR);
        for (const file of files) {
          if (!file.endsWith('.json')) continue;
          const taskPath = resolveUnder(TASKS_DIR, file);
          try {
            const task = await readForMaintenance(taskPath);
            if (!task?.chatId || task.status !== 'running') continue;
            const primary = getTaskPath(task.chatId);
            if (taskPath !== primary && (taskPath !== getLegacyTaskPath(task.chatId) || await fs.pathExists(primary))) continue;
            // Recovery can overlap the first live starts after a cold launch.
            // Only tasks that existed before this module initialized are
            // orphans; a newer timestamp belongs to this live process.
            if ((task.startedAt || 0) >= TASK_STORE_PROCESS_STARTED_AT) continue;
            // A cold-start scan can overlap a new run or an independently
            // restored chat. Never overwrite that newer in-memory owner with
            // a disk record that was read before its admission.
            if (taskCache.has(task.chatId)) continue;
            interruptTask(task);
            trimTask(task, true);
            rememberTask(task.chatId, task);
            await flushToDisk(task.chatId);
          } catch (error: any) {
            console.warn(`[TaskStore] Could not recover orphaned task ${file}: ${error?.message || error}`);
          }
        }
      } catch (error: any) {
        console.warn(`[TaskStore] Could not scan for orphaned tasks: ${error?.message || error}`);
      }
    })();
    return store.recovery;
  },
  /**
   * Create a new task entry when a chat request starts.
   */
  async createTask(chatId: string, prompt: string, runId?: string): Promise<string> {
    const taskId = `task_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    
    const task: PersistedTask = {
      taskId,
      chatId,
      runId,
      prompt,
      status: 'running',
      traceLogs: [],
      finalAnswer: '',
      startedAt: Date.now(),
      lastUpdatedAt: Date.now(),
    };
    
    rememberTask(chatId, task);
    // Queue disk persistence off the pipeline start path; addTrace immediately
    // after coalesces into the same debounced write while taskCache serves live reads.
    scheduleDiskWrite(chatId);
    console.log(`[TaskStore] 📝 Created task ${taskId} for chat ${chatId.substring(0, 8)}...`);
    return taskId;
  },

  /**
   * Append a trace log event. Debounced to prevent I/O spam during streaming.
   */
  addTrace(chatId: string, traceEvent: any, expectedRunId?: string): void {
    const task = taskCache.get(chatId);
    if (!task) return;
    if (expectedRunId && task.runId !== expectedRunId) return;

    const now = Date.now();
    const compactEvent = compactTraceEvent(traceEvent);
    let timedEvent = compactEvent && typeof compactEvent === 'object'
      ? {
        ...compactEvent,
        timestamp: normalizeStreamTimestamp(compactEvent.timestamp, now),
        ...(compactEvent.startTime !== undefined
          ? { startTime: normalizeStreamTimestamp(compactEvent.startTime, normalizeStreamTimestamp(compactEvent.timestamp, now)) }
          : {}),
        ...(compactEvent.endTime !== undefined
          ? { endTime: normalizeStreamTimestamp(compactEvent.endTime, normalizeStreamTimestamp(compactEvent.timestamp, now)) }
          : {}),
      }
      : compactEvent;

    if (timedEvent && typeof timedEvent === 'object') {
      const eventRunId = String(timedEvent.runId || expectedRunId || task.runId || '').trim();
      let eventTurnId = String(timedEvent.turnId || '').trim();
      if (!eventTurnId) {
        const ownerIdentity = String(
          timedEvent.ownerTraceId || timedEvent.parentTraceId || '',
        ).trim();
        if (ownerIdentity) {
          const ownerAction = task.traceLogs.findLast((log: any) =>
            PERSISTED_ACTION_TRACE_TYPES.has(String(log?.type || '')) &&
            [log?.traceId, log?.toolCallId, log?.id]
              .map(value => String(value || '').trim())
              .includes(ownerIdentity)
          );
          eventTurnId = String(ownerAction?.turnId || '').trim();
        }
        if (!eventTurnId) {
          const latestRunBoundary = task.traceLogs.findLast((log: any) =>
            isFeedTurnBoundary(log) && (
              !eventRunId ||
              String(log?.runId || '').trim() === eventRunId ||
              (!String(log?.runId || '').trim() && String(log?.turnId || '').trim() === eventRunId)
            )
          );
          eventTurnId = String(
            latestRunBoundary?.turnId || latestRunBoundary?.id || eventRunId,
          ).trim();
        }
      }
      timedEvent = {
        ...timedEvent,
        ownerChatId: timedEvent.ownerChatId || chatId,
        ...(eventRunId ? { runId: eventRunId } : {}),
        ...(eventTurnId ? { turnId: eventTurnId } : {}),
      };
    }

    // Raw provider reasoning remains internal. Explicit non-empty uiOnly
    // Thought snapshots are presentation events, however, and must share the
    // same durable lifecycle as the live feed or snapshot reconciliation can
    // make a landed row disappear between provider chunks.
    if (!isUserVisibleTrace(timedEvent)) return;

    const logs = task.traceLogs;
    // Incremental delivery cursors can advance on an in-place replacement
    // without changing the array length or the original row's _traceIdx.
    pollHeaders.delete(logs);
    if (timedEvent?.type === 'thought_stream') {
      // A merge may also canonicalize or remove earlier snapshots.
      openThoughts.delete(logs);
    } else {
      canonicalThoughts.delete(logs);
      let indexes = openThoughts.get(logs);
      if (!indexes) {
        indexes = new Set<number>();
        for (let i = logs.length - 1; i >= 0; i--) {
          const row = logs[i];
          if (row?.type === 'user_action' || row?.type === 'steering_received') break;
          if (row?.type === 'thought_stream' && row.isStreaming !== false && row.streamState !== 'closed') {
            indexes.add(i);
          }
        }
        openThoughts.set(logs, indexes);
      }
      closeThoughtStreamsForBoundary(logs, timedEvent, indexes);
    }

    if (timedEvent?.type === 'user_action') {
      const eventRunId = String(timedEvent.runId || timedEvent.turnId || task.runId || '').trim();
      const traceIndex = timedEvent._traceIdx;
      const existingUserIndex = task.traceLogs.findIndex((log: any) => {
        if (log?.type !== 'user_action') return false;
        if (sameUserAdmission(log, timedEvent)) return true;
        const logRunId = String(log.runId || log.turnId || '').trim();
        if (eventRunId && logRunId && eventRunId !== logRunId) return false;
        const incomingTurnId = String(timedEvent.turnId || '').trim();
        const existingTurnId = String(log.turnId || '').trim();
        if (incomingTurnId && existingTurnId && incomingTurnId !== existingTurnId) return false;
        const sameTraceIndex = traceIndex !== undefined && traceIndex !== null && log._traceIdx === traceIndex;
        // Legacy adapters can recycle generic event IDs. Without a canonical
        // admission identity, require a cursor in the same run/turn namespace.
        return Boolean(
          sameTraceIndex &&
          ((eventRunId && logRunId && eventRunId === logRunId) ||
            (incomingTurnId && existingTurnId && incomingTurnId === existingTurnId))
        );
      });
      if (existingUserIndex >= 0) {
        const previous = task.traceLogs[existingUserIndex];
        task.traceLogs[existingUserIndex] = {
          ...previous,
          ...timedEvent,
          id: previous.id || timedEvent.id,
          _feedPresentationId: previous._feedPresentationId || timedEvent._feedPresentationId,
          _feedBoundaryId: previous._feedBoundaryId || timedEvent._feedBoundaryId,
          _feedBoundaryOrder: previous._feedBoundaryOrder ?? timedEvent._feedBoundaryOrder,
          _feedEventOrder: previous._feedEventOrder ?? timedEvent._feedEventOrder,
          _originTraceIdx: previous._originTraceIdx ?? previous._traceIdx ?? timedEvent._originTraceIdx ?? timedEvent._traceIdx,
          _traceIdx: previous._traceIdx ?? timedEvent._traceIdx,
          _pollIdx: timedEvent._traceIdx ?? timedEvent._pollIdx ?? previous._pollIdx ?? previous._traceIdx,
          startTime: previous.startTime || timedEvent.startTime || timedEvent.timestamp,
        };
      } else {
        task.traceLogs.push(timedEvent);
      }
    } else if (timedEvent?.type === 'steering_received') {
      const incomingRunId = String(timedEvent.runId || '').trim();
      const incomingTurnId = String(timedEvent.turnId || '').trim();
      const incomingTraceIndex = timedEvent._traceIdx;
      const existingSteeringIndex = task.traceLogs.findIndex(log => {
          if (log?.type !== 'steering_received') return false;
          if (sameUserAdmission(log, timedEvent)) return true;
          if (incomingTraceIndex === undefined || incomingTraceIndex === null || log._traceIdx !== incomingTraceIndex) return false;
          const existingRunId = String(log.runId || '').trim();
          const existingTurnId = String(log.turnId || '').trim();
          return Boolean(
            (incomingRunId && existingRunId && incomingRunId === existingRunId) ||
            (incomingTurnId && existingTurnId && incomingTurnId === existingTurnId)
          );
        });
      if (existingSteeringIndex >= 0) {
        const previous = task.traceLogs[existingSteeringIndex];
        task.traceLogs[existingSteeringIndex] = {
          ...previous,
          ...timedEvent,
          id: previous.id || timedEvent.id,
          _feedPresentationId: previous._feedPresentationId || timedEvent._feedPresentationId,
          _feedBoundaryId: previous._feedBoundaryId || timedEvent._feedBoundaryId,
          _feedBoundaryOrder: previous._feedBoundaryOrder ?? timedEvent._feedBoundaryOrder,
          _feedEventOrder: previous._feedEventOrder ?? timedEvent._feedEventOrder,
          _traceIdx: previous._traceIdx ?? timedEvent._traceIdx,
          _pollIdx: timedEvent._traceIdx ?? timedEvent._pollIdx ?? previous._pollIdx ?? previous._traceIdx,
          startTime: previous.startTime || timedEvent.startTime || timedEvent.timestamp,
          timestamp: Math.max(Number(previous.timestamp || 0), Number(timedEvent.timestamp || 0)),
        };
      } else {
        task.traceLogs.push(timedEvent);
      }
    } else if (timedEvent?.type === 'done' || timedEvent?.type === 'error') {
      const incomingId = String(timedEvent.id || '').trim();
      const incomingScope = String(timedEvent.turnId || timedEvent.runId || '').trim();
      const incomingOrigin = timedEvent._originTraceIdx ?? timedEvent._traceIdx;
      const incomingAt = Number(timedEvent.timestamp || timedEvent.endTime || 0);
      const incomingText = formatUnknownError(timedEvent.text ?? timedEvent.detail ?? timedEvent.data, '');
      const existingTerminalIndex = task.traceLogs.findIndex((log: any) => {
        if (log?.type !== timedEvent.type) return false;
        const existingScope = String(log.turnId || log.runId || '').trim();
        if (incomingScope && existingScope && incomingScope !== existingScope) return false;
        const sameId = Boolean(incomingId && String(log.id || '').trim() === incomingId);
        const existingOrigin = log._originTraceIdx ?? log._traceIdx;
        const sameOrigin = incomingOrigin !== undefined && incomingOrigin !== null &&
          existingOrigin !== undefined && existingOrigin !== null && existingOrigin === incomingOrigin;
        // Legacy terminal traces occasionally had neither an id nor a trace
        // cursor. Exact time + exact payload is the only safe replay key for
        // those records; it cannot merge two differently reported failures.
        const sameLegacyEvent = !incomingId && incomingOrigin === undefined &&
          Number(log.timestamp || log.endTime || 0) === incomingAt &&
          formatUnknownError(log.text ?? log.detail ?? log.data, '') === incomingText;
        return sameId || sameOrigin || sameLegacyEvent;
      });
      if (existingTerminalIndex >= 0) {
        const previous = task.traceLogs[existingTerminalIndex];
        task.traceLogs[existingTerminalIndex] = {
          ...previous,
          ...timedEvent,
          id: previous.id || timedEvent.id,
          text: formatUnknownError(
            timedEvent.text ?? timedEvent.detail,
            formatUnknownError(previous.text ?? previous.detail, ''),
          ),
          detail: formatUnknownError(
            timedEvent.detail,
            formatUnknownError(previous.detail, ''),
          ) || undefined,
          _originTraceIdx: previous._originTraceIdx ?? previous._traceIdx ?? timedEvent._originTraceIdx ?? timedEvent._traceIdx,
          _traceIdx: previous._traceIdx ?? timedEvent._traceIdx,
          _pollIdx: timedEvent._traceIdx ?? timedEvent._pollIdx ?? previous._pollIdx ?? previous._traceIdx,
          startTime: previous.startTime || previous.timestamp || timedEvent.startTime || timedEvent.timestamp,
          endTime: Math.max(
            Number(previous.endTime || previous.timestamp || 0),
            Number(timedEvent.endTime || timedEvent.timestamp || 0),
          ) || undefined,
          timestamp: Math.max(Number(previous.timestamp || 0), Number(timedEvent.timestamp || 0)),
        };
      } else {
        task.traceLogs.push(timedEvent);
      }
    } else if (timedEvent?.type === 'ask_user') {
      upsertAskUserTrace(task.traceLogs, timedEvent);
    } else if (timedEvent?.type === 'model_usage') {
      upsertModelUsageReceipt(task.traceLogs, timedEvent);
    } else if (timedEvent?.type === 'context_usage') {
      upsertContextUsageSnapshot(task.traceLogs, timedEvent);
    } else if (timedEvent?.type === 'context_compaction' && String(timedEvent.compactionId || '').trim()) {
      const incomingCompactionId = String(timedEvent.compactionId).trim();
      const incomingChatId = String(timedEvent.chatId || timedEvent.ownerChatId || chatId).trim();
      const existingCompactionIndex = task.traceLogs.findIndex((log: any) => {
        if (log?.type !== 'context_compaction') return false;
        if (String(log.compactionId || '').trim() !== incomingCompactionId) return false;
        const existingChatId = String(log.chatId || log.ownerChatId || chatId).trim();
        return !incomingChatId || !existingChatId || incomingChatId === existingChatId;
      });
      if (existingCompactionIndex >= 0) {
        task.traceLogs[existingCompactionIndex] = mergeContextCompactionSnapshot(
          task.traceLogs[existingCompactionIndex],
          timedEvent,
        );
      } else {
        task.traceLogs.push({
          ...timedEvent,
          id: timedEvent.id || `context-compaction:${ incomingCompactionId }`,
          startTime: timedEvent.startTime || timedEvent.timestamp,
        });
      }
    } else if (timedEvent?.type === 'thought_stream') {
      mergeThoughtStreamTrace(task.traceLogs, timedEvent, canonicalThoughts);
    } else if (timedEvent?.type === 'progress' && String(timedEvent.id || '').trim()) {
      const incomingId = String(timedEvent.id).trim();
      const incomingScope = String(timedEvent.turnId || timedEvent.runId || '').trim();
      const existingProgressIndex = task.traceLogs.findIndex((log: any) => {
        if (log?.type !== 'progress' || String(log.id || '').trim() !== incomingId) return false;
        const existingScope = String(log.turnId || log.runId || '').trim();
        return !incomingScope || !existingScope || incomingScope === existingScope;
      });
      if (existingProgressIndex >= 0) {
        const previous = task.traceLogs[existingProgressIndex];
        task.traceLogs[existingProgressIndex] = {
          ...previous,
          ...timedEvent,
          id: previous.id || timedEvent.id,
          _feedPresentationId: previous._feedPresentationId || timedEvent._feedPresentationId,
          _feedBoundaryId: previous._feedBoundaryId || timedEvent._feedBoundaryId,
          _feedBoundaryOrder: previous._feedBoundaryOrder ?? timedEvent._feedBoundaryOrder,
          _feedEventOrder: previous._feedEventOrder ?? timedEvent._feedEventOrder,
          _traceIdx: previous._traceIdx ?? timedEvent._traceIdx,
          _pollIdx: timedEvent._traceIdx ?? timedEvent._pollIdx ?? previous._pollIdx ?? previous._traceIdx,
          startTime: previous.startTime || previous.timestamp || timedEvent.startTime || timedEvent.timestamp,
          timestamp: Math.max(Number(previous.timestamp || 0), Number(timedEvent.timestamp || 0)),
        };
      } else {
        task.traceLogs.push(timedEvent);
      }
    } else if (timedEvent?.type === 'task_plan') {
      const incomingScope = String(timedEvent.turnId || timedEvent.runId || '').trim();
      const incomingPlanId = taskPlanTraceIdentity(timedEvent);
      const matchesTurn = (log: any) => log?.type === 'task_plan' &&
        String(log.turnId || log.runId || '').trim() === incomingScope &&
        getFeedTraceWorkerScope(log) === getFeedTraceWorkerScope(timedEvent);
      let existingPlanIndex = incomingPlanId
        ? task.traceLogs.findLastIndex((log: any) => matchesTurn(log) && taskPlanTraceIdentity(log) === incomingPlanId)
        : -1;
      if (existingPlanIndex < 0 && incomingScope) {
        const latest = task.traceLogs.findLastIndex(matchesTurn);
        if (latest >= 0 && (!incomingPlanId || !taskPlanTraceIdentity(task.traceLogs[latest]))) existingPlanIndex = latest;
      }
      if (existingPlanIndex >= 0) {
        const previous = task.traceLogs[existingPlanIndex];
        task.traceLogs[existingPlanIndex] = {
          ...previous,
          ...timedEvent,
          id: previous.id || timedEvent.id,
          planId: previous.planId || timedEvent.planId,
          ownerTraceId: previous.ownerTraceId || timedEvent.ownerTraceId,
          _feedPresentationId: previous._feedPresentationId || timedEvent._feedPresentationId,
          _feedBoundaryId: previous._feedBoundaryId || timedEvent._feedBoundaryId,
          _feedBoundaryOrder: previous._feedBoundaryOrder ?? timedEvent._feedBoundaryOrder,
          _feedEventOrder: previous._feedEventOrder ?? timedEvent._feedEventOrder,
          _traceIdx: previous._traceIdx ?? timedEvent._traceIdx,
          _pollIdx: timedEvent._traceIdx ?? timedEvent._pollIdx ?? previous._pollIdx ?? previous._traceIdx,
          startTime: previous.startTime || previous.timestamp || timedEvent.startTime || timedEvent.timestamp,
          timestamp: Math.max(Number(previous.timestamp || 0), Number(timedEvent.timestamp || 0)),
        };
      } else {
        task.traceLogs.push(timedEvent);
      }
    } else if (PERSISTED_ACTION_TRACE_TYPES.has(String(timedEvent?.type || ''))) {
      const incomingIdentities = persistedActionIdentities(timedEvent);
      const incomingScope = String(timedEvent.turnId || timedEvent.runId || '').trim();
      const incomingType = normalizedPersistedActionType(timedEvent.type);
      let mergeIdx = -1;
      if (incomingIdentities.size > 0) {
        for (let index = task.traceLogs.length - 1; index >= 0; index -= 1) {
          const existing = task.traceLogs[index];
          // A strong action ID retains the turn assigned when the action first
          // landed, even if a later steering boundary is already present.
          if (isFeedTurnBoundary(existing)) continue;
          if (!PERSISTED_ACTION_TRACE_TYPES.has(String(existing?.type || ''))) continue;
          if (normalizedPersistedActionType(existing.type) !== incomingType) continue;
          const existingScope = String(existing.turnId || existing.runId || '').trim();
          if (incomingScope && existingScope && incomingScope !== existingScope) continue;
          if (
            !haveConflictingFeedActionInvocations(existing, timedEvent) &&
            (() => {
              const existingIdentities = persistedActionIdentities(existing);
              for (const identity of existingIdentities) {
                if (incomingIdentities.has(identity)) return true;
              }
              return false;
            })()
          ) {
            mergeIdx = index;
            break;
          }
        }
      }
      if (mergeIdx < 0) {
        for (let index = task.traceLogs.length - 1; index >= 0; index -= 1) {
          if (areLikelySameFeedActionLifecycle(task.traceLogs[index], timedEvent)) {
            mergeIdx = index;
            break;
          }
        }
      }
      if (mergeIdx >= 0) {
        const previous = task.traceLogs[mergeIdx];
        const incomingStatus = String(timedEvent.status || '').trim().toLowerCase();
        const incomingOpen = !isStreamFinalEvent(timedEvent) && (
          timedEvent.isLive === true ||
          timedEvent.isStreaming === true ||
          timedEvent.isLiveTyping === true ||
          timedEvent.streamState === 'open' ||
          ['running', 'working', 'pending', 'streaming', 'spawning', 'started'].includes(incomingStatus)
        );
        task.traceLogs[mergeIdx] = {
          ...previous,
          ...timedEvent,
          id: previous.id || timedEvent.id,
          _feedPresentationId: previous._feedPresentationId || timedEvent._feedPresentationId,
          _feedBoundaryId: previous._feedBoundaryId || timedEvent._feedBoundaryId,
          _feedBoundaryOrder: previous._feedBoundaryOrder ?? timedEvent._feedBoundaryOrder,
          _feedEventOrder: previous._feedEventOrder ?? timedEvent._feedEventOrder,
          _traceIdx: previous._traceIdx ?? timedEvent._traceIdx,
          _pollIdx: timedEvent._traceIdx ?? timedEvent._pollIdx ?? previous._pollIdx ?? previous._traceIdx,
          startTime: previous.startTime || previous.timestamp || timedEvent.startTime || timedEvent.timestamp,
          endTime: Math.max(
            Number(previous.endTime || previous.timestamp || 0),
            Number(timedEvent.endTime || timedEvent.timestamp || 0),
          ) || undefined,
          timestamp: Math.max(Number(previous.timestamp || 0), Number(timedEvent.timestamp || 0)),
          ...(!incomingOpen ? {
            isLive: false,
            isStreaming: false,
            isLiveTyping: false,
            isDelta: false,
            streamState: 'closed',
            status: ['running', 'working', 'pending', 'streaming', 'spawning', 'started'].includes(incomingStatus)
              ? 'completed'
              : timedEvent.status || previous.status,
          } : {}),
        };
      } else {
        task.traceLogs.push(timedEvent);
      }
    } else if (timedEvent?.type === 'file_preview') {
      const incomingId = String(timedEvent.id || timedEvent.traceId || '').trim();
      const incomingOwner = String(timedEvent.ownerTraceId || '').trim();
      const incomingPath = String(timedEvent.filepath || timedEvent.filename || '').replace(/\\/g, '/').toLowerCase();
      const incomingScope = String(timedEvent.turnId || timedEvent.runId || '').trim();
      let mergeIdx = -1;
      for (let index = task.traceLogs.length - 1; index >= 0; index--) {
        const existing = task.traceLogs[index];
        if (isFeedTurnBoundary(existing)) {
          if (incomingId || incomingOwner) continue;
          break;
        }
        if (existing?.type !== 'file_preview') continue;
        const existingScope = String(existing.turnId || existing.runId || '').trim();
        if (incomingScope && existingScope && incomingScope !== existingScope) continue;
        const existingId = String(existing.id || existing.traceId || '').trim();
        const existingOwner = String(existing.ownerTraceId || '').trim();
        const existingPath = String(existing.filepath || existing.filename || '').replace(/\\/g, '/').toLowerCase();
        const sameIdentity = Boolean(incomingId && existingId === incomingId);
        const sameOwnerPath = Boolean(
          incomingOwner &&
          existingOwner === incomingOwner &&
          ((!incomingPath && !existingPath) || (incomingPath && existingPath === incomingPath))
        );
        const samePath = Boolean(
          !incomingOwner &&
          !existingOwner &&
          incomingPath &&
          timedEvent.dedupe !== false &&
          existingPath === incomingPath &&
          existing.dedupe !== false
        );
        if (sameIdentity || sameOwnerPath || samePath) {
          mergeIdx = index;
          break;
        }
      }
      if (mergeIdx >= 0) {
        const previous = task.traceLogs[mergeIdx];
        task.traceLogs[mergeIdx] = {
          ...previous,
          ...timedEvent,
          id: previous.id || timedEvent.id,
          _feedPresentationId: previous._feedPresentationId || timedEvent._feedPresentationId,
          _feedBoundaryId: previous._feedBoundaryId || timedEvent._feedBoundaryId,
          _feedBoundaryOrder: previous._feedBoundaryOrder ?? timedEvent._feedBoundaryOrder,
          _feedEventOrder: previous._feedEventOrder ?? timedEvent._feedEventOrder,
          _traceIdx: previous._traceIdx ?? timedEvent._traceIdx,
          _pollIdx: timedEvent._traceIdx ?? timedEvent._pollIdx ?? previous._pollIdx ?? previous._traceIdx,
          startTime: previous.startTime || timedEvent.startTime || timedEvent.timestamp,
          endTime: Math.max(
            Number(previous.endTime || previous.timestamp || 0),
            Number(timedEvent.endTime || timedEvent.timestamp || 0),
          ),
          timestamp: Math.max(Number(previous.timestamp || 0), Number(timedEvent.timestamp || 0)),
        };
      } else {
        task.traceLogs.push(timedEvent);
      }
    } else if (timedEvent?.type === 'answer_cancel') {
      const answerId = String(timedEvent.answerId || '').trim();
      const replacementNoteId = String(timedEvent.replacementNoteId || '').trim();
      const incomingScope = String(timedEvent.turnId || timedEvent.runId || '').trim();
      const incomingOwner = timedEvent.subAgentChatId || timedEvent.subAgentId || timedEvent.subAgent || null;
      const replacementExists = Boolean(replacementNoteId && task.traceLogs.some(log =>
        log?.type === 'work_note' && log.noteId === replacementNoteId &&
        (log.subAgentChatId || log.subAgentId || log.subAgent || null) === incomingOwner &&
        (!incomingScope || String(log.turnId || log.runId || '').trim() === incomingScope)));
      for (let i = task.traceLogs.length - 1; i >= 0; i--) {
        const log = task.traceLogs[i];
        if (isFeedTurnBoundary(log)) {
          if (answerId) continue;
          break;
        }
        if (
          log?.type === 'answer' &&
          (log.subAgentChatId || log.subAgentId || log.subAgent || null) === incomingOwner &&
          (!incomingScope || !String(log.turnId || log.runId || '').trim() || String(log.turnId || log.runId || '').trim() === incomingScope) &&
          (
            (answerId && String(log.answerId || '') === answerId) ||
            (!answerId && (log.isStreaming || log.isLiveTyping || log.streamState === 'open'))
          )
        ) {
          if (replacementExists) {
            openThoughts.delete(task.traceLogs);
            task.traceLogs.splice(i, 1);
            continue;
          }
          if (replacementNoteId && String(log.text || '').trim()) {
            // Persist the same row transition that live clients observe. The
            // cancel delivery index becomes `_pollIdx`, so a reconnect that
            // already consumed the answer still receives this in-place update.
            task.traceLogs[i] = {
              ...log,
              type: 'work_note',
              noteId: replacementNoteId,
              isLive: false,
              isStreaming: false,
              isLiveTyping: false,
              isDelta: false,
              streamState: 'closed',
              status: 'completed',
              _answerTransitionPending: true,
              _streamingCancelled: true,
              _cancelTraceIdx: timedEvent._traceIdx,
              _cancelledAt: timedEvent.timestamp || timedEvent.endTime,
              _pollIdx: timedEvent._traceIdx ?? log._pollIdx ?? log._traceIdx,
            };
          } else {
            openThoughts.delete(task.traceLogs);
            task.traceLogs.splice(i, 1);
          }
          break;
        }
      }
      // Keep a durable transition event. Incremental clients that already
      // rendered the provisional answer use it to update that same row, while
      // a full reconnect sees the converted work note stored above.
      task.traceLogs.push(timedEvent);
    } else if (timedEvent?.type === 'answer') {
      const answerId = String(timedEvent.answerId || '').trim();
      const incomingIsStreaming =
        !isStreamFinalEvent(timedEvent) && (
          timedEvent.isStreaming === true ||
          timedEvent.isLiveTyping === true ||
          timedEvent.isDelta === true ||
          timedEvent.streamState === 'open'
        );
      let mergeIdx = -1;
      const incomingScope = String(timedEvent.turnId || timedEvent.runId || '').trim();
      for (let i = task.traceLogs.length - 1; i >= 0; i--) {
        const log = task.traceLogs[i];
        if (isFeedTurnBoundary(log)) {
          if (answerId) continue;
          break;
        }
        if (log?.type !== 'answer') continue;
        const existingScope = String(log.turnId || log.runId || '').trim();
        if (incomingScope && existingScope && incomingScope !== existingScope) continue;
        if (getFeedTraceWorkerScope(log) !== getFeedTraceWorkerScope(timedEvent)) continue;
        if (answerId && log.answerId && String(log.answerId) !== answerId) continue;
        const sameText = String(log.text || '').trim() === String(timedEvent.text || '').trim();
        if (
          (answerId && String(log.answerId || '') === answerId) ||
          (!incomingIsStreaming && (log.isStreaming || log.isLiveTyping || sameText))
        ) {
          mergeIdx = i;
          break;
        }
      }
      if (mergeIdx >= 0) {
        const previous = task.traceLogs[mergeIdx];
        task.traceLogs[mergeIdx] = {
          ...previous,
          ...timedEvent,
          text: mergeAnswerText(previous.text, timedEvent),
          _feedPresentationId: previous._feedPresentationId || timedEvent._feedPresentationId,
          _feedBoundaryId: previous._feedBoundaryId || timedEvent._feedBoundaryId,
          _feedBoundaryOrder: previous._feedBoundaryOrder ?? timedEvent._feedBoundaryOrder,
          _feedEventOrder: previous._feedEventOrder ?? timedEvent._feedEventOrder,
          // The answer is one presentation row for its whole cumulative
          // stream. Preserve its first timeline position and separately carry
          // the newest delivery cursor used by incremental polling.
          _traceIdx: previous._traceIdx ?? timedEvent._traceIdx,
          _pollIdx: timedEvent._traceIdx ?? timedEvent._pollIdx ?? previous._pollIdx ?? previous._traceIdx,
          startTime: previous.startTime || timedEvent.startTime || timedEvent.timestamp,
          endTime: Math.max(
            Number(previous.endTime || previous.timestamp || 0),
            Number(timedEvent.endTime || timedEvent.timestamp || 0),
          ),
          timestamp: Math.max(
            Number(previous.timestamp || 0),
            Number(timedEvent.timestamp || 0),
          ),
          isStreaming: incomingIsStreaming,
          isLiveTyping: incomingIsStreaming,
          isLive: incomingIsStreaming ? timedEvent.isLive : false,
          isDelta: incomingIsStreaming ? timedEvent.isDelta : false,
          streamState: incomingIsStreaming ? 'open' : 'closed',
          wasStreaming: Boolean(
            previous.wasStreaming ||
            previous.isStreaming ||
            previous.isLiveTyping ||
            timedEvent.wasStreaming ||
            incomingIsStreaming
          ),
        };
      } else {
        task.traceLogs.push({
          ...timedEvent,
          isStreaming: incomingIsStreaming,
          isLiveTyping: incomingIsStreaming,
          isLive: incomingIsStreaming ? timedEvent.isLive : false,
          isDelta: incomingIsStreaming ? timedEvent.isDelta : false,
          streamState: incomingIsStreaming ? 'open' : 'closed',
        });
      }
    } else if (timedEvent?.type === 'work_note_cancel') {
      const noteId = timedEvent.noteId || null;
      const subAgent = timedEvent.subAgent || null;
      const subAgentIdentity = timedEvent.subAgentChatId || timedEvent.subAgentId || subAgent;
      const incomingScope = String(timedEvent.turnId || timedEvent.runId || '').trim();
      for (let i = task.traceLogs.length - 1; i >= 0; i--) {
        const log = task.traceLogs[i];
        if (isFeedTurnBoundary(log)) {
          const boundaryScope = String(log.turnId || log.runId || '').trim();
          // Provider-local note IDs may restart on a later query. Cross a
          // visible boundary only when this cancellation explicitly owns an
          // older, different turn; an unscoped ID is never enough authority.
          if (noteId && incomingScope && boundaryScope && incomingScope !== boundaryScope) continue;
          break;
        }
        if (
          log?.type === 'work_note' &&
          (!incomingScope || !String(log.turnId || log.runId || '').trim() || String(log.turnId || log.runId || '').trim() === incomingScope) &&
          (log.subAgentChatId || log.subAgentId || log.subAgent || null) === subAgentIdentity &&
          (!noteId || log.noteId === noteId)
        ) {
          const existingTraceIdx = Number(log._traceIdx);
          const cancellationTraceIdx = Number(timedEvent._traceIdx);
          if (
            Number.isFinite(existingTraceIdx) &&
            Number.isFinite(cancellationTraceIdx) &&
            cancellationTraceIdx < existingTraceIdx
          ) break;
          // Cancellation events address a live placeholder, not a durable
          // note that has already replaced it.
          if (!isOpenPersistedWorkNote(log)) {
            if (noteId && log.noteId === noteId) break;
            continue;
          }
          task.traceLogs[i] = {
            ...log,
            _streamingCancelled: true,
            _cancelTraceIdx: timedEvent._traceIdx,
            _cancelledAt: timedEvent.timestamp,
            _pollIdx: timedEvent._traceIdx ?? log._pollIdx ?? log._traceIdx,
          };
          break;
        }
      }
    } else if (timedEvent?.type === 'work_note') {
      const noteText = String(timedEvent.text || '');
      if (!noteText.trim()) return;
      const normalizedNoteText = noteText.replace(/\s+/g, ' ').trim();
      const noteId = timedEvent.noteId || null;
      const subAgent = timedEvent.subAgent || null;
      const subAgentIdentity = timedEvent.subAgentChatId || timedEvent.subAgentId || subAgent;
      const incomingScope = String(timedEvent.turnId || timedEvent.runId || '').trim();
      // Provider adapters commonly emit a complete one-shot work note without
      // any stream flags. Treat only an explicitly open note as provisional.
      const incomingIsFinal = !isOpenPersistedWorkNote(timedEvent);
      let mergeIdx = -1;
      let ignoreCancelledUpdate = false;
      let crossedPhaseBoundary = false;
      for (let i = task.traceLogs.length - 1; i >= 0; i--) {
        const log = task.traceLogs[i];
        if (isFeedTurnBoundary(log)) {
          const boundaryScope = String(log.turnId || log.runId || '').trim();
          if (noteId && incomingScope && boundaryScope && incomingScope !== boundaryScope) {
            crossedPhaseBoundary = true;
            continue;
          }
          break;
        }
        if (WORK_NOTE_PHASE_BOUNDARY_TYPES.has(String(log?.type || ''))) {
          crossedPhaseBoundary = true;
          continue;
        }
        if (
          log?.type !== 'work_note' ||
          (incomingScope && String(log.turnId || log.runId || '').trim() && String(log.turnId || log.runId || '').trim() !== incomingScope) ||
          (log.subAgentChatId || log.subAgentId || log.subAgent || null) !== subAgentIdentity
        ) continue;
        const sameNote = Boolean(noteId && log.noteId && log.noteId === noteId);
        if (sameNote && log._streamingCancelled && !incomingIsFinal) {
          ignoreCancelledUpdate = true;
          break;
        }
        // Fast path: skip whitespace-normalizing long notes when noteId already matches.
        if (sameNote) {
          mergeIdx = i;
          break;
        }
        const sameText = String(log.text || '').replace(/\s+/g, ' ').trim() === normalizedNoteText;
        // A cancellation may be immediately followed by the permanent form of
        // the same streamed note. Do not reuse an older cancelled row after an
        // action or a later phase has already started.
        const cancellationTraceIdx = Number(log._cancelTraceIdx);
        const incomingTraceIdx = Number(timedEvent._traceIdx);
        const cancelledAt = Number(log._cancelledAt || log.endTime || log.timestamp || 0);
        const incomingAt = Number(timedEvent.startTime || timedEvent.timestamp || 0);
        const orderedCancellation =
          !Number.isFinite(cancellationTraceIdx) ||
          !Number.isFinite(incomingTraceIdx) ||
          incomingTraceIdx >= cancellationTraceIdx;
        const closeInTime = !cancelledAt || !incomingAt || Math.abs(incomingAt - cancelledAt) <= 15_000;
        const isCancelledPlaceholder = Boolean(
          log._streamingCancelled &&
          incomingIsFinal &&
          !crossedPhaseBoundary &&
          i === task.traceLogs.length - 1 &&
          orderedCancellation &&
          closeInTime
        );
        const canMergeIdlessStream = Boolean(
          !crossedPhaseBoundary &&
          (!noteId || !log.noteId) &&
          isOpenPersistedWorkNote(log)
        );
        const canFinalizeAdjacentText = Boolean(
          !crossedPhaseBoundary &&
          sameText &&
          incomingIsFinal &&
          isOpenPersistedWorkNote(log)
        );
        const isAdjacentExactDuplicate = Boolean(
          !crossedPhaseBoundary &&
          sameText &&
          i === task.traceLogs.length - 1 &&
          closeInTime
        );
        // Two adapters can publish the same note under different local IDs
        // during a live->durable hand-off. Exact adjacent same-owner text in
        // one query is one lifecycle; a repeat after any action/phase boundary
        // remains a separate, intentional note.
        if (
          sameNote ||
          canFinalizeAdjacentText ||
          canMergeIdlessStream ||
          isCancelledPlaceholder ||
          isAdjacentExactDuplicate
        ) {
          mergeIdx = i;
          break;
        }
        if (sameText) break;
      }
      if (ignoreCancelledUpdate) return;
      if (mergeIdx >= 0) {
        const previous = task.traceLogs[mergeIdx];
        task.traceLogs[mergeIdx] = {
          ...previous,
          ...timedEvent,
          text: mergeVisibleNarrativeText(
            previous.text,
            noteText,
            timedEvent.isDelta === true,
          ),
          _feedPresentationId: previous._feedPresentationId || timedEvent._feedPresentationId,
          _feedBoundaryId: previous._feedBoundaryId || timedEvent._feedBoundaryId,
          _feedBoundaryOrder: previous._feedBoundaryOrder ?? timedEvent._feedBoundaryOrder,
          _feedEventOrder: previous._feedEventOrder ?? timedEvent._feedEventOrder,
          noteId: noteId || previous.noteId || null,
          subAgent: subAgent ?? previous.subAgent ?? null,
          // Keep the row's original timeline identity/position, but retain
          // the newest delivery cursor so incremental polling still emits an
          // in-place update that reused this persisted row.
          _traceIdx: previous._traceIdx ?? timedEvent._traceIdx,
          _pollIdx: timedEvent._traceIdx ?? previous._pollIdx ?? previous._traceIdx,
          startTime: previous.startTime || timedEvent.startTime || timedEvent.timestamp,
          endTime: Math.max(
            Number(previous.endTime || previous.timestamp || 0),
            Number(timedEvent.endTime || timedEvent.timestamp || 0),
          ),
          timestamp: Math.max(
            Number(previous.timestamp || 0),
            Number(timedEvent.timestamp || 0),
          ),
          ...(incomingIsFinal ? {
            isLive: false,
            isStreaming: false,
            isLiveTyping: false,
            isDelta: false,
            streamState: 'closed',
            status: ['running', 'working', 'pending', 'streaming', 'spawning', 'started'].includes(
              String(timedEvent.status || previous.status || '').trim().toLowerCase()
            ) ? 'completed' : timedEvent.status || previous.status,
          } : {}),
          _streamingCancelled: undefined,
          _cancelTraceIdx: undefined,
          _cancelledAt: undefined,
          _answerTransitionPending: undefined,
        };
      } else {
        task.traceLogs.push({
          ...timedEvent,
          text: noteText,
          noteId,
          subAgent,
          ...(incomingIsFinal ? {
            isLive: false,
            isStreaming: false,
            isLiveTyping: false,
            isDelta: false,
            streamState: 'closed',
            status: ['running', 'working', 'pending', 'streaming', 'spawning', 'started'].includes(
              String(timedEvent.status || '').trim().toLowerCase()
            ) ? 'completed' : timedEvent.status,
          } : {}),
        });
      }
    } else if (timedEvent?.type === 'console_output') {
      const streamId = String(timedEvent.streamId || '').trim();
      const ownerTraceId = String(timedEvent.ownerTraceId || '').trim();
      const terminalTaskId = String(timedEvent.taskId || timedEvent.backgroundTaskId || '').trim();
      const incomingScope = String(timedEvent.turnId || timedEvent.runId || '').trim();
      let mergeIdx = -1;

      for (let i = task.traceLogs.length - 1; i >= 0; i--) {
        const log = task.traceLogs[i];
        if (isFeedTurnBoundary(log)) {
          if (streamId || ownerTraceId || terminalTaskId) continue;
          break;
        }
        if (log?.type !== 'console_output') continue;
        const existingScope = String(log.turnId || log.runId || '').trim();
        if (incomingScope && existingScope && incomingScope !== existingScope) continue;
        const sameCommand = String(log.command || '').trim() === String(timedEvent.command || '').trim();
        const existingStreamId = String(log.streamId || '').trim();
        const existingTaskId = String(log.taskId || log.backgroundTaskId || '').trim();
        const sameStream = streamId && existingStreamId === streamId && sameCommand;
        const hasConflictingStream = Boolean(streamId && existingStreamId && streamId !== existingStreamId);
        const hasConflictingTask = Boolean(
          terminalTaskId && existingTaskId && terminalTaskId !== existingTaskId,
        );
        const sameOwner = ownerTraceId
          && String(log.ownerTraceId || '') === ownerTraceId
          && sameCommand
          // One batched workspace action can own several parallel processes,
          // including intentionally repeated commands. Exact stream/task IDs
          // outrank the shared action owner and must remain separate rows.
          && !hasConflictingStream
          && !hasConflictingTask;
        const sameTask = terminalTaskId
          && existingTaskId === terminalTaskId
          && sameCommand;
        if (sameStream || sameOwner || sameTask) {
          mergeIdx = i;
          break;
        }
      }

      if (mergeIdx >= 0) {
        const previous = task.traceLogs[mergeIdx];
        task.traceLogs[mergeIdx] = mergePersistedConsoleTrace(previous, timedEvent);
      } else {
        task.traceLogs.push(timedEvent);
      }
    } else {
      task.traceLogs.push(timedEvent);
    }
    task.lastUpdatedAt = now;
    
    // Text/console chunks already update their own lifecycle row above. They
    // cannot introduce an action, plan, or usage duplicate, so do not rebuild
    // every historical action index on the next save. Reconcile when the
    // relevant rows change. Retention still runs on every append.
    const eventType = String(timedEvent?.type || '');
    trimTask(task, false, PERSISTED_ACTION_TRACE_TYPES.has(eventType) ||
      eventType === 'task_plan' || eventType === 'context_usage' || eventType === 'model_usage');
    
    scheduleDiskWrite(chatId);
  },

  /**
   * Mark a task as completed with the final answer.
   */
  async completeTask(chatId: string, finalAnswer: string, success: boolean, statusOverride?: 'completed' | 'failed' | 'stopped', expectedRunId?: string): Promise<void> {
    const task = taskCache.get(chatId);
    if (!task) return;
    if (expectedRunId && task.runId !== expectedRunId) return;
    // The first terminal outcome owns this run. Late cleanup/cancellation
    // cannot rewrite a completed response (or turn a stopped run into success).
    if (task.status !== 'running') return;

    task.status = statusOverride || (success ? 'completed' : 'failed');
    task.finalAnswer = finalAnswer;
    task.completedAt = Date.now();
    task.lastUpdatedAt = task.completedAt;
    task.traceLogs = settleOrphanedLiveTraces(task.traceLogs, task.completedAt, task.status !== 'completed');
    trimTask(task);
    
    // Cancel any pending debounced write and flush immediately
    const timer = writeTimers.get(chatId);
    if (timer) {
      clearTimeout(timer);
      writeTimers.delete(chatId);
    }
    
    await flushToDisk(chatId);
    console.log(`[TaskStore] ✅ Task ${task.taskId} completed (${task.status}) for chat ${chatId.substring(0, 8)}...`);
  },

  /**
   * Mark a task as stopped by user.
   */
  async stopTask(chatId: string, finalAnswer = 'Stopped by user.', expectedRunId?: string): Promise<void> {
    const task = taskCache.get(chatId);
    if (!task || task.status !== 'running') return;
    if (expectedRunId && task.runId !== expectedRunId) return;
    
    task.status = 'stopped';
    task.finalAnswer = finalAnswer;
    task.completedAt = Date.now();
    task.lastUpdatedAt = task.completedAt;
    task.traceLogs = settleOrphanedLiveTraces(task.traceLogs, task.completedAt);
    trimTask(task);
    
    const timer = writeTimers.get(chatId);
    if (timer) {
      clearTimeout(timer);
      writeTimers.delete(chatId);
    }
    
    await flushToDisk(chatId);
    console.log(`[TaskStore] 🛑 Task stopped for chat ${chatId.substring(0, 8)}...`);
  },

  /**
   * Get the current task state for a chat.
   * Checks in-memory cache first, then disk.
   */
  async getTask(chatId: string): Promise<PersistedTask | null> {
    const cached = taskCache.get(chatId);
    if (cached) return cached;

    // Several renderer subscriptions can recover the same cold chat at once.
    // Share its disk read and trace normalization until the load settles.
    const pendingRead = taskReads.get(chatId);
    if (pendingRead) return pendingRead;
    const read = readPersistedTask(chatId).finally(() => taskReads.delete(chatId));
    taskReads.set(chatId, read);
    return read;
  },

  /**
   * Check if a chat has an actively running task.
   */
  isRunning(chatId: string): boolean {
    const task = taskCache.get(chatId);
    return task?.status === 'running';
  },

  /**
   * Poll-compatible persisted task state.
   */
  async getPollState(chatId: string, afterIndex: number = -1): Promise<{
    status: PersistedTask['status'] | 'idle';
    traces: any[];
    totalTraces: number;
    maxIndex: number;
    finalAnswer: string;
    runId?: string;
    startedAt?: number;
    completedAt?: number;
    error?: string;
    terminalTurnId?: string;
  }> {
    // Recover this chat directly. Waiting for a workspace-wide archive scan
    // held every reopened chat behind unrelated files and slow disk reads.
    const task = await this.getTask(chatId);
    if (!task) {
      return { status: 'idle', traces: [], totalTraces: 0, maxIndex: -1, finalAnswer: '' };
    }

    const persistedTraces = task.traceLogs || [];
    const header = pollHeaders.get(persistedTraces);
    const terminalTurnId = header?.terminalTurnId ?? String(
      persistedTraces.findLast(trace =>
        trace?.mainTurnTerminal === true && String(trace?.turnId || '').trim()
      )?.turnId || '',
    ).trim();
    const recoveredBoundary = header?.recoveredBoundary ?? (
      !persistedTraces.some(trace => trace?.type === 'user_action') && Boolean(String(task.prompt || '').trim())
    );
    const offset = recoveredBoundary ? 1 : 0;
    const traces: any[] = [];
    let maxIndex = header?.maxIndex ?? -1;

    if (recoveredBoundary && afterIndex < 0) {
      // The opening request belongs to the original run even if the oldest
      // retained event is from a later steering turn.
      const recoveredTurnId = String(
        task.runId || persistedTraces.find(trace => String(trace?.turnId || '').trim())?.turnId || '',
      ).trim();
      traces.push({
        id: `user-turn-${ task.runId || task.taskId }`,
        type: 'user_action',
        text: String(task.prompt || '').trim(),
        source: 'human',
        ownerChatId: chatId,
        ...(task.runId ? { runId: task.runId } : {}),
        ...(recoveredTurnId ? { turnId: recoveredTurnId } : {}),
        timestamp: task.startedAt || task.completedAt || task.lastUpdatedAt,
        startTime: task.startedAt,
        endTime: task.startedAt,
        _traceIdx: -1,
        _recoveredExactText: true,
      });
    }
    // Persisted rows retain their original positions when updated. Only a
    // known maximum cursor can skip the scan, not the last row's cursor.
    if (!header || afterIndex < 0 || afterIndex < maxIndex) {
      const fallbackTimestamp = task.completedAt || task.lastUpdatedAt || task.startedAt;
      for (let index = 0; index < persistedTraces.length; index++) {
        const trace = persistedTraces[index];
        const traceObj = trace && typeof trace === 'object' ? trace : { value: trace };
        const traceIndex = Number.isFinite(traceObj._pollIdx)
          ? traceObj._pollIdx
          : Number.isFinite(traceObj._traceIdx) ? traceObj._traceIdx : index + offset;
        if (traceIndex > maxIndex) maxIndex = traceIndex;
        if (afterIndex >= 0 && traceIndex <= afterIndex) continue;
        if (!isUserVisibleTrace(traceObj)) continue;
        const indexedTrace = traceObj._traceIdx !== undefined && traceObj._traceIdx !== null
          ? traceObj
          : { ...traceObj, _traceIdx: traceIndex };
        traces.push(indexedTrace.timestamp ? indexedTrace : { ...indexedTrace, timestamp: fallbackTimestamp });
      }
      if (!header) pollHeaders.set(persistedTraces, { terminalTurnId, recoveredBoundary, maxIndex });
    }

    return {
      status: task.status,
      traces,
      totalTraces: persistedTraces.length + offset,
      maxIndex,
      finalAnswer: task.finalAnswer,
      runId: task.runId,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
      error: task.status === 'failed' ? task.finalAnswer : undefined,
      ...(terminalTurnId ? { terminalTurnId } : {}),
    };
  },

  /**
   * Lightweight diagnostics for health endpoints.
   */
  getCacheStatus(): {
    cachedTasks: number;
    pendingWrites: number;
    runningTasks: number;
    completedTasks: number;
  } {
    let runningTasks = 0;
    let completedTasks = 0;
    for (const task of taskCache.values()) {
      if (task.status === 'running') runningTasks++;
      else completedTasks++;
    }
    return {
      cachedTasks: taskCache.size,
      pendingWrites: writeTimers.size + writeChains.size + pendingWriteTasks.size,
      runningTasks,
      completedTasks,
    };
  },

  /**
   * Clean up completed/old task files (call periodically).
   */
  async cleanup(maxAgeMs: number = 24 * 60 * 60 * 1000): Promise<void> {
    if (store.cleaning) return;
    store.cleaning = true;
    try {
      await store.recovery;
      await ensureDir();
      const files = await fs.readdir(TASKS_DIR);
      const cutoff = Date.now() - maxAgeMs;
      
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        try {
          const taskPath = resolveUnder(TASKS_DIR, file);
          const data = await readForMaintenance(taskPath, cutoff);
          if (!data?.chatId) continue;
          const chatId = data.chatId;
          const primary = getTaskPath(chatId);
          if (taskPath !== primary && taskPath !== getLegacyTaskPath(chatId)) continue;
          if (data.status === 'running') {
            if (data.startedAt >= TASK_STORE_PROCESS_STARTED_AT) continue;
            if (taskPath !== primary && await fs.pathExists(primary)) continue;
            if (taskCache.has(chatId) || !canExpire(chatId, data)) continue;
            interruptTask(data);
            trimTask(data, true);
            rememberTask(chatId, data);
            await flushToDisk(chatId);
          }
          const lastUpdated = data.completedAt || data.lastUpdatedAt || data.startedAt || 0;
          if (lastUpdated >= cutoff || !canExpire(chatId, data)) continue;
          // A live start can arrive during any filesystem await. Never cancel a
          // newer chat's writer or evict it when an older file is removed.
          await fs.unlink(`${taskPath}.backup`).catch(() => {});
          if (!canExpire(chatId, data)) continue;
          await fs.unlink(taskPath);
          store.damaged.delete(taskPath);
          if (taskPath === primary && canExpire(chatId, data)) taskCache.delete(chatId);
        } catch { /* silent */ }
      }
    } catch { /* silent */ }
    finally { store.cleaning = false; }
  },

  /**
   * Clear the in-memory cache entry for a chat (after client has retrieved results).
   */
  clearCache(chatId: string): void {
    taskCache.delete(chatId);
    const timer = writeTimers.get(chatId);
    if (timer) {
      clearTimeout(timer);
      writeTimers.delete(chatId);
    }
    pendingWriteTasks.delete(chatId);
  },
};
