import { buildChatCopy } from './chat-copy';
import { mainUserTurn, rewindMessageKey } from './chat-rewind';

export type ChatForkMode = 'through-answer' | 'before-message';

export interface ChatForkTarget {
  readonly mode: ChatForkMode;
  readonly key: string;
}

const TRANSIENT_LOG_FIELDS = [
  'isLive',
  'isStreaming',
  'isLiveTyping',
  '_queuedFollowUp',
  'delegatedBy',
  'scheduledTaskId',
  'proxyTaskId',
] as const;

export function nextForkChatTitle(title: string, titles: string[]): string {
  const base = (String(title || '').trim() || 'New chat').replace(/(?: \(fork(?: \d+)?\))+$/i, '');
  const used = new Set(titles);
  const first = `${base} (fork)`;
  if (!used.has(first)) return first;
  let index = 2;
  while (used.has(`${base} (fork ${index})`)) index += 1;
  return `${base} (fork ${index})`;
}

function answerMatchesKey(log: any, key: string): boolean {
  if (!log || typeof log !== 'object') return false;
  return (
    String(log.answerId || '') === key ||
    String(log.id || '') === key ||
    String(log.runId || '') === key ||
    String(log.turnId || '') === key ||
    String(log._feedPresentationId || '') === key
  );
}

function stripTransientFields(log: any): any {
  if (!log || typeof log !== 'object') return log;
  const copy = { ...log };
  for (const field of TRANSIENT_LOG_FIELDS) {
    if (field in copy) delete copy[field];
  }
  return copy;
}

/**
 * Slices trace logs strictly up through the turn owning the selected answer,
 * stopping before the next main user turn so later branches never leak in.
 */
export function sliceTraceLogsThroughAnswer(logs: any[], key: string): any[] | null {
  if (!Array.isArray(logs) || !key) return null;
  let matchIndex = -1;
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    const log = logs[i];
    if (!log || typeof log !== 'object') continue;
    if (log.type === 'answer' && answerMatchesKey(log, key)) {
      matchIndex = i;
      break;
    }
  }
  if (matchIndex < 0) {
    // Fallback: accept a runId/turnId match on any non-user log in that turn.
    for (let i = logs.length - 1; i >= 0; i -= 1) {
      const log = logs[i];
      if (!log || typeof log !== 'object' || mainUserTurn(log)) continue;
      if (answerMatchesKey(log, key)) {
        matchIndex = i;
        break;
      }
    }
  }
  if (matchIndex < 0) return null;

  let endIndex = matchIndex + 1;
  while (endIndex < logs.length && !mainUserTurn(logs[endIndex])) {
    endIndex += 1;
  }
  const sliced = logs.slice(0, endIndex).map(stripTransientFields);
  return sliced.length > 0 ? sliced : null;
}

/**
 * Slices trace logs strictly before the selected user message (same safety rule
 * as rewind: drops setup rows belonging solely to removed runs without touching
 * retained turns that share a steering run).
 */
export function sliceTraceLogsBeforeMessage(logs: any[], messageKey: string): any[] | null {
  if (!Array.isArray(logs) || !messageKey) return null;
  const index = logs.findIndex((log) => rewindMessageKey(log) === messageKey);
  if (index < 0 || logs.findLastIndex((log) => rewindMessageKey(log) === messageKey) !== index) {
    return null;
  }
  const kept = logs.slice(0, index);
  const removed = logs.slice(index);
  const removedRuns = new Set<string>(removed.filter(mainUserTurn).map((log) => log.runId).filter(Boolean));
  for (const log of kept) {
    if (mainUserTurn(log) && log.runId) removedRuns.delete(log.runId);
  }
  return kept.filter((log) => !removedRuns.has(log?.runId)).map(stripTransientFields);
}

export function sliceTraceLogsForFork(logs: any[], target: ChatForkTarget): any[] | null {
  return target.mode === 'before-message'
    ? sliceTraceLogsBeforeMessage(logs, target.key)
    : sliceTraceLogsThroughAnswer(logs, target.key);
}

export function buildForkedChat(
  source: any,
  id: string,
  title: string,
  slicedLogs: any[],
  replacements = new Map<string, string>(),
  now = Date.now(),
) {
  const base = buildChatCopy({ ...source, traceLogs: slicedLogs }, id, title, replacements, now);
  return {
    ...base,
    isFavorite: false,
    forkedFromChatId: String(source.id),
    forkedFromTitle: String(source.title || 'Original chat'),
    forkedAt: now,
  };
}
