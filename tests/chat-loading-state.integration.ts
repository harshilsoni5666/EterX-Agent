import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resolveConversationSurfaceState } from '../src/lib/chat-loading-state';
import { ChatFeedLoadingSkeleton } from '../src/components/chat/chat-feed-skeleton';

const rootDir = process.cwd();

// 1. Fresh New Chat keeps home surface even during background chat list restore
{
  const state = resolveConversationSurfaceState({
    activeView: 'chat',
    activeChatId: null,
    requestedWindowChatId: null,
    activeSubAgentTab: null,
    traceLogsLength: 0,
    isThinking: false,
    liveState: 'idle',
    chatHistoryStatus: 'loading',
    activeChatDetailStatus: 'ready',
  });
  assert.equal(state.isNewChatSurface, true);
  assert.equal(state.isConversationLoading, false);
  assert.equal(state.suppressEmptyHome, false);
  assert.equal(state.selectedConversationHistoryStatus, 'ready');
}

// 2. Opening a hydrating conversation exits New Chat and activates feed skeleton
{
  const state = resolveConversationSurfaceState({
    activeView: 'chat',
    activeChatId: 'chat-123',
    requestedWindowChatId: null,
    activeSubAgentTab: null,
    traceLogsLength: 0,
    isThinking: false,
    liveState: 'idle',
    chatHistoryStatus: 'ready',
    activeChatDetailStatus: 'loading',
    activeChatSummaryOnly: true,
  });
  assert.equal(state.isNewChatSurface, false);
  assert.equal(state.isConversationLoading, true);
  assert.equal(state.suppressEmptyHome, true);
  assert.equal(state.selectedConversationHistoryStatus, 'loading');
  assert.equal(state.conversationLoadingLabel, 'Loading conversation…');
}

// 3. Running summary-only conversation still awaiting hydration keeps skeleton until traces arrive
{
  const state = resolveConversationSurfaceState({
    activeView: 'chat',
    activeChatId: 'chat-running',
    requestedWindowChatId: null,
    activeSubAgentTab: null,
    traceLogsLength: 0,
    isThinking: true,
    liveState: 'idle',
    chatHistoryStatus: 'ready',
    activeChatDetailStatus: 'loading',
    activeChatSummaryOnly: true,
  });
  assert.equal(state.isConversationLoading, true);
  assert.equal(state.suppressEmptyHome, true);
  assert.equal(state.selectedConversationHistoryStatus, 'loading');
}

// 4. Summary-only chat awaiting initial hydration stays out of New Chat before detail status catches up
{
  const state = resolveConversationSurfaceState({
    activeView: 'chat',
    activeChatId: 'chat-summary',
    requestedWindowChatId: null,
    activeSubAgentTab: null,
    traceLogsLength: 0,
    isThinking: false,
    liveState: 'idle',
    chatHistoryStatus: 'ready',
    activeChatDetailStatus: 'ready',
    activeChatSummaryOnly: true,
  });
  assert.equal(state.isConversationLoading, true);
  assert.equal(state.suppressEmptyHome, true);
}

// 5. Failed conversation load clears skeleton and keeps composer anchored below unavailable notice
{
  const state = resolveConversationSurfaceState({
    activeView: 'chat',
    activeChatId: 'chat-failed',
    requestedWindowChatId: null,
    activeSubAgentTab: null,
    traceLogsLength: 0,
    isThinking: false,
    liveState: 'idle',
    chatHistoryStatus: 'ready',
    activeChatDetailStatus: 'unavailable',
    activeChatSummaryOnly: true,
  });
  assert.equal(state.isConversationLoading, false);
  assert.equal(state.suppressEmptyHome, true);
  assert.equal(state.selectedConversationHistoryStatus, 'unavailable');
}

// 6. Dedicated chat window waiting on initial store restore shows loading skeleton instead of New Chat
{
  const loadingWindow = resolveConversationSurfaceState({
    activeView: 'chat',
    activeChatId: null,
    requestedWindowChatId: 'chat-window-1',
    activeSubAgentTab: null,
    traceLogsLength: 0,
    isThinking: false,
    liveState: 'idle',
    chatHistoryStatus: 'loading',
    activeChatDetailStatus: 'ready',
  });
  assert.equal(loadingWindow.isNewChatSurface, false);
  assert.equal(loadingWindow.isConversationLoading, true);
  assert.equal(loadingWindow.suppressEmptyHome, true);
  assert.equal(loadingWindow.conversationLoadingLabel, 'Loading saved chats…');

  const missingWindow = resolveConversationSurfaceState({
    activeView: 'chat',
    activeChatId: null,
    requestedWindowChatId: 'chat-window-1',
    activeSubAgentTab: null,
    traceLogsLength: 0,
    isThinking: false,
    liveState: 'idle',
    chatHistoryStatus: 'ready',
    activeChatDetailStatus: 'ready',
  });
  assert.equal(missingWindow.isConversationLoading, false);
  assert.equal(missingWindow.suppressEmptyHome, true);
}

// 7. Loaded conversation and sub-agent tabs disable conversation skeleton
{
  const loaded = resolveConversationSurfaceState({
    activeView: 'chat',
    activeChatId: 'chat-ready',
    requestedWindowChatId: null,
    activeSubAgentTab: null,
    traceLogsLength: 4,
    isThinking: false,
    liveState: 'idle',
    chatHistoryStatus: 'ready',
    activeChatDetailStatus: 'loading',
    activeChatSummaryOnly: false,
  });
  assert.equal(loaded.isConversationLoading, false);
  assert.equal(loaded.suppressEmptyHome, false);
  assert.equal(loaded.selectedConversationHistoryStatus, 'ready');

  const subAgent = resolveConversationSurfaceState({
    activeView: 'chat',
    activeChatId: 'chat-ready',
    requestedWindowChatId: null,
    activeSubAgentTab: 'worker-1',
    traceLogsLength: 0,
    isThinking: false,
    liveState: 'idle',
    chatHistoryStatus: 'ready',
    activeChatDetailStatus: 'loading',
    activeChatSummaryOnly: true,
  });
  assert.equal(subAgent.isConversationLoading, false);
  assert.equal(subAgent.suppressEmptyHome, false);
}

// 8. Skeleton markup, CSS theme/motion support, and component wiring
{
  const defaultMarkup = renderToStaticMarkup(React.createElement(ChatFeedLoadingSkeleton));
  assert.ok(defaultMarkup.includes('role="status"'));
  assert.ok(defaultMarkup.includes('aria-busy="true"'));
  assert.ok(defaultMarkup.includes('Loading conversation…'));
  assert.ok(defaultMarkup.includes('eterx-chat-skeleton'));
  assert.ok(defaultMarkup.includes('eterx-chat-skeleton-bubble'));
  assert.ok(defaultMarkup.includes('eterx-chat-skeleton-line'));

  const compressedMarkup = renderToStaticMarkup(
    React.createElement(ChatFeedLoadingSkeleton, { isCompressed: true, label: 'Loading saved chats…' }),
  );
  assert.ok(compressedMarkup.includes('max-w-[460px]'));
  assert.ok(compressedMarkup.includes('Loading saved chats…'));

  const cssContent = fs.readFileSync(path.join(rootDir, 'src/app/chat-content.css'), 'utf8');
  assert.ok(cssContent.includes(':root[data-theme="light"] .eterx-chat-feed'));
  assert.ok(cssContent.includes('@keyframes eterx-chat-skeleton-sweep'));
  assert.ok(cssContent.includes('prefers-reduced-motion: reduce'));

  const chatFeedContent = fs.readFileSync(path.join(rootDir, 'src/components/chat/chat-feed.tsx'), 'utf8');
  assert.ok(chatFeedContent.includes('ChatFeedLoadingSkeleton'));
  assert.ok(chatFeedContent.includes('showConversationSkeleton'));

  const chatInputContent = fs.readFileSync(path.join(rootDir, 'src/components/layout/chat-input.tsx'), 'utf8');
  assert.ok(chatInputContent.includes('suppressEmptyHome'));

  const sideChatContent = fs.readFileSync(path.join(rootDir, 'src/components/chat/workspace-side-chat.tsx'), 'utf8');
  assert.ok(sideChatContent.includes('isConversationLoading={historyLoading}'));
}

console.log('chat-loading-state integration checks passed.');
