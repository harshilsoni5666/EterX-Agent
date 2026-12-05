import { getToolDisplayLabel, normalizeToolTraceName, normalizeToolTraceText } from './agent/tool-trace';
import { getFeedActionLifecycleCandidateKeys, isFeedTraceExplicitlySettled, isFeedTraceOpen } from './chat-feed-lifecycle';
import { getControlToolSurface } from './control-tool-surface';
import { isThoughtStreamOpen } from './thought-stream-lifecycle';
import { WEB_ACTIVITY_LABELS, getWebActivity } from './tool-result-presentation';

/** Sub-agent statuses that represent active in-flight work. */
export const ACTIVE_SUB_AGENT_STATUSES = new Set([
  'working',
  'running',
  'in_progress',
  'active',
]);

/** Sub-agent statuses where no live action should be displayed. */
export const INACTIVE_SUB_AGENT_STATUSES = new Set([
  'completed',
  'done',
  'failed',
  'error',
  'closed',
  'cancelled',
  'canceled',
  'stopped',
  'paused',
  'blocked',
  'idle',
  'queued',
  'planned',
  'spawning',
  'waiting',
]);

const TERMINAL_OR_NON_LIVE_TRACE_TYPES = new Set([
  'sub_agent_spawn',
  'sub_agent_answer',
  'sub_agent_result',
  'sub_agent_complete',
  'sub_agent_error',
  'sub_agent_pause',
  'sub_agent_resume',
  'sub_agent_close',
  'tool_result_preview',
  'answer',
  'work_note',
  'model_usage',
  'context_usage',
  'evidence',
  'inter_agent_message',
  'reasoning_budget',
  'user',
]);

const METADATA_ONLY_TRACE_TYPES = new Set([
  'model_usage',
  'context_usage',
  'evidence',
  'inter_agent_message',
  'reasoning_budget',
]);

const TOOL_ACTIVITY_TRACE_TYPES = new Set([
  'command',
  'terminal',
  'console_output',
  'file_preview',
  'file_edit',
  'tool_call',
  'exploration',
  'browser',
  'communication',
  'ask_user',
  'task_plan',
  'context_compaction',
]);

const NON_ACTION_STATUS_NOISE = new Set([
  'working',
  'working...',
  'active',
  'idle',
  'done',
  'completed',
  'stopped',
  'stopped by user',
  'closed',
  'closed by main control',
  'cancelled',
  'canceled',
  'paused',
  'paused by main control',
  'failed',
  'error',
  'queued',
  'queued for immediate start',
  'planned',
  'waiting',
  'waiting for execution capacity',
  'waiting for a concurrency slot',
  'waiting to resume within execution capacity',
  'starting execution...',
  'starting execution',
  'execution resumed',
  'resumed by main control',
  'branch stopped',
  'tool action',
]);

const LIVE_LABEL_CANONICAL_REWRITES: Record<string, string> = {
  'Running project command': 'Running command',
  'Researching': 'Searching the web',
  'Notifying': 'Sending notification',
  'Capturing screen': 'Taking screenshot',
  'Recalling chat context': 'Checking memory',
  'Loading skill': 'Reading skill guide',
  'Checking terminal access': 'Running command',
  'Waiting for check-in': 'Waiting',
  'Managing scheduled task': 'Managing schedule',
  'Git operation': 'Running Git operation',
  'Removed workflow': 'Removing workflow',
};

const COMMAND_TOOL_NAMES = new Set([
  'workspace_run_command',
  'run_terminal_command',
  'terminal_access',
  'exec_command',
  'run_command',
  'bash',
  'powershell',
  'shell',
]);

export type ActiveToolEntry = {
  key: string;
  canonicalTool: string;
  label: string;
  traceType: string;
};

export type SubAgentActivityTracker = {
  activeThinking: boolean;
  activeTools: Map<string, ActiveToolEntry>;
  pollAction?: string;
};

/** Create empty live-activity tracking state for a sub-agent. */
export function createSubAgentActivityTracker(): SubAgentActivityTracker {
  return {
    activeThinking: false,
    activeTools: new Map(),
    pollAction: undefined,
  };
}

/** Clear all tracked active work for a sub-agent when idle, paused, stopped, or settled. */
export function clearSubAgentActivityTracker(tracker: SubAgentActivityTracker): void {
  tracker.activeThinking = false;
  tracker.activeTools.clear();
  tracker.pollAction = undefined;
}

/** Determine whether a sub-agent status permits displaying a live action. */
export function isSubAgentStatusLive(status: unknown): boolean {
  const normalized = String(status || '').trim().toLowerCase();
  return ACTIVE_SUB_AGENT_STATUSES.has(normalized);
}

/** Normalize raw action or tool text into a concise, human live label or undefined if noise/stale. */
export function normalizeSubAgentLiveActionText(value: unknown): string | undefined {
  const raw = String(value || '').trim();
  if (!raw) return undefined;

  const lowerNoise = raw.toLowerCase();
  if (NON_ACTION_STATUS_NOISE.has(lowerNoise) || /^failed:/i.test(raw)) {
    return undefined;
  }

  // Raw tool identifier (snake_case, camelCase with prefix, mcp__..., etc.)
  const stripped = raw.replace(/^(?:functions\.|default_api:|tools\.)/i, '');
  if (
    !/\s/.test(stripped)
    && (/^mcp__.+__.+$/i.test(stripped) || /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+$/i.test(stripped))
  ) {
    const label = getToolDisplayLabel(raw);
    const rewritten = LIVE_LABEL_CANONICAL_REWRITES[label] || label;
    return rewritten && rewritten !== 'Tool action' ? rewritten : undefined;
  }

  const normalizedText = normalizeToolTraceText(raw);
  const rewritten = LIVE_LABEL_CANONICAL_REWRITES[normalizedText] || normalizedText;

  if (
    !rewritten
    || rewritten === 'Tool action'
    || NON_ACTION_STATUS_NOISE.has(rewritten.toLowerCase())
  ) {
    return undefined;
  }

  // Reject multi-line prose, raw markdown headings, or long task/thought dumps.
  if (/[\r\n]/.test(rewritten) || rewritten.length > 56) {
    return undefined;
  }

  return rewritten;
}

function getCanonicalToolKey(log: any): string {
  return normalizeToolTraceName(log?.toolName || log?.tool || log?.name)
    .replace(/^(?:functions\.|default_api:|tools\.)/i, '')
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

/** Resolve the clean live label for an active tool trace (ignoring settled/terminal state). */
function resolveToolLabelFromTrace(log: any): string | undefined {
  if (!log || typeof log !== 'object') return undefined;
  const traceType = String(log.type || '').trim();

  if (traceType === 'context_compaction') return 'Compacting context';
  if (traceType === 'ask_user') return 'Waiting for input';
  if (traceType === 'task_plan') return 'Preparing plan';

  if (traceType === 'file_preview' || traceType === 'file_edit') {
    const action = String(log.action || log.toolArgs?.action || log.args?.action || '').trim().toLowerCase();
    if (action === 'create') return 'Creating file';
    if (action === 'delete') return 'Deleting file';
    if (action === 'patch') return 'Applying patch';
    const rawTool = String(log.toolName || log.tool || log.name || '').trim();
    if (rawTool) {
      const toolLabel = LIVE_LABEL_CANONICAL_REWRITES[getToolDisplayLabel(rawTool)] || getToolDisplayLabel(rawTool);
      if (toolLabel && toolLabel !== 'Tool action') return toolLabel;
    }
    return 'Editing file';
  }

  if (traceType === 'console_output' || traceType === 'terminal') {
    const canonicalTool = getCanonicalToolKey(log);
    if (canonicalTool === 'manage_terminal_task') return 'Managing process';
    if (canonicalTool === 'write_stdin') return 'Sending input';
    const mode = String(log.mode || log.toolArgs?.mode || log.args?.mode || '').trim().toLowerCase();
    if (mode === 'background_stop') return 'Stopping command';
    if (mode === 'background_status' || mode === 'background_wait') return 'Checking command';
    return 'Running command';
  }

  const webActivity = getWebActivity(log);
  if (webActivity && WEB_ACTIVITY_LABELS[webActivity]?.live) {
    return WEB_ACTIVITY_LABELS[webActivity].live;
  }

  const rawTool = String(log.toolName || log.tool || log.name || '').trim();
  const canonicalTool = getCanonicalToolKey(log);

  if (canonicalTool === 'workspace_run_command') {
    const mode = String(log.mode || log.toolArgs?.mode || log.args?.mode || '').trim().toLowerCase();
    if (mode === 'background_stop') return 'Stopping command';
    if (mode === 'background_status' || mode === 'background_wait') return 'Checking command';
    return 'Running command';
  }

  const controlSurface = canonicalTool === 'screenshot_capture' ? undefined : getControlToolSurface(rawTool);
  if (controlSurface === 'browser') return 'Using browser';
  if (controlSurface === 'computer') return 'Using computer';

  if (rawTool) {
    const label = getToolDisplayLabel(rawTool);
    const rewritten = LIVE_LABEL_CANONICAL_REWRITES[label] || label;
    if (rewritten && rewritten !== 'Tool action') return rewritten;
  }

  return normalizeSubAgentLiveActionText(log.currentAction || log.text);
}

/**
 * Format a single trace into a clean live label if it represents ongoing activity
 * right now, or return undefined when inactive/settled/terminal/metadata.
 */
export function formatSubAgentLiveAction(trace: any): string | undefined {
  if (!trace || typeof trace !== 'object') return undefined;
  const traceType = String(trace.type || '').trim();
  if (!traceType || TERMINAL_OR_NON_LIVE_TRACE_TYPES.has(traceType)) return undefined;

  if (traceType === 'thought_stream') {
    return isThoughtStreamOpen(trace) && !isFeedTraceExplicitlySettled(trace) ? 'Thinking' : undefined;
  }

  if (isFeedTraceExplicitlySettled(trace)) return undefined;

  if (traceType === 'console_output' || traceType === 'file_preview') {
    if (!isFeedTraceOpen(trace)) return undefined;
  }

  if (traceType === 'sub_agent_action') {
    const reportedStatus = String(trace.agentStatus || trace.status || '').trim().toLowerCase();
    if (reportedStatus && INACTIVE_SUB_AGENT_STATUSES.has(reportedStatus)) return undefined;
    if (trace.toolName || trace.tool || trace.name) {
      return resolveToolLabelFromTrace(trace);
    }
    return normalizeSubAgentLiveActionText(trace.currentAction || trace.text);
  }

  if (TOOL_ACTIVITY_TRACE_TYPES.has(traceType)) {
    return resolveToolLabelFromTrace(trace);
  }

  return normalizeSubAgentLiveActionText(trace.toolName || trace.currentAction || trace.text);
}

function getExplicitCallKeys(log: any): string[] {
  const keys: string[] = [];
  const push = (value: unknown) => {
    const key = String(value || '').trim();
    if (key && !keys.includes(key)) keys.push(key);
  };
  push(log?.ownerTraceId);
  push(log?.toolCallId);
  push(log?.callId);
  push(log?.traceId);
  push(log?.streamId);
  push(log?.taskId);
  push(log?.id);
  return keys;
}

function settleToolEntries(activeTools: Map<string, ActiveToolEntry>, log: any): void {
  const explicitKeys = getExplicitCallKeys(log);
  let matchedByKey = false;
  for (const key of explicitKeys) {
    if (activeTools.delete(key)) {
      matchedByKey = true;
    }
  }
  if (matchedByKey) return;

  for (const candidateKey of getFeedActionLifecycleCandidateKeys(log)) {
    const trimmed = String(candidateKey || '').trim();
    if (trimmed && activeTools.delete(trimmed)) {
      matchedByKey = true;
    }
  }
  if (matchedByKey) return;

  const traceType = String(log?.type || '').trim();
  const canonicalTool = getCanonicalToolKey(log);

  // When a settled result or closing stream has a distinct trace id, clear matching active tools.
  for (const [key, entry] of Array.from(activeTools.entries())) {
    if (canonicalTool && entry.canonicalTool === canonicalTool) {
      activeTools.delete(key);
      continue;
    }
    if (
      (traceType === 'console_output' || traceType === 'tool_result_preview')
      && (COMMAND_TOOL_NAMES.has(canonicalTool) || !canonicalTool)
      && (COMMAND_TOOL_NAMES.has(entry.canonicalTool) || entry.traceType === 'console_output' || entry.traceType === 'command')
    ) {
      activeTools.delete(key);
      continue;
    }
    if (
      traceType === 'file_preview'
      && (entry.traceType === 'file_preview' || entry.traceType === 'file_edit' || entry.canonicalTool === 'workspace_edit_file')
    ) {
      activeTools.delete(key);
    }
  }
}

/** Compute the current display label from a tracker when status is actively running. */
export function resolveTrackerLiveAction(tracker: SubAgentActivityTracker, status: unknown): string | undefined {
  if (!isSubAgentStatusLive(status)) return undefined;
  let latestToolLabel: string | undefined;
  for (const entry of tracker.activeTools.values()) {
    latestToolLabel = entry.label;
  }
  if (latestToolLabel) return latestToolLabel;
  if (tracker.activeThinking) return 'Thinking';
  return tracker.pollAction;
}

/**
 * Update a sub-agent's live activity tracker for one trace event and return the
 * current clean live action string (or undefined when idle/settled).
 */
export function applyTraceToSubAgentTracker(
  tracker: SubAgentActivityTracker,
  log: any,
  agentStatus: unknown,
): string | undefined {
  if (!log || typeof log !== 'object') {
    return resolveTrackerLiveAction(tracker, agentStatus);
  }
  const traceType = String(log.type || '').trim();
  if (!traceType || METADATA_ONLY_TRACE_TYPES.has(traceType)) {
    return resolveTrackerLiveAction(tracker, agentStatus);
  }

  if (!isSubAgentStatusLive(agentStatus)) {
    clearSubAgentActivityTracker(tracker);
    return undefined;
  }

  if (traceType === 'thought_stream') {
    const open = isThoughtStreamOpen(log) && !isFeedTraceExplicitlySettled(log);
    tracker.activeThinking = open;
    if (!open && tracker.pollAction === 'Thinking') {
      tracker.pollAction = undefined;
    }
    return resolveTrackerLiveAction(tracker, agentStatus);
  }

  if (traceType === 'work_note' || traceType === 'answer') {
    tracker.activeThinking = false;
    if (traceType === 'answer' && isFeedTraceExplicitlySettled(log)) {
      tracker.activeTools.clear();
      tracker.pollAction = undefined;
    }
    return resolveTrackerLiveAction(tracker, agentStatus);
  }

  if (traceType === 'tool_result_preview') {
    settleToolEntries(tracker.activeTools, log);
    tracker.activeThinking = false;
    if (tracker.activeTools.size === 0 && !tracker.activeThinking) {
      tracker.pollAction = undefined;
    }
    return resolveTrackerLiveAction(tracker, agentStatus);
  }

  if (traceType === 'sub_agent_action') {
    const isPollSnapshot = Boolean(log._teamPollSignature);
    if (isFeedTraceExplicitlySettled(log)) {
      if (tracker.activeTools.size === 0) tracker.pollAction = undefined;
      return resolveTrackerLiveAction(tracker, agentStatus);
    }
    const clean = formatSubAgentLiveAction(log);
    if (isPollSnapshot) {
      tracker.pollAction = clean;
    } else if (log.toolName || log.tool || log.name) {
      if (clean) {
        const key = getExplicitCallKeys(log)[0] || `tool:${getCanonicalToolKey(log) || clean}`;
        tracker.activeTools.set(key, {
          key,
          canonicalTool: getCanonicalToolKey(log),
          label: clean,
          traceType,
        });
      }
    } else {
      tracker.pollAction = clean;
    }
    return resolveTrackerLiveAction(tracker, agentStatus);
  }

  if (TOOL_ACTIVITY_TRACE_TYPES.has(traceType)) {
    const settled = isFeedTraceExplicitlySettled(log)
      || ((traceType === 'console_output' || traceType === 'file_preview') && !isFeedTraceOpen(log));
    if (settled) {
      settleToolEntries(tracker.activeTools, log);
      if (tracker.activeTools.size === 0) {
        tracker.pollAction = undefined;
      }
      return resolveTrackerLiveAction(tracker, agentStatus);
    }
    const label = resolveToolLabelFromTrace(log);
    if (label) {
      const canonicalTool = getCanonicalToolKey(log);
      const key = getExplicitCallKeys(log)[0] || `${traceType}:${canonicalTool || label}`;
      tracker.activeThinking = false;
      tracker.activeTools.set(key, {
        key,
        canonicalTool,
        label,
        traceType,
      });
    }
    return resolveTrackerLiveAction(tracker, agentStatus);
  }

  return resolveTrackerLiveAction(tracker, agentStatus);
}

const agentActivityTrackers = new WeakMap<object, SubAgentActivityTracker>();

function getOrCreateAgentTracker(agent: object): SubAgentActivityTracker {
  let tracker = agentActivityTrackers.get(agent);
  if (!tracker) {
    tracker = createSubAgentActivityTracker();
    agentActivityTrackers.set(agent, tracker);
  }
  return tracker;
}

/** Clear any live action and tracked tool/thought state on a sub-agent state object. */
export function clearAgentLiveAction(agent: any): void {
  if (!agent || typeof agent !== 'object') return;
  const tracker = agentActivityTrackers.get(agent);
  if (tracker) clearSubAgentActivityTracker(tracker);
  agent.currentAction = undefined;
}

/** Synchronize an existing agent's live action with its current status without adding new trace events. */
export function syncAgentLiveActionWithStatus(agent: any): void {
  if (!agent || typeof agent !== 'object') return;
  if (!isSubAgentStatusLive(agent.status)) {
    clearAgentLiveAction(agent);
    return;
  }
  const tracker = getOrCreateAgentTracker(agent);
  agent.currentAction = resolveTrackerLiveAction(tracker, agent.status);
}

/** Apply a trace log to an existing sub-agent state object and update its clean `currentAction`. */
export function updateAgentLiveAction(agent: any, log: any): void {
  if (!agent || typeof agent !== 'object') return;
  const tracker = getOrCreateAgentTracker(agent);
  agent.currentAction = applyTraceToSubAgentTracker(tracker, log, agent.status);
}
