import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { createPortal } from 'react-dom';
import { Copy, GitFork, RefreshCw, RotateCcw, ChevronDown, FileText, Check, Clock, MessageSquarePlus, Activity, Minimize2, Info, ArrowRight, ArrowLeftRight, CornerUpRight } from 'lucide-react';
import { rewindMessageKey } from '../../lib/chat-rewind';
import { InlineRunNotice } from './inline-run-notice';
import { ChatFeedLoadingSkeleton } from './chat-feed-skeleton';
import { UserMessageText } from './user-message-text';
import { AssistantSelectionToolbar } from './assistant-selection-toolbar';
import { addCitation, nextCitationId } from '../../lib/citations-store';
import {
  clearCitationFlash,
  flashCitationRange,
  resolveAssistantCitationRange,
  type AssistantTextSelector,
} from '../../lib/chat-citations/text-selection';
import type { SerializedAssistantQuote } from '../../lib/chat-citations/citation-format';
import { ChatFindBar } from './chat-find-bar';
import {
  applyCssHighlights,
  clearCssHighlights,
  collectThreadFindRanges,
  createThreadFindIndex,
  revealFolded,
  type ThreadFindRange,
} from '../../lib/chat-find/find-highlights';
import { stepThreadFindIndex } from '../../lib/chat-find/find-state';
import { openChatImage } from './image-gallery';
import { ChatMediaContext, ChatMediaOwnerContext, ChatMediaItem, findChatMedia } from './chat-media';
import { dispatchChatPreview } from './chat-preview';
import { PASTED_TEXT_MIME } from '../../lib/pasted-text';
import { openLocalFilePath } from './local-file-link';
import { ThinkingProcess, ProfessionalThought, ShowThinkingInContainerContext } from '../chat/thought-sequence';
import { getTextPlaybackId, TextPlaybackScope } from './use-paced-text';
import { AskUserPrompt } from '../chat/ask-user-prompt';
import { getAskUserResponseKey, getAskUserStatus, isAskUserPrompt, isPendingAskUser, type AskUserStatus } from '../../lib/ask-user';
import { readFocusTrace, type FocusQuestionTarget } from '../../lib/chat-focus';
import { useLiveChat, type LiveChatLedger } from '../../lib/live-chat-ledger';
import type { LiveFeedFrame } from '../../lib/live-feed-frame';
import { Tooltip } from '../ui/tooltip';
import { useWorkspacePaneVisible } from '../ui/workspace-pane-visibility';
import { ActivityShimmer } from '../ui/shimmer';
import { hasAgentFaceAudience, notifyAgentFaceTraceLog } from './agent-face-controller';
import ReactMarkdown from 'react-markdown';
import { markdownComponents, normalizeMarkdownForRendering, remarkPlugins, rehypePlugins } from './markdown-renderer';
import { LocalFileLinkChip, LocalFileWorkspaceContext, LocalFilePathsContext, decodeLocalFileHref } from './local-file-link';
import { collectWorkspaceTouches, isWorkspaceTouchTrace } from '../../lib/workspace-paths';
import { useTraceSelection } from '../../lib/use-trace-selection';
import { areLikelySameFeedActionLifecycle, ensureStableFeedPresentationIds, getAnswerFailureStatus, getFeedActionLifecycleCandidateKeys, getFeedActionSingletonIdentity, hasSettledFeedAnswer, haveConflictingFeedActionInvocations, isFeedTraceExplicitlySettled, isFeedTraceOpen, isFeedTurnBoundary, isSettledAnswerTrace, isTerminalWorkTrace, isTurnWorkActive, mergeUserTurnBoundaries, orderFeedTimelineLogs, reconcileTerminalRunNotices, recoverMissingUserTurnBoundaries, settleFeedTraceLifecycles, shouldRenderContextCompactionEvent } from '../../lib/chat-feed-lifecycle';
import { shouldRenderThoughtStream } from '../../lib/thought-stream-lifecycle';
import { isLiveUserVisibleTrace } from '../../lib/agent/trace-visibility';
import { isAnswerTextSnapshot } from '../../lib/streaming-lifecycle';
import { appStorage, appStorageReady, FOLDER_STORAGE_READY_EVENT } from '../../lib/client-storage';
import { buildFilePreviewUrl } from '../../lib/path-utils';
import { isDocumentPreviewFile } from '../../lib/document-preview-types';
import { normalizeLifecycleTimestamp, useLifecycleElapsedMs } from './lifecycle-clock';
import { isSteeredUserMessage, projectSteeringDelivery, sameUserAdmission, userAdmissionKey } from '../../lib/steering-delivery';
import { visibleUserRequest } from '../../lib/chat-user-payload';
import { formatUnknownError } from '../../lib/agent/error-format';
import { mergeFeedTracePayload } from '../../lib/chat-feed-lifecycle';
import { FilePanelOwner } from '../../contexts/FilePanelContext';
import { TurnChangesCard } from './turn-changes';
import { mediaGenerationKind } from '../../lib/media-generation-activity';
import { reconcileModelUsageLogs, summarizeModelUsage } from '../../lib/model-usage';
import { projectChatModelHandoffs, type ChatModelHandoff } from '../../lib/chat-model-handoff';
import { mergeContextCompactionSnapshot } from '../../lib/context-usage-snapshot';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';
import { useActivityScrollHandoff } from './use-activity-scroll-handoff';
import { ModelProviderIconAsset } from '../ui/provider-icon';
import { useBottomFollow } from './use-bottom-follow';
import { useLiveFeedFlow } from './use-live-feed-flow';
import { formatModelName } from '../../lib/agent/model-presentation';
import { subscriptionModelLabel } from '../../lib/subscription-models-client';
import type { SubscriptionProvider } from '../../lib/native-provider-contract';
import { resolveStartupPromptGroupIndex, resolveTurnSubscriptionProvider } from '../../lib/subscription-pending';

export interface FocusedQuestion extends FocusQuestionTarget {
  ledger: LiveChatLedger;
  onAnswer: (timestamp: number, answer: string | null) => void;
  onHide: (restoreFocus?: boolean) => void;
}

export interface ChatFeedHandle {
  scrollToLatest: () => void;
}

interface ChatFeedProps {
  ref?: React.Ref<ChatFeedHandle>;
  workspaceOwner?: string;
  scrollContainerId?: string;
  media?: ChatMediaItem[];
  workspacePath?: string | null;
  traceLogs: any[];
  liveFrame?: LiveFeedFrame;
  arrivingComposerRunId?: string;
  arrivingFollowUpId?: string;
  chatId: string | null;
  isThinking: boolean;
  setSidebarOpen: (o: boolean) => void;
  sidebarOpen: boolean;
  onScrollPositionChange: (container: HTMLDivElement) => void;
  getInitialScrollPosition?: () => number | 'bottom';
  isCompressed?: boolean;
  onOpenAgentTeam?: (agentName?: string) => void;
  subAgentAssetIndexes?: Record<string, number>;
  isFeedActivityPaused?: boolean;
  onAnswerAskUser?: (timestamp: number, answer: string | null, responseKey?: string) => void;
  focusedQuestion?: FocusedQuestion;
  onEditUserMessage?: (text: string) => void;
  onRewind?: (messageKey: string) => void;
  rewindDisabled?: boolean;
  onForkFromAnswer?: (answerKey: string) => void;
  forkDisabled?: boolean;
  forkedFrom?: { chatId: string; title: string } | null;
  onOpenChat?: (chatId: string) => void;
  isSubAgentTab?: boolean;
  liveState?: string;
  isConversationLoading?: boolean;
  conversationLoadingLabel?: string;
  modelSelection?: string;
}

import { safeCopyTextToClipboard } from '../ui/copy-button';

const copyTextToClipboard = async (text: string) => {
  return await safeCopyTextToClipboard(text);
};

const NakedCopyButton = React.memo(({ content }: { content: string }) => {
  const [copied, setCopied] = useState(false);
  const handle = async (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    const didCopy = await copyTextToClipboard(content);
    if (didCopy) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };
  return (
    <Tooltip text={copied ? "Copied!" : "Copy"}>
      <button type="button" onClick={handle} className="rounded-[8px] p-[6px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--muted)] hover:text-[var(--foreground)]">
        <span className="sr-only">{copied ? 'Copied' : 'Copy answer'}</span>
        {copied ? <Check className="w-[15px] h-[15px] text-white" /> : <Copy className="w-[15px] h-[15px]" />}
      </button>
    </Tooltip>
  );
});

/** Copy button that shows a checkmark for 2s after clicking */
const CopyButton = ({ text }: { text: string }) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const copy = async () => {
    const didCopy = await copyTextToClipboard(text);
    if (!didCopy) return;
    clearTimeout(timerRef.current);
    setCopied(true);
    timerRef.current = setTimeout(() => setCopied(false), 2000);
  };
  useEffect(() => () => clearTimeout(timerRef.current), []);
  return (
    <button type="button" onClick={copy} className="rounded-[8px] p-1.5 text-[var(--muted-foreground)] transition-colors hover:bg-[var(--muted)] hover:text-[var(--foreground)]">
      <AnimatePresence mode="wait">
        {copied
          ? <motion.div key="check" initial={{ scale: 0.7 }} animate={{ scale: 1 }} exit={{ scale: 0.7 }}><Check className="w-3.5 h-3.5 text-emerald-500" /></motion.div>
          : <motion.div key="copy" initial={{ scale: 0.7 }} animate={{ scale: 1 }} exit={{ scale: 0.7 }}><Copy className="w-3.5 h-3.5" /></motion.div>
        }
      </AnimatePresence>
    </button>
  );
};

const EditMessageIcon = ({ className = '' }: { className?: string }) => (
  <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden="true">
    <path
      d="M5 18.7 6.05 14.8 15.7 5.15a2.1 2.1 0 0 1 2.98 0l.17.17a2.1 2.1 0 0 1 0 2.98L9.2 17.95 5 18.7Z"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path d="M14.2 6.65 17.35 9.8" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
  </svg>
);

const UserMessageActionButton = ({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  children: React.ReactNode;
}) => {
  return (
    <button
      type="button"
      onClick={(event) => {
        onClick(event);
      }}
      aria-label={label}
      disabled={disabled}
      className="eterx-user-message-action-button relative isolate grid h-6 w-6 place-items-center rounded-full text-[#736E67] outline-hidden focus-visible:ring-2 focus-visible:ring-white/18"
    >
      <span className="pointer-events-none relative z-10 grid h-6 w-6 place-items-center rounded-full">
        {children}
      </span>
    </button>
  );
};

const formatShortTime = (timestamp: number | string | undefined | null): string => {
  if (!timestamp) return '';
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  // Normalize seconds → milliseconds
  const ms = ts < 10_000_000_000 ? ts * 1000 : ts;
  try {
    const d = new Date(ms);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return '';
  }
};

const formatProviderTokenCount = (tokens: number): string => {
  if (!Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return String(Math.round(tokens));
};

const UserMessageActions = React.memo(({ text, onEdit, timestamp, messageKey, onRewind, rewindDisabled }: {
  text: string; onEdit?: (text: string) => void; timestamp?: number | string | null;
  messageKey?: string; onRewind?: ChatFeedProps['onRewind']; rewindDisabled?: boolean;
}) => {
  const [copied, setCopied] = useState(false);
  const handleCopy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    const didCopy = await copyTextToClipboard(text);
    if (didCopy) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const timeLabel = formatShortTime(timestamp);

  return (
    <div className="eterx-user-message-actions absolute bottom-0 right-1 flex w-max items-center justify-end gap-0.5 opacity-0 pointer-events-none transition-opacity duration-100 group-hover/user:opacity-100 group-hover/user:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto">
      {timeLabel && (
        <span className="eterx-chat-message-time eterx-professional-number mr-1 text-[11px] font-[550] leading-none tracking-[-0.015em] text-[#736E67] select-none whitespace-nowrap">
          {timeLabel}
        </span>
      )}
      {text && <UserMessageActionButton label={copied ? "Copied" : "Copy message"} onClick={handleCopy}>
        {copied ? <Check className="h-4 w-4 text-white" strokeWidth={2.15} /> : <Copy className="h-4 w-4" strokeWidth={2.15} />}
      </UserMessageActionButton>}
      {text && onEdit && (
        <UserMessageActionButton
          label="Edit message"
          onClick={(event) => {
            event.stopPropagation();
            onEdit(text);
          }}
        >
          <EditMessageIcon className="h-4 w-4" />
        </UserMessageActionButton>
      )}
      {onRewind && messageKey && (
        <Tooltip showOnFocus side="top" text={rewindDisabled ? 'Wait for this chat to finish' : 'Edit from here'}>
          <UserMessageActionButton label="Edit from here" disabled={rewindDisabled} onClick={event => {
            event.stopPropagation();
            onRewind(messageKey);
          }}>
            <RotateCcw className="h-4 w-4" strokeWidth={2.1} aria-hidden="true" />
          </UserMessageActionButton>
        </Tooltip>
      )}
    </div>
  );
});

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
const liveMotionStyles = `
  @keyframes blink { 0%,100%{opacity:0.7} 50%{opacity:0} }
  @keyframes wi-spin { 0%{transform:rotate(0deg)} 100%{transform:rotate(360deg)} }
  @keyframes wi-breathe { 0%,100%{opacity:.6;filter:brightness(.85)} 50%{opacity:1;filter:brightness(1.25)} }
  @keyframes eterx-live-dot {
    0%, 76%, 100% { transform: translateY(0) scale(.92); opacity: .36; box-shadow: 0 0 0 rgba(190,190,186,0); }
    38% { transform: translateY(-2px) scale(1.08); opacity: .95; box-shadow: 0 0 9px rgba(190,190,186,.34); }
  }
  .eterx-live-dot { animation: eterx-live-dot 1.45s ease-in-out infinite; }
  @keyframes eterx-turns-wave {
    0%,100% { opacity: 0.35; transform: scaleX(1); }
    50% { opacity: 1; transform: scaleX(1.22); }
  }
  .eterx-turns-wave { animation: eterx-turns-wave 1.4s ease-in-out infinite; }
  @media (prefers-reduced-motion: reduce) {
    .eterx-live-dot, .eterx-turns-wave { animation: none; opacity: .62; transform: none; }
  }
`;

const chatFeedSurfaceStyles = `
  .eterx-chat-feed {
    --eterx-chat-feed-bg: var(--background);
    background: var(--eterx-chat-feed-bg);
  }
  :root[data-theme="light"] .eterx-chat-feed {
    --eterx-chat-feed-bg: #FFFFFF;
    color: #252A31;
  }
  :root[data-theme="dark"] .eterx-chat-feed {
    color: #E3E3E3;
  }
  .eterx-chat-feed-scroll,
  .eterx-chat-feed-content {
    background: var(--eterx-chat-feed-bg);
  }
  .eterx-chat-feed[data-compressed="false"] .eterx-chat-feed-content {
    width: 100%;
    max-width: var(--eterx-reference-composer-max) !important;
  }
  .eterx-chat-feed[data-agent-builder="true"] .eterx-thinking-process-stack {
    gap: 10px;
  }
  .eterx-chat-feed .eterx-professional-thought {
    will-change: auto;
    transform: none;
  }
  .eterx-chat-feed .eterx-professional-thought.eterx-reveal-active {
    will-change: opacity;
  }
  .eterx-chat-feed-empty {
    --eterx-chat-feed-bg: transparent;
    background: transparent;
  }
  .eterx-chat-feed-empty .eterx-chat-feed-scroll,
  .eterx-chat-feed-empty .eterx-chat-feed-content {
    background: transparent;
  }
  .eterx-proxy-status-divider {
    display: flex;
    align-items: center;
    gap: 16px;
    color: rgba(213, 211, 206, 0.58);
  }
  .eterx-proxy-status-divider-line {
    height: 1px;
    flex: 1 1 0%;
    min-width: 24px;
    background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.13));
  }
  .eterx-proxy-status-divider-line:last-child {
    background: linear-gradient(90deg, rgba(255, 255, 255, 0.13), transparent);
  }
  .eterx-proxy-status-divider-label {
    display: inline-flex;
    max-width: min(72%, 540px);
    align-items: center;
    justify-content: center;
    text-align: center;
    font-size: 12px;
    font-weight: 400;
    line-height: 1.45;
    letter-spacing: 0.01em;
  }
  .eterx-proxy-intervention-level {
    font-weight: 500;
  }
  .eterx-proxy-intervention-level-high {
    color: #c99a72;
  }
  .eterx-proxy-intervention-level-normal {
    color: #9aa9b7;
  }
  .eterx-proxy-intervention-level-minimal {
    color: #9eae9d;
  }
  :root[data-theme="light"] .eterx-proxy-status-divider {
    color: rgba(75, 82, 91, 0.68);
  }
  :root[data-theme="light"] .eterx-proxy-status-divider-label {
    color: rgba(75, 82, 91, 0.76);
    font-weight: 400;
  }
  :root[data-theme="light"] .eterx-proxy-intervention-level-high {
    color: #a56f3f;
  }
  :root[data-theme="light"] .eterx-proxy-intervention-level-normal {
    color: #5f7182;
  }
  :root[data-theme="light"] .eterx-proxy-intervention-level-minimal {
    color: #5f785f;
  }
  :root[data-theme="light"] .eterx-proxy-status-divider-line {
    background: linear-gradient(90deg, transparent, rgba(75, 82, 91, 0.22));
  }
  :root[data-theme="light"] .eterx-proxy-status-divider-line:last-child {
    background: linear-gradient(90deg, rgba(75, 82, 91, 0.22), transparent);
  }
  .eterx-chat-turns-nav {
    --turn-nav-muted: #858582;
    --turn-nav-active: #c4c2bd;
    width: 30px;
    gap: 3px;
    max-height: calc(100% - 32px);
  }
  :root[data-theme="light"] .eterx-chat-turns-nav {
    --turn-nav-muted: #858c94;
    --turn-nav-active: #46515d;
  }
  .eterx-chat-turns-list {
    position: relative;
    min-height: 0;
    width: 30px;
    padding: 11px 0;
    scroll-padding-block: 12px;
    scrollbar-width: none;
    --turn-fade-top: 0px;
    --turn-fade-bottom: 0px;
    mask-image: linear-gradient(to bottom, transparent, #000 var(--turn-fade-top), #000 calc(100% - var(--turn-fade-bottom)), transparent);
    -webkit-mask-image: linear-gradient(to bottom, transparent, #000 var(--turn-fade-top), #000 calc(100% - var(--turn-fade-bottom)), transparent);
  }
  .eterx-chat-turns-list::-webkit-scrollbar { display: none; }
  .eterx-chat-turns-list[data-overflow-top="true"] { --turn-fade-top: 18px; }
  .eterx-chat-turns-list[data-overflow-bottom="true"] { --turn-fade-bottom: 18px; }
  :root[data-theme] .eterx-chat-turns-nav .eterx-chat-turn-marker {
    width: 30px;
    height: 20px;
    min-height: 20px;
    padding: 0;
    justify-content: center;
    background: transparent !important;
    border-radius: 8px;
  }
  :root[data-theme] .eterx-chat-turns-nav .eterx-chat-turns-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--turn-nav-muted);
    opacity: 0.68;
    transition: transform 160ms ease-out, opacity 160ms ease-out, background-color 160ms ease-out;
  }
  :root[data-theme] .eterx-chat-turns-nav .eterx-chat-turn-marker:is(:hover, :focus-visible) .eterx-chat-turns-dot {
    transform: scale(1.35);
    opacity: 0.9;
  }
  :root[data-theme] .eterx-chat-turns-nav .eterx-chat-turn-marker[aria-current="step"] .eterx-chat-turns-dot {
    transform: scale(1.6);
    background: var(--turn-nav-active);
    opacity: 1;
  }
  .eterx-chat-turns-edge {
    display: grid;
    place-items: center;
    flex-shrink: 0;
    width: 30px;
    height: 26px;
    padding: 0;
    border: 0;
    border-radius: 9px;
    color: var(--turn-nav-muted);
    background: transparent;
    opacity: 0.76;
    transition: color 160ms ease-out, background-color 160ms ease-out, opacity 160ms ease-out;
  }
  .eterx-chat-turns-edge:not(:disabled):hover {
    color: var(--foreground);
    background: var(--muted);
    opacity: 1;
  }
  .eterx-chat-turns-edge:focus-visible {
    outline: 2px solid var(--muted-foreground);
    outline-offset: -2px;
  }
  .eterx-chat-turns-edge:disabled { opacity: 0.24; cursor: default; }
  :root[data-theme] .eterx-chat-turn-preview .eterx-chat-turns-popover {
    min-height: 0;
    max-height: 160px;
    padding: 12px 14px;
    border-radius: 12px;
    background: #242423 !important;
    border-color: #363635 !important;
    box-shadow: 0 8px 24px #00000024 !important;
    backdrop-filter: none !important;
  }
  :root[data-theme="light"] .eterx-chat-turn-preview .eterx-chat-turns-popover {
    background: #ffffff !important;
    border-color: #e5e5e5 !important;
  }
  :root[data-theme] .eterx-chat-turn-preview .eterx-chat-turns-usertext {
    -webkit-line-clamp: 1 !important;
    font-size: 12px;
    line-height: 18px;
  }
  :root[data-theme] .eterx-chat-turn-preview .eterx-chat-turns-assistanttext {
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
    margin-top: 5px;
    padding-top: 0;
    border: 0;
    font-size: 12px;
    line-height: 19px;
    color: #a7a7a4 !important;
    overflow-wrap: anywhere;
  }
  :root[data-theme="light"] .eterx-chat-turn-preview .eterx-chat-turns-assistanttext {
    color: #686868 !important;
  }
  :root[data-theme] .eterx-chat-turn-preview .eterx-chat-turns-attachment {
    align-self: flex-start;
    margin-top: 6px;
    padding: 0;
    border: 0;
    background: transparent !important;
  }
  @media (prefers-reduced-motion: reduce) {
    :root[data-theme] .eterx-chat-turns-nav .eterx-chat-turns-dot,
    .eterx-chat-turns-edge {
      transition: none;
    }
  }

  .eterx-user-message-action-fade {
    filter: none;
    background:
      linear-gradient(90deg, rgba(32, 32, 31, 0) 0%, rgba(32, 32, 31, 0.54) 58%, #20201F 100%),
      linear-gradient(180deg, rgba(32, 32, 31, 0) 0%, rgba(32, 32, 31, 0.46) 64%, #20201F 100%);
  }
  :root[data-theme="light"] .eterx-user-message-action-fade {
    background:
      linear-gradient(90deg, rgba(247, 250, 253, 0) 0%, rgba(247, 250, 253, 0.70) 58%, #F7FAFD 100%),
      linear-gradient(180deg, rgba(247, 250, 253, 0) 0%, rgba(247, 250, 253, 0.64) 64%, #F7FAFD 100%);
  }
  @media (hover: none), (pointer: coarse) {
    .eterx-user-message-actions {
      opacity: 1;
      pointer-events: auto;
    }
  }
  @media (max-width: 640px) {
    .eterx-chat-turns-nav { display: none; }
  }
`;

const WORKFLOW_COUNT_TYPES = new Set([
  'command',
  'tool_call',
  'exploration',
  'file_edit',
  'communication',
  'sub_agent_spawn',
  'progress',
  'browser',
  'task_plan',
]);
const HIDDEN_HELPER_TYPES = new Set(['answer', 'ask_user', 'file_preview', 'console_output', 'html_preview']);
const NARRATIVE_TRACE_TYPES = new Set(['thought_stream', 'work_note', 'autonomy_proxy_status']);
const getFeedNarrativeOwner = (log: any): string => {
  const explicitIdentity = String(log?.subAgentChatId || log?.subAgentId || log?.subAgent || '').trim();
  if (explicitIdentity && !/^(?:main|main agent|assistant|eterx|eterx agent|root)$/i.test(explicitIdentity)) {
    return `sub:${ explicitIdentity }`;
  }
  const type = String(log?.type || '').trim().toLowerCase();
  const explicitlyChild = log?.isSubAgent === true ||
    Boolean(log?.terminalTask) ||
    String(log?.agentRole || '').trim().toLowerCase() === 'sub_agent' ||
    /^sub_agent_|^inter_agent_/.test(type);
  const agentName = String(log?.agentName || '').trim();
  return explicitlyChild && agentName ? `sub:${ agentName }` : 'main';
};
const RENDERABLE_TIMELINE_TYPES = new Set([
  'thought_stream',
  'work_note',
  'command',
  'tool_call',
  'exploration',
  'file_edit',
  'progress',
  'browser',
  'communication',
  'steering_received',
  'autonomy_proxy_status',
  'sub_agent_spawn',
  'sub_agent_answer',
  'sub_agent_result',
  'sub_agent_action',
  'sub_agent_complete',
  'sub_agent_error',
  'sub_agent_pause',
  'sub_agent_resume',
  'sub_agent_close',
  'inter_agent_comm',
  'inter_agent_message',
  'file_preview',
  'console_output',
  'ask_user',
  'tool_result_preview',
  'context_compaction',
  'status',
  'run_status',
  'agent_status',
  'error',
  'done',
  'task_plan',
]);
const MAX_TURN_NAV_ITEMS = 80;
const AGENT_BUILDER_INTERNAL_REQUEST_PATTERN = /^\[AGENT BUILDER REQUEST\]\s*\r?\nTarget agent ID:[^\r\n]*\r?\n\s*\r?\n\[USER REQUEST\]\s*\r?\n?([\s\S]*)$/i;

function normalizeTraceText(value: any) {
  return String(value || '')
    .replace(/<\/?thought>/gi, '')
    .replace(/^[\s*_`~]+|[\s*_`~]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const getVisibleUserBoundaryText = (log: any): string => {
  const text = [log?.text, log?.prompt, log?.task, log?.message]
    .map(value => String(value || '').trim())
    .find(Boolean);
  if (text) return visibleUserRequest(text);
  return log?.attachments?.length ? '' : 'Request';
};

const isHiddenRecoveredUserBoundary = (log: any): boolean => Boolean(
  log?.type === 'user_action' &&
  log?._recoveredBoundary === true &&
  log?._hiddenRecoveredBoundary === true &&
  !log?.attachments?.length
);

const isProviderBootstrapTrace = (log: any): boolean => {
  if (!log) return false;
  if (
    log._connection === true ||
    String(log.noteId || '').trim() === 'eterx-agent-connection'
  ) return true;
  const type = String(log.type || '').trim().toLowerCase();
  if (!['work_note', 'progress', 'status'].includes(type)) return false;
  // Older persisted chats predate the explicit connection marker. Their
  // provider bootstrap was saved as a tiny narration line such as
  // "OpenRouter is starting". Match only that complete infrastructure phrase
  // so normal model prose containing the words "is starting" stays visible.
  const text = String(log.text || log.secondary || '').replace(/\s+/g, ' ').trim();
  return /^[\p{L}\p{N}][\p{L}\p{N} ._+\-/:()]{0,70}\s+is\s+(?:starting|connecting)\.?$/iu.test(text);
};

const normalizeInternalUserActionLogs = (logs: any[]) => {
  return logs.reduce<any[]>((next, log) => {
    // Provider/model connection telemetry is represented by the live Working
    // state. It is not agent narration and must never become a permanent
    // "OpenRouter is starting" (or equivalent provider-name) transcript row.
    if (isProviderBootstrapTrace(log)) return next;
    if (log?.type === 'error' || (['agent_status', 'run_status'].includes(log?.type) && log.status === 'failed')) {
      const text = formatUnknownError(log.detail || log.text || log.data, 'The run failed.');
      next.push({ ...log, text, detail: text });
      return next;
    }
    if (log?.type === 'answer' && log.internalGuidanceEnvelope === true && /\[LIVE GUIDANCE\b/i.test(String(log.text || ''))) {
      const rawText = String(log.text || '');
      const envelopePattern = /\[LIVE GUIDANCE\s+\d+(?:\s*\|\s*id=([^\]|]+))?(?:\s*\|\s*source=([^\]]+))?\]\s*([\s\S]*?)\s*\[\/LIVE GUIDANCE\]/gi;
      let match: RegExpExecArray | null;
      let ordinal = 0;
      while ((match = envelopePattern.exec(rawText)) !== null) {
        const text = String(match[3] || '').trim();
        if (!text) continue;
        const steeringId = String(match[1] || '').trim() || `recovered-${ String(log.answerId || log._traceIdx || log.timestamp || 'guidance') }-${ ordinal }`;
        next.push({
          ...log,
          type: 'steering_received',
          text,
          steeringId,
          steeringIds: [steeringId],
          source: String(match[2] || 'human').trim() || 'human',
          steeringSource: String(match[2] || 'human').trim() || 'human',
          turnId: `steering-turn-${ steeringId }`,
          timestamp: Number(log.timestamp || log.startTime || Date.now()) + ordinal,
          answerId: undefined,
          isStreaming: false,
          isLiveTyping: false,
          _recoveredGuidanceEnvelope: true,
        });
        ordinal += 1;
      }
      const remainingAnswer = rawText.replace(envelopePattern, '').trim();
      if (remainingAnswer) next.push({ ...log, text: remainingAnswer });
      return next;
    }
    if (log?.type !== 'user_action') {
      next.push(log);
      return next;
    }
    const rawText = visibleUserRequest(log.text);
    if (rawText !== String(log.text || '')) log = { ...log, text: rawText, _internalEnvelopeBoundary: true };
    const match = rawText.match(AGENT_BUILDER_INTERNAL_REQUEST_PATTERN);
    if (!match) {
      next.push(log);
      return next;
    }
    // Unwrap the internal envelope but keep the boundary. Run IDs can be
    // reused, so discarding this row merely because another visible boundary
    // shared its run hid genuine follow-up queries.
    next.push({
      ...log,
      text: String(match[1] || '').trim(),
      _internalEnvelopeBoundary: true,
    });
    return next;
  }, []);
};

const getFeedPresentationEventId = (log: any): string => {
  const preserved = String(log?._feedPresentationId || '').trim();
  if (preserved) return preserved;
  const perEvent = log?.toolCallId ?? log?.traceId ?? log?.id ?? log?._traceIdx ?? null;
  if (perEvent !== null && perEvent !== undefined && String(perEvent).trim()) return String(perEvent);
  const streamId = String(log?.streamId || '').trim();
  if (!streamId) return '';
  const timeAnchor = log?.streamStartedAt ?? log?.startTime ?? log?.timestamp ?? '';
  const actionAnchor = normalizeTraceText(
    log?.command || log?.filepath || log?.filename || log?.secondary || log?.text || '',
  );
  return `${ streamId }|${ String(timeAnchor) }|${ actionAnchor }`;
};

const mergeDuplicateFeedLog = (previous: any, incoming: any) => {
  if (previous === incoming) return previous;
  if (previous?.type === 'user_action' && incoming?.type === 'user_action') {
    return mergeUserTurnBoundaries(previous, incoming);
  }
  if (previous?.type === 'context_compaction' && incoming?.type === 'context_compaction') {
    return mergeContextCompactionSnapshot(previous, incoming);
  }
  const previousText = String(previous?.text || '');
  const incomingText = String(incoming?.text || '');
  let text = previous?.isStreaming && (isAnswerTextSnapshot(incoming) || incoming?.speechIndex != null)
    ? incomingText
    : incomingText.length >= previousText.length ? incomingText : previousText;
  const previousStart = Number(previous?.startTime || previous?.timestamp || 0);
  const incomingStart = Number(incoming?.startTime || incoming?.timestamp || 0);
  const previousEnd = Number(previous?.endTime || previous?.timestamp || 0);
  const incomingEnd = Number(incoming?.endTime || incoming?.timestamp || 0);
  const previousClosed = isFeedTraceExplicitlySettled(previous);
  const previousOpen = isFeedTraceOpen(previous);
  const incomingOpen = isFeedTraceOpen(incoming);
  const previousNarrativeId = String(previous?.noteId || previous?.thoughtId || previous?.streamId || '').trim();
  const incomingNarrativeId = String(incoming?.noteId || incoming?.thoughtId || incoming?.streamId || '').trim();
  const previousNarrativeOwner = getFeedNarrativeOwner(previous);
  const incomingNarrativeOwner = getFeedNarrativeOwner(incoming);
  const sameNarrativeStream = Boolean(
    NARRATIVE_TRACE_TYPES.has(String(previous?.type || '')) &&
    NARRATIVE_TRACE_TYPES.has(String(incoming?.type || '')) &&
    previousNarrativeId &&
    previousNarrativeId === incomingNarrativeId &&
    previousNarrativeOwner === incomingNarrativeOwner
  );
  const incomingSettledNarrative = Boolean(
    NARRATIVE_TRACE_TYPES.has(String(incoming?.type || '')) &&
    !incomingOpen
  );
  // The settled payload is authoritative for its own narrative stream, even
  // when it is a concise rewrite of a longer provisional snapshot.
  if (sameNarrativeStream && incomingSettledNarrative && incomingText) text = incomingText;
  const cancelTraceIndex = Number(previous?._cancelTraceIdx);
  const incomingTraceIndex = Number(incoming?._traceIdx);
  const resolvesCancelledWorkNote = Boolean(
    previous?._streamingCancelled === true &&
    incoming?.type === 'work_note' &&
    incoming?._streamingCancelled !== true &&
    incomingSettledNarrative &&
    sameNarrativeStream &&
    (
      !Number.isFinite(cancelTraceIndex) ||
      !Number.isFinite(incomingTraceIndex) ||
      incomingTraceIndex >= cancelTraceIndex
    )
  );
  const preserveClosedLifecycle = previousClosed && incomingOpen;
  const incomingClosesLifecycle = previousOpen && !incomingOpen && (
    incoming?.type === 'answer' ||
    ['thought_stream', 'work_note', 'autonomy_proxy_status', 'command', 'tool_call', 'exploration', 'file_edit', 'progress', 'browser', 'communication', 'console_output', 'sub_agent_action'].includes(String(incoming?.type || ''))
  );
  const previousStatus = String(previous?.status || '').trim().toLowerCase();
  const incomingStatus = String(incoming?.status || '').trim().toLowerCase();
  const settledStatus = ['running', 'working', 'pending', 'streaming', 'spawning', 'started'].includes(previousStatus)
    ? 'completed'
    : previous?.status;
  const incomingSettledStatus = ['running', 'working', 'pending', 'streaming', 'spawning', 'started'].includes(incomingStatus || previousStatus)
    ? 'completed'
    : incoming?.status || settledStatus;
  const narrativeRank = (type: any) =>
    type === 'autonomy_proxy_status' ? 3 : type === 'work_note' ? 2 : type === 'thought_stream' ? 1 : 0;
  const preferredType = narrativeRank(previous?.type) > narrativeRank(incoming?.type)
    ? previous.type
    : incoming?.type;
  const merged: Record<string, any> = {
    ...mergeFeedTracePayload(previous, incoming),
    _feedPresentationId: getFeedPresentationEventId(previous) || getFeedPresentationEventId(incoming) || undefined,
    _feedBoundaryId: previous?._feedBoundaryId || incoming?._feedBoundaryId || undefined,
    _feedBoundaryOrder: previous?._feedBoundaryOrder ?? incoming?._feedBoundaryOrder,
    _feedEventOrder: previous?._feedEventOrder ?? incoming?._feedEventOrder,
    type: preferredType,
    text,
    _originTraceIdx: previous?._originTraceIdx ?? previous?._traceIdx ?? incoming?._originTraceIdx ?? incoming?._traceIdx,
    _traceIdx: previous?._traceIdx ?? incoming?._traceIdx,
    _pollIdx: incoming?._pollIdx ?? incoming?._traceIdx ?? previous?._pollIdx ?? previous?._traceIdx,
    startTime: previousStart > 0 && incomingStart > 0
      ? Math.min(previousStart, incomingStart)
      : previousStart || incomingStart || undefined,
    endTime: (preserveClosedLifecycle ? previousEnd || incomingEnd : Math.max(previousEnd, incomingEnd)) || undefined,
    ...(incomingClosesLifecycle
      ? {
        isStreaming: false,
        isLiveTyping: false,
        isLive: false,
        isDelta: false,
        streamState: 'closed',
        status: incomingSettledStatus,
      }
      : {}),
    ...(preserveClosedLifecycle
      ? {
        timestamp: previous?.timestamp ?? previous?.endTime ?? incoming?.timestamp,
        isStreaming: false,
        isLiveTyping: false,
        isLive: false,
        streamState: 'closed',
        status: settledStatus,
      }
      : {}),
    ...(resolvesCancelledWorkNote
      ? {
        _streamingCancelled: undefined,
        _cancelTraceIdx: undefined,
        _cancelledAt: undefined,
      }
      : {}),
    wasStreaming: Boolean(
      previous?.wasStreaming ||
      previous?.isStreaming ||
      previous?.isLiveTyping ||
      incoming?.wasStreaming ||
      incoming?.isStreaming ||
      incoming?.isLiveTyping
    ),
  };
  // Reconciliation runs when unrelated live events arrive. Preserve an
  // unchanged payload so completed subgroups can actually reuse their rows.
  const fields = Object.keys(merged);
  if (previous && fields.length === Object.keys(previous).length && fields.every(field => Object.is(previous[field], merged[field]))) return previous;
  return merged;
};

// The transport is incremental, but reconnect/catch-up frames can still be
// temporarily thinner than the frame already painted. Treat a turn's visible
// work as a monotonic presentation ledger: an existing event may be enriched
// or settled in place, but absence from one later snapshot is not a retraction.
// Explicit cancellation is reconciled upstream into a closed lifecycle, so it
// remains an update to the same row instead of requiring destructive removal.
const getLandedTurnEventKeys = (log: any): string[] => {
  if (!log || log.type === 'answer') return [];
  const normalizedType = log.type === 'tool_call' ? 'command' : String(log.type || 'event');
  const owner = getFeedNarrativeOwner(log);
  const compactionId = log.type === 'context_compaction' ? String(log.compactionId || '').trim() : '';
  if (compactionId) return [JSON.stringify(['context_compaction', owner, compactionId])];
  const turnScope = String(log?._feedBoundaryId || log?.turnId || log?.runId || 'unscoped').trim();
  const buildKeys = (candidates: Array<[string, unknown]>) => candidates
    .map(([kind, value]) => {
      const normalized = String(value ?? '').trim();
      return normalized ? `${ normalizedType }:${ owner }:${ kind }:${ normalized }` : '';
    })
    .filter(Boolean);
  // Never register a weak stream/task alias beside a real event identity.
  // Providers can reuse those transport containers for several genuine
  // actions in one turn, which must remain separate rows.
  const strongKeys = buildKeys([
    // A cumulative registry snapshot receives a new polling cursor while its
    // immutable origin stays fixed. Legacy rows use their first trace index as
    // that origin, allowing the mounted monotonic ledger to settle the row in
    // place instead of retaining both the live and final copies.
    ['origin', log._originTraceIdx ?? log._traceIdx],
    ['singleton', getFeedActionSingletonIdentity(log)
      ? `${ turnScope }:${ getFeedActionSingletonIdentity(log) }`
      : ''],
    ['presentation', log._feedPresentationId],
    ['tool', log.toolCallId],
    ['trace', log.traceId],
    ['event', log.id],
    ['note', log.noteId],
    ['thought', log.thoughtId],
    ['response', log.responseKey],
    ['message', log.messageId],
  ]);
  const isActionLifecycle = [
    'command', 'tool_call', 'exploration', 'file_edit', 'browser',
    'communication', 'sub_agent_action',
  ].includes(String(log?.type || ''));
  const actionIdentity = [
    log?.command,
    log?.tool || log?.toolName || log?.name,
    log?.filepath || log?.filename,
    log?.query || log?.searchQuery,
    log?.secondary,
    log?.text,
  ].map(value => normalizeTraceText(value)).join('|');
  const actionReplayKeys = isActionLifecycle && Number(log?.startTime || 0) > 0
    ? [
      `${ normalizedType }:${ owner }:turn:${ turnScope }:replay:${ actionIdentity }:` +
      `${ String(log.startTime) }:${ String(log.endTime || '') }:${ String(log.durationMs || '') }:` +
      `${ String(log.status || '') }:${ String(log.exitCode ?? '') }`,
    ]
    : [];
  if (strongKeys.length > 0) return Array.from(new Set([...strongKeys, ...actionReplayKeys]));

  // A background task/stream is a transport container, not an event ID. Scope
  // weak aliases by their owning query, time anchor and rendered operation so
  // two commands carried by the same task can never overwrite one another in
  // the monotonic landed ledger.
  const transportAnchor = [
    turnScope,
    String(log?.streamStartedAt ?? log?.startTime ?? log?.timestamp ?? ''),
    actionIdentity,
    normalizedType === 'console_output' ? normalizeTraceText(log?.command) : '',
  ].join('|');
  const transportKeys = buildKeys([
    ['stream', log.streamId ? `${ String(log.streamId) }|${ transportAnchor }` : ''],
    ['task', (log.taskId || log.backgroundTaskId)
      ? `${ String(log.taskId || log.backgroundTaskId) }|${ transportAnchor }`
      : ''],
    ['index', log._traceIdx],
  ]);
  if (transportKeys.length > 0) return Array.from(new Set([...transportKeys, ...actionReplayKeys]));

  const timestamp = log.streamStartedAt ?? log.startTime ?? log.timestamp ?? log.endTime;
  if (timestamp === undefined || timestamp === null || !String(timestamp).trim()) return [];
  const content = normalizeTraceText(
    log.text || log.question || log.command || log.filepath || log.filename || log.secondary || log.detail || '',
  );
  return [`${ normalizedType }:${ owner }:time:${ String(timestamp) }:${ content }`];
};

const reconcileLandedTurnLogs = (landedLogs: any[], incomingLogs: any[]): any[] => {
  const incomingAnswers = incomingLogs.filter(log => log?.type === 'answer');
  const isPromotedAnswerLifecycle = (log: any) => log?.type === 'work_note' && incomingAnswers.some(answer => {
    if (answer.voiceTranscript && log.answerId === answer.answerId && log.turnId === answer.turnId) return true;
    const presentationId = String(log?._feedPresentationId || '').trim();
    const answerPresentationId = String(answer?._feedPresentationId || '').trim();
    if (presentationId && answerPresentationId) return presentationId === answerPresentationId;
    const answerId = String(answer?.answerId || '').trim();
    return Boolean(answerId && [log?.answerId, log?.noteId, log?.id].map(String).includes(answerId));
  });
  const retainedLanded = (Array.isArray(landedLogs) ? landedLogs : [])
    .filter(log => log?.type !== 'answer' && !isPromotedAnswerLifecycle(log));
  const reconciled: any[] = [];
  const identityIndexes = new Map<string, number>();
  const actionCandidateIndexes = new Map<string, Set<number>>();
  const findIdentityIndex = (log: any, keys: string[]): number | undefined => {
    for (const key of keys) {
      const index = identityIndexes.get(key);
      if (index === undefined) continue;
      // A provider may reuse a generic event/presentation id for parallel
      // calls. Explicit invocation identities are authoritative and must veto
      // that weak collision or one card disappears into the other.
      if (haveConflictingFeedActionInvocations(reconciled[index], log)) continue;
      return index;
    }
    return undefined;
  };
  const registerActionCandidate = (log: any, index: number) => {
    getFeedActionLifecycleCandidateKeys(log).forEach(key => {
      const indexes = actionCandidateIndexes.get(key) || new Set<number>();
      indexes.add(index);
      actionCandidateIndexes.set(key, indexes);
    });
  };
  const findActionCandidate = (log: any): number | undefined => {
    const candidates = new Set<number>();
    getFeedActionLifecycleCandidateKeys(log).forEach(key => {
      actionCandidateIndexes.get(key)?.forEach(index => candidates.add(index));
    });
    for (const index of candidates) {
      if (areLikelySameFeedActionLifecycle(reconciled[index], log)) return index;
    }
    return undefined;
  };
  retainedLanded.forEach((log) => {
    const keys = getLandedTurnEventKeys(log);
    const existingIndex = findIdentityIndex(log, keys) ?? findActionCandidate(log);
    if (existingIndex !== undefined) {
      reconciled[existingIndex] = mergeDuplicateFeedLog(reconciled[existingIndex], log);
      getLandedTurnEventKeys(reconciled[existingIndex])
        .forEach(key => identityIndexes.set(key, existingIndex));
      registerActionCandidate(reconciled[existingIndex], existingIndex);
      return;
    }
    const nextIndex = reconciled.length;
    reconciled.push(log);
    keys.forEach(key => identityIndexes.set(key, nextIndex));
    registerActionCandidate(log, nextIndex);
  });

  incomingLogs.forEach((log) => {
    // Answers have their own explicit latch below. Keeping them in this
    // monotonic work ledger would duplicate every streaming render and would
    // prevent a provisional answer from being promoted out of Work cleanly.
    if (log?.type === 'answer') return;
    const keys = getLandedTurnEventKeys(log);
    const existingIndex = findIdentityIndex(log, keys) ?? findActionCandidate(log);
    if (existingIndex === undefined) {
      const nextIndex = reconciled.length;
      reconciled.push(log);
      keys.forEach(key => identityIndexes.set(key, nextIndex));
      registerActionCandidate(log, nextIndex);
      return;
    }

    reconciled[existingIndex] = mergeDuplicateFeedLog(reconciled[existingIndex], log);
    getLandedTurnEventKeys(reconciled[existingIndex])
      .forEach(key => identityIndexes.set(key, existingIndex));
    registerActionCandidate(reconciled[existingIndex], existingIndex);
  });

  const combined = [...reconciled, ...incomingAnswers];
  const fallbackOrder = orderFeedTimelineLogs(combined);
  const presentationOrderIdentity = (log: any, fallback: number) => String(
    log?._feedPresentationId ||
    log?.toolCallId ||
    log?.traceId ||
    log?.id ||
    log?.answerId ||
    log?.noteId ||
    log?.thoughtId ||
    log?.responseKey ||
    log?.messageId ||
    (log?._traceIdx !== undefined && log?._traceIdx !== null ? `${ String(log.type || 'event') }:${ String(log._traceIdx) }` : '') ||
    `${ String(log?.type || 'event') }:${ String(log?.startTime ?? log?.timestamp ?? fallback) }:${ normalizeTraceText(log?.text || log?.secondary || '') }`
  );
  const fallbackIndexes = new Map<string, number>();
  fallbackOrder.forEach((log, index) => {
    const key = presentationOrderIdentity(log, index);
    if (!fallbackIndexes.has(key)) fallbackIndexes.set(key, index);
  });
  return combined.slice().sort((left, right) => {
    const leftOrder = Number(left?._feedEventOrder);
    const rightOrder = Number(right?._feedEventOrder);
    const leftHasOrder = Number.isFinite(leftOrder);
    const rightHasOrder = Number.isFinite(rightOrder);
    if (leftHasOrder && rightHasOrder && leftOrder !== rightOrder) return leftOrder - rightOrder;
    if (leftHasOrder !== rightHasOrder) return leftHasOrder ? -1 : 1;
    return (
      fallbackIndexes.get(presentationOrderIdentity(left, 0)) ?? 0
    ) - (
      fallbackIndexes.get(presentationOrderIdentity(right, 0)) ?? 0
    );
  });
};

const dedupeFeedLogs = (logs: any[]) => {
  const deduped: any[] = [];
  const stableIndexes = new Map<string, number>();
  const userBoundaryIndexes = new Map<string, number>();
  const userBoundaryTurnIndexes = new Map<string, number>();
  const liveUserTextIndexes = new Map<string, number>();
  const steeringIndexes = new Map<string, number>();
  const admissionIndexes = new Map<string, number>();
  const actionReplayIndexes = new Map<string, Set<number>>();
  let semanticIndexes = new Map<string, number>();
  let boundaryScope = 0;

  const explicitBoundaryIdentity = (log: any): string => String(
    log?.id || log?.messageId || log?.traceId || log?.steeringId || ''
  ).trim();
  const hasConflictingBoundaryIdentity = (left: any, right: any): boolean => {
    const leftIdentity = explicitBoundaryIdentity(left);
    const rightIdentity = explicitBoundaryIdentity(right);
    return Boolean(leftIdentity && rightIdentity && leftIdentity !== rightIdentity);
  };
  const hasMeaningfulTurnContent = (entries: any[]): boolean => entries.some(candidate =>
    candidate &&
    !isFeedTurnBoundary(candidate) &&
    ![
      'model_selection',
      'model_usage',
      'context_usage',
      'answer_cancel',
      'work_note_cancel',
    ].includes(String(candidate.type || ''))
  );

  const getStableKeys = (log: any, visualScope: number): string[] => {
    const isNarrativeTrace = NARRATIVE_TRACE_TYPES.has(String(log?.type || ''));
    const narrativeId = isNarrativeTrace
      ? log?.noteId ?? log?.thoughtId ?? null
      : null;
    const stableType = isNarrativeTrace
      ? 'narrative'
      : log?.type === 'tool_call' ? 'command' : String(log?.type || '');
    const narrativeOwner = isNarrativeTrace ? getFeedNarrativeOwner(log) : '';
    const chatScope = String(log?.ownerChatId || log?.chatId || 'chat').trim();
    const turnId = String(log?.turnId || '').trim();
    const runId = String(log?.runId || '').trim();
    // Ownership ordering has already resolved provider aliases to one stable
    // visual boundary. Use it for all later identity keys so an open action
    // and its settled replay cannot survive as two cards merely because one
    // transport path used the worker turn and another used the root turn.
    const resolvedBoundaryScope = String(log?._feedBoundaryId || '').trim();
    const traceScopes = [resolvedBoundaryScope || turnId || runId].filter(Boolean);
    const compactionId = log?.type === 'context_compaction' ? String(log.compactionId || '').trim() : '';
    if (compactionId) {
      return [JSON.stringify(['context_compaction', chatScope, traceScopes[0] || visualScope, getFeedNarrativeOwner(log), compactionId])];
    }
    const boundaryEventIdentity = isFeedTurnBoundary(log)
      ? String(log?.id || log?.messageId || log?.traceId || log?.steeringId || '').trim()
      : '';
    const eventScopes = isFeedTurnBoundary(log)
      ? [boundaryEventIdentity
          ? `boundary-event:${ boundaryEventIdentity }`
          : `boundary:${ visualScope }`]
      : traceScopes.length > 0
        ? traceScopes.map(scope => `turn:${ scope }`)
        : [`visual:${ visualScope }`];
    // Immutable transport IDs identify one event even when a late polling
    // snapshot was temporarily sorted beside the next query. Provider IDs are
    // reused by later runs, so immutable identity is chat + turn scoped. Run
    // identity is only the fallback for legacy events without a turn ID; a
    // long-lived run may legitimately contain several separate requests.
    const eventKeys = eventScopes.flatMap(eventScope => [
      ['presentationId', log?._feedPresentationId],
      ['toolCallId', log?.toolCallId],
      ['streamId', isNarrativeTrace && narrativeId
        ? null
        : log?.streamId
          ? `${ String(log.streamId) }|${ String(log.streamStartedAt ?? log.startTime ?? log.timestamp ?? '') }|${ normalizeTraceText(log.command || log.filepath || log.filename || log.secondary || log.text || '') }`
          : null],
      ['narrativeId', narrativeId],
      ['answerId', log?.answerId],
      ['responseKey', log?.responseKey],
      ['messageId', log?.messageId],
      ['traceId', log?.traceId],
      ['steeringId', log?.steeringId],
      ['id', log?.id],
    ].map(([field, value]) => {
      const normalized = String(value ?? '').trim();
      return normalized
        ? `event:${ chatScope }::${ eventScope }::${ stableType }::${ narrativeOwner }::${ field }:${ normalized }`
        : '';
    }).filter(Boolean));
    const traceIndexes = Array.from(new Set([
      log?._originTraceIdx,
      log?._traceIdx,
    ]
      .filter(value => value !== undefined && value !== null && String(value).trim())
      .map(value => String(value).trim())));
    const traceKeys = traceIndexes.flatMap(traceIndex =>
      (traceScopes.length > 0 ? traceScopes : [`visual:${ visualScope }`]).map(scope =>
        `index:${ chatScope }::${ scope }::${ stableType }::${ traceIndex }`
      )
    );
    const isActionLifecycle = [
      'command', 'tool_call', 'exploration', 'file_edit', 'browser',
      'communication', 'sub_agent_action',
    ].includes(String(log?.type || ''));
    const startedAt = Number(log?.startTime || 0);
    const actionReplayKeys = isActionLifecycle && startedAt > 0
      ? eventScopes.map(eventScope => {
        const content = [
          log?.command,
          log?.tool || log?.toolName || log?.name,
          log?.filepath || log?.filename,
          log?.query || log?.searchQuery,
          log?.secondary,
          log?.text,
        ].map(value => normalizeTraceText(value)).join('|');
        return `replay:${ chatScope }::${ eventScope }::${ stableType }::${ content }::${ startedAt }::` +
          `${ String(log?.endTime || '') }::${ String(log?.durationMs || '') }::${ String(log?.status || '') }::${ String(log?.exitCode ?? '') }`;
      })
      : [];
    const singletonIdentity = getFeedActionSingletonIdentity(log);
    const singletonKeys = singletonIdentity
      ? eventScopes.map(eventScope =>
        `singleton:${ chatScope }::${ eventScope }::${ stableType }::${ singletonIdentity }`
      )
      : [];
    return Array.from(new Set([...eventKeys, ...traceKeys, ...actionReplayKeys, ...singletonKeys]));
  };

  reconcileModelUsageLogs(logs).forEach((log: any) => {
    if (!log) return;
    if (log.type === 'model_usage') {
      // Receipt identity is independent of a feed row's presentation slot.
      deduped.push(log);
      return;
    }
    const admission = userAdmissionKey(log);
    const priorAdmissionIndex = admission ? admissionIndexes.get(admission) : undefined;
    if (priorAdmissionIndex !== undefined) {
      deduped[priorAdmissionIndex] = mergeDuplicateFeedLog(deduped[priorAdmissionIndex], log);
      return;
    }
    const candidateBoundaryScope = boundaryScope + (isFeedTurnBoundary(log) ? 1 : 0);
    const runId = String(log.runId || log.turnId || '').trim();
    const turnId = String(log.turnId || '').trim();
    const stableKeys = getStableKeys(log, candidateBoundaryScope);
    // A provider/transport can reuse a generic id or messageId across several
    // real user turns (especially queued follow-ups on one long-lived run).
    // Never let that weak identity enter the generic event deduper: doing so
    // merged a later query into the first boundary before the guarded
    // owner/text/time reconciliation below could run, and all work following
    // the removed boundary then appeared inside (or disappeared with) the old
    // turn. Turn boundaries have their own conservative reconciliation paths.
    const matchedStableKey = isFeedTurnBoundary(log)
      ? undefined
      : stableKeys.find(key => {
        const index = stableIndexes.get(key);
        return index !== undefined &&
          !haveConflictingFeedActionInvocations(deduped[index], log);
      });
    let likelyReplayIndex = -1;
    const needsActionReplayFallback = Boolean(
      getFeedActionSingletonIdentity(log) ||
      ([
        'command', 'tool_call', 'exploration', 'file_edit', 'browser',
        'communication', 'sub_agent_action',
      ].includes(String(log?.type || '')) && Number(log?.durationMs || 0) > 0)
    );
    if (!matchedStableKey && needsActionReplayFallback) {
      const candidateIndexes = new Set<number>();
      getFeedActionLifecycleCandidateKeys(log).forEach(key => {
        actionReplayIndexes.get(key)?.forEach(index => candidateIndexes.add(index));
      });
      const orderedCandidates = Array.from(candidateIndexes).sort((left, right) => right - left);
      for (const index of orderedCandidates) {
        if (areLikelySameFeedActionLifecycle(deduped[index], log)) {
          likelyReplayIndex = index;
          break;
        }
      }
    }
    const registerStableKeys = (index: number, mergedLog: any = log) => {
      Array.from(new Set([...stableKeys, ...getStableKeys(mergedLog, candidateBoundaryScope)]))
        .forEach(key => stableIndexes.set(key, index));
      getFeedActionLifecycleCandidateKeys(mergedLog).forEach(key => {
        const indexes = actionReplayIndexes.get(key) || new Set<number>();
        indexes.add(index);
        actionReplayIndexes.set(key, indexes);
      });
    };

    if (matchedStableKey || likelyReplayIndex >= 0) {
      const index = matchedStableKey
        ? stableIndexes.get(matchedStableKey)!
        : likelyReplayIndex;
      deduped[index] = mergeDuplicateFeedLog(deduped[index], log);
      registerStableKeys(index, deduped[index]);
      return;
    }

    if (log.type === 'user_action') {
      const normalizedUserText = normalizeTraceText(log.text);
      const source = String(log.source || 'human').trim().toLowerCase();
      const explicitTurnKey = turnId ? `${ turnId }::${ source }` : '';
      const priorExplicitTurnIndex = explicitTurnKey
        ? userBoundaryTurnIndexes.get(explicitTurnKey)
        : undefined;
      if (priorExplicitTurnIndex !== undefined) {
        const priorBoundary = deduped[priorExplicitTurnIndex];
        const priorText = normalizeTraceText(priorBoundary?.text);
        const compatibleTranscript = Boolean(
          priorText && normalizedUserText &&
          (priorText === normalizedUserText || priorText.startsWith(normalizedUserText) || normalizedUserText.startsWith(priorText))
        );
        const hasAssistantResponseBetween = hasMeaningfulTurnContent(
          deduped.slice(priorExplicitTurnIndex + 1),
        );
        const isTransportReconciliation = Boolean(
          priorBoundary?._traceIdx === undefined ||
          priorBoundary?._traceIdx === null ||
          log?._traceIdx === undefined ||
          log?._traceIdx === null ||
          priorBoundary?.isLive ||
          log?.isLive
        );
        // A live transcription can replace its own partial sentence. A Proxy
        // run may reuse the same turn id for several real user boundaries, so
        // an id match alone cannot collapse later messages into the first one.
        if (
          !hasConflictingBoundaryIdentity(priorBoundary, log) &&
          !hasAssistantResponseBetween &&
          compatibleTranscript &&
          isTransportReconciliation
        ) {
          deduped[priorExplicitTurnIndex] = mergeDuplicateFeedLog(priorBoundary, log);
          registerStableKeys(priorExplicitTurnIndex, deduped[priorExplicitTurnIndex]);
          if (normalizedUserText) liveUserTextIndexes.set(`${ source }::${ normalizedUserText }`, priorExplicitTurnIndex);
          return;
        }
      }
      const liveUserKey = `${ source }::${ normalizedUserText }`;
      const priorLiveIndex = liveUserTextIndexes.get(liveUserKey);
      if (normalizedUserText && priorLiveIndex !== undefined) {
        const priorBoundary = deduped[priorLiveIndex];
        const logsBetween = deduped.slice(priorLiveIndex + 1);
        const hasAssistantResponseBetween = hasMeaningfulTurnContent(logsBetween);
        const priorAt = Number(priorBoundary?.startTime || priorBoundary?.timestamp || 0);
        const incomingAt = Number(log?.startTime || log?.timestamp || 0);
        const closeInTime = priorAt > 0 && incomingAt > 0 && Math.abs(incomingAt - priorAt) <= 15_000;
        const isLiveReconciliation = Boolean(priorBoundary?.isLive || log?.isLive) && !hasAssistantResponseBetween;
        const priorTurnId = String(priorBoundary?.turnId || '').trim();
        const priorRunId = String(priorBoundary?.runId || '').trim();
        const hasExactTurnOwner = Boolean(priorTurnId && turnId && priorTurnId === turnId);
        const compatibleOwner = priorTurnId && turnId
          ? priorTurnId === turnId
          : priorRunId && runId
            ? priorRunId === runId
            : false;
        const isTransportReconciliation = Boolean(
          priorBoundary?._traceIdx === undefined ||
          priorBoundary?._traceIdx === null ||
          log?._traceIdx === undefined ||
          log?._traceIdx === null ||
          priorBoundary?.isLive ||
          log?.isLive
        );
        if (
          !hasConflictingBoundaryIdentity(priorBoundary, log) &&
          !hasAssistantResponseBetween &&
          compatibleOwner &&
          isTransportReconciliation &&
          (
            // Partial speech/live transcription is the only text-based
            // reconciliation allowed on a reused run. Ordinary repeated text
            // is a new query. An exact turn id is also safe for the brief
            // optimistic-to-persisted hand-off before any assistant activity.
            isLiveReconciliation || (hasExactTurnOwner && closeInTime)
          )
        ) {
          deduped[priorLiveIndex] = mergeDuplicateFeedLog(priorBoundary, log);
          registerStableKeys(priorLiveIndex, deduped[priorLiveIndex]);
          return;
        }
      }
      const userBoundaryKey = [
        turnId ? `turn:${ turnId }` : `run:${ runId }`,
        source,
        normalizedUserText,
      ].join('::');
      const priorBoundaryIndex = userBoundaryIndexes.get(userBoundaryKey);
      if (priorBoundaryIndex !== undefined) {
        const priorBoundary = deduped[priorBoundaryIndex];
        const priorIsOptimistic = priorBoundary?._traceIdx === undefined || priorBoundary?._traceIdx === null;
        const incomingIsOptimistic = log._traceIdx === undefined || log._traceIdx === null;
        const logsBetween = deduped.slice(priorBoundaryIndex + 1);
        const hasAssistantResponseBetween = hasMeaningfulTurnContent(logsBetween);
        const priorAt = Number(priorBoundary?.startTime || priorBoundary?.timestamp || 0);
        const incomingAt = Number(log?.startTime || log?.timestamp || 0);
        const internalEnvelopeReconciliation = Boolean(
          (priorBoundary?._internalEnvelopeBoundary || log?._internalEnvelopeBoundary) &&
          !hasAssistantResponseBetween &&
          (
            priorAt <= 0 || incomingAt <= 0 ||
            Math.abs(incomingAt - priorAt) <= 15_000
          )
        );
        // Live snapshots and persisted traces can carry different delivery
        // indices while still representing the exact same user boundary.
        // Only an optimistic/live boundary is safe to reconcile here. Two
        // persisted events with different stable IDs are distinct even when a
        // Proxy runtime reused the same turn id and text.
        if (
          !hasConflictingBoundaryIdentity(priorBoundary, log) &&
          !hasAssistantResponseBetween &&
          (priorIsOptimistic || incomingIsOptimistic || priorBoundary?.isLive || log?.isLive || internalEnvelopeReconciliation)
        ) {
          deduped[priorBoundaryIndex] = mergeDuplicateFeedLog(priorBoundary, log);
          registerStableKeys(priorBoundaryIndex, deduped[priorBoundaryIndex]);
          return;
        }
      }
      const previous = deduped[deduped.length - 1];
      const previousTurnId = String(previous?.turnId || '').trim();
      const previousRunId = String(previous?.runId || '').trim();
      const sameBoundaryOwner = previousTurnId && turnId
        ? previousTurnId === turnId
        : previousRunId && runId
          ? previousRunId === runId
          : false;
      const hasOptimisticCopy = Boolean(
        previous?._traceIdx === undefined ||
        previous?._traceIdx === null ||
        log?._traceIdx === undefined ||
        log?._traceIdx === null ||
        previous?.isLive ||
        log?.isLive
      );
      const sameOptimisticBoundary = previous?.type === 'user_action' &&
        !hasConflictingBoundaryIdentity(previous, log) &&
        sameBoundaryOwner &&
        hasOptimisticCopy &&
        String(previous.source || 'human') === String(log.source || 'human') &&
        String(previous.text || '').trim() === String(log.text || '').trim();
      if (sameOptimisticBoundary) {
        deduped[deduped.length - 1] = mergeDuplicateFeedLog(previous, log);
        registerStableKeys(deduped.length - 1, deduped[deduped.length - 1]);
        return;
      }
      // Commit the visual turn ordinal only after this boundary survives every
      // optimistic/persisted reconciliation path above. Incrementing before a
      // duplicate returned made all following actions enter a phantom scope,
      // so they briefly duplicated or disappeared until the next poll.
      boundaryScope = candidateBoundaryScope;
      semanticIndexes = new Map();
      userBoundaryIndexes.set(userBoundaryKey, deduped.length);
      if (admission) admissionIndexes.set(admission, deduped.length);
      if (explicitTurnKey) userBoundaryTurnIndexes.set(explicitTurnKey, deduped.length);
      if (normalizedUserText) liveUserTextIndexes.set(liveUserKey, deduped.length);
    }

    if (log.type === 'steering_received') {
      const steeringScope = String(log.turnId || log.runId || 'unscoped');
      const steeringKeys = Array.from(new Set([
        ...[log.steeringId, log.messageId, log.traceId, log.id]
          .map(value => String(value ?? '').trim())
          .filter(Boolean)
          .map(value => `steering::${ steeringScope }::event:${ value }`),
        ...(log._traceIdx !== undefined && log._traceIdx !== null && String(log._traceIdx).trim()
          ? [`steering::${ steeringScope }::index:${ String(log._traceIdx).trim() }`]
          : []),
      ]));
      const matchedSteeringKey = steeringKeys.find(key => steeringIndexes.has(key));
      const priorSteeringIndex = matchedSteeringKey
        ? steeringIndexes.get(matchedSteeringKey)
        : undefined;
      // Provider-local steering ids can be recycled. They reconcile only while
      // the boundary is still adjacent; once real work has landed this is a
      // distinct guidance phase even if its transport identity was reused.
      if (
        priorSteeringIndex !== undefined &&
        (sameUserAdmission(deduped[priorSteeringIndex], log) ||
          !hasMeaningfulTurnContent(deduped.slice(priorSteeringIndex + 1)))
      ) {
        deduped[priorSteeringIndex] = mergeDuplicateFeedLog(deduped[priorSteeringIndex], log);
        registerStableKeys(priorSteeringIndex, deduped[priorSteeringIndex]);
        steeringKeys.forEach(key => steeringIndexes.set(key, priorSteeringIndex));
        return;
      }
      steeringKeys.forEach(key => steeringIndexes.set(key, deduped.length));
      if (admission) admissionIndexes.set(admission, deduped.length);
      boundaryScope = candidateBoundaryScope;
      semanticIndexes = new Map();
    }

    const normalizedText = normalizeTraceText(log.text || log.question || log.secondary);
    const owner = getFeedNarrativeOwner(log);
    const hasImmutableFeedIdentity = Boolean(
      log._feedPresentationId ||
      log.toolCallId ||
      log.traceId ||
      log.id ||
      log.noteId ||
      log.thoughtId ||
      log.answerId ||
      log.responseKey ||
      log.messageId ||
      log.steeringId ||
      log._traceIdx !== undefined && log._traceIdx !== null
    );
    // Semantic reconciliation already lives inside a visual user boundary.
    // Using run/turn ownership here made the key change when polling enriched
    // an optimistic row, so the same idless live action appeared twice.
    const identityScope = `turn:${ boundaryScope }`;
    let semanticKey = '';
    if (normalizedText && NARRATIVE_TRACE_TYPES.has(log.type) && !hasImmutableFeedIdentity) {
      // Providers sometimes promote the same narration from thought_stream to
      // work_note (or Proxy status) with a new type. The stream anchor is part
      // of the key: text alone is not identity because two real phases can
      // legitimately repeat the same sentence and must keep separate timers.
      const narrativeAnchor = String(
        log.thoughtId ||
        log.noteId ||
        log.startTime ||
        log.timestamp ||
        ''
      ).trim();
      semanticKey = `narrative::${ identityScope }::${ owner }::${ normalizedText }::${ narrativeAnchor }`;
    } else if (
      normalizedText &&
      log.type === 'progress' &&
      !hasImmutableFeedIdentity &&
      (log._traceIdx === undefined || log._traceIdx === null || log.isLive)
    ) {
      // Reconcile only transport-level previews. Two persisted provider
      // failures with the same wording are still two real occurrences and
      // must retain their own positions in the trace sequence.
      semanticKey = `progress::${ identityScope }::${ normalizedText }::${ normalizeTraceText(log.secondary) }`;
    } else if (normalizedText && log.type === 'agent_status') {
      semanticKey = `agent-status::${ identityScope }::${ String(log.status || '') }::${ normalizedText }`;
    } else if (
      normalizedText &&
      !hasImmutableFeedIdentity &&
      (log.isLive || log._instant) &&
      ['command', 'tool_call', 'exploration', 'file_edit', 'browser', 'communication'].includes(log.type)
    ) {
      const semanticType = log.type === 'tool_call' ? 'command' : log.type;
      semanticKey = `live-action::${ identityScope }::${ semanticType }::${ normalizedText }::${ String(log.filepath || log.filename || log.command || '') }`;
    } else if (log.type === 'answer' && normalizedText && !hasImmutableFeedIdentity && (log.isLive || log.isStreaming || log.isLiveTyping)) {
      semanticKey = `answer::${ identityScope }::${ String(log.answerId || normalizedText) }`;
    }

    if (semanticKey && semanticIndexes.has(semanticKey)) {
      const index = semanticIndexes.get(semanticKey)!;
      const previous = deduped[index];
      const hasExplicitEventIdentity = (candidate: any) => Boolean(
        candidate?._feedPresentationId ||
        candidate?.traceId ||
        candidate?.id ||
        candidate?.toolCallId ||
        candidate?.streamId ||
        candidate?.noteId ||
        candidate?.thoughtId ||
        candidate?.answerId ||
        candidate?.responseKey ||
        candidate?.messageId
      );
      // Two real actions can legitimately repeat the same label/arguments.
      // Semantic fallback is only safe when at least one transport omitted an
      // immutable event identity (or one side is an explicit instant preview).
      if (
        !previous?._instant &&
        !log?._instant &&
        hasExplicitEventIdentity(previous) &&
        hasExplicitEventIdentity(log)
      ) {
        const nextIndex = deduped.length;
        deduped.push(log);
        registerStableKeys(nextIndex, log);
        semanticIndexes.set(semanticKey, nextIndex);
        return;
      }
      deduped[index] = mergeDuplicateFeedLog(deduped[index], log);
      registerStableKeys(index, deduped[index]);
      return;
    }

    const index = deduped.length;
    deduped.push(log);
    registerStableKeys(index, log);
    if (semanticKey) semanticIndexes.set(semanticKey, index);
  });

  return deduped;
};

const isInternalStatusThought = (log: any) => {
  if (!log) return false;
  if (['agent_status', 'status', 'run_status', 'error', 'done'].includes(String(log.type || ''))) return true;
  if (log.type !== 'thought') return false;
  const text = normalizeTraceText(log.text);
  return !text ||
    /^generation stopped by user\.?$/.test(text) ||
    /^agent stopped\b/.test(text) ||
    /^agent connection did not start\b/.test(text) ||
    /^agent connection failed\b/.test(text) ||
    /^agent start failed\b/.test(text) ||
    /^custom agent (?:start|connection) failed\b/.test(text) ||
    /^could not stop the agent\b/.test(text) ||
    /^failed to send message to\b/.test(text);
};

type AgentRunNotice = {
  tone: 'stopped' | 'error' | 'warning';
  title: string;
  detail: string;
};

const cleanAgentStatusText = (value: unknown) => {
  let text = '';
  if (typeof value === 'string') text = value;
  else if (value instanceof Error) text = value.message;
  else if (value && typeof value === 'object') {
    const record = value as Record<string, any>;
    const nested = record.message ?? record.error?.message ?? record.error ?? record.detail ?? record.reason;
    if (nested !== undefined && nested !== value) return cleanAgentStatusText(nested);
    try { text = JSON.stringify(value); } catch { text = ''; }
  } else text = String(value || '');
  return text
    .replace(/^\s*[*_`]+|[*_`]+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
};

const getAgentRunNotice = (log: any): AgentRunNotice | null => {
  if (!isInternalStatusThought(log)) return null;

  const detail = cleanAgentStatusText(log.detail || log.text || log.message);
  if (log.type !== 'agent_status' && !detail) return null;
  const explicitStatus = String(log.status || '').toLowerCase();
  const explicitTitle = cleanAgentStatusText(log.title);

  if (['agent_status', 'status', 'run_status', 'error', 'done'].includes(String(log.type || ''))) {
    const lifecycleStatus = String(log.phase || explicitStatus).toLowerCase();
    // `done` is a lifecycle boundary, not an error banner. Providers may put
    // their final summary in its text field; the answer surface already owns
    // that content. Only an explicitly failed/stopped done event is visible.
    if (
      ['completed', 'complete', 'done', 'success', 'succeeded', 'running', 'working', 'pending', 'streaming', 'started'].includes(lifecycleStatus) ||
      log.type === 'done' &&
      !['failed', 'error', 'stopped', 'cancelled', 'canceled', 'warning'].includes(lifecycleStatus)
    ) return null;
    const tone = lifecycleStatus === 'stopped' || lifecycleStatus === 'cancelled' || lifecycleStatus === 'canceled'
      ? 'stopped'
      : lifecycleStatus === 'warning' || (log.type === 'status' && lifecycleStatus !== 'error' && lifecycleStatus !== 'failed')
        ? 'warning'
        : 'error';
    return {
      tone,
      title: explicitTitle || (tone === 'stopped' ? 'Run stopped' : tone === 'warning' ? 'Run update' : 'Run failed'),
      detail: detail || (tone === 'stopped' ? 'The agent was stopped.' : tone === 'warning' ? 'The run status changed.' : 'The agent could not continue.'),
    };
  }

  if (/^generation stopped by user\.?$/i.test(detail)) {
    return { tone: 'stopped', title: 'Run stopped', detail: 'Stopped by you.' };
  }
  if (/^could not stop the agent\b/i.test(detail)) {
    return { tone: 'warning', title: 'Stop request failed', detail: detail.replace(/^could not stop the agent\s*:?\s*/i, '') || 'The agent may still be running.' };
  }
  if (/^agent stopped\s*:/i.test(detail)) {
    return { tone: 'error', title: 'Run ended with an error', detail: detail.replace(/^agent stopped\s*:?\s*/i, '') || 'The agent could not continue.' };
  }
  if (/^agent stopped\b/i.test(detail)) {
    return { tone: 'stopped', title: 'Run stopped', detail: detail.replace(/^agent stopped\s*:?\s*/i, '') || 'The agent was stopped.' };
  }
  if (/connection (?:failed|did not start)|start failed/i.test(detail)) {
    return { tone: 'error', title: 'Agent unavailable', detail };
  }
  return { tone: 'error', title: 'Request failed', detail: detail || 'The request could not be completed.' };
};

const AgentRunStatusNotice = ({ notice, citationSourceId }: { notice: AgentRunNotice; citationSourceId?: string }) => (
  <div
    data-assistant-citation-source={citationSourceId}
    data-assistant-citation-label={notice.title || 'Notice'}
    className="w-full"
  >
    <InlineRunNotice kind={notice.tone === 'stopped' ? 'stopped' : 'error'} title={notice.title}>
      {notice.detail || notice.title}
    </InlineRunNotice>
  </div>
);

const ContextCompactionNotice = ({ log }: { log: any }) => {
  const phase = ['compacting', 'retrying', 'compacted', 'failed'].includes(String(log?.phase || ''))
    ? String(log.phase)
    : 'compacting';
  const before = Number.isFinite(Number(log?.beforeTokens)) ? Math.max(0, Number(log.beforeTokens)) : 0;
  const hasAfter = log?.afterTokens != null && Number.isFinite(Number(log.afterTokens)) && Number(log.afterTokens) >= 0;
  const after = hasAfter ? Number(log.afterTokens) : 0;
  const beforeDescription = before > 0
    ? `${log.beforeTokensEstimated === false ? '' : 'About '}${formatProviderTokenCount(before)}` : '';
  const nextAttempt = Number(log?.nextAttemptTokens || 0);
  const nextWindow = Number(log?.nextContextWindow || 0);
  const currentWindow = Number(log?.contextWindow || 0);
  const active = phase === 'compacting' || phase === 'retrying';
  const cancelled = phase === 'failed' && /cancelled|canceled|stopped by user/i.test(String(log?.summary || ''));
  const label = phase === 'failed'
    ? cancelled ? 'Context compaction stopped' : 'Failed to compact'
    : phase === 'compacted'
      ? 'Context successfully compacted'
      : phase === 'retrying'
        ? 'Retrying context compaction'
        : 'Compacting context';
  const detail = cancelled ? 'Context preserved.' : phase === 'failed'
    ? [
        'Full context preserved.',
        Number.isFinite(nextAttempt) && nextAttempt > 0 ? `Next attempt at ${formatProviderTokenCount(nextAttempt)} tokens.` : '',
        Number.isFinite(nextWindow) && currentWindow > 0 && nextWindow > currentWindow
          ? `Chat budget raised to ${formatProviderTokenCount(nextWindow)} tokens.` : '',
      ].filter(Boolean).join(' ')
    : phase === 'compacted'
      ? beforeDescription && hasAfter
        ? (
            <span className="tabular-nums">
              {beforeDescription}{' '}
              <ArrowRight className="inline-block h-3.5 w-3.5 align-middle opacity-70" strokeWidth={1.6} aria-hidden="true" />
              <span className="sr-only">to</span>
              {' '}{formatProviderTokenCount(after) || '0'} tokens
            </span>
          )
        : ''
      : phase === 'retrying'
        ? String(log?.summary || '').trim()
        : beforeDescription ? `${beforeDescription} tokens` : '';

  return (
    <div
      className="eterx-context-compaction my-2 flex w-full items-center gap-2"
      data-phase={phase}
      role={phase === 'failed' && !cancelled ? 'alert' : 'status'}
      aria-live={active || phase === 'failed' ? 'polite' : undefined}
    >
      <span className="eterx-context-compaction-content min-w-0 text-[11.5px] leading-5">
        <Info className="mr-1.5 inline-block h-[15px] w-[15px] align-[-3px] text-[var(--muted-foreground)]" strokeWidth={1.7} aria-hidden="true" />
        <ActivityShimmer active={active} className="eterx-context-compaction-label font-semibold">
          {label}
        </ActivityShimmer>
        {detail && <>{' '}<span className="eterx-context-compaction-detail">{detail}</span></>}
      </span>
    </div>
  );
};

const getTraceActivitySignature = (logs: any[]) => {
  const start = Math.max(0, logs.length - 3);
  return logs
    .slice(start)
    .map((log, offset) => {
      const text = String(log?.text ?? log?.output ?? log?.content ?? log?.secondary ?? '');
      return [
        start + offset,
        log?._traceIdx ?? '',
        log?.type ?? '',
        log?.answerId ?? '',
        log?.noteId ?? '',
        log?.thoughtId ?? '',
        log?.endTime ?? log?.timestamp ?? '',
        log?.isStreaming === true ? 'streaming' : 'settled',
        log?.isLiveTyping === true ? 'typing' : 'stable',
        log?.streamState ?? '',
        text.length,
        text.slice(-32),
      ].join(':');
    })
    .join('|');
};

const countVisibleWorkflowActions = (logs: any[]) => {
  const identities = new Set<string>();
  const fallbackOccurrences = new Map<string, number>();
  logs.forEach((log, index) => {
    if (!WORKFLOW_COUNT_TYPES.has(log?.type) || HIDDEN_HELPER_TYPES.has(log?.type) || isHiddenStatusOnlyLog(log)) return;
    const actionType = log.type === 'tool_call' ? 'command' : String(log.type || '');
    const stableIdentity = log._feedPresentationId ?? log.toolCallId ?? log.traceId ?? log.id ?? log._traceIdx ?? log.ownerTraceId;
    const actionOwner = getFeedNarrativeOwner(log);
    const stableScope = `${actionType}|${actionOwner}`;
    const semanticIdentity = [
      actionType,
      actionOwner,
      normalizeTraceText(log.command || log.text || log.secondary || ''),
      String(log.filename || log.filepath || log.path || '').trim().toLowerCase(),
    ].join('|');
    if (stableIdentity !== undefined && stableIdentity !== null && String(stableIdentity).trim()) {
      identities.add(`stable:${stableScope}|${String(stableIdentity)}`);
      return;
    }

    // Live providers can emit the same action once as a start event and
    // again as a hydrated/polled event without preserving a trace id. Use
    // the event time when available so those updates share one counter entry.
    // If no time exists, keep an occurrence suffix: identical actions in a
    // real sequence still count separately instead of collapsing together.
    const rawTime = log.startTime ?? log.timestamp ?? log.endTime;
    const eventTime = normalizeWorkTimestamp(rawTime);
    const base = `semantic:${semanticIdentity}`;
    if (eventTime !== null) {
      identities.add(`${base}|${eventTime}`);
      return;
    }
    const occurrence = fallbackOccurrences.get(base) || 0;
    fallbackOccurrences.set(base, occurrence + 1);
    identities.add(`${base}|occurrence:${occurrence}|index:${index}`);
  });
  return identities.size;
};

const isHiddenStatusOnlyLog = (log: any) => {
  // These records carry state used elsewhere in the UI but have no standalone
  // chat representation. User-facing notes, progress, model status, errors,
  // and starting actions are intentionally never classified as hidden here.
  return ['model_usage', 'work_note_cancel', 'answer_cancel']
    .includes(String(log?.type || ''));
};

const formatWorkElapsed = (seconds: number | null) => {
  const safeSeconds = Math.max(1, Math.floor(seconds ?? 0));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const rest = safeSeconds % 60;

  if (hours > 0) {
    return `${ hours }h ${ minutes }m ${ rest }s`;
  }
  return minutes > 0 ? `${ minutes }m ${ rest }s` : `${ rest }s`;
};

const RollingTimeDisplay = ({ label }: { label: string }) => {
  const parts = label.split(/(\d+)/g);

  return (
    <span className="eterx-professional-number inline-block min-w-[3ch] whitespace-nowrap font-[550] tracking-[-0.015em]">
      {parts.map((part, index) => /^\d+$/.test(part) ? (
        <span key={`${part}-${index}`} className="eterx-professional-number font-[600] tracking-[-0.02em]">
          {part}
        </span>
      ) : part)}
    </span>
  );
};

const normalizeWorkTimestamp = normalizeLifecycleTimestamp;

const isCountedWorkflowLog = (log: any) =>
  WORKFLOW_COUNT_TYPES.has(log?.type) &&
  !HIDDEN_HELPER_TYPES.has(log?.type) &&
  !isHiddenStatusOnlyLog(log);

const isMainStreamActionLog = (log: any) =>
  isCountedWorkflowLog(log) && getFeedNarrativeOwner(log) === 'main';

const isTimedWorkLog = (log: any) =>
  isCountedWorkflowLog(log) ||
  (
    (
      log?.type === 'work_note' ||
      (log?.type === 'thought_stream' && shouldRenderThoughtStream(log))
    ) &&
    !isHiddenStatusOnlyLog(log)
  );

const getWorkTimeBounds = (logs: any[]) => {
  let start: number | null = null;
  let end: number | null = null;
  logs.forEach((log) => {
    const startValue = normalizeWorkTimestamp(log?.startTime ?? log?.timestamp ?? log?.endTime);
    const endValue = normalizeWorkTimestamp(log?.endTime ?? log?.timestamp ?? log?.startTime);
    // Work begins with the first visible reasoning, note, or action. The user
    // message and request-admission/network wait remain outside this duration.
    if (isTimedWorkLog(log) && startValue !== null) {
      start = start === null ? startValue : Math.min(start, startValue);
    }
    // Do not let bookkeeping traces (usage, model metadata, late polling
    // records, etc.) extend the visible work duration. Only visible work and
    // the answer/terminal boundary are valid endpoints for this counter.
    const isWorkEnd = isTimedWorkLog(log) || log?.type === 'answer' || isTerminalWorkTrace(log);
    if (isWorkEnd && endValue !== null) end = end === null ? endValue : Math.max(end, endValue);
  });
  if (start !== null && end !== null && end < start) end = start;
  return { start, end };
};

const hasVisibleNarrative = (logs: any[]) => (Array.isArray(logs) ? logs : []).some(log =>
  NARRATIVE_TRACE_TYPES.has(String(log?.type || '')) &&
  !isHiddenStatusOnlyLog(log) &&
  Boolean(String(log?.text || '').trim()) &&
  (log?.type !== 'thought_stream' || shouldRenderThoughtStream(log))
);

const useWorkElapsedSeconds = (active: boolean, logs: any[], endedAt?: number | null, fallbackStartedAt?: number | null) => {
  const normalizedEndedAt = React.useMemo(() => normalizeWorkTimestamp(endedAt), [endedAt]);
  const normalizedFallbackStart = React.useMemo(() => normalizeWorkTimestamp(fallbackStartedAt), [fallbackStartedAt]);
  const bounds = React.useMemo(() => getWorkTimeBounds(logs), [logs]);
  const hasTimedWork = React.useMemo(() => logs.some(isTimedWorkLog), [logs]);
  // Keep the empty live Worked container mounted immediately, but do not start
  // its clock at request admission. Network/provider startup is not visible
  // work and previously produced a fake elapsed value which then appeared to
  // reset when the first real Thought or action arrived. The turn timestamp is
  // retained only as a compatibility anchor for an actual legacy work event
  // whose own timestamp is missing.
  const recordedStart = bounds.start !== null
    ? Math.max(bounds.start, normalizedFallbackStart ?? bounds.start)
    : hasTimedWork ? normalizedFallbackStart : null;
  const recordedEnd = normalizedEndedAt ?? bounds.end;
  const elapsedMs = useLifecycleElapsedMs({
    active: active && hasTimedWork,
    startedAt: recordedStart,
    endedAt: recordedEnd,
    allowLiveFallback: hasTimedWork,
  });
  if (elapsedMs === null) return null;
  return Math.max(0, Math.floor(elapsedMs / 1_000));
};

const renderFeedContextCompaction = (log: any) => <ContextCompactionNotice log={log} />;
const EMPTY_LIVE_SEQUENCE_LOGS: any[] = [];

const ThoughtSequence = ({
  logs, liveLogs = EMPTY_LIVE_SEQUENCE_LOGS, isThinking, isLast, hasSettledAnswer, showLiveIndicator = false, showInitialPendingIndicator, subscriptionProvider, stepCount, turnStartedAt, turnEndedAt, onOpenAgentTeam, isSubAgentTab = false, isAgentBuilder = false, onEditUserMessage, subAgentAssetIndexes, isTurnNavigationWorkNote = false
}: { logs: any[], liveLogs?: any[], isThinking: boolean, isLast: boolean, hasSettledAnswer: boolean, showLiveIndicator?: boolean, showInitialPendingIndicator?: boolean, subscriptionProvider?: SubscriptionProvider, stepCount: number, turnStartedAt?: number | null, turnEndedAt?: number | null, onOpenAgentTeam?: (agentName?: string) => void, isSubAgentTab?: boolean, isAgentBuilder?: boolean, onEditUserMessage?: (text: string) => void, subAgentAssetIndexes?: Record<string, number>, isTurnNavigationWorkNote?: boolean }) => {
  const showThinkingInContainer = React.useContext(ShowThinkingInContainerContext);
  // The trace stream is more precise than the briefly stale global running
  // flag. Scan the whole turn: terminal events are often followed by late
  // cleanup traces, and a final answer itself conclusively ends work timing.
  const turnLogs = React.useMemo(() => [...logs, ...liveLogs], [logs, liveLogs]);
  const isLiveThinking = React.useMemo(
    () => isTurnWorkActive(isThinking, hasSettledAnswer, turnLogs),
    [hasSettledAnswer, isThinking, turnLogs],
  );
  // Keep work visible when it is the only response. Answered history starts
  // collapsed, and an answer arriving live keeps the current disclosure state.
  const [open, setOpen] = React.useState(() => !hasSettledAnswer);
  const containerRef = React.useRef<HTMLDivElement>(null);
  const anchorFrameRef = React.useRef<number | null>(null);
  const userControlledOpenRef = React.useRef(false);

  const setOpenPreservingViewport = React.useCallback((nextOpen: boolean) => {
    const collapsible = containerRef.current;
    const chatContainer = collapsible?.closest<HTMLElement>('.eterx-chat-feed-scroll') ?? null;
    const messageGroup = collapsible?.closest<HTMLElement>('.eterx-chat-message-group') ?? null;
    const chatRect = chatContainer?.getBoundingClientRect();
    const collapsibleRect = collapsible?.getBoundingClientRect();
    const anchor = chatRect && collapsibleRect && collapsibleRect.top < chatRect.top
      ? (collapsible?.nextElementSibling as HTMLElement | null) || (messageGroup?.nextElementSibling as HTMLElement | null)
      : null;
    const anchorTop = anchor?.getBoundingClientRect().top;
    const scrollTopBefore = chatContainer?.scrollTop;

    setOpen(nextOpen);

    if (anchor && chatContainer && anchorTop !== undefined && scrollTopBefore !== undefined) {
      if (anchorFrameRef.current !== null) window.cancelAnimationFrame(anchorFrameRef.current);
      anchorFrameRef.current = window.requestAnimationFrame(() => {
        anchorFrameRef.current = null;
        if (!anchor.isConnected) return;
        const nextAnchorTop = anchor.getBoundingClientRect().top;
        chatContainer.scrollTop = scrollTopBefore + (nextAnchorTop - anchorTop);
      });
    }
  }, []);

  React.useEffect(() => () => {
    if (anchorFrameRef.current !== null) window.cancelAnimationFrame(anchorFrameRef.current);
  }, []);

  React.useEffect(() => {
    if (!hasSettledAnswer && !open && !userControlledOpenRef.current) {
      setOpenPreservingViewport(true);
    }
  }, [hasSettledAnswer, open, setOpenPreservingViewport]);

  React.useEffect(() => {
    const handleReveal = (event: Event) => {
      const sourceId = (event as CustomEvent<{ sourceId?: string }>).detail?.sourceId;
      if (!sourceId || (!sourceId.startsWith('note:') && !sourceId.startsWith('thought:') && !sourceId.startsWith('agent:') && !sourceId.startsWith('detail:'))) {
        return;
      }
      const suffix = sourceId.slice(sourceId.indexOf(':') + 1);
      const matchesThisTurn = turnLogs.some((log) => {
        if (!log || typeof log !== 'object') return false;
        const pres = log._feedPresentationId ? `presentation:${log._feedPresentationId}` : '';
        const stream = log.thoughtId || log.noteId || log.streamId || '';
        const evt = String(log.traceId ?? log.id ?? log._traceIdx ?? '');
        return (
          (pres && suffix === pres) ||
          (stream && suffix.endsWith(`:stream:${stream}`)) ||
          (evt && (suffix.endsWith(`:event:${evt}`) || suffix.endsWith(`:${evt}`)))
        );
      });
      if (matchesThisTurn) {
        userControlledOpenRef.current = true;
        setOpenPreservingViewport(true);
      }
    };
    window.addEventListener('eterx-reveal-citation-source', handleReveal);
    return () => window.removeEventListener('eterx-reveal-citation-source', handleReveal);
  }, [setOpenPreservingViewport, turnLogs]);

  const toggleOpen = () => {
    userControlledOpenRef.current = true;
    setOpenPreservingViewport(!open);
  };

  const isOpen = open;
  const hasCollapsedActivity = turnLogs.some(log => log?.type === 'context_compaction' || mediaGenerationKind(log));
  const hasRealActions = stepCount > 0 && turnLogs.some(log => !mediaGenerationKind(log) && isMainStreamActionLog(log));
  const showTimeline = isOpen || !hasRealActions;
  const visibleWorkLogs = showThinkingInContainer ? turnLogs : turnLogs.filter(log => log?.type !== 'thought_stream');
  const hasNarrativeWork = hasVisibleNarrative(visibleWorkLogs);
  const hasRenderableTimelineWork = visibleWorkLogs.some(log =>
    isInternalStatusThought(log) || (
      RENDERABLE_TIMELINE_TYPES.has(String(log?.type || '')) &&
      (log?.type !== 'thought_stream' || shouldRenderThoughtStream(log))
    )
  );
  // Use recorded work time when available, with a one-second display minimum.
  const workElapsedSeconds = useWorkElapsedSeconds(isLiveThinking, turnLogs, turnEndedAt, turnStartedAt);
  const workElapsedLabel = formatWorkElapsed(workElapsedSeconds);

  // Keep the sequence after the turn settles if it still has visible work.
  if (!isLiveThinking && !hasRealActions && !hasNarrativeWork && !hasRenderableTimelineWork) return null;

  return (
    <div className="eterx-work-sequence relative" ref={containerRef} data-chat-turn-work-note-anchor={isTurnNavigationWorkNote ? 'true' : undefined}>
      {hasRealActions && (
        <div className={`eterx-worked-summary eterx-worked-summary-complete ${ isLiveThinking ? 'eterx-worked-summary-live' : '' } mb-1 flex w-full items-center gap-3 pt-0`}>
          <button
            type="button"
            onClick={toggleOpen}
            aria-expanded={isOpen}
            className="eterx-worked-summary-button inline-flex shrink-0 items-center gap-1.5 rounded-md py-1 text-left outline-hidden transition-colors"
          >
            <span className="eterx-worked-summary-label py-[1px] text-[13px] font-semibold leading-[1.4] tracking-normal text-[var(--muted-foreground)]">
              <span>{isLiveThinking ? 'Working for\u00a0' : 'Worked for\u00a0'}</span>
              <RollingTimeDisplay label={workElapsedLabel} />
            </span>
            <ChevronDown className={`eterx-worked-summary-chevron h-3.5 w-3.5 transition-transform ${ isOpen ? '' : '-rotate-90' }`} aria-hidden="true" />
          </button>
        </div>
      )}

      {(showTimeline || hasCollapsedActivity) && (
        <div className="overflow-hidden">
          <ThinkingProcess
            logs={logs}
            liveLogs={liveLogs}
            isThinking={isLiveThinking}
            isLast={isLast}
            showLiveIndicator={showLiveIndicator}
            showInitialPendingIndicator={showInitialPendingIndicator}
            subscriptionProvider={subscriptionProvider}
            onOpenAgentTeam={onOpenAgentTeam}
            assetIndexes={subAgentAssetIndexes}
            isSubAgentTab={isSubAgentTab}
            isAgentBuilder={isAgentBuilder}
            onEditUserMessage={onEditUserMessage}
            renderContextCompaction={renderFeedContextCompaction}
            collapsed={!showTimeline}
          />
        </div>
      )}
    </div>
  );
};

const RENDER_RELEVANT_LOG_FIELDS = [
  'id', 'admissionId', 'steeringId', 'steeringIds', 'steeringMessages', 'isSteered', 'deliveryState', '_queuedFollowUp', '_traceIdx', 'type', 'text', 'secondary', 'output', 'content',
  'importedFrom', 'importPresentationVersion', 'importRevision', 'historical',
  'timestamp', 'startTime', 'endTime', 'streamStartedAt', 'isStreaming', 'isLiveTyping',
  'wasStreaming', 'isLive', 'streamState', 'final', 'done', 'answerId', 'spokenText', 'noteId', 'thoughtId',
  'thinkingTitle', 'reasoningTitle', 'heading', 'statusText', 'label',
  'subAgent', 'subAgentId', 'subAgentChatId', 'parentAgentId', 'parentAgentName', 'depth', 'isSubAgent', 'agentRole', 'terminalTask', 'agentName', 'status', 'state', 'finishReason', 'finish_reason', 'progress', 'error',
  'question', 'mode', 'options', 'questions', 'context', 'defaultValue',
  'urgent', 'required', 'placeholder', 'behavior', 'responseKey', 'questionStatus', 'resolvedAt', 'interrupted', 'answeredWith', 'answeredAt', 'attachments',
  'filename', 'fileName', 'filepath', 'filePath', 'path', 'preview',
  'lineCount', 'totalLines', 'truncated', 'command', 'result', 'toolName',
  'operation', 'isEdit', 'staged', 'language', 'artifactKind', '_diffLinesStripped',
  'toolCallId', 'action', 'occurrenceCount', 'spawnedAgents', 'agentDetails',
  'agentStatus', 'agentStep', 'currentAction', 'stepCount', 'durationMs', 'task',
  'taskSummary', 'traceId', 'ownerTraceId', 'isDelta', 'dedupe', 'args', 'cmd',
  'tool', 'toolArgs', 'toolResult', 'fileOperationResult', 'exitCode', 'errorType', 'streamId', 'taskId', 'backgroundTaskId',
  'file', 'files', 'fileCount', 'filesCount', 'targetPath', 'contentPreview',
  'startLine', 'endLine', 'loadedLines', 'added', 'removed', 'additions',
  'deletions', 'insertions', 'linesAdded', 'linesRemoved', 'diffLines',
  'name', 'title', 'subject', 'body', 'from', 'to', 'priority', 'commType',
  'message', 'detail', 'messageType', 'deliveryMode', 'deliverAfter', 'scheduled', 'updatedAt',
  'senderSubAgentId', 'senderSubAgentChatId', 'recipientAgentId', 'recipientSubAgentChatId',
  'broadcast', 'broadcastRecipientRuns', 'unreadCount', '_teamPollSignature',
  'icon', 'iconCategory', 'size', '_autonomyProxy', '_streamingCancelled', '_cancelTraceIdx', '_cancelledAt',
  '_autonomyCheckpoint', '_autonomyBoundaryFollowUp', '_connection', 'model', 'modelName',
  'modelSelection', 'selectedModelProvider', 'requestedModelSelection', 'requestedModelProvider',
  'phase', 'compactionId', 'beforeTokens', 'beforeTokensEstimated', 'afterTokens', 'contextWindow', 'modelProvider',
  'failureTier', 'nextAttemptTokens', 'nextContextWindow', 'summary', 'auxiliaryRuntime',
  'provider', 'source', 'promptTokens', 'inputTokens', 'completionTokens', 'outputTokens',
  'totalTokens', 'providerReportedTotalTokens', 'cachedTokens', 'uncachedPromptTokens', 'cacheHitRatio',
  'usageScope', 'cacheWriteTokens', 'cacheCreationTokens', 'cacheWriteTokensMeasured', 'cachedReadTokens', 'cachedWriteTokens', 'cacheMeasuredInputTokens',
  'visibleOutputTokens', 'generatedTokens',
  'usage', 'usageMetadata', 'prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens',
  'generated_tokens', 'total_tokens', 'promptTokenCount', 'candidatesTokenCount', 'totalTokenCount',
  'promptTokensMeasured', 'completionTokensMeasured', 'reasoningTokensMeasured', 'cacheTokensMeasured',
  'modelId', 'contextRequestId', 'measurementAt', '_contextMeasurementIdx',
  'visible_output_tokens', 'reasoning_tokens', 'thoughtsTokenCount', 'thoughts_token_count',
  'totalInputTokens', 'total_input_tokens', 'totalOutputTokens', 'total_output_tokens',
  'totalThoughtTokens', 'total_thought_tokens', 'inputTokenCount', 'outputTokenCount',
  'prompt_token_count', 'candidates_token_count', 'responseTokenCount', 'response_token_count',
  'total_token_count', 'cache_read_input_tokens', 'cache_creation_input_tokens',
  'reasoningTokens', 'toolUsePromptTokens', 'interaction', 'usageId', 'chatId', 'ownerChatId',
  // Query and worker ownership are presentation state. Several of these are
  // deliberately enriched after the optimistic row first lands; omitting one
  // from the memo comparator can leave a group visually attached to its old
  // query until some unrelated text changes.
  'runId', 'turnId', 'subAgentTurnId', 'originRunId', 'originTurnId',
  'messageId', 'steeringId', 'parentTurnId', 'parentRunId', 'rootTurnId', 'rootRunId',
  'mainTurnTerminal', 'terminalTurnId', 'directToSubAgent', 'optimistic', 'deliveryFailed', 'uiOnly',
  '_originTraceIdx', '_pollIdx', '_recoveredBoundary', '_recoveredExactText', '_hiddenRecoveredBoundary',
  '_feedPresentationId', '_feedBoundaryId', '_feedBoundaryOrder', '_feedEventOrder', '_internalEnvelopeBoundary',
] as const;

const haveSameNestedValue = (left: unknown, right: unknown, seen?: WeakMap<object, object>): boolean => {
  if (left === right) return true;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && left.length !== (right as unknown[]).length) return false;
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
  }
  const pairs = seen || new WeakMap<object, object>();
  if (pairs.has(left)) return pairs.get(left) === right;
  pairs.set(left, right);
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  // Stop at the first changed field; never serialize large terminal output,
  // attachments or diffs just to decide whether a history row needs rendering.
  return keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && haveSameNestedValue(a[key], b[key], pairs));
};

const haveSameRenderedLog = (left: any, right: any) => {
  if (left === right) return true;
  if (!left || !right) return false;
  for (const field of RENDER_RELEVANT_LOG_FIELDS) {
    if (!haveSameNestedValue(left[field], right[field])) return false;
  }
  return true;
};

function AskUserTraceCard({ log, status, onAnswer, sourceTitle, onHide }: {
  log: any;
  status: AskUserStatus;
  onAnswer?: ChatFeedProps['onAnswerAskUser'];
  sourceTitle?: string;
  onHide?: () => void;
}) {
  return <AskUserPrompt
    ownerChatId={log.ownerChatId || log.chatId}
    question={log.question}
    mode={log.mode}
    options={log.options}
    questions={log.questions}
    context={log.context}
    defaultValue={log.defaultValue}
    placeholder={log.placeholder}
    required={log.required}
    urgent={log.urgent}
    behavior={log.behavior}
    timestamp={log.timestamp}
    responseKey={getAskUserResponseKey(log)}
    status={status}
    answeredWith={log.answeredWith}
    sourceTitle={sourceTitle}
    onHide={onHide}
    onAnswer={answer => onAnswer?.(log.timestamp, answer, getAskUserResponseKey(log))}
  />;
}

const noLiveSubscription = () => () => {};
const noLiveText = () => undefined;

const ChatFeedMessageGroup = React.memo(({
  group: baseGroup,
  liveFrame,
  onTextPaint,
  groupIdx,
  arrivingFromComposer,
  showInitialPendingIndicator,
  subscriptionProvider,
  dateLabel,
  turnStartedAt,
  isThinkingTurn,
  isLiveSessionActive,
  suppressInitialReveal,
  isCompressed,
  onOpenAgentTeam,
  subAgentAssetIndexes,
  onAnswerAskUser,
  pinnedQuestionKeys,
  onEditUserMessage,
  onRewind,
  rewindDisabled,
  onForkFromAnswer,
  forkDisabled,
  onJumpToCitation,
  isSubAgentTab,
  isAgentBuilder,
  setPreviewUserMessage,
  showTokenCount,
}: {
  group: any[];
  liveFrame?: LiveFeedFrame;
  onTextPaint?: (log: any) => void;
  groupIdx: number;
  arrivingFromComposer?: boolean;
  showInitialPendingIndicator?: boolean;
  subscriptionProvider?: SubscriptionProvider;
  dateLabel?: string;
  turnStartedAt?: number | null;
  isThinkingTurn: boolean;
  isLiveSessionActive: boolean;
  suppressInitialReveal: boolean;
  isCompressed: boolean;
  onOpenAgentTeam?: (agentName?: string) => void;
  subAgentAssetIndexes?: Record<string, number>;
  onAnswerAskUser?: ChatFeedProps['onAnswerAskUser'];
  pinnedQuestionKeys?: ReadonlySet<string>;
  onEditUserMessage?: (text: string) => void;
  onRewind?: ChatFeedProps['onRewind'];
  rewindDisabled?: boolean;
  onForkFromAnswer?: ChatFeedProps['onForkFromAnswer'];
  forkDisabled?: boolean;
  onJumpToCitation?: (quote: SerializedAssistantQuote) => void;
  isSubAgentTab: boolean;
  isAgentBuilder: boolean;
  setPreviewUserMessage: (msg: { text: string; index: number } | null) => void;
  showTokenCount: boolean;
}) => {
  // Only the mounted group that owns the open row subscribes. Playback,
  // navigation and older groups keep their identities during text updates.
  const liveRow = React.useSyncExternalStore(
    liveFrame?.subscribe ?? noLiveSubscription,
    liveFrame?.getSnapshot ?? noLiveText,
    noLiveText,
  );
  const group = liveFrame && liveRow ? liveFrame.projectGroup(baseGroup, liveRow) : baseGroup;
  useEffect(() => {
    if (liveRow && liveRow !== liveFrame?.logs.at(-1)) onTextPaint?.(liveRow);
  }, [liveFrame, liveRow, onTextPaint]);
  // This cache belongs to one user turn. Stream closure and a running
  // successor are not retractions; only a matching explicit transition is.
  const lastKnownAnswerRef = React.useRef<any>(null);
  // This component is keyed to one immutable user turn. Preserve everything
  // already shown in that turn across sparse polling frames; newer snapshots
  // can update matching rows but can never make earlier work vanish.
  const landedTurnLogsRef = React.useRef<any[]>([]);
  const chatMedia = React.useContext(ChatMediaContext);
  const first = group[0];
  if (isHiddenRecoveredUserBoundary(first)) return null;
  const waitingForSteer = first?.type === 'steering_queued';
  if (waitingForSteer || first?.type === 'user_action' || first?.type === 'steering_received') {
    const userText = getVisibleUserBoundaryText(first);
    const messageKey = onRewind && rewindMessageKey(first);
    // Sparse boundary placeholders own ordering, but must not reserve a
    // message-sized gap before their text or attachments arrive.
    if (!userText && !first.attachments?.length) return null;
    const messageSource = String(first.source || '').toLowerCase();
    const delegatedSource = messageSource === 'proxy_manager'
      ? 'Side Proxy-Agent'
      : messageSource === 'user_proxy'
        ? 'Proxy-Agent'
      : messageSource && !['human', 'user', 'human_direct', 'direct_user', 'recovered'].includes(messageSource)
          ? String(first.delegatedBy || 'Agent request')
          : '';
    return (
      <div className="eterx-feed-entry" data-message-role="user" data-date-divider={dateLabel ? 'true' : undefined}>
        {dateLabel && <ChatDateDivider label={dateLabel} />}
      <div data-chat-group-index={groupIdx} className="eterx-chat-message-group mt-8 mb-3 flex w-full scroll-m-20 justify-end group/user">
        <div className={`eterx-user-message-row relative flex w-full min-w-0 justify-end ${userText || messageKey ? 'pb-7' : ''}`}>
          <div className="eterx-user-message-content flex min-w-0 flex-col items-end gap-2" data-composer-arrival={arrivingFromComposer || undefined}>

            {delegatedSource && (
              <div className="eterx-delegated-source-header mb-1.5 w-full border-b border-white/[0.09] pb-1.5 text-left text-[11px] font-medium tracking-[0.01em] text-white/55">
                {delegatedSource}
              </div>
            )}

            {!delegatedSource && (waitingForSteer || isSteeredUserMessage(first)) && (
              <span className="eterx-user-steer-label -mb-1 inline-flex items-center gap-1 pr-1 text-xs leading-4 text-[var(--muted-foreground)]">
                {waitingForSteer
                  ? <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                  : <CornerUpRight className="h-3.5 w-3.5" aria-hidden="true" />}
                {waitingForSteer ? 'Waiting for steer' : 'Steer'}
              </span>
            )}

            {first.attachments && first.attachments.length > 0 && (
              <div className="eterx-user-attachments flex max-w-full flex-wrap justify-end gap-2 w-full">
                {first.attachments.map((att: any, i: number) => {
                  const savedMedia = findChatMedia(chatMedia, att);
                  const unavailable = att.unavailable === true && !savedMedia;
                  const attachmentPath = savedMedia?.path || att.localPath || att.path;
                  const mimeType = String(att.mimeType || att.file?.type || savedMedia?.mimeType || '').toLowerCase();
                  const fileName = att.name || att.file?.name || savedMedia?.name || 'file';
                  const extension = fileName.split('.').pop()?.toUpperCase() || 'FILE';
                  const isImage = mimeType.startsWith('image/') || ['PNG', 'JPG', 'JPEG', 'GIF', 'WEBP', 'AVIF'].includes(extension);
                  const isVideo = mimeType.startsWith('video/') || ['MP4', 'WEBM', 'MOV', 'M4V'].includes(extension);
                  // Blob URLs belong to the composer and may be revoked on send.
                  // Persisted files remain available after navigation and restart.
                  const previewUrl = unavailable ? '' : savedMedia?.previewUrl || att.previewUrl || (attachmentPath
                    ? buildFilePreviewUrl(attachmentPath)
                    : att.preview || '');
                  const isPdf = extension === 'PDF';
                  const isTextPreviewable = mimeType === PASTED_TEXT_MIME || ['TXT', 'MD', 'CSV', 'TSV', 'JSON', 'LOG'].includes(extension);
                  const isDocPreviewable = isDocumentPreviewFile(fileName) || isTextPreviewable;

                  if ((isImage || isVideo) && previewUrl) {
                    return (
                      <button
                        type="button"
                        key={att.id || i}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (previewUrl) {
                            if (isVideo) dispatchChatPreview(e.currentTarget, 'eterx-preview-media', { previewUrl, kind: 'video', fileName });
                            else openChatImage(e.currentTarget, previewUrl, chatMedia.filter(item => item.mimeType.startsWith('image/')).map(item => item.previewUrl));
                          }
                        }}
                        className={`eterx-user-media-attachment relative group ${first.attachments.length === 1 ? 'h-[144px] w-[192px]' : 'h-[96px] w-[112px]'} max-w-full shrink-0 cursor-pointer overflow-hidden rounded-[14px] shadow-none transition-colors hover:opacity-90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-current`}
                        aria-label={`Preview ${ fileName }`}
                      >
                        {isVideo ? (
                          <video src={previewUrl} muted playsInline preload="metadata" className="h-full w-full rounded-[14px] object-cover opacity-90" />
                        ) : (
                          <img data-chat-image src={previewUrl} alt={fileName} loading="lazy" decoding="async" className="w-full h-full object-cover rounded-[14px] transition-opacity hover:opacity-90" />
                        )}
                        {isVideo && <span className="pointer-events-none absolute inset-x-0 bottom-1 text-center text-[9px] font-semibold uppercase tracking-[0.12em] text-white/80">Video</span>}
                      </button>
                    );
                  }

                  return (
                    <button
                      type="button"
                      key={att.id || i}
                      disabled={unavailable || (!attachmentPath && !att.preview)}
                      title={unavailable ? 'Original file unavailable. Reattach it to restore access.' : fileName}
                      onClick={event => {
                        if (isDocPreviewable) {
                          const targetPath = attachmentPath || att.name;
                          if (isTextPreviewable) dispatchChatPreview(event.currentTarget, 'eterx-preview-text', { filePath: targetPath, name: fileName });
                          else dispatchChatPreview(event.currentTarget, 'eterx-preview-document', { filePath: targetPath });
                        } else { void openLocalFilePath(attachmentPath); }
                      }}
                      className="inline-flex h-10 min-w-0 max-w-full items-center justify-start gap-2 rounded-xl border border-[var(--border)] bg-[var(--muted)] px-3 text-[var(--foreground)] shadow-none transition-colors hover:opacity-85 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-current disabled:opacity-50"
                      aria-label={isDocPreviewable ? `Preview ${ fileName }` : fileName}
                    >
                      <div className={`w-[26px] h-[26px] rounded-[7px] flex items-center justify-center shrink-0 ${ isPdf ? 'bg-[#C65D58]' : extension === 'DOCX' ? 'bg-[#2A6B9C]' : 'bg-[#596B7B]' }`}>
                        <FileText className="w-3.5 h-3.5 text-white" strokeWidth={2.5} />
                      </div>
                      <span className="min-w-0 max-w-[32ch] truncate text-[12px] font-medium">{mimeType === PASTED_TEXT_MIME ? 'Pasted text' : fileName}</span>
                      <span className="shrink-0 text-[10px] text-[var(--muted-foreground)]">{unavailable ? 'Unavailable' : att.size ? `${Math.max(1, Math.ceil(att.size / 1024))} KB` : extension}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {userText && (
              <div
                data-delegated={delegatedSource ? 'true' : undefined}
                data-assistant-citation-source={`user:${String(messageKey || first?.id || first?.runId || first?.timestamp || groupIdx)}`}
                data-assistant-citation-label="You"
                className="eterx-user-message-bubble eterx-chat-feed-user-bubble relative min-w-0 max-w-full rounded-[22px] bg-[#1E1E1E] px-4 py-2.5 text-[13.5px] leading-[1.5] text-[#ECECEC] select-text"
              >
                <UserMessageText text={userText} onJumpToCitation={onJumpToCitation} />
              </div>
            )}
          </div>
          {(userText || messageKey) && <UserMessageActions text={userText} onEdit={onEditUserMessage} timestamp={first.timestamp}
            messageKey={messageKey} onRewind={onRewind} rewindDisabled={rewindDisabled} />}
        </div>
      </div>
      </div>
    );
  }

  const answerTokenUsage = summarizeModelUsage(group);

  // Bug 9: Empty groups (appended for live thinking indicator) must not
  // render a blank mb-8 div when the group truly has no content yet.
  if (group.length === 0 && !isThinkingTurn) return null;

  // Keep every event in one chronological collection for its whole lifetime.
  // Moving an action between separate live and settled arrays changed its
  // parent/key at completion and caused the starting row to disappear, remount,
  // or briefly duplicate inside Worked.
  const liveActionLogs: any[] = [];
  const rawStandardLogs = group.filter((l: any) =>
    isLiveUserVisibleTrace(l) &&
    !isHiddenStatusOnlyLog(l)
  );
  const normalizedStandardLogs = rawStandardLogs.map((rawLog: any) => {
    const log = rawLog.type === 'thought' && !isInternalStatusThought(rawLog)
      ? { ...rawLog, type: 'thought_stream', isStreaming: false, streamState: 'closed' }
      : rawLog.type === 'tool_call'
        ? {
          ...rawLog,
          type: 'command',
          text: String(rawLog.text || rawLog.action || rawLog.toolName || rawLog.tool || rawLog.name || 'Tool call'),
        }
        : rawLog;
    // Ingestion already resolves explicit answer-to-note transitions. A
    // running transport or late tool settlement cannot revoke visible text.
    return log;
  }).filter((log: any) => Boolean(log));
  const landedLogs = reconcileTerminalRunNotices(reconcileLandedTurnLogs(
    landedTurnLogsRef.current,
    normalizedStandardLogs,
  ));
  // Settle compaction after merging sparse reconnect frames so the retained
  // visible row cannot outlive its request. Usage receipts are evidence even
  // though they have no row of their own.
  let standardLogs = landedLogs;
  if (landedLogs.some(log => log.type === 'context_compaction')) {
    const contextLifecycleLogs = [...landedLogs, ...group.filter(log => log?.type === 'model_usage')];
    standardLogs = landedLogs.filter((log, index) =>
      shouldRenderContextCompactionEvent(log, index, contextLifecycleLogs, isThinkingTurn || isLiveSessionActive)
    );
  }
  landedTurnLogsRef.current = standardLogs;
  let processLogs: any[] = [];
  let finalAnswer: any = null;
  let tailLogs: any[] = [];

  let firstAnswerIdx = -1;
  let lastAnswerIdx = -1;
  for (let i = 0; i < standardLogs.length; i++) {
    if (standardLogs[i].type === 'answer' && String(standardLogs[i].text || '').trim()) {
      if (firstAnswerIdx === -1) firstAnswerIdx = i;
      lastAnswerIdx = i;
    }
  }
  if (firstAnswerIdx >= 0) {
    const lastIdx = lastAnswerIdx;
    processLogs = standardLogs.slice(0, lastIdx).filter((l: any) => l.type !== 'answer');
    const lastAnswerLog = standardLogs[lastIdx];

    const answerText = lastAnswerLog?.text || '';

    finalAnswer = {
      ...lastAnswerLog,
      type: 'answer',
      text: answerText,
      isLive: lastAnswerLog?.isLive,
      isLiveTyping: lastAnswerLog?.isLiveTyping,
      isStreaming: lastAnswerLog?.isStreaming,
      streamState: lastAnswerLog?.streamState,
      status: lastAnswerLog?.status,
      final: lastAnswerLog?.final,
      done: lastAnswerLog?.done,
      wasStreaming: lastAnswerLog?.wasStreaming || false,
      answerId: lastAnswerLog?.answerId,
      spokenText: lastAnswerLog?.spokenText || '',
      timestamp: lastAnswerLog?.timestamp,
      startTime: lastAnswerLog?.startTime,
      endTime: lastAnswerLog?.endTime
    };
    tailLogs = standardLogs.slice(lastIdx + 1).filter((l: any) => l.type !== 'answer');
  } else {
    // No answer log yet â€” keep all logs in processLogs, no final answer bubble
    processLogs = standardLogs;
    finalAnswer = null;
    tailLogs = [];
  }

  const displayProcessLogs = processLogs;
  const answerTurnIsActive = isThinkingTurn || isLiveSessionActive;
  const cachedAnswer = lastKnownAnswerRef.current;
  const answerWasRetracted = cachedAnswer && group.some(log => {
    if (!log || !['answer_cancel', 'work_note', 'agent_status'].includes(log.type)) return false;
    if (cachedAnswer.runId && log.runId && cachedAnswer.runId !== log.runId) return false;
    if (cachedAnswer.turnId && log.turnId && cachedAnswer.turnId !== log.turnId) return false;
    const samePresentation = cachedAnswer._feedPresentationId && log._feedPresentationId === cachedAnswer._feedPresentationId;
    const sameAnswer = cachedAnswer.answerId && log.answerId === cachedAnswer.answerId;
    return Boolean(sameAnswer || samePresentation);
  });
  if (answerWasRetracted || (cachedAnswer?.voiceTranscript && isFeedTraceOpen(cachedAnswer) && !finalAnswer)) {
    lastKnownAnswerRef.current = null;
  }
  if (finalAnswer !== null) {
    const cached = lastKnownAnswerRef.current;
    const newText = finalAnswer.text || '';
    const cachedText = cached?.text || '';
    const sameAnswer = Boolean(
      cached &&
      (
        (cached.answerId && finalAnswer.answerId && cached.answerId === finalAnswer.answerId) ||
        (cached._feedPresentationId && cached._feedPresentationId === finalAnswer._feedPresentationId &&
          (!cached.answerId || !finalAnswer.answerId || cached.answerId === finalAnswer.answerId)) ||
        (!cached.answerId && !finalAnswer.answerId)
      )
    );
    const staleOpenSnapshot = sameAnswer && isSettledAnswerTrace(cached) && isFeedTraceOpen(finalAnswer);
    // A voice transcript is a replacement snapshot. ASR corrections and
    // the written answer may both be shorter than the spoken draft.
    lastKnownAnswerRef.current = staleOpenSnapshot ? cached : sameAnswer
      ? { ...cached, ...finalAnswer, text: isAnswerTextSnapshot(finalAnswer) || newText.length >= cachedText.length ? newText : cachedText }
      : finalAnswer;
  }
  // Incremental poll frames commonly omit an already-settled answer. Absence
  // from that sparse frame is not a retraction; this component is scoped to
  // one immutable turn, so keep the landed answer until an explicit
  // transition supersedes it or its owning component is replaced.
  const displayFinalAnswer = lastKnownAnswerRef.current;
  // Only a real active stream may animate token-by-token. A settled answer can
  // be delivered again by polling or history restoration, but must render once
  // without replaying its entrance animation.
  const isAnswerActivelyTyping = Boolean(
    answerTurnIsActive &&
    isFeedTraceOpen(displayFinalAnswer)
  );
  const shouldAnimateAnswerReveal = isAnswerActivelyTyping && !suppressInitialReveal;
  // Completion belongs to the answer lifecycle. A polling connection can
  // stay active after the answer closes; it must not keep Worked counting.
  // Provisional text is retracted through the explicit answer-to-note path.
  const hasSettledAnswer = isSettledAnswerTrace(displayFinalAnswer);

  const selectWorkLogs = (logs: any[]) => logs.filter(log =>
    isInternalStatusThought(log) || (
      isLiveUserVisibleTrace(log) &&
      RENDERABLE_TIMELINE_TYPES.has(String(log?.type || '')) &&
      (log?.type !== 'ask_user' || isAskUserPrompt(log)) &&
      (log?.type !== 'thought_stream' || shouldRenderThoughtStream(log))
    )
  );
  // Keep status rows that occurred before the final answer inside the normal
  // sequence. Status rows emitted after the answer are rendered after it.
  const tailRunNotices = tailLogs.reduce<Array<{ log: any; notice: AgentRunNotice }>>((notices, log) => {
    const notice = getAgentRunNotice(log);
    if (notice) notices.push({ log, notice });
    return notices;
  }, []);
  // A reconnect may deliver an action/file settlement after the final-answer
  // snapshot even though that work semantically preceded the answer. The old
  // tail path rendered notices only, silently dropping those already-landed
  // rows. Reconcile non-notice tail work back into the stable Worked sequence;
  // terminal notices retain their deliberate post-answer placement.
  const tailWorkLogs = tailLogs.filter(log => !getAgentRunNotice(log));
  const rawWorkLogs = selectWorkLogs([
    ...displayProcessLogs,
    ...tailWorkLogs,
  ]);
  // Snapshot reconciliation happens by responseKey/event identity before
  // rendering. Do not run a second question-content filter here; it could
  // suppress a valid repeated prompt from a later phase.
  const visibleWorkLogs = rawWorkLogs;
  let workNoteNavigationLog: any = null;
  if (!displayFinalAnswer) {
    for (let i = visibleWorkLogs.length - 1; i >= 0; i -= 1) {
      const log: any = visibleWorkLogs[i];
      if (
        log?.type === 'work_note' &&
        String(log.text || '').trim() &&
        (isSubAgentTab || getFeedNarrativeOwner(log) === 'main')
      ) {
        workNoteNavigationLog = log;
        break;
      }
    }
  }
  const segments: { type: 'thoughts' | 'ask_user' | 'status'; logs?: any[]; log?: any; notice?: AgentRunNotice; phaseKey?: string }[] = [];
  let currentThoughts: any[] = [];
  const segmentIdentity = (seg: { logs?: any[]; log?: any }, fallback: number) => {
    const anchor = seg.log || seg.logs?.[0];
    const primary = String(
      anchor?._feedPresentationId ??
      anchor?.traceId ??
      anchor?.id ??
      anchor?._traceIdx ??
      anchor?.thoughtId ??
      anchor?.noteId ??
      anchor?.responseKey ??
      anchor?.steeringId ??
      ''
    ).trim();
    if (primary) return `${ String(anchor?.type || 'segment') }:${ primary }`;
    const timeAnchor = anchor?.startTime ?? anchor?.timestamp ?? fallback;
    return `${ String(anchor?.type || 'segment') }:${ String(timeAnchor) }`;
  };

  visibleWorkLogs.forEach(log => {
    if (isInternalStatusThought(log)) {
      const notice = getAgentRunNotice(log);
      if (!notice) return;
      if (currentThoughts.length > 0) {
        segments.push({ type: 'thoughts', logs: currentThoughts });
        currentThoughts = [];
      }
      segments.push({ type: 'status', log, notice });
    } else if (log.type === 'context_compaction') {
      // Keep compaction in chronological order inside the current work sequence.
      currentThoughts.push(log);
    } else if (isAskUserPrompt(log)) {
      if (pinnedQuestionKeys?.has(getAskUserResponseKey(log))) return;
      if (currentThoughts.length > 0) {
        segments.push({ type: 'thoughts', logs: currentThoughts });
        currentThoughts = [];
      }
      segments.push({ type: 'ask_user', log });
    } else {
      let isValid = true;
      if (log.type === 'work_note') {
        const text = String(log.text || '').trim();
        if (!text) isValid = false;
      }

      if (isValid) {
        currentThoughts.push(log);
      }
    }
  });

  const groupIsThinking = isTurnWorkActive(
    // The live transport can remain active for a short interval while the
    // primary thinking flag catches up. Treat either signal as authoritative
    // so the work indicator does not blink during that handoff.
    isThinkingTurn || isLiveSessionActive,
    hasSettledAnswer,
    [...standardLogs, ...liveActionLogs],
  );

  if (currentThoughts.length > 0 || (groupIsThinking && !displayFinalAnswer)) {
    segments.push({ type: 'thoughts', logs: currentThoughts });
  }

  const groupTerminalEndedAt = [...standardLogs, ...liveActionLogs].reduce((earliest: number | null, log: any) => {
    if (!isTerminalWorkTrace(log)) return earliest;
    const timestamp = normalizeWorkTimestamp(log?.endTime ?? log?.timestamp);
    return timestamp === null ? earliest : earliest === null ? timestamp : Math.min(earliest, timestamp);
  }, null);

  // A live empty phase must keep its mount when its first trace arrives, but
  // later phases should not be keyed only by their ordinal. A delayed status,
  // question or compaction event can be inserted earlier in the timeline;
  // ordinal-only keys then remount every later Worked section and make stable
  // rows appear to close/reopen. Anchor each later phase to the immutable
  // chronological separator that owns it.
  let precedingPhaseBoundary = 'root';
  let thoughtPhaseOrdinal = 0;
  segments.forEach((segment, index) => {
    if (segment.type === 'thoughts') {
      segment.phaseKey = thoughtPhaseOrdinal === 0
        ? 'root'
        : `after-${ precedingPhaseBoundary }`;
      thoughtPhaseOrdinal += 1;
      return;
    }
    precedingPhaseBoundary = segmentIdentity(segment, index);
  });

  // Helper-only groups (done markers, raw tool results, retry bookkeeping,
  // cancelled placeholders) have no visual row. Do not leave an empty
  // assistant container and its margin in the primary transcript.
  if (segments.length === 0 && tailRunNotices.length === 0 && !displayFinalAnswer) {
    return null;
  }

  return (
    <div className="eterx-feed-entry" data-message-role="assistant" data-date-divider={dateLabel ? 'true' : undefined}>
      {dateLabel && <ChatDateDivider label={dateLabel} />}
    <div
      data-chat-group-index={groupIdx}
      data-live={groupIsThinking ? 'true' : undefined}
      className="eterx-chat-message-group w-full flex flex-col mb-8 scroll-m-20 relative"
    >
      {segments.map((seg, segIdx) => {
        if (seg.type === 'status' && seg.notice) {
          const statusKey = segmentIdentity(seg, segIdx);
          return <AgentRunStatusNotice key={`status-${statusKey}`} notice={seg.notice} citationSourceId={`notice:${statusKey}`} />;
        }
        if (seg.type === 'ask_user') {
          const status = getAskUserStatus(seg.log);
          return <AskUserTraceCard key={`ask-${getAskUserResponseKey(seg.log)}`} log={seg.log}
            status={status === 'pending' && !isThinkingTurn && !isLiveSessionActive ? 'closed' : status}
            onAnswer={onAnswerAskUser} />;
        }

        // The first live phase exists before its first event. Keep its ordinal
        // identity when that event arrives so React fills the existing Worked
        // container instead of replacing it with a newly keyed subtree.
        const thoughtPhaseKey = `thoughts-phase-${ seg.phaseKey || 'root' }`;
        const isLastThoughts = segIdx === segments.length - 1 || segments.slice(segIdx + 1).every(s => s.type !== 'thoughts');
        const stepCount = countVisibleWorkflowActions([
          ...(seg.logs || []),
          ...(isLastThoughts ? liveActionLogs : []),
        ]);
        const nextBoundary = segments[segIdx + 1]?.log;
        const phaseEndedAt = normalizeWorkTimestamp(nextBoundary?.startTime ?? nextBoundary?.timestamp);
        const answerEndedAt = hasSettledAnswer
          ? normalizeWorkTimestamp(displayFinalAnswer?.endTime ?? displayFinalAnswer?.timestamp)
          : null;
        // A question/status closes only its preceding section. Do not charge
        // user response time or later phases to every earlier Worked label.
        // The first terminal boundary wins over delayed reconnect notices.
        const endCandidates = [phaseEndedAt, groupTerminalEndedAt, answerEndedAt]
          .filter((value): value is number => value !== null);
        const terminalTurnEndedAt = endCandidates.length ? Math.min(...endCandidates) : null;

        // A settled or streaming direct answer may have a provider narration
        // row but no actual workflow action. Keep that answer on the normal
        // answer surface instead of manufacturing a thought-sequence card.
        if (stepCount === 0 && (seg.logs || []).length === 0 && !(groupIsThinking && isLastThoughts)) return null;

        return (
          <ThoughtSequence
            key={thoughtPhaseKey}
            logs={seg.logs || []}
            liveLogs={isLastThoughts ? liveActionLogs : []}
            isTurnNavigationWorkNote={Boolean(workNoteNavigationLog && (seg.logs || []).some((log: any) =>
              log === workNoteNavigationLog || (
                workNoteNavigationLog._feedPresentationId &&
                log?._feedPresentationId === workNoteNavigationLog._feedPresentationId
              )
            ))}
            isThinking={groupIsThinking && isLastThoughts}
            isLast={isLastThoughts}
            hasSettledAnswer={hasSettledAnswer}
            showLiveIndicator={!displayFinalAnswer && segIdx === segments.length - 1}
            showInitialPendingIndicator={segIdx === 0 && showInitialPendingIndicator}
            subscriptionProvider={segIdx === 0 ? subscriptionProvider : undefined}
            stepCount={stepCount}
            turnStartedAt={seg.phaseKey === 'root' ? turnStartedAt : undefined}
            turnEndedAt={terminalTurnEndedAt}
            onOpenAgentTeam={onOpenAgentTeam}
            subAgentAssetIndexes={subAgentAssetIndexes}
            isSubAgentTab={isSubAgentTab}
            isAgentBuilder={isAgentBuilder}
            onEditUserMessage={onEditUserMessage}
          />
        );
      })}

      {displayFinalAnswer && (
        <div data-chat-turn-answer-anchor="true" className="eterx-assistant-answer w-full group/assistant mt-0 [&_.professional-thought>*:first-child]:!mt-0">

          <div className="relative group/thought">
            <div
              data-thread-find-text="true"
              data-assistant-citation-source={String(displayFinalAnswer.answerId || displayFinalAnswer.id || group[0]?.runId || group[0]?.turnId || displayFinalAnswer._feedPresentationId || turnStartedAt || groupIdx)}
              data-assistant-citation-label="Reply"
              className={`eterx-assistant-answer-body ${ isAnswerActivelyTyping ? 'eterx-assistant-live-text' : '' } text-[13.5px] leading-[1.56] text-[#F2F0EC] font-sans relative`}
            >
              <ProfessionalThought
                text={displayFinalAnswer.text}
                playbackId={getTextPlaybackId(displayFinalAnswer)}
                // A completed answer must stay in the answer surface even if
                // a late trace event keeps the turn marked as active. Using
                // the turn flag here made direct answers look like thoughts
                // and incorrectly showed the thinking treatment around
                // citations and other answer markdown.
                isLatest={shouldAnimateAnswerReveal}
                isThinking={shouldAnimateAnswerReveal}
                variant="answer"
                updatedAt={shouldAnimateAnswerReveal ? displayFinalAnswer.timestamp : undefined}
                reveal={shouldAnimateAnswerReveal}
                suffix={!isAnswerActivelyTyping ? (
                  <>
                  {!groupIsThinking && hasSettledAnswer && (
                    <div className="contents" data-thread-find-ignore="true">
                      <TurnChangesCard
                        logs={[...group, ...standardLogs]}
                        turnId={String(group[0]?.turnId || group[0]?.runId || group[0]?._feedPresentationId || turnStartedAt || group[0]?.timestamp || groupIdx)}
                      />
                    </div>
                  )}
                  <div data-thread-find-ignore="true" className="eterx-answer-footer mt-3 flex min-h-8 w-full items-center justify-start border-t border-white/[0.045] pt-2">
                    <div className={`flex items-center gap-0 transition-opacity duration-150 ${ isSubAgentTab ? 'opacity-70 hover:opacity-100 focus-within:opacity-100' : 'opacity-0 group-hover/thought:opacity-100 focus-within:opacity-100' }`}>
                      <NakedCopyButton content={displayFinalAnswer.text} />
                      {onEditUserMessage && (
                        <Tooltip text="Edit in composer">
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              onEditUserMessage(displayFinalAnswer.text);
                            }}
                            className="rounded-[8px] p-[6px] text-[#746F67] transition-colors hover:bg-white/[0.045] hover:text-[#DAD4CA]"
                            aria-label="Edit answer in composer"
                          >
                            <MessageSquarePlus className="w-[15px] h-[15px]" />
                          </button>
                        </Tooltip>
                      )}
                      {onForkFromAnswer && !isSubAgentTab && !groupIsThinking && hasSettledAnswer && (() => {
                        const forkKey = String(displayFinalAnswer.answerId || displayFinalAnswer.id || group[0]?.runId || group[0]?.turnId || displayFinalAnswer._feedPresentationId || '');
                        if (!forkKey) return null;
                        return (
                          <Tooltip text={forkDisabled ? 'Wait for this chat to finish' : 'Fork chat from here'}>
                            <button
                              type="button"
                              disabled={forkDisabled}
                              onClick={(event) => {
                                event.stopPropagation();
                                onForkFromAnswer(forkKey);
                              }}
                              className="rounded-[8px] p-[6px] text-[#746F67] transition-colors hover:bg-white/[0.045] hover:text-[#DAD4CA] disabled:opacity-40 disabled:cursor-default"
                              aria-label="Fork chat from here"
                            >
                              <GitFork className="w-[15px] h-[15px]" />
                            </button>
                          </Tooltip>
                        );
                      })()}
                      {formatShortTime(displayFinalAnswer.endTime ?? displayFinalAnswer.timestamp) && (
                        <span className="eterx-chat-message-time eterx-professional-number ml-1 text-[11px] font-[550] leading-none tracking-[-0.015em] text-[#746F67] select-none whitespace-nowrap">
                          {formatShortTime(displayFinalAnswer.endTime ?? displayFinalAnswer.timestamp)}
                        </span>
                      )}
                      {showTokenCount && answerTokenUsage.receipts > 0 && (
                        <span className="eterx-professional-number ml-1.5 inline-flex items-center gap-1.5 text-[11px] font-medium leading-none text-[#746F67] select-none whitespace-nowrap" title="Provider-reported token usage across this run. Cached prompt tokens are included in input.">
                          <span>Input {answerTokenUsage.inputMeasured ? formatProviderTokenCount(answerTokenUsage.input) : '—'}</span>
                          <span className="text-[#514D47]" aria-hidden="true">|</span>
                          <span>Output {answerTokenUsage.outputMeasured ? formatProviderTokenCount(answerTokenUsage.output) : '—'}</span>
                          {answerTokenUsage.cacheHitRate != null && (
                            <span className="hidden sm:inline" title={`${answerTokenUsage.cached.toLocaleString()} of ${answerTokenUsage.cacheMeasuredInput.toLocaleString()} measured input tokens served from cache`}>
                              · Cached {(answerTokenUsage.cacheHitRate * 100).toFixed(1)}%
                            </span>
                          )}
                          {!answerTokenUsage.inputMeasured && !answerTokenUsage.outputMeasured && <span>Total {formatProviderTokenCount(answerTokenUsage.total)}</span>}
                        </span>
                      )}
                    </div>
                  </div>
                  </>
                ) : undefined}
              />
            </div>
          </div>
        </div>
      )}

      {tailRunNotices.map((entry, index) => {
        const tailKey = segmentIdentity({ log: entry.log }, index);
        return (
          <AgentRunStatusNotice
            key={`tail-status-${ tailKey }`}
            notice={entry.notice}
            citationSourceId={`notice:tail:${tailKey}`}
          />
        );
      })}
      {!displayFinalAnswer && !groupIsThinking && groupTerminalEndedAt !== null && (
        <TurnChangesCard
          logs={[...group, ...standardLogs]}
          turnId={String(group[0]?.turnId || group[0]?.runId || group[0]?._feedPresentationId || turnStartedAt || group[0]?.timestamp || groupIdx)}
        />
      )}
    </div>
    </div>
  );
}, (previous, next) => {
  if (previous.groupIdx !== next.groupIdx) return false;
  if (previous.liveFrame !== next.liveFrame || previous.onTextPaint !== next.onTextPaint) return false;
  if (previous.arrivingFromComposer !== next.arrivingFromComposer) return false;
  if (previous.showInitialPendingIndicator !== next.showInitialPendingIndicator) return false;
  if (previous.subscriptionProvider !== next.subscriptionProvider) return false;
  if (previous.dateLabel !== next.dateLabel) return false;
  if (previous.turnStartedAt !== next.turnStartedAt) return false;
  if (previous.isThinkingTurn !== next.isThinkingTurn) return false;
  if (previous.isLiveSessionActive !== next.isLiveSessionActive) return false;
  if (previous.suppressInitialReveal !== next.suppressInitialReveal) return false;
  if (previous.isCompressed !== next.isCompressed) return false;
  if (previous.isSubAgentTab !== next.isSubAgentTab) return false;
  if (previous.isAgentBuilder !== next.isAgentBuilder) return false;
  if (previous.showTokenCount !== next.showTokenCount) return false;
  if (previous.onOpenAgentTeam !== next.onOpenAgentTeam) return false;
  if (previous.subAgentAssetIndexes !== next.subAgentAssetIndexes) return false;
  if (previous.onAnswerAskUser !== next.onAnswerAskUser) return false;
  if (previous.pinnedQuestionKeys !== next.pinnedQuestionKeys && previous.group.some(isAskUserPrompt)) return false;
  if (previous.onEditUserMessage !== next.onEditUserMessage) return false;
  if (previous.onRewind !== next.onRewind || previous.rewindDisabled !== next.rewindDisabled) return false;
  if (previous.onForkFromAnswer !== next.onForkFromAnswer || previous.forkDisabled !== next.forkDisabled) return false;
  if (previous.onJumpToCitation !== next.onJumpToCitation) return false;
  if (previous.setPreviewUserMessage !== next.setPreviewUserMessage) return false;
  if (previous.group === next.group) return true;
  if (previous.group.length !== next.group.length) return false;

  for (let index = 0; index < previous.group.length; index += 1) {
    if (!haveSameRenderedLog(previous.group[index], next.group[index])) return false;
  }
  return true;
});

// Build the excerpt only for a marker that receives hover or keyboard focus.
function turnPreview(nextGroup: any[], isSubAgentTab: boolean) {
  const answerLog = nextGroup.length > 0
    ? nextGroup.findLast(log => log?.type === 'answer' && log.text && !getAnswerFailureStatus(log))
    : undefined;
  const workNoteLog = !answerLog && nextGroup.length > 0
    ? nextGroup.findLast((log: any) =>
        log?.type === 'work_note' &&
        String(log.text || '').trim() &&
        isLiveUserVisibleTrace(log) &&
        !isHiddenStatusOnlyLog(log) &&
        (isSubAgentTab || getFeedNarrativeOwner(log) === 'main')
      )
    : undefined;
  const previewLog = answerLog || workNoteLog;
  return String(previewLog?.text || '')
    .replace(/<\/?(?:thought|work_note)>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+)/g, ' ')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 420);
}

const getGroupDateKey = (group: any[]): string => {
  for (const log of group) {
    const raw = log?.timestamp ?? log?.startTime ?? log?.endTime;
    const ts = normalizeWorkTimestamp(raw);
    if (ts !== null) {
      const d = new Date(ts);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
  }
  return '';
};

const dividerFormats = new Map<boolean, Intl.DateTimeFormat>();
const formatDateLabel = (dateKey: string): string => {
  if (!dateKey) return '';
  const [year, month, day] = dateKey.split('-').map(Number);
  const today = new Date();
  const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const yesterdayKey = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
  if (dateKey === todayKey) return 'Today';
  if (dateKey === yesterdayKey) return 'Yesterday';
  const isThisYear = year === today.getFullYear();
  let formatter = dividerFormats.get(isThisYear);
  if (!formatter) {
    // The key already represents a local calendar date.
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric',
      year: isThisYear ? undefined : 'numeric',
    });
    dividerFormats.set(isThisYear, formatter);
  }
  return formatter.format(Date.UTC(year, month - 1, day));
};

const ChatDateDivider = React.memo(({ label }: { label: string }) => (
  <div
    aria-label={label}
    className="eterx-date-divider flex w-full items-center gap-3 py-2 my-1 select-none"
  >
    <span className="h-px flex-1 bg-gradient-to-r from-transparent to-[var(--border)] opacity-40" />
    <span className="shrink-0 text-[11px] font-medium tracking-[0.02em] text-[var(--muted-foreground)] opacity-60 leading-none">
      {label}
    </span>
    <span className="h-px flex-1 bg-gradient-to-l from-transparent to-[var(--border)] opacity-40" />
  </div>
));

function ChatModelHandoffDivider({ handoff }: { handoff: ChatModelHandoff }) {
  const { fromModel: previous, toModel: next } = handoff;
  return (
    <div className="eterx-chat-model-handoff">
      <div className="eterx-chat-model-handoff-label">
        <span className="eterx-chat-model-handoff-part">
          <ArrowLeftRight size={14} aria-hidden="true" />
          Context handoff
        </span>
        <span className="eterx-chat-model-handoff-part eterx-chat-model-handoff-previous">
          <ModelProviderIconAsset provider={previous.provider} className="size-4 shrink-0" />
          {subscriptionModelLabel(previous.provider, previous.modelId) || formatModelName(previous.modelId)}
        </span>
        <ArrowRight size={14} aria-hidden="true" />
        <span className="eterx-chat-model-handoff-part">
          <ModelProviderIconAsset provider={next.provider} className="size-4 shrink-0" />
          {subscriptionModelLabel(next.provider, next.modelId) || formatModelName(next.modelId)}
        </span>
      </div>
    </div>
  );
}

const ChatFeedContent = React.memo<ChatFeedProps>(({
  workspaceOwner,
  liveFrame,
  onRewind, rewindDisabled,
  onForkFromAnswer, forkDisabled, forkedFrom, onOpenChat,
  scrollContainerId = 'chat-container',
  focusedQuestion,
  arrivingComposerRunId,
  arrivingFollowUpId,
  ref, traceLogs: incomingTraceLogs, chatId, isThinking, setSidebarOpen, sidebarOpen, onScrollPositionChange, getInitialScrollPosition, isCompressed = false, onOpenAgentTeam, subAgentAssetIndexes, isFeedActivityPaused = false, onAnswerAskUser, onEditUserMessage, isSubAgentTab = false, liveState, isConversationLoading = false, conversationLoadingLabel, workspacePath, media, modelSelection
}) => {
  const isAgentBuilderFeed = String(chatId || '').startsWith('agent_builder_');
  const questionSource = useLiveChat(focusedQuestion?.ledger, focusedQuestion?.chatId || '');
  const focusedRequest = focusedQuestion && questionSource
    ? readFocusTrace(questionSource.traceLogs).pendingQuestions.get(focusedQuestion.responseKey)
    : undefined;
  useEffect(() => {
    if (focusedQuestion && !focusedRequest) focusedQuestion.onHide();
  }, [focusedQuestion, focusedRequest]);
  const workspaceLogs = useTraceSelection(incomingTraceLogs, isWorkspaceTouchTrace);
  const localFilePaths = useMemo(() => collectWorkspaceTouches(workspaceLogs, chatId || '', workspacePath)
    .filter(item => item.kind === 'file').map(item => item.path), [workspaceLogs, chatId, workspacePath]);
  const steeringDelivery = useMemo(() => {
    const logs = Array.isArray(incomingTraceLogs) ? incomingTraceLogs : [];
    // Saved picker changes predate runtime-derived handoffs.
    return projectSteeringDelivery(logs.filter(log => log?.type !== 'model_handoff'));
  }, [incomingTraceLogs]);
  // The selected chat ledger is already normalized and owner-stamped upstream.
  // Do not delete rows again at presentation time: a briefly stale owner field
  // used to make a query, Thought, or action vanish while the ledger repaired.
  const traceLogs = useMemo(
    () => normalizeInternalUserActionLogs(
      settleFeedTraceLifecycles(ensureStableFeedPresentationIds(
        recoverMissingUserTurnBoundaries(
          steeringDelivery.timeline
            .filter(log => !isProviderBootstrapTrace(log) && !(
              log?.type === 'progress' && String(log?.text || '').startsWith('This chat history differs from its saved working context.')
            )),
        ),
        chatId || undefined,
      )),
    ),
    [steeringDelivery.timeline, chatId]
  );
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const navContainerRef = useRef<HTMLDivElement>(null);
  const [navOverflow, setNavOverflow] = useState({ top: false, bottom: false });
  const updateNavOverflow = useCallback(() => {
    const list = navContainerRef.current;
    if (!list) return;
    const top = list.scrollTop > 1;
    const bottom = list.scrollHeight - list.clientHeight - list.scrollTop > 1;
    setNavOverflow(previous => previous.top === top && previous.bottom === bottom
      ? previous : { top, bottom });
  }, []);
  const previewCloseButtonRef = useRef<HTMLButtonElement>(null);
  const previewRestoreFocusRef = useRef<HTMLElement | null>(null);
  const previewTitleId = React.useId();
  const [showTokenCount, setShowTokenCount] = useState(false);
  const [showThinkingInContainer, setShowThinkingInContainer] = useState(true);

  // Apply a loaded preference before paint when the feed mounts.
  React.useLayoutEffect(() => {
    const refreshChatDisplayPreferences = () => {
      try {
        const saved = JSON.parse(appStorage.getItem('eterx_settings') || '{}');
        setShowTokenCount(saved?.showTokenCount === true);
        setShowThinkingInContainer(saved?.showThinkingInContainer !== false);
      } catch {
        setShowTokenCount(false);
        setShowThinkingInContainer(true);
      }
    };
    refreshChatDisplayPreferences();
    void appStorageReady.then(refreshChatDisplayPreferences);
    window.addEventListener('eterx-settings-updated', refreshChatDisplayPreferences);
    window.addEventListener('eterx-folder-storage-updated', refreshChatDisplayPreferences);
    window.addEventListener(FOLDER_STORAGE_READY_EVENT, refreshChatDisplayPreferences);
    return () => {
      window.removeEventListener('eterx-settings-updated', refreshChatDisplayPreferences);
      window.removeEventListener('eterx-folder-storage-updated', refreshChatDisplayPreferences);
      window.removeEventListener(FOLDER_STORAGE_READY_EVENT, refreshChatDisplayPreferences);
    };
  }, []);

  // Keep the presentation state alive through the short handoff between the
  // renderer's running flag, transport state, and the next trace batch. A
  // query should not lose its status pill just because those signals commit
  // on adjacent render frames.
  const orderedTraceLogs = useMemo(() => {
    // Ownership must be restored before semantic deduplication. Otherwise an
    // old unscoped/live delivery appended after a newer query can be compared
    // against that newer turn and either merge with it or render beneath it.
    const surfaceOwnedLogs = isSubAgentTab
      ? traceLogs
      : traceLogs.filter(log => !(
          log?.type === 'user_action' &&
          log?.directToSubAgent === true &&
          Boolean(log?.subAgentId || log?.subAgentChatId || log?.subAgent)
        ));
    const ownershipOrdered = orderFeedTimelineLogs(surfaceOwnedLogs);
    const firstDeduped = dedupeFeedLogs(ownershipOrdered);
    const boundaryReconciled = orderFeedTimelineLogs(firstDeduped);
    if (
      boundaryReconciled.length === firstDeduped.length
      && boundaryReconciled.every((item, idx) => item === firstDeduped[idx])
    ) {
      return firstDeduped;
    }
    return dedupeFeedLogs(boundaryReconciled);
  }, [isSubAgentTab, traceLogs]);
  // An open microphone is not unfinished work. Only a current transcript or
  // action can give Live ownership of a working indicator in the feed.
  const liveTransportActive = !isSubAgentTab && !isFeedActivityPaused
    && liveState !== undefined && liveState !== 'idle' && liveState !== 'error'
    && orderedTraceLogs.some(log => log?.isLive === true && !log?._liveCommitKey
      && (log.isStreaming === true || log.isLiveTyping === true) && isFeedTraceOpen(log));
  const rawTransportActive = !isFeedActivityPaused && Boolean(isThinking || liveTransportActive);
  const activeFeedBoundaryIndex = useMemo(() => {
    let latestBoundaryIndex = -1;
    for (let index = orderedTraceLogs.length - 1; index >= 0; index -= 1) {
      if (isFeedTurnBoundary(orderedTraceLogs[index])) {
        latestBoundaryIndex = index;
        break;
      }
    }
    if (isThinking && !isSubAgentTab && orderedTraceLogs[latestBoundaryIndex]?.isLive === true) {
      // Voice conversation can continue beside an existing task. Its newer
      // user boundary must not steal that task's activity indicator.
      for (let index = latestBoundaryIndex - 1; index >= 0; index -= 1) {
        const log = orderedTraceLogs[index];
        if (isFeedTurnBoundary(log) && log?.isLive !== true && log?._queuedFollowUp !== true) return index;
      }
    }
    if (!rawTransportActive || latestBoundaryIndex < 0 || orderedTraceLogs[latestBoundaryIndex]?._queuedFollowUp !== true) {
      return latestBoundaryIndex;
    }
    // A queued successor is visible but does not own the currently running
    // transport yet. Keep the active lifecycle on the newest non-queued,
    // non-terminal predecessor until the successor's canonical user_action
    // clears its queue marker.
    let ended = false;
    for (let index = latestBoundaryIndex - 1; index >= 0; index -= 1) {
      const log = orderedTraceLogs[index];
      if (isFeedTurnBoundary(log)) {
        if (!ended && log?._queuedFollowUp !== true) return index;
        ended = false;
      } else {
        ended ||= isTerminalWorkTrace(log) || (log?.type === 'answer' && isSettledAnswerTrace(log));
      }
    }
    return latestBoundaryIndex;
  }, [isThinking, isSubAgentTab, orderedTraceLogs, rawTransportActive]);
  const activeFeedTurnLogs = useMemo(() => {
    const start = activeFeedBoundaryIndex >= 0 ? activeFeedBoundaryIndex : 0;
    let end = start + 1;
    while (end < orderedTraceLogs.length && !isFeedTurnBoundary(orderedTraceLogs[end])) end++;
    return orderedTraceLogs.slice(start, end);
  }, [activeFeedBoundaryIndex, orderedTraceLogs]);
  const activeFeedRunLogs = useMemo(() => {
    const boundary = activeFeedTurnLogs.find(isFeedTurnBoundary);
    const boundaryTurnId = String(boundary?.turnId || '').trim();
    const boundaryRunId = String(boundary?.runId || '').trim();
    if (!boundaryTurnId && !boundaryRunId) return activeFeedTurnLogs;
    return activeFeedTurnLogs.filter(log => {
      const logTurnId = String(log?.turnId || '').trim();
      const logRunId = String(log?.runId || '').trim();
      if (boundaryTurnId && logTurnId) return boundaryTurnId === logTurnId;
      if (boundaryRunId && logRunId) return boundaryRunId === logRunId;
      return true;
    });
  }, [activeFeedTurnLogs]);
  const activeTurnHasTerminalTrace = useMemo(
    () => activeFeedRunLogs.some(isTerminalWorkTrace),
    [activeFeedRunLogs],
  );
  const activeTurnHasFinalAnswer = useMemo(
    () => hasSettledFeedAnswer(activeFeedRunLogs, rawTransportActive),
    [activeFeedRunLogs, rawTransportActive],
  );
  const activeBoundary = activeFeedTurnLogs.find(isFeedTurnBoundary);
  const pendingQuestionLogs = useMemo(() => {
    if (activeTurnHasTerminalTrace || activeTurnHasFinalAnswer) return [];
    const runId = activeBoundary?.runId;
    const pending = runId
      ? orderedTraceLogs.filter(log => (log?.runId === runId || log?.rootRunId === runId) && isPendingAskUser(log))
      : activeFeedRunLogs.filter(isPendingAskUser);
    return Array.from(new Map(pending.map(log => [getAskUserResponseKey(log), log])).values());
  }, [activeBoundary, activeFeedRunLogs, activeTurnHasTerminalTrace, activeTurnHasFinalAnswer, orderedTraceLogs]);
  const pinnedQuestionKeys = useMemo(() => new Set(pendingQuestionLogs.map(getAskUserResponseKey)), [pendingQuestionLogs]);
  const waitingForQuestion = pendingQuestionLogs.some(log => log.behavior !== 'continue');
  const focusedLocalKey = focusedQuestion?.chatId === chatId && focusedRequest && pinnedQuestionKeys.has(focusedQuestion.responseKey)
    ? focusedQuestion.responseKey : undefined;
  const hasQuestionDock = pendingQuestionLogs.length > 0 || Boolean(focusedRequest);
  const activityScope = `${ String(chatId || 'chat') }::${ String(
    activeBoundary?._feedBoundaryId || activeBoundary?.id || activeBoundary?.steeringId || activeBoundary?.turnId || activeBoundary?.runId || 'preamble'
  ) }::occurrence:${ activeFeedBoundaryIndex }`;
  const [transportHandoff, setTransportHandoff] = useState({ scope: '', active: false });
  useEffect(() => {
    if (activeTurnHasTerminalTrace || activeTurnHasFinalAnswer || isFeedActivityPaused
      || (activeBoundary?.isLive === true && !liveTransportActive)) {
      setTransportHandoff(current => current.scope === activityScope && !current.active
        ? current : { scope: activityScope, active: false });
      return;
    }
    if (rawTransportActive) {
      setTransportHandoff(current => current.scope === activityScope && current.active
        ? current : { scope: activityScope, active: true });
      return;
    }
    // A false transport frame is not a lifecycle boundary. Keep the current
    // turn latched until an explicit answer/terminal event proves it ended.
    setTransportHandoff(current => current.scope === activityScope
      ? current
      : { scope: activityScope, active: false });
  }, [activeBoundary, activeTurnHasFinalAnswer, activeTurnHasTerminalTrace, activityScope, isFeedActivityPaused, liveTransportActive, rawTransportActive]);
  const transportHandoffActive = transportHandoff.scope === activityScope && transportHandoff.active;
  const feedWorkActive = !activeTurnHasTerminalTrace && !activeTurnHasFinalAnswer && (
    rawTransportActive || transportHandoffActive
  );

  const previousGroups = useRef<any[][]>([]);
  const groups = useMemo(() => {
    const nextGroups: any[][] = [];
    let currentGroup: any[] = [];
    const isVisibleUserBoundary = isFeedTurnBoundary;

    orderedTraceLogs.forEach(log => {
      if (isVisibleUserBoundary(log)) {
        // Preserve orphaned/recovered preamble activity as its own historical
        // group. Dropping it here hid real rows; appending it later made old
        // work look as though it belonged to the next query.
        if (currentGroup.length > 0) nextGroups.push(currentGroup);
        nextGroups.push([log]);
        currentGroup = [];
      } else {
        // orderFeedTimelineLogs already placed every owned or timestamped
        // event immediately after its user boundary. Group sequentially so a
        // reused run ID cannot redirect an earlier query into a later group.
        currentGroup.push(log);
      }
    });
    if (currentGroup.length > 0) nextGroups.push(currentGroup);

    // Install the pending assistant group beside the boundary that owns the
    // active transport. A visible queued successor can be newer than that
    // boundary and must not steal or hide the predecessor's live lifecycle.
    if (feedWorkActive && activeBoundary) {
      // `activeBoundary` is an object from orderedTraceLogs, and therefore an
      // exact occurrence identity. A string boundary ID is not: malformed
      // providers can reuse it on a third query. Selecting by ID attached the
      // live placeholder/work stream to the first matching historical turn.
      const boundaryGroupIndex = nextGroups.findIndex(group => group[0] === activeBoundary);
      if (boundaryGroupIndex >= 0) {
        const nextGroup = nextGroups[boundaryGroupIndex + 1];
        if (!nextGroup || isVisibleUserBoundary(nextGroup[0])) {
          nextGroups.splice(boundaryGroupIndex + 1, 0, []);
        }
      }
    }

    // Ordering preserves unchanged row objects. Retain their group arrays as
    // well so historical message cards skip deep comparison and rendering.
    const stableGroups = nextGroups.map((group, index) => {
      const previous = previousGroups.current[index];
      return previous && previous.length === group.length && group.every((log, row) => log === previous[row])
        ? previous : group;
    });
    previousGroups.current = stableGroups;
    return stableGroups;
  }, [activeBoundary, feedWorkActive, orderedTraceLogs]);
  const activeWorkGroupIndex = useMemo(() => {
    if (!feedWorkActive || !activeBoundary) return -1;
    const boundaryGroupIndex = groups.findIndex(group => group[0] === activeBoundary);
    return boundaryGroupIndex >= 0 ? boundaryGroupIndex + 1 : -1;
  }, [activeBoundary, feedWorkActive, groups]);

  const [activeTurnIdx, setActiveTurnIdx] = useState<number>(0);
  // A conversation's mount identity comes from its owner, never from a live
  // trace. Optimistic and persisted versions of the first event can carry
  // different IDs; deriving this key from that event remounted the full feed
  // during reconciliation and discarded scroll/expansion state.
  const conversationIdentity = String(chatId || 'new-chat');

  const userTurns = useMemo(() => {
    let turnNumber = 0;
    return groups.map((g, idx) => {
      if (
        (g[0]?.type === 'user_action' || g[0]?.type === 'steering_received') &&
        !isHiddenRecoveredUserBoundary(g[0])
      ) {
        const nextGroup = groups[idx + 1] || [];
        const hasAssistantGroup = nextGroup.length > 0 && !isFeedTurnBoundary(nextGroup[0]);
        const firstAttachment = g[0]?.attachments?.[0];
        const attachmentName = firstAttachment?.name || firstAttachment?.file?.name || null;
        return {
          idx,
          turnNumber: ++turnNumber,
          responseIdx: hasAssistantGroup ? idx + 1 : null,
          userText: getVisibleUserBoundaryText(g[0]),
          attachmentName
        };
      }
      return null;
    }).filter(turn => turn !== null);
  }, [groups]);
  const railTurns = userTurns.length > MAX_TURN_NAV_ITEMS
    ? [userTurns[0], ...userTurns.slice(1 - MAX_TURN_NAV_ITEMS)]
    : userTurns;

  const getTurnNavigationTarget = (container: HTMLElement, turn: { idx: number; responseIdx?: number | null }) => {
    const responseGroup = typeof turn.responseIdx === 'number'
      ? container.querySelector<HTMLElement>(`[data-chat-group-index="${ turn.responseIdx }"]`)
      : null;
    return responseGroup?.querySelector<HTMLElement>('[data-chat-turn-answer-anchor]')
      || responseGroup?.querySelector<HTMLElement>('[data-chat-turn-work-note-anchor]')
      || container.querySelector<HTMLElement>(`[data-chat-group-index="${ turn.idx }"]`);
  };

  useEffect(() => {
    const navContainer = navContainerRef.current;
    const activeEl = navContainerRef.current?.querySelector<HTMLElement>(`[data-turn-index="${ activeTurnIdx }"]`);
    if (!activeEl || !navContainer) return;

    // Keep the turn marker visible by scrolling only its small navigation rail.
    // Element.scrollIntoView() also scrolls ancestor containers and could move
    // the main chat while the user was reading it.
    const itemTop = activeEl.offsetTop;
    const itemBottom = itemTop + activeEl.offsetHeight;
    const visibleTop = navContainer.scrollTop + 18;
    const visibleBottom = navContainer.scrollTop + navContainer.clientHeight - 18;
    if (itemTop < visibleTop) navContainer.scrollTop = Math.max(0, itemTop - 18);
    else if (itemBottom > visibleBottom) navContainer.scrollTop = itemBottom - navContainer.clientHeight + 18;
    updateNavOverflow();
  }, [activeTurnIdx, userTurns.length, conversationIdentity, updateNavOverflow]);

  useEffect(() => {
    const list = navContainerRef.current;
    if (!list) return;
    updateNavOverflow();
    const observer = new ResizeObserver(updateNavOverflow);
    observer.observe(list);
    return () => observer.disconnect();
  }, [userTurns.length, conversationIdentity, updateNavOverflow]);
  const previewScrollRef = useRef<HTMLDivElement>(null);
  const feedContentRef = useRef<HTMLDivElement>(null);
  const hasFeedContent = traceLogs.length > 0 || steeringDelivery.pending.length > 0;
  const prevTraceActivityRef = useRef('');
  const shouldAutoFollowRef = useRef(false);
  const userScrollIntentUntilRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const lastFaceTraceRef = useRef('');
  const lastFaceLiveNotifyAtRef = useRef(0);
  const scrollUpdateFrameRef = useRef<number | null>(null);
  const bottomFollow = useBottomFollow(scrollContainerRef);
  const restoredScrollIdentityRef = useRef<string | null>(null);
  const [previewUserMessage, setPreviewUserMessage] = useState<{ text: string; index: number } | null>(null);
  const workspaceVisible = useWorkspacePaneVisible();
  useLiveFeedFlow(feedContentRef, hasFeedContent && feedWorkActive && workspaceVisible, conversationIdentity);
  const [hoveredTurn, setHoveredTurn] = useState<{ turn: any; rect: DOMRect } | null>(null);
  const lastRow = groups.at(-1)?.at(-1);
  const streamingGroup = lastRow?.ownerChatId === chatId && liveFrame?.owns(lastRow) ? liveFrame : undefined;
  const hoveredTurnHideTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showHoveredTurn = useCallback((next: { turn: any; rect: DOMRect }) => {
    if (hoveredTurnHideTimeoutRef.current !== null) {
      clearTimeout(hoveredTurnHideTimeoutRef.current);
      hoveredTurnHideTimeoutRef.current = null;
    }
    const { turn, rect } = next;
    let response = turn.responseIdx == null ? [] : groups[turn.responseIdx] ?? [];
    if (streamingGroup && turn.responseIdx === groups.length - 1) {
      response = streamingGroup.projectGroup(response, streamingGroup.getSnapshot());
    }
    setHoveredTurn({ rect, turn: { ...turn, assistantText: turnPreview(response, isSubAgentTab) } });
  }, [groups, isSubAgentTab, streamingGroup]);
  const hideHoveredTurn = useCallback(() => {
    if (hoveredTurnHideTimeoutRef.current !== null) clearTimeout(hoveredTurnHideTimeoutRef.current);
    hoveredTurnHideTimeoutRef.current = setTimeout(() => {
      hoveredTurnHideTimeoutRef.current = null;
      setHoveredTurn(null);
    }, 90);
  }, []);
  const previousConversationIdentityRef = useRef(conversationIdentity);
  const autoFollowActivationRef = useRef({ identity: conversationIdentity, thinking: isThinking });
  const isHydratingConversation = previousConversationIdentityRef.current !== conversationIdentity;
  const AUTO_FOLLOW_THRESHOLD = 24;
  const traceActivitySignature = useMemo(() => getTraceActivitySignature(traceLogs), [traceLogs]);

  useEffect(() => {
    const lastTurnIdx = Math.max(0, userTurns.length - 1);
    setActiveTurnIdx(current => shouldAutoFollowRef.current ? lastTurnIdx : Math.min(current, lastTurnIdx));
  }, [conversationIdentity, userTurns.length]);

  const scheduleAutoFollow = useCallback(() => {
    if (workspaceVisible && shouldAutoFollowRef.current) bottomFollow.schedule();
  }, [bottomFollow, workspaceVisible]);

  useEffect(() => subscribeAppVisibility(() => {
    if (isAppVisible()) scheduleAutoFollow();
    else bottomFollow.cancel();
  }), [bottomFollow, scheduleAutoFollow]);

  const pauseAutoFollow = useCallback(() => {
    shouldAutoFollowRef.current = false;
    userScrollIntentUntilRef.current = performance.now() + 700;
    bottomFollow.cancel();
  }, [bottomFollow]);

  React.useImperativeHandle(ref, () => ({
    scrollToLatest() {
      shouldAutoFollowRef.current = true;
      userScrollIntentUntilRef.current = 0;
      scheduleAutoFollow();
    },
  }), [scheduleAutoFollow]);

  useActivityScrollHandoff(scrollContainerRef, pauseAutoFollow);

  const citationOwner = workspaceOwner || chatId || 'terminal-draft-initial';
  const [scrollViewport, setScrollViewport] = useState<HTMLDivElement | null>(null);
  const setScrollContainerRef = useCallback((node: HTMLDivElement | null) => {
    scrollContainerRef.current = node;
    setScrollViewport(node);
  }, []);

  const handleCiteSelection = useCallback((sourceId: string, selector: AssistantTextSelector, sourceLabel?: string) => {
    addCitation(citationOwner, {
      id: nextCitationId(),
      sourceId,
      ...(sourceLabel ? { sourceLabel } : {}),
      ...selector,
    });
    return true;
  }, [citationOwner]);

  const jumpToCitation = useCallback((quote: SerializedAssistantQuote, attempt = 0) => {
    const container = scrollContainerRef.current;
    if (!container || !quote.sourceId) return;
    pauseAutoFollow();
    const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(quote.sourceId)
      : quote.sourceId.replace(/"/g, '\\"');
    const source = container.querySelector<HTMLElement>(`[data-assistant-citation-source="${escapedId}"]`);
    if (!source) {
      if (attempt < 3) {
        window.dispatchEvent(new CustomEvent('eterx-reveal-citation-source', {
          detail: { sourceId: quote.sourceId },
        }));
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => jumpToCitation(quote, attempt + 1));
        });
      }
      return;
    }
    const range = resolveAssistantCitationRange(source, quote);
    if (range && attempt < 2) {
      const revealed = revealFolded(range, container);
      if (revealed) {
        window.requestAnimationFrame(() => jumpToCitation(quote, attempt + 1));
        return;
      }
    }
    const rect = (range ?? source).getBoundingClientRect();
    if (attempt < 2 && (rect.height === 0 || (source.closest('.eterx-thought-details') && rect.bottom > source.closest('.eterx-thought-details')!.getBoundingClientRect().bottom))) {
      window.dispatchEvent(new CustomEvent('eterx-reveal-citation-source', {
        detail: { sourceId: quote.sourceId },
      }));
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => jumpToCitation(quote, attempt + 1));
      });
      return;
    }
    const containerRect = container.getBoundingClientRect();
    const nextTop = container.scrollTop + (rect.top - containerRect.top) - Math.max(72, container.clientHeight * 0.28);
    container.scrollTo({ top: Math.max(0, nextTop), behavior: 'smooth' });
    if (range) flashCitationRange(range, 1900);
  }, [pauseAutoFollow]);

  useEffect(() => {
    clearCitationFlash();
  }, [conversationIdentity]);

  useEffect(() => {
    if (!workspaceVisible) return;
    const handleJumpEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ owner?: string; quote?: SerializedAssistantQuote }>).detail;
      if (!detail?.quote || detail.owner !== citationOwner) return;
      jumpToCitation(detail.quote);
    };
    window.addEventListener('eterx-jump-citation', handleJumpEvent);
    return () => window.removeEventListener('eterx-jump-citation', handleJumpEvent);
  }, [citationOwner, jumpToCitation, workspaceVisible]);

  useEffect(() => () => {
    clearCitationFlash();
  }, []);

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findMatchCount, setFindMatchCount] = useState(0);
  const [findActiveIndex, setFindActiveIndex] = useState(0);
  const [findNavigationId, setFindNavigationId] = useState(0);
  const [findFocusRequestId, setFindFocusRequestId] = useState(0);
  const findRangesRef = useRef<ThreadFindRange[]>([]);
  const findActiveIndexRef = useRef(0);
  const findRevealScrollRef = useRef<number | null>(null);
  const lastScrolledQueryRef = useRef('');
  findActiveIndexRef.current = findActiveIndex;

  const scrollFindRangeIntoView = useCallback((index: number, attempt = 0) => {
    const container = scrollContainerRef.current;
    const target = findRangesRef.current[index];
    if (!container || !target) return;
    const revealed = revealFolded(target.range, container);
    if (revealed && attempt < 2) {
      if (findRevealScrollRef.current !== null) cancelAnimationFrame(findRevealScrollRef.current);
      findRevealScrollRef.current = requestAnimationFrame(() => {
        findRevealScrollRef.current = null;
        const previous = findRangesRef.current;
        const refreshed = collectThreadFindRanges(container, findQuery);
        findRangesRef.current = refreshed;
        setFindMatchCount(refreshed.length);
        const clamped = refreshed.length > 0 ? Math.min(index, refreshed.length - 1) : 0;
        applyCssHighlights(refreshed, clamped, previous);
        scrollFindRangeIntoView(clamped, attempt + 1);
      });
      return;
    }
    const rangeRect = target.range.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    if (rangeRect.top >= containerRect.top + 64 && rangeRect.bottom <= containerRect.bottom - 140) return;
    const nextTop = container.scrollTop + (rangeRect.top - containerRect.top) - Math.max(72, container.clientHeight * 0.32);
    container.scrollTo({ top: Math.max(0, nextTop), behavior: 'smooth' });
  }, [findQuery]);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    clearCssHighlights(findRangesRef.current);
    findRangesRef.current = [];
    lastScrolledQueryRef.current = '';
    if (findRevealScrollRef.current !== null) {
      cancelAnimationFrame(findRevealScrollRef.current);
      findRevealScrollRef.current = null;
    }
  }, []);

  const handleFindQueryChange = useCallback((nextQuery: string) => {
    setFindQuery(nextQuery);
    setFindActiveIndex(0);
    setFindNavigationId((id) => id + 1);
  }, []);

  const stepFind = useCallback((delta: 1 | -1) => {
    const ranges = findRangesRef.current;
    if (!ranges.length) return;
    pauseAutoFollow();
    const nextIndex = stepThreadFindIndex(findActiveIndexRef.current, ranges.length, delta);
    setFindActiveIndex(nextIndex);
    setFindNavigationId((id) => id + 1);
    applyCssHighlights(ranges, nextIndex);
    scrollFindRangeIntoView(nextIndex);
  }, [pauseAutoFollow, scrollFindRangeIntoView]);

  useEffect(() => {
    closeFind();
  }, [closeFind, conversationIdentity]);

  useEffect(() => {
    if (!workspaceVisible) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
        const target = (event.target instanceof Element ? event.target : document.activeElement) as Element | null;
        if (
          target?.closest(
            '.monaco-editor, .xterm, .eterx-side-workspace, [data-diff-find-scope], [role="dialog"], [aria-modal="true"]',
          )
        ) {
          return;
        }
        if (!hasFeedContent) return;
        event.preventDefault();
        event.stopPropagation();
        setFindOpen(true);
        setFindFocusRequestId((id) => id + 1);
        return;
      }
      if (findOpen && event.key === 'Escape') {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest('[role="dialog"], [aria-modal="true"], [role="menu"]')) return;
        event.preventDefault();
        event.stopPropagation();
        closeFind();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [closeFind, findOpen, hasFeedContent, workspaceVisible]);

  useEffect(() => {
    if (!findOpen || !workspaceVisible) return;
    const container = scrollContainerRef.current;
    const trimmed = findQuery.trim();
    if (!container || !trimmed) {
      clearCssHighlights(findRangesRef.current);
      findRangesRef.current = [];
      setFindMatchCount(0);
      lastScrolledQueryRef.current = '';
      return;
    }

    let index: ReturnType<typeof createThreadFindIndex> | null = null;
    let rafId: number | null = null;
    const refresh = (autoScrollFirst: boolean) => {
      if (!index) return;
      const ranges = index.read();
      const previous = findRangesRef.current;
      if (ranges === previous) return;
      findRangesRef.current = ranges;
      if (autoScrollFirst || previous.length !== ranges.length) setFindMatchCount(ranges.length);
      const nextIndex = ranges.length > 0 ? Math.min(findActiveIndexRef.current, ranges.length - 1) : 0;
      if (nextIndex !== findActiveIndexRef.current) setFindActiveIndex(nextIndex);
      applyCssHighlights(ranges, nextIndex, previous);
      if (autoScrollFirst && ranges.length > 0 && lastScrolledQueryRef.current !== trimmed) {
        lastScrolledQueryRef.current = trimmed;
        pauseAutoFollow();
        scrollFindRangeIntoView(nextIndex);
      }
    };

    const observeTarget = feedContentRef.current;
    const observer = observeTarget && typeof MutationObserver !== 'undefined'
      ? new MutationObserver(records => {
        // Always mark subsequent mutations, even with a paint already queued.
        if (!index?.invalidate(records) || rafId !== null) return;
        rafId = requestAnimationFrame(() => {
          rafId = null;
          refresh(false);
        });
      }) : null;
    const suspend = () => {
      observer?.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (findRevealScrollRef.current !== null) cancelAnimationFrame(findRevealScrollRef.current);
      findRevealScrollRef.current = null;
      rafId = null;
      index = null;
      clearCssHighlights(findRangesRef.current);
      findRangesRef.current = [];
    };
    const syncVisibility = () => {
      if (!isAppVisible()) {
        suspend();
        return;
      }
      if (index) return;
      index = createThreadFindIndex(container, trimmed);
      if (observeTarget) observer?.observe(observeTarget, {
        childList: true, subtree: true, characterData: true,
        attributeFilter: ['data-thread-find-text', 'data-thread-find-ignore', 'role'],
      });
      refresh(true);
    };
    syncVisibility();
    const unsubscribe = subscribeAppVisibility(syncVisibility);
    return () => {
      unsubscribe();
      suspend();
    };
  }, [conversationIdentity, findOpen, findQuery, hasFeedContent, pauseAutoFollow, scrollFindRangeIntoView, workspaceVisible]);

  React.useLayoutEffect(() => () => bottomFollow.cancel(), [bottomFollow, conversationIdentity, workspaceVisible]);

  React.useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || !hasFeedContent || !workspaceVisible || restoredScrollIdentityRef.current === conversationIdentity) return;

    // Wait for history to mount before restoring the position in its own pane.
    const position = isThinking ? 'bottom' : getInitialScrollPosition?.();
    if (position !== undefined) {
      container.scrollTop = position === 'bottom' ? container.scrollHeight : position;
    }
    lastScrollTopRef.current = container.scrollTop;
    userScrollIntentUntilRef.current = 0;
    shouldAutoFollowRef.current = container.scrollHeight - container.scrollTop - container.clientHeight <= AUTO_FOLLOW_THRESHOLD;
    restoredScrollIdentityRef.current = conversationIdentity;
    onScrollPositionChange(container);
  }, [conversationIdentity, getInitialScrollPosition, hasFeedContent, isThinking, onScrollPositionChange, workspaceVisible]);

  React.useLayoutEffect(() => {
    const previous = autoFollowActivationRef.current;
    const openedRunningConversation = isThinking && previous.identity !== conversationIdentity;
    const recoveredRunningConversation = isThinking && !previous.thinking;
    autoFollowActivationRef.current = { identity: conversationIdentity, thinking: isThinking };
    if (!openedRunningConversation && !recoveredRunningConversation) return;

    // Switching to an active background run, or recovering one after app
    // startup, should reveal its live tail once. Manual upward scrolling after
    // that remains respected because an unchanged running state cannot
    // reactivate follow mode.
    shouldAutoFollowRef.current = true;
    scheduleAutoFollow();
  }, [conversationIdentity, isThinking, scheduleAutoFollow]);

  useEffect(() => {
    previousConversationIdentityRef.current = conversationIdentity;
    setPreviewUserMessage(null);
  }, [conversationIdentity]);

  useEffect(() => {
    if (!workspaceVisible) setHoveredTurn(null);
    return () => {
      if (hoveredTurnHideTimeoutRef.current !== null) clearTimeout(hoveredTurnHideTimeoutRef.current);
      hoveredTurnHideTimeoutRef.current = null;
    };
  }, [workspaceVisible]);

  useEffect(() => {
    if (!previewUserMessage) return;
    previewRestoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const focusFrame = window.requestAnimationFrame(() => previewCloseButtonRef.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreviewUserMessage(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      window.removeEventListener('keydown', onKeyDown);
      previewRestoreFocusRef.current?.focus();
      previewRestoreFocusRef.current = null;
    };
  }, [previewUserMessage]);



  React.useLayoutEffect(() => {
    const hasTraceActivity = traceActivitySignature !== prevTraceActivityRef.current;
    prevTraceActivityRef.current = traceActivitySignature;

    if (!hasTraceActivity && !isThinking) return;
    // Share the resize observer's frame. Do not force synchronous layout
    // inside every streamed React commit, especially during manual scrolling.
    scheduleAutoFollow();
  }, [traceActivitySignature, isThinking, scheduleAutoFollow]);

  React.useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    const content = feedContentRef.current;
    if (!container || !workspaceVisible || typeof ResizeObserver === 'undefined') return;

    let viewportWidth: number | undefined;
    const observer = new ResizeObserver(entries => {
      const viewport = entries.find(entry => entry.target === container);
      if (viewport && viewport.contentRect.width !== viewportWidth) {
        viewportWidth = viewport.contentRect.width;
        // Rewrapping a long transcript can move its end by many screens.
        // Settle before paint instead of easing through the old messages.
        if (viewportWidth > 0 && shouldAutoFollowRef.current) {
          bottomFollow.cancel();
          container.scrollTop = container.scrollHeight;
          lastScrollTopRef.current = container.scrollTop;
        }
        return;
      }
      // Height-only growth (streaming, images, composer) keeps normal follow.
      scheduleAutoFollow();
    });
    observer.observe(container);
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [conversationIdentity, hasFeedContent, scheduleAutoFollow, bottomFollow, workspaceVisible]);

  useEffect(() => {
    return () => {
      if (scrollUpdateFrameRef.current !== null) {
        window.cancelAnimationFrame(scrollUpdateFrameRef.current);
        scrollUpdateFrameRef.current = null;
      }
    };
  }, [conversationIdentity, workspaceVisible]);

  const notifyLatestTrace = useCallback((latest: any) => {
    if (!latest || !hasAgentFaceAudience()) {
      lastFaceTraceRef.current = '';
      return;
    }
    const isLiveTyping = !!latest.isLiveTyping;
    const now = isLiveTyping ? performance.now() : 0;
    if (isLiveTyping && now - lastFaceLiveNotifyAtRef.current < 420) return;
    const latestText = String(latest.text || '');

    const signature = [
      traceLogs.length,
      latest.type || '',
      isLiveTyping ? Math.floor(latestText.length / 96) : latestText,
      latest.secondary || '',
      latest.filename || '',
      isLiveTyping ? 'live' : '',
    ].join(':');

    if (signature === lastFaceTraceRef.current) return;
    if (isLiveTyping) lastFaceLiveNotifyAtRef.current = now;
    lastFaceTraceRef.current = signature;
    notifyAgentFaceTraceLog(latest, isThinking);
  }, [traceLogs.length, isThinking]);
  useEffect(() => {
    notifyLatestTrace(streamingGroup?.getSnapshot() ?? traceLogs.at(-1));
  }, [notifyLatestTrace, streamingGroup, traceLogs]);
  const onTextPaint = useCallback((latest: any) => {
    scheduleAutoFollow();
    notifyLatestTrace(latest);
  }, [notifyLatestTrace, scheduleAutoFollow]);

  const handleScrollWrap = (e: React.UIEvent<HTMLDivElement>) => {
    const container = e.currentTarget;
    const { scrollTop, scrollHeight, clientHeight } = container;
    const movement = scrollTop - lastScrollTopRef.current;
    lastScrollTopRef.current = scrollTop;
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
    if (movement < -1 && distanceFromBottom > AUTO_FOLLOW_THRESHOLD && performance.now() <= userScrollIntentUntilRef.current) {
      pauseAutoFollow();
    } else if (!shouldAutoFollowRef.current && movement > 0 && distanceFromBottom <= AUTO_FOLLOW_THRESHOLD) {
      shouldAutoFollowRef.current = true;
      scheduleAutoFollow();
    }
    // Avoid updating navigation while the viewport catches up to a large arrival.
    if (shouldAutoFollowRef.current && bottomFollow.isPending() && distanceFromBottom > AUTO_FOLLOW_THRESHOLD) return;
    if (hasFeedContent && workspaceVisible) onScrollPositionChange(container);

    if (scrollUpdateFrameRef.current !== null) return;
    scrollUpdateFrameRef.current = window.requestAnimationFrame(() => {
      scrollUpdateFrameRef.current = null;
      const containerRect = container.getBoundingClientRect();
      const containerCenter = containerRect.top + containerRect.height / 2;
      let closestIdx = -1;
      let minDistance = Infinity;

      // A turn's answer/note anchor (or prompt when neither exists) is ordered
      // vertically. Locate the nearest one in logarithmic reads instead of
      // measuring every turn on every scroll.
      let low = 0;
      let high = userTurns.length - 1;
      while (low <= high) {
        const middle = (low + high) >>> 1;
        const turn = userTurns[middle];
        const el = getTurnNavigationTarget(container, turn);
        if (!el) { high = middle - 1; continue; }
        const rect = el.getBoundingClientRect();
        const center = rect.top + rect.height / 2;
        const distance = Math.abs(center - containerCenter);
        if (distance < minDistance) { minDistance = distance; closestIdx = middle; }
        if (center < containerCenter) low = middle + 1;
        else high = middle - 1;
      }

      if (closestIdx !== -1) {
        setActiveTurnIdx(closestIdx);
      }
    });
  };



  // Keep the complete conversation mounted. Live polling can append older or
  // late-arriving turns, and silently windowing the head of the feed makes
  // users believe history was lost behind a "previous messages" affordance.
  const visibleGroups = groups;
  const startupIndicatorGroupIndex = useMemo(() => resolveStartupPromptGroupIndex(visibleGroups), [visibleGroups]);
  const groupDateKeys = useMemo(() => visibleGroups.map(getGroupDateKey), [visibleGroups]);
  const handoffsBeforeGroup = useMemo(
    () => projectChatModelHandoffs(visibleGroups, chatId, isSubAgentTab),
    [chatId, isSubAgentTab, visibleGroups],
  );
  const visibleGroupMountKeys = useMemo(() => {
    const ownerOccurrences = new Map<string, number>();
    let currentOwner = 'preamble';
    return visibleGroups.map((group, groupIndex) => {
      const boundary = isFeedTurnBoundary(group[0]) ? group[0] : null;
      if (boundary) {
        const ownerBase = String(
          // The boundary event ID survives optimistic-to-server enrichment.
          // turnId can be added or rewritten during that hand-off, and using it
          // first remounted the entire user/assistant pair mid-run.
          boundary._feedBoundaryId || boundary.id || boundary.steeringId || boundary.turnId || boundary.runId ||
          boundary._traceIdx || boundary.timestamp || `turn-${ groupIndex }`
        ).trim();
        const occurrence = ownerOccurrences.get(ownerBase) || 0;
        ownerOccurrences.set(ownerBase, occurrence + 1);
        currentOwner = `${ ownerBase }:${ occurrence }`;
        return `user:${ currentOwner }`;
      }
      // The pending empty group and the populated assistant group deliberately
      // share this key, so the first live trace fills the existing turn instead
      // of remounting it over the previous query.
      return `assistant:${ currentOwner }`;
    });
  }, [visibleGroups]);
  const showConversationSkeleton = !hasFeedContent && isConversationLoading && liveState !== 'connecting';
  const isEmptyNewChatFeed = !hasFeedContent && !isThinking && !showConversationSkeleton;
  const navigateToTurn = (turn: { idx: number; responseIdx?: number | null }, turnIndex: number) => {
    const scrollToTurn = () => {
      const container = scrollContainerRef.current;
      const target = container ? getTurnNavigationTarget(container, turn) : null;
      if (!container || !target) return;
      pauseAutoFollow();
      const containerRect = container.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const targetTop = container.scrollTop + targetRect.top - containerRect.top;
      const centeredTop = targetTop - Math.max(0, (container.clientHeight - targetRect.height) / 2);
      container.scrollTo({ top: Math.max(0, centeredTop), behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    };

    setActiveTurnIdx(turnIndex);
    scrollToTurn();
  };

  const previewViewportWidth = typeof window === 'undefined' ? 1440 : window.innerWidth;
  const previewViewportHeight = typeof window === 'undefined' ? 900 : window.innerHeight;
  const previewLeft = hoveredTurn
    ? Math.max(12, Math.min(hoveredTurn.rect.right + 10, previewViewportWidth - 332))
    : 12;
  const previewTop = hoveredTurn
    ? Math.max(90, Math.min(hoveredTurn.rect.top + hoveredTurn.rect.height / 2, previewViewportHeight - 90))
    : 90;

  return (
    <ShowThinkingInContainerContext.Provider value={showThinkingInContainer}>
      <style dangerouslySetInnerHTML={{ __html: `${ liveMotionStyles }\n${ chatFeedSurfaceStyles }` }} />
      <div className="relative flex-1 min-h-0 w-full flex flex-col">
        {workspaceVisible && hoveredTurn && typeof document !== 'undefined' && createPortal(
          <div
            role="tooltip"
            className="eterx-chat-turn-preview pointer-events-none fixed z-[10000] -translate-y-1/2"
            style={{ left: previewLeft, top: previewTop }}
          >
            <motion.div
              layout
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1], layout: { duration: 0.18, ease: [0.22, 1, 0.36, 1] } }}
              className="eterx-chat-turns-popover relative flex min-h-[54px] max-h-[calc(100vh-24px)] w-[min(320px,calc(100vw-24px))] flex-col overflow-hidden rounded-[15px] border border-white/[0.10] bg-[#1A1A19]/95 px-3.5 pb-3 pt-3 text-left shadow-none backdrop-blur-xl"
            >
              <span aria-hidden="true" className="pointer-events-none absolute inset-x-5 top-0 h-px bg-gradient-to-r from-transparent via-white/[0.14] to-transparent" />
              <div className="relative min-w-0">
                <AnimatePresence initial={false} mode="popLayout">
                  <motion.div
                  key={hoveredTurn.turn.idx}
                  layout
                  initial={{ opacity: 0, y: 5 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -5 }}
                  transition={{ duration: 0.14, ease: 'easeOut' }}
                  className="flex min-w-0 flex-col"
                >
                <p className="eterx-chat-turns-usertext shrink-0 text-[12.5px] font-semibold leading-[1.4] tracking-[-0.01em] text-[var(--foreground)]" style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                  {hoveredTurn.turn.userText}
                </p>
                {hoveredTurn.turn.assistantText && (
                  <div className="eterx-chat-turns-assistanttext mt-2 max-h-[92px] overflow-hidden border-t border-[var(--border)] pt-2 text-[11px] leading-[1.45] text-[var(--muted-foreground)]">
                    {hoveredTurn.turn.assistantText}
                  </div>
                )}
                {hoveredTurn.turn.attachmentName && (
                  <div className="eterx-chat-turns-attachment mt-2 inline-flex max-w-full shrink-0 items-center rounded-lg border border-[var(--border)] bg-[var(--muted)] px-2 py-0.5">
                    <span className="eterx-chat-turns-attachment-name truncate text-[10.5px] font-medium text-[var(--muted-foreground)]">{hoveredTurn.turn.attachmentName}</span>
                  </div>
                )}
                  </motion.div>
                </AnimatePresence>
              </div>
            </motion.div>
          </div>,
          document.body,
        )}
        <div
          className={`eterx-chat-feed relative flex-1 min-h-0 w-full overflow-hidden ${ isEmptyNewChatFeed ? 'eterx-chat-feed-empty' : '' }`}
          data-compressed={isCompressed ? 'true' : 'false'}
          data-agent-builder={isAgentBuilderFeed ? 'true' : 'false'}
        >
          <ChatFindBar
            open={findOpen}
            query={findQuery}
            matchCount={findMatchCount}
            activeIndex={findActiveIndex}
            navigationId={findNavigationId}
            focusRequestId={findFocusRequestId}
            onQueryChange={handleFindQueryChange}
            onNext={() => stepFind(1)}
            onPrevious={() => stepFind(-1)}
            onClose={closeFind}
          />
          <AssistantSelectionToolbar
            viewport={scrollViewport}
            onCite={handleCiteSelection}
          />
          {userTurns.length > 1 && (
            <motion.div
                            role="navigation"
              data-thread-find-ignore="true"
              aria-label="Conversation turns"
              initial={{ opacity: 0, x: -8 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.24, ease: 'easeOut' }}
              style={{ translate: '0 -50%' }}
              className="eterx-chat-turns-nav pointer-events-auto absolute top-1/2 left-2 z-[60] flex flex-col items-center"
            >
              <button
                type="button"
                className="eterx-chat-turns-edge"
                aria-label="Go to first query"
                disabled={activeTurnIdx === 0 && !navOverflow.top}
                onClick={() => {
                  if (navContainerRef.current) navContainerRef.current.scrollTop = 0;
                  setHoveredTurn(null);
                  navigateToTurn(userTurns[0], 0);
                }}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                  <path d="M4.65 2.65a1.6 1.6 0 0 1 2.7 0l3.05 4.8A1.5 1.5 0 0 1 9.13 9.75H2.87A1.5 1.5 0 0 1 1.6 7.45Z" />
                </svg>
              </button>
              <div
                ref={navContainerRef}
                onScroll={updateNavOverflow}
                data-overflow-top={navOverflow.top}
                data-overflow-bottom={navOverflow.bottom}
                className="eterx-chat-turns-list flex max-h-[min(42vh,320px)] flex-col overflow-y-auto overscroll-contain"
              >
                {railTurns.map(turn => (
                  <motion.button
                    type="button"
                    key={turn.idx}
                    data-turn-index={turn.turnNumber - 1}
                    aria-label={`Go to turn ${ turn.turnNumber }: ${ turn.userText.slice(0, 80) }`}
                    aria-current={activeTurnIdx === turn.turnNumber - 1 ? 'step' : undefined}
                    className="eterx-chat-turn-marker group relative flex min-h-[18px] w-[34px] shrink-0 items-center justify-center rounded-lg py-1 text-left outline-hidden transition-colors duration-150 hover:bg-[var(--muted)] focus-visible:bg-[var(--muted)] focus-visible:ring-2 focus-visible:ring-[var(--accent)]/30"
                    whileTap={{ scale: 0.94 }}
                    transition={{ type: 'spring', stiffness: 520, damping: 32 }}
                    onMouseEnter={(event) => showHoveredTurn({ turn, rect: event.currentTarget.getBoundingClientRect() })}
                    onMouseLeave={hideHoveredTurn}
                    onFocus={(event) => showHoveredTurn({ turn, rect: event.currentTarget.getBoundingClientRect() })}
                    onBlur={hideHoveredTurn}
                    onKeyDown={(event) => { if (event.key === 'Escape') setHoveredTurn(null); }}
                    onClick={() => navigateToTurn(turn, turn.turnNumber - 1)}
                  >
                    <span className="eterx-chat-turns-dot" aria-hidden="true" />
                  </motion.button>
                ))}
              </div>
              <button
                type="button"
                className="eterx-chat-turns-edge"
                aria-label="Go to latest query"
                disabled={activeTurnIdx === userTurns.length - 1 && !navOverflow.bottom}
                onClick={() => {
                  const list = navContainerRef.current;
                  if (list) list.scrollTop = list.scrollHeight;
                  setHoveredTurn(null);
                  navigateToTurn(userTurns[userTurns.length - 1], userTurns.length - 1);
                }}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true" style={{ transform: 'rotate(180deg)' }}>
                  <path d="M4.65 2.65a1.6 1.6 0 0 1 2.7 0l3.05 4.8A1.5 1.5 0 0 1 9.13 9.75H2.87A1.5 1.5 0 0 1 1.6 7.45Z" />
                </svg>
              </button>
            </motion.div>
          )}
          <div
            id={scrollContainerId}
            data-ask-docked={hasQuestionDock || undefined}
            className={`eterx-chat-feed-scroll relative h-full w-full flex flex-col overflow-y-auto overflow-x-hidden eterx-scrollbar [scrollbar-gutter:stable] ${ isCompressed ? 'px-4 sm:px-8' : 'px-4 sm:px-14'
              }`}
            style={{
              paddingBottom: hasQuestionDock ? '0.75rem' : 'max(10rem, var(--eterx-chat-composer-inset, 10rem))',
              scrollPaddingBottom: hasQuestionDock ? '0.75rem' : 'max(10rem, var(--eterx-chat-composer-inset, 10rem))',
            }}
            ref={setScrollContainerRef}
            onScroll={handleScrollWrap}
            onPointerDownCapture={(event) => {
              // Expanding details or selecting text is reader intent too.
              // Cancel a queued bottom jump before the disclosure changes size.
              if (event.target instanceof Element && event.target.closest('.eterx-chat-message-group')) pauseAutoFollow();
              else if (event.target === event.currentTarget) userScrollIntentUntilRef.current = performance.now() + 700;
            }}
            onWheel={(e) => {
              if (e.ctrlKey || e.metaKey || e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
              // The live tail can briefly be below the viewport while easing.
              // Only an upward gesture takes control from following.
              if (e.deltaY < 0) pauseAutoFollow();
              else if (!shouldAutoFollowRef.current) {
                const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
                if (scrollHeight - scrollTop - clientHeight <= 1) {
                  shouldAutoFollowRef.current = true;
                  scheduleAutoFollow();
                }
              }
            }}
            onTouchMove={pauseAutoFollow}
            onKeyDownCapture={(event) => {
              const opensActivity = event.key === 'Enter' && event.target instanceof Element
                && event.target.closest('.eterx-activity-panel [aria-expanded]');
              if (opensActivity || ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
                pauseAutoFollow();
              }
            }}
          >



            {traceLogs.length === 0 && liveState === 'connecting' && (
              <div className="flex-1 flex flex-col items-center justify-center min-h-[380px] p-6 my-auto text-center select-none bg-transparent">
                <ActivityShimmer className="text-2xl font-semibold tracking-wide">
                  Connecting...
                </ActivityShimmer>
              </div>
            )}

            {showConversationSkeleton && (
              <ChatFeedLoadingSkeleton
                isCompressed={isCompressed}
                label={conversationLoadingLabel}
              />
            )}

            {forkedFrom && (
              <div
                data-thread-find-ignore="true"
                className={`eterx-forked-banner shrink-0 ${hasFeedContent ? 'mt-16 -mb-10' : 'mt-16'}`}
                role="status"
              >
                <GitFork className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
                <span>Forked from</span>
                {onOpenChat ? (
                  <button
                    type="button"
                    className="eterx-forked-banner-link"
                    onClick={() => onOpenChat(forkedFrom.chatId)}
                  >
                    {forkedFrom.title}
                  </button>
                ) : (
                  <strong>{forkedFrom.title}</strong>
                )}
                <span className="eterx-forked-banner-note">· Workspace files are shared</span>
              </div>
            )}

            {hasFeedContent && (
              <div ref={feedContentRef} className={`eterx-chat-feed-content w-full mx-auto pb-4 relative ${ isAgentBuilderFeed ? 'eterx-agent-builder-feed-content' : '' } ${ isCompressed ? 'max-w-[460px] pt-14' : 'max-w-[var(--eterx-reference-composer-max)] pt-16' }`}>
                <LocalFileWorkspaceContext.Provider value={workspacePath || null}>
                <LocalFilePathsContext.Provider value={localFilePaths}>
                <ChatMediaContext.Provider value={media || []}>
                <ChatMediaOwnerContext.Provider value={chatId}>
                <TextPlaybackScope key={conversationIdentity} logs={traceLogs}>
                {visibleGroups.map((group, visibleGroupIdx) => {
                  const groupIdx = visibleGroupIdx;
                  const groupKey = `group-${ conversationIdentity }-${ visibleGroupMountKeys[visibleGroupIdx] }`;
                  const handoff = handoffsBeforeGroup.get(visibleGroupIdx);
                  let turnStartedAt: number | null = null;
                  for (let priorIndex = visibleGroupIdx - 1; priorIndex >= 0; priorIndex -= 1) {
                    const boundary = visibleGroups[priorIndex]?.[0];
                    if (!isFeedTurnBoundary(boundary)) continue;
                    turnStartedAt = normalizeWorkTimestamp(
                      boundary?.startTime ?? boundary?.timestamp ?? boundary?.endTime,
                    );
                    break;
                  }
                  // Unknown recovery boundaries exist only to keep orphaned
                  // work attached to the correct internal phase. They are not
                  // user messages and must never render an "Agent request" or
                  // "Recovered request" bubble. The following work group stays
                  // mounted, so genuine thoughts and actions remain visible.
                  if (isHiddenRecoveredUserBoundary(group[0])) {
                    return handoff ? <ChatModelHandoffDivider key={groupKey} handoff={handoff} /> : null;
                  }
                  const isThinkingTurn = feedWorkActive && !waitingForQuestion && groupIdx === activeWorkGroupIndex;
                  const isLiveSessionActive =
                    liveTransportActive && group.some(log => log?.isLive === true
                      && !log?._liveCommitKey && isFeedTraceOpen(log));

                  // --- Date divider logic ---
                  const thisDateKey = groupDateKeys[visibleGroupIdx];
                  const prevGroup = visibleGroupIdx > 0 ? visibleGroups[visibleGroupIdx - 1] : null;
                  const prevDateKey = groupDateKeys[visibleGroupIdx - 1];
                  const showDateDivider = Boolean(thisDateKey && thisDateKey !== prevDateKey);
                  const dateLabel = showDateDivider ? formatDateLabel(thisDateKey) : '';

                  const previousBoundary = prevGroup?.[0];
                  const showInitialPendingIndicator = isFeedTurnBoundary(previousBoundary) && !isHiddenRecoveredUserBoundary(previousBoundary);
                  const subscriptionProvider = showInitialPendingIndicator && isThinkingTurn
                    ? resolveTurnSubscriptionProvider({
                        isStartupGroup: groupIdx === startupIndicatorGroupIndex,
                        boundary: previousBoundary,
                        group,
                        orderedTraceLogs,
                        fallbackModelSelection: modelSelection,
                      })
                    : undefined;

                  return (
                    <React.Fragment key={groupKey}>
                      {handoff && <ChatModelHandoffDivider handoff={handoff} />}
                      <ChatFeedMessageGroup
                        dateLabel={dateLabel}
                        group={group}
                        liveFrame={groupIdx === visibleGroups.length - 1 ? streamingGroup : undefined}
                        onTextPaint={groupIdx === visibleGroups.length - 1 && streamingGroup ? onTextPaint : undefined}
                        groupIdx={groupIdx}
                        arrivingFromComposer={Boolean(arrivingComposerRunId && group[0]?.admissionId === arrivingComposerRunId)}
                        showInitialPendingIndicator={showInitialPendingIndicator}
                        subscriptionProvider={subscriptionProvider}
                        turnStartedAt={turnStartedAt}
                        isThinkingTurn={isThinkingTurn}
                        isLiveSessionActive={isLiveSessionActive}
                        suppressInitialReveal={isHydratingConversation}
                        isCompressed={isCompressed}
                        onOpenAgentTeam={onOpenAgentTeam}
                        subAgentAssetIndexes={subAgentAssetIndexes}
                        onAnswerAskUser={onAnswerAskUser}
                        pinnedQuestionKeys={pinnedQuestionKeys}
                        onEditUserMessage={onEditUserMessage}
                        onRewind={onRewind}
                        rewindDisabled={rewindDisabled || isThinking || isLiveSessionActive || isConversationLoading}
                        onForkFromAnswer={onForkFromAnswer}
                        forkDisabled={forkDisabled || isThinking || isLiveSessionActive || isConversationLoading}
                        onJumpToCitation={jumpToCitation}
                        isSubAgentTab={isSubAgentTab}
                        isAgentBuilder={isAgentBuilderFeed}
                        setPreviewUserMessage={setPreviewUserMessage}
                        showTokenCount={showTokenCount}
                      />
                    </React.Fragment>
                  );
                })}
                </TextPlaybackScope>
                {/* Pending messages occupy ordinary document space. They do
                    not own an agent phase until delivery is acknowledged. */}
            {steeringDelivery.pending.map((message, index) => (
              <ChatFeedMessageGroup
                key={`waiting-${message.steeringId || message.id}`}
                group={[message]}
                groupIdx={-1 - index}
                arrivingFromComposer={Boolean(arrivingFollowUpId && message.steeringId === arrivingFollowUpId)}
                isThinkingTurn={false}
                isLiveSessionActive={false}
                suppressInitialReveal
                isCompressed={isCompressed}
                isSubAgentTab={isSubAgentTab}
                isAgentBuilder={isAgentBuilderFeed}
                setPreviewUserMessage={setPreviewUserMessage}
                showTokenCount={false}
              />
            ))}
                </ChatMediaOwnerContext.Provider>
                </ChatMediaContext.Provider>
                </LocalFilePathsContext.Provider>
                </LocalFileWorkspaceContext.Provider>
                <div className="h-[2px]" />
              </div>
            )}
          </div>
        </div>
        {hasQuestionDock && (
          <section className="eterx-ask-dock" aria-label="Questions awaiting your reply">
            <div className={`eterx-ask-dock-items eterx-scrollbar ${isCompressed ? 'max-w-[460px]' : 'max-w-[var(--eterx-reference-composer-max)]'}`}>
              {focusedRequest && focusedQuestion && !focusedLocalKey && (
                <AskUserTraceCard
                  key={`focus:${focusedQuestion.chatId}:${focusedQuestion.responseKey}`}
                  log={focusedRequest}
                  status="pending"
                  sourceTitle={questionSource?.title}
                  onAnswer={focusedQuestion.onAnswer}
                  onHide={() => focusedQuestion.onHide(true)}
                />
              )}
              {pendingQuestionLogs.map(log => {
                const key = getAskUserResponseKey(log);
                const localFocus = key === focusedLocalKey ? focusedQuestion : undefined;
                return <AskUserTraceCard key={key} log={log} status="pending"
                  onAnswer={localFocus?.onAnswer || onAnswerAskUser}
                  onHide={localFocus ? () => localFocus.onHide(true) : undefined}
                />;
              })}
            </div>
          </section>
        )}
      </div>
      <AnimatePresence>
        {previewUserMessage && (
          <motion.div
            className={`fixed bottom-0 right-0 top-0 z-[80] flex items-center justify-center bg-black/40 px-4 py-6 backdrop-blur-[2px] ${ sidebarOpen ? 'left-0 md:left-[280px]' : 'left-0 md:left-[68px]' }`}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={() => setPreviewUserMessage(null)}
          >
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-labelledby={previewTitleId}
              className={`eterx-prompt-preview-dialog relative max-h-[82vh] w-[calc(100vw-32px)] overflow-hidden rounded-[20px] border border-white/[0.07] bg-[#1A1A19] shadow-none sm:w-[calc(100vw-96px)] ${ isCompressed ? 'max-w-[720px]' : 'max-w-[920px]' }`}
              initial={{ opacity: 0, y: 14, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 10, scale: 0.98 }}
              transition={{ duration: 0.18, ease: [0.2, 0.8, 0.2, 1] }}
              onClick={(event) => event.stopPropagation()}
            >
              <button
                ref={previewCloseButtonRef}
                type="button"
                onClick={() => setPreviewUserMessage(null)}
                className="absolute right-3 top-3 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-white/[0.08] bg-[#242423]/90 text-[#B9B2A8] shadow-none transition-colors duration-150 hover:bg-[#2C2C2A] hover:text-[#EFE9DF] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-white/20"
                aria-label="Close prompt preview"
              >
                <Minimize2 className="h-4 w-4" strokeWidth={2.2} />
              </button>
              <div
                ref={previewScrollRef}
                className="max-h-[82vh] overflow-y-auto eterx-scrollbar eterx-prompt-preview-scroll px-6 py-7 pr-8 sm:px-8 sm:py-8 sm:pr-10"
              >
                <h2 id={previewTitleId} className="sr-only">Full prompt preview</h2>
                <div className="eterx-prompt-preview-text whitespace-pre-wrap break-words text-[15.5px] leading-[1.7] text-[#C9C3BA] [overflow-wrap:anywhere]">
                  {previewUserMessage.text}
                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </ShowThinkingInContainerContext.Provider>
  );
});

export const ChatFeed = React.memo(function ChatFeed(props: ChatFeedProps) {
  return <FilePanelOwner value={props.workspaceOwner || props.chatId || undefined}>
    <ChatFeedContent {...props} />
  </FilePanelOwner>;
});
