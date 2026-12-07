import type { ChatHistoryStatus } from '../components/chat/chat-history-notice';

export interface ConversationSurfaceStateInput {
  activeView: string;
  activeChatId: string | null;
  requestedWindowChatId: string | null;
  activeSubAgentTab: string | null;
  traceLogsLength: number;
  isThinking: boolean;
  liveState: string;
  chatHistoryStatus: ChatHistoryStatus;
  activeChatDetailStatus: ChatHistoryStatus;
  activeChatSummaryOnly?: boolean;
}

export interface ConversationSurfaceState {
  selectedConversationHistoryStatus: ChatHistoryStatus;
  isConversationLoading: boolean;
  conversationLoadingLabel: string;
  suppressEmptyHome: boolean;
  isNewChatSurface: boolean;
}

/**
 * Resolves whether the conversation pane should show the New Chat home layout,
 * keep the composer anchored while showing a loading skeleton in the feed, or
 * show an unavailable-conversation notice without reverting to New Chat.
 */
export function resolveConversationSurfaceState({
  activeView,
  activeChatId,
  requestedWindowChatId,
  activeSubAgentTab,
  traceLogsLength,
  isThinking,
  liveState,
  chatHistoryStatus,
  activeChatDetailStatus,
  activeChatSummaryOnly = false,
}: ConversationSurfaceStateInput): ConversationSurfaceState {
  const isOpeningRequestedChat = Boolean(requestedWindowChatId && !activeChatId);
  const selectedConversationHistoryStatus: ChatHistoryStatus =
    activeChatId && !activeSubAgentTab && traceLogsLength === 0 && (
      activeChatDetailStatus === 'loading' || (!isThinking && activeChatDetailStatus === 'unavailable')
    )
      ? activeChatDetailStatus
      : 'ready';
  const isSummaryAwaitingHydration = Boolean(
    activeChatId &&
    !activeSubAgentTab &&
    traceLogsLength === 0 &&
    activeChatSummaryOnly &&
    activeChatDetailStatus !== 'unavailable'
  );
  const isConversationLoading =
    selectedConversationHistoryStatus === 'loading' ||
    isSummaryAwaitingHydration ||
    (isOpeningRequestedChat && chatHistoryStatus === 'loading');
  const conversationLoadingLabel = isOpeningRequestedChat && chatHistoryStatus === 'loading'
    ? 'Loading saved chats…'
    : 'Loading conversation…';
  const suppressEmptyHome =
    selectedConversationHistoryStatus !== 'ready' ||
    isSummaryAwaitingHydration ||
    isOpeningRequestedChat;
  const isNewChatSurface =
    activeView === 'chat' &&
    !activeChatId &&
    !requestedWindowChatId &&
    traceLogsLength === 0 &&
    liveState === 'idle';

  return {
    selectedConversationHistoryStatus,
    isConversationLoading,
    conversationLoadingLabel,
    suppressEmptyHome,
    isNewChatSurface,
  };
}
