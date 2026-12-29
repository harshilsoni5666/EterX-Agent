import { getAnswerFailureStatus, isFeedTraceOpen, isInternalWorkNoteNoise } from './chat-feed-lifecycle';
import { isLiveUserVisibleTrace } from './agent/trace-visibility';

// These fields advance within one already-mounted piece of prose. Everything
// else (including ownership, visibility, tool state and closure) goes through
// the normal transcript projection.
const textFields = new Set(['text', 'timestamp', 'endTime', '_pollIdx', 'wasStreaming']);

function isStreamingProse(log: any): boolean {
  if (!log?._feedPresentationId || !log.ownerChatId || !log.runId || !log.turnId ||
      log.subAgentId || log.subAgentChatId || (log.subAgent && log.subAgent !== 'Main') ||
      log.internalGuidanceEnvelope || log._streamingCancelled || log._answerTransitionPending ||
      log._liveCommitKey || log._connection || !isLiveUserVisibleTrace(log) || !isFeedTraceOpen(log) ||
      typeof log.text !== 'string' || !log.text.trim()) return false;
  if (log.type === 'answer') return !getAnswerFailureStatus(log);
  if (log.type === 'thought_stream') return true;
  return log.type === 'work_note' && !isInternalWorkNoteNoise(log.text) &&
    !/\bis (?:starting|connecting)\.?\s*$/i.test(log.text);
}

/** Only an extension of the same open, immutable tail can skip reconciliation. */
function extendsStreamingText(previous: any[], next: any[]): boolean {
  if (previous === next || !previous.length || previous.length !== next.length) return false;
  const before = previous.at(-1);
  const after = next.at(-1);
  if (before === after || !isStreamingProse(before) || !isStreamingProse(after) ||
      after.text.length < before.text.length || !after.text.startsWith(before.text)) return false;
  for (const key of Object.keys(before)) {
    if (!textFields.has(key) && !Object.is(before[key], after[key])) return false;
  }
  for (const key of Object.keys(after)) {
    if (!textFields.has(key) && !Object.is(before[key], after[key])) return false;
  }
  for (let index = 0; index < previous.length - 1; index++) {
    if (previous[index] !== next[index]) return false;
  }
  return true;
}

/**
 * One selected transcript between structural changes. The ledger still owns
 * every byte. Only a mounted, matching message group can accept a text paint.
 * A new frame on navigation or settlement isolates late React subscriptions.
 */
export class LiveFeedFrame {
  private readonly listeners = new Set<() => void>();
  private latest: any[];

  constructor(readonly logs: any[]) {
    this.latest = logs;
  }

  getSnapshot = () => this.latest.at(-1);

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  owns(row: any) {
    const tail = this.logs.at(-1);
    return isStreamingProse(tail) && (tail === row || (
      row?._feedPresentationId === tail._feedPresentationId &&
      row.ownerChatId === tail.ownerChatId && row.runId === tail.runId &&
      row.turnId === tail.turnId && row.type === tail.type &&
      row.text === tail.text && isStreamingProse(row)
    ));
  }

  projectGroup(group: any[], row: any) {
    if (row === this.logs.at(-1)) return group;
    // The feed may have normalized boundary metadata after filtering workers.
    const tail = { ...group.at(-1) };
    for (const key of textFields) tail[key] = row[key];
    return [...group.slice(0, -1), tail];
  }

  paint(logs: any[]) {
    if (!this.listeners.size || !extendsStreamingText(this.latest, logs)) return false;
    this.latest = logs;
    this.listeners.forEach(listener => listener());
    return true;
  }
}
