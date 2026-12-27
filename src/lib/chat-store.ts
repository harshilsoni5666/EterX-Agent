import fs from 'fs-extra';
import { writeFile } from 'node:fs/promises';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { buildChatCopy, nextChatCopyTitle } from './chat-copy';
import { buildForkedChat, nextForkChatTitle, sliceTraceLogsForFork, type ChatForkTarget } from './chat-fork';
import { copyChatMedia, removeChatMedia } from './chat-media-store';
import { discardChatNativeSessions } from './agent/native-provider/conversation';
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
import { mergeFeedTraceHistories, isConclusiveSettledAnswerTrace, isFeedTurnBoundary, isTerminalWorkTrace, recoverMissingUserTurnBoundaries, settleFeedTraceLifecycles, type RecoveredUserRequest } from './chat-feed-lifecycle';
import { SqliteChatStore, streamReadSnapshotFile, type SqliteChatRowInput } from './chat-store-sqlite';
import { chatJsonBlocks } from './chat-json';
import { conversationScope, type ChatGeneration } from './chat-rewind';
import { removeTurnSnapshots } from './agent/workspace/turn-snapshots';

const CHAT_DATA_DIR = getEterxDataDir();
const CHAT_STORE_DIR = path.join(CHAT_DATA_DIR, 'chats');
const CHAT_STORE_PATH = path.join(CHAT_STORE_DIR, 'chats.json');
const CHAT_STORE_BACKUP_PATH = path.join(CHAT_STORE_DIR, 'chats.backup.json');
const CHAT_STORE_SQLITE_PATH = path.join(CHAT_STORE_DIR, 'chats.sqlite');
const JSON_STORE_SQLITE_THRESHOLD_BYTES = 64 * 1024 * 1024;
const CHAT_STORE_VERSION = 1;
const RETRYABLE_FILE_ERRORS = ['EPERM', 'EACCES', 'EBUSY', 'EAGAIN'];
const CHAT_DELTA_REVISION_LIMIT = 128;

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
  sqliteStore: SqliteChatStore | null;
  sqliteSavedAt: number;
  sqliteOpening?: Promise<SqliteChatStore>;
};

// Next can bundle the import and chat routes separately. Share the same file
// cache, recovery read, and write queue across those routes in this process.
const chatStoreGlobal = globalThis as typeof globalThis & { __eterxChatStore?: ChatStoreState };
const chatStore: ChatStoreState = chatStoreGlobal.__eterxChatStore ||= {
  queue: Promise.resolve(), snapshot: null, primarySignature: null, pendingRead: null,
  instructionSelections: new Map(), chatsById: new Map(), deltaRevisions: new Set(),
  sqliteStore: null, sqliteSavedAt: -1,
};

function getSqliteStore(): SqliteChatStore {
  if (!chatStore.sqliteStore || chatStore.sqliteStore.filePath !== CHAT_STORE_SQLITE_PATH) {
    chatStore.sqliteStore?.close();
    chatStore.sqliteStore = new SqliteChatStore(CHAT_STORE_SQLITE_PATH, sidebarChatSummary);
    chatStore.sqliteSavedAt = -1;
  }
  return chatStore.sqliteStore;
}

function shouldUseSqliteBackend(): boolean {
  if (chatStore.sqliteOpening || getSqliteStore().exists()) return true;
  if (chatStore.sqliteSavedAt >= 0) {
    throw new Error('The open chat database is unavailable. Refusing to write to the older JSON archive.');
  }
  if (process.env.ETERX_CHAT_STORE_BACKEND === 'sqlite') return true;
  for (const file of [CHAT_STORE_PATH, CHAT_STORE_BACKUP_PATH]) {
    try {
      const size = fs.statSync(file).size;
      if (size >= JSON_STORE_SQLITE_THRESHOLD_BYTES) return true;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  // A fresh profile or an empty first-run marker may still have a large
  // snapshot at an older location.
  if (!chatStore.snapshot) {
    for (const file of legacyChatStorePaths()) {
      try {
        if (fs.statSync(file).size >= JSON_STORE_SQLITE_THRESHOLD_BYTES) return true;
      } catch { /* Legacy candidates are optional. */ }
    }
  }
  return false;
}

// Keep only the settlement of the previous operation. Retaining a fulfilled
// promise containing the last snapshot prevents the entire history being freed.
function enqueueChatWrite<T>(write: () => Promise<T>): Promise<T> {
  const operation = chatStore.queue.then(write, write);
  chatStore.queue = operation.then(() => undefined, () => undefined);
  return operation;
}

function rememberInstructions(chat: { id: string } & ChatInstructionMetadata) {
  if (!chat.chatInstructions) {
    chatStore.instructionSelections.delete(chat.id);
    return;
  }
  const prior = chatStore.instructionSelections.get(chat.id);
  chatStore.instructionSelections.set(
    chat.id,
    prior && sameChatInstructions(prior, chat.chatInstructions) ? prior : chat.chatInstructions,
  );
}

function rememberSqliteMeta(savedAt: number, chats?: Array<{ id: string } & ChatInstructionMetadata>, resetDeltas = false) {
  if (resetDeltas || savedAt < chatStore.sqliteSavedAt) chatStore.deltaRevisions.clear();
  chatStore.sqliteSavedAt = savedAt;
  chatStore.deltaRevisions.add(savedAt);
  if (chatStore.deltaRevisions.size > CHAT_DELTA_REVISION_LIMIT) {
    const oldest = chatStore.deltaRevisions.values().next().value;
    if (oldest !== undefined) chatStore.deltaRevisions.delete(oldest);
  }
  chats?.forEach(rememberInstructions);
}

function buildSqliteRow(chat: any, position: number, changedAt: number): SqliteChatRowInput {
  return { chat, position, changedAt, summary: summarizeChatForListing(chat) };
}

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
      toolResult: _toolResult,
      diffLines: _diffLines,
      content: _content,
      inlineData: _inlineData,
      ...rest
    } = log;
    if (typeof rest.text === 'string' && !isAskUserPrompt(log)) rest.text = rest.text.slice(0, 240);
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
    const value = log[field];
    if (value === undefined) continue;
    if (field === 'error' || field === 'code') {
      if (typeof value === 'string' || typeof value === 'number') compact[field] = String(value).slice(0, 240);
    } else compact[field] = value;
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
  const { messages: _messages, logs: _logs, ...metadata } = record;
  const summary = {
    ...metadata,
    ...(commits ? { workspaceCommits: commits } : {}),
    traceLogs: selectSummaryTraceLogs(logs, chatId),
    summaryOnly: true,
  };
  summarizedListingChats.set(record, summary);
  return summary as T;
}

/** The sidebar needs recent model choices and current work status. Detailed
 * usage receipts stay available through the regular summaries and usage API. */
export function sidebarChatSummary(chat: any) {
  const logs: any[] = chat.traceLogs ?? [];
  const boundary = logs.findLastIndex(log => isSummaryMainTrace(log) && isFeedTurnBoundary(log) && !log._queuedFollowUp && !log.isLive);
  const seen = new Set<string>();
  const selected: any[] = [];
  for (let i = logs.length - 1; i >= 0; i--) {
    const log = logs[i];
    if (SUMMARY_USAGE_TRACE_TYPES.has(log?.type)) {
      if (log.type.startsWith('sub_agent_')) {
        if (i < boundary) continue;
      } else {
        const key = [i < boundary, log.type, log.provider, isSummaryMainTrace(log), log.phase === 'chat_title'].join('|');
        if (seen.has(key)) continue;
        seen.add(key);
      }
      selected.push(log.type === 'thread_snooze' ? log : compactSummaryTrace(log, chat.id, false));
    } else selected.push(log);
  }
  return { ...chat, traceLogs: selected.reverse() };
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

/** Revision currently cached in memory, or -1 if no snapshot is loaded yet. */
export const getCachedChatStoreRevision = (): number =>
  chatStore.sqliteSavedAt >= 0 ? chatStore.sqliteSavedAt : (chatStore.snapshot ? chatStore.snapshot.savedAt : -1);

/** Release an open SQLite handle cleanly (used on shutdown and in tests). */
export function closeChatStore(): void {
  chatStore.sqliteStore?.close();
  chatStore.sqliteStore = null;
  chatStore.sqliteSavedAt = -1;
  chatStore.deltaRevisions.clear();
  chatStore.instructionSelections.clear();
  chatStore.snapshot = null;
  chatStore.chatsById.clear();
  chatStore.primarySignature = null;
}

/** Lightweight file signature + size check without reading the snapshot body. */
export async function getChatStoreFileRevision(): Promise<{ signature: string; size: number; sqlite?: boolean }> {
  const sqlite = getSqliteStore();
  if (sqlite.exists()) {
    try {
      const stat = await fs.stat(CHAT_STORE_SQLITE_PATH);
      return { signature: sqlite.fileSignature(), size: stat.size, sqlite: true };
    } catch {
      return { signature: 'sqlite:error', size: 0, sqlite: true };
    }
  }
  try {
    const stat = await fs.stat(CHAT_STORE_PATH);
    return { signature: snapshotFileSignature(stat), size: stat.size };
  } catch (error: any) {
    if (error?.code === 'ENOENT') return { signature: 'missing', size: 0 };
    return { signature: 'error', size: 0 };
  }
}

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
  // Older exports used these arrays in place of traceLogs. Never keep a
  // second transcript in the metadata sent to the sidebar or saved to disk.
  const { messages: _messages, logs: _logs, _sidebarTraces: _preview, ...metadata } = chat;
  if (chat.summaryOnly === true) {
    return {
      ...metadata,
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
    ...metadata,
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

async function loadRecoveredDialogue(chatId: string, traceLogs: any[]): Promise<RecoveredDialogue> {
  const { getContextFabricForChat } = await import('./agent/context-fabric');
  const fabric = await getContextFabricForChat(chatId);
  const episodes = fabric.listEpisodes().filter(episode =>
    ['user', 'runtime'].includes(String(episode?.source || '')),
  );

  const recovered: RecoveredDialogue = { requests: [], responses: [] };
  const exactUsers = new Set<string>();
  const exactAnswers = new Set<string>();
  for (const log of traceLogs) {
    const ids = isMainAnswer(log) ? exactAnswers
      : ['user_action', 'steering_received'].includes(log?.type) ? exactUsers : null;
    if (!ids || !String(log?.text || '').trim()) continue;
    for (const value of [log.id, log.answerId]) {
      const id = String(value || '').trim();
      if (id) ids.add(id);
    }
  }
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
      if (exactUsers.has(importedTraceIdentity(originId, 'user'))) continue;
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
    if (exactAnswers.has(importedTraceIdentity(originId, 'assistant'))) continue;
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
  // Index only dialogue rows. Scanning all tool output again for every
  // context episode makes opening a long conversation quadratic.
  type Entry = { log: any; index: number };
  const indexEntry = (map: Map<string, Entry[]>, key: string, entry: Entry) => {
    if (!key) return;
    const entries = map.get(key);
    if (entries) entries.push(entry);
    else map.set(key, [entry]);
  };
  const usersByText = new Map<string, Entry[]>();
  const usersById = new Map<string, Entry[]>();
  working.forEach((log, index) => {
    if (!['user_action', 'steering_received'].includes(log?.type)) return;
    const text = normalizeRecoveredRequestText(log.text);
    if (!text) return;
    const entry = { log, index };
    indexEntry(usersByText, exactDialogueText(text), entry);
    for (const id of [log.id, log.turnId]) indexEntry(usersById, String(id || '').trim(), entry);
  });

  for (const request of dialogue.requests) {
    const importedId = importedTraceIdentity(request.originId, 'user');
    const requestAt = Number(request.timestamp || 0);
    const byText = usersByText.get(exactDialogueText(request.text)) ?? [];
    const matches = importedId ? [...new Set([...(usersById.get(importedId) ?? []), ...byText])] : byText;
    const candidates = matches
      .filter(({ log, index }) => {
        if (claimedUserBoundaryIndexes.has(index)) return false;
        const exactImportedIdentity = Boolean(
          importedId && [log?.id, log?.turnId].some(value => String(value || '').trim() === importedId),
        );
        if (exactImportedIdentity) return true;
        const logRunId = String(log?.runId || log?.turnId || '').trim();
        if (request.runId && logRunId && logRunId !== request.runId) return false;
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
  const answersByText = new Map<string, Entry[]>();
  const boundaries: any[] = [];
  working.forEach((log, index) => {
    if (isMainAnswer(log)) indexEntry(answersByText, exactDialogueText(log.text), { log, index });
    if (log?.type === 'user_action' || log?.type === 'steering_received') boundaries.push(log);
  });
  for (const response of dialogue.responses) {
    const importedId = importedTraceIdentity(response.originId, 'assistant');
    const responseAt = Number(response.timestamp || 0);
    const represented = (answersByText.get(response.text) ?? [])
      .filter(({ log, index }) => {
        if (claimedResponseIndexes.has(index)) return false;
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

    const ownedBoundaries = boundaries
      .filter((log: any) =>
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
    indexEntry(answersByText, response.text, { log: recovered, index: combinedForOwnership.length });
    combinedForOwnership.push(recovered);
  }
  return additions.length ? mergeFeedTraceHistories(working, additions, dialogue.requests) : working;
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
      dialogue = await loadRecoveredDialogue(conversationScope(chatId, chat), traceLogs);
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
      const legacy = await readSnapshotFileSafe(candidate);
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

async function readSnapshotFileSafe(filePath: string): Promise<PersistedChatSnapshot> {
  const stat = await fs.stat(filePath);
  let raw: any;
  if (stat.size >= JSON_STORE_SQLITE_THRESHOLD_BYTES) {
    raw = await streamReadSnapshotFile(filePath);
  } else {
    try {
      raw = await fs.readJson(filePath);
    } catch (error: any) {
      if (error?.code === 'ERR_STRING_TOO_LONG') {
        raw = await streamReadSnapshotFile(filePath);
      } else {
        throw error;
      }
    }
  }
  if (!raw || (
    !Array.isArray(raw) &&
    !Array.isArray(raw.chats) &&
    !Array.isArray(raw.chatHistory) &&
    !Array.isArray(raw.sessions)
  )) throw new SyntaxError('Invalid chat snapshot');
  return normalizeSnapshot(raw);
}

async function migrateToSqlite(sqlite: SqliteChatStore): Promise<void> {
  let damaged: unknown;
  const sources = [CHAT_STORE_PATH, CHAT_STORE_BACKUP_PATH, ...legacyChatStorePaths()];
  for (const file of sources) {
    const primary = file === CHAT_STORE_PATH;
    const backup = file === CHAT_STORE_BACKUP_PATH;
    let signature: string;
    try {
      signature = snapshotFileSignature(await fs.stat(file));
    } catch (error: any) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    try {
      const imported = await sqlite.initialize(async write => {
        const positions = new Map<string, number>();
        const snapshot = await streamReadSnapshotFile(file, raw => {
          const chat = normalizePersistedChat(raw);
          if (!chat?.id || chat.summaryOnly) throw new SyntaxError('Incomplete chat in saved snapshot');
          const index = positions.get(chat.id);
          if (index !== undefined) {
            // Older snapshots could contain two versions of the same ID.
            // Merge their events while retaining only the ID index in memory.
            const merged = mergeChatForSnapshot(sqlite.loadById(chat.id), chat);
            write(buildSqliteRow(merged, index, 0));
          } else {
            positions.set(chat.id, positions.size);
            write(buildSqliteRow(chat, positions.size - 1, 0));
          }
        });
        if (signature !== snapshotFileSignature(await fs.stat(file))) {
          throw Object.assign(new Error('The source chat history changed during migration.'), { code: 'EAGAIN' });
        }
        // An explicit, revisioned deletion of every chat is authoritative.
        // Uncommitted empty markers may still have a useful recovery copy.
        if (!positions.size && (!snapshot.savedAt || (!primary && !backup))) return null;
        return {
          version: CHAT_STORE_VERSION,
          savedAt: snapshot.savedAt,
          lastMutationId: snapshot.lastMutationId,
          sourceSignature: (backup ? 'backup:' : '') + signature,
        };
      });
      if (imported) return;
    } catch (error: any) {
      if (!(error instanceof SyntaxError)) throw error;
      damaged ??= error;
    }
  }
  if (damaged) throw damaged;
  await sqlite.initialize(async () => ({ version: CHAT_STORE_VERSION, savedAt: 0 }));
}

async function ensureSqliteStore(): Promise<SqliteChatStore> {
  if (chatStore.sqliteOpening) return chatStore.sqliteOpening;
  const sqlite = getSqliteStore();
  if (chatStore.sqliteSavedAt >= 0) {
    const meta = sqlite.getMeta();
    if (meta.savedAt !== chatStore.sqliteSavedAt) rememberSqliteMeta(meta.savedAt);
    return sqlite;
  }
  // All bundled routes join the same first open. Never let another reader
  // observe the empty schema or an uncommitted portion of the migration.
  const opening = (async () => {
    if (!sqlite.initialized()) {
      // Drop the cached JSON objects before a threshold-crossing migration.
      chatStore.snapshot = null;
      chatStore.chatsById.clear();
      for (let attempt = 0; ; attempt++) {
        try {
          await migrateToSqlite(sqlite);
          break;
        } catch (error: any) {
          if (attempt >= 2 || !RETRYABLE_FILE_ERRORS.includes(error?.code)) throw error;
          await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)));
        }
      }
    }
    const meta = sqlite.getMeta();
    chatStore.snapshot = null;
    chatStore.primarySignature = null;
    chatStore.chatsById.clear();
    rememberSqliteMeta(meta.savedAt, undefined, true);
    return sqlite;
  })();
  chatStore.sqliteOpening = opening;
  try {
    return await opening;
  } finally {
    chatStore.sqliteOpening = undefined;
  }
}

async function readSnapshotFromDisk(): Promise<PersistedChatSnapshot> {
  const readSnapshotFile = readSnapshotFileSafe;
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
  yield* chatJsonBlocks(snapshot);
  yield '\n';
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

interface ChatHistoryRead {
  metadata: Omit<PersistedChatSnapshot, 'chats'> & { chatIds?: string[] };
  chats: Iterable<any>;
  unchanged: boolean;
  snapshot?: PersistedChatSnapshot;
  close: () => void;
}

/** HTTP callers consume this iterator under backpressure and close on cancel.
 * Other callers can explicitly materialize the snapshot via loadChatHistory. */
export async function openChatHistory(
  knownRevision?: number,
  options?: { summary?: boolean; delta?: boolean; sidebar?: boolean },
): Promise<ChatHistoryRead> {
  await chatStore.queue.catch(() => {});
  const summary = options?.summary === true;
  const canDelta = (revision: number) => options?.delta !== false && knownRevision !== undefined
    && knownRevision < revision && chatStore.deltaRevisions.has(knownRevision);
  if (shouldUseSqliteBackend()) {
    const sqlite = await ensureSqliteStore();
    if (knownRevision !== undefined && knownRevision > 0 && knownRevision === chatStore.sqliteSavedAt) {
      return {
        metadata: { version: CHAT_STORE_VERSION, savedAt: knownRevision },
        chats: [], unchanged: true, close: () => {},
      };
    }
    const read = sqlite.openHistory(summary, knownRevision, canDelta(chatStore.sqliteSavedAt), options?.sidebar);
    const { version, savedAt, lastMutationId } = read.meta;
    rememberSqliteMeta(savedAt);
    function* rows() {
      for (const chat of read.chats) {
        if (chatStore.sqliteSavedAt === savedAt) rememberInstructions(chat);
        yield chat;
      }
    }
    return {
      metadata: { version, savedAt, ...(lastMutationId ? { lastMutationId } : {}),
        ...(read.chatIds ? { chatIds: read.chatIds } : {}) },
      chats: rows(),
      unchanged: read.unchanged,
      close: read.close,
    };
  }
  const snapshot = await readFromDisk();
  const { chats, ...metadata } = snapshot;
  const delta = canDelta(snapshot.savedAt) && snapshot === chatStore.snapshot;
  const selected = delta
    ? [...chatStore.chatsById.values()].filter(entry => entry.changedAt > knownRevision!).map(entry => entry.chat)
    : chats;
  return {
    metadata: delta ? { ...metadata, chatIds: [...chatStore.chatsById.keys()] } : metadata,
    chats: summary ? selected.map(chat => {
      const item = summarizeChatForListing(chat);
      return options?.sidebar ? sidebarChatSummary(item) : item;
    }) : selected,
    unchanged: knownRevision === snapshot.savedAt && snapshot.savedAt > 0,
    snapshot,
    close: () => {},
  };
}

export async function loadChatHistory(knownRevision?: number, options?: { summary?: boolean }) {
  const read = await openChatHistory(knownRevision, options);
  try {
    const { chatIds, ...metadata } = read.metadata;
    const update: PersistedChatSnapshot = { ...metadata, chats: Array.from(read.chats) };
    if (chatIds) return { snapshot: read.snapshot ?? update, update: { ...update, chatIds } };
    return { snapshot: read.snapshot ?? update, update };
  } finally {
    read.close();
  }
}

export async function loadChatSnapshot(): Promise<PersistedChatSnapshot> {
  return (await loadChatHistory()).update;
}

/** Retain model_usage for the usage report without reading full transcripts. */
export async function loadChatSummaries(): Promise<PersistedChatSnapshot> {
  return (await loadChatHistory(undefined, { summary: true })).update;
}

export interface ChatTraceWindowOptions {
  limit?: number;
  before?: number;
  compact?: boolean;
}

export interface ChatTraceWindowMeta {
  total: number;
  startIndex: number;
  endIndex: number;
  hasMoreBefore: boolean;
  compact: boolean;
}

const COMPACT_SKIP_TYPES = new Set([
  'user_action',
  'answer',
  'ask_user',
  'model_selection',
  'model_usage',
  'context_usage',
  'context_compaction',
  'error',
  'stopped',
]);

function compactOlderTracePayload(log: any, maxFieldChars = 1600): any {
  if (!log || typeof log !== 'object') return log;
  const type = String(log.type || '');
  if (COMPACT_SKIP_TYPES.has(type)) return log;
  let changed = false;
  const out: Record<string, any> = { ...log };
  for (const field of ['stdout', 'stderr', 'output', 'raw', 'diff']) {
    const val = out[field];
    if (typeof val === 'string' && val.length > maxFieldChars) {
      out[field] = val.slice(0, maxFieldChars);
      out._contentStripped = true;
      changed = true;
    }
  }
  if (Array.isArray(out.diffLines) && out.diffLines.length > 40) {
    out.diffLines = out.diffLines.slice(-40);
    out._diffLinesStripped = true;
    changed = true;
  }
  return changed ? out : log;
}

export function sliceChatTraceWindow<T extends { traceLogs?: any[] }>(
  chat: T,
  options: ChatTraceWindowOptions,
): { chat: T; traceWindow: ChatTraceWindowMeta } {
  const logs = Array.isArray(chat?.traceLogs) ? chat.traceLogs : [];
  const total = logs.length;
  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(1000, Math.max(20, Math.floor(rawLimit)))
    : total;
  const rawBefore = options.before === undefined ? total : Number(options.before);
  const endIndex = Number.isFinite(rawBefore)
    ? Math.min(total, Math.max(0, Math.floor(rawBefore)))
    : total;
  let startIndex = Math.max(0, endIndex - limit);
  // Avoid cutting right inside the oldest included turn when loading the latest window.
  if (options.before === undefined && startIndex > 0) {
    const snapFloor = Math.max(0, startIndex - 40);
    for (let i = startIndex; i >= snapFloor; i -= 1) {
      const log = logs[i];
      if (isSummaryMainTrace(log) && isFeedTurnBoundary(log) && !log._queuedFollowUp) {
        startIndex = i;
        break;
      }
    }
  }
  const latestBoundary = options.compact
    ? logs.findLastIndex(log => isSummaryMainTrace(log) && isFeedTurnBoundary(log) && !log._queuedFollowUp)
    : -1;
  const windowLogs = logs.slice(startIndex, endIndex).map((log, offset) => {
    if (!options.compact) return log;
    const globalIndex = startIndex + offset;
    if (latestBoundary >= 0 && globalIndex >= latestBoundary) return log;
    return compactOlderTracePayload(log);
  });
  return {
    chat: startIndex === 0 && endIndex === total && !options.compact
      ? chat
      : { ...chat, traceLogs: windowLogs },
    traceWindow: {
      total,
      startIndex,
      endIndex,
      hasMoreBefore: startIndex > 0,
      compact: Boolean(options.compact),
    },
  };
}

export async function loadChatMetadataById(chatId: string): Promise<unknown | null> {
  await chatStore.queue.catch(() => {});
  if (shouldUseSqliteBackend()) {
    const metadata = (await ensureSqliteStore()).loadMetadata(chatId);
    if (metadata) rememberInstructions(metadata);
    else chatStore.instructionSelections.delete(chatId);
    return metadata;
  }
  const chat = await loadChatById(chatId) as any;
  if (!chat) return null;
  const { traceLogs: _logs, ...metadata } = chat;
  return metadata;
}

export async function loadConversationScope(chatId: string, expectedVersion?: number) {
  const chat = await loadChatMetadataById(chatId) as ChatGeneration | null;
  if (expectedVersion !== undefined && (chat?.rewindVersion ?? 0) !== expectedVersion) {
    throw new Error('This chat was rewound in another window. Reopen it before sending.');
  }
  return conversationScope(chatId, chat);
}

export async function loadChatById(chatId: string, recoverDialogue = false): Promise<unknown | null> {
  if (recoverDialogue) return (await loadChatDetail(chatId)).chat;
  await chatStore.queue.catch(() => {});
  let chat: any = null;
  if (shouldUseSqliteBackend()) {
    const sqlite = await ensureSqliteStore();
    chat = sqlite.loadById(chatId);
    if (chat) rememberInstructions(chat);
    else chatStore.instructionSelections.delete(chatId);
  } else {
    const snapshot = await readFromDisk();
    chat = snapshot === chatStore.snapshot
      ? chatStore.chatsById.get(chatId)?.chat
      : (snapshot.chats as any[]).find(item => item?.id === chatId);
  }
  return chat ?? null;
}

export async function loadChatDetail(chatId: string) {
  const stored = await loadChatById(chatId) as any;
  if (!stored) return { chat: null, recovered: false };
  const result = await hydrateRecoveredDialogue({ version: CHAT_STORE_VERSION, savedAt: getCachedChatStoreRevision(), chats: [stored] });
  const chat = (result.chats[0] || stored) as any;
  const recovered = chat !== stored && (chat.traceLogs.length !== stored.traceLogs.length ||
    chat.traceLogs.some((log: any, index: number) => {
      const previous = stored.traceLogs[index];
      if (log?.type === 'user_action' && log.text && !previous?.text && previous?.id === log.id) return true;
      return log?._recoveredExactText && (
        log.id !== previous?.id || log.text !== previous?.text || !previous?._recoveredExactText
      );
    }));
  return { chat, recovered };
}

function mergeChatForAction(durable: any, incoming: unknown) {
  if (!incoming) return durable;
  const candidate = normalizePersistedChat(incoming);
  if (!candidate || candidate.id !== durable.id) throw new Error('Invalid conversation snapshot.');
  if (candidate.rewindVersion !== durable.rewindVersion) throw new Error('The chat was rewound. Reopen it before trying again.');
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

/** Both inputs have already been normalized. A metadata edit must preserve
 * the original trace array and must not run lifecycle recovery on excerpts. */
function mergeChatForSnapshot(durable: any, chat: any) {
  if (!durable) {
    if (chat.summaryOnly) throw new Error('Cannot restore a deleted conversation from a summary.');
    const { rewindVersion: _version, lastRewindToken: _token, ...newChat } = chat;
    return stripSummaryMarker(newChat);
  }
  // A delayed full save or incremental tail belongs to the old history.
  // Even a newer client timestamp cannot make it part of this generation.
  if (durable.rewindVersion !== chat.rewindVersion) return durable;
  return stripSummaryMarker({
    ...durable,
    ...chat,
    ...(durable.importOrigin ? { importOrigin: durable.importOrigin, importFolder: durable.importFolder, importPresentationVersion: durable.importPresentationVersion } : {}),
    ...mergeChatWorkspaceSelection(durable, chat),
    ...mergeChatTitleMetadata(durable, chat),
    ...mergeChatFocusDisposition(durable, chat),
    ...mergeChatInstructions(durable, chat),
    workspaceCommits: mergeChatCommitReceipts(durable.workspaceCommits, chat.workspaceCommits),
    updatedAt: Math.max(Number(durable.updatedAt || 0), Number(chat.updatedAt || 0)),
    traceLogs: chat.summaryOnly ? durable.traceLogs : mergeFeedTraceHistories(durable.traceLogs, chat.traceLogs),
  });
}

function recordNewThread(chat: { id: string; workspacePath?: unknown }, source: 'chat_store' | 'copy') {
  recordTelemetry('client.thread.started', {
    createdBy: 'user', creationSource: source, workspace: chat.workspacePath ? 'folder' : undefined,
  }, { key: chat.id });
}

/** Commit just the selected chat under the store lock. Other chats/imports
 * cannot reject this action by advancing the whole-history timestamp. */
export function prepareStoredChat(sourceId: string, incoming?: unknown) {
  return editStoredChat(sourceId, durable => mergeChatForAction(durable, incoming));
}

export function editStoredChat(
  sourceId: string,
  edit: (durable: any, savedAt: number, otherWorkspaces: () => string[]) => any,
) {
  return enqueueChatWrite(async () => {
    if (shouldUseSqliteBackend()) {
      const sqlite = await ensureSqliteStore();
      const meta = sqlite.getMeta();
      const durable = sqlite.loadById(sourceId);
      if (!durable) throw new Error('Chat no longer exists. Refresh your chat list and try again.');
      const savedAt = Math.max(Date.now(), meta.savedAt + 1);
      const ids = sqlite.listIds();
      const chat = await edit(durable, savedAt, () => ids.filter(id => id !== sourceId)
        .map(id => sqlite.loadMetadata(id)?.workspacePath).filter(Boolean));
      const position = Math.max(0, ids.indexOf(sourceId));
      const applied = sqlite.applyMutation({
        expectedRevision: meta.savedAt,
        meta: { version: CHAT_STORE_VERSION, savedAt, lastMutationId: '' },
        upserts: [buildSqliteRow(chat, position, savedAt)],
      });
      if (!applied) throw new Error('Conversation changed during save. Try again.');
      rememberSqliteMeta(savedAt, [chat]);
      return { chat, savedAt };
    }
    const current = await readFromDisk();
    const durable = (current.chats as any[]).find(chat => chat.id === sourceId);
    if (!durable) throw new Error('Chat no longer exists. Refresh your chat list and try again.');
    const savedAt = Math.max(Date.now(), current.savedAt + 1);
    const chat = await edit(durable, savedAt, () => (current.chats as any[])
      .filter(item => item.id !== sourceId).map(item => item.workspacePath).filter(Boolean));
    const next = {
      ...current,
      chats: (current.chats as any[]).map(item => item.id === sourceId ? chat : item),
      savedAt, lastMutationId: '',
    };
    await writeSnapshot(next);
    return { chat, savedAt: next.savedAt };
  });
}

export async function forkStoredChat(
  sourceId: string,
  target: ChatForkTarget,
  incoming?: unknown,
  requestId?: string,
) {
  return enqueueChatWrite(async () => {
    const id = requestId || randomUUID();
    const forkReceipt = `fork:${sourceId}:${id}`;
    if (shouldUseSqliteBackend()) {
      const sqlite = await ensureSqliteStore();
      const meta = sqlite.getMeta();
      const priorFork = sqlite.loadById(id);
      if (priorFork) {
        if (priorFork.copyRequestId !== forkReceipt) throw new Error('This fork request is no longer valid.');
        return { chat: priorFork, savedAt: meta.savedAt };
      }
      const durable = sqlite.loadById(sourceId);
      if (!durable) throw new Error('Chat no longer exists. Refresh your chat list and try again.');
      const source = mergeChatForAction(durable, incoming);
      const slicedLogs = sliceTraceLogsForFork(source.traceLogs || [], target);
      if (slicedLogs === null) throw new Error('Could not find that turn in the saved chat. Refresh and try again.');
      const previousIds = sqlite.listIds();
      const titles = sqlite.listTitles();
      try {
        const replacements = await copyChatMedia(sourceId, id, slicedLogs);
        const chat = normalizePersistedChat({
          ...buildForkedChat(source, id, nextForkChatTitle(source.title, titles), slicedLogs, replacements),
          copyRequestId: forkReceipt,
        });
        const savedAt = Math.max(Date.now(), meta.savedAt + 1);
        const orderedIds = [id, ...previousIds];
        const sourcePosition = Math.max(1, orderedIds.indexOf(sourceId));
        const applied = sqlite.applyMutation({
          expectedRevision: meta.savedAt,
          meta: { version: CHAT_STORE_VERSION, savedAt, lastMutationId: '' },
          upserts: [
            buildSqliteRow(chat, 0, savedAt),
            buildSqliteRow(source, sourcePosition, savedAt),
          ],
          orderedIds, previousIds,
        });
        if (!applied) throw new Error('Conversation changed during fork. Try again.');
        rememberSqliteMeta(savedAt, [chat, source]);
        recordNewThread(chat, 'copy');
        return { chat, source, savedAt };
      } catch (error) {
        if (!sqlite.loadById(id)) await removeChatMedia([id]);
        throw error;
      }
    }
    const current = await readFromDisk();
    const priorFork = (current.chats as any[]).find(chat => chat.id === id);
    if (priorFork) {
      if (priorFork.copyRequestId !== forkReceipt) throw new Error('This fork request is no longer valid.');
      return { chat: priorFork, savedAt: current.savedAt };
    }
    const durable = (current.chats as any[]).find(chat => chat.id === sourceId);
    if (!durable) throw new Error('Chat no longer exists. Refresh your chat list and try again.');
    const source = mergeChatForAction(durable, incoming);
    const slicedLogs = sliceTraceLogsForFork(source.traceLogs || [], target);
    if (slicedLogs === null) throw new Error('Could not find that turn in the saved chat. Refresh and try again.');
    try {
      const replacements = await copyChatMedia(sourceId, id, slicedLogs);
      const chat = normalizePersistedChat({
        ...buildForkedChat(
          source,
          id,
          nextForkChatTitle(source.title, (current.chats as any[]).map(item => item.title)),
          slicedLogs,
          replacements,
        ),
        copyRequestId: forkReceipt,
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
}

export async function copyStoredChat(sourceId: string, incoming?: unknown, requestId?: string) {
  return enqueueChatWrite(async () => {
    if (shouldUseSqliteBackend()) {
      const sqlite = await ensureSqliteStore();
      const meta = sqlite.getMeta();
      const id = requestId || randomUUID();
      const priorCopy = sqlite.loadById(id);
      if (priorCopy) {
        if (priorCopy.copyRequestId !== `${sourceId}:${id}`) throw new Error('This copy request is no longer valid.');
        return { chat: priorCopy, savedAt: meta.savedAt };
      }
      const durable = sqlite.loadById(sourceId);
      if (!durable) throw new Error('Chat no longer exists. Refresh your chat list and try again.');
      const source = mergeChatForAction(durable, incoming);
      const previousIds = sqlite.listIds();
      const titles = sqlite.listTitles();
      try {
        const replacements = await copyChatMedia(sourceId, id, source.traceLogs || []);
        const chat = normalizePersistedChat({
          ...buildChatCopy(source, id, nextChatCopyTitle(source.title, titles), replacements),
          copyRequestId: `${sourceId}:${id}`,
        });
        const savedAt = Math.max(Date.now(), meta.savedAt + 1);
        const orderedIds = [id, ...previousIds];
        const sourcePosition = Math.max(1, orderedIds.indexOf(sourceId));
        const applied = sqlite.applyMutation({
          expectedRevision: meta.savedAt,
          meta: { version: CHAT_STORE_VERSION, savedAt, lastMutationId: '' },
          upserts: [
            buildSqliteRow(chat, 0, savedAt),
            buildSqliteRow(source, sourcePosition, savedAt),
          ],
          orderedIds, previousIds,
        });
        if (!applied) throw new Error('Conversation changed during copy. Try again.');
        rememberSqliteMeta(savedAt, [chat, source]);
        recordNewThread(chat, 'copy');
        return { chat, source, savedAt };
      } catch (error) {
        if (!sqlite.loadById(id)) await removeChatMedia([id]);
        throw error;
      }
    }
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
}

interface ChatChanges {
  chats: unknown[];
  savedAt: number;
  requestBytes?: number;
  mutationId?: string;
  chatIds?: string[];
  deletedChatIds?: unknown[];
  baseRevision?: number;
}

function persistChatChanges(input: ChatChanges, returnSnapshot: boolean): Promise<ChatSnapshotWriteResult> {
  return enqueueChatWrite(async () => {
    const { savedAt, baseRevision } = input;
    const mutationId = input.mutationId?.slice(0, 200);
    // A first large upload can itself cross the threshold. Avoid writing
    // a huge JSON file only to immediately read and migrate it again.
    const sqlite = shouldUseSqliteBackend() || (input.requestBytes ?? 0) >= JSON_STORE_SQLITE_THRESHOLD_BYTES
      ? await ensureSqliteStore() : null;
    const current = sqlite ? null : await readFromDisk();
    const meta = sqlite ? sqlite.getMeta() : current!;
    // The API only needs the commit receipt. Keep the snapshot-returning
    // library methods compatible for explicit callers, including on replay.
    function receipt(applied: boolean, revision: Omit<PersistedChatSnapshot, 'chats'> = meta, snapshot = current): ChatSnapshotWriteResult {
      const { version, savedAt, lastMutationId } = revision;
      let chats: unknown[] = [];
      if (returnSnapshot) {
        if (sqlite) {
          const read = sqlite.openHistory(false);
          try { chats = Array.from(read.chats); } finally { read.close(); }
        } else chats = [...snapshot!.chats];
      }
      return { version, savedAt, ...(lastMutationId ? { lastMutationId } : {}), chats, applied };
    }

    if (mutationId && meta.lastMutationId === mutationId) return receipt(true);
    if (baseRevision === undefined ? savedAt < meta.savedAt : baseRevision !== meta.savedAt) return receipt(false);

    const deleted = new Set((input.deletedChatIds ?? []).filter((id): id is string => typeof id === 'string' && !!id));
    const changes = new Map<string, any>();
    for (const raw of input.chats) {
      const chat = normalizePersistedChat(raw);
      if (!chat?.id) throw new Error('Missing chat ID in chat update.');
      if (deleted.has(chat.id)) continue;
      if (changes.has(chat.id)) throw new Error('Repeated chat ID in chat update.');
      changes.set(chat.id, chat);
    }

    const previousIds: string[] = sqlite ? sqlite.listIds() : (current!.chats as any[]).map(chat => chat.id);
    const existing = new Set(previousIds);
    // Only explicit deletions remove an entry. Another window may have
    // created a chat omitted from the renderer's ordered list.
    const ordered = new Set<string>();
    for (const id of input.chatIds ?? changes.keys()) {
      if (!deleted.has(id) && (existing.has(id) || changes.has(id))) ordered.add(id);
    }
    for (const id of previousIds) if (!deleted.has(id)) ordered.add(id);
    for (const id of changes.keys()) ordered.add(id);
    const orderedIds = [...ordered];
    const nextMeta = {
      version: CHAT_STORE_VERSION,
      savedAt: Math.max(savedAt, meta.savedAt + 1),
      ...(mutationId ? { lastMutationId: mutationId } : {}),
    };
    let next: PersistedChatSnapshot | undefined;
    if (sqlite) {
      const instructions: Array<{ id: string } & ChatInstructionMetadata> = [];
      // Merge, serialize and release one changed conversation at a time in
      // the transaction. An exception rolls back blocks, order and revision.
      function* rows(store: SqliteChatStore): Generator<SqliteChatRowInput> {
        for (let index = 0; index < orderedIds.length; index++) {
          const id = orderedIds[index];
          const incoming = changes.get(id);
          if (!incoming) continue;
          const durable = store.loadForEdit(id, incoming.summaryOnly === true);
          const chat = mergeChatForSnapshot(durable.chat, incoming);
          instructions.push({ id, chatInstructions: chat.chatInstructions });
          if (durable.retainedTraceCount !== undefined) {
            yield {
              chat, position: index, changedAt: nextMeta.savedAt,
              retainedTraceCount: durable.retainedTraceCount,
              summary: { ...chat, summaryOnly: true, traceLogs: durable.summary.traceLogs, _sidebarTraces: durable.summary._sidebarTraces,
                workspaceCommits: mergeChatCommitReceipts(durable.summary.workspaceCommits, chat.workspaceCommits) },
            };
          } else yield buildSqliteRow(chat, index, nextMeta.savedAt);
        }
      }
      const applied = sqlite.applyMutation({
        expectedRevision: meta.savedAt, meta: nextMeta, upserts: rows(sqlite),
        deletedIds: deleted, orderedIds, previousIds,
      });
      if (!applied) {
        const latest = sqlite.getMeta();
        return receipt(Boolean(mutationId && latest.lastMutationId === mutationId), latest);
      }
      rememberSqliteMeta(nextMeta.savedAt, instructions);
      for (const id of deleted) chatStore.instructionSelections.delete(id);
    } else {
      const byId = new Map((current!.chats as any[]).map(chat => [chat.id, chat]));
      for (const [id, chat] of changes) byId.set(id, mergeChatForSnapshot(byId.get(id), chat));
      next = { ...nextMeta, chats: orderedIds.map(id => byId.get(id)) };
      await writeSnapshot(next);
    }
    // A lost response can replay the mutation, but never its media cleanup.
    if (deleted.size) {
      for (const id of deleted) {
        discardChatNativeSessions(id);
        void removeTurnSnapshots(id).catch(() => {});
      }
      await removeChatMedia([...deleted]).catch(error => console.warn('[ChatStore] Deleted chat media cleanup failed', error));
    }
    for (const [id, chat] of changes) if (!existing.has(id)) recordNewThread(chat, 'chat_store');
    return receipt(true, nextMeta, next);
  });
}

/** The normal HTTP save path never fetches a full snapshot to acknowledge a write. */
export async function commitChatChanges(input: ChatChanges) {
  const { applied, savedAt } = await persistChatChanges(input, false);
  return { applied, savedAt };
}

export function saveChatSnapshot(chats: unknown[], savedAt: number, mutationId = '') {
  return persistChatChanges({ chats, savedAt, mutationId }, true);
}

export function patchChatSnapshot(
  chats: unknown[],
  chatIds: string[],
  savedAt: number,
  deletedChatIds: unknown[] = [],
  mutationId = '',
  baseRevision?: number,
) {
  return persistChatChanges({ chats, chatIds, savedAt, deletedChatIds, mutationId, baseRevision }, true);
}

/** Scan imported histories lazily. The diff resolver may need no history at
 * all, and never needs to open transcripts for local, unrelated chats. */
export async function withImportedChatHistory<T>(consume: (chats: Iterable<any>) => T): Promise<T> {
  await chatStore.queue.catch(() => {});
  if (!shouldUseSqliteBackend()) return consume((await readFromDisk()).chats);
  const sqlite = await ensureSqliteStore();
  const read = sqlite.openHistory(true, undefined, false, true);
  function* histories() {
    for (const chat of read.chats) {
      if (!chat.importOrigin) continue;
      const full = read.loadById(chat.id);
      if (full) yield full;
    }
  }
  try { return consume(histories()); } finally { read.close(); }
}

/** Imports share the chat queue. A scoped reducer receives only the selected
 * conversations. Other rows keep their positions and cannot be deleted. */
export function updateImportedChats(
  merge: (current: any[]) => any[],
  scope?: { ids: string[]; metadataOnly?: Set<string> },
): Promise<PersistedChatSnapshot> {
  return enqueueChatWrite(async () => {
    const sqlite = shouldUseSqliteBackend() ? await ensureSqliteStore() : null;
    const snapshot = sqlite ? null : await readFromDisk();
    const meta = sqlite ? sqlite.getMeta() : snapshot!;
    const previousIds: string[] = sqlite ? sqlite.listIds() : (snapshot!.chats as any[]).map(chat => chat.id);
    const selected = scope ? new Set(scope.ids) : null;
    const current: any[] = [];
    const retained = new Map<string, { summary: any; count: number }>();
    if (sqlite) {
      for (const id of previousIds) {
        if (selected && !selected.has(id)) continue;
        const row = sqlite.loadForEdit(id, scope?.metadataOnly?.has(id) === true);
        if (!row.chat) throw new Error('Chat history changed during import. Please retry.');
        if (row.retainedTraceCount !== undefined) retained.set(id, { summary: row.summary, count: row.retainedTraceCount });
        current.push(row.chat);
      }
    } else {
      for (const chat of snapshot!.chats as any[]) if (!selected || selected.has(chat.id)) current.push(chat);
    }
    const merged = merge(current);
    if (merged === current) return { version: meta.version, savedAt: meta.savedAt, chats: current };
    const unchanged = new Set(current);
    const normalized = merged.map(chat => unchanged.has(chat) ? chat : normalizePersistedChat(chat)).filter(Boolean);
    const savedAt = Math.max(Date.now(), meta.savedAt + 1);
    const next = { version: CHAT_STORE_VERSION, savedAt, chats: normalized };
    if (sqlite) {
      const order = scope ? new Set(previousIds) : new Set<string>();
      for (const chat of normalized) order.add(chat.id);
      const orderedIds = [...order];
      const positions = new Map(orderedIds.map((id, index) => [id, index]));
      function* rows() {
        for (const chat of normalized) {
          if (unchanged.has(chat)) continue;
          const position = positions.get(chat.id)!;
          const prior = retained.get(chat.id);
          if (prior) {
            yield { chat, position, changedAt: savedAt, retainedTraceCount: prior.count,
              summary: { ...prior.summary, ...chat, traceLogs: prior.summary.traceLogs, summaryOnly: true } };
          } else yield buildSqliteRow(chat, position, savedAt);
        }
      }
      const removed = scope ? [] : previousIds.filter(id => !order.has(id));
      if (!sqlite.applyMutation({
        expectedRevision: meta.savedAt, meta: next, upserts: rows(), orderedIds, previousIds, deletedIds: removed,
      })) throw new Error('Chat history changed during import. Please retry.');
      rememberSqliteMeta(savedAt, normalized);
      for (const id of removed) chatStore.instructionSelections.delete(id);
    } else {
      if (scope) {
        const all = new Map((snapshot!.chats as any[]).map(chat => [chat.id, chat]));
        for (const chat of normalized) all.set(chat.id, chat);
        await writeSnapshot({ ...next, chats: [...all.values()] });
      } else await writeSnapshot(next);
    }
    return { ...next, chats: [...normalized] };
  });
}
