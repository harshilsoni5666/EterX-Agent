import { setRuntimePlanMode } from './plan-mode';
import { setRuntimeSwarmMode } from './swarm-mode';
import { requestManualCompaction, isManualCompactionActive, getManualCompactionJob, getDirectCompactionRun, type ManualCompactionResult } from './manual-compaction';
import { compactSavedWorkingContext, recoverCheckpointMeasurement, type ManualCompactionFallback } from './working-context-checkpoint';
import { loadChatById, loadConversationScope } from '../chat-store';
import { hasCustomTurn, isRewinding } from './rewind-activity';
import { openPinnedChatInstructions, pinnedInstructionUsage } from '../chat-instructions.server';
import { settleScheduledTaskRun } from '../scheduled-task-store';
import { compactContextAtBoundary } from './resilience/context-compaction';
import { GoogleGenAI } from '@google/genai';
import { isPastedText, pastedTextManifest } from '../pasted-text';
import { randomUUID } from 'crypto';
import { AgentOrchestrator } from './orchestrator';
import { apiKeyPool, type KeyLease } from './api-key-pool';
import { taskStore } from './task-store';
import { taskPlanTraceIdentity } from '../task-plan-trace';
import { getAskUserStatus, isPendingAskUser } from '../ask-user';
import { writeRuntimeTrace } from './runtime-trace';
import { getMainAgentModelConfig, type MainAgentMode, type MainAgentProvider } from './model-routing';
import { MODEL_PROVIDER_MODE, isModelProvider, modelEntryKey, parseModelEntryKey } from './model-selector-store';
import { buildScopedRuntimeSettings, getScopedRuntimeApiKey, type ScopedRuntimeSettings } from './runtime-api-keys';
import { flushLedgerForChat } from './memory/conversation-ledger';
import { globalToolRegistry } from './tools/registry';
import { observeUserProxy, startUserProxyRuntime, stopUserProxyRuntime, pauseUserProxyRuntime, resumeUserProxyRuntime, setUserProxyIntervention, setUserProxyModel, getUserProxyManagerSnapshot, deliverUserProxyManagerDirective, type ProxyInterventionLevel, type ProxyManagerDirective } from './autonomy/user-proxy-runtime';
import { cancelPendingProxyTasks, claimDormantProxyDirectives, claimNextProxyTask, completeProxyTask, enqueueProxyTasks, getPendingProxyTaskCount, initializeProxyControl, readProxyControl, saveDormantProxyDirective, settleProxyTask, updateProxyControl, type ProxyControlSettings, type ProxyTaskInput } from './autonomy/proxy-control-plane';
import { agentMessageBus, cancelAgent, cancelAllSubAgents, clearCancelState, clearPendingResults, globalSubAgentSpawner } from './roles/sub_agent';
import { interAgentMailbox } from './roles/inter_agent_comm';
import { normalizeAttachmentMime } from './attachment-pipeline';
import { normalizeStreamTimestamp } from '../streaming-lifecycle';
import { getEterxWorkspaceDir } from './storage-paths';
import { delegationTelemetryFromTrace } from './delegation-evidence';
import { filterLiveUserVisibleTraces, isLiveUserVisibleTrace } from './trace-visibility';
import { registerSnoozableThreadRun, waitForThreadResume } from './thread-snooze';
import { notifyDesktopWork } from './desktop-runtime-events';
import { areLikelySameFeedActionLifecycle, createStoppedRunTrace, getFeedActionSingletonIdentity, getFeedTraceWorkerScope, haveConflictingFeedActionInvocations, isFeedTraceExplicitlySettled, isFeedTraceOpen, isFeedTurnBoundary } from '../chat-feed-lifecycle';
import { getContextFabricForChat } from './context-fabric';
import { formatUnknownError } from './error-format';
import { contextMeasurementTime, contextPayloadSuperseded, contextUsageScopeKey, isPendingContextCompaction, isTerminalContextCompaction } from '../context-usage-snapshot';
import { getCodingMode } from '../code/coding-modes';
import { sameUserAdmission, normalizeAdmissionId } from '../steering-delivery';
import { normalizeChatPermissionMode, type ChatPermissionMode } from '../chat-permissions';
import { runWithToolApprovals } from './tool-approval-runtime';
import { beginTelemetryTurn, recordTelemetry, updateTelemetryTurn } from '../telemetry/runtime';
import { trimTraceRowsWithBoundary } from '../trace-retention';
import {
  followUpQueueStore,
  normalizeQueueLanePositions,
  orderQueuedFollowUps,
  type PersistedQueueHold,
  type QueueLane,
} from './follow-up-queue-store';

// Ensure tools are bootstrapped
import './tools/index';

/**
 * AgentRegistry — Per-Chat Agent Execution with Full Independence
 * 
 * This is the core of agent independence. Every chat gets its own:
 * - Dedicated API key (via APIKeyPool lease)
 * - Independent execution thread (fire-and-forget Promise)
 * - In-memory trace buffer (for UI polling/reconnection)
 * - Per-chat cancel flag (stopping one chat doesn't affect others)
 * - Per-chat status tracking
 * 
 * The UI is completely decoupled:
 * - POST /api/agent/start → fires agent, returns immediately
 * - GET /api/agent/poll → reads from the trace buffer
 * - POST /api/agent/stop → sets per-chat cancel flag
 * 
 * Even if the browser closes, the agent keeps running on the server.
 * When the browser reopens, it polls and gets all buffered traces.
 */

interface TraceEvent {
  index: number;        // Sequential index for incremental polling
  timestamp: number;
  data: any;            // The raw trace event
}

interface SteeringMessage {
  id: string;
  text: string;
  createdAt: number;
  liveDispatched?: boolean;
  updatedAt?: number;
  metadata?: Record<string, any>;
}

export type ExecutionPhase =
  | 'preparing'
  | 'starting'
  | 'running'
  | 'steering'
  | 'waiting_input'
  | 'waiting_background'
  | 'stopping'
  | 'settling'
  | 'idle';

export type LiveSteerResult = 'accepted' | 'declined';
export type LiveSteerStatus = 'pending' | 'accepted' | 'completed' | 'declined' | 'cancelled';
export type LiveSteerHandler = (message: {
  id: string;
  text: string;
  createdAt: number;
  beginDelivery?: () => boolean;
  metadata?: Record<string, any>;
}) => Promise<LiveSteerResult> | LiveSteerResult;
export type LiveInterruptHandler = () => Promise<void> | void;
export type SteerWakeHandler = () => void;

interface AgentExecution {
  chatId: string;
  /** Stable client/server run identity. Prevents an old poll response from being applied to a newer run. */
  runId: string;
  /** Visible query boundary currently receiving events inside this long-lived run. */
  activeTurnId: string;
  /** Each worker conversation has an independent visible query boundary. */
  activeAuxiliaryTurnIds: Map<string, string>;
  prompt: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  /** Fine-grained lifecycle phase surfaced additively to poll/status clients. */
  phase: ExecutionPhase;
  waitingReason?: string;
  startedAt: number;
  completedAt?: number;
  traceBuffer: TraceEvent[];   // In-memory circular buffer
  traceCounter: number;        // Monotonic counter — NEVER resets, survives buffer trimming
  /** Locks tool children/results to the turn where their owning action began. */
  traceOwnerTurns: Map<string, string>;
  /** Same lifecycle lock projected inside each worker conversation. */
  traceOwnerAuxiliaryTurns: Map<string, string>;
  /** O(1) lookup indices for hot mutable trace updates (avoids linear scans over traceBuffer). */
  traceStreamIndex: Map<string, TraceEvent>;
  traceErrorIndex: Map<string, TraceEvent>;
  traceCompactionIndex: Map<string, TraceEvent>;
  traceUsageIndex: Map<string, TraceEvent>;
  traceProgressIndex: Map<string, TraceEvent>;
  tracePlanIndex: Map<string, TraceEvent>;
  traceActionIndex: Map<string, TraceEvent>;
  traceFilePreviewIndex: Map<string, TraceEvent>;
  finalAnswer: string;
  error?: string;
  cancelled: boolean;          // Per-chat cancel flag
  abortController: AbortController; // Per-run cancellation; later runs cannot reset it
  settled: boolean;            // Persistence and resource cleanup have finished
  settledWaiters: Set<() => void>;
  telemetrySessionActive?: () => boolean;
  promise: Promise<void>;      // The running execution
  keyLeaseId: string;          // API key lease identifier
  steeringQueue: SteeringMessage[]; // Live steering messages from user mid-run
  /** IDs accepted by this run, including messages already drained/applied. */
  acceptedSteeringIds: Set<string>;
  /** Live mid-turn steering channel wired by native providers (Claude Code, Antigravity, Cursor). */
  liveSteerHandler?: LiveSteerHandler;
  /** Zero-latency abort/wake channel for HTTP SSE API loops (Codex, OpenAI, Anthropic, Mistral, Gemini). */
  steerWakeHandler?: SteerWakeHandler;
  liveInterruptHandler?: LiveInterruptHandler;
  steerAbortController?: AbortController;
  steerReceipts: Map<string, LiveSteerStatus>;
  inFlightSteerIds: Set<string>;
  mode: MainAgentMode;
  // === EXECUTION METRICS (new) ===
  toolCallCount: number;       // Total tool calls in this execution
  effectiveModel: string;      // Actual model used (may differ from mode due to smart routing)
  complexity: string;          // Task complexity classification
  peakMemoryMB: number;        // Peak memory usage during execution
  lastMemorySampleAt: number;
  retentionCompacted?: boolean;
  orchestratorProjectId?: string;
  launchSpec: {
    history: any[];
    mode: MainAgentMode;
    userId: string;
    pinnedContext: any;
    mediaAttachments: any[];
    userName: string;
    runtimeSettings?: ScopedRuntimeSettings | null;
  };
}

const QUERY_OWNED_ACTION_TYPES = new Set([
  'command', 'tool_call', 'exploration', 'file_edit', 'browser',
  'communication', 'sub_agent_action', 'task_plan',
]);

/**
 * Provider adapters do not agree on one lifecycle ID field. Normalize every
 * supported correlation field so starts, progress snapshots, previews, and
 * settlements all resolve to the immutable query that created the action.
 */
function actionCorrelationContent(trace: any): string {
  const normalize = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const tool = normalize(trace?.tool || trace?.toolName || trace?.name);
  const operation = [
    trace?.command,
    trace?.filepath || trace?.filename,
    trace?.query || trace?.searchQuery,
  ].map(normalize).filter(Boolean);
  return (operation.length > 0
    ? [tool, ...operation]
    : [tool, normalize(trace?.secondary)])
    .filter(Boolean)
    .join('|')
    .slice(0, 640);
}

/** IDs that identify exactly one action lifecycle. */
function actionStrongOwnerKeys(trace: any, fallbackTurnId = '', overrideTurnId?: string): string[] {
  const singletonIdentity = getFeedActionSingletonIdentity(trace);
  const singletonTurnId = String(overrideTurnId ?? (trace?.turnId || fallbackTurnId) ?? '').trim();
  const keys: string[] = [];
  const addKey = (kind: string, value: unknown) => {
    const identity = String(value ?? '').trim();
    if (!identity) return;
    const key = `${ kind }:${ identity }`;
    if (!keys.includes(key)) keys.push(key);
  };
  addKey('origin', trace?._originTraceIdx);
  // A decomposer is a singleton only inside one visible query. Scoping this
  // key prevents a still-open plan from the previous guidance phase from
  // claiming the next query's real decomposer lifecycle.
  addKey('singleton', singletonIdentity && singletonTurnId ? `${ singletonTurnId }:${ singletonIdentity }` : '');
  addKey('trace', trace?.ownerTraceId);
  addKey('trace', trace?.traceId);
  addKey('tool', trace?.toolCallId);
  addKey('response', trace?.responseKey);
  addKey('event', trace?.id);
  return keys;
}

/**
 * streamId/taskId identify a transport or background process, not necessarily
 * one UI action. Scope them by the real command/tool/file content so two calls
 * sharing a process cannot replace one another or steal query ownership.
 */
function actionTransportOwnerKeys(trace: any): string[] {
  if (!trace?.streamId && !trace?.taskId && !trace?.backgroundTaskId) return [];
  const content = actionCorrelationContent(trace);
  if (!content) return [];
  const keys: string[] = [];
  const addKey = (kind: string, value: unknown) => {
    const identity = String(value ?? '').trim();
    if (!identity) return;
    const key = `${ kind }:${ identity }:${ content }`;
    if (!keys.includes(key)) keys.push(key);
  };
  addKey('stream', trace?.streamId);
  addKey('task', trace?.taskId || trace?.backgroundTaskId);
  return keys;
}

function actionOwnerKeys(trace: any, fallbackTurnId = '', overrideTurnId?: string): string[] {
  const keys = actionStrongOwnerKeys(trace, fallbackTurnId, overrideTurnId);
  const transportKeys = actionTransportOwnerKeys(trace);
  for (let i = 0; i < transportKeys.length; i += 1) {
    const key = transportKeys[i];
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

function hasSharedActionOwnerKey(incomingKeySet: Set<string>, existing: any, turnId: string): boolean {
  if (incomingKeySet.size === 0 || !existing) return false;
  if (
    existing._originTraceIdx === undefined
    && !existing.ownerTraceId
    && !existing.traceId
    && !existing.toolCallId
    && !existing.responseKey
    && !existing.id
    && !existing.streamId
    && !existing.taskId
    && !existing.backgroundTaskId
    && !getFeedActionSingletonIdentity(existing)
  ) {
    return false;
  }
  const strongKeys = actionStrongOwnerKeys(existing, turnId, turnId);
  for (let i = 0; i < strongKeys.length; i += 1) {
    if (incomingKeySet.has(strongKeys[i])) return true;
  }
  const transportKeys = actionTransportOwnerKeys(existing);
  for (let i = 0; i < transportKeys.length; i += 1) {
    if (incomingKeySet.has(transportKeys[i])) return true;
  }
  return false;
}

interface QueuedUserFollowUp {
  id: string;
  runId: string;
  chatId: string;
  prompt: string;
  mediaAttachments: any[];
  createdAt: number;
  lane?: QueueLane;
  queuePosition?: number;
  steerWhenReadyRunId?: string;
  permissionMode?: ChatPermissionMode;
  steeringMessages?: Array<{ id: string; text: string; attachments?: any[]; createdAt?: number }>;
  runtimeOverride?: {
    mode: MainAgentMode;
    selectedModelProvider: string;
    selectedModelName: string;
    thinkingLevel?: string;
    modelThinkingCapability?: any;
    modelWireCapabilities?: string[];
    runtimeSettings?: ScopedRuntimeSettings;
  };
}

const queueSnapshots = new WeakMap<QueuedUserFollowUp[], {
  order: QueuedUserFollowUp[];
  items: QueuedUserFollowUpSummary[];
}>();

export interface QueuedUserFollowUpSummary {
  id: string;
  runId: string;
  chatId: string;
  text: string;
  createdAt: number;
  attachmentCount: number;
  attachments?: any[];
  steeringIds?: string[];
  modelSelection?: string;
  thinkingLevel?: string;
  lane?: QueueLane;
  queuePosition?: number;
  steerWhenReadyRunId?: string;
}

const AGENT_BUILDER_INTERNAL_REQUEST_PATTERN = /^\[AGENT BUILDER REQUEST\]\s*\r?\nTarget agent ID:[^\r\n]*\r?\n\s*\r?\n\[USER REQUEST\]\s*\r?\n?([\s\S]*)$/i;

const getVisibleRunPrompt = (prompt: string): string => {
  const match = String(prompt || '').match(AGENT_BUILDER_INTERNAL_REQUEST_PATTERN);
  return match ? String(match[1] || '').trim() : String(prompt || '');
};

export const buildProxyTaskHistory = (
  baseHistory: any[],
  previousPrompt: string,
  previousAnswer: string,
  hasDependency: boolean,
): any[] => {
  const history = Array.isArray(baseHistory) ? [...baseHistory] : [];
  if (!hasDependency) return history;

  history.push({ role: 'user', parts: [{ text: previousPrompt }] });
  if (previousAnswer) history.push({ role: 'model', parts: [{ text: previousAnswer }] });
  return history;
};

const MAX_TRACE_BUFFER = 2000;          // Max traces kept in memory per chat
// Completion must not make already-rendered activity disappear. Keep the same
// event budget after settlement; payload-heavy traces are compacted separately.
const MAX_COMPLETED_TRACE_BUFFER = MAX_TRACE_BUFFER;
const MAX_STEERING_QUEUE = 25;
const MAX_USER_FOLLOW_UP_QUEUE = 50;
const MAX_COMPLETED_EXECUTIONS = 30;
const TRACE_COMPACTION_GRACE_MS = 60 * 1000;
const CLEANUP_INTERVAL = 5 * 60 * 1000; // Cleanup completed agents frequently
const TASK_STORE_CLEANUP_INTERVAL = 15 * 60 * 1000;
const MAX_COMPLETED_AGE = 2 * 60 * 60 * 1000; // 2 hours max retention for completed agents
const LIVE_STREAM_WAKE_WINDOW_MS = 8;
const STOP_SETTLE_TIMEOUT_MS = 2000;
const SUB_AGENT_DRAIN_TIMEOUT_MS = 2000;
const PARKED_STEER_TTL_MS = 30_000;
const QUEUE_RETRY_BASE_MS = 200;
const QUEUE_RETRY_MAX_MS = 30_000;
const ACTION_FALLBACK_TAIL_SCAN = 120;
const COALESCIBLE_LIVE_TRACE_TYPES = new Set([
  'answer',
  'work_note',
  'thought_stream',
  'console_output',
  'file_preview',
]);

class AgentRegistry {
  private executions: Map<string, AgentExecution> = new Map();
  private archivedExecutions: Map<string, AgentExecution[]> = new Map();
  private traceWaiters: Map<string, Set<() => void>> = new Map();
  /** One frame-sized wake reservation per chat for cumulative live snapshots. */
  private traceWakeTimers: Map<string, NodeJS.Timeout> = new Map();
  private lastTraceWakeAt: Map<string, number> = new Map();
  private traceChangeVersions: Map<string, number> = new Map();
  private lastProcessMemorySampleAt = 0;
  private lastProcessMemoryMB = 0;
  private desktopClosePolicy: { keepScheduled?: boolean; keepChannels?: boolean } | null = null;
  private desktopAdmissionEpoch = 0;
  private deferredDesktopQueues = new Set<string>();
  private userFollowUpQueues: Map<string, QueuedUserFollowUp[]> = new Map();
  private userFollowUpReceipts: Map<string, Map<string, QueuedUserFollowUpSummary>> = new Map();
  private cancelledFollowUpAdmissions: Map<string, Set<string>> = new Map();
  private queueHeldChats: Map<string, PersistedQueueHold> = new Map();
  private queueRetryTimers: Map<string, NodeJS.Timeout> = new Map();
  private queueRetryAttempts: Map<string, number> = new Map();
  private queueRetryAt: Map<string, number> = new Map();
  private parkedSteers: Map<string, { items: SteeringMessage[]; expiresAt: number }> = new Map();
  private queueStoreHydrated = false;
  private pendingRunCancellations: Map<string, { runId?: string; expiresAt: number }> = new Map();
  private cleanupTimer: NodeJS.Timeout | null = null;
  private lastTaskStoreCleanupAt = 0;

  public getLifecycleVersion(): number {
    return 6;
  }

  public assertRewindIdle(chatId: string) {
    this.ensureQueueState();
    const current = this.executions.get(chatId);
    if ((current && !current.settled) || getDirectCompactionRun(chatId) || hasCustomTurn(chatId) ||
        isManualCompactionActive(chatId) || globalSubAgentSpawner.getBackgroundCount(chatId)) {
      throw new Error('Wait for this chat to finish working before rewinding.');
    }
    if (this.userFollowUpQueues.get(chatId)?.length || getPendingProxyTaskCount(chatId)) {
      throw new Error('Send or remove queued messages before rewinding.');
    }
    return current?.runId;
  }

  public forgetRewoundExecution(chatId: string) {
    // Completed runs remain discoverable for reconnect. A rewind supersedes
    // those buffers and their launch specs, including queued history.
    this.executions.delete(chatId);
    this.archivedExecutions.delete(chatId);
    this.userFollowUpReceipts.delete(chatId);
    this.parkedSteers.delete(chatId);
    this.clearQueueRetry(chatId);
    this.notifyTraceWaiters(chatId);
  }

  private ensureQueueState(): void {
    this.queueHeldChats ??= new Map();
    this.queueRetryTimers ??= new Map();
    this.queueRetryAttempts ??= new Map();
    this.queueRetryAt ??= new Map();
    this.parkedSteers ??= new Map();
    if (this.queueStoreHydrated) return;
    this.queueStoreHydrated = true;
    try {
      const saved = followUpQueueStore.loadSync();
      for (const [chatId, items] of Object.entries(saved.queues || {})) {
        if (!Array.isArray(items) || items.length === 0) continue;
        const existing = this.userFollowUpQueues.get(chatId);
        if (existing?.length) continue;
        const ordered = orderQueuedFollowUps(items.map(item => ({
          ...item,
          lane: item.lane ?? (item.steeringMessages?.length ? 'steering_handoff' : 'message'),
          queuePosition: Number.isFinite(item.queuePosition) ? item.queuePosition : 0,
        })));
        normalizeQueueLanePositions(ordered);
        this.userFollowUpQueues.set(chatId, ordered);
      }
      for (const [chatId, hold] of Object.entries(saved.heldChats || {})) {
        if (hold?.held) this.queueHeldChats.set(chatId, hold);
      }
      for (const [chatId, entries] of Object.entries(saved.receipts || {})) {
        if (!Array.isArray(entries) || entries.length === 0) continue;
        const map = this.userFollowUpReceipts.get(chatId) || new Map<string, QueuedUserFollowUpSummary>();
        for (const entry of entries) {
          if (entry?.id) map.set(entry.id, entry);
        }
        this.userFollowUpReceipts.set(chatId, map);
      }
      for (const [chatId, ids] of Object.entries(saved.cancelledAdmissions || {})) {
        if (!Array.isArray(ids) || ids.length === 0) continue;
        const set = this.cancelledFollowUpAdmissions.get(chatId) || new Set<string>();
        for (const id of ids) if (id) set.add(id);
        this.cancelledFollowUpAdmissions.set(chatId, set);
      }
    } catch (error: any) {
      console.warn('[AgentRegistry] Queue state hydration failed:', error?.message || error);
    }
  }

  private persistQueueState(): void {
    this.ensureQueueState();
    const queues: Record<string, any[]> = {};
    for (const [chatId, items] of this.userFollowUpQueues.entries()) {
      if (items.length === 0) continue;
      queues[chatId] = items.map(item => ({
        id: item.id,
        runId: item.runId,
        chatId: item.chatId,
        prompt: item.prompt,
        mediaAttachments: item.mediaAttachments,
        createdAt: item.createdAt,
        lane: item.lane ?? (item.steeringMessages?.length ? 'steering_handoff' : 'message'),
        queuePosition: item.queuePosition ?? 0,
        ...(item.steerWhenReadyRunId ? { steerWhenReadyRunId: item.steerWhenReadyRunId } : {}),
        ...(item.permissionMode ? { permissionMode: item.permissionMode } : {}),
        ...(item.steeringMessages ? { steeringMessages: item.steeringMessages } : {}),
        ...(item.runtimeOverride ? {
          runtimeOverride: {
            mode: item.runtimeOverride.mode,
            selectedModelProvider: item.runtimeOverride.selectedModelProvider,
            selectedModelName: item.runtimeOverride.selectedModelName,
            ...(item.runtimeOverride.thinkingLevel !== undefined ? { thinkingLevel: item.runtimeOverride.thinkingLevel } : {}),
            ...(item.runtimeOverride.modelThinkingCapability !== undefined ? { modelThinkingCapability: item.runtimeOverride.modelThinkingCapability } : {}),
            ...(Array.isArray(item.runtimeOverride.modelWireCapabilities) ? { modelWireCapabilities: item.runtimeOverride.modelWireCapabilities } : {}),
          },
        } : {}),
      }));
    }
    const heldChats: Record<string, PersistedQueueHold> = {};
    for (const [chatId, hold] of this.queueHeldChats.entries()) {
      if (hold?.held) heldChats[chatId] = hold;
    }
    const receipts: Record<string, QueuedUserFollowUpSummary[]> = {};
    for (const [chatId, map] of this.userFollowUpReceipts.entries()) {
      if (map.size > 0) receipts[chatId] = Array.from(map.values()).slice(-200);
    }
    const cancelledAdmissions: Record<string, string[]> = {};
    for (const [chatId, set] of this.cancelledFollowUpAdmissions.entries()) {
      if (set.size > 0) cancelledAdmissions[chatId] = Array.from(set).slice(-200);
    }
    followUpQueueStore.scheduleSave({
      version: 1,
      queues,
      heldChats,
      receipts,
      cancelledAdmissions,
    });
  }

  public flushQueuePersistence(): Promise<void> {
    this.persistQueueState();
    return followUpQueueStore.flushPending();
  }

  private removeTraceEntry(buffer: TraceEvent[], target: TraceEvent | undefined): boolean {
    if (!target) return false;
    const idx = buffer.lastIndexOf(target);
    if (idx < 0) return false;
    buffer.splice(idx, 1);
    return true;
  }

  private getIndexedTrace(
    buffer: TraceEvent[],
    indexMap: Map<string, TraceEvent> | undefined,
    key: string,
  ): TraceEvent | undefined {
    if (!key || !indexMap) return undefined;
    const entry = indexMap.get(key);
    if (!entry) return undefined;
    const minIndex = buffer.length > 0 ? buffer[0].index : Number.POSITIVE_INFINITY;
    if (entry.index < minIndex) {
      indexMap.delete(key);
      return undefined;
    }
    return entry;
  }

  private scheduleQueueRetry(chatId: string): void {
    this.ensureQueueState();
    if (this.queueHeldChats.get(chatId)?.held) return;
    if (this.queueRetryTimers.has(chatId)) return;
    const queue = this.userFollowUpQueues.get(chatId);
    if (!queue?.length) {
      this.clearQueueRetry(chatId);
      return;
    }
    const attempt = (this.queueRetryAttempts.get(chatId) || 0) + 1;
    this.queueRetryAttempts.set(chatId, attempt);
    const delayMs = Math.min(QUEUE_RETRY_MAX_MS, QUEUE_RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 8));
    this.queueRetryAt.set(chatId, Date.now() + delayMs);
    const timer = setTimeout(() => {
      this.queueRetryTimers.delete(chatId);
      this.queueRetryAt.delete(chatId);
      void this.startNextQueuedWork(chatId);
    }, delayMs);
    timer.unref?.();
    this.queueRetryTimers.set(chatId, timer);
  }

  private clearQueueRetry(chatId: string): void {
    const timer = this.queueRetryTimers?.get(chatId);
    if (timer) clearTimeout(timer);
    this.queueRetryTimers?.delete(chatId);
    this.queueRetryAttempts?.delete(chatId);
    this.queueRetryAt?.delete(chatId);
  }

  private resolveSettledWaiters(execution: AgentExecution): void {
    if (!execution.settledWaiters?.size) return;
    const waiters = Array.from(execution.settledWaiters);
    execution.settledWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  private findExecution(runtimeId: string): AgentExecution | undefined {
    const direct = this.executions.get(runtimeId);
    if (direct) return direct;
    const aliases = Array.from(this.executions.values())
      .filter(execution => execution.orchestratorProjectId === runtimeId);
    // An alias collision is ambiguous. Failing closed is safer than steering
    // whichever chat happened to be inserted first.
    return aliases.length === 1 ? aliases[0] : undefined;
  }

  private archiveExecution(execution: AgentExecution): void {
    if (!execution?.runId || !execution.settled) return;
    this.releaseArchivedExecutionContext(execution);
    const archives = this.archivedExecutions.get(execution.chatId) || [];
    const withoutDuplicate = archives.filter(candidate => candidate.runId !== execution.runId);
    withoutDuplicate.push(execution);
    // Queue handoffs only need a short predecessor window, but retain a few
    // runs so multiple fast follow-ups can still reconcile in exact order.
    this.archivedExecutions.set(execution.chatId, withoutDuplicate.slice(-4));
  }

  /**
   * A successor has already captured any history or attachments needed for a
   * follow-up. Archived runs only serve exact-run polling, steering receipts,
   * and manual compaction, so release their duplicate conversation payloads
   * while retaining the small metadata those paths still read.
   */
  private releaseArchivedExecutionContext(execution: AgentExecution): void {
    const pinned = execution.launchSpec.pinnedContext || {};
    const autonomy = pinned.autonomy?.origin === 'proxy_manager'
      ? {
        origin: 'proxy_manager',
        proxyTaskId: pinned.autonomy.proxyTaskId,
        proxyTaskPrompt: pinned.autonomy.proxyTaskPrompt,
      }
      : undefined;

    execution.launchSpec.history = [];
    execution.launchSpec.mediaAttachments = [];
    execution.launchSpec.pinnedContext = {
      ...(pinned.contextCompaction !== undefined ? { contextCompaction: pinned.contextCompaction } : {}),
      ...(pinned.selectedModelProvider !== undefined ? { selectedModelProvider: pinned.selectedModelProvider } : {}),
      ...(pinned.selectedModelName !== undefined ? { selectedModelName: pinned.selectedModelName } : {}),
      ...(pinned.thinkingLevel !== undefined ? { thinkingLevel: pinned.thinkingLevel } : {}),
      ...(autonomy ? { autonomy } : {}),
    };
  }

  private getArchivedExecution(chatId: string, runId: string): AgentExecution | undefined {
    if (!runId) return undefined;
    return this.archivedExecutions.get(chatId)?.find(execution => execution.runId === runId);
  }

  constructor() {
    require('../../../electron/managed-workspaces').startWorkspaceCleanup();
    this.ensureQueueState();
    // Any persisted `running` task belongs to a previous process after a
    // desktop restart. Convert it before the UI can rehydrate it as live.
    taskStore.recoverOrphanedRunningTasks().catch(() => {});
    // Start periodic cleanup
    this.cleanupTimer = setInterval(() => this.cleanup(), CLEANUP_INTERVAL);
    this.cleanupTimer.unref?.();
  }

  private getProcessMemoryMB(): number {
    const now = Date.now();
    if (this.lastProcessMemorySampleAt && now - this.lastProcessMemorySampleAt < 1000) {
      return this.lastProcessMemoryMB;
    }
    try {
      this.lastProcessMemorySampleAt = now;
      this.lastProcessMemoryMB = Math.round(process.memoryUsage.rss() / 1024 / 1024);
      return this.lastProcessMemoryMB;
    } catch {
      return 0;
    }
  }

  private compactTracePayload(data: any): any {
    if (!data || typeof data !== 'object') return data;

    if (data.type === 'file_preview') {
      const { content, diffLines, ...rest } = data;
      const compact: any = { ...rest };
      if (typeof content === 'string') {
        compact.contentPreview = content.substring(0, 2000);
        compact._contentStripped = content.length > compact.contentPreview.length;
      }
      if (Array.isArray(diffLines)) {
        compact.diffLines = diffLines.slice(-80);
        compact._diffLinesStripped = Boolean(data._diffLinesStripped || diffLines.length > compact.diffLines.length);
      }
      return compact;
    }

    if (data.type === 'console_output') {
      const { output, content, outputPreview, ...rest } = data;
      const outputText = String(output ?? content ?? outputPreview ?? '');
      const maxChars = 6_000;
      const isDelta = data.isDelta === true;
      const compactOutput = outputText.length <= maxChars
        ? outputText
        : isDelta
          ? outputText.slice(-maxChars)
          : `${ outputText.slice(0, 1_500) }\n...[terminal output compacted]...\n${ outputText.slice(-(maxChars - 1_500)) }`;
      const outputEnd = Number(data.outputEnd);
      return {
        ...rest,
        output: compactOutput,
        ...(isDelta && outputText.length > maxChars && Number.isFinite(outputEnd)
          ? { outputStart: Math.max(0, outputEnd - compactOutput.length) }
          : {}),
        _contentStripped: data._contentStripped === true || outputText.length > compactOutput.length,
      };
    }

    // Thought streams are cumulative snapshots. Truncating one snapshot makes
    // the next merge treat the compacted marker as real model output and can
    // permanently lose the remainder of the reasoning in the UI. Keep the
    // complete thought stream; work notes remain bounded because they are
    // user-facing summaries rather than the model's full stream.
    if (data.type === 'work_note' && typeof data.text === 'string' && data.text.length > 12000) {
      return {
        ...data,
        text: `${ data.text.substring(0, 12000) }\n...[trace compacted]`,
        _contentStripped: true,
      };
    }

    return data;
  }

  private compactExecutionForRetention(execution: AgentExecution): void {
    if (execution.status === 'running') return;
    if (execution.retentionCompacted) return;
    if (execution.completedAt && Date.now() - execution.completedAt < TRACE_COMPACTION_GRACE_MS) return;

    execution.prompt = execution.prompt.substring(0, 2000);
    execution.steeringQueue = [];
    execution.traceBuffer = trimTraceRowsWithBoundary(
      execution.traceBuffer,
      MAX_COMPLETED_TRACE_BUFFER,
      entry => entry.data,
    )
      .map(entry => ({
        ...entry,
        data: this.compactTracePayload(entry.data),
      }));
    execution.retentionCompacted = true;
  }

  public appendTrace(execution: AgentExecution, traceEvent: any, persistToTaskStore = true): TraceEvent {
    if (traceEvent?.type === 'steering_applied') {
      const admission = normalizeAdmissionId(String(traceEvent.admissionId || traceEvent.steeringId || '').trim());
      const owner = String(traceEvent.subAgentChatId || traceEvent.subAgentId || traceEvent.subAgent || 'main');
      const applied = admission ? execution.traceBuffer.find(entry => {
        const previous = entry.data;
        return previous?.type === 'steering_applied' &&
          normalizeAdmissionId(String(previous.admissionId || previous.steeringId || '').trim()) === admission &&
          String(previous.subAgentChatId || previous.subAgentId || previous.subAgent || 'main') === owner;
      }) : undefined;
      // Replaying an acknowledgement must not reactivate an older guidance
      // turn after a second correction has already entered model context.
      if (applied) return applied;
    }
    if (isFeedTurnBoundary(traceEvent)) {
      const admitted = execution.traceBuffer.find(entry => sameUserAdmission(entry.data, {
        ...traceEvent, ownerChatId: traceEvent.ownerChatId || execution.chatId,
      }));
      // A repeated receipt is not another query and must not move activeTurnId
      // back to old work or allocate an artificial occurrence boundary.
      if (admitted) return admitted;
    }
    if (traceEvent && typeof traceEvent === 'object') {
      const eventType = String(traceEvent.type || '');
      const reportedTurnId = String(traceEvent.turnId || '').trim();
      const reportedRootTurnId = String(traceEvent.rootTurnId || '').trim();
      const isAuxiliaryMailboxBoundary = eventType === 'inter_agent_message' &&
        String(traceEvent.agentName || traceEvent.to || '').trim().toLowerCase() !== 'main' &&
        Boolean(traceEvent.subAgentId || traceEvent.subAgentChatId);
      const auxiliaryIdentity = String(
        traceEvent.subAgentId || traceEvent.subAgentChatId || '',
      ).trim();
      const auxiliaryOwner = (!/^sub_agent_|^inter_agent_/.test(eventType) || isAuxiliaryMailboxBoundary)
        ? auxiliaryIdentity
        : '';
      let auxiliaryTurnId = auxiliaryIdentity
        ? String(execution.activeAuxiliaryTurnIds.get(auxiliaryIdentity) || '').trim()
        : '';
      if (auxiliaryIdentity && !auxiliaryTurnId) {
        auxiliaryTurnId = `subagent-task:${ auxiliaryIdentity }`;
        execution.activeAuxiliaryTurnIds.set(auxiliaryIdentity, auxiliaryTurnId);
      }
      let currentRootTurnId = String(execution.activeTurnId || execution.runId).trim();
      const rootActionScope = auxiliaryOwner
        ? reportedRootTurnId || currentRootTurnId
        : reportedTurnId || currentRootTurnId || execution.runId;
      const auxiliaryActionScope = auxiliaryTurnId || reportedTurnId || `subagent-task:${ auxiliaryIdentity }`;
      const incomingRootActionOwnerKeys = actionOwnerKeys(
        traceEvent,
        rootActionScope,
        rootActionScope,
      );
      const incomingAuxiliaryActionOwnerKeys = auxiliaryIdentity
        ? actionOwnerKeys(
          traceEvent,
          auxiliaryActionScope,
          auxiliaryActionScope,
        )
        : [];
      const streamIdentity = eventType === 'answer' || eventType === 'answer_cancel'
        ? String(traceEvent.answerId || '').trim()
        : eventType === 'work_note' || eventType === 'work_note_cancel'
          ? String(traceEvent.noteId || '').trim()
          : eventType === 'thought_stream'
            ? String(traceEvent.thoughtId || '').trim()
            : '';
      const rootStreamTurnScope = String(rootActionScope || execution.runId).trim();
      const auxiliaryStreamTurnScope = String(auxiliaryActionScope || '').trim();
      const streamType = eventType.replace('_cancel', '');
      const streamAgentScope = String(
        traceEvent.subAgentChatId || traceEvent.subAgentId || traceEvent.subAgent || 'main',
      ).trim();
      const rootStreamOwnerKeys = streamIdentity
        ? [
          `${ rootStreamTurnScope }:${ streamType }:${ streamIdentity }`,
          `stream:${ streamAgentScope }:${ streamType }:${ streamIdentity }`,
        ]
        : [];
      const auxiliaryStreamOwnerKeys = streamIdentity && auxiliaryIdentity
        ? [
          `${ auxiliaryStreamTurnScope }:${ streamType }:${ streamIdentity }`,
          `stream:${ streamAgentScope }:${ streamType }:${ streamIdentity }`,
        ]
        : [];
      // Turn ownership is established when the action/stream first appears.
      // A guidance event can advance activeTurnId while an older provider or
      // tool callback is still in flight, so callback arrival time must never
      // be used to move that existing row into the new query.
      const firstMappedOwner = (ownerMap: Map<string, string>, keys: string[]): string => {
        for (let i = 0; i < keys.length; i += 1) {
          const mapped = ownerMap.get(keys[i]);
          if (mapped) return mapped;
        }
        return '';
      };
      const mappedRootTurnId = String(
        firstMappedOwner(execution.traceOwnerTurns, incomingRootActionOwnerKeys)
        || firstMappedOwner(execution.traceOwnerTurns, rootStreamOwnerKeys)
        || '',
      ).trim();
      const mappedAuxiliaryTurnId = String(
        firstMappedOwner(execution.traceOwnerAuxiliaryTurns, incomingAuxiliaryActionOwnerKeys)
        || firstMappedOwner(execution.traceOwnerAuxiliaryTurns, auxiliaryStreamOwnerKeys)
        || '',
      ).trim();
      let mappedLifecycleEntry: TraceEvent | undefined;
      if (mappedRootTurnId || mappedAuxiliaryTurnId) {
        const incomingType = eventType.replace('_cancel', '');
        if (streamIdentity && (incomingType === 'answer' || incomingType === 'work_note' || incomingType === 'thought_stream')) {
          // O(1) index fast-path for hot answer/work_note/thought_stream deltas.
          const fastKey = `${ streamAgentScope }:${ incomingType }:${ streamIdentity }`;
          mappedLifecycleEntry = this.getIndexedTrace(execution.traceBuffer, execution.traceStreamIndex, fastKey);
        }
        if (!mappedLifecycleEntry && (incomingRootActionOwnerKeys.length > 0 || incomingAuxiliaryActionOwnerKeys.length > 0)) {
          const incomingRootActionKeySet = incomingRootActionOwnerKeys.length > 0
            ? new Set(incomingRootActionOwnerKeys)
            : null;
          const incomingAuxActionKeySet = incomingAuxiliaryActionOwnerKeys.length > 0
            ? new Set(incomingAuxiliaryActionOwnerKeys)
            : null;
          for (let index = execution.traceBuffer.length - 1; index >= 0; index -= 1) {
            const entry = execution.traceBuffer[index];
            const existing = entry?.data;
            if (!existing || isFeedTurnBoundary(existing)) continue;
            const sharesActionIdentity = Boolean(
              (incomingRootActionKeySet && hasSharedActionOwnerKey(
                incomingRootActionKeySet,
                existing,
                String(existing?.turnId || existing?.runId || '').trim(),
              ))
              || (incomingAuxActionKeySet && hasSharedActionOwnerKey(
                incomingAuxActionKeySet,
                existing,
                String(existing?.subAgentTurnId || '').trim(),
              ))
            );
            if (sharesActionIdentity && !haveConflictingFeedActionInvocations(existing, traceEvent)) {
              mappedLifecycleEntry = entry;
              break;
            }
          }
        }
      }
      const mappedLifecycleStillOpen = Boolean(
        mappedLifecycleEntry && isFeedTraceOpen(mappedLifecycleEntry.data),
      );
      // Provider-local IDs can restart after a message boundary. An open
      // lifecycle or an explicitly addressed snapshot retains its old owner;
      // an unscoped reused ID can start a new row in the current query.
      const ownerRootTurnId = mappedRootTurnId && (
        mappedRootTurnId === currentRootTurnId || mappedLifecycleStillOpen ||
        (Boolean(streamIdentity) && reportedTurnId === mappedRootTurnId)
      )
        ? mappedRootTurnId
        : '';
      const ownerAuxiliaryTurnId = mappedAuxiliaryTurnId && (
        mappedAuxiliaryTurnId === auxiliaryTurnId || mappedLifecycleStillOpen ||
        (Boolean(streamIdentity) && String(traceEvent.subAgentTurnId || reportedTurnId) === mappedAuxiliaryTurnId)
      )
        ? mappedAuxiliaryTurnId
        : '';
      const isTurnBoundary = eventType === 'user_action' || eventType === 'steering_received' || isAuxiliaryMailboxBoundary;
      // Acknowledging guidance creates its visible boundary immediately, but
      // the execution owner changes only when Main actually consumes it. This
      // closes the receive->apply gap where late progress from the preceding
      // phase used to be stamped onto the new query.
      const activatesAuxiliaryTurn = Boolean(
        auxiliaryOwner && (eventType === 'user_action' || isAuxiliaryMailboxBoundary)
      );
      const activatesRootTurn = Boolean(
        !auxiliaryOwner && (eventType === 'user_action' || eventType === 'steering_applied')
      );
      if (activatesAuxiliaryTurn || activatesRootTurn) {
        let boundaryTurnId = reportedTurnId
          || String(traceEvent.id || traceEvent.steeringId || traceEvent.messageId || '').trim()
          || (activatesAuxiliaryTurn ? auxiliaryTurnId : currentRootTurnId)
          || execution.runId;
        if (eventType === 'steering_applied') {
          const steeringId = String(traceEvent.steeringId || '').trim();
          let admittedProxyBoundary: any;
          if (steeringId) {
            for (let index = execution.traceBuffer.length - 1; index >= 0; index -= 1) {
              const existing = execution.traceBuffer[index]?.data;
              if (
                existing?.type === 'user_action' &&
                String(existing.steeringId || '').trim() === steeringId
              ) {
                admittedProxyBoundary = existing;
                break;
              }
            }
          }
          // Proxy guidance is first admitted as a visible user boundary and
          // then reported as steering_applied. If its provider turn ID was
          // repaired for reuse, the apply event must retain that canonical
          // owner rather than resetting activeTurnId to the stale provider ID.
          boundaryTurnId = String(admittedProxyBoundary?.turnId || boundaryTurnId).trim();
        }
        if (eventType === 'user_action') {
          const boundaryOwner = auxiliaryOwner || 'main';
          const hasEarlierBoundaryWithSameOwner = execution.traceBuffer.some((entry) => {
            const existing = entry?.data;
            if (existing?.type !== 'user_action') return false;
            const existingOwner = String(
              existing.subAgentChatId || existing.subAgentId || existing.subAgent || 'main',
            ).trim();
            return existingOwner === boundaryOwner &&
              String(existing.turnId || existing.runId || '').trim() === boundaryTurnId;
          });
          if (hasEarlierBoundaryWithSameOwner) {
            // Provider-local turn/message IDs may restart inside a long-lived
            // Proxy execution. A user Send is nevertheless a new immutable
            // ownership boundary. Give the repeated transport ID a monotonic
            // internal occurrence so subsequent notes/actions cannot inherit
            // the preceding query merely because their provider IDs repeat.
            boundaryTurnId = `${ boundaryTurnId }:occurrence:${ execution.traceCounter + 1 }`;
          }
        }
        if (activatesAuxiliaryTurn && auxiliaryOwner) {
          execution.activeAuxiliaryTurnIds.set(auxiliaryOwner, boundaryTurnId);
          auxiliaryTurnId = boundaryTurnId;
        }
        if (activatesRootTurn) {
          execution.activeTurnId = boundaryTurnId;
          currentRootTurnId = boundaryTurnId;
        }
      }
      // The first action/stream event establishes immutable ownership. A late
      // callback may be stamped with the currently active guidance turn by an
      // adapter, but that transport-time value cannot move an existing row.
      // Conversely, provider context can lag by one or more guidance messages.
      // A brand-new row always belongs to activeTurnId; reported transport IDs
      // are fallback metadata only when no active visible query exists.
      const resolvedRootTurnId = auxiliaryOwner
        ? ownerRootTurnId || reportedRootTurnId || currentRootTurnId || execution.runId
        : eventType === 'user_action' || eventType === 'steering_applied'
          ? currentRootTurnId || reportedTurnId || execution.runId
          : eventType === 'steering_received'
            ? reportedTurnId || (
              String(traceEvent.steeringId || '').trim()
                ? `steering-turn-${ String(traceEvent.steeringId).trim() }`
                : currentRootTurnId || execution.runId
            )
          : isTurnBoundary
            ? reportedTurnId || currentRootTurnId || execution.runId
            : ownerRootTurnId || currentRootTurnId || reportedTurnId || execution.runId;
      const resolvedAuxiliaryTurnId = auxiliaryIdentity
        ? activatesAuxiliaryTurn
          ? auxiliaryTurnId
          : ownerAuxiliaryTurnId || auxiliaryTurnId || `subagent-task:${ auxiliaryIdentity }`
        : '';
      traceEvent = {
        ...traceEvent,
        ownerChatId: traceEvent.ownerChatId || execution.chatId,
        runId: traceEvent.runId || execution.runId,
        turnId: resolvedRootTurnId,
        ...(auxiliaryIdentity ? {
          // Main and a worker surface can legitimately project the same
          // lifecycle event under different query boundaries. Keep the root
          // owner in turnId and the worker-conversation owner alongside it.
          subAgentTurnId: resolvedAuxiliaryTurnId,
        } : {}),
      };
      if (QUERY_OWNED_ACTION_TYPES.has(eventType)) {
        incomingRootActionOwnerKeys.forEach(key => execution.traceOwnerTurns.set(key, resolvedRootTurnId));
        if (resolvedAuxiliaryTurnId) {
          incomingAuxiliaryActionOwnerKeys.forEach(key =>
            execution.traceOwnerAuxiliaryTurns.set(key, resolvedAuxiliaryTurnId)
          );
        }
      }
      rootStreamOwnerKeys.forEach(key => execution.traceOwnerTurns.set(key, resolvedRootTurnId));
      if (resolvedAuxiliaryTurnId) {
        auxiliaryStreamOwnerKeys.forEach(key =>
          execution.traceOwnerAuxiliaryTurns.set(key, resolvedAuxiliaryTurnId)
        );
      }
      if (eventType === 'answer_cancel') {
        const replacementNoteId = String(traceEvent.replacementNoteId || '').trim();
        if (replacementNoteId) {
          execution.traceOwnerTurns.set(`${ resolvedRootTurnId }:work_note:${ replacementNoteId }`, resolvedRootTurnId);
          execution.traceOwnerTurns.set(
            `stream:${ streamAgentScope }:work_note:${ replacementNoteId }`,
            resolvedRootTurnId,
          );
          if (resolvedAuxiliaryTurnId) {
            execution.traceOwnerAuxiliaryTurns.set(
              `${ resolvedAuxiliaryTurnId }:work_note:${ replacementNoteId }`,
              resolvedAuxiliaryTurnId,
            );
            execution.traceOwnerAuxiliaryTurns.set(
              `stream:${ streamAgentScope }:work_note:${ replacementNoteId }`,
              resolvedAuxiliaryTurnId,
            );
          }
        }
      }
    }
    if (traceEvent?.type === 'error') {
      const errorScope = String(traceEvent.turnId || traceEvent.runId || execution.activeTurnId || execution.runId).trim();
      const isChildError = Boolean(
        traceEvent.subAgentId || traceEvent.subAgentChatId || traceEvent.subAgent ||
        traceEvent.isSubAgent === true || String(traceEvent.agentRole || '').toLowerCase() === 'sub_agent',
      );
      if (!isChildError && !String(traceEvent.id || '').trim()) {
        traceEvent = {
          ...traceEvent,
          id: `run-terminal:${ execution.runId }:${ errorScope || execution.runId }:error`,
        };
      }

      const incomingId = String(traceEvent.id || '').trim();
      if (incomingId) {
        const indexedError = this.getIndexedTrace(execution.traceBuffer, execution.traceErrorIndex, incomingId);
        const existing = indexedError?.data;
        if (indexedError && existing && existing.type === 'error' && String(existing.id || '').trim() === incomingId) {
          const existingScope = String(existing.turnId || existing.runId || '').trim();
          if (!errorScope || !existingScope || errorScope === existingScope) {
            this.removeTraceEntry(execution.traceBuffer, indexedError);
            traceEvent = {
              ...existing,
              ...traceEvent,
              id: incomingId,
              text: formatUnknownError(
                traceEvent.text ?? traceEvent.detail,
                formatUnknownError(existing.text ?? existing.detail, ''),
              ),
              detail: formatUnknownError(
                traceEvent.detail,
                formatUnknownError(existing.detail, ''),
              ) || undefined,
              _originTraceIdx: Number.isFinite(Number(existing._originTraceIdx))
                ? Number(existing._originTraceIdx)
                : indexedError.index,
              startTime: existing.startTime || existing.timestamp || traceEvent.startTime || traceEvent.timestamp,
            };
          }
        }
      }
    }
    if (traceEvent?.type === 'context_compaction' && String(traceEvent.compactionId || '').trim()) {
      const incomingCompactionId = String(traceEvent.compactionId).trim();
      const incomingChatId = String(traceEvent.chatId || traceEvent.ownerChatId || execution.chatId).trim();
      const existingEntry = this.getIndexedTrace(execution.traceBuffer, execution.traceCompactionIndex, incomingCompactionId);
      const existing = existingEntry?.data;
      if (existingEntry && existing?.type === 'context_compaction' && String(existing.compactionId || '').trim() === incomingCompactionId) {
        const existingChatId = String(existing.chatId || existing.ownerChatId || execution.chatId).trim();
        if (!incomingChatId || !existingChatId || incomingChatId === existingChatId) {
          const phaseRank = (phase: unknown) => {
            const normalized = String(phase || '').trim().toLowerCase();
            if (normalized === 'compacted' || normalized === 'failed') return 2;
            if (normalized === 'retrying') return 1;
            return 0;
          };
          const preserveNewerPhase = phaseRank(existing.phase) > phaseRank(traceEvent.phase);
          if (preserveNewerPhase) return existingEntry;
          if (phaseRank(existing.phase) === phaseRank(traceEvent.phase)
            && contextMeasurementTime(traceEvent) < contextMeasurementTime(existing)) return existingEntry;
          if (phaseRank(existing.phase) === 2 && phaseRank(traceEvent.phase) === 2
            && existing.phase !== traceEvent.phase) return existingEntry;
          this.removeTraceEntry(execution.traceBuffer, existingEntry);
          traceEvent = {
            ...existing,
            ...traceEvent,
            id: existing.id || traceEvent.id || `context-compaction:${ incomingCompactionId }`,
            _feedPresentationId: existing._feedPresentationId || traceEvent._feedPresentationId,
            _feedBoundaryId: existing._feedBoundaryId || traceEvent._feedBoundaryId,
            _originTraceIdx: Number.isFinite(Number(existing._originTraceIdx))
              ? Number(existing._originTraceIdx)
              : existingEntry.index,
            startTime: existing.startTime || existing.timestamp || traceEvent.startTime || traceEvent.timestamp,
          };
        }
      }
      if (!String(traceEvent.id || '').trim()) {
        traceEvent = {
          ...traceEvent,
          id: `context-compaction:${ incomingCompactionId }`,
        };
      }
    }
    if (traceEvent?.type === 'context_usage') {
      const usageKey = contextUsageScopeKey(traceEvent);
      const existingEntry = usageKey
        ? this.getIndexedTrace(execution.traceBuffer, execution.traceUsageIndex, usageKey)
        : undefined;
      const existing = existingEntry?.data;
      if (existingEntry && existing?.type === 'context_usage' && usageKey && contextUsageScopeKey(existing) === usageKey) {
        if (contextPayloadSuperseded(existing, traceEvent) || contextMeasurementTime(traceEvent) < contextMeasurementTime(existing)) return existingEntry;
        this.removeTraceEntry(execution.traceBuffer, existingEntry);
        traceEvent = {
          ...traceEvent,
          id: existing.id || traceEvent.id || `context-usage:${usageKey}`,
          _originTraceIdx: Number.isFinite(Number(existing._originTraceIdx))
            ? Number(existing._originTraceIdx)
            : existingEntry.index,
        };
      }
      if (!String(traceEvent.id || '').trim()) {
        traceEvent = {
          ...traceEvent,
          id: `context-usage:${usageKey || `${execution.runId}:${execution.traceCounter}`}`,
        };
      }
    }
    if (traceEvent?.type === 'answer_cancel') {
      const answerId = String(traceEvent.answerId || '').trim();
      const replacementNoteId = String(traceEvent.replacementNoteId || '').trim();
      const cancellingWorker = String(traceEvent.subAgentChatId || traceEvent.subAgentId || traceEvent.subAgent || 'main');
      const applyAnswerCancel = (existingEntry: TraceEvent, explicitIndex?: number): boolean => {
        const existing = existingEntry?.data;
        if (!existing || existing.type !== 'answer') return false;
        const existingWorker = String(existing.subAgentChatId || existing.subAgentId || existing.subAgent || 'main');
        if (existingWorker !== cancellingWorker) return false;
        if (existing.subAgentTurnId && traceEvent.subAgentTurnId && existing.subAgentTurnId !== traceEvent.subAgentTurnId) return false;
        const existingScope = String(existing.turnId || existing.runId || '').trim();
        const cancelScope = String(traceEvent.turnId || traceEvent.runId || '').trim();
        if (existingScope && cancelScope && existingScope !== cancelScope) return false;
        const sameAnswer = answerId
          ? String(existing.answerId || '').trim() === answerId
          : existing.isStreaming === true || existing.isLiveTyping === true || existing.streamState === 'open';
        if (!sameAnswer) return false;
        if (replacementNoteId && String(existing.text || '').trim()) {
          traceEvent = {
            ...traceEvent,
            replacementText: String(existing.text),
            replacementStartTime: existing.startTime || existing.timestamp,
          };
          existingEntry.data = {
            ...existing,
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
            _cancelTraceIdx: execution.traceCounter,
            _cancelledAt: traceEvent.timestamp || traceEvent.endTime || Date.now(),
          };
          execution.traceStreamIndex?.delete(`${cancellingWorker}:answer:${answerId}`);
          execution.traceStreamIndex?.set(`${cancellingWorker}:work_note:${replacementNoteId}`, existingEntry);
        } else {
          if (explicitIndex !== undefined) execution.traceBuffer.splice(explicitIndex, 1);
          else this.removeTraceEntry(execution.traceBuffer, existingEntry);
          if (answerId) execution.traceStreamIndex?.delete(`${cancellingWorker}:answer:${answerId}`);
        }
        return true;
      };
      // O(1) fast-path when answerId is known.
      let cancelledByIndex = false;
      if (answerId) {
        const indexedAnswer = this.getIndexedTrace(
          execution.traceBuffer,
          execution.traceStreamIndex,
          `${cancellingWorker}:answer:${answerId}`,
        );
        if (indexedAnswer) cancelledByIndex = applyAnswerCancel(indexedAnswer);
      }
      if (!cancelledByIndex) {
        for (let index = execution.traceBuffer.length - 1; index >= 0; index -= 1) {
          const existingEntry = execution.traceBuffer[index];
          const existing = existingEntry?.data;
          if (isFeedTurnBoundary(existing)) {
            if (answerId) continue;
            break;
          }
          if (applyAnswerCancel(existingEntry, index)) break;
        }
      }
    }
    if (['answer', 'work_note', 'thought_stream'].includes(String(traceEvent?.type || ''))) {
      const type = String(traceEvent.type);
      const identity = String(
        (type === 'answer'
          ? traceEvent.answerId
          : type === 'work_note'
            ? traceEvent.noteId
            : traceEvent.thoughtId) || '',
      ).trim();
      if (identity) {
        const incomingScope = String(traceEvent.turnId || traceEvent.runId || '').trim();
        const incomingOwner = String(
          traceEvent.subAgentChatId || traceEvent.subAgentId || traceEvent.subAgent || 'main',
        ).trim();
        const streamKey = `${ incomingOwner }:${ type }:${ identity }`;
        const existingEntry = this.getIndexedTrace(execution.traceBuffer, execution.traceStreamIndex, streamKey);
        const existing = existingEntry?.data;
        if (existingEntry && existing && String(existing.type || '') === type) {
          const existingScope = String(existing.turnId || existing.runId || '').trim();
          const existingOwner = String(
            existing.subAgentChatId || existing.subAgentId || existing.subAgent || 'main',
          ).trim();
          if (incomingOwner === existingOwner && (!incomingScope || !existingScope || incomingScope === existingScope)) {
            if (isFeedTraceExplicitlySettled(existing) && isFeedTraceOpen(traceEvent)) return existingEntry;
            traceEvent = {
              ...traceEvent,
              _originTraceIdx: Number.isFinite(Number(existing?._originTraceIdx))
                ? Number(existing._originTraceIdx)
                : existingEntry.index,
              id: existing?.id || traceEvent.id,
              startTime: existing?.startTime || existing?.timestamp || traceEvent.startTime || traceEvent.timestamp,
            };
            this.removeTraceEntry(execution.traceBuffer, existingEntry);
          }
        }
      }
    }
    if (traceEvent?.type === 'work_note' && String(traceEvent.text || '').trim()) {
      const incomingText = String(traceEvent.text).replace(/\s+/g, ' ').trim();
      const incomingScope = String(traceEvent.turnId || traceEvent.runId || '').trim();
      const incomingOwner = String(
        traceEvent.subAgentChatId || traceEvent.subAgentId || traceEvent.subAgent || 'main',
      ).trim();
      const incomingAt = Number(traceEvent.startTime || traceEvent.timestamp || Date.now());
      for (let index = execution.traceBuffer.length - 1; index >= 0; index -= 1) {
        const existingEntry = execution.traceBuffer[index];
        const existing = existingEntry?.data;
        if (isFeedTurnBoundary(existing)) break;
        if (['model_usage', 'context_usage'].includes(String(existing?.type || ''))) continue;
        if (existing?.type !== 'work_note') break;

        const existingScope = String(existing.turnId || existing.runId || '').trim();
        const existingOwner = String(
          existing.subAgentChatId || existing.subAgentId || existing.subAgent || 'main',
        ).trim();
        const existingText = String(existing.text || '').replace(/\s+/g, ' ').trim();
        if (
          (incomingScope && existingScope && incomingScope !== existingScope) ||
          incomingOwner !== existingOwner ||
          incomingText !== existingText
        ) break;

        const existingAt = Number(existing.endTime || existing.timestamp || existing.startTime || 0);
        if (existingAt > 0 && incomingAt > 0 && Math.abs(incomingAt - existingAt) > 10_000) break;
        const preserveSettled = isFeedTraceExplicitlySettled(existing) && isFeedTraceOpen(traceEvent);
        execution.traceBuffer.splice(index, 1);
        traceEvent = {
          ...existing,
          ...traceEvent,
          id: existing.id || traceEvent.id,
          _feedPresentationId: existing._feedPresentationId || traceEvent._feedPresentationId,
          _feedBoundaryId: existing._feedBoundaryId || traceEvent._feedBoundaryId,
          _originTraceIdx: Number.isFinite(Number(existing._originTraceIdx))
            ? Number(existing._originTraceIdx)
            : existingEntry.index,
          startTime: existing.startTime || existing.timestamp || traceEvent.startTime || traceEvent.timestamp,
          ...(preserveSettled ? {
            isLive: false,
            isStreaming: false,
            isLiveTyping: false,
            isDelta: false,
            streamState: 'closed',
            status: existing.status,
            endTime: existing.endTime,
          } : {}),
        };
        break;
      }
    }
    if (QUERY_OWNED_ACTION_TYPES.has(String(traceEvent?.type || ''))) {
      const incomingScope = String(traceEvent.turnId || traceEvent.runId || '').trim();
      const incomingType = String(traceEvent.type || '').trim().toLowerCase() === 'tool_call'
        ? 'command'
        : String(traceEvent.type || '').trim().toLowerCase();
      const incomingStrongList = actionStrongOwnerKeys(traceEvent, incomingScope);
      const incomingStrongKeys = new Set(incomingStrongList);
      let matchedEntry: TraceEvent | undefined;
      let matchedIndex: number | undefined;
      // O(1) lookup via strong lifecycle keys first (handles ~99% of tool updates).
      for (const strongKey of incomingStrongList) {
        const candidate = this.getIndexedTrace(
          execution.traceBuffer,
          execution.traceActionIndex,
          `${incomingType}:${strongKey}`,
        );
        const existing = candidate?.data;
        if (!candidate || !existing || isFeedTurnBoundary(existing)) continue;
        const existingScope = String(existing.turnId || existing.runId || '').trim();
        if (incomingScope && existingScope && incomingScope !== existingScope) continue;
        if (haveConflictingFeedActionInvocations(existing, traceEvent)) continue;
        matchedEntry = candidate;
        break;
      }
      if (!matchedEntry) {
        const floor = Math.max(0, execution.traceBuffer.length - ACTION_FALLBACK_TAIL_SCAN);
        for (let index = execution.traceBuffer.length - 1; index >= floor; index -= 1) {
          const existingEntry = execution.traceBuffer[index];
          const existing = existingEntry?.data;
          if (!existing || isFeedTurnBoundary(existing)) continue;
          if (!QUERY_OWNED_ACTION_TYPES.has(String(existing.type || ''))) continue;
          const existingType = String(existing.type || '').trim().toLowerCase() === 'tool_call'
            ? 'command'
            : String(existing.type || '').trim().toLowerCase();
          if (existingType !== incomingType) continue;
          const existingScope = String(existing.turnId || existing.runId || '').trim();
          if (incomingScope && existingScope && incomingScope !== existingScope) continue;
          const existingStrongKeys = actionStrongOwnerKeys(existing, existingScope);
          const sameStrongLifecycle = !haveConflictingFeedActionInvocations(existing, traceEvent) &&
            existingStrongKeys.some(key => incomingStrongKeys.has(key));
          if (!sameStrongLifecycle && !areLikelySameFeedActionLifecycle(existing, traceEvent)) continue;
          matchedEntry = existingEntry;
          matchedIndex = index;
          break;
        }
      }
      if (matchedEntry) {
        const existing = matchedEntry.data;
        if (matchedIndex !== undefined) execution.traceBuffer.splice(matchedIndex, 1);
        else this.removeTraceEntry(execution.traceBuffer, matchedEntry);
        traceEvent = {
          ...existing,
          ...traceEvent,
          id: existing.id || traceEvent.id,
          traceId: existing.traceId || traceEvent.traceId,
          toolCallId: existing.toolCallId || traceEvent.toolCallId,
          ownerTraceId: existing.ownerTraceId || traceEvent.ownerTraceId,
          _originTraceIdx: Number.isFinite(Number(existing._originTraceIdx))
            ? Number(existing._originTraceIdx)
            : matchedEntry.index,
          startTime: existing.startTime || existing.timestamp || traceEvent.startTime || traceEvent.timestamp,
        };
      }
    }
    if (traceEvent?.type === 'progress' && String(traceEvent.id || '').trim()) {
      const incomingId = String(traceEvent.id).trim();
      const incomingScope = String(traceEvent.turnId || traceEvent.runId || '').trim();
      const existingEntry = this.getIndexedTrace(execution.traceBuffer, execution.traceProgressIndex, incomingId);
      const existing = existingEntry?.data;
      if (existingEntry && existing?.type === 'progress' && String(existing.id || '').trim() === incomingId) {
        const existingScope = String(existing.turnId || existing.runId || '').trim();
        if (!incomingScope || !existingScope || incomingScope === existingScope) {
          this.removeTraceEntry(execution.traceBuffer, existingEntry);
          traceEvent = {
            ...existing,
            ...traceEvent,
            id: existing.id || traceEvent.id,
            _originTraceIdx: Number.isFinite(Number(existing._originTraceIdx))
              ? Number(existing._originTraceIdx)
              : existingEntry.index,
            startTime: existing.startTime || existing.timestamp || traceEvent.startTime || traceEvent.timestamp,
          };
        }
      }
    }
    if (traceEvent?.type === 'task_plan') {
      const incomingScope = String(traceEvent.turnId || traceEvent.runId || '').trim();
      const incomingPlanId = taskPlanTraceIdentity(traceEvent);
      const workerScope = getFeedTraceWorkerScope(traceEvent);
      const planKey = `${workerScope}:${incomingPlanId || incomingScope || 'default'}`;
      const indexedPlan = this.getIndexedTrace(execution.traceBuffer, execution.tracePlanIndex, planKey);
      const existing = indexedPlan?.data;
      if (indexedPlan && existing?.type === 'task_plan' && getFeedTraceWorkerScope(existing) === workerScope) {
        const existingScope = String(existing.turnId || existing.runId || '').trim();
        const existingPlanId = taskPlanTraceIdentity(existing);
        if ((!incomingScope || !existingScope || incomingScope === existingScope) &&
            (!incomingPlanId || !existingPlanId || existingPlanId === incomingPlanId)) {
          this.removeTraceEntry(execution.traceBuffer, indexedPlan);
          traceEvent = {
            ...existing,
            ...traceEvent,
            id: existing.id || traceEvent.id,
            planId: existing.planId || traceEvent.planId,
            ownerTraceId: existing.ownerTraceId || traceEvent.ownerTraceId,
            _originTraceIdx: Number.isFinite(Number(existing._originTraceIdx))
              ? Number(existing._originTraceIdx)
              : indexedPlan.index,
            startTime: existing.startTime || existing.timestamp || traceEvent.startTime || traceEvent.timestamp,
          };
        }
      }
    }
    if (traceEvent?.type === 'file_preview') {
      const incomingId = String(traceEvent.id || traceEvent.traceId || '').trim();
      const incomingOwner = String(traceEvent.ownerTraceId || '').trim();
      const incomingPath = String(traceEvent.filepath || traceEvent.filename || '').replace(/\\/g, '/').toLowerCase();
      const incomingScope = String(traceEvent.turnId || traceEvent.runId || '').trim();
      const previewKeys: string[] = [];
      if (incomingId) previewKeys.push(`id:${incomingId}`);
      if (incomingOwner) previewKeys.push(`owner:${incomingOwner}:${incomingPath}`);
      else if (incomingPath && traceEvent.dedupe !== false) previewKeys.push(`path:${incomingScope}:${incomingPath}`);
      let matchedPreview: TraceEvent | undefined;
      for (const key of previewKeys) {
        const candidate = this.getIndexedTrace(execution.traceBuffer, execution.traceFilePreviewIndex, key);
        const existing = candidate?.data;
        if (!candidate || existing?.type !== 'file_preview') continue;
        const existingScope = String(existing.turnId || existing.runId || '').trim();
        if (incomingScope && existingScope && incomingScope !== existingScope) continue;
        if (!incomingOwner && key.startsWith('path:') && existing.dedupe === false) continue;
        matchedPreview = candidate;
        break;
      }
      if (matchedPreview) {
        const existing = matchedPreview.data;
        this.removeTraceEntry(execution.traceBuffer, matchedPreview);
        traceEvent = {
          ...traceEvent,
          _originTraceIdx: Number.isFinite(Number(existing?._originTraceIdx))
            ? Number(existing._originTraceIdx)
            : matchedPreview.index,
          startTime: existing?.startTime || existing?.timestamp || traceEvent.startTime || traceEvent.timestamp,
        };
      }
    }

    const now = Date.now();
    const nextTraceIndex = execution.traceCounter;
    const normalizedTrace = traceEvent && typeof traceEvent === 'object'
      ? {
        ...traceEvent,
        ...(['context_usage', 'context_compaction', 'model_usage'].includes(String(traceEvent.type || ''))
          ? { _contextMeasurementIdx: nextTraceIndex }
          : {}),
        _originTraceIdx: Number.isFinite(Number(traceEvent._originTraceIdx))
          ? Number(traceEvent._originTraceIdx)
          : nextTraceIndex,
        timestamp: normalizeStreamTimestamp(traceEvent.timestamp, now),
        ...(traceEvent.startTime !== undefined
          ? { startTime: normalizeStreamTimestamp(traceEvent.startTime, normalizeStreamTimestamp(traceEvent.timestamp, now)) }
          : {}),
        ...(traceEvent.endTime !== undefined
          ? { endTime: normalizeStreamTimestamp(traceEvent.endTime, normalizeStreamTimestamp(traceEvent.timestamp, now)) }
          : {}),
      }
      : traceEvent;
    const bufferedTrace = normalizedTrace?.type === 'console_output'
      ? this.compactTracePayload(normalizedTrace)
      : normalizedTrace;
    const entry: TraceEvent = {
      index: execution.traceCounter++,
      timestamp: now,
      data: bufferedTrace,
    };

    execution.traceBuffer.push(entry);
    // Keep O(1) lookup indices in sync (lazy init handles hot-reloaded instances).
    if (bufferedTrace && typeof bufferedTrace === 'object') {
      const bufferedType = String(bufferedTrace.type || '');
      if (bufferedType === 'answer' || bufferedType === 'work_note' || bufferedType === 'thought_stream') {
        const sid = String(
          (bufferedType === 'answer' ? bufferedTrace.answerId : bufferedType === 'work_note' ? bufferedTrace.noteId : bufferedTrace.thoughtId) || '',
        ).trim();
        if (sid) {
          const owner = String(bufferedTrace.subAgentChatId || bufferedTrace.subAgentId || bufferedTrace.subAgent || 'main').trim();
          execution.traceStreamIndex ??= new Map();
          execution.traceStreamIndex.set(`${owner}:${bufferedType}:${sid}`, entry);
        }
      } else if (bufferedType === 'error' && String(bufferedTrace.id || '').trim()) {
        execution.traceErrorIndex ??= new Map();
        execution.traceErrorIndex.set(String(bufferedTrace.id).trim(), entry);
      } else if (bufferedType === 'context_compaction' && String(bufferedTrace.compactionId || '').trim()) {
        execution.traceCompactionIndex ??= new Map();
        execution.traceCompactionIndex.set(String(bufferedTrace.compactionId).trim(), entry);
      } else if (bufferedType === 'context_usage') {
        const uKey = contextUsageScopeKey(bufferedTrace);
        if (uKey) {
          execution.traceUsageIndex ??= new Map();
          execution.traceUsageIndex.set(uKey, entry);
        }
      } else if (bufferedType === 'progress' && String(bufferedTrace.id || '').trim()) {
        execution.traceProgressIndex ??= new Map();
        execution.traceProgressIndex.set(String(bufferedTrace.id).trim(), entry);
      } else if (bufferedType === 'task_plan') {
        const pScope = String(bufferedTrace.turnId || bufferedTrace.runId || '').trim();
        const pId = taskPlanTraceIdentity(bufferedTrace);
        const wScope = getFeedTraceWorkerScope(bufferedTrace);
        execution.tracePlanIndex ??= new Map();
        execution.tracePlanIndex.set(`${wScope}:${pId || pScope || 'default'}`, entry);
      } else if (bufferedType === 'file_preview') {
        const fpId = String(bufferedTrace.id || bufferedTrace.traceId || '').trim();
        const fpOwner = String(bufferedTrace.ownerTraceId || '').trim();
        const fpPath = String(bufferedTrace.filepath || bufferedTrace.filename || '').replace(/\\/g, '/').toLowerCase();
        const fpScope = String(bufferedTrace.turnId || bufferedTrace.runId || '').trim();
        execution.traceFilePreviewIndex ??= new Map();
        if (fpId) execution.traceFilePreviewIndex.set(`id:${fpId}`, entry);
        if (fpOwner) execution.traceFilePreviewIndex.set(`owner:${fpOwner}:${fpPath}`, entry);
        else if (fpPath && bufferedTrace.dedupe !== false) execution.traceFilePreviewIndex.set(`path:${fpScope}:${fpPath}`, entry);
      }
      if (QUERY_OWNED_ACTION_TYPES.has(bufferedType)) {
        const normalizedActionType = bufferedType.toLowerCase() === 'tool_call' ? 'command' : bufferedType.toLowerCase();
        const actionScope = String(bufferedTrace.turnId || bufferedTrace.runId || '').trim();
        execution.traceActionIndex ??= new Map();
        for (const strongKey of actionStrongOwnerKeys(bufferedTrace, actionScope)) {
          execution.traceActionIndex.set(`${normalizedActionType}:${strongKey}`, entry);
        }
      }
    }
    // Mutable stream snapshots are visible live, including real provider
    // thought text. Coalesce only their wake signal into one render frame per
    // chat; the buffer still keeps the newest cumulative snapshot immediately.
    // Boundaries, actions, errors, and terminal snapshots always wake now.
    if (
      !bufferedTrace ||
      typeof bufferedTrace !== 'object' ||
      isLiveUserVisibleTrace(bufferedTrace)
    ) {
      const traceType = String(bufferedTrace?.type || '');
      const canCoalesceWake = COALESCIBLE_LIVE_TRACE_TYPES.has(traceType) &&
        isFeedTraceOpen(bufferedTrace) &&
        Number(bufferedTrace._originTraceIdx) < entry.index;
      this.notifyTraceWaiters(
        execution.chatId,
        canCoalesceWake ? LIVE_STREAM_WAKE_WINDOW_MS : 0,
      );
    }
    if (now - execution.lastMemorySampleAt >= 1000) {
      execution.lastMemorySampleAt = now;
      execution.peakMemoryMB = Math.max(execution.peakMemoryMB || 0, this.getProcessMemoryMB());
    }

    if (normalizedTrace?.type === 'tool_call' || normalizedTrace?.type === 'action') {
      execution.toolCallCount++;
    }

    if (normalizedTrace?.complexity) {
      execution.complexity = normalizedTrace.complexity;
    }

    if (execution.traceBuffer.length > MAX_TRACE_BUFFER) {
      execution.traceBuffer = trimTraceRowsWithBoundary(execution.traceBuffer, MAX_TRACE_BUFFER, entry => entry.data);
    }

    if (persistToTaskStore) {
      const compactTrace = bufferedTrace;
      taskStore.addTrace(
        execution.chatId,
        compactTrace && typeof compactTrace === 'object'
          ? { ...compactTrace, _traceIdx: entry.index }
          : compactTrace,
        execution.runId,
      );
    }

    return entry;
  }

  private notifyTraceWaiters(chatId: string, delayMs = 0): void {
    // A development reload refreshes this singleton's prototype while live
    // executions stay in place; initialize newly added state lazily as well.
    this.traceChangeVersions ??= new Map();
    this.lastTraceWakeAt ??= new Map();
    this.traceChangeVersions.set(chatId, this.getTraceChangeVersion(chatId) + 1);
    const pendingWake = this.traceWakeTimers.get(chatId);
    if (delayMs > 0) {
      // A poll that subscribes after this append always performs a second
      // cursor/status check, so an idle chat needs neither a timer nor a wake.
      if (!this.traceWaiters.get(chatId)?.size) return;
      // The first token in a burst wakes immediately when quiet >= delayMs;
      // subsequent chunks inside that 8ms window coalesce into one wake.
      if (pendingWake) return;
      const now = Date.now();
      const lastWake = this.lastTraceWakeAt.get(chatId) || 0;
      if (now - lastWake >= delayMs) {
        this.lastTraceWakeAt.set(chatId, now);
        this.resolveTraceWaiters(chatId);
        return;
      }
      const waitMs = Math.max(1, delayMs - (now - lastWake));
      const timer = setTimeout(() => {
        this.traceWakeTimers.delete(chatId);
        this.lastTraceWakeAt.set(chatId, Date.now());
        this.resolveTraceWaiters(chatId);
      }, waitMs);
      timer.unref?.();
      this.traceWakeTimers.set(chatId, timer);
      return;
    }

    // A semantic event must not wait behind a pending text-frame wake.
    if (pendingWake) {
      clearTimeout(pendingWake);
      this.traceWakeTimers.delete(chatId);
    }
    this.lastTraceWakeAt.set(chatId, Date.now());
    this.resolveTraceWaiters(chatId);
  }

  private resolveTraceWaiters(chatId: string): void {
    const waiters = this.traceWaiters.get(chatId);
    if (!waiters?.size) return;
    this.traceWaiters.delete(chatId);
    for (const resolve of waiters) resolve();
  }

  public getTraceChangeVersion(chatId: string): number {
    return this.traceChangeVersions?.get(chatId) || 0;
  }

  /**
   * Wait until a trace/status transition may be available without spinning.
   * Poll routes use this to keep every chat live with zero idle polling CPU.
   */
  public waitForTraceChange(
    chatId: string,
    afterIndex: number,
    timeoutMs: number,
    signal?: AbortSignal,
    requestedRunId?: string,
    observedStatus = 'running',
    observedSuccessorRunId?: string,
    observedVersion?: number,
  ): Promise<void> {
    // The waiter is event-driven: appendTrace wakes it immediately. Matching
    // the route's full long-poll window reduces idle request churn across many
    // simultaneous chats without adding any latency to real activity.
    const boundedTimeout = Math.max(0, Math.min(7000, Math.floor(timeoutMs)));
    if (boundedTimeout === 0 || signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        const waiters = this.traceWaiters.get(chatId);
        waiters?.delete(finish);
        if (waiters?.size === 0) this.traceWaiters.delete(chatId);
        resolve();
      };
      const timer = setTimeout(finish, boundedTimeout);
      timer.unref?.();
      const waiters = this.traceWaiters.get(chatId) || new Set<() => void>();
      waiters.add(finish);
      this.traceWaiters.set(chatId, waiters);
      signal?.addEventListener('abort', finish, { once: true });

      // Close the subscribe-after-read race. A trace can be appended between
      // the route's initial getTraces() call and waiter registration. Recheck
      // only after registration so either this snapshot or appendTrace's
      // notification always wakes the request immediately.
      if (observedVersion !== undefined) {
        // Stream subscriptions compare a cheap event revision, including
        // queue-only changes. This also covers disk-backed recovery whose
        // status legitimately differs from the live registry's idle state.
        if (signal?.aborted || this.getTraceChangeVersion(chatId) !== observedVersion) finish();
      } else {
        const latest = this.getTraces(chatId, afterIndex, requestedRunId);
        if (signal?.aborted || latest.status !== observedStatus || latest.traces.length > 0 ||
          String(latest.successorRunId || '') !== String(observedSuccessorRunId || '')) finish();
      }
    });
  }

  /**
   * Start an agent for a specific chat. Fire-and-forget — returns immediately.
   * The agent runs in the background. UI polls via getTraces().
   */
  public startAgent(
    chatId: string,
    prompt: string,
    history: any[] = [],
    mode: MainAgentMode = 'think',
    userId: string = 'default',
    pinnedContext: any = null,
    mediaAttachments: any[] = [],
    userName: string = 'Developer',
    _preferredGeminiApiKey?: string,
    runtimeSettings?: ScopedRuntimeSettings | null,
    requestedRunId?: string,
    desktopAdmissionEpoch?: number,
    fromFollowUpQueue = false,
  ): { status: 'started' | 'already_running' | 'no_keys' | 'cancelled'; chatId: string; runId?: string; message: string } {

    if (isRewinding(chatId)) {
      return { status: 'cancelled', chatId, message: 'Wait for the chat to finish rewinding.' };
    }
    if (isManualCompactionActive(chatId) && !this.isRunning(chatId)) {
      return { status: 'cancelled', chatId, message: 'Context is compacting. Please send your message again when it finishes.' };
    }
    // A queued user message or Proxy successor may reuse the preceding run's
    // pinned context. Scheduling belongs only to the claimed occurrence.
    if (pinnedContext?.triggerSource === 'scheduled_task' && !requestedRunId?.startsWith('scheduled_run_')) {
      pinnedContext = {
        ...pinnedContext,
        ...pinnedContext.scheduledChatModes,
        triggerSource: undefined,
        triggerDelegatedBy: undefined,
        scheduledTaskId: undefined,
        scheduledTaskMode: undefined,
        scheduledChatModes: undefined,
        ...(pinnedContext.autonomy ? { autonomy: { ...pinnedContext.autonomy, scheduled: undefined } } : {}),
      };
    }
    const source = String(pinnedContext?.triggerSource || '').trim();
    const allowedBackgroundStart = Boolean(this.desktopClosePolicy && (
      (this.desktopClosePolicy.keepScheduled && (source === 'scheduled_task' || pinnedContext?.scheduledTaskId)) ||
      (this.desktopClosePolicy.keepChannels && source === 'gateway')
    ));
    if (!allowedBackgroundStart && this.isDesktopHumanAdmissionBlocked(desktopAdmissionEpoch)) {
      return { status: 'cancelled', chatId, runId: requestedRunId, message: 'This request was stopped when the app window closed.' };
    }

    // Check if this chat already has a running agent
    const existing = this.executions.get(chatId);
    // The caller-provided run ID is an idempotency key. A retried start request
    // must reconnect to the original run instead of duplicating the task or
    // accidentally converting the same prompt into live steering.
    if (existing && requestedRunId && existing.runId === requestedRunId) {
      return {
        status: 'started',
        chatId,
        runId: existing.runId,
        message: existing.status === 'running'
          ? 'Agent run already accepted'
          : 'Agent run already finished',
      };
    }
    const archivedRequestedExecution = requestedRunId
      ? this.getArchivedExecution(chatId, requestedRunId)
      : undefined;
    if (archivedRequestedExecution) {
      return {
        status: 'started',
        chatId,
        runId: archivedRequestedExecution.runId,
        message: 'Agent run already finished',
      };
    }
    const pendingCancellation = this.pendingRunCancellations.get(chatId);
    if (pendingCancellation && pendingCancellation.expiresAt <= Date.now()) {
      this.pendingRunCancellations.delete(chatId);
    } else if (
      pendingCancellation &&
      (!pendingCancellation.runId || pendingCancellation.runId === requestedRunId)
    ) {
      this.pendingRunCancellations.delete(chatId);
      return {
        status: 'cancelled',
        chatId,
        runId: requestedRunId,
        message: 'This run was stopped before it finished starting.',
      };
    }
    if (existing && !existing.settled) {
      return {
        status: 'already_running',
        chatId,
        runId: existing.runId,
        message: existing.status === 'running'
          ? 'Agent is already running for this chat'
          : 'The previous run is still shutting down. Try again in a moment.',
      };
    }

    if (typeof pinnedContext?.planMode === 'boolean') setRuntimePlanMode(chatId, pinnedContext.planMode);
    if (typeof pinnedContext?.swarmMode === 'boolean') setRuntimeSwarmMode(chatId, pinnedContext.swarmMode);

    let proxyControl = initializeProxyControl(chatId, pinnedContext?.autonomy);
    if (proxyControl.followChatModel && isModelProvider(pinnedContext?.selectedModelProvider) && pinnedContext?.selectedModelName) {
      const selection = modelEntryKey(pinnedContext.selectedModelProvider, pinnedContext.selectedModelName);
      if (proxyControl.modelSelection !== selection) {
        // Avoid synchronous proxy-control disk writes (+ backup/rename) on every
        // normal chat start and model switch when autonomous Proxy is off.
        proxyControl = proxyControl.enabled
          ? updateProxyControl(chatId, { modelSelection: selection })
          : { ...proxyControl, modelSelection: selection };
      }
    }
    if (pinnedContext?.autonomy || proxyControl.enabled) {
      pinnedContext = {
        ...(pinnedContext || {}),
        autonomy: {
          ...(pinnedContext?.autonomy || {}),
          enabled: proxyControl.enabled,
          paused: proxyControl.paused,
          intervention: proxyControl.intervention,
          proxyModelSelection: proxyControl.modelSelection,
        },
      };
    }

    // A turn-scoped provider/model selection is authoritative for admission as
    // well as execution.  Using only `mode` here can lease a Gemini key and
    // reject an otherwise valid OpenAI-compatible run before the orchestrator
    // ever gets a chance to select the requested provider.
    const pinnedProvider = typeof pinnedContext?.selectedModelProvider === 'string'
      && isModelProvider(pinnedContext.selectedModelProvider)
      ? pinnedContext.selectedModelProvider
      : '';
    const admissionMode = pinnedProvider
      ? MODEL_PROVIDER_MODE[pinnedProvider as keyof typeof MODEL_PROVIDER_MODE]
      : mode;
    const modelConfig = getMainAgentModelConfig(admissionMode, runtimeSettings);
    const isExternalProvider = modelConfig.provider !== 'gemini';
    const scopedGeminiKeys = runtimeSettings?.apiKeys?.gemini || [];
    const preferredGeminiApiKey = _preferredGeminiApiKey || runtimeSettings?.preferredGeminiApiKey || scopedGeminiKeys[0] || '';

    // Try to lease a Gemini API key only for Gemini runs. External providers use their own
    // keys and should not be blocked by the Gemini key pool.
    let lease: KeyLease | null = null;
    if (!isExternalProvider) {
      if (preferredGeminiApiKey) {
        lease = apiKeyPool.leaseSpecificKey(chatId, preferredGeminiApiKey, 'main_agent');
      }

      if (!lease) {
        for (const key of scopedGeminiKeys) {
          lease = apiKeyPool.leaseSpecificKey(chatId, key, 'main_agent');
          if (lease) break;
        }
      }

      if (!lease) {
        lease = apiKeyPool.leaseKey(chatId, 'main_agent');
      }
    }
    if (!isExternalProvider && !lease) {
      return { status: 'no_keys', chatId, message: 'All API keys are currently in use. Try again in a moment.' };
    }

    // Create the execution record
    const hasExactPinnedModel = typeof pinnedContext?.selectedModelName === 'string'
      && pinnedContext.selectedModelName.trim().length > 0
      && isModelProvider(pinnedContext?.selectedModelProvider);
    const execution: AgentExecution = {
      chatId,
      runId: requestedRunId || randomUUID(),
      activeTurnId: '',
      activeAuxiliaryTurnIds: new Map(),
      prompt,
      status: 'running',
      phase: 'preparing',
      startedAt: Date.now(),
      traceBuffer: [],
      traceCounter: 0,
      traceOwnerTurns: new Map<string, string>(),
      traceOwnerAuxiliaryTurns: new Map<string, string>(),
      traceStreamIndex: new Map<string, TraceEvent>(),
      traceErrorIndex: new Map<string, TraceEvent>(),
      traceCompactionIndex: new Map<string, TraceEvent>(),
      traceUsageIndex: new Map<string, TraceEvent>(),
      traceProgressIndex: new Map<string, TraceEvent>(),
      tracePlanIndex: new Map<string, TraceEvent>(),
      traceActionIndex: new Map<string, TraceEvent>(),
      traceFilePreviewIndex: new Map<string, TraceEvent>(),
      finalAnswer: '',
      cancelled: false,
      abortController: new AbortController(),
      settled: false,
      settledWaiters: new Set<() => void>(),
      keyLeaseId: isExternalProvider ? modelConfig.provider : chatId,
      mode,
      promise: Promise.resolve(), // Placeholder, replaced below
      steeringQueue: [],
      acceptedSteeringIds: new Set<string>(),
      steerReceipts: new Map<string, LiveSteerStatus>(),
      inFlightSteerIds: new Set<string>(),
      // Execution metrics
      toolCallCount: 0,
      effectiveModel: hasExactPinnedModel
        ? pinnedContext.selectedModelName.trim()
        : modelConfig.modelName,
      complexity: 'unknown',
      peakMemoryMB: 0,
      lastMemorySampleAt: 0,
      launchSpec: {
        history,
        mode,
        userId,
        pinnedContext,
        mediaAttachments,
        userName,
        runtimeSettings,
      },
    };
    execution.activeTurnId = execution.runId;
    this.clearQueueRetry(chatId);
    // Adopt any steers parked before this execution registered (steerWhenReady during startup).
    const parked = this.drainParkedSteers(chatId, execution.runId);
    if (parked.length > 0) {
      for (const item of parked) {
        if (execution.acceptedSteeringIds.has(item.id)) continue;
        execution.acceptedSteeringIds.add(item.id);
        execution.steeringQueue.push(item);
        execution.steerReceipts.set(item.id, 'pending');
      }
      execution.steeringQueue.sort((left, right) => left.createdAt - right.createdAt);
    }

    // Make the new run authoritative before emitting its first trace. A
    // completed predecessor remains in the map until this replacement; if
    // registration happens later, onTrace correctly treats the successor's
    // opening user_action as stale and drops it from the live feed.
    if (existing?.settled) this.archiveExecution(existing);
    this.executions.set(chatId, execution);
    notifyDesktopWork('agents');

    let terminalPersistence: Promise<void> = Promise.resolve();
    let completedScheduledWorker = false;
    // Build the trace callback that writes to the buffer
    const onTrace = (traceEvent: any) => {
      if (traceEvent?.type === 'sub_agent_complete' && traceEvent.agentStatus === 'completed') {
        completedScheduledWorker = true;
      }
      if (traceEvent && typeof traceEvent === 'object') {
        const reportedRunId = String(traceEvent.runId || '').trim();
        const reportedTurnId = String(traceEvent.turnId || '').trim();
        traceEvent = {
          ...traceEvent,
          ...(reportedRunId && reportedRunId !== execution.runId
            ? { originRunId: reportedRunId }
            : {}),
          ownerChatId: chatId,
          runId: execution.runId,
          // appendTrace resolves absent turn ownership, including locking a
          // late tool result to the turn where its owner action started.
          ...(reportedTurnId ? { turnId: reportedTurnId } : { turnId: undefined }),
        };
      }
      const isConsoleTrace = traceEvent?.type === 'console_output';
      if (!isConsoleTrace || traceEvent?.isStreaming === false) {
        const runtimeTraceEvent = isConsoleTrace
          ? (() => {
            const { output: _output, content: _content, outputPreview: _outputPreview, ...metadata } = traceEvent;
            return metadata;
          })()
          : traceEvent;
        writeRuntimeTrace('agent_trace', {
          chatId,
          event: runtimeTraceEvent,
        });
      }
      // Check per-chat cancellation
      if (execution.cancelled || execution.status !== 'running') {
        // Stop can win the race with the journal commit or its abort handler.
        // Only the closing receipt for an already advertised transaction may
        // amend that execution after termination. appendTrace scopes the disk
        // write to this run even if a successor already owns the chat.
        const closingPhase = isTerminalContextCompaction(traceEvent);
        const committedUsage = traceEvent?.type === 'context_usage' && traceEvent.contextReplaced === true;
        const closingQuestion = traceEvent?.type === 'ask_user' && traceEvent.responseKey &&
          getAskUserStatus(traceEvent) !== 'pending' && execution.traceBuffer.some(({ data }) =>
            data?.responseKey === traceEvent.responseKey && isPendingAskUser(data));
        if (closingQuestion || (closingPhase || committedUsage) && traceEvent.compactionId && execution.traceBuffer.some(({ data }) =>
          data?.chatId === traceEvent.chatId && (closingPhase
            ? isPendingContextCompaction(data) && data.compactionId === traceEvent.compactionId
            : data.type === 'context_usage' && data.contextRequestId === traceEvent.contextRequestId))) {
          this.appendTrace(execution, traceEvent, !pinnedContext?.disableTaskStore);
        }
        return;
      }
      const currentExecution = this.executions.get(chatId);
      if (currentExecution && currentExecution !== execution) return;

      // Enrich custom agent traces
      if (pinnedContext?.agentRuntime === 'custom_agent' && pinnedContext?.customAgentId) {
        if (traceEvent && typeof traceEvent === 'object') {
          const customAgentName = String(
            pinnedContext.customAgentName
            || pinnedContext.agentName
            || pinnedContext.customAgentId,
          ).trim();
          const traceType = String(traceEvent.type || '');
          const isRealChildTrace = Boolean(
            traceEvent.subAgentId
            || traceEvent.subAgentChatId
            || traceEvent.auxiliaryRuntime
            || /^sub_agent_/.test(traceType)
            || ['inter_agent_comm', 'inter_agent_message'].includes(traceType),
          );
          const { subAgent: _ownedSubAgent, ...customTrace } = traceEvent;
          traceEvent = {
            ...(isRealChildTrace ? traceEvent : customTrace),
            customAgentId: pinnedContext.customAgentId,
            agentRuntime: 'custom_agent',
            agentName: isRealChildTrace
              ? String(traceEvent.agentName || traceEvent.subAgent || customAgentName)
              : customAgentName,
          };
        }
      }

      // Only the owning runtime can commit completion. A closed answer alone
      // is insufficient: providers also close provisional text before tools.
      const completesResponse = traceEvent?.responseComplete === true &&
        !traceEvent.subAgent && !traceEvent.subAgentId && !traceEvent.subAgentChatId &&
        !traceEvent.isSubAgent && !traceEvent.auxiliaryRuntime &&
        (!traceEvent.turnId || traceEvent.turnId === execution.activeTurnId);
      if (completesResponse && traceEvent.type === 'done') {
        publishTerminalResponse(
          String(traceEvent.data?.finalAnswer || ''),
          traceEvent.status === 'stopped' ? 'stopped' : traceEvent.status === 'failed' ? 'failed' : 'completed',
          traceEvent.data,
        );
        return;
      }
      this.appendTrace(execution, traceEvent, !pinnedContext?.disableTaskStore);
      if (completesResponse && traceEvent.type === 'answer') {
        publishTerminalResponse(String(traceEvent.text || ''), 'completed');
        return;
      }
      if (execution.orchestratorProjectId) {
        observeUserProxy(execution.orchestratorProjectId, traceEvent);
      }
    };

    const finishSnoozableRun = registerSnoozableThreadRun(chatId, execution.runId, execution.abortController.signal, trace => {
      this.appendTrace(execution, {
        ...trace,
        ownerChatId: chatId,
        turnId: execution.activeTurnId,
      }, !pinnedContext?.disableTaskStore);
    });

    const preserveUndrainedHumanSteering = () => {
      const pending = execution.steeringQueue.splice(0);
      const humanMessages = pending.filter(item => item.metadata?._autonomyProxy !== true);
      if (humanMessages.length > 0) {
        const last = humanMessages[humanMessages.length - 1];
        const admission = this.queueUserFollowUp(
          chatId, humanMessages.map(item => item.text).join('\n\n'),
          humanMessages.flatMap(item => item.metadata?.attachments || []),
          `steering-turn-${last.id}`, humanMessages[0].createdAt,
          undefined, humanMessages.map(item => ({
            id: item.id, text: item.text, attachments: item.metadata?.attachments || [], createdAt: item.createdAt,
          })),
        );
        if (!admission.accepted) execution.steeringQueue.push(...humanMessages);
      }
      for (const item of pending) {
        if (item.metadata?._autonomyProxy === true) {
          // Proxy guidance accepted after Main's last safe model boundary is
          // still real work. Preserve it as an explicitly Proxy-owned
          // successor instead of silently reporting it as delivered and then
          // discarding it during completion cleanup.
          this.queueProxyTask(
            chatId,
            item.text,
            String(item.metadata?.proxyReason || 'Proxy guidance arrived after the current run completed.'),
          );
          continue;
        }
      }
    };

    const publishTerminalResponse = (
      text: string,
      status: 'completed' | 'failed' | 'stopped',
      response?: Record<string, any>,
    ) => {
      if (execution.status !== 'running' || execution.cancelled) return;
      execution.finalAnswer = text;
      execution.status = status;
      execution.phase = 'settling';
      execution.waitingReason = undefined;
      execution.completedAt = Date.now();
      finishSnoozableRun?.();
      if (status === 'failed') execution.error = text;
      preserveUndrainedHumanSteering();
      const completedProxyTaskId = execution.launchSpec.pinnedContext?.autonomy?.proxyTaskId;
      if (completedProxyTaskId) {
        try { completeProxyTask(chatId, completedProxyTaskId, execution.runId, status, text); }
        catch (error) { console.warn('[AgentRegistry] Could not save the delegated task result.', error); }
      }
      if (execution.orchestratorProjectId) {
        try { stopUserProxyRuntime(execution.orchestratorProjectId); } catch { }
      }
      const terminalType = status === 'failed' ? 'error' : 'done';
      const detail = status === 'failed'
        ? text.replace(/^Agent (?:Execution Failed|Builder failed)\s*:\s*/i, '').trim()
        : '';
      this.appendTrace(execution, {
        id: `run-terminal:${ execution.runId }:${ execution.activeTurnId || execution.runId }:${ terminalType }`,
        type: terminalType,
        ...(detail ? { text: detail, detail } : {}),
        ...(response?.limitDetails && typeof response.limitDetails === 'object' ? { limitDetails: response.limitDetails } : {}),
        data: response || { finalAnswer: text, success: status === 'completed' },
        status,
        mainTurnTerminal: true,
        ownerChatId: chatId,
        runId: execution.runId,
        turnId: execution.activeTurnId || execution.runId,
        timestamp: execution.completedAt,
        endTime: execution.completedAt,
      }, !pinnedContext?.disableTaskStore);
      this.notifyTraceWaiters(chatId);
      // Start durable result persistence at the same boundary as the live
      // result. Keep the execution lease until the pipeline finishes cleanup.
      if (!pinnedContext?.disableTaskStore) {
        terminalPersistence = taskStore.completeTask(chatId, text, status === 'completed', status, execution.runId)
          .catch(error => console.warn('[AgentRegistry] Could not persist terminal response:', error));
      }
    };

    const proxyOrigin = pinnedContext?.autonomy?.origin === 'proxy_manager';
    const triggerSource = String(pinnedContext?.triggerSource || '').trim();
    const triggerDelegatedBy = String(pinnedContext?.triggerDelegatedBy || '').trim();
    const interactive = !proxyOrigin && !pinnedContext?.scheduledTaskId && (!triggerSource || triggerSource === 'human');
    const codingAgent = getCodingMode(pinnedContext?.agentProfile)?.id;
    const agentType = pinnedContext?.agentRuntime === 'agent_builder' ? 'builder'
      : pinnedContext?.flowId ? 'flow' : pinnedContext?.agentRuntime === 'custom_agent' ? 'custom' : codingAgent ?? 'general';
    const telemetry = beginTelemetryTurn(JSON.stringify(['agent', chatId, execution.runId]), {
      mode: 'agent', provider: modelConfig.provider, model: execution.effectiveModel,
      feature: pinnedContext?.agentRuntime === 'agent_builder' ? 'builder' : undefined,
      effort: pinnedContext?.thinkingLevel, permissions: normalizeChatPermissionMode(pinnedContext?.permissionMode),
      origin: proxyOrigin ? 'proxy' : pinnedContext?.scheduledTaskId || triggerSource === 'scheduled_task' ? 'scheduled'
        : triggerSource === 'gateway' ? 'gateway' : !triggerSource || triggerSource === 'human' ? 'interactive' : 'background',
    }, {
      hasInput: Boolean(prompt.trim()), attachmentCount: mediaAttachments.length, hasModel: Boolean(execution.effectiveModel),
      hasCwd: Boolean(pinnedContext?.workspacePath || pinnedContext?.paths?.length),
      workspace: pinnedContext?.workspacePath ? 'folder' : undefined,
      workspaceStrategy: pinnedContext?.runLocation,
      interactionMode: pinnedContext?.planMode === true ? 'plan' : 'agent',
      agentType,
      workspaceView: interactive ? pinnedContext?.telemetryWorkspaceView : undefined,
      channelPlatform: triggerSource === 'gateway' && pinnedContext?.source === 'telegram-bot' ? 'telegram' : undefined,
    }, interactive ? chatId : undefined);
    execution.telemetrySessionActive = telemetry.hasSession;
    // Every Main run begins with the same canonical user boundary. Human runs
    // may already have an optimistic local bubble; the client upserts this
    // server-owned trace by run ID. Proxy-started work therefore follows the
    // exact same transcript route instead of relying on a special feed path.
    const runUserEvent = {
      type: 'user_action',
      admissionId: execution.runId,
      ...(fromFollowUpQueue ? { isSteered: true } : {}),
      _queuedFollowUp: false,
      id: proxyOrigin
        ? `proxy-task-${pinnedContext?.autonomy?.proxyTaskId || execution.runId}`
        : `user-turn-${execution.runId}`,
      text: proxyOrigin
        ? String(pinnedContext?.autonomy?.proxyTaskPrompt || prompt)
        : getVisibleRunPrompt(prompt),
      source: proxyOrigin ? 'proxy_manager' : triggerSource || 'human',
      delegatedBy: proxyOrigin ? 'Side Proxy-Agent' : triggerDelegatedBy || undefined,
      proxyTaskId: proxyOrigin ? pinnedContext?.autonomy?.proxyTaskId : undefined,
      scheduledTaskId: pinnedContext?.scheduledTaskId || undefined,
      modelSelection: pinnedContext?.selectedModelProvider && pinnedContext?.selectedModelName
        ? `${ String(pinnedContext.selectedModelProvider) }:${ String(pinnedContext.selectedModelName) }`
        : undefined,
      selectedModelProvider: pinnedContext?.selectedModelProvider || undefined,
      selectedModelName: pinnedContext?.selectedModelName || undefined,
      thinkingLevel: pinnedContext?.thinkingLevel || undefined,
      selectedAgentId: getCodingMode(pinnedContext?.agentProfile)?.id || pinnedContext?.customAgentId || pinnedContext?.agentId || null,
      selectedAgentName: getCodingMode(pinnedContext?.agentProfile)?.label || pinnedContext?.customAgentName || pinnedContext?.agentName || 'General',
      agentProfile: getCodingMode(pinnedContext?.agentProfile)?.profile,
      chatMode: false,
      attachments: mediaAttachments,
      runId: execution.runId,
      turnId: execution.runId,
      ...(Array.isArray(pinnedContext?.steeringMessages) && pinnedContext.steeringMessages.length > 0 ? {
        steeringMessages: pinnedContext.steeringMessages,
        steeringIds: pinnedContext.steeringMessages.map((item: { id: string }) => item.id),
        deliveryState: 'applied',
      } : {}),
      startTime: execution.startedAt,
      endTime: execution.startedAt,
      timestamp: execution.startedAt,
    };
    onTrace(runUserEvent);

    // Fire-and-forget execution
    execution.promise = telemetry.run(async () => {
      let terminalStatus: AgentExecution['status'] = 'failed';
      let scope: string | undefined;
      const persistTerminalContext = async () => {
        if (!scope) return;
        try {
          const fabric = await getContextFabricForChat(scope);
          fabric.recordAssistantResponse(
            execution.finalAnswer,
            terminalStatus === 'completed'
              ? 'completed'
              : terminalStatus === 'stopped'
                ? 'stopped'
                : 'failed',
            execution.runId,
          );
          await fabric.flush();
        } catch {
          // Chat persistence and the provider result remain authoritative if
          // the continuity index is temporarily unavailable.
        }
      };
      try {
        // Create a dedicated orchestrator for this chat
        scope = await loadConversationScope(chatId);
        const orchestrator = new AgentOrchestrator();

        // Pre-process media (same logic as chat route)
        const fs = require('fs-extra');
        const path = require('path');
        const { randomUUID } = require('crypto');

        const workspaceTemp = getEterxWorkspaceDir('temp');
        const hasMediaAttachments = !!(mediaAttachments && mediaAttachments.length > 0);
        if (hasMediaAttachments) await fs.ensureDir(workspaceTemp);

        const resolveUnder = (rootPath: string, ...segments: string[]) => {
          const root = path.resolve(rootPath);
          const resolved = path.resolve(root, ...segments);
          const relative = path.relative(root, resolved);
          if (relative && (relative.startsWith('..') || path.isAbsolute(relative))) {
            throw new Error(`Blocked temp path traversal: ${resolved}`);
          }
          return resolved;
        };

        const mediaFiles: { id?: string, path: string, mimeType: string, name: string, fileUri?: string }[] = [];
        const usedMediaNames = new Set<string>();

        const normalizeMediaName = (value: any) => {
          const rawName = String(value || '').trim() || `upload_${ Date.now() }`;
          const safeName = rawName
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
            .replace(/\s+/g, ' ')
            .trim() || `upload_${ Date.now() }`;
          const ext = path.extname(safeName);
          const stem = path.basename(safeName, ext).slice(0, 140) || 'upload';
          return `${ stem }${ ext }`;
        };

        const reserveMediaName = (candidateName: string) => {
          const safeName = normalizeMediaName(candidateName);
          if (!usedMediaNames.has(safeName)) {
            usedMediaNames.add(safeName);
            return safeName;
          }

          const ext = path.extname(safeName);
          const stem = path.basename(safeName, ext);
          let counter = 2;
          let uniqueName = `${ stem }_${ counter }${ ext }`;
          while (usedMediaNames.has(uniqueName)) {
            counter++;
            uniqueName = `${ stem }_${ counter }${ ext }`;
          }
          usedMediaNames.add(uniqueName);
          return uniqueName;
        };

        const isInsideWorkspaceTemp = (candidatePath: string) => {
          try {
            const resolvedPath = path.resolve(candidatePath);
            const resolvedTemp = path.resolve(workspaceTemp);
            return resolvedPath === resolvedTemp || resolvedPath.startsWith(`${ resolvedTemp }${ path.sep }`);
          } catch {
            return false;
          }
        };

        const getRunScopedMediaName = (att: any, index: number, sourcePath?: string) => {
          if (sourcePath && isInsideWorkspaceTemp(sourcePath)) {
            return reserveMediaName(path.basename(sourcePath));
          }

          const baseName = normalizeMediaName(att?.name || (sourcePath ? path.basename(sourcePath) : '') || `upload_${ index }`);
          const uniquePrefix = `${ Date.now() }_${ index }_${ randomUUID().slice(0, 8) }`;
          return reserveMediaName(`${ uniquePrefix }_${ baseName }`);
        };

        if (hasMediaAttachments) {
          for (let attachmentIndex = 0; attachmentIndex < mediaAttachments.length; attachmentIndex++) {
            const att = mediaAttachments[attachmentIndex];
            const mimeType = normalizeAttachmentMime(
              att.name || att.path || `attachment_${attachmentIndex}`,
              att.mimeType,
            );

            if (att.path && await fs.pathExists(att.path)) {
              const sourcePath = path.resolve(att.path);
              const safeName = getRunScopedMediaName(att, attachmentIndex, sourcePath);
              const destPath = isInsideWorkspaceTemp(sourcePath) ? sourcePath : resolveUnder(workspaceTemp, safeName);

              if (sourcePath !== destPath) {
                await fs.copyFile(sourcePath, destPath);
              }
              mediaFiles.push({ id: String(att?.id || ''), path: destPath, mimeType, name: safeName });
            } else if (att.data || att.inlineData) {
              const b64 = att.data || (att.inlineData?.data) || att.inlineData;
              if (typeof b64 === 'string') {
                const safeName = getRunScopedMediaName(att, attachmentIndex);
                const destPath = resolveUnder(workspaceTemp, safeName);
                await fs.writeFile(destPath, Buffer.from(b64, 'base64'));
                mediaFiles.push({ id: String(att?.id || ''), path: destPath, mimeType, name: safeName });
              }
            } else if (att.fileUri) {
              const safeName = getRunScopedMediaName(att, attachmentIndex, att.path);
              const destPath = resolveUnder(workspaceTemp, safeName);
              if (att.path) {
                try { await fs.copyFile(att.path, destPath); } catch { }
              }
              const filePath = await fs.pathExists(destPath) ? destPath : (att.path || destPath);
              if (await fs.pathExists(filePath)) {
                mediaFiles.push({ id: String(att?.id || ''), path: filePath, mimeType, name: safeName });
              }
            }
          }
        }

        // Keep every attachment as the original file. Provider adapters below
        // decide how to upload it; nothing is downgraded to extracted text or
        // a path-only fallback here.
        const pastedReferences = mediaFiles.filter(isPastedText);
        // Large clipboard text is explicitly read on demand. Keep its bytes
        // out of every provider's native upload and initial prompt content.
        for (let index = mediaFiles.length - 1; index >= 0; index--) {
          if (isPastedText(mediaFiles[index])) mediaFiles.splice(index, 1);
        }
        const currentGeminiNativeFiles = [...mediaFiles];

        // The chat-media store resolves current and explicitly referenced prior
        // assets into this list. Keep the original files available to the
        // provider for the complete selected media context.
        const geminiNativeFiles = [...currentGeminiNativeFiles];
        if (currentGeminiNativeFiles.length > 0) {
          console.log(`[AgentRegistry] Media context: ${ currentGeminiNativeFiles.length } current attachment(s), 0 recalled`);
        }

        // ═══════════════════════════════════════════════════════════
        // Upload every file through the leased provider key. This keeps image
        // attachments and office documents on the provider's native Files API
        // path instead of converting them in the renderer or extracting text.
        // ═══════════════════════════════════════════════════════════
        const uploadedImageParts: { fileData: { fileUri: string, mimeType: string } }[] = [];
        if (!isExternalProvider) {
          const geminiAI = new (require('@google/genai').GoogleGenAI)({ apiKey: lease!.apiKey });
        for (const file of geminiNativeFiles) {
          try {
            if (!await fs.pathExists(file.path)) {
              throw new Error(`Attachment file not found: ${ file.path }`);
            }

            console.log(`[AgentRegistry] Preparing media via Files API: ${ file.name } (${ file.mimeType })`);
            const uploadResult = await geminiAI.files.upload({
              file: file.path,
              config: { mimeType: file.mimeType }
            });

            if (uploadResult && uploadResult.uri) {
              file.fileUri = uploadResult.uri; // Save URI back to the object
              uploadedImageParts.push({ fileData: { fileUri: uploadResult.uri, mimeType: uploadResult.mimeType || file.mimeType } });
              console.log(`[AgentRegistry] ✅ Uploaded: ${ uploadResult.name } → ${ uploadResult.uri }`);
            } else {
              throw new Error(`Provider did not return a file URI for ${ file.name }`);
            }
          } catch (uploadErr: any) {
            const message = uploadErr?.message || String(uploadErr);
            console.error(`[AgentRegistry] Attachment upload failed for ${ file.name }: ${ message }`);
            throw new Error(`ATTACHMENT_PREPARATION_FAILED: ${ file.name } could not be uploaded through the selected provider.`);
          }
        }
        }

        // The vault persists original bytes, never provider file URIs. A fresh
        // provider URI is created above for each run's leased key.

        // Build enriched prompt with file context
        let enrichedPrompt = pastedTextManifest(pastedReferences);
        if (geminiNativeFiles.length > 0) {
          const fileList = geminiNativeFiles.map(f => `  • ${ f.name } (${ f.mimeType })${ f.fileUri ? ' [UPLOADED ✓]' : '' }`).join('\n');
          enrichedPrompt += `[USER ATTACHED FILES]\nThe following original files are attached through the selected provider's native file/media input:\n${ fileList }\n\nDo not replace these attachments with extracted text or a local-path fallback. Analyze the native file/media inputs when the user asks about them.\n\n`;
          enrichedPrompt += `[ATTACHMENT ORDER]\n${ geminiNativeFiles.map((file, index) => `Attachment ${ index + 1 }: ${ file.name }${ (file as any).id ? ` [${ (file as any).id }]` : '' }`).join('\n') }\nUse this order and stable ID when the user refers to a specific earlier asset.\n\n`;
        }
        // If images are present, add explicit analysis instruction
        const attachedImageCount = geminiNativeFiles.filter(f => String(f.mimeType || '').startsWith('image/')).length;
        if (!isExternalProvider && attachedImageCount > 0) {
          enrichedPrompt += `[MULTIMODAL CONTEXT] ${ attachedImageCount } image(s) were supplied through native media input. Use the actual visible content when it is relevant to the request. If an image is unavailable, unreadable or lacks the required detail, state that specific limitation; do not infer pixels from its filename or claim to see an image that was not delivered.\n\n`;
        }

        enrichedPrompt += `[USER REQUEST]\n${ prompt }`;

        // Create TaskStore entry
        if (!pinnedContext?.disableTaskStore) {
          await taskStore.createTask(chatId, prompt, execution.runId);
          taskStore.addTrace(chatId, { ...runUserEvent, _traceIdx: 0 }, execution.runId);
        }

        // Execute the pipeline with per-chat API key
        // Pass uploadedImageParts as the media payload (replaces old imageBackupParts)
        await waitForThreadResume({ chatId, runId: execution.runId, abortSignal: execution.abortController.signal });
        const projectId = pinnedContext?.telegram?.chatId
          ? `telegram-${ pinnedContext.telegram.chatId }`
          : chatId;
        execution.orchestratorProjectId = projectId;
        // Controls can change while Main is preparing its model and attachments.
        // Start the supervisor with the latest controls, not the admission snapshot.
        const latestProxyControl = readProxyControl(chatId);
        const scheduledAutonomy = pinnedContext?.triggerSource === 'scheduled_task' && pinnedContext?.autonomy?.scheduled === true;
        const proxyContext = {
          ...(pinnedContext || {}),
          autonomy: {
            ...(pinnedContext?.autonomy || {}),
            enabled: scheduledAutonomy || latestProxyControl.enabled,
            paused: !scheduledAutonomy && latestProxyControl.paused,
            intervention: latestProxyControl.intervention,
            proxyModelSelection: latestProxyControl.modelSelection,
          },
        };
        const autonomyEnabled = proxyContext.autonomy.enabled;
        const proxyLease = autonomyEnabled && !isExternalProvider
          ? apiKeyPool.leaseSubAgentKey(chatId, 'user_proxy')
          : null;
        const selectedProxyModel = latestProxyControl.modelSelection;
        const proxyModelEntry = parseModelEntryKey(selectedProxyModel);
        const proxyRuntimeSettings: ScopedRuntimeSettings | null | undefined = proxyModelEntry && runtimeSettings
          ? { ...runtimeSettings, modelOverrides: { ...runtimeSettings.modelOverrides, [proxyModelEntry.provider]: proxyModelEntry.modelId } }
          : runtimeSettings;
        const proxyRuntimeMode = proxyModelEntry ? MODEL_PROVIDER_MODE[proxyModelEntry.provider] : mode;
        const selectedProxyApiKey = proxyModelEntry
          ? getScopedRuntimeApiKey(proxyRuntimeSettings || buildScopedRuntimeSettings(), proxyModelEntry.provider)
          : '';
        const userProxyRuntime = startUserProxyRuntime({
          context: {
            ...proxyContext,
            projectId,
            selectedModelMode: mode,
          } as any,
          objective: prompt,
          mode: proxyRuntimeMode,
          apiKey: proxyModelEntry ? selectedProxyApiKey : (isExternalProvider
            ? getScopedRuntimeApiKey(proxyRuntimeSettings || buildScopedRuntimeSettings(), modelConfig.provider)
            : proxyLease?.apiKey || lease?.apiKey || ''),
          runtimeSettings: proxyRuntimeSettings,
          history,
          attachments: mediaAttachments,
          onTrace: trace => onTrace(trace && typeof trace === 'object'
            ? { ...trace, auxiliaryRuntime: true, contextOwner: 'user_proxy' }
            : trace),
          steer: (message, metadata) => this.addSteeringMessage(chatId, message, undefined, metadata),
          stopMain: (reason, metadata) => this.stopAgent(chatId, reason, metadata),
          queueNext: (message, rationale) => this.queueProxyTask(chatId, message, rationale).accepted,
        });
        if (userProxyRuntime) {
          for (const dormant of claimDormantProxyDirectives(chatId)) {
            userProxyRuntime.receiveManagerDirective({
              message: dormant.message,
              target: dormant.target,
              timing: dormant.scope === 'next_task' ? 'now' : dormant.timing,
              intent: dormant.intent,
              rationale: dormant.rationale,
              requestedAction: dormant.requestedAction,
              urgency: dormant.urgency,
              expiresAt: dormant.expiresAt,
              activationCondition: dormant.activationCondition,
              scope: dormant.scope,
              supersedesDirectiveId: dormant.supersedesDirectiveId,
            });
          }
        }
        const providerMediaFiles = isExternalProvider ? mediaFiles : geminiNativeFiles;
        execution.phase = 'starting';
        const response = await runWithToolApprovals({
          chatId,
          sessionId: String(pinnedContext?.agentSessionId || ''),
          mode: normalizeChatPermissionMode(pinnedContext?.permissionMode),
          signal: execution.abortController.signal,
        }, () => {
          execution.phase = 'running';
          return orchestrator.executePipeline(
          userId,
          projectId,
          enrichedPrompt,
          history,
          onTrace,
          mode,
          {
            ...(pinnedContext || {}),
            conversationScopeId: projectId === chatId ? scope : projectId,
            autonomy: proxyContext.autonomy,
            // Preserve the original user text separately from file/routing
            // envelopes. This is assigned here, not accepted from the client.
            visibleUserRequest: prompt,
            ownerChatId: chatId,
            runId: execution.runId,
            turnId: execution.activeTurnId || execution.runId,
            // Long-lived workers can outlast a steering boundary. Resolve the
            // owner when an event is produced instead of freezing the first
            // turn in the pipeline context.
            getActiveTurnId: () => execution.activeTurnId || execution.runId,
            getActiveAuxiliaryTurnId: (identity: string) => {
              const normalizedIdentity = String(identity || '').trim();
              if (!normalizedIdentity) return '';
              const direct = execution.activeAuxiliaryTurnIds.get(normalizedIdentity);
              if (direct) return direct;
              for (const [knownIdentity, activeTurnId] of execution.activeAuxiliaryTurnIds.entries()) {
                if (
                  knownIdentity === normalizedIdentity ||
                  knownIdentity.endsWith(`::${ normalizedIdentity }`) ||
                  normalizedIdentity.endsWith(`::${ knownIdentity }`)
                ) return activeTurnId;
              }
              return '';
            },
            abortSignal: execution.abortController.signal,
          },
          providerMediaFiles,
          uploadedImageParts, // Files API parts instead of base64
          userName,
          isExternalProvider ? undefined : lease!.apiKey,
          runtimeSettings
          );
        });

        const responseText = response.finalAnswer || '';
        const wasCancelledByResponse = execution.cancelled || responseText === 'Stopped by user.';
        const responseFailed = response.success === false || /^Agent (Execution Failed|Error):/i.test(responseText);
        const missingScheduledWorker = !wasCancelledByResponse && !responseFailed &&
          pinnedContext?.triggerSource === 'scheduled_task' && pinnedContext?.scheduledTaskMode === 'subagent' && !completedScheduledWorker;

        publishTerminalResponse(
          missingScheduledWorker ? 'The scheduled sub-agent did not complete. Check the selected agent’s delegation access.' : responseText,
          wasCancelledByResponse ? 'stopped' : responseFailed || missingScheduledWorker ? 'failed' : 'completed',
          response,
        );
        terminalStatus = execution.status;
        // Update effective model with the model mode resolved by the orchestrator!
        const actualModelConfig = getMainAgentModelConfig(response.modelMode, runtimeSettings);
        execution.effectiveModel = typeof pinnedContext?.selectedModelName === 'string'
          && pinnedContext.selectedModelName.trim().length > 0
          && isModelProvider(pinnedContext?.selectedModelProvider)
          ? pinnedContext.selectedModelName.trim()
          : actualModelConfig.modelName;

        // Store the exact terminal assistant page before any task-local state
        // is cleaned up. Agent paths that already recorded it are idempotent by
        // run ID; early-return and custom-agent paths are covered here.
        await persistTerminalContext();

        // Persist to TaskStore
        await terminalPersistence;

        // Report success to key pool
        if (!isExternalProvider && terminalStatus === 'completed') {
          apiKeyPool.reportSuccess(chatId, (response as any).effectiveApiKey);
        }

        console.log(`[AgentRegistry] ${ terminalStatus === 'completed' ? '✅ Agent completed' : terminalStatus === 'stopped' ? '🛑 Agent stopped' : '❌ Agent failed' } for chat ${ chatId.substring(0, 8) }... in ${ ((Date.now() - execution.startedAt) / 1000).toFixed(1) }s`);

      } catch (error: any) {
        const errorMessage = formatUnknownError(error, 'Unknown agent error');
        if (execution.status === 'completed' || execution.status === 'failed') {
          // The response was already committed. A failed checkpoint, memory
          // flush or cleanup must not downgrade it or erase its answer.
          terminalStatus = execution.status;
          console.warn('[AgentRegistry] Post-response cleanup failed:', errorMessage);
          await terminalPersistence;
          await persistTerminalContext();
          return;
        }
        const wasCancelled = errorMessage === 'CANCELLED_BY_USER' || execution.cancelled;

        terminalStatus = wasCancelled ? 'stopped' : 'failed';
        execution.error = errorMessage;
        execution.finalAnswer = wasCancelled
          ? execution.finalAnswer || this.latestMainAnswer(execution) || 'Stopped by user.'
          : `Agent Error: ${ errorMessage }`;
        if (wasCancelled) execution.steeringQueue = [];
        else preserveUndrainedHumanSteering();
        // API failures (including exhausted/rate-limited keys) are terminal
        // immediately. Cleanup still runs below, but the registry must stop
        // advertising this execution as steerable while it is unwinding.
        execution.status = terminalStatus;
        execution.completedAt = execution.completedAt || Date.now();
        this.notifyTraceWaiters(chatId);

        if (!wasCancelled) {
          // Check if it's an API key error — auto-failover
          const errorType = isExternalProvider ? 'unknown' : apiKeyPool.classifyError(errorMessage);
          if (errorType !== 'unknown') {
            console.warn(`[AgentRegistry] 🔄 API key failure (${ errorType }) for chat ${ chatId.substring(0, 8) }...`);
            apiKeyPool.reportFailure(chatId, errorType, errorMessage);
          }

          // Emit error to trace buffer.
          try {
            this.appendTrace(execution, {
              id: `run-terminal:${ execution.runId }:${ execution.activeTurnId || execution.runId }:error`,
              type: 'error',
              text: errorMessage,
              detail: errorMessage,
              data: errorMessage,
              ...(error?.limitDetails && typeof error.limitDetails === 'object' ? { limitDetails: error.limitDetails } : {}),
              ownerChatId: chatId,
              runId: execution.runId,
              turnId: execution.activeTurnId || execution.runId,
              status: 'failed',
              mainTurnTerminal: true,
              timestamp: execution.completedAt,
              endTime: execution.completedAt,
            }, !pinnedContext?.disableTaskStore);
          } catch { /* buffer push failed, ignore */ }

          console.error(`[AgentRegistry] ❌ Agent failed for chat ${ chatId.substring(0, 8) }...: ${ errorMessage.substring(0, 100) }`);
        } else {
          console.log(`[AgentRegistry] 🛑 Agent stopped for chat ${ chatId.substring(0, 8) }...`);
        }

        if (!pinnedContext?.disableTaskStore) {
          if (terminalStatus === 'stopped') {
            await taskStore.stopTask(chatId, execution.finalAnswer, execution.runId).catch(() => { });
          } else {
            await taskStore.completeTask(chatId, execution.finalAnswer, false, terminalStatus, execution.runId).catch(() => { });
          }
        }

        await persistTerminalContext();

      } finally {
        const outcome = execution.status === 'running' ? terminalStatus : execution.status;
        const finishedAt = execution.completedAt ?? Date.now();
        if (execution.orchestratorProjectId) {
          try { stopUserProxyRuntime(execution.orchestratorProjectId); } catch { }
        }
        // No background worker may outlive its owning main run. Cancel first and
        // give workers a bounded window to observe the signal before releasing
        // their leases; otherwise a successor can reuse a key still in flight.
        const subAgentProjectId = execution.orchestratorProjectId || chatId;
        updateTelemetryTurn({ childrenRunning: globalSubAgentSpawner.getBackgroundCount(subAgentProjectId) > 0 });
        if (!execution.abortController.signal.aborted) {
          execution.abortController.abort(new Error('MAIN_RUN_SETTLED'));
        }
        try { cancelAgent(subAgentProjectId); } catch { }
        try {
          await Promise.race([
            globalSubAgentSpawner.waitForAll(subAgentProjectId),
            new Promise<void>(resolve => setTimeout(resolve, SUB_AGENT_DRAIN_TIMEOUT_MS)),
          ]);
        } catch { }
        telemetry.finish(outcome === 'completed' ? 'succeeded' : outcome === 'stopped' ? 'cancelled' : 'failed', finishedAt);
        execution.telemetrySessionActive = undefined;
        if (globalSubAgentSpawner.getBackgroundCount(subAgentProjectId) === 0) {
          clearCancelState(subAgentProjectId);
        }

        // ALWAYS release ALL keys associated with this chat after bounded drain.
        if (!isExternalProvider) {
          try { apiKeyPool.releaseKey(chatId); } catch { }
        }
        // Never make an in-flight key available to a successor. Responsive
        // workers release their own lease in spawnAgent.finally; this sweep is
        // only safe once the background registry confirms the run is drained.
        if (globalSubAgentSpawner.getBackgroundCount(subAgentProjectId) === 0) {
          try { apiKeyPool.releaseLeasesWithPrefix(`${ chatId }_sub_`); } catch { }
        } else {
          console.warn(`[AgentRegistry] Sub-agent drain timed out for ${chatId.substring(0, 8)}...; retaining worker leases until their owners exit.`);
        }

        // Flush ledger so no pending writes are lost when the agent finishes,
        // crashes, or is stopped. Non-blocking — errors are swallowed.
        await terminalPersistence;
        await flushLedgerForChat(scope || chatId).catch(() => {});
        const scheduledTaskId = pinnedContext?.scheduledTaskId;
        if (pinnedContext?.triggerSource === 'scheduled_task' && typeof scheduledTaskId === 'string') {
          const scheduledOutcome = outcome === 'completed' ? 'completed' : outcome === 'stopped' ? 'cancelled' : 'failed';
          const error = scheduledOutcome === 'completed' ? undefined : execution.error || execution.finalAnswer;
          await settleScheduledTaskRun(scheduledTaskId, execution.runId, scheduledOutcome, finishedAt, error).catch(error => {
            console.warn('[AgentRegistry] Could not save the scheduled run outcome:', error);
          });
        }
        execution.settled = true;
        execution.liveSteerHandler = undefined;
        execution.steerWakeHandler = undefined;
        execution.liveInterruptHandler = undefined;
        execution.steerAbortController?.abort();
        execution.steerAbortController = undefined;
        execution.inFlightSteerIds?.clear();
        if (execution.status === 'running') execution.status = terminalStatus;
        execution.phase = 'idle';
        execution.waitingReason = undefined;
        execution.completedAt = execution.completedAt || Date.now();
        this.resolveSettledWaiters(execution);
        this.notifyTraceWaiters(chatId);
        notifyDesktopWork('agents');
        // Stop clears everything that was queued before cancellation (unless
        // holdQueue was requested). A fresh message accepted while the stopped
        // run is still unwinding is a real successor and must start right away.
        if (!this.queueHeldChats?.get(chatId)?.held) {
          queueMicrotask(() => void this.startNextQueuedWork(chatId));
        }
      }
    });

    const poolStatus = isExternalProvider ? null : apiKeyPool.getPoolStatus();
    console.log(`[AgentRegistry] Agent started for chat ${ chatId.substring(0, 8) }... | Model: ${ modelConfig.modelName }${ lease ? ` | Key: #${ lease.keyIndex } | Pool: ${ poolStatus?.healthySummary }` : '' }`);

    return { status: 'started', chatId, runId: execution.runId, message: lease ? `Agent started with key #${ lease.keyIndex }` : `Agent started with ${ modelConfig.label }` };
  }

  /**
   * Get traces for a chat, optionally after a specific index (incremental polling).
   */
  public getTraces(chatId: string, afterIndex: number = -1, requestedRunId?: string): {
    status: 'running' | 'completed' | 'failed' | 'stopped' | 'idle';
    phase?: ExecutionPhase;
    waitingReason?: string;
    pendingSteerCount?: number;
    activeBackgroundCount?: number;
    queueHeld?: boolean;
    traceRevision?: number;
    settling?: boolean;
    traces: any[];
    totalTraces: number;
    maxIndex: number;
    finalAnswer: string;
    runId?: string;
    startedAt?: number;
    completedAt?: number;
    error?: string;
    successorRunId?: string;
    successorStartedAt?: number;
    terminalTurnId?: string;
  } {
    this.ensureQueueState();
    const currentExecution = this.executions.get(chatId);
    const requestedOwner = String(requestedRunId || '').trim();
    // Once the renderer owns a run ID, polling is exact. Never fall through to
    // a newer current execution when the requested predecessor is unavailable;
    // trace indices restart per run and that fallback corrupts both ordering
    // and ownership in the visible feed.
    const execution = this.resolveRun(chatId, currentExecution, requestedOwner);

    if (!execution) {
      return {
        status: 'idle',
        phase: 'idle',
        queueHeld: this.queueHeldChats.get(chatId)?.held === true,
        traces: [],
        totalTraces: 0,
        maxIndex: -1,
        finalAnswer: '',
        // The predecessor may exist only on disk after retention/restart.
        // Preserve its successor pointer so poll recovery can settle the old
        // transcript and promptly attach to the current run.
        ...(requestedOwner && currentExecution && currentExecution.runId !== requestedOwner
          ? { successorRunId: currentExecution.runId, successorStartedAt: currentExecution.startedAt }
          : {}),
      };
    }
    this.compactExecutionForRetention(execution);

    // Get traces after the given index — indices are monotonic, never re-indexed
    // The buffer is index-ordered even after old entries are compacted. Binary
    // search avoids rescanning up to 2,000 entries on every high-frequency poll
    // for every running chat.
    let start = 0;
    if (afterIndex >= 0) {
      let low = 0;
      let high = execution.traceBuffer.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (execution.traceBuffer[middle].index <= afterIndex) low = middle + 1;
        else high = middle;
      }
      start = low;
    }
    const newTraces = filterLiveUserVisibleTraces(execution.traceBuffer.slice(start).map(trace => ({
      ...trace.data,
      timestamp: normalizeStreamTimestamp(trace.data?.timestamp, trace.timestamp),
      _traceIdx: trace.index,
    })));
    if (afterIndex < 0 && !execution.traceBuffer.some(entry => entry?.data?.type === 'user_action')) {
      const pinned = execution.launchSpec.pinnedContext;
      const proxyRecovery = pinned?.autonomy?.origin === 'proxy_manager';
      const recoveredPrompt = getVisibleRunPrompt(
        proxyRecovery ? String(pinned?.autonomy?.proxyTaskPrompt || execution.prompt) : execution.prompt,
      ).trim();
      if (recoveredPrompt) {
        // After compaction the first retained event may belong to steering.
        // Put the recovered request under its original opening turn.
        const recoveredTurnId = String(
          execution.runId ||
          execution.traceBuffer.find(entry => String(entry?.data?.turnId || '').trim())?.data?.turnId ||
          execution.activeTurnId,
        ).trim();
        newTraces.unshift({
          id: proxyRecovery
            ? `proxy-task-${ pinned?.autonomy?.proxyTaskId || execution.runId }`
            : `user-turn-${ execution.runId }`,
          type: 'user_action',
          admissionId: execution.runId,
          _queuedFollowUp: false,
          text: recoveredPrompt,
          source: proxyRecovery ? 'proxy_manager' : 'human',
          ...(proxyRecovery ? { delegatedBy: 'Side Proxy-Agent' } : {}),
          ownerChatId: execution.chatId,
          runId: execution.runId,
          turnId: recoveredTurnId,
          timestamp: execution.startedAt,
          startTime: execution.startedAt,
          endTime: execution.startedAt,
          modelSelection: pinned?.selectedModelProvider && pinned?.selectedModelName
            ? `${ String(pinned.selectedModelProvider) }:${ String(pinned.selectedModelName) }`
            : undefined,
          selectedModelProvider: pinned?.selectedModelProvider || undefined,
          selectedModelName: pinned?.selectedModelName || undefined,
          thinkingLevel: pinned?.thinkingLevel || undefined,
          _traceIdx: -1,
          _recoveredExactText: true,
        });
      }
    }

    // maxIndex = the highest monotonic index we've ever issued for this chat
    const maxIndex = execution.traceBuffer.length > 0
      ? execution.traceBuffer[execution.traceBuffer.length - 1].index
      : -1;

    const subAgentProjectId = execution.orchestratorProjectId || chatId;
    const activeBackgroundCount = execution.status === 'running'
      ? globalSubAgentSpawner.getBackgroundCount(subAgentProjectId)
      : 0;
    // In-flight messages stay in this queue until their provider echo.
    const pendingSteerCount = execution.status === 'running' ? execution.steeringQueue.length : 0;
    const settling = execution.status !== 'running' && !execution.settled;
    const phase: ExecutionPhase = settling
      ? (execution.phase === 'stopping' ? 'stopping' : 'settling')
      : execution.status !== 'running'
        ? 'idle'
        : execution.phase || (pendingSteerCount > 0 ? 'steering' : activeBackgroundCount > 0 ? 'waiting_background' : 'running');

    return {
      status: execution.status,
      phase,
      ...(execution.waitingReason ? { waitingReason: execution.waitingReason } : {}),
      pendingSteerCount,
      activeBackgroundCount,
      queueHeld: this.queueHeldChats.get(chatId)?.held === true,
      traceRevision: this.getTraceChangeVersion(chatId),
      settling,
      traces: newTraces,
      totalTraces: execution.traceBuffer.length,
      maxIndex,
      finalAnswer: execution.finalAnswer,
      runId: execution.runId,
      startedAt: execution.startedAt,
      completedAt: execution.completedAt,
      error: execution.error,
      ...(execution.status !== 'running' && execution.activeTurnId
        ? { terminalTurnId: execution.activeTurnId }
        : {}),
      ...(currentExecution && currentExecution.runId !== execution.runId
        ? {
          successorRunId: currentExecution.runId,
          successorStartedAt: currentExecution.startedAt,
        }
        : {}),
    };
  }

  private latestMainAnswer(execution: AgentExecution): string {
    const turnId = execution.activeTurnId || execution.runId;
    for (let index = execution.traceBuffer.length - 1; index >= 0; index -= 1) {
      const trace = execution.traceBuffer[index].data;
      if (trace?.type !== 'answer' || trace.subAgent || trace.subAgentId ||
        trace.subAgentChatId || trace.isSubAgent || trace.auxiliaryRuntime) continue;
      if (trace.runId && trace.runId !== execution.runId) continue;
      if (trace.turnId && trace.turnId !== turnId) continue;
      if (String(trace.text || '').trim()) return String(trace.text);
    }
    return '';
  }

  /**
   * Stop a specific chat's agent. Per-chat — doesn't affect other chats.
   * IDEMPOTENT: Calling this multiple times for the same chat is safe.
   */
  public stopAgent(
    chatId: string,
    reason = 'Stopped by user.',
    metadata?: Record<string, any>,
    expectedRunId?: string,
    queuedAdmissionCutoff = Number.POSITIVE_INFINITY,
    options?: { holdQueue?: boolean },
  ): boolean {
    this.ensureQueueState();
    const execution = this.executions.get(chatId);
    if (expectedRunId && !execution) {
      // Stop can beat a slow start request to the registry. Keep a short-lived
      // run-scoped tombstone so that delayed request cannot create a zombie run
      // after the UI has already confirmed cancellation.
      this.pendingRunCancellations.set(chatId, {
        runId: expectedRunId,
        expiresAt: Date.now() + 15 * 60 * 1000,
      });
    } else if (expectedRunId && execution && execution.runId !== expectedRunId) {
      return false;
    }
    // Completion wins once published. A delayed Stop must not mutate its
    // cancellation flag, pending successors, result, or child runtime state.
    if (execution && execution.status !== 'running') return true;
    const holdQueue = options?.holdQueue === true && !metadata?._autonomyProxy;
    if (holdQueue) {
      this.setQueueHeld(chatId, true, 'Paused when you stopped the previous turn.');
    }
    const cancelledQueuedFollowUps = !metadata?._autonomyProxy && !holdQueue
      ? this.clearQueuedFollowUps(chatId, queuedAdmissionCutoff)
      : 0;
    const cancelledQueuedTasks = !metadata?._autonomyProxy && !holdQueue
      ? cancelPendingProxyTasks(chatId, 'Cancelled after Main was stopped by the user.', queuedAdmissionCutoff)
      : 0;
    if (!execution) return Boolean(expectedRunId) || cancelledQueuedTasks > 0 || cancelledQueuedFollowUps > 0;

    // Registry owns the whole run lifecycle. This must happen here (rather than
    // only in an HTTP route) so Proxy, Telegram, shutdown, and tests all stop the
    // same sub-agent tree.
    cancelAgent(execution.orchestratorProjectId || chatId);

    // Control-lane fast path: cancel any in-flight steer waits and invoke the
    // provider's native interrupt immediately (never let Stop wait behind a hung steer).
    execution.phase = 'stopping';
    execution.waitingReason = undefined;
    execution.steerAbortController?.abort(new Error('CANCELLED_BY_USER'));
    execution.inFlightSteerIds?.clear();
    if (execution.liveInterruptHandler) {
      const interrupt = execution.liveInterruptHandler;
      execution.liveInterruptHandler = undefined;
      void Promise.resolve().then(() => interrupt()).catch(() => undefined);
    }
    execution.liveSteerHandler = undefined;
    execution.steerWakeHandler = undefined;

    const cancelledSteering = execution.steeringQueue.splice(0);
    if (cancelledSteering.length > 0) {
      for (const item of cancelledSteering) {
        execution.steerReceipts?.set(item.id, 'cancelled');
      }
      this.appendTrace(execution, {
        type: 'steering_cancelled',
        steeringIds: cancelledSteering.map(item => item.id),
        runId: execution.runId,
        turnId: execution.activeTurnId || execution.runId,
        timestamp: Date.now(),
      });
    }

    execution.finalAnswer = execution.finalAnswer || this.latestMainAnswer(execution);
    execution.cancelled = true;
    execution.steeringQueue = [];
    execution.abortController.abort(new Error('CANCELLED_BY_USER'));
    execution.status = 'stopped';
    execution.completedAt = Date.now();

    this.appendTrace(execution, {
      ...createStoppedRunTrace({
        ownerChatId: chatId,
        runId: execution.runId,
        turnId: execution.activeTurnId || execution.runId,
      }, execution.completedAt),
      ...(metadata?._autonomyProxy ? {
        type: 'autonomy_proxy_status',
        phase: 'main_stopped',
        text: `Proxy-Agent stopped Main: ${reason}`,
        detail: `Proxy-Agent stopped Main: ${reason}`,
      } : {}),
      ...(metadata || {}),
    });

    this.notifyTraceWaiters(chatId);
    taskStore.stopTask(chatId, execution.finalAnswer || reason, execution.runId).catch(() => { });

    // Flush the ledger so the last tool calls are not lost on stop.
    flushLedgerForChat(chatId).catch(() => {});

    console.log(`[AgentRegistry] 🛑 Stopped agent for chat ${ chatId.substring(0, 8) }...`);
    return true;
  }

  /**
   * Enqueue a live steering message for a running agent.
   * Returns true if the agent is running and the message was queued.
   * Admission is not delivery: queued messages float outside the active turn
   * until Main inserts their complete batch into its model context.
   */
  public addSteeringMessage(
    chatId: string,
    message: string,
    steeringId?: string,
    metadata?: Record<string, any>,
    expectedRunId?: string,
  ): boolean {
    // API callers address the registry by the authoritative chat key. Do not
    // resolve the orchestrator's runtime alias here: Telegram and other
    // runtimes may use a different project ID, and alias lookup could steer a
    // different chat when IDs happen to overlap. Runtime aliases are resolved
    // only by the execution loop when it drains its own queue.
    const execution = this.executions.get(chatId);
    if (
      !execution ||
      execution.status !== 'running' ||
      execution.settled ||
      Boolean(execution.completedAt) ||
      execution.abortController.signal.aborted
    ) return false;
    if (expectedRunId && execution.runId !== expectedRunId) return false;

    const trimmedMessage = String(message || '').replace(/\u0000/g, '').trim();
    if (!trimmedMessage) return false;
    const resolvedId = steeringId || `steer_${ Date.now() }_${ Math.random().toString(36).slice(2, 8) }`;
    if (this.hasCancelledFollowUp(chatId, resolvedId)) return false;
    // Treat retries with the same client ID as idempotent. In particular, do
    // not rewrite a queued message after it has already been acknowledged and
    // do not emit a second received event after the original was applied.
    if (execution.acceptedSteeringIds.has(resolvedId)) return true;
    // Provenance is derived from the trusted proxy flags, never from a
    // caller-provided display source. Normal typing-bar guidance therefore
    // cannot accidentally inherit a Proxy-Agent label.
    const isAutonomyProxy = metadata?._autonomyProxy === true;
    const steeringSource = isAutonomyProxy
      ? (metadata?._proxyManager === true ? 'proxy_manager' : 'user_proxy')
      : 'human';
    const normalizedMetadata: Record<string, any> = {
      ...(metadata || {}),
      ...(Array.isArray(metadata?.attachments) ? {
        attachments: metadata.attachments.map((attachment: any) => ({
          ...attachment,
          localPath: attachment.localPath || attachment.path,
        })),
      } : {}),
      _autonomyProxy: isAutonomyProxy,
      source: steeringSource,
      steeringSource,
      ownerChatId: execution.chatId,
      runId: execution.runId,
      turnId: `steering-turn-${ resolvedId }`,
    };
    if (execution.steeringQueue.length >= MAX_STEERING_QUEUE) {
      console.warn(`[AgentRegistry] Steering queue full for chat ${ chatId.substring(0, 8) }...; rejecting new guidance so the client can retain it.`);
      return false;
    }
    const requestedCreatedAt = Number(metadata?.createdAt);
    const steeringCreatedAt = Number.isFinite(requestedCreatedAt) && requestedCreatedAt > 0
      ? requestedCreatedAt
      : Date.now();
    const queuedMessage: SteeringMessage = {
      id: resolvedId,
      text: trimmedMessage,
      createdAt: steeringCreatedAt,
      metadata: normalizedMetadata,
    };
    execution.acceptedSteeringIds.add(resolvedId);
    execution.steeringQueue.push(queuedMessage);
    // Stable sort preserves admission order for equal timestamps. Random IDs
    // must never reverse a correction and the message it corrects.
    execution.steeringQueue.sort((left, right) => left.createdAt - right.createdAt);
    // Completion-boundary Proxy guidance is revealed when it is applied on
    // the next loop boundary. Emitting it here would place the Proxy message
    // before the fully generated answer checkpoint and make that answer appear
    // to vanish. Human guidance is acknowledged here; Proxy guidance becomes
    // a real user turn only when it is actually injected into Main.
    const hasLiveSteerHandler = !isAutonomyProxy && typeof execution.liveSteerHandler === 'function';
    const hasSteerWakeHandler = !isAutonomyProxy && !hasLiveSteerHandler && typeof execution.steerWakeHandler === 'function';
    const steerMode: 'live' | 'interrupt_restart' | 'queued' = hasLiveSteerHandler
      ? 'live'
      : hasSteerWakeHandler
        ? 'interrupt_restart'
        : 'queued';
    execution.steerReceipts ??= new Map();
    execution.inFlightSteerIds ??= new Set();
    execution.steerReceipts.set(queuedMessage.id, 'pending');
    if (normalizedMetadata.completionReview !== true && !isAutonomyProxy) {
      this.appendTrace(execution, {
        type: 'steering_queued',
        deliveryState: hasLiveSteerHandler ? 'pending' : 'queued',
        steerMode,
        text: trimmedMessage,
        steeringId: queuedMessage.id,
        steeringIds: [queuedMessage.id],
        timestamp: steeringCreatedAt,
        ...normalizedMetadata,
        turnId: execution.activeTurnId || execution.runId,
      });
    }

    if (hasLiveSteerHandler) {
      void this.dispatchLiveSteer(execution, queuedMessage);
    } else if (hasSteerWakeHandler) {
      try { execution.steerWakeHandler?.(); } catch { /* ignore wake handler errors */ }
    }

    console.log(`[AgentRegistry] 🧭 Steering ${steerMode} for chat ${ chatId.substring(0, 8) }...: "${ trimmedMessage.substring(0, 60) }"`);
    return true;
  }

  public getSteerMode(chatId: string): 'live' | 'interrupt_restart' | 'queued' {
    const execution = this.executions.get(chatId);
    if (!execution || execution.status !== 'running') return 'queued';
    if (typeof execution.liveSteerHandler === 'function') return 'live';
    if (typeof execution.steerWakeHandler === 'function') return 'interrupt_restart';
    return 'queued';
  }

  /**
   * Register a zero-latency speculative-stream abort callback for HTTP SSE API
   * loops (Codex, OpenAI, Anthropic, Mistral, Gemini). Fires synchronously on
   * human steer arrival so silent reasoning/TTFB requests restart in <1ms.
   */
  public registerSteerWakeHandler(
    chatId: string,
    runId: string | undefined,
    handler: SteerWakeHandler,
  ): () => void {
    const execution = this.findExecution(chatId);
    if (!execution || execution.status !== 'running' || execution.cancelled) return () => {};
    if (runId && execution.runId !== runId) return () => {};
    execution.steerWakeHandler = handler;
    // If a human steer arrived before this attempt registered, trigger immediately.
    if (execution.steeringQueue.some(item => item.metadata?._autonomyProxy !== true)) {
      try { handler(); } catch { /* ignore */ }
    }
    return () => {
      if (execution.steerWakeHandler === handler) {
        execution.steerWakeHandler = undefined;
      }
    };
  }

  private async dispatchLiveSteer(execution: AgentExecution, message: SteeringMessage): Promise<void> {
    const handler = execution.liveSteerHandler;
    if (!handler || execution.status !== 'running' || execution.cancelled || execution.settled) return;
    if (execution.inFlightSteerIds.has(message.id)) return;
    execution.steerAbortController ??= new AbortController();
    const signal = execution.steerAbortController.signal;
    execution.inFlightSteerIds.add(message.id);
    if (execution.phase === 'running') execution.phase = 'steering';
    this.notifyTraceWaiters(execution.chatId);
    try {
      const outcome = await handler({
        id: message.id,
        text: message.text,
        createdAt: message.createdAt,
        metadata: message.metadata,
        beginDelivery: () => {
          // File preparation can finish after Remove, Stop or a turn change.
          // Reserve the message synchronously with the provider write.
          if (signal.aborted || execution.cancelled || execution.settled || execution.status !== 'running' ||
              execution.liveSteerHandler !== handler || !execution.steeringQueue.includes(message) ||
              execution.steerReceipts.get(message.id) !== 'pending' || message.liveDispatched) return false;
          message.liveDispatched = true;
          return true;
        },
      });
      // The provider can echo a user message before its RPC resolves. Never
      // replace a final receipt or requeue input already consumed at a boundary.
      if (signal.aborted || execution.cancelled || execution.steerReceipts.get(message.id) !== 'pending' ||
          !execution.steeringQueue.some(item => item.id === message.id)) return;
      if (outcome === 'accepted') {
        // Keep the message in steeringQueue until confirmLiveSteer(...,'completed')
        // arrives from the provider echo, so an unexpected stop/exit can still
        // requeue unread input cleanly (same guarantee as T3's pendingSteers).
        execution.steerReceipts.set(message.id, 'accepted');
        this.notifyTraceWaiters(execution.chatId);
        return;
      }
      // Declined (e.g. slash command, turn closing, unsupported attachment):
      // leave it queued for the next turn boundary (or promote if run already ended).
      execution.steerReceipts.set(message.id, 'declined');
      message.liveDispatched = false;
      if (execution.status !== 'running' && execution.steeringQueue.some(item => item.id === message.id)) {
        execution.steeringQueue = execution.steeringQueue.filter(item => item.id !== message.id);
        this.queueUserFollowUp(
          execution.chatId,
          message.text,
          message.metadata?.attachments || [],
          `steering-turn-${message.id}`,
          message.createdAt,
          undefined,
          [{ id: message.id, text: message.text, attachments: message.metadata?.attachments || [], createdAt: message.createdAt }],
        );
      } else {
        this.appendTrace(execution, {
          type: 'steering_queued',
          deliveryState: 'queued',
          steerMode: 'queued',
          text: message.text,
          steeringId: message.id,
          steeringIds: [message.id],
          ownerChatId: execution.chatId,
          runId: execution.runId,
          turnId: execution.activeTurnId || execution.runId,
          timestamp: message.createdAt,
        });
      }
    } catch (error: any) {
      if (!signal.aborted && execution.steerReceipts.get(message.id) === 'pending') {
        execution.steerReceipts.set(message.id, 'declined');
        message.liveDispatched = false;
        console.warn('[AgentRegistry] Live steer handler failed (falling back to queue boundary):', error?.message || error);
      }
    } finally {
      execution.inFlightSteerIds.delete(message.id);
      if (execution.status === 'running' && execution.phase === 'steering' && execution.inFlightSteerIds.size === 0) {
        execution.phase = 'running';
      }
      this.notifyTraceWaiters(execution.chatId);
    }
  }

  /**
   * Park a steering message that arrived before `startAgent()` registered the
   * execution (e.g., while a run was starting). It is drained straight into
   * the execution on registration and folded into the initial prompt if ready.
   */
  public parkSteeringMessage(
    chatId: string,
    runId: string,
    message: string,
    steeringId?: string,
    metadata?: Record<string, any>,
  ): { accepted: boolean; id: string; mode: 'parked' | 'live' | 'queued' } {
    const active = this.executions.get(chatId);
    if (active && active.status === 'running' && (!runId || active.runId === runId)) {
      const ok = this.addSteeringMessage(chatId, message, steeringId, metadata, active.runId);
      return {
        accepted: ok,
        id: steeringId || '',
        mode: active.liveSteerHandler ? 'live' : 'queued',
      };
    }
    this.parkedSteers ??= new Map();
    const trimmed = String(message || '').replace(/\u0000/g, '').trim();
    const id = steeringId || `steer_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    if (!trimmed || this.hasCancelledFollowUp(chatId, id)) {
      return { accepted: false, id, mode: 'parked' };
    }
    const key = `${chatId}:${runId || '*'}`;
    const existing = this.parkedSteers.get(key);
    const items = existing && existing.expiresAt > Date.now() ? existing.items : [];
    if (!items.some(item => item.id === id)) {
      items.push({
        id,
        text: trimmed,
        createdAt: Number(metadata?.createdAt) > 0 ? Number(metadata!.createdAt) : Date.now(),
        metadata: { ...(metadata || {}), ownerChatId: chatId, runId: runId || undefined, source: 'human', steeringSource: 'human', _autonomyProxy: false },
      });
      items.sort((left, right) => left.createdAt - right.createdAt);
    }
    this.parkedSteers.set(key, { items, expiresAt: Date.now() + PARKED_STEER_TTL_MS });
    return { accepted: true, id, mode: 'parked' };
  }

  private drainParkedSteers(chatId: string, runId: string): SteeringMessage[] {
    if (!this.parkedSteers?.size) return [];
    const now = Date.now();
    const collected: SteeringMessage[] = [];
    for (const key of [`${chatId}:${runId}`, `${chatId}:*`]) {
      const entry = this.parkedSteers.get(key);
      this.parkedSteers.delete(key);
      if (entry && entry.expiresAt > now) collected.push(...entry.items);
    }
    return collected;
  }

  /**
   * Wire a provider's live mid-turn steering handler (e.g., Claude Code's open
   * AsyncGenerator stdin or Antigravity's mid-turn session/prompt). Any steers
   * parked or queued before the handler attached are immediately flushed live.
   */
  public registerLiveSteerHandler(
    chatId: string,
    runId: string | undefined,
    handler: LiveSteerHandler,
  ): () => void {
    const execution = this.findExecution(chatId);
    if (!execution || execution.status !== 'running' || execution.cancelled) return () => {};
    if (runId && execution.runId !== runId) return () => {};
    execution.liveSteerHandler = handler;
    execution.steerAbortController ??= new AbortController();
    // Flush any steers that arrived while the session/MCP was warming up.
    const waiting = execution.steeringQueue.filter(
      item => item.metadata?._autonomyProxy !== true && execution.steerReceipts?.get(item.id) === 'pending',
    );
    for (const item of waiting) {
      void this.dispatchLiveSteer(execution, item);
    }
    return () => {
      if (execution.liveSteerHandler === handler) {
        execution.liveSteerHandler = undefined;
      }
    };
  }

  /** Wire a provider's native interrupt (e.g. Claude `query.interrupt()` / ACP `cancelPrompt`). */
  public registerLiveInterruptHandler(
    chatId: string,
    runId: string | undefined,
    handler: LiveInterruptHandler,
  ): () => void {
    const execution = this.findExecution(chatId);
    if (!execution || execution.status !== 'running' || execution.cancelled) return () => {};
    if (runId && execution.runId !== runId) return () => {};
    execution.liveInterruptHandler = handler;
    return () => {
      if (execution.liveInterruptHandler === handler) {
        execution.liveInterruptHandler = undefined;
      }
    };
  }

  /**
   * Reconcile a live steer receipt once the provider confirms acceptance,
   * refuses it, or cancels it. Mirrors T3 Code's `steer.updated` lifecycle.
   */
  public confirmLiveSteer(
    chatId: string,
    runId: string | undefined,
    steeringId: string,
    status: 'completed' | 'declined' | 'cancelled',
    onTrace?: (trace: any) => void,
  ): void {
    const execution = this.findExecution(chatId);
    if (!execution || (runId && execution.runId !== runId)) return;
    execution.steerReceipts ??= new Map();
    const previous = execution.steerReceipts.get(steeringId);
    if (previous === 'completed' || previous === 'cancelled') return;
    const message = execution.steeringQueue.find(item => item.id === steeringId);
    execution.steerReceipts.set(steeringId, status);
    if (message) message.liveDispatched = false;
    // The item echo can arrive well before the turn/steer RPC reply.
    if (execution.inFlightSteerIds?.delete(steeringId) && execution.inFlightSteerIds.size === 0 &&
        execution.status === 'running' && execution.phase === 'steering') {
      execution.phase = 'running';
    }
    if (status === 'completed') {
      execution.steeringQueue = execution.steeringQueue.filter(item => item.id !== steeringId);
      if (message) {
        const timestamp = Date.now();
        const turnId = message.metadata?.turnId || `steering-turn-${message.id}`;
        const receipt = {
          text: message.text,
          steeringId: message.id,
          steeringIds: [message.id],
          steeringMessages: [{ id: message.id, text: message.text }],
          attachments: message.metadata?.attachments || [],
          turnId,
          admissionId: turnId,
          source: 'human',
          steeringSource: 'human',
          steeringSources: ['human'],
          deliveryState: 'applied',
          _autonomyProxy: false,
          timestamp,
        };
        const receivedEvent = { ...receipt, type: 'steering_received', id: `steering-batch-${message.id}` };
        const appliedEvent = { ...receipt, type: 'steering_applied' };
        if (onTrace) {
          onTrace(receivedEvent);
          onTrace(appliedEvent);
        } else {
          this.appendTrace(execution, receivedEvent);
          this.appendTrace(execution, appliedEvent);
        }
      }
      this.notifyTraceWaiters(execution.chatId);
      return;
    }
    if (status === 'cancelled') {
      execution.steeringQueue = execution.steeringQueue.filter(item => item.id !== steeringId);
      this.notifyTraceWaiters(execution.chatId);
      return;
    }
    // Declined mid-flight: if run already exited, promote to follow-up queue.
    if (status === 'declined' && message && execution.status === 'running' && previous !== 'declined') {
      this.appendTrace(execution, {
        type: 'steering_queued', deliveryState: 'queued', steerMode: 'queued',
        text: message.text, steeringId, steeringIds: [steeringId],
        ownerChatId: execution.chatId, runId: execution.runId,
        turnId: execution.activeTurnId || execution.runId, timestamp: message.createdAt,
      });
    }
    if (status === 'declined' && message && execution.status !== 'running') {
      execution.steeringQueue = execution.steeringQueue.filter(item => item.id !== steeringId);
      this.queueUserFollowUp(
        execution.chatId,
        message.text,
        message.metadata?.attachments || [],
        `steering-turn-${message.id}`,
        message.createdAt,
        undefined,
        [{ id: message.id, text: message.text, attachments: message.metadata?.attachments || [], createdAt: message.createdAt }],
      );
    }
  }

  /** Fold steers that arrived before the opening prompt into the initial turn. */
  public consumeStartupSteering(chatId: string, runId?: string): SteeringMessage[] {
    const execution = this.findExecution(chatId);
    if (!execution || (runId && execution.runId !== runId)) return [];
    const human = execution.steeringQueue.filter(item => item.metadata?._autonomyProxy !== true);
    if (human.length === 0) return [];
    const ids = new Set(human.map(item => item.id));
    execution.steeringQueue = execution.steeringQueue.filter(item => !ids.has(item.id));
    for (const item of human) execution.steerReceipts?.set(item.id, 'accepted');
    return human;
  }

  public setExecutionPhase(chatId: string, phase: ExecutionPhase, waitingReason?: string, runId?: string): void {
    const execution = this.findExecution(chatId);
    if (!execution || execution.status !== 'running' || (runId && execution.runId !== runId)) return;
    if (execution.cancelled || (execution.phase === 'stopping' && phase !== 'stopping')) return;
    if (execution.phase === phase && execution.waitingReason === waitingReason) return;
    execution.phase = phase;
    execution.waitingReason = waitingReason;
    this.notifyTraceWaiters(execution.chatId);
  }

  public isExecutionStarting(chatId: string): boolean {
    const execution = this.executions.get(chatId);
    if (!execution || execution.status !== 'running') return false;
    return execution.phase === 'preparing' || execution.phase === 'starting' || !execution.liveSteerHandler;
  }

  /**
   * Dequeue all pending steering messages for a chat (clears the queue).
   * Called by the ReAct loop at the start of each iteration.
   */
  public getAndClearSteeringQueue(chatId: string): SteeringMessage[] {
    const execution = this.findExecution(chatId);
    // A stop/finish can race with the next model-boundary callback. Never
    // release guidance from a run that is no longer eligible to execute it.
    if (
      !execution ||
      execution.status !== 'running' ||
      execution.settled ||
      Boolean(execution.completedAt) ||
      execution.abortController.signal.aborted ||
      execution.steeringQueue.length === 0
    ) return [];
    const control = readProxyControl(chatId);
    if (!control.enabled || control.paused) {
      const human = execution.steeringQueue.filter(item => !item.metadata?._autonomyProxy);
      execution.steeringQueue = execution.steeringQueue.filter(item => item.metadata?._autonomyProxy);
      return human;
    }
    return execution.steeringQueue.splice(0);
  }

  /** Atomically drains all pending guidance at a safe model boundary. */
  public drainSteeringQueue(chatId: string): SteeringMessage[] {
    return this.getAndClearSteeringQueue(chatId);
  }

  /** Stream checks must never read proxy settings from disk on every token. */
  public hasPendingHumanSteering(projectId: string): boolean {
    const execution = this.findExecution(projectId);
    return Boolean(execution && execution.status === 'running' && !execution.settled &&
      !execution.completedAt && !execution.abortController.signal.aborted &&
      execution.steeringQueue.some(item => !item.metadata?._autonomyProxy));
  }

  /** Snapshot a boundary without losing messages if context insertion fails. */
  public readSteeringBatch(chatId: string): SteeringMessage[] {
    const execution = this.findExecution(chatId);
    if (!execution || execution.status !== 'running' || execution.settled ||
      execution.completedAt || execution.abortController.signal.aborted) return [];
    if (!execution.steeringQueue.some(item => item.metadata?._autonomyProxy)) {
      return execution.steeringQueue.slice();
    }
    const control = readProxyControl(chatId);
    return execution.steeringQueue.filter(item => !item.metadata?._autonomyProxy || (control.enabled && !control.paused));
  }

  /** Acknowledge only the snapshot actually inserted, never later arrivals. */
  public acknowledgeSteeringBatch(chatId: string, ids: string[]): void {
    const execution = this.findExecution(chatId);
    if (!execution) return;
    const delivered = new Set(ids);
    execution.steeringQueue = execution.steeringQueue.filter(item => !delivered.has(item.id));
  }

  /** Retry receipts survive completion and a successor taking over this chat. */
  public hasAcceptedSteering(chatId: string, id: string, runId?: string): boolean {
    if ((this.userFollowUpQueues.get(chatId) || []).some(item =>
      item.steeringMessages?.some(message => message.id === id))) return true;
    const executions = [this.executions.get(chatId), ...(this.archivedExecutions.get(chatId) || [])];
    return executions.some(execution => execution && (!runId || execution.runId === runId) &&
      execution.acceptedSteeringIds.has(id));
  }

  /**
   * Peek at the pending steering messages without dequeuing them.
   */
  public peekSteeringQueue(chatId: string): SteeringMessage[] {
    const execution = this.findExecution(chatId);
    if (!execution) return [];
    return [...execution.steeringQueue];
  }

  /**
   * Remove the first N messages from the steering queue.
   */
  public consumeSteeringQueue(chatId: string, count: number): void {
    const execution = this.findExecution(chatId);
    if (
      !execution ||
      execution.status !== 'running' ||
      execution.settled ||
      Boolean(execution.completedAt) ||
      execution.abortController.signal.aborted ||
      count <= 0
    ) return;
    execution.steeringQueue.splice(0, count);
  }

  /**
   * Check if a specific chat has a running agent.
   */
  public compactChat(chatId: string, rawSettings?: unknown, fallback?: ManualCompactionFallback,
    expectedRunId?: string, historyRunId?: string): Promise<ManualCompactionResult> {
    if (isRewinding(chatId)) return Promise.resolve({ status: 'cancelled' });
    const execution = this.executions.get(chatId);
    const direct = getDirectCompactionRun(chatId);
    const agentRun = execution?.status === 'running' ? {
      runId: execution.runId, signal: execution.abortController.signal, finished: execution.promise,
      completed: () => execution.status === 'completed',
    } : undefined;
    const requestedOwner = expectedRunId || historyRunId;
    const run = direct && !direct.signal.aborted && (!agentRun || !requestedOwner || requestedOwner === direct.runId)
      ? direct : agentRun;
    if (expectedRunId && run?.runId !== expectedRunId) return Promise.resolve({ status: 'cancelled' });
    if (!expectedRunId && historyRunId && run?.runId && historyRunId !== run.runId) return Promise.resolve({ status: 'cancelled' });
    return requestManualCompaction(chatId, run, async () => {
      if (direct) await direct.finished;
      if (execution && !execution.settled) await execution.promise.catch(() => undefined);
      const scope = await loadConversationScope(chatId);
      const fabric = await getContextFabricForChat(scope);
      const savedTask = scope === chatId ? await taskStore.getTask(chatId) : null;
      const readInstructions = await openPinnedChatInstructions(chatId, undefined, true);
      let receipt: ManualCompactionResult = { status: 'failed', error: 'No context measurement was available.' };
      await compactSavedWorkingContext(scope, async checkpoint => {
        const owner = run?.runId || historyRunId || checkpoint.runId;
        const traceOwner = (!direct || (agentRun && run === agentRun)) && execution && (!owner || owner === execution.runId) ? execution : undefined;
        if (!checkpoint.fixedContext || !checkpoint.calibration) {
          const logs = traceOwner?.traceBuffer.map(entry => entry.data) || savedTask?.traceLogs || [];
          recoverCheckpointMeasurement(checkpoint, logs, owner);
          if (!checkpoint.fixedContext || !checkpoint.calibration) {
            const stored = await loadChatById(chatId).catch(() => null) as { traceLogs?: any[] } | null;
            if (Array.isArray(stored?.traceLogs)) recoverCheckpointMeasurement(checkpoint, stored.traceLogs, owner);
          }
        }
        const result = await compactContextAtBoundary({
          chatId: scope, ownerChatId: chatId, runId: owner, kind: checkpoint.kind === 'gemini' ? 'gemini' : 'provider',
          contents: checkpoint.contents,
          savedFixedContext: checkpoint.fixedContext,
          pinnedInstructions: pinnedInstructionUsage(readInstructions()),
          activeModel: { provider: checkpoint.provider as any, modelId: checkpoint.model },
          providerReportedInputTokens: checkpoint.calibration?.inputTokens,
          providerReportedLocalEstimatedTokens: checkpoint.calibration?.localTokens,
          rawSettings: rawSettings || traceOwner?.launchSpec.pinnedContext?.contextCompaction,
          runtimeSettings: traceOwner?.launchSpec.runtimeSettings || buildScopedRuntimeSettings(),
          forceCompaction: true, semanticBoundary: 'safe', manualCompaction: true,
          continuityManifestFactory: () => fabric.buildContinuityManifest(),
          onEvent: event => {
            if (traceOwner) this.appendTrace(traceOwner, event);
            else if (savedTask && (!owner || savedTask.runId === owner)) taskStore.addTrace(chatId, event, savedTask.runId);
          },
        });
        receipt = result.manualResult;
        checkpoint.fixedContext = result.usage.fixedContext;
        return result.failed ? null : result.contents;
      }, fallback, fabric);
      return receipt;
    }, rawSettings);
  }

  private resolveRun(chatId: string, current: AgentExecution | undefined, requested: string) {
    if (!requested || current?.runId === requested) return current;
    return this.getArchivedExecution(chatId, requested);
  }

  /** Stop and admission decisions require run identity, never a transcript replay. */
  public getRunSummary(chatId: string, requestedRunId?: string) {
    const execution = this.resolveRun(chatId, this.executions.get(chatId), String(requestedRunId || '').trim());
    return { status: execution?.status ?? 'idle' as const, runId: execution?.runId };
  }

  public getActiveRunId(chatId: string): string | undefined {
    const execution = this.executions.get(chatId);
    return execution?.status === 'running' ? execution.runId : undefined;
  }

  public isRunning(chatId: string): boolean {
    const execution = this.executions.get(chatId);
    return execution?.status === 'running';
  }

  /** Wait briefly for a stopped run's cleanup before admitting its successor (event-driven, 2s default). */
  public async waitForStoppedRunToSettle(chatId: string, timeoutMs = STOP_SETTLE_TIMEOUT_MS): Promise<boolean> {
    const execution = this.executions.get(chatId);
    if (!execution || execution.settled) return true;
    if (execution.status === 'running') return false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let resolveSettled!: () => void;
    const settledSignal = new Promise<void>(resolve => { resolveSettled = resolve; });
    execution.settledWaiters ??= new Set();
    execution.settledWaiters.add(resolveSettled);
    try {
      if (execution.settled) return true;
      await Promise.race([
        settledSignal,
        new Promise<void>(resolve => { deadline = setTimeout(resolve, Math.max(1, timeoutMs)); deadline.unref?.(); }),
      ]);
    } finally {
      clearTimeout(deadline);
      execution.settledWaiters.delete(resolveSettled);
    }
    return execution.settled;
  }

  public controlUserProxy(
    chatId: string,
    action: 'enable' | 'disable' | 'pause' | 'resume' | 'intervention' | 'model' | 'configure',
    value?: ProxyInterventionLevel | string,
    settings?: ProxyControlSettings,
    followChatModel?: boolean,
  ): boolean {
    const execution = this.findExecution(chatId);
    const projectId = execution?.orchestratorProjectId || chatId;
    if (action === 'configure' && !settings) return false;
    const previousControl = readProxyControl(chatId);
    const requestedSelection = String(action === 'configure' ? settings!.modelSelection : value || 'auto').trim() || 'auto';
    const selectedModel = parseModelEntryKey(requestedSelection);
    const selection = selectedModel ? modelEntryKey(selectedModel.provider, selectedModel.modelId) : 'auto';
    if (action === 'model' || action === 'configure') {
      if (requestedSelection !== 'auto' && !selectedModel) return false;
    }
    if (action === 'resume' && !previousControl.enabled) return false;
    const patch = action === 'configure' ? { ...settings!, modelSelection: selection }
      : action === 'enable' || action === 'resume' ? { enabled: true, paused: false }
      : action === 'disable' ? { enabled: false, paused: false }
      : action === 'pause' ? { paused: true }
      : action === 'intervention' ? { intervention: value as ProxyInterventionLevel }
      : { modelSelection: selection, ...(typeof followChatModel === 'boolean' ? { followChatModel } : {}) };
    const control = updateProxyControl(chatId, patch);
    if (execution) {
      const pinned = execution.launchSpec.pinnedContext || {};
      execution.launchSpec.pinnedContext = {
        ...pinned,
        autonomy: { ...pinned.autonomy, enabled: control.enabled, paused: control.paused, intervention: control.intervention, proxyModelSelection: control.modelSelection },
      };
    }
    if (action === 'configure') action = !control.enabled ? 'disable' : control.paused ? 'pause' : 'enable';
    if (settings) {
      setUserProxyIntervention(projectId, control.intervention);
      if (execution) this.applyUserProxyModel(execution, projectId, control.modelSelection);
    }
    if (action === 'pause' || action === 'disable') {
      pauseUserProxyRuntime(projectId);
      return true;
    }
    if (action === 'resume' || action === 'enable') {
      // During attachment/model preparation, the pipeline will start Proxy
      // from the latest saved control. Do not create a provisional supervisor
      // that the pipeline would immediately replace and lose its directives.
      if (execution?.status === 'running' && !execution.settled && execution.orchestratorProjectId) {
        const pinned = execution.launchSpec.pinnedContext || {};
        if (!resumeUserProxyRuntime(projectId)) {
          const runtimeSettings = execution.launchSpec.runtimeSettings || buildScopedRuntimeSettings();
          const configured = getMainAgentModelConfig(execution.mode, runtimeSettings);
          const proxyModel = parseModelEntryKey(control.modelSelection);
          const provider: MainAgentProvider = proxyModel ? proxyModel.provider
            : isModelProvider(pinned.selectedModelProvider) ? pinned.selectedModelProvider : configured.provider;
          const modelId = proxyModel ? proxyModel.modelId : pinned.selectedModelName || configured.modelName;
          const settings = { ...runtimeSettings, modelOverrides: { ...runtimeSettings.modelOverrides, [provider]: modelId } };
          const runtime = startUserProxyRuntime({
            context: { ...pinned, projectId, selectedModelProvider: pinned.selectedModelProvider || configured.provider, selectedModelName: pinned.selectedModelName || configured.modelName, strictModelSelection: true } as any,
            objective: execution.prompt,
            mode: MODEL_PROVIDER_MODE[provider],
            apiKey: getScopedRuntimeApiKey(settings, provider),
            runtimeSettings: settings,
            history: execution.launchSpec.history,
            attachments: execution.launchSpec.mediaAttachments,
            onTrace: trace => this.appendTrace(execution, { ...trace, auxiliaryRuntime: true, contextOwner: 'user_proxy' }, !pinned.disableTaskStore),
            steer: (message, metadata) => this.addSteeringMessage(chatId, message, undefined, metadata),
            stopMain: (reason, metadata) => this.stopAgent(chatId, reason, metadata),
            queueNext: (message, rationale) => this.queueProxyTask(chatId, message, rationale).accepted,
          });
          if (runtime) {
            for (const directive of claimDormantProxyDirectives(chatId)) runtime.receiveManagerDirective(directive);
            for (const entry of execution.traceBuffer.slice(-36)) runtime.observe(entry.data);
          }
        }
        setUserProxyIntervention(projectId, control.intervention);
      }
      if (!execution || execution.settled) void this.startNextQueuedWork(chatId);
      return true;
    }
    if (action === 'intervention') {
      const level = value as ProxyInterventionLevel;
      const appliedToLiveRuntime = setUserProxyIntervention(projectId, level);
      return appliedToLiveRuntime || readProxyControl(chatId).intervention === level;
    }

    if (execution) this.applyUserProxyModel(execution, projectId, selection);
    return true;
  }

  private applyUserProxyModel(execution: AgentExecution, projectId: string, selection: string): void {
    const selectedModel = parseModelEntryKey(selection);
    const runtimeSettings = execution.launchSpec.runtimeSettings || buildScopedRuntimeSettings();
    const activeProvider = execution.launchSpec.pinnedContext?.selectedModelProvider;
    const provider = selectedModel ? selectedModel.provider : isModelProvider(activeProvider)
      ? activeProvider : getMainAgentModelConfig(execution.mode, runtimeSettings).provider;
    const modelId = selection === 'auto'
      ? String(execution.launchSpec.pinnedContext?.selectedModelName || '').trim()
      : selectedModel?.modelId || '';
    const modelSettings = modelId
      ? { ...runtimeSettings, modelOverrides: { ...runtimeSettings.modelOverrides, [provider]: modelId } }
      : runtimeSettings;
    setUserProxyModel(projectId, {
      mode: MODEL_PROVIDER_MODE[provider],
      apiKey: getScopedRuntimeApiKey(modelSettings, provider),
      runtimeSettings: modelSettings,
      modelSelection: selection,
    });
  }

  private queueSnapshotClock = 0;

  public getQueuedFollowUpSnapshot(chatId: string) {
    this.ensureQueueState();
    // Enqueue, prioritization and handoff can mutate the array in place.
    // Edits to an individual queued request replace its record.
    const queue = this.userFollowUpQueues.get(chatId);
    const cached = queue && queueSnapshots.get(queue);
    let items: QueuedUserFollowUpSummary[];
    if (queue && cached && cached.order.length === queue.length &&
        queue.every((item, index) => item === cached.order[index])) {
      items = cached.items;
    } else {
      items = queue?.length ? this.getQueuedFollowUps(chatId) : [];
      if (queue?.length) queueSnapshots.set(queue, { order: queue.slice(), items });
    }
    const hold = this.queueHeldChats.get(chatId);
    const retryAt = this.queueRetryAt.get(chatId);
    // Response ordering still advances independently of payload reuse.
    this.queueSnapshotClock = Math.max(Date.now() * 1000, (this.queueSnapshotClock || 0) + 1);
    return {
      items,
      queueRevision: this.queueSnapshotClock,
      queueHeld: hold?.held === true,
      ...(hold?.held && hold.reason ? { queueHeldReason: hold.reason } : {}),
      ...(retryAt ? { queueRetryAt: retryAt } : {}),
    };
  }

  public getQueuedFollowUps(chatId: string): QueuedUserFollowUpSummary[] {
    this.ensureQueueState();
    return (this.userFollowUpQueues.get(chatId) || []).map(item => ({
      id: item.id,
      runId: item.runId,
      chatId: item.chatId,
      text: item.prompt,
      createdAt: item.createdAt,
      attachmentCount: item.mediaAttachments.length,
      attachments: item.mediaAttachments.map(attachment => ({
        id: attachment.id, name: attachment.name, path: attachment.path || attachment.localPath,
        localPath: attachment.path || attachment.localPath, mimeType: attachment.mimeType,
        originalPath: attachment.originalPath,
        previewUrl: attachment.id
          ? `/api/chat/media?chatId=${encodeURIComponent(chatId)}&id=${encodeURIComponent(attachment.id)}`
          : undefined,
        size: attachment.size,
      })),
      lane: item.lane ?? (item.steeringMessages?.length ? 'steering_handoff' : 'message'),
      ...(item.queuePosition !== undefined ? { queuePosition: item.queuePosition } : {}),
      ...(item.steerWhenReadyRunId ? { steerWhenReadyRunId: item.steerWhenReadyRunId } : {}),
      ...(item.steeringMessages?.length ? { steeringIds: item.steeringMessages.map(message => message.id) } : {}),
      ...(item.runtimeOverride ? {
        modelSelection: `${ item.runtimeOverride.selectedModelProvider }:${ item.runtimeOverride.selectedModelName }`,
        thinkingLevel: item.runtimeOverride.thinkingLevel,
      } : {}),
    }));
  }

  public queueUserFollowUp(
    chatId: string,
    prompt: string,
    mediaAttachments: any[] = [],
    requestedId?: string,
    requestedCreatedAt?: number,
    runtimeOverride?: QueuedUserFollowUp['runtimeOverride'],
    steeringMessages?: QueuedUserFollowUp['steeringMessages'],
    desktopAdmissionEpoch?: number,
    permissionMode?: ChatPermissionMode,
    lane?: QueueLane,
  ): {
    accepted: boolean;
    status: 'queued' | 'starting' | 'not_found' | 'queue_full' | 'cancelled';
    item?: QueuedUserFollowUpSummary;
    handoffPending?: boolean;
    message: string;
  } {
    this.ensureQueueState();
    if (isRewinding(chatId)) return { accepted: false, status: 'cancelled', message: 'This chat is being rewound.' };
    this.cancelledFollowUpAdmissions ??= new Map();
    if (requestedId && this.hasCancelledFollowUp(chatId, requestedId)) {
      return { accepted: false, status: 'cancelled', message: 'This queued admission was cancelled.' };
    }
    const priorReceipt = this.userFollowUpReceipts.get(chatId)?.get(requestedId || '');
    if (priorReceipt) {
      const currentExecution = this.executions.get(chatId);
      const receiptStillQueued = Boolean(
        this.userFollowUpQueues.get(chatId)?.some(item => item.id === priorReceipt.id)
      );
      const receiptRunIsCurrent = Boolean(
        currentExecution &&
        currentExecution.runId === priorReceipt.runId
      );
      return {
        accepted: true,
        status: receiptStillQueued ? 'queued' : 'starting',
        item: priorReceipt,
        handoffPending: (!receiptStillQueued && receiptRunIsCurrent) || Boolean(
          currentExecution &&
          receiptStillQueued && currentExecution.status !== 'running'
        ),
        message: 'Follow-up was already accepted.',
      };
    }
    const execution = this.executions.get(chatId);
    if (this.isDesktopHumanAdmissionBlocked(desktopAdmissionEpoch)) {
      if (requestedId) this.removeQueuedFollowUp(chatId, requestedId);
      return { accepted: false, status: 'cancelled', message: 'This queued request was stopped when the app window closed.' };
    }
    const hasExistingQueue = Boolean(this.userFollowUpQueues.get(chatId)?.length);
    if (!execution && !hasExistingQueue) {
      return { accepted: false, status: 'not_found', message: 'No agent run exists for this chat.' };
    }
    const queue = this.userFollowUpQueues.get(chatId) || [];
    const id = requestedId || randomUUID();
    const duplicate = queue.find(item => item.id === id);
    if (duplicate) {
      const item = this.getQueuedFollowUps(chatId).find(entry => entry.id === duplicate.id);
      return { accepted: true, status: 'queued', item, message: 'Follow-up was already queued.' };
    }
    if (queue.length >= MAX_USER_FOLLOW_UP_QUEUE && !steeringMessages?.length) {
      return { accepted: false, status: 'queue_full', message: 'The follow-up queue is full.' };
    }

    const resolvedLane: QueueLane = lane ?? (steeringMessages?.length ? 'steering_handoff' : 'message');
    const maxLanePos = queue
      .filter(entry => (entry.lane ?? (entry.steeringMessages?.length ? 'steering_handoff' : 'message')) === resolvedLane)
      .reduce((max, entry) => Math.max(max, entry.queuePosition ?? -1), -1);

    const item: QueuedUserFollowUp = {
      id,
      runId: requestedId || `queued_${randomUUID()}`,
      chatId,
      prompt: String(prompt || '').trim(),
      mediaAttachments: Array.isArray(mediaAttachments) ? [...mediaAttachments] : [],
      createdAt: Number.isFinite(requestedCreatedAt) && Number(requestedCreatedAt) > 0
        ? Number(requestedCreatedAt)
        : Date.now(),
      lane: resolvedLane,
      queuePosition: maxLanePos + 1,
      ...(runtimeOverride ? { runtimeOverride } : {}),
      ...(steeringMessages ? { steeringMessages } : {}),
      ...(permissionMode ? { permissionMode } : {}),
    };
    const nextQueue = orderQueuedFollowUps([...queue, item]);
    normalizeQueueLanePositions(nextQueue);
    this.userFollowUpQueues.set(chatId, nextQueue);
    this.persistQueueState();
    this.notifyTraceWaiters(chatId);

    const summary = this.getQueuedFollowUps(chatId).find(entry => entry.id === id);
    if (summary) {
      const receipts = this.userFollowUpReceipts.get(chatId) || new Map<string, QueuedUserFollowUpSummary>();
      receipts.set(id, summary);
      while (receipts.size > 200) receipts.delete(receipts.keys().next().value!);
      this.userFollowUpReceipts.set(chatId, receipts);
    }
    const isHeld = this.queueHeldChats.get(chatId)?.held === true;
    const readyToStart = (!execution || execution.settled) && !isHeld;
    if (readyToStart) queueMicrotask(() => void this.startNextQueuedWork(chatId));
    return {
      accepted: true,
      status: readyToStart ? 'starting' : 'queued',
      item: summary,
      handoffPending: Boolean(execution && (execution.status !== 'running' || execution.cancelled)),
      message: readyToStart
        ? 'Follow-up is starting.'
        : isHeld
          ? 'Follow-up added to the paused queue.'
          : 'Follow-up queued after the active run.',
    };
  }

  public hasCancelledFollowUp(chatId: string, id: string): boolean {
    const admissionId = normalizeAdmissionId(id);
    const cancelled = this.cancelledFollowUpAdmissions?.get(chatId);
    return Boolean(cancelled?.has(admissionId) || cancelled?.has(id) || cancelled?.has(`steering-turn-${admissionId}`));
  }

  public removeQueuedFollowUp(chatId: string, id: string): boolean {
    if (this.hasCancelledFollowUp(chatId, id)) return true;
    const admissionId = normalizeAdmissionId(id);
    const queue = this.userFollowUpQueues.get(chatId) || [];
    const receipt = this.userFollowUpReceipts.get(chatId)?.get(id);
    const execution = this.executions.get(chatId);
    const matches = (value: string) => normalizeAdmissionId(value) === admissionId;
    const pendingSteering = execution?.steeringQueue.some(item => matches(item.id));
    // Codex cannot retract an individual message after turn/steer is sent.
    if (execution?.steeringQueue.some(item => item.liveDispatched && matches(item.id))) return false;
    const pendingFollowUp = queue.some(item => item.steeringMessages?.length
      ? item.steeringMessages.some(message => matches(message.id)) : matches(item.id));
    // Removing pending work is not permission to stop an already admitted run.
    if (receipt && !pendingFollowUp && !pendingSteering) return false;
    this.cancelledFollowUpAdmissions ??= new Map();
    const cancelled = this.cancelledFollowUpAdmissions.get(chatId) || new Set<string>();
    cancelled.add(admissionId);
    while (cancelled.size > 200) cancelled.delete(cancelled.values().next().value!);
    this.cancelledFollowUpAdmissions.set(chatId, cancelled);
    while (this.cancelledFollowUpAdmissions.size > 200) {
      this.cancelledFollowUpAdmissions.delete(this.cancelledFollowUpAdmissions.keys().next().value!);
    }
    const next = queue.flatMap(item => {
      if (!item.steeringMessages?.length) return matches(item.id) ? [] : [item];
      const remaining = item.steeringMessages.filter(message => !matches(message.id));
      if (remaining.length === item.steeringMessages.length) return [item];
      if (!remaining.length) return [];
      // Removing one message during the completion handoff must leave the
      // other messages and their attachments available to the successor.
      return [{
        ...item, steeringMessages: remaining,
        prompt: remaining.map(message => message.text).join('\n\n'),
        mediaAttachments: remaining.every(message => Array.isArray(message.attachments))
          ? remaining.flatMap(message => message.attachments || []) : item.mediaAttachments,
        createdAt: remaining[0].createdAt || item.createdAt,
      }];
    });
    if (next.length > 0) {
      normalizeQueueLanePositions(next);
      this.userFollowUpQueues.set(chatId, next);
    } else {
      this.userFollowUpQueues.delete(chatId);
      this.clearQueueRetry(chatId);
    }
    if (execution) {
      execution.steeringQueue = execution.steeringQueue.filter(item => !matches(item.id));
      execution.steerReceipts?.set(admissionId, 'cancelled');
      this.appendTrace(execution, {
        id: `queue-cancelled:${chatId}:${admissionId}`,
        type: 'steering_cancelled', admissionId, steeringId: admissionId,
        steeringIds: [admissionId, id], ownerChatId: chatId, timestamp: Date.now(),
      });
    }
    this.persistQueueState();
    this.notifyTraceWaiters(chatId);
    return true;
  }

  public prioritizeQueuedFollowUp(chatId: string, id: string): boolean {
    this.ensureQueueState();
    const queue = this.userFollowUpQueues.get(chatId);
    if (!queue) return false;
    const index = queue.findIndex(item => item.id === id);
    if (index < 0) return false;
    if (index > 0) {
      const [item] = queue.splice(index, 1);
      const lane: QueueLane = item.lane ?? (item.steeringMessages?.length ? 'steering_handoff' : 'message');
      const locked = lane === 'message'
        ? queue.filter(entry => (entry.lane ?? (entry.steeringMessages?.length ? 'steering_handoff' : 'message')) !== 'message')
        : [];
      const rest = lane === 'message'
        ? queue.filter(entry => (entry.lane ?? (entry.steeringMessages?.length ? 'steering_handoff' : 'message')) === 'message')
        : queue;
      const reordered = [...locked, item, ...rest];
      normalizeQueueLanePositions(reordered);
      this.userFollowUpQueues.set(chatId, reordered);
      this.persistQueueState();
      this.notifyTraceWaiters(chatId);
    }
    const execution = this.executions.get(chatId);
    if ((!execution || execution.settled) && !this.queueHeldChats.get(chatId)?.held) {
      this.clearQueueRetry(chatId);
      queueMicrotask(() => void this.startNextQueuedWork(chatId));
    }
    return true;
  }

  /**
   * Reorder a user-lane queued follow-up before `beforeId` (or to the end when
   * `beforeId` is null). Automatic/steering handoff lanes remain protected.
   */
  public reorderQueuedFollowUp(chatId: string, id: string, beforeId: string | null): boolean {
    this.ensureQueueState();
    const queue = this.userFollowUpQueues.get(chatId);
    if (!queue?.length) return false;
    const moving = queue.find(item => item.id === id);
    if (!moving) return false;
    const movingLane: QueueLane = moving.lane ?? (moving.steeringMessages?.length ? 'steering_handoff' : 'message');
    if (movingLane !== 'message') return false;

    const lockedPrefix = queue.filter(item => (item.lane ?? (item.steeringMessages?.length ? 'steering_handoff' : 'message')) !== 'message');
    const messageLane = queue.filter(item => (item.lane ?? (item.steeringMessages?.length ? 'steering_handoff' : 'message')) === 'message');
    const withoutMoving = messageLane.filter(item => item.id !== id);
    const targetIdx = beforeId === null
      ? withoutMoving.length
      : withoutMoving.findIndex(item => item.id === beforeId);
    if (targetIdx < 0) return false;
    withoutMoving.splice(targetIdx, 0, moving);
    const reordered = [...lockedPrefix, ...withoutMoving];
    normalizeQueueLanePositions(reordered);
    this.userFollowUpQueues.set(chatId, reordered);
    this.persistQueueState();
    this.notifyTraceWaiters(chatId);
    return true;
  }

  /**
   * Edit a queued follow-up's prompt, attachments, permission mode, or model
   * override in place without losing its queue position or idempotency ID.
   */
  public editQueuedFollowUp(
    chatId: string,
    id: string,
    patch: {
      prompt?: string;
      mediaAttachments?: any[];
      permissionMode?: ChatPermissionMode;
      runtimeOverride?: QueuedUserFollowUp['runtimeOverride'];
    },
  ): boolean {
    this.ensureQueueState();
    const queue = this.userFollowUpQueues.get(chatId);
    if (!queue?.length) return false;
    const index = queue.findIndex(item => item.id === id);
    if (index < 0) return false;
    const current = queue[index];
    const currentLane: QueueLane = current.lane ?? (current.steeringMessages?.length ? 'steering_handoff' : 'message');
    if (currentLane === 'steering_handoff' || currentLane === 'automatic') return false;

    const nextPrompt = patch.prompt !== undefined ? String(patch.prompt).trim() : current.prompt;
    const nextMedia = patch.mediaAttachments !== undefined ? [...patch.mediaAttachments] : current.mediaAttachments;
    if (!nextPrompt && nextMedia.length === 0) return false;

    // A slash command must run as its own turn; clear any parked steer flag.
    const isSlash = nextPrompt.startsWith('/');
    const updated: QueuedUserFollowUp = {
      ...current,
      prompt: nextPrompt,
      mediaAttachments: nextMedia,
      ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
      ...(patch.runtimeOverride !== undefined ? { runtimeOverride: patch.runtimeOverride } : {}),
      ...(isSlash ? { steerWhenReadyRunId: undefined } : {}),
    };
    const nextQueue = queue.slice();
    nextQueue[index] = updated;
    this.userFollowUpQueues.set(chatId, nextQueue);
    this.persistQueueState();
    this.notifyTraceWaiters(chatId);
    return true;
  }

  public setQueueHeld(chatId: string, held: boolean, reason?: string): void {
    this.ensureQueueState();
    if (held) {
      this.clearQueueRetry(chatId);
      this.queueHeldChats.set(chatId, { held: true, ...(reason ? { reason } : {}), updatedAt: Date.now() });
    } else {
      this.queueHeldChats.delete(chatId);
      this.clearQueueRetry(chatId);
    }
    this.persistQueueState();
    this.notifyTraceWaiters(chatId);
    if (!held) {
      const execution = this.executions.get(chatId);
      if ((!execution || execution.settled) && this.userFollowUpQueues.get(chatId)?.length) {
        queueMicrotask(() => void this.startNextQueuedWork(chatId));
      }
    }
  }

  public isQueueHeld(chatId: string): boolean {
    this.ensureQueueState();
    return this.queueHeldChats.get(chatId)?.held === true;
  }

  /** Explicitly start a specific queued item when idle/held (mirrors T3's queued-run.start). */
  public startQueuedFollowUpNow(chatId: string, id?: string): boolean {
    this.ensureQueueState();
    const execution = this.executions.get(chatId);
    if (execution && (execution.status === 'running' || !execution.settled)) return false;
    if (id && !this.prioritizeQueuedFollowUp(chatId, id)) return false;
    this.setQueueHeld(chatId, false);
    this.clearQueueRetry(chatId);
    queueMicrotask(() => void this.startNextQueuedWork(chatId));
    return true;
  }

  /** Transfer ownership atomically; park with steerWhenReadyRunId if the turn is still starting. */
  public steerQueuedFollowUp(chatId: string, id: string): boolean {
    this.ensureQueueState();
    if (this.hasCancelledFollowUp(chatId, id)) return false;
    if (this.hasAcceptedSteering(chatId, id)) return true;
    const queue = this.userFollowUpQueues.get(chatId) || [];
    const item = queue.find(entry => entry.id === id);
    if (!item) return Boolean(this.userFollowUpReceipts.get(chatId)?.has(id));
    // Slash commands run as separate turns (same policy as T3 Code).
    if (String(item.prompt || '').trim().startsWith('/')) {
      return this.prioritizeQueuedFollowUp(chatId, id);
    }
    const execution = this.executions.get(chatId);
    if (!execution || execution.status !== 'running' || execution.settled || execution.completedAt) {
      this.setQueueHeld(chatId, false);
      return this.prioritizeQueuedFollowUp(chatId, id);
    }
    // If the turn is still preparing/starting before its live handler attaches,
    // mark steerWhenReadyRunId so it's immediately flushed/folded when ready.
    if (execution.phase === 'preparing' || execution.phase === 'starting') {
      const nextQueue = queue.map(entry =>
        entry.id === id ? { ...entry, steerWhenReadyRunId: execution.runId } : entry,
      );
      this.userFollowUpQueues.set(chatId, nextQueue);
      this.persistQueueState();
      this.notifyTraceWaiters(chatId);
    }
    if (!this.addSteeringMessage(chatId,
      item.prompt || 'Please review the attached files.', id,
      { createdAt: item.createdAt, attachments: item.mediaAttachments }, execution.runId)) return false;
    const remaining = queue.filter(entry => entry.id !== id);
    if (remaining.length) {
      normalizeQueueLanePositions(remaining);
      this.userFollowUpQueues.set(chatId, remaining);
    } else {
      this.userFollowUpQueues.delete(chatId);
      this.clearQueueRetry(chatId);
    }
    this.persistQueueState();
    this.notifyTraceWaiters(chatId);
    return true;
  }

  public clearQueuedFollowUps(
    chatId: string,
    admittedAtOrBefore = Number.POSITIVE_INFINITY,
  ): number {
    const queue = this.userFollowUpQueues.get(chatId) || [];
    const retained = queue.filter(item => item.createdAt > admittedAtOrBefore);
    const count = queue.length - retained.length;
    // Remember Stop's removals just like an individual queue cancellation.
    // A late retry of a lost enqueue reply must not resurrect stopped work.
    for (const item of queue) {
      if (item.createdAt <= admittedAtOrBefore) {
        const ids = item.steeringMessages?.length ? item.steeringMessages.map(message => message.id) : [item.id];
        for (const id of ids) this.removeQueuedFollowUp(chatId, id);
      }
    }
    if (retained.length > 0) {
      normalizeQueueLanePositions(retained);
      this.userFollowUpQueues.set(chatId, retained);
    } else {
      this.userFollowUpQueues.delete(chatId);
      this.clearQueueRetry(chatId);
    }
    this.persistQueueState();
    return count;
  }

  private async startNextQueuedWork(chatId: string): Promise<void> {
    this.ensureQueueState();
    if (this.queueHeldChats.get(chatId)?.held) return;
    const current = this.executions.get(chatId);
    if (current && (current.status === 'running' || !current.settled)) return;
    const compaction = getManualCompactionJob(chatId);
    if (compaction) {
      await compaction.catch(() => undefined);
      return this.startNextQueuedWork(chatId);
    }
    const queue = this.userFollowUpQueues.get(chatId);
    if (!queue?.length) {
      this.clearQueueRetry(chatId);
      await this.startNextProxyTask(chatId);
      return;
    }
    const ordered = orderQueuedFollowUps(queue);
    const next = ordered[0];
    if (next) {
      if (this.shouldDeferDesktopQueue(current)) {
        this.deferredDesktopQueues.add(chatId);
        return;
      }
      const runtimeSettings = next.runtimeOverride?.runtimeSettings
        || buildScopedRuntimeSettings();
      const history = current ? [...current.launchSpec.history] : [];
      if (current) {
        history.push({ role: 'user', parts: [{ text: getVisibleRunPrompt(current.prompt) }], contextTurnId: `user-turn-${current.runId}` });
        for (const { data } of current.traceBuffer) {
          if (data?.type !== 'steering_received' || !data.text || data.subAgentId || data.subAgentChatId ||
            (data.subAgent && data.subAgent !== 'Main') || data._autonomyProxy) continue;
          history.push({
            role: 'user', parts: [{ text: data.text }],
            contextTurnId: `user:${current.runId}:${data.id || data.turnId}`,
          });
        }
        if (current.finalAnswer && current.status !== 'stopped') {
          history.push({ role: 'model', parts: [{ text: current.finalAnswer }] });
        }
      }

      const queuedPinnedContext = next.runtimeOverride
        ? {
            ...(current?.launchSpec.pinnedContext || {}),
            selectedModelProvider: next.runtimeOverride.selectedModelProvider,
            selectedModelName: next.runtimeOverride.selectedModelName,
            strictModelSelection: true,
            thinkingLevel: next.runtimeOverride.thinkingLevel
              || current?.launchSpec.pinnedContext?.thinkingLevel,
            ...(next.runtimeOverride.modelThinkingCapability
              ? { modelThinkingCapability: next.runtimeOverride.modelThinkingCapability }
              : {}),
            ...(Array.isArray(next.runtimeOverride.modelWireCapabilities) && next.runtimeOverride.modelWireCapabilities.length > 0
              ? { modelWireCapabilities: next.runtimeOverride.modelWireCapabilities }
              : {}),
          }
        : current?.launchSpec.pinnedContext || {};
      const result = this.startAgent(
        chatId,
        next.prompt || 'Please review the attached file or media and help me with it.',
        history,
        next.runtimeOverride?.mode || current?.launchSpec.mode || 'think',
        current?.launchSpec.userId || 'default_user',
        {
          ...queuedPinnedContext,
          permissionMode: next.permissionMode ?? queuedPinnedContext.permissionMode,
          autonomy: { ...queuedPinnedContext.autonomy, origin: undefined, proxyTaskId: undefined, proxyTaskPrompt: undefined },
          steeringMessages: next.steeringMessages || [],
        },
        next.mediaAttachments,
        current?.launchSpec.userName || 'Developer',
        runtimeSettings.preferredGeminiApiKey,
        runtimeSettings,
        next.runId,
        undefined,
        true,
      );
      if (result.status === 'started') {
        const remaining = (this.userFollowUpQueues.get(chatId) || []).filter(entry => entry.id !== next.id);
        if (remaining.length === 0) this.userFollowUpQueues.delete(chatId);
        else {
          normalizeQueueLanePositions(remaining);
          this.userFollowUpQueues.set(chatId, remaining);
        }
        this.clearQueueRetry(chatId);
        this.persistQueueState();
        this.notifyTraceWaiters(chatId);
        return;
      }

      console.warn(`[AgentRegistry] Queued follow-up could not start for ${chatId.substring(0, 8)}...: ${result.message}`);
      if (result.status === 'no_keys' || result.status === 'already_running') {
        this.scheduleQueueRetry(chatId);
      }
      return;
    }

    await this.startNextProxyTask(chatId);
  }

  public queueProxyTask(
    chatId: string,
    prompt: string,
    rationale = '',
    options: { dependency?: string; supersedesTaskId?: string; mediaAttachments?: ProxyTaskInput['mediaAttachments']; model?: ProxyTaskInput['model']; workspace?: ProxyTaskInput['workspace'] } = {},
  ): {
    accepted: boolean;
    status: 'pending' | 'starting' | 'failed';
    id: string;
    error?: string;
  } {
    return this.queueProxyWorkflow(chatId, [{ prompt, rationale, dependency: options.dependency, mediaAttachments: options.mediaAttachments, model: options.model, workspace: options.workspace }], options.supersedesTaskId);
  }

  public queueProxyWorkflow(
    chatId: string,
    tasks: ProxyTaskInput[],
    supersedesTaskId?: string,
  ): { accepted: boolean; status: 'pending' | 'starting' | 'failed'; id: string; error?: string } {
    if (isRewinding(chatId)) return { accepted: false, status: 'failed', id: '', error: 'This chat is being rewound.' };
    let task;
    try {
      [task] = enqueueProxyTasks(chatId, tasks, supersedesTaskId);
    } catch (error: any) {
      return { accepted: false, status: 'failed', id: '', error: error?.message || 'The tasks could not be queued.' };
    }
    const execution = this.findExecution(chatId);
    const running = execution?.status === 'running' || (execution && !execution.settled);
    // Start the handoff in the current event-loop turn. An unref'ed timer can
    // be abandoned when the route/request scope goes idle, leaving a task
    // permanently marked pending even though Proxy Manager reported "starting".
    if (!running && !this.userFollowUpQueues.get(chatId)?.length) {
      void this.startNextProxyTask(chatId);
      const settledTask = readProxyControl(chatId).taskQueue.find(item => item.id === task.id);
      if (settledTask?.status === 'failed') {
        return {
          accepted: false,
          status: 'failed',
          id: task.id,
          error: settledTask.error || 'Main could not start the delegated task.',
        };
      }
    }
    const admittedTask = readProxyControl(chatId).taskQueue.find(item => item.id === task.id);
    return { accepted: true, status: admittedTask?.status === 'started' || admittedTask?.status === 'starting' ? 'starting' : 'pending', id: task.id };
  }

  private async startNextProxyTask(chatId: string): Promise<void> {
    const admissionControl = readProxyControl(chatId);
    if (!admissionControl.enabled || admissionControl.paused) return;
    const current = this.findExecution(chatId);
    if (current && (current.status === 'running' || !current.settled)) return;
    const compaction = getManualCompactionJob(chatId);
    if (compaction) {
      await compaction.catch(() => undefined);
      return this.startNextQueuedWork(chatId);
    }
    if (this.shouldDeferDesktopQueue(current)) {
      this.deferredDesktopQueues.add(chatId);
      return;
    }
    const task = claimNextProxyTask(chatId);
    if (!task) return;

    try {
    const control = readProxyControl(chatId);
    const baseRuntimeSettings = current?.launchSpec.runtimeSettings || buildScopedRuntimeSettings();
    const requestedTaskModel = task.model;
    const taskProvider = requestedTaskModel && isModelProvider(requestedTaskModel.provider) ? requestedTaskModel.provider : undefined;
    const taskModel = taskProvider && task.model?.modelId?.trim() ? task.model.modelId.trim() : undefined;
    const runtimeSettings = taskProvider && taskModel
      ? { ...baseRuntimeSettings, modelOverrides: { ...baseRuntimeSettings.modelOverrides, [taskProvider]: taskModel } }
      : baseRuntimeSettings;
    const predecessor = task.dependsOnTaskId ? control.taskQueue.find(item => item.id === task.dependsOnTaskId) : undefined;
    const priorHistory = predecessor
      ? buildProxyTaskHistory([], predecessor.prompt,
        predecessor.result || predecessor.error || (current?.runId === predecessor.runId ? current?.finalAnswer : '') || `The prerequisite has no saved result. Its last recorded status is ${predecessor.status}; do not assume it succeeded.`, true)
      : current
      ? buildProxyTaskHistory(
        current.launchSpec.history,
        String(current.launchSpec.pinnedContext?.autonomy?.proxyTaskPrompt || current.prompt),
        current.finalAnswer,
        Boolean(task.dependency),
      )
      : [];
    const basePinned = current?.launchSpec.pinnedContext || {};
    const pinnedContext = {
      ...basePinned,
      ...(task.workspace ? {
        workspacePath: task.workspace.path,
        paths: task.workspace.paths,
        isFocusedWorkspace: Boolean(task.workspace.path),
        runLocation: task.workspace.runLocation,
      } : {}),
      ...(taskProvider && taskModel ? { selectedModelProvider: taskProvider, selectedModelName: taskModel, strictModelSelection: true } : {}),
      agentRuntime: basePinned.agentRuntime || 'autonomy_v1',
      autonomy: {
        ...(basePinned.autonomy || {}),
        enabled: control.enabled,
        paused: control.paused,
        collaboration: 'user_proxy',
        initiative: 'high',
        verification: 'adaptive',
        intervention: control.intervention,
        proxyModelSelection: control.modelSelection,
        origin: 'proxy_manager',
        proxyTaskId: task.id,
        proxyTaskPrompt: task.prompt,
      },
    };
    const result = this.startAgent(
      chatId,
      task.dependency
        ? `${task.prompt}\n\nDependency: ${task.dependency}. Use the immediately preceding result in conversation history as evidence. If that run failed, recover from its visible partial result or explain the unresolved dependency; do not silently skip this task. Do not repeat completed work unless a correction is required.`
        : task.prompt,
      priorHistory,
      taskProvider ? MODEL_PROVIDER_MODE[taskProvider] : current?.launchSpec.mode || 'think',
      current?.launchSpec.userId || 'default_user',
      pinnedContext,
      task.mediaAttachments || [],
      current?.launchSpec.userName || 'Developer',
      runtimeSettings.preferredGeminiApiKey,
      runtimeSettings,
    );
    settleProxyTask(chatId, task.id, result.status === 'started'
      ? { status: 'started', runId: result.runId }
      : { status: 'failed', error: result.message });
    } catch (error: any) {
      settleProxyTask(chatId, task.id, { status: 'failed', error: error?.message || 'Main could not start the delegated task.' });
    }
  }

  public getProxyManagerContext(chatId: string): Record<string, any> {
    const execution = this.findExecution(chatId);
    const projectId = execution?.orchestratorProjectId || chatId;
    const proxyControl = readProxyControl(chatId);
    const proxySnapshot = getUserProxyManagerSnapshot(projectId);
    if (proxySnapshot) proxySnapshot.interventionLevel = proxyControl.intervention;
    const visibleTypes = new Set(['task_plan', 'plan', 'work_note', 'tool_call', 'tool_result', 'tool_result_preview', 'file_preview', 'evidence', 'error', 'steering_received', 'steering_applied', 'autonomy_proxy_status', 'sub_agent_spawn', 'sub_agent_complete', 'sub_agent_error', 'inter_agent_message', 'answer', 'done']);
    const internalProxyControlPhases = new Set(['independent_supervision', 'watching', 'policy_changed', 'model_changed']);
    const activity = (execution?.traceBuffer || [])
      .map(entry => ({ ...entry.data, timestamp: entry.timestamp }))
      .filter(trace =>
        visibleTypes.has(String(trace?.type || '')) &&
        !(
          trace?.type === 'autonomy_proxy_status' &&
          internalProxyControlPhases.has(String(trace?.phase || '').trim().toLowerCase())
        )
      )
      .slice(-36)
      .map(trace => {
        const delegation = delegationTelemetryFromTrace(trace);
        return {
          type: String(trace.type || ''),
          text: formatUnknownError(
            delegation?.summary ?? trace.text ?? trace.data ?? trace.output ?? trace.result ?? trace.error,
            '',
            2400,
          ),
          tool: String(trace.tool || trace.toolName || trace.name || '').slice(0, 120),
          success: trace.success,
          phase: trace.phase,
          delegation: delegation || undefined,
          timestamp: trace.timestamp,
        };
      });
    return {
      chatId,
      run: execution ? {
        status: execution.status,
        settling: !execution.settled && execution.status !== 'running',
        runId: execution.runId,
        objective: execution.prompt.slice(0, 6000),
        startedAt: execution.startedAt,
        mode: execution.mode,
        effectiveModel: execution.effectiveModel,
        finalAnswer: execution.status === 'running' ? '' : execution.finalAnswer.slice(0, 5000),
      } : { status: 'idle', objective: '' },
      activity,
      workspace: {
        path: execution?.launchSpec.pinnedContext?.workspacePath || '',
        pinnedPaths: Array.isArray(execution?.launchSpec.pinnedContext?.paths)
          ? execution.launchSpec.pinnedContext.paths.slice(0, 20)
          : [],
      },
      capabilities: this.getMainCapabilitySummary(activity, execution?.prompt || ''),
      proxy: proxySnapshot,
      proxyControl: {
        ...proxyControl,
        taskQueue: proxyControl.taskQueue.map(task => ({ ...task, result: task.result?.slice(-2400) })),
        pendingTaskCount: getPendingProxyTaskCount(chatId),
      },
      sideAgent: {
        role: 'coordination',
        access: 'read_only',
        capabilities: [
          'Live run context',
          'Workspace inspection',
          'Web research',
          'Document reading',
          'Calculation',
          'Workflow scheduling',
        ],
      },
    };
  }

  private getMainCapabilitySummary(activity: Array<Record<string, any>>, objective: string): Record<string, any> {
    const recentlyUsed = new Set(activity.map(item => String(item.tool || '')).filter(Boolean));
    const objectiveTerms = new Set((objective.toLowerCase().match(/[a-z0-9]{4,}/g) || []).slice(0, 80));
    const groups = new Map<string, string[]>();
    const relevant: Array<{ name: string; category: string; capability: string; recentlyUsed: boolean }> = [];
    for (const tool of globalToolRegistry.getAllTools()) {
      const category = String(tool.category || 'support');
      const items = groups.get(category) || [];
      items.push(tool.name);
      groups.set(category, items);
      const description = String(tool.description || '').replace(/\s+/g, ' ').trim();
      const haystack = `${tool.name} ${description}`.toLowerCase();
      const isRelevant = recentlyUsed.has(tool.name) || Array.from(objectiveTerms).some(term => haystack.includes(term));
      if (isRelevant) relevant.push({ name: tool.name, category, capability: description.slice(0, 180), recentlyUsed: recentlyUsed.has(tool.name) });
    }
    return {
      note: 'Every registered Main capability name is grouped below. Detailed descriptions are included only for task-relevant or recently used tools to save side-agent tokens. Presence does not authorize Proxy Manager to execute tools.',
      total: Array.from(groups.values()).reduce((sum, items) => sum + items.length, 0),
      groups: Object.fromEntries(groups),
      relevant: relevant.slice(0, 36),
    };
  }

  public deliverProxyManagerDirective(chatId: string, directive: Omit<ProxyManagerDirective, 'id' | 'createdAt' | 'status'>) {
    const execution = this.findExecution(chatId);
    const projectId = execution?.orchestratorProjectId || chatId;
    if (directive.requestedAction === 'stop_main' && directive.timing === 'now') {
      // An explicit stop also cancels successors; never save it to stop an unrelated future run.
      const stopped = this.stopAgent(chatId, directive.message);
      return { accepted: stopped, status: stopped ? 'delivered' as const : 'rejected' as const };
    }
    if (directive.requestedAction === 'interrupt_main' && execution?.status !== 'running') {
      return { accepted: false, status: 'rejected' as const };
    }
    const delivered = deliverUserProxyManagerDirective(projectId, directive);
    if (delivered.accepted) return delivered;
    const saved = saveDormantProxyDirective(chatId, directive);
    return { accepted: true, status: saved.status, id: saved.id };
  }

  /** Reconnection only needs identity and settlement. Avoid constructing
   * telemetry, queue and timing records for every chat on each discovery. */
  public getDiscoveryStatus() {
    const cutoff = Date.now() - 300_000;
    const agents = [];
    for (const [chatId, execution] of this.executions) {
      if (execution.status !== 'running' && execution.completedAt && execution.completedAt <= cutoff) continue;
      agents.push({
        chatId, runId: execution.runId, status: execution.status, completedAt: execution.completedAt,
        traceRevision: this.getTraceChangeVersion(chatId),
        settling: execution.status !== 'running' && !execution.settled,
      });
    }
    return agents;
  }

  /** Get status of all active executions. */
  public getAllStatus(): Array<{
    chatId: string;
    runId: string;
    status: string;
    phase: ExecutionPhase;
    waitingReason?: string;
    pendingSteerCount: number;
    queueHeld: boolean;
    traceRevision: number;
    settling: boolean;
    startedAt: number;
    traceCount: number;
    traceCounter: number;
    durationSec: number;
    toolCallCount: number;
    effectiveModel?: string;
    complexity?: string;
    peakMemoryMB: number;
    steeringQueueLength: number;
    completedAt?: number;
  }> {
    this.ensureQueueState();
    const now = Date.now();
    return Array.from(this.executions.entries())
      .filter(([_, e]) => e.status === 'running' || (now - (e.completedAt || now)) < 300_000) // Show running + recently completed (5 min)
      .map(([chatId, e]) => ({
        chatId,
        runId: e.runId,
        status: e.status,
        phase: e.status !== 'running' ? (e.settled ? 'idle' : e.phase === 'stopping' ? 'stopping' : 'settling') : (e.phase || 'running'),
        ...(e.waitingReason ? { waitingReason: e.waitingReason } : {}),
        pendingSteerCount: e.status === 'running' ? e.steeringQueue.length : 0,
        queueHeld: this.queueHeldChats.get(chatId)?.held === true,
        traceRevision: this.getTraceChangeVersion(chatId),
        settling: e.status !== 'running' && !e.settled,
        startedAt: e.startedAt,
        traceCount: e.traceBuffer.length,
        traceCounter: e.traceCounter,
        durationSec: Math.round(((e.completedAt || now) - e.startedAt) / 1000),
        toolCallCount: e.toolCallCount,
        effectiveModel: e.effectiveModel,
        complexity: e.complexity,
        peakMemoryMB: e.peakMemoryMB,
        steeringQueueLength: e.steeringQueue.length,
        completedAt: e.completedAt,
      }));
  }

  public getRunningCodexModels(): string[] {
    const models = new Set<string>();
    for (const execution of this.executions.values()) {
      if (execution.status !== 'running') continue;
      const context = execution.launchSpec.pinnedContext;
      if (context?.selectedModelProvider === 'codex' || execution.keyLeaseId === 'codex') {
        const model = execution.effectiveModel || context?.selectedModelName;
        if (typeof model === 'string' && model) models.add(model);
      }
      const proxyModel = parseModelEntryKey(String(context?.autonomy?.proxyModelSelection || ''));
      if (context?.autonomy?.enabled && !context.autonomy.paused && proxyModel?.provider === 'codex') models.add(proxyModel.modelId);
    }
    return [...models];
  }

  /**
   * Get the per-chat cancel flag. Used by the execution loop.
   */
  public isCancelled(chatId: string): boolean {
    const execution = this.executions.get(chatId);
    return execution?.cancelled ?? false;
  }

  /**
   * Cleanup old completed executions to free memory.
   */
  private cleanup(): void {
    const now = Date.now();
    let cleaned = 0;
    const completedExecutions: Array<[string, AgentExecution]> = [];
    const cleanedProjectIds = new Set<string>();

    for (const [chatId, cancellation] of this.pendingRunCancellations.entries()) {
      if (cancellation.expiresAt <= now) this.pendingRunCancellations.delete(chatId);
    }

    for (const [chatId, archives] of this.archivedExecutions.entries()) {
      const retained = archives.filter(execution =>
        now - Number(execution.completedAt || execution.startedAt || now) <= MAX_COMPLETED_AGE
      ).slice(-4);
      // Archives exist for transcript reconciliation, not to retain the full
      // live runtime indefinitely. Compact them after the normal grace window
      // even when no client happens to poll that predecessor again.
      retained.forEach(execution => this.compactExecutionForRetention(execution));
      if (retained.length > 0) this.archivedExecutions.set(chatId, retained);
      else this.archivedExecutions.delete(chatId);
    }

    for (const [chatId, execution] of this.executions.entries()) {
      if (execution.status !== 'running' && execution.completedAt) {
        if ((this.userFollowUpQueues.get(chatId)?.length || 0) > 0) {
          // A queued user turn is live work, not retention data. Retry its
          // handoff instead of compacting/deleting the predecessor it needs for
          // history and runtime settings.
          void this.startNextQueuedWork(chatId);
          continue;
        }
        this.compactExecutionForRetention(execution);
        completedExecutions.push([chatId, execution]);

        if (now - execution.completedAt > MAX_COMPLETED_AGE) {
          this.executions.delete(chatId);
          this.userFollowUpReceipts.delete(chatId);
          const pendingWake = this.traceWakeTimers.get(chatId);
          if (pendingWake) clearTimeout(pendingWake);
          this.traceWakeTimers.delete(chatId);
          this.lastTraceWakeAt?.delete(chatId);
          this.traceChangeVersions?.delete(chatId);
          cleaned++;
          cleanedProjectIds.add(chatId);
          if (execution.orchestratorProjectId) cleanedProjectIds.add(execution.orchestratorProjectId);
        }
      }
    }

    const retainedCompleted = completedExecutions
      .filter(([chatId]) => this.executions.has(chatId))
      .sort((a, b) => (a[1].completedAt || 0) - (b[1].completedAt || 0));

    while (retainedCompleted.length > MAX_COMPLETED_EXECUTIONS) {
      const [chatId] = retainedCompleted.shift()!;
      const execution = this.executions.get(chatId);
      this.executions.delete(chatId);
      this.userFollowUpReceipts.delete(chatId);
      const pendingWake = this.traceWakeTimers.get(chatId);
      if (pendingWake) clearTimeout(pendingWake);
      this.traceWakeTimers.delete(chatId);
      this.lastTraceWakeAt?.delete(chatId);
      this.traceChangeVersions?.delete(chatId);
      cleaned++;
      cleanedProjectIds.add(chatId);
      if (execution?.orchestratorProjectId) cleanedProjectIds.add(execution.orchestratorProjectId);
    }

    for (const projectId of cleanedProjectIds) {
      interAgentMailbox.clearProject(projectId).catch(() => { });
      clearPendingResults(projectId);
      void agentMessageBus.clearAll(projectId).catch(() => { });
    }

    if (now - this.lastTaskStoreCleanupAt > TASK_STORE_CLEANUP_INTERVAL) {
      this.lastTaskStoreCleanupAt = now;
      taskStore.cleanup().catch((error: any) => {
        console.warn(`[AgentRegistry] Task store cleanup failed: ${ error?.message || error }`);
      });
    }

    if (cleaned > 0) {
      console.log(`[AgentRegistry] 🧹 Cleaned up ${ cleaned } old executions. Active: ${ this.executions.size }`);
    }
  }

  public getDesktopAdmissionEpoch(): number {
    return this.desktopAdmissionEpoch || 0;
  }

  public isDesktopHumanAdmissionBlocked(epoch?: number): boolean {
    return Boolean(this.desktopClosePolicy || (epoch !== undefined && epoch !== this.getDesktopAdmissionEpoch()));
  }

  private shouldDeferDesktopQueue(current?: AgentExecution | null): boolean {
    return Boolean(this.desktopClosePolicy &&
      !(this.desktopClosePolicy.keepChannels && current?.launchSpec?.pinnedContext?.triggerSource === 'gateway'));
  }

  public resumeDesktopRuns(): void {
    if (!this.desktopClosePolicy) return;
    this.desktopClosePolicy = null;
    this.desktopAdmissionEpoch = this.getDesktopAdmissionEpoch() + 1;
    for (const id of this.deferredDesktopQueues) {
      if (this.executions.has(id) || this.userFollowUpQueues.has(id)) {
        queueMicrotask(() => void this.startNextQueuedWork(id));
      }
    }
    this.deferredDesktopQueues.clear();
  }

  public stopForDesktopClose(options: { keepScheduled?: boolean; keepChannels?: boolean } = {}): string[] {
    this.desktopClosePolicy = options;
    this.desktopAdmissionEpoch = this.getDesktopAdmissionEpoch() + 1;
    const chatIds: string[] = [];
    let stoppedSessionCount = 0;
    for (const [chatId, execution] of this.executions) {
      // The renderer also reconciles chats it still believes are running.
      // A finished execution has no work to cancel and may contain a large
      // transcript already saved and published long before the window closed.
      if (execution.status !== 'running') continue;
      const context = execution.launchSpec?.pinnedContext;
      const source = String(context?.triggerSource || '').trim();
      if (options.keepScheduled && (source === 'scheduled_task' || context?.scheduledTaskId)) continue;
      if (options.keepChannels && source === 'gateway') continue;
      chatIds.push(chatId);
      const sessionActive = execution.telemetrySessionActive?.();
      // Stop owns queue cancellation and child/proxy cleanup, while retaining
      // an already completed answer if completion won the close race.
      if (this.stopAgent(chatId, 'Stopped when the app window closed.', undefined, execution.runId) && sessionActive) {
        stoppedSessionCount++;
      }
    }
    if (!options.keepScheduled && !options.keepChannels) {
      for (const timer of this.queueRetryTimers?.values() || []) clearTimeout(timer);
      this.queueRetryTimers?.clear();
      this.queueRetryAt?.clear();
      this.persistQueueState();
      recordTelemetry('provider.sessions.stopped_all', { interactionMode: 'agent', stoppedSessionCount });
    }
    return chatIds;
  }

  public stopAll(): void {
    let stoppedSessionCount = 0;
    cancelAllSubAgents();
    for (const timer of this.queueRetryTimers?.values() || []) clearTimeout(timer);
    this.queueRetryTimers?.clear();
    this.queueRetryAt?.clear();
    for (const chatId of this.userFollowUpQueues.keys()) this.clearQueuedFollowUps(chatId);
    this.persistQueueState();
    this.pendingRunCancellations.clear();
    for (const [chatId, execution] of this.executions.entries()) {
      if (execution.status === 'running') {
        if (execution.telemetrySessionActive?.()) stoppedSessionCount++;
        execution.cancelled = true;
        execution.abortController.abort(new Error('CANCELLED_BY_USER'));
        execution.status = 'stopped';
        execution.completedAt = Date.now();
        execution.steeringQueue = [];
        this.appendTrace(execution, createStoppedRunTrace({
          ownerChatId: chatId,
          runId: execution.runId,
          turnId: execution.activeTurnId || execution.runId,
        }, execution.completedAt));
        taskStore.stopTask(chatId, 'Stopped by user.', execution.runId).catch(() => { });
        if (execution.orchestratorProjectId) {
          try { stopUserProxyRuntime(execution.orchestratorProjectId); } catch { }
        }
      }
    }
    recordTelemetry('provider.sessions.stopped_all', { interactionMode: 'agent', stoppedSessionCount });
    console.log(`[AgentRegistry] 🛑 Emergency stop — all agents stopped`);
  }
}

// ═══════════════════════════════════════════
// PROCESS-GLOBAL SINGLETON
// ═══════════════════════════════════════════
// Next.js can evaluate API route bundles independently in dev. Store the registry
// on globalThis so /api/chat, /api/agent/start, /api/agent/poll, and /api/agent/stop
// all observe the same running executions.
const globalForAgentRegistry = globalThis as typeof globalThis & {
  __eterxAgentRegistry?: AgentRegistry;
};

const existingAgentRegistry = globalForAgentRegistry.__eterxAgentRegistry;
export const agentRegistry =
  existingAgentRegistry &&
  typeof existingAgentRegistry.getQueuedFollowUps === 'function' &&
  typeof existingAgentRegistry.getLifecycleVersion === 'function' &&
  existingAgentRegistry.getLifecycleVersion() === 6
    // Refresh methods on hot reload without replacing live queues, receipts,
    // cancellation flags, or the executions already held by other routes.
    ? Object.setPrototypeOf(existingAgentRegistry, AgentRegistry.prototype) as AgentRegistry
    : (globalForAgentRegistry.__eterxAgentRegistry = new AgentRegistry());
