import fs from 'fs-extra';
import { writeFile } from 'node:fs/promises';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { buildChatCopy, nextChatCopyTitle } from './chat-copy';
import { copyChatMedia, removeChatMedia } from './chat-media-store';
import { getEterxDataDir, getInstalledEterxDataDir } from './agent/storage-paths';
import { filterUserVisibleTraces } from './agent/trace-visibility';
import { buildTemporaryTitle, mergeChatTitleMetadata } from './chat/title-generation';
import { visibleUserRequest } from './chat-user-payload';
import { normalizeImportedTraces } from './imports/presentation';
import { mergeChatWorkspaceSelection } from './imports/workspace';
import { mergeChatFocusDisposition } from './chat-focus';
import { mergeChatInstructions, normalizeChatInstructions, sameChatInstructions, type ChatInstructionMetadata } from './chat-instructions';
import { mergeChatCommitReceipts, readChatCommitTraces } from './git/chat-commits';
import { isAskUserPrompt } from './ask-user';
import { normalizePathForComparison } from './path-utils';
import { recordTelemetry } from './telemetry/runtime';
import {
  mergeFeedTraceHistories,
  isConclusiveSettledAnswerTrace,
  isFeedTurnBoundary,
  isTerminalWorkTrace,
  recoverMissingUserTurnBoundaries,
  settleFeedTraceLifecycles,
  type RecoveredUserRequest,
} from './chat-feed-lifecycle';

const CHAT_DATA_DIR = getEterxDataDir();
const CHAT_STORE_DIR = path.join(CHAT_DATA_DIR, 'chats');
const CHAT_STORE_PATH = path.join(CHAT_STORE_DIR, 'chats.json');
const CHAT_STORE_BACKUP_PATH = path.join(CHAT_STORE_DIR, 'chats.backup.json');
const CHAT_STORE_VERSION = 1;
const RETRYABLE_FILE_ERRORS = ['EPERM', 'EACCES', 'EBUSY', 'EAGAIN'];
const CHAT_DELTA_REVISION_LIMIT = 128;
const CHAT_SNAPSHOT_CHUNK_CHARS = 256 * 1024;

export interface PersistedChatSnapshot {
  version: number;
  savedAt: number;
  lastMutationId?: string;
  chats: unknown[];
}

export interface ChatSnapshotWriteResult extends PersistedChatSnapshot {
  applied: boolean;
}

type InstructionSelections = Map<string, NonNullable<ChatInstructionMetadata['chatInstructions']>>;
type IndexedChat = { chat: { id: string } & ChatInstructionMetadata; changedAt: number };

type ChatStoreState = {
  queue: Promise<unknown>;
  snapshot: PersistedChatSnapshot | null;
  primarySignature: string | null;
  pendingRead: Promise<PersistedChatSnapshot> | null;
  instructionSelections: InstructionSelections;
  chatsById: Map<string, IndexedChat>;
  deltaRevisions: Set<number>;
};

// Next can bundle the import and chat routes separately. Share the same file
// cache, recovery read, and write queue across those routes in this process.
const chatStoreGlobal = globalThis as typeof globalThis & { __eterxChatStore?: ChatStoreState };
const chatStore = chatStoreGlobal.__eterxChatStore ||= {
  queue: Promise.resolve(), snapshot: null, primarySignature: null, pendingRead: null,
  instructionSelections: new Map(), chatsById: new Map(), deltaRevisions: new Set(),
};
const auditedDialogueChats = new WeakMap<object, any>();
const summarizedListingChats = new WeakMap<object, any>();

const SUMMARY_USAGE_TRACE_TYPES = new Set([
  'model_selection',
  'model_usage',
  'context_usage',
  'context_compaction',
  'thread_snooze',
  'sub_agent_spawn',
  'sub_agent_complete',
  'sub_agent_error',
]);

function isSummaryMainTrace(log: any): boolean {
  return Boolean(
    log && !log.subAgentId && !log.subAgentChatId && !log.isSubAgent
    && (!log.subAgent || log.subAgent === 'Main') && !log.terminalTask && !log.auxiliaryRuntime,
  );
}

function compactSummaryTrace(log: any, chatId: string, preserveFullFields: boolean): any {
  if (!log || typeof log !== 'object') return log;
  if (preserveFullFields) {
    const {
      attachments: _attachments,
      files: _files,
      images: _images,
      diff: _diff,
      raw: _raw,
      stdout: _stdout,
      stderr: _stderr,
      output: _output,
      toolArgs: _toolArgs,
      richResponse: _richResponse,
      ...rest
    } = log;
    return rest.ownerChatId ? rest : { ...rest, ownerChatId: chatId };
  }
  const compact: Record<string, any> = {
    type: log.type,
    ownerChatId: log.ownerChatId || chatId,
  };
  const copyFields = [
    'id', 'status', 'timestamp', 'endTime', 'startTime', 'runId', 'turnId',
    'rootRunId', 'rootTurnId', 'phase', 'chatMode', 'modelSelection', 'provider',
    'model', 'modelId', 'importedFrom', '_queuedFollowUp', '_recoveredBoundary', 'isLive', 'code',
    'error', 'subAgent', 'subAgentId', 'subAgentChatId', 'isSubAgent',
    'terminalTask', 'auxiliaryRuntime', '_traceIdx', '_feedBoundaryId',
    '_feedBoundaryOrder', '_feedEventOrder',
  ];
  for (const field of copyFields) {
    if (log[field] !== undefined) compact[field] = log[field];
  }
  if (typeof log.text === 'string' && log.text) {
    compact.text = log.text.slice(0, 240);
  }
  return compact;
}

function selectSummaryTraceLogs(logs: any[], chatId: string): any[] {
  if (!Array.isArray(logs) || logs.length === 0) return [];
  const boundary = logs.findLastIndex(log =>
    isSummaryMainTrace(log) && isFeedTurnBoundary(log) && !log._queuedFollowUp && !log.isLive,
  );
  const turn = logs[boundary];
  const runId = turn?.runId || turn?.turnId;
  const belongsToRun = (log: any) => Boolean(runId && (
    log?.runId === runId || log?.turnId === runId || log?.rootRunId === runId || log?.rootTurnId === runId
  ));

  const keepIndexes = new Map<number, boolean>();
  const mark = (index: number, preserveFullFields: boolean) => {
    if (index < 0 || index >= logs.length) return;
    keepIndexes.set(index, Boolean(keepIndexes.get(index) || preserveFullFields));
  };

  if (boundary >= 0) mark(boundary, false);
  if (runId) {
    const firstRunIndex = logs.findIndex(log =>
      isSummaryMainTrace(log) && log?.type === 'user_action' && !log._queuedFollowUp && !log.isLive && belongsToRun(log),
    );
    if (firstRunIndex >= 0) mark(firstRunIndex, false);
  }

  let terminalIndex = -1;
  let lastQuestionIndex = -1;
  let lastFailedIndex = -1;
  let lastQueuedIndex = -1;
  for (let index = 0; index < logs.length; index += 1) {
    const log = logs[index];
    if (!log || typeof log !== 'object') continue;
    const type = String(log.type || '');
    if (SUMMARY_USAGE_TRACE_TYPES.has(type)) {
      mark(index, true);
      continue;
    }
    if (isAskUserPrompt(log)) {
      lastQuestionIndex = index;
      if (belongsToRun(log) || (index > boundary && (!runId || (!log.runId && !log.turnId)))) {
        mark(index, true);
      }
      continue;
    }
    if (isSummaryMainTrace(log) && isTerminalWorkTrace(log)) {
      if (log.type === 'error' || ['error', 'failed'].includes(String(log.status).toLowerCase())) {
        lastFailedIndex = index;
      }
      if (index > boundary && (!runId || (!log.runId && !log.turnId) || belongsToRun(log))) {
        terminalIndex = index;
      }
    }
    if (isSummaryMainTrace(log) && log._queuedFollowUp === true) {
      lastQueuedIndex = index;
    }
  }

  mark(terminalIndex, false);
  mark(lastQuestionIndex, true);
  mark(lastFailedIndex, false);
  mark(lastQueuedIndex, false);

  // Include conclusive settled answer only when looking at the full run confirms no continuation follows it.
  if (terminalIndex < 0) {
    for (let index = logs.length - 1; index > boundary; index -= 1) {
      const log = logs[index];
      if (!isSummaryMainTrace(log)) continue;
      if (runId && (log.runId || log.turnId) && !belongsToRun(log)) continue;
      if (isConclusiveSettledAnswerTrace(log, index, logs)) {
        mark(index, false);
        break;
      }
    }
  }

  // Keep a minimal last-entry marker so non-empty chats stay distinguishable from empty drafts.
  if (keepIndexes.size === 0) {
    mark(logs.length - 1, false);
  }

  return Array.from(keepIndexes.entries())
    .sort((left, right) => left[0] - right[0])
    .map(([index, preserveFullFields]) => compactSummaryTrace(logs[index], chatId, preserveFullFields));
}

export function summarizeChatForListing<T>(chat: T): T {
  if (!chat || typeof chat !== 'object') return chat;
  const record = chat as Record<string, any>;
  if (record.summaryOnly === true) return chat;
  const cached = summarizedListingChats.get(record);
  if (cached) return cached as T;

  const logs = Array.isArray(record.traceLogs) ? record.traceLogs : [];
  const chatId = String(record.id || '');
  const commits = mergeChatCommitReceipts(record.workspaceCommits, readChatCommitTraces(logs, chatId));
  const summary = {
    ...record,
    ...(commits ? { workspaceCommits: commits } : {}),
    traceLogs: selectSummaryTraceLogs(logs, chatId),
    summaryOnly: true,
  };
  summarizedListingChats.set(record, summary);
  return summary as T;
}

function stripSummaryMarker<T>(chat: T): T {
  if (!chat || typeof chat !== 'object' || !('summaryOnly' in (chat as Record<string, any>))) return chat;
  const { summaryOnly: _summaryOnly, ...clean } = chat as Record<string, any>;
  return clean as T;
}

function cacheChatSnapshot(snapshot: PersistedChatSnapshot, primarySignature: string | null, committed = false) {
  const previous = chatStore.instructionSelections;
  const instructions: InstructionSelections = new Map();
  const chatsById = new Map<string, IndexedChat>();
  for (const chat of snapshot.chats as Array<{ id: string } & ChatInstructionMetadata>) {
    const indexed = chatStore.chatsById.get(chat.id);
    chatsById.set(chat.id, committed && indexed?.chat === chat ? indexed : { chat, changedAt: snapshot.savedAt });
    if (!chat.chatInstructions) continue;
    const prior = previous.get(chat.id);
    instructions.set(chat.id, prior && sameChatInstructions(prior, chat.chatInstructions) ? prior : chat.chatInstructions);
  }
  // Only revisions observed in this process can use a partial refresh. A
  // restart, outside replacement, or backup recovery requires a full read.
  if (!committed) chatStore.deltaRevisions.clear();
  chatStore.deltaRevisions.add(snapshot.savedAt);
  if (chatStore.deltaRevisions.size > CHAT_DELTA_REVISION_LIMIT) {
    const oldest = chatStore.deltaRevisions.values().next().value;
    if (oldest !== undefined) chatStore.deltaRevisions.delete(oldest);
  }
  chatStore.chatsById = chatsById;
  chatStore.instructionSelections = instructions;
  chatStore.snapshot = snapshot;
  chatStore.primarySignature = primarySignature;
  return snapshot;
}

export const readCommittedChatInstructions = (chatId: string) =>
  chatStore.instructionSelections.get(chatId);

const emptySnapshot = (): PersistedChatSnapshot => ({
  version: CHAT_STORE_VERSION,
  savedAt: 0,
  chats: [],
});

function legacyMessageText(message: any): string {
  const content = message?.content ?? message?.text ?? message?.output ?? message?.message;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => typeof part === 'string' ? part : String(part?.text || part?.content || ''))
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    return String(content.text || content.value || content.content || '');
  }
  return '';
}

function normalizeChatTitle(value: unknown): string {
  const title = String(value || '').trim();
  if (!title || /^[*#\-\s]*(?:input\s*:\s*)?current\s+title$/i.test(title)) {
    return 'New chat';
  }
  return title;
}

function normalizePersistedChat(chat: any): any | null {
  if (!chat || typeof chat !== 'object' || chat.id === undefined || chat.id === null) return null;

  const title = normalizeChatTitle(chat.title || chat.name);
  if (chat.summaryOnly === true) {
    return {
      ...chat,
      id: String(chat.id),
      title,
      chatInstructions: normalizeChatInstructions(chat.chatInstructions),
      updatedAt: Number.isFinite(chat.updatedAt)
        ? chat.updatedAt
        : Number.isFinite(chat.updated_at)
          ? chat.updated_at
          : Number.isFinite(chat.createdAt)
            ? chat.createdAt
            : 0,
      traceLogs: Array.isArray(chat.traceLogs) ? chat.traceLogs : [],
      summaryOnly: true,
    };
  }

  const storedLogs = Array.isArray(chat.traceLogs)
    ? chat.traceLogs
    : Array.isArray(chat.logs)
      ? chat.logs
      : Array.isArray(chat.messages)
        ? chat.messages
        : [];
  const sourceLogs = normalizeImportedTraces(storedLogs);
  const traceLogs = settleFeedTraceLifecycles(recoverMissingUserTurnBoundaries(filterUserVisibleTraces(sourceLogs.map((message: any, index: number) => {
    if (message && typeof message.type === 'string') return ['user_action', 'steering_received', 'steering_queued'].includes(message.type)
      ? { ...message, text: visibleUserRequest(message.text) } : message;
    const role = String(message?.role || message?.sender || message?.author || '').toLowerCase();
    return {
      ...(message && typeof message === 'object' ? message : {}),
      type: role === 'user' || role === 'human' ? 'user_action' : 'answer',
      text: legacyMessageText(message),
      id: String(message?.id || `${String(chat.id)}-legacy-${index}`),
      ...(Number.isFinite(message?.timestamp) ? { timestamp: message.timestamp } : {}),
    };
  }))));

  // Older snapshots persisted the preview without its pending marker. Recover
  // only exact query previews with no recorded successful title generation.
  const firstUser = traceLogs.find((log: any) => log.type === 'user_action');
  const legacyPreview = !chat.titleState &&
    !traceLogs.some((log: any) => log.type === 'model_usage' && log.phase === 'chat_title') &&
    Boolean(firstUser?.text) && title === buildTemporaryTitle(firstUser.text);
  return {
    ...chat,
    id: String(chat.id),
    title,
    chatInstructions: normalizeChatInstructions(chat.chatInstructions),
    ...(legacyPreview ? { titleState: 'temporary' } : {}),
    updatedAt: Number.isFinite(chat.updatedAt)
      ? chat.updatedAt
      : Number.isFinite(chat.updated_at)
        ? chat.updated_at
        : Number.isFinite(chat.createdAt)
          ? chat.createdAt
          : 0,
    traceLogs,
  };
}

function normalizeRecoveredRequestText(value: unknown): string {
  return visibleUserRequest(value)
    .replace(/^\s*\[USER REQUEST\]\s*(?:\r?\n)?/i, '')
    .trim();
}

function requestPayload(value: unknown): any | null {
  if (value && typeof value === 'object') return value;
  const serialized = String(value || '').trim();
  if (!serialized) return null;
  try {
    return JSON.parse(serialized);
  } catch {
    return null;
  }
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

interface RecoveredDialogueRequest extends RecoveredUserRequest {
  episodeId: string;
  originId?: string;
}

interface RecoveredDialogueResponse {
  episodeId: string;
  originId?: string;
  text: string;
  timestamp?: number;
  runId?: string;
}

interface RecoveredDialogue {
  requests: RecoveredDialogueRequest[];
  responses: RecoveredDialogueResponse[];
}

const exactDialogueText = (value: unknown): string => String(value ?? '').replace(/\u0000/g, '');

const importedTraceIdentity = (
  originId: unknown,
  expectedRole: 'user' | 'assistant',
): string => {
  const match = String(originId || '').trim().match(/^chat-trace:(.*):(user|assistant)$/i);
  if (!match || match[2].toLowerCase() !== expectedRole) return '';
  return String(match[1] || '').trim();
};

const isMainAnswer = (log: any): boolean => Boolean(
  log?.type === 'answer' &&
  !log?.subAgentId &&
  !log?.subAgentChatId &&
  !log?.subAgent &&
  log?.isSubAgent !== true,
);

const hasExactImportedTrace = (
  traceLogs: any[],
  originId: unknown,
  role: 'user' | 'assistant',
): boolean => {
  const traceId = importedTraceIdentity(originId, role);
  if (!traceId) return false;
  return traceLogs.some((log: any) => {
    if (role === 'user' && !['user_action', 'steering_received'].includes(log?.type)) return false;
    if (role === 'assistant' && !isMainAnswer(log)) return false;
    return [log?.id, log?.answerId].some(value => String(value || '').trim() === traceId) &&
      Boolean(String(log?.text || '').trim());
  });
};

async function loadRecoveredDialogue(chatId: string, traceLogs: any[]): Promise<RecoveredDialogue> {
  const { getContextFabricForChat } = await import('./agent/context-fabric');
  const fabric = await getContextFabricForChat(chatId);
  const episodes = fabric.listEpisodes().filter(episode =>
    ['user', 'runtime'].includes(String(episode?.source || '')),
  );

  const recovered: RecoveredDialogue = { requests: [], responses: [] };
  const seenRequests = new Set<string>();
  const seenResponses = new Set<string>();
  for (const episode of episodes) {
    const header = String(episode?.header || '').trim();
    const isObservedRequest = /^user request\b/i.test(header);
    const isImportedUser = /^imported user message\b/i.test(header);
    const responseMatch = header.match(/^assistant response\s*\((completed|stopped|failed)\)/i);
    const isImportedAssistant = /^imported assistant response\b/i.test(header);
    if (!isObservedRequest && !isImportedUser && !responseMatch && !isImportedAssistant) continue;
    if (isObservedRequest && /\bretry\b/i.test(header)) continue;

    const preview = requestPayload(episode?.contentPreview);
    const timestamp = Number(episode?.createdAt || 0);
    const originId = String(episode?.originId || '').trim();
    const episodeId = String(episode?.id || episode?.contentHash || `${timestamp}:${header}`);

    if (isObservedRequest || isImportedUser) {
      if (String(preview?.mode || '').toLowerCase() === 'retry') continue;
      const runId = originId.startsWith('user-run:')
        ? originId.slice('user-run:'.length).trim()
        : '';
      if (hasExactImportedTrace(traceLogs, originId, 'user')) continue;
      const payload = await fabric.openPage(episode.pageRef).catch(() => null) as any;
      // Recovery is exact-or-nothing. A preview is deliberately never used as
      // transcript text because previews are bounded presentation metadata.
      if (!payload || String(payload?.mode || '').toLowerCase() === 'retry') continue;
      const rawText = isImportedUser ? payload?.text : payload?.request;
      const text = visibleUserRequest(exactDialogueText(rawText)).replace(/^\s*\[USER REQUEST\]\s*(?:\r?\n)?/i, '');
      if (!text.trim()) continue;
      const identity = originId || episodeId;
      if (seenRequests.has(identity)) continue;
      seenRequests.add(identity);
      recovered.requests.push({
        episodeId,
        ...(originId ? { originId } : {}),
        text,
        ...(Number.isFinite(timestamp) && timestamp > 0 ? { timestamp } : {}),
        ...(runId ? { runId } : {}),
      });
      continue;
    }

    const outcome = String(responseMatch?.[1] || preview?.outcome || 'completed').toLowerCase();
    // Failed terminal records belong in the existing error lifecycle, not in
    // an assistant answer bubble. A stopped run similarly has no guaranteed
    // completed assistant message to reconstruct.
    if (!isImportedAssistant && outcome !== 'completed') continue;
    const runId = originId.startsWith('assistant-run:')
      ? originId.slice('assistant-run:'.length).trim()
      : '';
    if (hasExactImportedTrace(traceLogs, originId, 'assistant')) continue;
    const payload = await fabric.openPage(episode.pageRef).catch(() => null) as any;
    if (!payload) continue;
    const text = exactDialogueText(isImportedAssistant ? payload?.text : payload?.answer);
    if (!text.trim()) continue;
    const identity = originId || episodeId;
    if (seenResponses.has(identity)) continue;
    seenResponses.add(identity);
    recovered.responses.push({
      episodeId,
      ...(originId ? { originId } : {}),
      text,
      ...(Number.isFinite(timestamp) && timestamp > 0 ? { timestamp } : {}),
      ...(runId ? { runId } : {}),
    });
  }
  recovered.requests.sort((left, right) => Number(left.timestamp || 0) - Number(right.timestamp || 0));
  recovered.responses.sort((left, right) => Number(left.timestamp || 0) - Number(right.timestamp || 0));
  return recovered;
}

const traceTimestamp = (log: any): number => {
  const value = [log?.startTime, log?.timestamp, log?.endTime]
    .map(Number)
    .find(candidate => Number.isFinite(candidate) && candidate > 0);
  if (!value) return 0;
  if (value < 10_000_000_000) return value * 1000;
  return value;
};

const recoveryIdentity = (prefix: string, value: string): string =>
  `${prefix}-${sha256(value).slice(0, 24)}`;

const chatNeedsDialogueRecovery = (traceLogs: any[]): boolean => {
  if (traceLogs.length === 0) return true;
  if (traceLogs.some((log: any) =>
    (log?._recoveredBoundary === true && log?._recoveredExactText !== true) ||
    (log?.type === 'user_action' && !String(log?.text || '').trim()),
  )) return true;

  let latestBoundary = -1;
  traceLogs.forEach((log: any, index: number) => {
    if (log?.type === 'user_action' || log?.type === 'steering_received') latestBoundary = index;
  });
  if (latestBoundary < 0) return false;
  const turnLogs = traceLogs.slice(latestBoundary + 1);
  const hasAnswer = turnLogs.some((log: any, index: number) =>
    isMainAnswer(log) && isConclusiveSettledAnswerTrace(log, index, turnLogs),
  );
  if (hasAnswer) return false;
  return turnLogs.some((log: any) => {
    const type = String(log?.type || '').toLowerCase();
    const status = String(log?.status || '').toLowerCase();
    return (type === 'done' || log?.mainTurnTerminal === true) &&
      ['completed', 'stopped'].includes(status || 'completed');
  });
};

function recoveredDialogueTraces(
  chatId: string,
  traceLogs: any[],
  dialogue: RecoveredDialogue,
): any[] {
  let working = recoverMissingUserTurnBoundaries(traceLogs, dialogue.requests);
  const additions: any[] = [];
  const claimedUserBoundaryIndexes = new Set<number>();
  const representedRequestsPerRun = new Map<string, number>();

  for (const request of dialogue.requests) {
    const importedId = importedTraceIdentity(request.originId, 'user');
    const requestAt = Number(request.timestamp || 0);
    const candidates = working
      .map((log: any, index: number) => ({ log, index }))
      .filter(({ log, index }) => {
        if (claimedUserBoundaryIndexes.has(index) || !['user_action', 'steering_received'].includes(log?.type)) return false;
        const text = normalizeRecoveredRequestText(log?.text);
        if (!text) return false;
        const exactImportedIdentity = Boolean(
          importedId && [log?.id, log?.turnId].some(value => String(value || '').trim() === importedId),
        );
        if (exactImportedIdentity) return true;
        const logRunId = String(log?.runId || log?.turnId || '').trim();
        if (request.runId && logRunId && logRunId !== request.runId) return false;
        if (exactDialogueText(text) !== exactDialogueText(request.text)) return false;
        return Boolean(request.runId && logRunId === request.runId) ||
          !requestAt || !traceTimestamp(log) || Math.abs(traceTimestamp(log) - requestAt) < 60_000;
      })
      .sort((left, right) => {
        const leftImported = importedId && [left.log?.id, left.log?.turnId]
          .some(value => String(value || '').trim() === importedId) ? 0 : 1;
        const rightImported = importedId && [right.log?.id, right.log?.turnId]
          .some(value => String(value || '').trim() === importedId) ? 0 : 1;
        if (leftImported !== rightImported) return leftImported - rightImported;
        if (requestAt) {
          const leftDistance = traceTimestamp(left.log) ? Math.abs(traceTimestamp(left.log) - requestAt) : Number.MAX_SAFE_INTEGER;
          const rightDistance = traceTimestamp(right.log) ? Math.abs(traceTimestamp(right.log) - requestAt) : Number.MAX_SAFE_INTEGER;
          if (leftDistance !== rightDistance) return leftDistance - rightDistance;
        }
        return left.index - right.index;
      });
    if (candidates.length > 0) {
      claimedUserBoundaryIndexes.add(candidates[0].index);
      if (request.runId) {
        representedRequestsPerRun.set(
          request.runId,
          (representedRequestsPerRun.get(request.runId) || 0) + 1,
        );
      }
      continue;
    }
    const stableIdentity = request.originId || request.episodeId;
    const representedInRun = request.runId ? representedRequestsPerRun.get(request.runId) || 0 : 0;
    // A long-lived run may contain several human/Proxy turns. Only its first
    // request can safely use the run ID as the turn ID; later recovered
    // requests need their own immutable boundary or ordering will collapse
    // them and their actions back into the first query.
    const turnId = importedId || (
      request.runId && representedInRun === 0
        ? request.runId
        : recoveryIdentity('recovered-turn', stableIdentity)
    );
    const timestamp = Number(request.timestamp || 0);
    additions.push({
      id: importedId || recoveryIdentity('recovered-user', stableIdentity),
      type: 'user_action',
      text: request.text,
      source: 'human',
      ownerChatId: chatId,
      ...(request.runId ? { runId: request.runId } : {}),
      turnId,
      ...(request.runId && turnId === request.runId ? { admissionId: request.runId } : {}),
      _recoveredBoundary: true,
      _recoveredExactText: true,
      _recoveredContextEpisodeId: request.episodeId,
      ...(timestamp > 0 ? { timestamp, startTime: timestamp, endTime: timestamp } : {}),
    });
    if (request.runId) representedRequestsPerRun.set(request.runId, representedInRun + 1);
  }

  working = mergeFeedTraceHistories(working, additions, dialogue.requests);
  const combinedForOwnership = [...working];
  const claimedResponseIndexes = new Set<number>();
  for (const response of dialogue.responses) {
    const importedId = importedTraceIdentity(response.originId, 'assistant');
    const responseAt = Number(response.timestamp || 0);
    const represented = combinedForOwnership
      .map((log: any, index: number) => ({ log, index }))
      .filter(({ log, index }) => {
        if (claimedResponseIndexes.has(index)) return false;
        if (!isMainAnswer(log) || exactDialogueText(log?.text) !== response.text) return false;
        if (response.runId && String(log?.runId || '').trim() !== response.runId) return false;
        if (importedId && ![log?.id, log?.answerId].some(value => String(value || '').trim() === importedId)) {
          // A context import may assign a new ID to the same terminal answer.
          // Exact text plus its immutable run and close time identifies that
          // copy without conflating repeated answers from different turns.
          if (!response.runId || !responseAt || !traceTimestamp(log) ||
            Math.abs(traceTimestamp(log) - responseAt) > 1000) return false;
        }
        return isConclusiveSettledAnswerTrace(log, index, combinedForOwnership);
      })
      .sort((left, right) => {
        if (!responseAt) return left.index - right.index;
        const leftDistance = traceTimestamp(left.log) ? Math.abs(traceTimestamp(left.log) - responseAt) : Number.MAX_SAFE_INTEGER;
        const rightDistance = traceTimestamp(right.log) ? Math.abs(traceTimestamp(right.log) - responseAt) : Number.MAX_SAFE_INTEGER;
        return leftDistance - rightDistance || left.index - right.index;
      })[0];
    if (represented) {
      claimedResponseIndexes.add(represented.index);
      continue;
    }

    const ownedBoundaries = combinedForOwnership
      .filter((log: any) =>
        (log?.type === 'user_action' || log?.type === 'steering_received') &&
        (!response.runId || String(log?.runId || '').trim() === response.runId) &&
        (!responseAt || !traceTimestamp(log) || traceTimestamp(log) <= responseAt),
      )
      .sort((left: any, right: any) => traceTimestamp(right) - traceTimestamp(left));
    const owner = ownedBoundaries[0];
    const turnId = String(owner?.turnId || response.runId || '').trim();
    const stableIdentity = response.originId || response.episodeId;
    const answerId = importedId || recoveryIdentity('recovered-answer', stableIdentity);
    const recovered = {
      id: importedId || answerId,
      answerId,
      type: 'answer',
      text: response.text,
      ownerChatId: chatId,
      ...(response.runId ? { runId: response.runId } : {}),
      ...(turnId ? { turnId } : {}),
      isStreaming: false,
      isLiveTyping: false,
      isDelta: false,
      streamState: 'closed',
      status: 'completed',
      final: true,
      _recoveredExactText: true,
      _recoveredContextEpisodeId: response.episodeId,
      ...(responseAt > 0 ? {
        timestamp: responseAt,
        startTime: responseAt,
        endTime: responseAt,
      } : {}),
    };
    additions.push(recovered);
    combinedForOwnership.push(recovered);
  }
  return mergeFeedTraceHistories(working, additions, dialogue.requests);
}

async function hydrateRecoveredDialogue(snapshot: PersistedChatSnapshot): Promise<PersistedChatSnapshot> {
  const hydrateChat = async (chat: any) => {
    const traceLogs = Array.isArray(chat?.traceLogs) ? chat.traceLogs : [];
    const chatId = String(chat?.id || '').trim();
    if (!chatId) return chat;
    const requiresRepair = chatNeedsDialogueRecovery(traceLogs);
    // Recovery belongs to opening a conversation, not the global read/write
    // queue. Cache the recovered revision, so a second open cannot lose a
    // recovered turn before the renderer has saved it.
    const audited = auditedDialogueChats.get(chat);
    if (audited && !requiresRepair) return audited;
    let dialogue: RecoveredDialogue;
    try {
      dialogue = await loadRecoveredDialogue(chatId, traceLogs);
    } catch (error) {
      // A damaged context episode is not a damaged chat snapshot. Preserve
      // the valid conversation and leave it eligible for a later repair.
      console.warn(`[ChatStore] Dialogue recovery unavailable for ${chatId}`, error);
      return chat;
    }
    const recovered = dialogue.requests.length === 0 && dialogue.responses.length === 0 ? chat : {
      ...chat,
      traceLogs: settleFeedTraceLifecycles(recoveredDialogueTraces(chatId, traceLogs, dialogue)),
    };
    auditedDialogueChats.set(chat, recovered);
    return recovered;
  };
  // Large histories must not open every context store simultaneously on
  // launch. A small worker pool keeps disk and memory pressure bounded.
  const chats = new Array(snapshot.chats.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(4, snapshot.chats.length) }, async () => {
    while (nextIndex < snapshot.chats.length) {
      const index = nextIndex++;
      chats[index] = await hydrateChat(snapshot.chats[index]);
    }
  }));
  return { ...snapshot, chats };
}

function normalizeSnapshot(value: any): PersistedChatSnapshot {
  const chats = Array.isArray(value)
    ? value
    : [value?.chats, value?.chatHistory, value?.sessions].find(Array.isArray);
  if (!Array.isArray(chats)) return emptySnapshot();
  return {
    version: CHAT_STORE_VERSION,
    savedAt: Number.isFinite(value?.savedAt) ? Math.max(0, value.savedAt) : 0,
    ...(typeof value?.lastMutationId === 'string' && value.lastMutationId
      ? { lastMutationId: value.lastMutationId.slice(0, 200) }
      : {}),
    chats: chats
      .map(normalizePersistedChat)
      .filter(Boolean),
  };
}

function legacyChatStorePaths(): string[] {
  const inProfile = path.join(CHAT_DATA_DIR, 'chats.json');
  if (normalizePathForComparison(CHAT_DATA_DIR) !== normalizePathForComparison(getInstalledEterxDataDir())) {
    // Development and explicitly configured profiles own their history.
    // Only the installed profile can import from older installations.
    return [inProfile];
  }
  const home = os.homedir();
  const roots = [
    process.env.APPDATA,
    process.env.LOCALAPPDATA,
    process.env.XDG_DATA_HOME,
    path.join(home, 'Library', 'Application Support'),
    path.join(home, '.local', 'share'),
  ].filter(Boolean) as string[];
  const candidates = [
    inProfile,
    path.join(process.cwd(), 'data', 'chats', 'chats.json'),
    path.join(process.cwd(), 'data', 'chats.json'),
    path.join(process.cwd(), 'chats', 'chats.json'),
  ];

  for (const root of roots) {
    for (const appName of ['EterX', 'eterx']) {
      candidates.push(path.join(root, appName, 'data', 'chats', 'chats.json'));
      candidates.push(path.join(root, appName, 'data', 'chats.json'));
      candidates.push(path.join(root, appName, 'chats', 'chats.json'));
    }
  }

  const canonicalKey = normalizePathForComparison(CHAT_STORE_PATH);
  const unique = new Map(candidates.map(candidate => [normalizePathForComparison(path.resolve(candidate)), candidate]));
  unique.delete(canonicalKey);
  return [...unique.values()];
}

async function readLegacySnapshot(): Promise<PersistedChatSnapshot | null> {
  for (const candidate of legacyChatStorePaths()) {
    try {
      const legacy = normalizeSnapshot(await fs.readJson(candidate));
      if (legacy.chats.length === 0) continue;
      console.warn(`[ChatStore] Imported legacy chat snapshot from ${candidate}`);
      return legacy;
    } catch {
      // Missing or malformed legacy candidates are ignored; the canonical
      // store and its recovery copy remain authoritative when present.
    }
  }
  return null;
}

function readFromDisk(): Promise<PersistedChatSnapshot> {
  if (!chatStore.pendingRead) {
    chatStore.pendingRead = readSnapshotWithRetry().finally(() => {
      chatStore.pendingRead = null;
    });
  }
  return chatStore.pendingRead;
}

async function readSnapshotWithRetry(): Promise<PersistedChatSnapshot> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readSnapshotFromDisk();
    } catch (error: any) {
      if (attempt >= 2 || !RETRYABLE_FILE_ERRORS.includes(error?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)));
    }
  }
}

function snapshotFileSignature(stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

async function readSnapshotFromDisk(): Promise<PersistedChatSnapshot> {
  const readSnapshotFile = async (filePath: string): Promise<PersistedChatSnapshot> => {
    const raw = await fs.readJson(filePath);
    if (!raw || (
      !Array.isArray(raw) &&
      !Array.isArray(raw.chats) &&
      !Array.isArray(raw.chatHistory) &&
      !Array.isArray(raw.sessions)
    )) throw new SyntaxError('Invalid chat snapshot');
    return normalizeSnapshot(raw);
  };
  let primaryError: any;
  let emptyMarker: PersistedChatSnapshot | null = null;
  try {
    const stat = await fs.stat(CHAT_STORE_PATH);
    const fileSignature = snapshotFileSignature(stat);
    if (chatStore.snapshot && chatStore.primarySignature === fileSignature) {
      return chatStore.snapshot;
    }

    const normalized = await readSnapshotFile(CHAT_STORE_PATH);
    // A first launch may have created an empty marker before the legacy
    // location was discovered. Check recovery sources before using it.
    if (normalized.chats.length === 0 && normalized.savedAt === 0) {
      emptyMarker = normalized;
    } else {
      return cacheChatSnapshot(normalized, fileSignature);
    }
  } catch (error: any) {
    // A Windows lock, permission failure, or I/O error does not mean the
    // transcript is corrupt. Keep it in place and let the caller retry.
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    primaryError = error;
  }

  // The same-directory recovery copy is newer and more authoritative than
  // an old installation's legacy store, including when the main file is gone.
  let recovered: PersistedChatSnapshot | null = null;
  let backupError: any;
  try {
    recovered = await readSnapshotFile(CHAT_STORE_BACKUP_PATH);
  } catch (error: any) {
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    backupError = error;
  }
  if (!recovered) recovered = await readLegacySnapshot();
  if (!recovered) {
    // Only a genuinely new store may start empty. Returning an empty success
    // after a damaged read would allow the next save to erase real history.
    if (primaryError && primaryError.code !== 'ENOENT') throw primaryError;
    if (backupError?.code !== 'ENOENT') throw backupError;
    recovered = emptyMarker || emptySnapshot();
  }
  if (primaryError instanceof SyntaxError) {
    const corruptPath = path.join(CHAT_STORE_DIR, `chats.corrupt-${Date.now()}-${randomUUID()}.json`);
    await replaceSnapshotFile(CHAT_STORE_PATH, corruptPath);
    console.warn(`[ChatStore] Preserved malformed chat data at ${corruptPath}`);
  }
  return cacheChatSnapshot(recovered, null);
}

async function replaceSnapshotFile(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // Rename leaves the destination intact if it is temporarily locked.
      await fs.rename(source, target);
      return;
    } catch (error: any) {
      if (attempt >= 5 || !RETRYABLE_FILE_ERRORS.includes(error?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)));
    }
  }
}

function* serializeChatSnapshot(snapshot: PersistedChatSnapshot): Iterable<string> {
  const { chats, ...metadata } = snapshot;
  let chunk = `${JSON.stringify(metadata).slice(0, -1)},"chats":[`;
  for (let index = 0; index < chats.length; index += 1) {
    if (index > 0) chunk += ',';
    chunk += JSON.stringify(chats[index]) ?? 'null';
    if (chunk.length >= CHAT_SNAPSHOT_CHUNK_CHARS) {
      yield chunk;
      chunk = '';
    }
  }
  yield `${chunk}]}\n`;
}

async function writeSnapshot(snapshot: PersistedChatSnapshot): Promise<void> {
  await fs.ensureDir(CHAT_STORE_DIR);
  const id = randomUUID();
  const temporaryPath = path.join(CHAT_STORE_DIR, `.chats.${id}.tmp`);
  const temporaryBackup = path.join(CHAT_STORE_DIR, `.chats-backup.${id}.tmp`);
  try {
    // Yield between chunks so a large history save leaves time for live agent
    // updates and never needs a string and buffer for the entire snapshot.
    await writeFile(temporaryPath, serializeChatSnapshot(snapshot), { encoding: 'utf8', mode: 0o600, flush: true });
    if (chatStore.primarySignature !== null) {
      // A failed copy must leave the last good backup available for recovery.
      try {
        await fs.copyFile(CHAT_STORE_PATH, temporaryBackup);
        await replaceSnapshotFile(temporaryBackup, CHAT_STORE_BACKUP_PATH);
      } catch (error) {
        console.warn('[ChatStore] Could not update the conversation backup.', error);
      }
    }
    await replaceSnapshotFile(temporaryPath, CHAT_STORE_PATH);
  } finally {
    await Promise.all([temporaryPath, temporaryBackup].map(file => fs.unlink(file).catch(() => {})));
  }
  // Retain the normalized snapshot after a save instead of reading and
  // rebuilding every conversation again on the very next request.
  const signature = await fs.stat(CHAT_STORE_PATH)
    .then(snapshotFileSignature)
    .catch(() => null);
  cacheChatSnapshot(snapshot, signature, true);
}

export async function loadChatSnapshot(): Promise<PersistedChatSnapshot> {
  await chatStore.queue.catch(() => {});
  const snapshot = await readFromDisk();
  return { ...snapshot, chats: [...snapshot.chats] };
}

export async function loadChatHistory(knownRevision?: number, options?: { summary?: boolean }) {
  await chatStore.queue.catch(() => {});
  const snapshot = await readFromDisk();
  const summary = options?.summary === true;
  if (knownRevision === undefined || !chatStore.deltaRevisions.has(knownRevision) ||
      knownRevision >= snapshot.savedAt || snapshot !== chatStore.snapshot) {
    const update = summary
      ? { ...snapshot, chats: snapshot.chats.map(summarizeChatForListing) }
      : snapshot;
    return { snapshot, update };
  }
  const chats = [];
  for (const { chat, changedAt } of chatStore.chatsById.values()) {
    if (changedAt > knownRevision) chats.push(summary ? summarizeChatForListing(chat) : chat);
  }
  return { snapshot, update: { ...snapshot, chats, chatIds: [...chatStore.chatsById.keys()] } };
}

export async function loadChatById(chatId: string, recoverDialogue = false): Promise<unknown | null> {
  await chatStore.queue.catch(() => {});
  const snapshot = await readFromDisk();
  const chat = snapshot === chatStore.snapshot
    ? chatStore.chatsById.get(chatId)?.chat
    : (snapshot.chats as any[]).find(chat => chat?.id === chatId);
  if (!chat) return null;
  if (!recoverDialogue) return chat;
  const recovered = await hydrateRecoveredDialogue({ ...snapshot, chats: [chat] });
  return recovered.chats[0] || chat;
}

function mergeChatForAction(durable: any, incoming: unknown) {
  if (!incoming) return durable;
  const candidate = normalizePersistedChat(incoming);
  if (!candidate || candidate.id !== durable.id) throw new Error('Invalid conversation snapshot.');
  const newest = Number(candidate.updatedAt || 0) >= Number(durable.updatedAt || 0) ? candidate : durable;
  return stripSummaryMarker({
    ...durable,
    ...newest,
    ...(durable.importOrigin ? {
      importOrigin: durable.importOrigin, importFolder: durable.importFolder,
      importPresentationVersion: durable.importPresentationVersion,
    } : {}),
    workspacePath: candidate.workspacePath ?? null,
    ...mergeChatWorkspaceSelection(durable, candidate),
    ...mergeChatTitleMetadata(durable, candidate),
    ...mergeChatFocusDisposition(durable, candidate),
    ...mergeChatInstructions(durable, candidate),
    workspaceCommits: mergeChatCommitReceipts(durable.workspaceCommits, candidate.workspaceCommits),
    updatedAt: Math.max(Number(durable.updatedAt || 0), Number(candidate.updatedAt || 0)),
    traceLogs: candidate.summaryOnly === true
      ? (durable.traceLogs || [])
      : mergeFeedTraceHistories(durable.traceLogs || [], candidate.traceLogs || []),
  });
}

function mergeChatForSnapshot(durable: any, chat: any) {
  if (!durable) return normalizePersistedChat(stripSummaryMarker(chat));
  if (chat?.summaryOnly === true) {
    return normalizePersistedChat(stripSummaryMarker({
      ...durable,
      ...chat,
      ...(durable.importOrigin ? { importOrigin: durable.importOrigin, importFolder: durable.importFolder, importPresentationVersion: durable.importPresentationVersion } : {}),
      ...mergeChatWorkspaceSelection(durable, chat),
      ...mergeChatTitleMetadata(durable, chat),
      ...mergeChatFocusDisposition(durable, chat),
      ...mergeChatInstructions(durable, chat),
      workspaceCommits: mergeChatCommitReceipts(durable.workspaceCommits, chat.workspaceCommits),
      traceLogs: durable.traceLogs || [],
    }));
  }
  return normalizePersistedChat(stripSummaryMarker({
    ...durable,
    ...chat,
    ...(durable.importOrigin ? { importOrigin: durable.importOrigin, importFolder: durable.importFolder, importPresentationVersion: durable.importPresentationVersion } : {}),
    ...mergeChatWorkspaceSelection(durable, chat),
    ...mergeChatTitleMetadata(durable, chat),
    ...mergeChatFocusDisposition(durable, chat),
    ...mergeChatInstructions(durable, chat),
    workspaceCommits: mergeChatCommitReceipts(durable.workspaceCommits, chat.workspaceCommits),
    traceLogs: mergeFeedTraceHistories(durable.traceLogs || [], chat.traceLogs || []),
  }));
}

function recordNewThread(chat: { id: string; workspacePath?: unknown }, source: 'chat_store' | 'copy') {
  recordTelemetry('client.thread.started', {
    createdBy: 'user', creationSource: source, workspace: chat.workspacePath ? 'folder' : undefined,
  }, { key: chat.id });
}

/** Commit just the selected chat under the store lock. Other chats/imports
 * cannot reject this action by advancing the whole-history timestamp. */
export async function prepareStoredChat(sourceId: string, incoming?: unknown) {
  const operation = chatStore.queue.catch(() => {}).then(async () => {
    const current = await readFromDisk();
    const durable = (current.chats as any[]).find(chat => chat.id === sourceId);
    if (!durable) throw new Error('Chat no longer exists. Refresh your chat list and try again.');
    const chat = mergeChatForAction(durable, incoming);
    const next = {
      ...current,
      chats: (current.chats as any[]).map(item => item.id === sourceId ? chat : item),
      savedAt: Math.max(Date.now(), current.savedAt + 1), lastMutationId: '',
    };
    await writeSnapshot(next);
    return { chat, savedAt: next.savedAt };
  });
  chatStore.queue = operation;
  return operation;
}

export async function copyStoredChat(sourceId: string, incoming?: unknown, requestId?: string) {
  const operation = chatStore.queue.catch(() => {}).then(async () => {
    const current = await readFromDisk();
    const id = requestId || randomUUID();
    const priorCopy = (current.chats as any[]).find(chat => chat.id === id);
    if (priorCopy) {
      if (priorCopy.copyRequestId !== `${sourceId}:${id}`) throw new Error('This copy request is no longer valid.');
      return { chat: priorCopy, savedAt: current.savedAt };
    }
    const durable = (current.chats as any[]).find(chat => chat.id === sourceId);
    if (!durable) throw new Error('Chat no longer exists. Refresh your chat list and try again.');
    const source = mergeChatForAction(durable, incoming);
    try {
      const replacements = await copyChatMedia(sourceId, id, source.traceLogs || []);
      const chat = normalizePersistedChat({
        ...buildChatCopy(source, id, nextChatCopyTitle(source.title, (current.chats as any[]).map(chat => chat.title)), replacements),
        copyRequestId: `${sourceId}:${id}`,
      });
      const next = {
        ...current,
        chats: [chat, ...(current.chats as any[]).map(item => item.id === sourceId ? source : item)],
        savedAt: Math.max(Date.now(), current.savedAt + 1), lastMutationId: '',
      };
      await writeSnapshot(next);
      recordNewThread(chat, 'copy');
      return { chat, source, savedAt: next.savedAt };
    } catch (error) {
      await removeChatMedia([id]);
      throw error;
    }
  });
  chatStore.queue = operation;
  return operation;
}

export async function saveChatSnapshot(chats: unknown[], savedAt: number, mutationId = ''): Promise<ChatSnapshotWriteResult> {
  const requested = normalizeSnapshot({ chats, savedAt, lastMutationId: mutationId });
  chatStore.queue = chatStore.queue.catch(() => {}).then(async () => {
    const current = await readFromDisk();
    if (mutationId && current.lastMutationId === mutationId) return { ...current, applied: true };
    if (requested.savedAt < current.savedAt) return { ...current, applied: false };
    const currentById = new Map((current.chats as any[]).map(chat => [chat.id, chat]));
    const requestedIds = new Set((requested.chats as any[]).map(chat => chat.id));
    const mergedChats = (requested.chats as any[]).map(chat => mergeChatForSnapshot(currentById.get(chat.id), chat));
    const next = {
      ...requested,
      chats: [
        ...mergedChats,
        // Another window can commit while a client is saving a full snapshot.
        // Deletion remains explicit through patchChatSnapshot's deleted IDs.
        ...(current.chats as any[]).filter(chat => !requestedIds.has(chat.id)),
      ],
      savedAt: Math.max(requested.savedAt, current.savedAt + 1),
    };
    await writeSnapshot(next);
    for (const chat of next.chats as Array<{ id: string; workspacePath?: unknown }>) {
      if (!currentById.has(chat.id)) recordNewThread(chat, 'chat_store');
    }
    return { ...next, applied: true };
  });
  const stored = await chatStore.queue as ChatSnapshotWriteResult;
  return { ...stored, chats: [...stored.chats] };
}

export async function patchChatSnapshot(
  chats: unknown[],
  chatIds: string[],
  savedAt: number,
  deletedChatIds: unknown[] = [],
  mutationId = '',
  baseRevision?: number,
): Promise<ChatSnapshotWriteResult> {
  const safeIds = Array.from(new Set(chatIds.filter(id => typeof id === 'string' && id.length > 0)));
  const deletedIds = new Set(
    deletedChatIds
      .filter(id => typeof id === 'string' && id.length > 0)
      .map(id => String(id)),
  );
  const changed = normalizeSnapshot({ chats, savedAt }).chats as any[];
  chatStore.queue = chatStore.queue.catch(() => {}).then(async () => {
    const current = await readFromDisk();
    if (mutationId && current.lastMutationId === mutationId) return { ...current, applied: true };
    // A new wall-clock timestamp does not make a stale window's edits safe.
    if (baseRevision === undefined ? savedAt < current.savedAt : baseRevision !== current.savedAt) {
      return { ...current, applied: false };
    }
    const byId = new Map((current.chats as any[]).map(chat => [chat.id, chat]));
    const created = changed.filter(chat => !byId.has(chat.id) && !deletedIds.has(chat.id));
    for (const chat of changed) byId.set(chat.id, mergeChatForSnapshot(byId.get(chat.id), chat));
    deletedIds.forEach(id => byId.delete(id));
    const orderedIds = new Set(safeIds);
    const next: PersistedChatSnapshot = {
      version: CHAT_STORE_VERSION,
      savedAt: Math.max(savedAt, current.savedAt + 1),
      ...(mutationId ? { lastMutationId: mutationId.slice(0, 200) } : {}),
      // The client list can be stale while a restore or another tab is in
      // flight. Preserve durable chats omitted by that list; only explicit
      // deletion IDs are allowed to remove existing records.
      chats: [
        ...safeIds.map(id => byId.get(id)).filter(Boolean),
        ...Array.from(byId.values()).filter(chat => !orderedIds.has(chat.id)),
      ],
    };
    await writeSnapshot(next);
    // Cleanup belongs to the committed deletion. Keep it ordered with chat
    // writes, and leave it out of mutation replays after a lost response.
    if (deletedIds.size) {
      await removeChatMedia([...deletedIds]).catch(error => console.warn('[ChatStore] Deleted chat media cleanup failed', error));
    }
    for (const chat of created) recordNewThread(chat, 'chat_store');
    return { ...next, applied: true };
  });
  const stored = await chatStore.queue as ChatSnapshotWriteResult;
  return { ...stored, chats: [...stored.chats] };
}

/** Imports share the normal store's write queue. The reducer sees the latest
 * durable revision, including sends/deletes that landed during discovery. */
export async function updateImportedChats(
  merge: (current: any[]) => any[],
): Promise<PersistedChatSnapshot> {
  const operation = chatStore.queue.catch(() => {}).then(async () => {
    const current = await readFromDisk();
    const chats = merge(current.chats as any[]);
    if (chats === current.chats) return current;
    const unchanged = new Set(current.chats);
    const next = {
      version: CHAT_STORE_VERSION,
      savedAt: Math.max(Date.now(), current.savedAt + 1),
      chats: chats.map(chat => unchanged.has(chat) ? chat : normalizePersistedChat(chat)).filter(Boolean),
    };
    await writeSnapshot(next);
    return next;
  });
  chatStore.queue = operation;
  const snapshot = await operation;
  return { ...snapshot, chats: [...snapshot.chats] };
}
