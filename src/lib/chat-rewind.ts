/** Rewinds start a new transcript generation. The chat ID still owns the
 * workspace, settings, permissions and live routing. */
export type ChatGeneration = { rewindVersion?: number };

export function conversationScope(chatId: string, chat?: ChatGeneration | null) {
  return chat?.rewindVersion ? `${chatId}::rewind::${chat.rewindVersion}` : chatId;
}

export function mainUserTurn(log: any): boolean {
  return !!log && (log.type === 'user_action' || log.type === 'steering_received') && !log._queuedFollowUp &&
    !log.isLive && !log.isSubAgent && !log.subAgentId && !log.subAgentChatId &&
    (!log.subAgent || log.subAgent === 'Main') && !log.terminalTask && !log.auxiliaryRuntime;
}

// Labels and timestamps alone are ambiguous when a prompt is sent twice.
export function rewindMessageKey(log: any): string | undefined {
  if (!mainUserTurn(log) || log.delegatedBy || log.scheduledTaskId || log.proxyTaskId ||
      ['proxy_manager', 'user_proxy', 'scheduled_task'].includes(log.source)) return;
  if (log.type === 'user_action' && log.runId && (!log.turnId || log.turnId === log.runId)) return 'run:' + log.runId;
  if (log.id) return 'message:' + log.id;
  if (log.turnId) return 'turn:' + log.turnId;
}

export type RewindPreview = {
  token: string;
  fileToken?: string;
  turnCount: number;
  fileCount: number;
  paths: string[];
  filesUnavailable?: string;
  prompt: string;
  pins?: Array<{ id: string; name: string; type: 'file' | 'folder'; path: string }>;
  attachments: Array<{ id: string; name: string; mimeType: string; size: number; path: string; previewUrl: string }>;
};
