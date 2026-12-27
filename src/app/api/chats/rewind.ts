import { createHash } from 'node:crypto';
import { agentRegistry } from '../../../lib/agent/agent-registry';
import { reserveRewind } from '../../../lib/agent/rewind-activity';
import { countRunningTerminalTasks } from '../../../lib/agent/tools/core/terminal_background';
import { discardChatNativeSessions } from '../../../lib/agent/native-provider/conversation';
import { assertUnshared, planTurnRestore, removeTurnSnapshots, restoreTurnFiles } from '../../../lib/agent/workspace/turn-snapshots';
import { chatJsonBlocks } from '../../../lib/chat-json';
import { chatMediaHref, listChatMedia, retireChatMedia, type ChatMediaAttachment } from '../../../lib/chat-media-store';
import { editStoredChat, loadChatById, loadChatSummaries } from '../../../lib/chat-store';
import { conversationScope, mainUserTurn, rewindMessageKey, type RewindPreview } from '../../../lib/chat-rewind';
import { visibleUserRequest } from '../../../lib/chat-user-payload';
import { normalizePathForComparison } from '../../../lib/path-utils';

const stale = 'The conversation changed. Reopen Edit from here to review the current messages.';
type FilePlan = Awaited<ReturnType<typeof planTurnRestore>>;

function revision(chat: any, key: string) {
  const hash = createHash('sha256').update(key);
  for (const block of chatJsonBlocks({ chat })) hash.update(block);
  return hash.digest('hex');
}

function fileRevision(plan: FilePlan) {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

async function filePlan(chat: any, removed: any[]) {
  if (countRunningTerminalTasks(chat.id)) throw new Error('Stop background commands before restoring files.');
  const plan = await planTurnRestore(chat, removed);
  if (plan.changes.length) {
    const { chats } = await loadChatSummaries();
    await assertUnshared(plan.root, (chats as any[]).filter(item => item.id !== chat.id && item.workspacePath).map(item => item.workspacePath));
  }
  return plan;
}

function resolveMedia(entries: ChatMediaAttachment[], attachment: any) {
  const source = normalizePathForComparison(attachment?.localPath || attachment?.path || '');
  return entries.find(item => item.id === attachment?.id) ?? (source ? entries.find(item =>
    normalizePathForComparison(item.path) === source || normalizePathForComparison(item.originalPath || '') === source) : undefined);
}

function recall(chatId: string, target: any, entries: ChatMediaAttachment[]): RewindPreview['attachments'] {
  return (Array.isArray(target.attachments) ? target.attachments : []).map((attachment: any) => {
    const item = resolveMedia(entries, attachment);
    if (!item) throw new Error('An original attachment is unavailable. The conversation and your draft have been kept.');
    const { id, name, mimeType, size, path } = item;
    return { id, name, mimeType, size, path, previewUrl: chatMediaHref(chatId, id) };
  });
}

function discardedMedia(entries: ChatMediaAttachment[], kept: any[], removed: any[]) {
  const ids = new Set<string>();
  const started = Number(removed[0]?.startTime || removed[0]?.timestamp || 0);
  for (const item of entries) {
    if (item.origin === 'output' && started > 0 && item.createdAt >= started) ids.add(item.id);
  }
  for (const log of removed) for (const attachment of Array.isArray(log?.attachments) ? log.attachments : []) {
    const item = resolveMedia(entries, attachment);
    if (item) ids.add(item.id);
  }
  for (const log of kept) for (const attachment of Array.isArray(log?.attachments) ? log.attachments : []) {
    const item = resolveMedia(entries, attachment);
    if (item) ids.delete(item.id);
  }
  return ids;
}

export async function rewindChat(input: Record<string, any>) {
  const { id, messageKey, restoreFiles } = input;
  const applying = input.action === 'rewind';
  const release = applying ? reserveRewind(id) : undefined;
  try {
    const lastRun = agentRegistry.assertRewindIdle(id);
    const chat = await loadChatById(id) as any;
    if (!chat || chat.summaryOnly) throw new Error('The saved conversation is unavailable.');
    // The renderer can retry the same confirmation after a lost response.
    const receipt = input.token + (restoreFiles ? ':files' : ':chat');
    if (applying && chat.lastRewindToken === receipt) return { chat, savedAt: chat.rewindVersion };
    if ((chat.rewindVersion || 0) !== input.rewindVersion) throw new Error(stale);
    const logs: any[] = chat.traceLogs;
    const index = logs.findIndex(log => rewindMessageKey(log) === messageKey);
    if (index < 0 || logs.findLastIndex(log => rewindMessageKey(log) === messageKey) !== index) throw new Error(stale);
    if (lastRun && !logs.some(log => log?.runId === lastRun)) throw new Error('The last run is still syncing. Reopen the chat and try again.');
    const removed = logs.slice(index);
    const target = removed[0];
    const token = revision(chat, messageKey);
    if (applying && token !== input.token) throw new Error(stale);
    const entries = await listChatMedia(id);
    const attachments = recall(id, target, entries);
    const prompt = target.composerEmpty === true ? '' : visibleUserRequest(target.text || target.prompt || target.task || target.message);
    if (!prompt.trim() && !attachments.length) throw new Error('This message has no saved prompt or attachments.');

    if (!applying) {
      const preview: RewindPreview = {
        token, prompt, attachments, turnCount: removed.filter(mainUserTurn).length, paths: [], fileCount: 0,
        pins: Array.isArray(target.composerPins) ? target.composerPins : [],
      };
      try {
        const plan = await filePlan(chat, removed);
        if (plan.changes.length) {
          preview.fileToken = fileRevision(plan);
          preview.fileCount = plan.changes.length;
          preview.paths = plan.changes.slice(0, 8).map(change => change.name);
        } else preview.filesUnavailable = 'These turns have no recorded file changes.';
      } catch (error: any) {
        preview.filesUnavailable = error?.code ? 'A file snapshot is missing or no longer accessible.' : error.message;
      }
      return { preview };
    }

    const plan = restoreFiles ? await filePlan(chat, removed) : undefined;
    if (plan && (!plan.changes.length || input.fileToken !== fileRevision(plan))) throw new Error(stale);
    // Some providers publish run setup before the opening bubble. Drop those
    // rows too, without removing a retained turn that shares a steering run.
    const kept = logs.slice(0, index);
    const runs = new Set<string>(removed.filter(mainUserTurn).map(log => log.runId).filter(Boolean));
    for (const log of kept) if (mainUserTurn(log)) runs.delete(log.runId);
    const traceLogs = kept.filter(log => !runs.has(log?.runId));
    const retire = discardedMedia(entries, traceLogs, removed);
    const commit = () => editStoredChat(id, async (current, savedAt, otherWorkspaces) => {
      if (revision(current, messageKey) !== token) throw new Error(stale);
      if (plan) await assertUnshared(plan.root, otherWorkspaces());
      agentRegistry.assertRewindIdle(id);
      return {
        ...current, traceLogs, updatedAt: savedAt, rewindVersion: savedAt, lastRewindToken: receipt,
        focusUpdatedAt: savedAt, focusSettled: false, focusWakeAt: null,
      };
    });
    const result = plan ? await restoreTurnFiles(plan, commit) : await commit();
    agentRegistry.forgetRewoundExecution(id);
    discardChatNativeSessions(id);
    if (chat.rewindVersion) discardChatNativeSessions(conversationScope(id, chat));
    await retireChatMedia(id, retire).catch(error => console.warn('[Rewind] Could not update media catalogue', error));
    void removeTurnSnapshots(id, [...runs]).catch(() => {});
    return result;
  } finally { release?.(); }
}
