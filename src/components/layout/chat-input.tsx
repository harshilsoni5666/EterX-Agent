'use client';

import { subscriptionModelLabel, subscriptionThinkingCatalog, withSubscriptionModels } from '../../lib/subscription-models-client';
import { SUBSCRIPTION_PROVIDER_NAMES, type SubscriptionProvider } from '../../lib/native-provider-contract';
import { getModelFastMode, setModelFastMode } from '../../lib/model-fast-preferences';
import { readPromptEnterBehavior } from '../../lib/chat-composer-preferences';

import type { PlanImplementation, TaskTrackerState } from '../../lib/task-plan-trace';
import { isModelCatalogStorageKey, PROVIDER_BASE_URLS_STORAGE_KEY, readAvailableModelEntries, refreshSavedModelCatalog } from '../../lib/model-catalog-client';
import { CHAT_PLAN_MODE_CHANGED, readChatPlanMode, writeChatPlanMode, readChatSwarmMode, writeChatSwarmMode, type summarizeChatUsage } from '../../lib/chat-command-state';
import { formatModelName } from '../../lib/agent/model-presentation';
import { PASTED_TEXT_MIME, shouldAttachPaste } from '../../lib/pasted-text';
import { AttachmentTextPreviewHost } from '../chat/attachment-text-preview';
import { AttachmentDocumentPreviewHost } from '../chat/attachment-document-preview';
import { ImagePreviewActions } from '../chat/image-preview-actions';
import { QueuedMessageAttachments, type QueuedMessageAttachment } from '../chat/queued-message-attachments';
import { openWorkspaceReview } from '../../lib/side-workspace-store';
import { clearReviewComments, removeReviewComment, restoreReviewComments, useReviewComments } from '../../lib/review-comments-store';
import { clearCitations, removeCitation, restoreCitations, useCitations } from '../../lib/citations-store';
import { Bookmark, BookmarkPlus, Quote } from 'lucide-react';
import {
  addStashEntry,
  clearPromptStash,
  hasStashableDraft,
  popStashEntryWithSwap,
  removeStashEntry,
  usePromptStash,
} from '../../lib/prompt-stash-store';
import { ComposerStashMenu } from './composer-stash-menu';
import type { ChatMediaItem } from '../chat/chat-media';
import { dispatchChatPreview, subscribeChatPreview } from '../chat/chat-preview';
import { requestJson } from '../../lib/request-json';
import React, { useRef, useState, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Info, ChevronLeft, BookText, BarChart3, Route, FolderCog, Network, Lightbulb, Brain, CodeXml, MessageCircle } from 'lucide-react';
import { CODING_MODES, getCodingMode, type CodingAgentId } from '../../lib/code/coding-modes';

import { AgentToolsContextMenu, prefetchAgentTools, type AgentToolsAnchor } from './agent-tools-menu';
import { CodingModeDetails } from './coding-mode-details';
import { consumeSidebarDroppedFiles, SIDEBAR_FILE_DROP_EVENT } from './desktop-focus-list';
import { ComposerPermissionSelector, ComposerToolApprovals, useComposerPermissions } from './composer-permissions';
import { motion, AnimatePresence, useIsPresent, useReducedMotion } from 'framer-motion';
import { FileText, X, Check, Activity, CheckCircle2, XCircle, Folder, FolderClosed, File as FileIcon, ChevronDown, ChevronRight, Image as ImageIcon, AlertCircle, ArrowUpRight, ArrowUp, ArrowDown, Pencil, Pause, Play, LaptopMinimal, GitBranch, Cloud, CloudOff, ExternalLink, Gauge, Plus, Minus, RotateCcw, Download, Copy, CircleSlash, GitFork, Terminal, Bot, Zap } from 'lucide-react';import { PremiumMic, PremiumSend, PremiumPlus, PremiumAudioLines, PremiumVolume2, PremiumVolumeX, PremiumMicOff } from '../ui/premium-icons';
import { Tooltip } from '../ui/tooltip';
import { useWorkspacePaneVisible } from '../ui/workspace-pane-visibility';
import { LiveVolumeBars } from '../chat/live-volume-bars';
import type { LiveVolumeStore } from '../../lib/live/volume-store';
import { focusComposerTextarea, shouldAutoFocusComposer } from '../../lib/composer-focus';
import { DictationButton } from '../ui/dictation-button';
import { useDictationSubmit, type DictationControls } from '../../lib/use-local-dictation';
import { Shimmer } from '../ui/shimmer';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import { updateVerticalScrollFades, useScrollFades } from '../ui/scroll-fades';
import { ChatModelPicker, type ModelPickerScrollPositions, type ModelPickerViews } from './chat-model-picker';
import { ModelProviderIconAsset } from '../ui/provider-icon';
import { safeReadImageFromClipboard, safeReadTextFromClipboard } from '../ui/copy-button';
import { AgentFace } from '../chat/agent-face';
import { notifyAgentFaceFiles, notifyAgentFaceInputChange, notifyAgentFaceSend } from '../chat/agent-face-controller';
import {
  getModelThinkingOptions,
  normalizeModelThinkingCapabilities,
  normalizeMainAgentThinkingLevel,
  normalizeThinkingLevelForModel,
  resolveModelThinkingCapabilities,
  type MainAgentProvider,
  type MainAgentMode,
  type MainAgentThinkingLevel,
  type ModelThinkingCapabilities,
} from '../../lib/agent/model-routing';
import {
  AUTO_MODEL_SELECTION,
  API_KEY_PRESENCE_STORAGE_KEY,
  CHAT_MODEL_SELECTION_STORAGE_KEY,
  MODEL_API_KEY_PRESENCE_STORAGE_KEY,
  MODEL_OVERRIDE_STORAGE_KEY,
  MODEL_PROVIDER_MODE,
  MODEL_THINKING_CAPABILITIES_STORAGE_KEY,
  MODEL_THINKING_LEVELS_STORAGE_KEY,
  isEmbeddedModelLabel,
  modelEntryKey,
  parseModelEntryKey,
  type ModelSelectorEntry,
} from '../../lib/agent/model-selector-store';
import { appStorage, appStorageReady, FOLDER_STORAGE_READY_EVENT } from '../../lib/client-storage';
import { isAppVisible, subscribeVisibleInterval } from '../../lib/app-visibility';
import { reportTelemetryInteraction } from '../../lib/telemetry/interaction-client';
import { useManagedWorkspace } from '../../lib/use-managed-workspace';
import { WorkspaceLocationMenu } from './workspace-location-menu';
import { MachineChatStrip, MachineDialogHost, RunOnMenuSection } from './machine-picker';
import { isMachineTaskLive, openMachineDialog, useMachines } from '../../lib/machines';
import { ProjectFolderPicker, projectFolderName, useProjectFolderBrowse } from './project-folder-picker';
import { GitBranchControl } from './git-branch-control';
import { CancelChatInstructionsMenu, ChatInstructionPicker } from './chat-instructions';
import type { ChatInstruction } from '../../lib/chat-instructions';
import type { RunLocation } from '../../lib/managed-workspaces';
import { formatExactContextTokens } from '../../lib/context-window-policy';
import { buildFilePreviewUrl, getNativeFilePath } from '../../lib/path-utils';
import { isDocumentPreviewFile } from '../../lib/document-preview-types';
import { getFileIconPath } from '../../lib/utils/file-icon-utils';
import {
  CONTEXT_USAGE_CATEGORIES,
  formatContextUsagePercent,
  formatContextUsageTokenCount,
  normalizeContextUsageBreakdown,
  type ContextUsageBreakdown,
} from '../../lib/context-usage-breakdown';

const MODEL_API_KEY_STORAGE_KEY = API_KEY_PRESENCE_STORAGE_KEY;
const SETTINGS_CHANNEL = 'eterx-settings';

// Model selection is configuration, not a chat credential payload. Keep its
// server update on the single Settings gateway used for all runtime config.
const syncRuntimeModelOverrides = (modelOverrides: Record<string, string>) => {
  void fetch('/api/settings/keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelOverrides }),
  }).catch(() => {});
};

type StoredModelSettings = {
  modelOverrides: Partial<Record<MainAgentProvider, string>>;
  modelEntries: ModelSelectorEntry[];
  thinkingCapabilities: Record<string, ModelThinkingCapabilities>;
  chatModelSelection: string;
};

type ChatModelOption = {
  optionKey: string;
  id: MainAgentMode;
  provider: MainAgentProvider;
  label: string;
  compactLabel: string;
  modelName: string;
  modelId?: string;
};

const MODEL_PROVIDER_LABEL: Record<MainAgentProvider, string> = {
  gemini: 'Google Gemini',
  mistral: 'Mistral',
  openai: 'OpenAI',
  ...SUBSCRIPTION_PROVIDER_NAMES,
  openrouter: 'OpenRouter',
  groq: 'Groq',
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek', grok: 'xAI Grok', cerebras: 'Cerebras', together: 'Together AI',
  fireworks: 'Fireworks AI', sambanova: 'SambaNova', perplexity: 'Perplexity',
  deepinfra: 'DeepInfra', huggingface: 'Hugging Face', nvidia: 'NVIDIA NIM',
  cloudflare: 'Cloudflare Workers AI', ollama: 'Ollama Local', lmstudio: 'LM Studio',
  vllm: 'vLLM', llamacpp: 'llama.cpp',
  novita: 'Novita AI', qwen: 'Qwen Cloud', mimo: 'Xiaomi MiMo',
  tokenhub: 'Tencent TokenHub', zai: 'Z.AI / GLM', kimi: 'Kimi / Moonshot',
  stepfun: 'StepFun', minimax: 'MiniMax', ollamacloud: 'Ollama Cloud',
  arcee: 'Arcee AI', gmi: 'GMI Cloud', kilo: 'Kilo Gateway',
  opencode: 'OpenCode Zen', upstage: 'Upstage Solar', custom: 'Custom endpoint',
};

const readStringRecord = (storageKey: string): Record<string, string> => {
  if (typeof window === 'undefined') return {};
  try {
    const storage = appStorage;
    const parsed = JSON.parse(storage.getItem(storageKey) || '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .map(([key, value]) => [key, typeof value === 'string' ? value.trim() : ''])
        .filter(([, value]) => Boolean(value)),
    );
  } catch {
    return {};
  }
};

const readThinkingCapabilityRecord = (): Record<string, ModelThinkingCapabilities> => {
  if (typeof window === 'undefined') return {};
  try {
    const parsed = JSON.parse(appStorage.getItem(MODEL_THINKING_CAPABILITIES_STORAGE_KEY) || '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .map(([key, value]) => [key, normalizeModelThinkingCapabilities(value)] as const)
        .filter(([, value]) => Boolean(value)),
    ) as Record<string, ModelThinkingCapabilities>;
  } catch {
    return {};
  }
};

const readStoredModelSettings = (): StoredModelSettings => {
  const storedChatModelSelection = typeof window !== 'undefined'
    ? (appStorage.getItem(CHAT_MODEL_SELECTION_STORAGE_KEY) || AUTO_MODEL_SELECTION)
    : AUTO_MODEL_SELECTION;
  return {
    modelOverrides: Object.fromEntries(Object.entries(readStringRecord(MODEL_OVERRIDE_STORAGE_KEY))
      .filter(([, id]) => !isEmbeddedModelLabel(id))),
    modelEntries: withSubscriptionModels(readAvailableModelEntries()),
    thinkingCapabilities: { ...readThinkingCapabilityRecord(), ...subscriptionThinkingCatalog() },
    chatModelSelection: parseModelEntryKey(storedChatModelSelection) ? storedChatModelSelection : AUTO_MODEL_SELECTION,
  };
};

const emitModelSettingsUpdate = (detail: unknown) => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('eterx-settings-updated', { detail }));
  try {
    const channel = new BroadcastChannel(SETTINGS_CHANNEL);
    channel.postMessage({ type: 'settings-updated', settings: detail });
    channel.close();
  } catch { }
};

const writeStoredAgentMode = (mode: MainAgentMode) => {
  if (typeof window === 'undefined') return;
  try {
    const saved = appStorage.getItem('eterx_settings');
    const settings = saved ? JSON.parse(saved) : {};
    appStorage.setItem('eterx_settings', JSON.stringify({ ...settings, agentMode: mode }));
  } catch { }
};



interface Attachment {
  id?: string;
  file: File;
  name?: string;
  preview: string;
  mimeType?: string;
  size?: number;
  uploadStatus?: 'uploading' | 'done' | 'error';
  fileUri?: string;
  localPath?: string;
}

interface QueuedFollowUpItem {
  id: string;
  chatId?: string;
  text: string;
  attachments?: QueuedMessageAttachment[];
  attachmentCount?: number;
  rendererOwned?: boolean;
  serverBacked?: boolean;
  lane?: 'steering_handoff' | 'automatic' | 'message';
  queuePosition?: number;
  steerWhenReadyRunId?: string;
  deliveryState?: 'pending' | 'uncertain' | 'rejected';
}

export interface ChatInputProps {
  showVoiceControls?: boolean;
  inputValue: string;
  inputValueRevision?: number;
  setInputValue: React.Dispatch<React.SetStateAction<string>>;
  onInputValueChange?: (value: string) => void;
  isThinking: boolean;
  approvalRunActive?: boolean;
  canStop?: boolean;
  dictation: DictationControls;
  handleSend: () => void;
  handleStop: () => void | Promise<boolean>;
  handleSteer?: () => void;  // Send live steering to running agent
  toggleSpeech: () => void;
  attachments: Attachment[];
  setAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>;
  greeting: string;
  traceLogsLength: number;
  suppressEmptyHome?: boolean;
  enteringConversation?: boolean;
  agentMode?: MainAgentMode;
  onModeChange?: (mode: MainAgentMode) => void;
  thinkingLevel?: MainAgentThinkingLevel;
  onThinkingLevelChange?: (level: MainAgentThinkingLevel, userInitiated?: boolean) => void;
  pinnedItems?: any[];
  setPinnedItems?: React.Dispatch<React.SetStateAction<any[]>>;
  // ═══ Gemini Live Session ═══
  liveState?: 'idle' | 'connecting' | 'connected' | 'listening' | 'thinking' | 'speaking' | 'error';
  hasBackgroundLiveSession?: boolean;
  onLiveStart?: () => void;
  onLiveSendText?: (text: string) => boolean | void;
  onLiveStop?: () => void;
  liveOutputText?: string;
  liveInputText?: string;
  liveError?: string | null;
  dictationError?: string | null;
  onDismissDictationError?: () => void;
  liveMicVolume?: number;
  liveModelVolume?: number | number[];
  liveVolumeStore?: LiveVolumeStore;
  liveActiveTool?: string | null;
  isMicMuted?: boolean;
  onToggleMicMute?: () => void;
  isSpeakerMuted?: boolean;
  onToggleSpeakerMute?: () => void;
  isCompressed?: boolean;
  showComposerControls?: boolean;
  executionContextLocked?: boolean;
  allowModelSelectionWhileThinking?: boolean;
  modelSelectionScope?: 'global' | 'surface';
  taskTracker?: TaskTrackerState | null;
  onImplementPlan?: (reference: PlanImplementation) => Promise<boolean | void>;
  isNetworkPaused?: boolean;
  onNetworkPausedAction?: () => void;
  onOpenAgents?: () => void;
  onOpenProjects?: () => void;
  onOpenAgentBuilder?: (id: string) => void;
  onOpenPet?: () => void;
  buildingAgentId?: string | null;
  activeChatId?: string | null;
  chatInstructions?: readonly ChatInstruction[];
  onSelectDraftInstruction?: (instruction: ChatInstruction, enabled: boolean) => void;
  onCancelChatInstruction?: (id?: string) => void;
  selectedAgent?: string | null;
  selectedAgentName?: string;
  chatMode?: boolean;
  proxyEnabled?: boolean;
  onProxyToggle?: () => void | Promise<void>;
  composerPlaceholder?: string;
  onAgentChange?: (agentId: string | null, agentName: string, chatMode?: boolean) => void;
  workspacePath?: string | null;
  onWorkspaceChange?: (path: string | null, runLocation: RunLocation, sourcePath: string | null, target: { owner: string; path: string | null; runLocation: RunLocation }) => boolean | void;
  workspaceOwnerId?: string;
  onWorkspacePickerStateChange?: (state: { owner: string; path: string | null; name: string; locked: boolean }) => void;
  runLocation?: RunLocation;
  prepareManagedWorkspace?: boolean;
  chatModelSelection?: string;
  onModelSelectionChange?: (selection: string) => void;
  fastMode?: boolean;
  onFastModeChange?: (enabled: boolean | undefined) => void;
  onOpenSettingsTab?: (tab: 'api' | 'general' | 'subscription' | 'voice' | 'machines', provider?: SubscriptionProvider) => void;
  chatTitle?: string;
  chatUsage?: ReturnType<typeof summarizeChatUsage>;
  onCompact?: () => Promise<void>;
  compactMainChat?: boolean;
  compacting?: boolean;
  onPlanModeChange?: (enabled: boolean) => Promise<void>;
  onSwarmModeChange?: (enabled: boolean) => Promise<void>;
  contextUsage?: {
    usedTokens: number;
    contextWindow: number;
    contextLimitNote?: string;
    measurementNote?: string;
    utilizationPct: number;
    breakdown?: ContextUsageBreakdown;
    cacheStatus?: { label: string; detail: string; sessionReused?: boolean };
    providerMetrics?: {
      scope?: 'request' | 'turn';
      cacheHitRatio?: number;
      cachedInputTokens?: number;
      unreportedInputTokens?: number;
      uncachedInputTokens?: number;
      outputTokens?: number;
      reasoningTokens?: number;
      cacheWriteTokens?: number;
    };
    aggregateSource?: 'provider' | 'provider_plus_live_estimate' | 'runtime_estimate';
    breakdownSource?: 'serialized_payload' | 'unavailable';
    providerInputTokens?: number;
    localEstimatedTokens?: number;
    draftTokens?: number;
    liveEstimateTokens?: number;
    providerName?: string;
    modelName?: string;
    updatedAt?: number;
    compaction?: {
      phase?: 'compacting' | 'retrying' | 'compacted' | 'failed';
      beforeTokens?: number;
      beforeTokensEstimated?: boolean;
      afterTokens?: number;
      modelProvider?: string;
      modelName?: string;
      failureTier?: number;
      nextAttemptTokens?: number;
      nextContextWindow?: number;
      summary?: string;
      timestamp?: number;
    };
    isEstimated?: boolean;
  } | null;
  queuedFollowUps?: QueuedFollowUpItem[];
  queueHeld?: boolean;
  queueHeldReason?: string;
  executionPhase?: string;
  waitingReason?: string;
  pendingSteerCount?: number;
  activeBackgroundCount?: number;
  arrivingFollowUpId?: string;
  chatMedia?: ChatMediaItem[];
  onSendQueuedFollowUp?: (item: QueuedFollowUpItem) => Promise<boolean> | boolean;
  onRemoveQueuedFollowUp?: (id: string, chatId?: string) => boolean | void | Promise<boolean>;
  onEditQueuedFollowUp?: (id: string, nextText: string, chatId?: string) => Promise<boolean> | boolean;
  onReorderQueuedFollowUp?: (id: string, beforeId: string | null, chatId?: string) => Promise<boolean> | boolean;
  onToggleQueueHold?: (held: boolean) => Promise<boolean> | boolean;
  showScrollBottom?: boolean;
  onScrollToBottom?: () => void;
  autoFocusRequest?: number;
  autoFocusEnabled?: boolean;
  topBanner?: React.ReactNode;
}

type ComposerTextareaProps = Omit<
  React.ComponentProps<'textarea'>,
  'value' | 'defaultValue' | 'onChange' | 'onScroll'
> & {
  ownerKey: string;
  revision: number | string;
  value: string;
  onValueChange: (value: string) => void;
  presentDictation?: DictationControls['presentDraft'];
};

function resizeComposerTextarea(textarea: HTMLTextAreaElement) {
  const scrollTop = textarea.scrollTop;
  textarea.style.height = '0px';
  textarea.style.height = `${textarea.scrollHeight}px`;
  textarea.scrollTop = scrollTop;
  updateVerticalScrollFades(textarea);
}

function insertComposerLineBreak(event: React.KeyboardEvent<HTMLTextAreaElement>) {
  const textarea = event.currentTarget;
  const { value, selectionStart: caret, selectionEnd } = textarea;
  const downArrow = event.key === 'ArrowDown';
  if (caret !== selectionEnd || (caret < value.length && value[caret] !== '\n')) return;

  const lineStart = value.slice(0, caret).lastIndexOf('\n') + 1;
  const line = value.slice(lineStart, caret);
  if (downArrow && (event.repeat || caret !== value.length || !line.trim())) return;

  const listItem = /^([ \t]*)([-*+•]|\d{1,9}[.)])([ \t]+)(.*)$/.exec(line);
  if (!listItem && !downArrow) return; // Let the textarea insert ordinary Enter line breaks.

  let start = caret;
  let replacement = '\n';
  if (listItem) {
    const [, indent, marker, gap, text] = listItem;
    if (text.trim()) {
      const nextMarker = marker.length === 1 ? marker : `${Number.parseInt(marker, 10) + 1}${marker.slice(-1)}`;
      replacement += indent + nextMarker + gap;
    } else {
      start = lineStart;
      replacement = '';
    }
  }

  event.preventDefault();
  textarea.setSelectionRange(start, caret);
  // Use the native editing command so the insertion is part of textarea undo.
  if (!textarea.ownerDocument.execCommand(replacement ? 'insertText' : 'delete', false, replacement)) {
    textarea.setRangeText(replacement, start, caret, 'end');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

// Keep the keystroke-owned state next to the native textarea. The surrounding
// composer contains menus, previews, model controls, and animated status UI;
// rebuilding all of it for every character makes the desktop renderer fall
// behind the native caret. External value changes still flow in immediately
// for chat switches, dictation, edits, Send clears, and failed-send restores.
const ComposerTextarea = React.memo(React.forwardRef<HTMLTextAreaElement, ComposerTextareaProps>(({
  ownerKey,
  revision,
  value,
  onValueChange,
  presentDictation,
  ...props
}, forwardedRef) => {
  const [draft, setDraft] = useState(value);
  const draftRef = useRef(value);
  const elementRef = useRef<HTMLTextAreaElement | null>(null);
  const attachRef = useCallback((element: HTMLTextAreaElement | null) => {
    elementRef.current = element;
    if (typeof forwardedRef === 'function') forwardedRef(element);
    else if (forwardedRef) forwardedRef.current = element;
  }, [forwardedRef]);

  // Commit the new owner's draft before measuring the textarea.
  React.useLayoutEffect(() => {
    if (draftRef.current === value) return;
    draftRef.current = value;
    setDraft(value);
  }, [ownerKey, revision]);

  // External updates first synchronize the local draft above. Measure only
  // after that draft reaches the DOM, including dictation and Send clears.
  React.useLayoutEffect(() => {
    if (elementRef.current && draft === draftRef.current) {
      resizeComposerTextarea(elementRef.current);
      presentDictation?.(elementRef.current);
    }
  }, [draft, ownerKey, revision, presentDictation]);

  React.useLayoutEffect(() => {
    const textarea = elementRef.current;
    if (!textarea) return;
    let width = textarea.clientWidth;
    const observer = new ResizeObserver(() => {
      if (textarea.clientWidth !== width) {
        width = textarea.clientWidth;
        resizeComposerTextarea(textarea);
      } else {
        updateVerticalScrollFades(textarea);
      }
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, []);

  return (
    <textarea
      {...props}
      ref={attachRef}
      rows={1}
      value={draft}
      onScroll={event => updateVerticalScrollFades(event.currentTarget)}
      onChange={(event) => {
        const nextValue = event.currentTarget.value;
        draftRef.current = nextValue;
        setDraft(nextValue);
        onValueChange(nextValue);
      }}
    />
  );
}));

ComposerTextarea.displayName = 'ComposerTextarea';

function ComposerFade({ collapse = false, ...props }: React.ComponentProps<typeof motion.div> & { collapse?: boolean }) {
  const isPresent = useIsPresent();
  const reduceMotion = useReducedMotion();
  const hidden = collapse ? { height: 0, opacity: 0 } : { opacity: 0 };
  const visible = collapse ? { height: 'auto', opacity: 1 } : { opacity: 1 };
  return (
    <motion.div
      {...props}
      className={collapse ? `overflow-hidden ${props.className ?? ''}` : props.className}
      inert={!isPresent || props.inert}
      aria-hidden={!isPresent || props['aria-hidden']}
      initial={hidden}
      animate={visible}
      exit={hidden}
      transition={{ duration: reduceMotion ? 0 : 0.18, ease: 'easeOut' }}
    />
  );
}

function ComposerScrollArea({ children, className, contentClassName, horizontal = false }: {
  children: React.ReactNode;
  className: string;
  contentClassName: string;
  horizontal?: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useScrollFades(viewport, content, horizontal);
  const fadeClass = horizontal ? 'eterx-composer-scroll-fade-x' : 'eterx-composer-scroll-fade';
  return (
    <div ref={viewport} className={`${className} ${fadeClass}`}>
      <div ref={content} className={contentClassName}>{children}</div>
    </div>
  );
}

const formatContextTokenCount = (value: number) => {
  const safeValue = Math.max(0, Math.round(Number.isFinite(value) ? value : 0));
  if (safeValue < 1_000) return safeValue.toLocaleString();
  if (safeValue >= 1_000_000) return `${(safeValue / 1_000_000).toFixed(safeValue >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  return `${(safeValue / 1_000).toFixed(safeValue >= 10_000 ? 0 : 1).replace(/\.0$/, '')}k`;
};

const readModelThinkingLevels = (): Record<string, MainAgentThinkingLevel> => {
  if (typeof window === 'undefined') return {};
  try {
    const parsed = JSON.parse(appStorage.getItem(MODEL_THINKING_LEVELS_STORAGE_KEY) || '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    const validLevels = new Set<MainAgentThinkingLevel>(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter(([key, value]) => Boolean(parseModelEntryKey(key)) && validLevels.has(value as MainAgentThinkingLevel))
        .map(([key, value]) => [key, value as MainAgentThinkingLevel] as const),
    );
  } catch {
    return {};
  }
};

const persistModelThinkingLevels = (levels: Record<string, MainAgentThinkingLevel>) => {
  try {
    appStorage.setItem(MODEL_THINKING_LEVELS_STORAGE_KEY, JSON.stringify(levels));
  } catch { }
};

const inferFileExtension = (mimeType: string) => {
  const map: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/heic': 'heic',
    'image/heif': 'heif',
  };
  return map[mimeType] || 'file';
};

const getAttachmentName = (file: File) => {
  const existing = file.name?.trim();
  if (existing) return existing;
  const ext = inferFileExtension(file.type || '');
  return `${ file.type?.startsWith('image/') ? 'pasted-image' : 'pasted-file' }-${ Date.now() }.${ ext }`;
};

const clipboardDataUrlToFile = async (dataUrl: string, fileName: string): Promise<File | null> => {
  try {
    const response = await fetch(dataUrl);
    const blob = await response.blob();
    if (!blob.size) return null;
    return new File([blob], fileName, {
      type: blob.type || 'image/png',
      lastModified: Date.now(),
    });
  } catch {
    return null;
  }
};

const MIME_BY_EXTENSION: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

const getAttachmentMimeType = (fileName: string, suppliedMimeType?: string) => {
  const mimeType = String(suppliedMimeType || '').trim().toLowerCase();
  if (mimeType && mimeType !== 'application/octet-stream' && mimeType !== 'binary/octet-stream') {
    return mimeType === 'image/jpg' ? 'image/jpeg' : mimeType;
  }
  const extension = `.${ String(fileName || '').split('.').pop()?.toLowerCase() || '' }`;
  return MIME_BY_EXTENSION[extension] || mimeType || 'application/octet-stream';
};

const formatAttachmentSize = (bytes: number) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${ Math.max(1, Math.round(bytes / 1024)) } KB`;
  return `${ (bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0) } MB`;
};

const isComposerEditableTarget = (target: EventTarget | null) => {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest('textarea, input, [contenteditable="true"], [contenteditable=""], .monaco-editor, .cm-editor'));
};

const buildLocalFilePreviewUrl = (filePath?: string) => {
  return buildFilePreviewUrl(filePath);
};

const revokeObjectPreview = (preview?: string) => {
  if (preview?.startsWith('blob:')) {
    try { URL.revokeObjectURL(preview); } catch { }
  }
};

const inputControlButton = "eterx-control-button w-[32px] h-[32px] shrink-0 flex items-center justify-center rounded-full border border-transparent bg-transparent text-[var(--composer-menu-muted)] shadow-none transition-[background-color,border-color,box-shadow,color] duration-120 ease-out hover:text-[var(--composer-menu-ink)] hover:bg-[var(--composer-control-surface)] active:bg-[var(--composer-control-pressed)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--composer-focus)] group relative overflow-hidden";
const inputControlSheen = "hidden";

type SlashPanel = 'agents' | 'goal' | 'usage' | 'workspace' | 'cancel-instruction' | null;

type SlashCommand = {
  id: string;
  label: string;
  description: string;
  prompt: string;
  iconSrc: string;
  action?: Exclude<SlashPanel, null> | 'plan' | 'auto' | 'swarm' | 'pet' | 'compact';
};

type StatusRailMenu = 'project' | 'run' | 'branch' | 'instructions' | null;

type SavedAgentSummary = {
  id: string;
  name: string;
  description?: string;
  accessType?: string;
  isSetup?: boolean;
  kind?: 'agent' | 'flow';
  stepCount?: number;
};

type AvailableAgentSummary = {
  agentId: string;
  kind?: 'agent' | 'flow';
  name: string;
  status: string;
  mission?: string;
  presentation?: {
    description?: string;
    category?: string;
    accentColor?: string;
    starterPrompts?: string[];
  };
};

const CHAT_GOALS_STORAGE_KEY = 'eterx_chat_goals';
const NEW_CHAT_GOAL_KEY = 'new-chat';

const getGoalStorageKey = (chatId?: string | null) => chatId || NEW_CHAT_GOAL_KEY;

const loadStoredAgents = async (): Promise<SavedAgentSummary[]> => {
  try {
    const response = await fetch('/api/agents/list', { cache: 'no-store' });
    if (!response.ok) return [];
    const payload = await response.json();
    return (Array.isArray(payload?.agents) ? payload.agents : [])
      .filter((agent: any) => !!agent?.agentId && !!agent?.name)
      .map((agent: any) => ({
        id: String(agent.agentId),
        name: String(agent.name),
        description: agent.presentation?.description
          ? String(agent.presentation.description)
          : agent.mission ? String(agent.mission) : '',
        accessType: agent.accessType ? String(agent.accessType) : '',
        isSetup: agent.status === 'ready',
        kind: agent.kind === 'flow' ? 'flow' : 'agent',
        stepCount: Number(agent.stepCount || 0),
      }));
  } catch {
    return [];
  }
};

const readStoredGoal = (chatId?: string | null) => {
  if (typeof window === 'undefined') return '';
  try {
    const saved = appStorage.getItem(CHAT_GOALS_STORAGE_KEY);
    if (!saved) return '';
    const parsed = JSON.parse(saved);
    const value = parsed?.[getGoalStorageKey(chatId)];
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
};

const writeStoredGoal = (chatId: string | null | undefined, goal: string) => {
  if (typeof window === 'undefined') return;
  try {
    const saved = appStorage.getItem(CHAT_GOALS_STORAGE_KEY);
    const parsed = saved ? JSON.parse(saved) : {};
    const key = getGoalStorageKey(chatId);
    if (goal.trim()) {
      parsed[key] = goal.trim();
    } else {
      delete parsed[key];
    }
    appStorage.setItem(CHAT_GOALS_STORAGE_KEY, JSON.stringify(parsed));
  } catch { }
};

const SLASH_COMMANDS: SlashCommand[] = [
  { id: 'compact', label: 'Compact', description: "Compact this chat’s context", prompt: '', iconSrc: '', action: 'compact' },
  { id: 'plan', label: 'Plan mode', description: 'Explore the request and prepare a proposal', prompt: '', iconSrc: '', action: 'plan' },
  { id: 'auto', label: 'Auto mode', description: 'Work directly and track steps when useful', prompt: '', iconSrc: '', action: 'auto' },
  { id: 'swarm-mode', label: 'Swarm Mode', description: 'Coordinate a team around the work', prompt: '', iconSrc: '', action: 'swarm' },
  { id: 'chat-usage', label: 'Chat usage', description: 'View tokens, cache hits, and current context', prompt: '', iconSrc: '', action: 'usage' },
  { id: 'workspace', label: 'Workspace', description: 'View or change this chat’s workspace', prompt: '', iconSrc: '', action: 'workspace' },
  { id: 'cancel-instruction', label: 'Cancel your instruction', description: 'Turn off instructions for this chat', prompt: '', iconSrc: '', action: 'cancel-instruction' },
];

const PinFolderIcon = React.memo(({ className = "" }: { className?: string }) => (
  <svg viewBox="0 0 36 36" className={className} fill="none" aria-hidden="true">
    <path
      d="M7.05 15.05c0-2.33 1.89-4.22 4.22-4.22h4.86c.86 0 1.7.29 2.38.82l1.1.86c.56.44 1.25.68 1.96.68h3.28c2.28 0 4.12 1.84 4.12 4.12v7.2c0 2.33-1.89 4.22-4.22 4.22H11.27c-2.33 0-4.22-1.89-4.22-4.22v-9.46Z"
      fill="url(#pin-folder-fill)"
      stroke="currentColor"
      strokeWidth="1.95"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M8.35 15.95h19.3"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeOpacity="0.88"
    />
    <path
      d="M10.25 12.78h5.9c.62 0 1.23.2 1.72.58l1.28.99"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeOpacity="0.55"
    />
    <path
      d="M9.55 18.65v5.2c0 1.34 1.09 2.43 2.43 2.43h12.42"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeOpacity="0.26"
    />
    <path
      d="M24.2 17.7c1.04 0 1.88.84 1.88 1.88v3.58"
      stroke="currentColor"
      strokeWidth="1.15"
      strokeLinecap="round"
      strokeOpacity="0.18"
    />
    <defs>
      <linearGradient id="pin-folder-fill" x1="18" y1="9.8" x2="18" y2="28.8" gradientUnits="userSpaceOnUse">
        <stop stopColor="currentColor" stopOpacity="0.08" />
        <stop offset="1" stopColor="currentColor" stopOpacity="0.025" />
      </linearGradient>
    </defs>
  </svg>
));

const PinFileIcon = React.memo(({ className = "" }: { className?: string }) => (
  <svg viewBox="0 0 36 36" className={className} fill="none" aria-hidden="true">
    <path
      d="M12.45 6.45h7.82c.78 0 1.53.31 2.08.87l4.03 4.07c.54.55.84 1.29.84 2.06v13.88a2.42 2.42 0 0 1-2.42 2.42H12.45a2.42 2.42 0 0 1-2.42-2.42V8.87a2.42 2.42 0 0 1 2.42-2.42Z"
      fill="url(#pin-file-fill)"
      stroke="currentColor"
      strokeWidth="1.95"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M20.82 7.02v4.15c0 1.15.93 2.08 2.08 2.08h3.88"
      fill="#0F0F0F"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M14.35 17.65h7.3M14.35 21.35h5.55"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeOpacity="0.9"
    />
    <path
      d="M12.9 9.65v16.12c0 .8.65 1.45 1.45 1.45h9.26"
      stroke="currentColor"
      strokeWidth="1.18"
      strokeLinecap="round"
      strokeOpacity="0.28"
    />
    <path
      d="M14.35 13.95h3.05"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeOpacity="0.58"
    />
    <path
      d="M24.52 15.7v9.18"
      stroke="currentColor"
      strokeWidth="1.05"
      strokeLinecap="round"
      strokeOpacity="0.18"
    />
    <defs>
      <linearGradient id="pin-file-fill" x1="19.2" y1="6.35" x2="19.2" y2="29.65" gradientUnits="userSpaceOnUse">
        <stop stopColor="currentColor" stopOpacity="0.07" />
        <stop offset="1" stopColor="currentColor" stopOpacity="0.02" />
      </linearGradient>
    </defs>
  </svg>
));

export const ChatInput: React.FC<ChatInputProps> = ({
  showVoiceControls = true,
  inputValue, inputValueRevision = 0, setInputValue, onInputValueChange, isThinking, canStop = false, dictation, handleSend, handleStop, handleSteer = () => { },
  approvalRunActive = isThinking,
  toggleSpeech, attachments, setAttachments, greeting, traceLogsLength, suppressEmptyHome = false, enteringConversation,
  agentMode = 'think', onModeChange = () => { },
  thinkingLevel = 'low', onThinkingLevelChange = () => { },
  pinnedItems = [], setPinnedItems = () => { },
  liveState = 'idle', hasBackgroundLiveSession = false, onLiveStart = () => { }, onLiveStop = () => { },
  liveOutputText = '', liveInputText = '',
  liveError = null,
  dictationError = null,
  onDismissDictationError,
  liveVolumeStore, liveMicVolume = 0, liveModelVolume = 0, liveActiveTool = null,
  isMicMuted = false, onToggleMicMute = () => { },
  isSpeakerMuted = false, onToggleSpeakerMute = () => { },
  onLiveSendText,
  isCompressed = false,
  showComposerControls = true,
  executionContextLocked = false,
  allowModelSelectionWhileThinking = false,
  modelSelectionScope = 'global',
  taskTracker = null,
  onImplementPlan,
  isNetworkPaused = false,
  onNetworkPausedAction = () => { },
  onOpenAgents = () => { },
  onOpenProjects = () => { },
  onOpenAgentBuilder = () => { },
  onOpenPet = () => { },
  buildingAgentId = null,
  activeChatId = null,
  chatInstructions = [],
  onSelectDraftInstruction,
  onCancelChatInstruction,
  selectedAgent = null,
  selectedAgentName = 'General',
  chatMode = false,
  proxyEnabled = false,
  onProxyToggle = () => { },
  composerPlaceholder,
  onAgentChange,
  workspacePath,
  workspaceOwnerId,
  onWorkspaceChange,
  onWorkspacePickerStateChange,
  runLocation: propRunLocation,
  prepareManagedWorkspace = false,
  chatModelSelection: propChatModelSelection,
  onModelSelectionChange,
  fastMode: propFastMode,
  onFastModeChange,
  onOpenSettingsTab,
  chatTitle = 'New chat',
  chatUsage,
  onCompact,
  compactMainChat = false,
  compacting = false,
  onPlanModeChange,
  onSwarmModeChange,
  contextUsage = null,
  queuedFollowUps = [],
  queueHeld = false,
  queueHeldReason,
  executionPhase,
  waitingReason,
  pendingSteerCount = 0,
  activeBackgroundCount = 0,
  arrivingFollowUpId,
  chatMedia = [],
  onSendQueuedFollowUp,
  onRemoveQueuedFollowUp,
  onEditQueuedFollowUp,
  onReorderQueuedFollowUp,
  onToggleQueueHold,
  showScrollBottom = false,
  onScrollToBottom = () => { },
  autoFocusRequest = 0,
  autoFocusEnabled = true,
  topBanner,
}) => {
  const workspaceVisible = useWorkspacePaneVisible();
  const reduceMotion = useReducedMotion();
  const isAgentBuilder = Boolean(buildingAgentId || activeChatId?.startsWith('agent_builder_') || activeChatId?.includes('agent_builder'));
  const effectiveShowVoiceControls = showVoiceControls && !isAgentBuilder;
  const isLiveActive = liveState !== 'idle' && liveState !== 'error';
  const isAgentRunning = isThinking || canStop;
  const hasAnyLiveSession = isLiveActive || hasBackgroundLiveSession;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = dictation.inputRef;
  const latestInputValueRef = useRef(inputValue);
  const goalTextareaRef = useRef<HTMLTextAreaElement>(null);
  const slashDragFrameRef = useRef<number | null>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const slashMenuId = React.useId();
  const modelSelectorRef = useRef<HTMLDivElement>(null);
  const lastAutoFocusRequestRef = useRef(0);
  // Attachment preparation may outlive a chat switch. Scope the deferred send
  // to the composer that requested it instead of letting it fire in whichever
  // chat happens to be visible later.
  const queuedSendRef = useRef<string | null>(null);
  const [showPinMenu, setShowPinMenu] = useState(false);
  const [openPillDrop, setOpenPillDrop] = useState<'files' | 'folders' | null>(null);
  const [hasPromptText, setHasPromptText] = useState(Boolean(inputValue.trim()));
  const [isLogoHovered, setIsLogoHovered] = useState(false);
  const [stoppingChatIds, setStoppingChatIds] = useState<Set<string>>(new Set());
  const stopRequestsRef = useRef<Map<string, Promise<void>>>(new Map());
  const activeComposerChatKey = activeChatId || 'new_chat';
  const isStopping = stoppingChatIds.has(activeComposerChatKey);
  const [showModelMenu, setShowModelMenu] = useState(false);
  const modelPickerDialogId = React.useId();
  const [modelPickerViews, setModelPickerViews] = useState<ModelPickerViews>({});
  const modelPickerScrollPositions = useRef<ModelPickerScrollPositions>(new Map());
  const closeModelPicker = useCallback(() => setShowModelMenu(false), []);
  const [showAgentMenu, setShowAgentMenu] = useState(false);
  const [codingDetails, setCodingDetails] = useState<CodingAgentId | null>(null);
  const [agentToolsMenu, setAgentToolsMenu] = useState<AgentToolsAnchor | null>(null);
  const [showContextUsagePanel, setShowContextUsagePanel] = useState(false);
  const [openStatusMenu, setOpenStatusMenu] = useState<StatusRailMenu>(null);
  const [availableAgents, setAvailableAgents] = useState<AvailableAgentSummary[]>([]);
  const agentSelectorRef = useRef<HTMLDivElement>(null);
  const agentMenuRef = useRef<HTMLDivElement>(null);
  const agentToolsMenuRef = useRef<HTMLDivElement>(null);
  const composerDockRef = useRef<HTMLDivElement>(null);
  const composerShellRef = useRef<HTMLDivElement>(null);
  const composerControlsRef = useRef<HTMLDivElement>(null);
  const modelButtonContentRef = useRef<HTMLSpanElement>(null);
  const contextUsagePanelRef = useRef<HTMLElement>(null);
  const contextUsageTriggerRef = useRef<HTMLButtonElement>(null);
  const [sendingQueuedFollowUpIds, setSendingQueuedFollowUpIds] = useState<Set<string>>(new Set());
  const [editingQueuedId, setEditingQueuedId] = useState<string | null>(null);
  const [editingQueuedText, setEditingQueuedText] = useState('');
  const queueActionsRef = useRef<Set<string>>(new Set());
  const beginQueueAction = (key: string) => {
    if (queueActionsRef.current.has(key)) return false;
    queueActionsRef.current.add(key);
    setSendingQueuedFollowUpIds(new Set(queueActionsRef.current));
    return true;
  };
  const finishQueueAction = (key: string) => {
    queueActionsRef.current.delete(key);
    setSendingQueuedFollowUpIds(new Set(queueActionsRef.current));
  };
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, MainAgentThinkingLevel>>(readModelThinkingLevels);
  const [previewImage, setPreviewImage] = useState<string | null>(null);
  const [previewImages, setPreviewImages] = useState<string[]>([]);
  const [previewImageName, setPreviewImageName] = useState<string>();
  const previewTriggerRef = useRef<HTMLElement | null>(null);
  const imagePreviewDialogRef = useRef<HTMLDivElement>(null);
  const [failedPreviewImage, setFailedPreviewImage] = useState<string | null>(null);
  const [previewVideo, setPreviewVideo] = useState<{ url: string; name?: string } | null>(null);
  React.useLayoutEffect(() => {
    if (previewImage || previewVideo) return;
    const trigger = previewTriggerRef.current;
    previewTriggerRef.current = null;
    if (trigger?.isConnected && !trigger.closest('[inert]')) trigger.focus({ preventScroll: true });
  }, [previewImage, previewVideo]);
  const [{ scale: zoomScale, x: panX, y: panY }, setImageView] = useState({ scale: 1, x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });

  const changePreviewZoom = useCallback((delta: number) => {
    setImageView(view => {
      const scale = Math.min(5, Math.max(0.25, Number((view.scale + delta).toFixed(2))));
      if (scale === view.scale) return view;
      return scale <= 1 ? { scale, x: 0, y: 0 } : { ...view, scale };
    });
    setIsDragging(false);
  }, []);

  useEffect(() => {
    const dialog = imagePreviewDialogRef.current;
    if (!dialog || !previewImage || !workspaceVisible) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (failedPreviewImage !== previewImage && event.deltaY !== 0) {
        changePreviewZoom(event.deltaY < 0 ? 0.2 : -0.2);
      }
    };
    dialog.addEventListener('wheel', onWheel, { passive: false });
    return () => dialog.removeEventListener('wheel', onWheel);
  }, [changePreviewZoom, failedPreviewImage, previewImage, workspaceVisible]);

  const handleResetZoom = useCallback((e?: React.MouseEvent) => {
    e?.stopPropagation();
    setImageView({ scale: 1, x: 0, y: 0 });
    setIsDragging(false);
  }, []);

  const closeImagePreview = () => {
    setPreviewImage(null);
    handleResetZoom();
  };

  const navigatePreviewImage = (direction: number) => {
    const index = previewImages.indexOf(previewImage || '');
    const next = index + direction;
    if (next < 0 || next >= previewImages.length) return;
    setPreviewImage(previewImages[next]);
    setFailedPreviewImage(null);
    handleResetZoom();
  };

  const handleToggleZoom = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (zoomScale === 1) {
      changePreviewZoom(1);
    } else {
      handleResetZoom();
    }
  };

  useEffect(() => {
    setPreviewImage(null);
    setPreviewImages([]);
    setPreviewVideo(null);
    handleResetZoom();
  }, [activeComposerChatKey, handleResetZoom]);

  const [slashStart, setSlashStart] = useState<number | null>(null);

  // Buffered callers publish explicit revisions; controlled callers publish
  // the value itself (including clears, dictation, and failed-send restores).
  const composerDraftRevision = onInputValueChange ? inputValueRevision : inputValue;
  React.useLayoutEffect(() => {
    if (latestInputValueRef.current !== inputValue) setSlashStart(null);
    latestInputValueRef.current = inputValue;
    const nextHasPromptText = Boolean(inputValue.trim());
    setHasPromptText(previous => previous === nextHasPromptText ? previous : nextHasPromptText);
  }, [activeComposerChatKey, composerDraftRevision]);

  const [composerNotice, setComposerNotice] = useState<{ title: string; message: string } | null>(null);
  const [composerNoticeTarget, setComposerNoticeTarget] = useState<Element | null>(null);
  const composerNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showComposerNotice = useCallback((title: string, message: string) => {
    if (composerNoticeTimerRef.current) clearTimeout(composerNoticeTimerRef.current);
    setComposerNoticeTarget(textareaRef.current?.closest('.eterx-chat-column')?.querySelector('.eterx-conversation-pane')
      || textareaRef.current?.closest('.eterx-conversation-pane') || null);
    setComposerNotice({ title, message });
    composerNoticeTimerRef.current = setTimeout(() => {
      setComposerNotice(null);
      composerNoticeTimerRef.current = null;
    }, 5200);
  }, []);

  useEffect(() => () => {
    if (composerNoticeTimerRef.current) clearTimeout(composerNoticeTimerRef.current);
  }, []);

  useEffect(() => {
    const composer = composerDockRef.current;
    if (!composer) return;

    const stopImagePreview = subscribeChatPreview(composer, 'eterx-preview-image', detail => {
      if (!detail?.previewUrl) return;
      previewTriggerRef.current = detail.trigger || null;
      setPreviewImages(detail.images);
      setPreviewImageName(undefined);
      setFailedPreviewImage(null);
      handleResetZoom();
      setPreviewImage(detail.previewUrl);
    });

    const stopMediaPreview = subscribeChatPreview(composer, 'eterx-preview-media', detail => {
      if (!detail?.previewUrl || detail.kind !== 'video') return;
      setPreviewVideo({ url: detail.previewUrl, name: detail.fileName });
    });

    return () => {
      stopImagePreview();
      stopMediaPreview();
    };
  }, [handleResetZoom]);

  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [slashPanel, setSlashPanel] = useState<SlashPanel>(null);

  React.useLayoutEffect(() => {
    if (workspaceVisible) return;
    setShowModelMenu(false);
    setShowAgentMenu(false);
    setShowPinMenu(false);
    setOpenPillDrop(null);
    setOpenStatusMenu(null);
    setShowContextUsagePanel(false);
    setSlashStart(null);
    setSlashPanel(null);
  }, [workspaceVisible]);
  const [storedAgents, setStoredAgents] = useState<SavedAgentSummary[]>([]);
  const [goalDraft, setGoalDraft] = useState('');
  const [slashPanelOffset, setSlashPanelOffset] = useState({ x: 0, y: 0 });
  const [planModeActive, setPlanModeState] = useState(false);
  const [swarmModeActive, setSwarmModeState] = useState(false);
  const [pendingModes, setPendingModes] = useState<Set<string>>(() => new Set());
  const modeRequestsRef = useRef(new Set<string>());
  const modeChatRef = useRef(activeChatId);
  modeChatRef.current = activeChatId;
  const composerMounted = useRef(true);
  React.useLayoutEffect(() => {
    composerMounted.current = true;
    return () => { composerMounted.current = false; };
  }, []);
  const ownsComposer = useCallback((id: typeof activeChatId) => composerMounted.current && modeChatRef.current === id, []);
  const setComposerMode = useCallback(async (kind: 'plan' | 'swarm', enabled: boolean) => {
    const chatId = activeChatId;
    const key = `${chatId || 'new_chat'}:${kind}`;
    if (modeRequestsRef.current.has(key)) return false;
    const read = kind === 'plan' ? readChatPlanMode : readChatSwarmMode;
    const write = kind === 'plan' ? writeChatPlanMode : writeChatSwarmMode;
    const setState = kind === 'plan' ? setPlanModeState : setSwarmModeState;
    const update = kind === 'plan' ? onPlanModeChange : onSwarmModeChange;
    const previous = read(chatId);
    if (previous === enabled) { setState(enabled); return true; }
    write(chatId, enabled);
    setState(enabled);
    modeRequestsRef.current.add(key);
    setPendingModes(new Set(modeRequestsRef.current));
    try {
      await update?.(enabled);
      return true;
    } catch (error) {
      write(chatId, previous);
      if (ownsComposer(chatId)) {
        setState(previous);
        showComposerNotice(`Could not update ${kind === 'plan' ? 'Plan' : 'Swarm'} mode`, error instanceof Error ? error.message : 'Please try again.');
      }
      return false;
    } finally {
      modeRequestsRef.current.delete(key);
      if (composerMounted.current) setPendingModes(new Set(modeRequestsRef.current));
    }
  }, [activeChatId, onPlanModeChange, onSwarmModeChange, ownsComposer, showComposerNotice]);
  const setPlanModeActive = useCallback((enabled: boolean) => setComposerMode('plan', enabled), [setComposerMode]);
  const setSwarmModeActive = useCallback((enabled: boolean) => setComposerMode('swarm', enabled), [setComposerMode]);
  useEffect(() => {
    const restoreModes = () => {
      setPlanModeState(readChatPlanMode(activeChatId));
      setSwarmModeState(readChatSwarmMode(activeChatId));
    };
    restoreModes();
    const syncPlan = (event: Event) => {
      if ((event as CustomEvent<string>).detail === (activeChatId || 'new_chat')) setPlanModeState(readChatPlanMode(activeChatId));
    };
    window.addEventListener(CHAT_PLAN_MODE_CHANGED, syncPlan);
    window.addEventListener(FOLDER_STORAGE_READY_EVENT, restoreModes);
    setOpenStatusMenu(null);
    setSlashPanel(null);
    setSlashStart(null);
    return () => {
      window.removeEventListener(FOLDER_STORAGE_READY_EVENT, restoreModes);
      window.removeEventListener(CHAT_PLAN_MODE_CHANGED, syncPlan);
    };
  }, [activeChatId]);
  const [storedModelSettings, setStoredModelSettings] = useState<StoredModelSettings>(() => ({
    modelOverrides: {},
    modelEntries: [],
    thinkingCapabilities: {},
    chatModelSelection: AUTO_MODEL_SELECTION,
  }));
  const activeConfiguredChatModel = useMemo(() => {
    const selection = propChatModelSelection !== undefined
      ? propChatModelSelection
      : storedModelSettings.chatModelSelection;
    const entry = parseModelEntryKey(selection);
    if (!entry) return null;
    const exists = storedModelSettings.modelEntries.some(candidate =>
      modelEntryKey(candidate.provider, candidate.modelId) === selection
    );
    return exists ? entry : null;
  }, [propChatModelSelection, storedModelSettings.chatModelSelection, storedModelSettings.modelEntries]);
  const [localRunLocation, setLocalRunLocation] = useState<RunLocation>('local');
  const runLocation = propRunLocation !== undefined ? propRunLocation : localRunLocation;
  const [localWorkspacePath, setLocalWorkspacePath] = useState<string | null>(null);
  const activeWorkspacePath = workspacePath !== undefined ? workspacePath : localWorkspacePath;
  const projectPickerOwner = workspaceOwnerId || activeChatId || 'terminal-draft-initial';
  const reviewComments = useReviewComments(projectPickerOwner);
  const citations = useCitations(projectPickerOwner);
  const stashEntries = usePromptStash();
  const [stashMenuOpen, setStashMenuOpen] = useState(false);
  const [stashStatus, setStashStatus] = useState<{ text: string; error?: boolean } | null>(null);
  const [stashPulseKey, setStashPulseKey] = useState(0);
  const stashButtonRef = useRef<HTMLButtonElement | null>(null);
  const stashStatusTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (stashStatusTimerRef.current !== null) window.clearTimeout(stashStatusTimerRef.current);
  }, []);
  const showStashStatus = useCallback((text: string, error = false) => {
    setStashStatus({ text, error });
    if (stashStatusTimerRef.current !== null) window.clearTimeout(stashStatusTimerRef.current);
    stashStatusTimerRef.current = window.setTimeout(() => setStashStatus(null), error ? 3600 : 2400);
  }, []);
  const applyWorkspaceChange = useCallback((location: RunLocation, path: string | null, sourcePath = path) => {
    if (onWorkspaceChange) {
      const target = { owner: projectPickerOwner, path: activeWorkspacePath, runLocation };
      if (onWorkspaceChange(path, location, sourcePath, target) === false) return false;
    } else {
      setLocalWorkspacePath(path);
      setLocalRunLocation(location);
    }
    setOpenStatusMenu(null);
    return true;
  }, [activeWorkspacePath, onWorkspaceChange, projectPickerOwner, runLocation]);
  const handleWorkspacePathChange = useCallback((path: string | null) => {
    applyWorkspaceChange('local', path);
  }, [applyWorkspaceChange]);

  const managedWorkspace = useManagedWorkspace(projectPickerOwner, activeWorkspacePath, applyWorkspaceChange);
  const withPreparedWorkspace = useCallback((dispatch: () => void) => {
    if (isAgentBuilder) {
      dispatch();
      return;
    }
    if (managedWorkspace.busy) return;
    if (prepareManagedWorkspace && runLocation !== 'local') {
      void managedWorkspace.choose(runLocation).then(prepared => { if (prepared) dispatch(); });
      return;
    }
    dispatch();
  }, [isAgentBuilder, managedWorkspace.busy, managedWorkspace.choose, prepareManagedWorkspace, runLocation]);
  const startLiveWithWorkspace = useCallback(() => withPreparedWorkspace(onLiveStart), [onLiveStart, withPreparedWorkspace]);
  const [runDetailsOpen, setRunDetailsOpen] = useState(false);
  const { desktop: machinesDesktop, localName: localMachineName, tasks: machineTasks } = useMachines();
  const machineLiveTasks = useMemo(() => machineTasks.filter(isMachineTaskLive), [machineTasks]);
  const machineWaitingCount = useMemo(() => machineLiveTasks.filter(item => item.needsInput).length, [machineLiveTasks]);
  const machineTaskBadge = machineWaitingCount || machineLiveTasks.length;
  const runLocationLabel = runLocation === 'worktree' ? 'Worktree' : runLocation === 'sandbox' ? 'Scratch workspace'
    : machinesDesktop ? (localMachineName || 'This machine') : 'Work locally';
  useEffect(() => {
    if (openStatusMenu !== 'run') setRunDetailsOpen(false);
  }, [openStatusMenu]);
  useEffect(() => {
    if (managedWorkspace.error) setOpenStatusMenu('run');
  }, [managedWorkspace.error]);

  const workspaceName = managedWorkspace.workspace?.kind === 'sandbox' ? 'Scratch workspace'
    : managedWorkspace.workspace?.kind === 'worktree' ? (managedWorkspace.workspace.sourcePath ? projectFolderName(managedWorkspace.workspace.sourcePath) : 'Project') + ' worktree'
      : projectFolderName(activeWorkspacePath);
  const projectPickerLocked = executionContextLocked || managedWorkspace.busy || isThinking;
  React.useLayoutEffect(() => {
    onWorkspacePickerStateChange?.({ owner: projectPickerOwner, path: activeWorkspacePath, name: workspaceName, locked: projectPickerLocked });
  }, [onWorkspacePickerStateChange, projectPickerOwner, activeWorkspacePath, workspaceName, projectPickerLocked]);
  const handleSelectFolderDialog = useProjectFolderBrowse(projectPickerOwner, activeWorkspacePath, projectPickerLocked, handleWorkspacePathChange, () => {
    showComposerNotice('Folder picker unavailable', 'Try again or paste a folder path into project search.');
  });

  const refreshStoredModelSettings = useCallback(() => {
    setStoredModelSettings(readStoredModelSettings());
    const loadedThinkingLevels = readModelThinkingLevels();
    setModelThinkingLevels(previous =>
      JSON.stringify(previous) === JSON.stringify(loadedThinkingLevels)
        ? previous
        : loadedThinkingLevels
    );
  }, []);
  // Agent identity and model selection have different lifecycles. A worker's
  // identity stays fixed, while choosing a model during its current response
  // is a valid request for the next continuation turn.
  const isModelLocked = isThinking && !allowModelSelectionWhileThinking;
  const showComposerPermissions = showComposerControls && !isAgentBuilder && (!chatMode || approvalRunActive);
  const composerPermissions = useComposerPermissions(activeChatId);
  const showAgentSelector = showComposerControls && !isAgentBuilder && !executionContextLocked;
  const hasContextUsage = Boolean(contextUsage && Number.isFinite(contextUsage.contextWindow) && contextUsage.contextWindow > 0);
  const activeAgentDisplay = useMemo(() => {
    if (chatMode) {
      return {
        label: 'Chat',
        description: 'Direct conversation with current chat context',
        Icon: MessageCircle,
      };
    }
    if (!selectedAgent || selectedAgent === 'autonomous') {
      return {
        // Legacy state is migrated by the parent. Keep the fallback neutral
        // during that migration so Autonomous is never shown as the worker.
        label: 'General',
        description: 'Default EterX agent',
        Icon: Brain,
      };
    }
    const codingMode = getCodingMode(selectedAgent);
    if (codingMode) {
      return {
        label: codingMode.label,
        description: codingMode.description,
        Icon: codingMode.id === 'coding-lite' ? Terminal : CodeXml,
      };
    }
    const serverAgent = availableAgents.find(agent => agent.agentId === selectedAgent);
    const storedAgent = storedAgents.find(agent => agent.id === selectedAgent);
    return {
      label: serverAgent?.name || storedAgent?.name || selectedAgentName || selectedAgent,
      description: serverAgent?.presentation?.description || serverAgent?.mission || storedAgent?.description || 'Custom-built agent',
      Icon: Bot,
    };
  }, [availableAgents, chatMode, selectedAgent, selectedAgentName, storedAgents]);

  const refreshAvailableAgents = useCallback(async () => {
    try {
      const response = await fetch('/api/agents/list', { cache: 'no-store' });
      if (!response.ok) return;
      const data = await response.json();
      setAvailableAgents((data.agents || []).filter((agent: any) => agent.status === 'ready'));
    } catch { }
  }, []);

  useEffect(() => {
    if (showAgentMenu) refreshAvailableAgents();
  }, [refreshAvailableAgents, showAgentMenu]);

  useEffect(() => {
    if (!showModelMenu || !workspaceVisible) return;
    const refresh = () => { if (isAppVisible()) void refreshSavedModelCatalog(); };
    refresh();
    return subscribeVisibleInterval(refresh, 30_000);
  }, [showModelMenu, workspaceVisible]);


  // The server and the first hydration render start empty. Restore the
  // already-loaded snapshot before the composer paints, without a network wait.
  useLayoutEffect(() => {
    refreshStoredModelSettings();
    let disposed = false;
    let refreshPending = false;
    const modelStorageKeys = new Set([
      MODEL_API_KEY_STORAGE_KEY, MODEL_API_KEY_PRESENCE_STORAGE_KEY,
      MODEL_OVERRIDE_STORAGE_KEY,
      MODEL_THINKING_CAPABILITIES_STORAGE_KEY, MODEL_THINKING_LEVELS_STORAGE_KEY,
      CHAT_MODEL_SELECTION_STORAGE_KEY, PROVIDER_BASE_URLS_STORAGE_KEY,
    ]);
    const onSettingsUpdated = (event?: Event) => {
      if (disposed) return;
      const key = (event as CustomEvent | undefined)?.detail?.key;
      if (event?.type === 'eterx-folder-storage-updated' && key
        && !modelStorageKeys.has(key) && !isModelCatalogStorageKey(key)) return;
      if (refreshPending) return;
      refreshPending = true;
      // Settings broadcasts are synchronous. Read the committed selection
      // after the publisher yields, including changes in the same transaction.
      queueMicrotask(() => {
        refreshPending = false;
        if (!disposed) refreshStoredModelSettings();
      });
    };

    window.addEventListener('focus', onSettingsUpdated);
    window.addEventListener('eterx-settings-updated', onSettingsUpdated);
    window.addEventListener(FOLDER_STORAGE_READY_EVENT, onSettingsUpdated);
    window.addEventListener('eterx-folder-storage-updated', onSettingsUpdated);
    void appStorageReady.then(() => onSettingsUpdated());

    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel(SETTINGS_CHANNEL);
      channel.onmessage = onSettingsUpdated;
    } catch {
      channel = null;
    }

    return () => {
      disposed = true;
      window.removeEventListener('focus', onSettingsUpdated);
      window.removeEventListener('eterx-settings-updated', onSettingsUpdated);
      window.removeEventListener(FOLDER_STORAGE_READY_EVENT, onSettingsUpdated);
      window.removeEventListener('eterx-folder-storage-updated', onSettingsUpdated);
      channel?.close();
    };
  }, [refreshStoredModelSettings]);

  useEffect(() => {
    const handleAgentsUpdated = (event?: Event) => {
      const deletedAgentId = (event as CustomEvent | undefined)?.detail?.deletedAgentId;
      if (deletedAgentId && deletedAgentId === selectedAgent) {
        onAgentChange?.(null, 'General');
      }
      void loadStoredAgents().then(setStoredAgents);
      void refreshAvailableAgents();
    };
    window.addEventListener('focus', handleAgentsUpdated);
    window.addEventListener('eterx_agents_updated', handleAgentsUpdated as EventListener);
    return () => {
      window.removeEventListener('focus', handleAgentsUpdated);
      window.removeEventListener('eterx_agents_updated', handleAgentsUpdated as EventListener);
    };
  }, [onAgentChange, refreshAvailableAgents, selectedAgent]);

  useEffect(() => {
    setCodingDetails(null);
    setAgentToolsMenu(null);
    if (showAgentMenu) prefetchAgentTools();
  }, [showAgentMenu, activeChatId]);
  const closeCodingDetails = () => {
    const modeId = codingDetails;
    setCodingDetails(null);
    requestAnimationFrame(() => agentMenuRef.current?.querySelector<HTMLButtonElement>(`[data-coding-info="${modeId}"]`)?.focus({ preventScroll: true }));
  };
  const openAgentToolsMenu = (event: React.MouseEvent<HTMLElement>, agent: AgentToolsAnchor['agent'], custom?: AvailableAgentSummary) => {
    event.preventDefault();
    event.stopPropagation();
    const bounds = event.currentTarget.getBoundingClientRect();
    setAgentToolsMenu({
      agent, customId: custom?.agentId, customName: custom?.name,
      rect: { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom },
    });
  };
  const closeAgentToolsMenu = useCallback((restoreFocus = false) => {
    setAgentToolsMenu(prev => {
      if (restoreFocus && prev) {
        const trigger = prev.customId ? 'custom-' + prev.customId : prev.agent;
        requestAnimationFrame(() =>
          agentMenuRef.current?.querySelector<HTMLElement>(`[data-agent-tools-trigger="${trigger}"]`)?.focus({ preventScroll: true }),
        );
      }
      return null;
    });
  }, []);

  // Close agent menu on outside click
  useEffect(() => {
    if (!showAgentMenu) return;
    const handler = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const path = e.composedPath();
      if (agentToolsMenuRef.current && (agentToolsMenuRef.current.contains(target) || path.includes(agentToolsMenuRef.current))) {
        return;
      }
      if ([agentSelectorRef.current, agentMenuRef.current].some(element =>
        element && (element.contains(target) || path.includes(element))
      )) {
        if (agentToolsMenu && e.button === 0) setAgentToolsMenu(null);
        return;
      }
      setAgentToolsMenu(null);
      setShowAgentMenu(false);
    };
    const escHandler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      if (agentToolsMenu) closeAgentToolsMenu(true);
      else if (codingDetails) closeCodingDetails();
      else {
        setShowAgentMenu(false);
        agentSelectorRef.current?.querySelector<HTMLButtonElement>('.eterx-agent-button')?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', handler, true);
    document.addEventListener('keydown', escHandler);
    return () => {
      document.removeEventListener('pointerdown', handler, true);
      document.removeEventListener('keydown', escHandler);
    };
  }, [showAgentMenu, codingDetails, agentToolsMenu, closeAgentToolsMenu]);

  useEffect(() => {
    setShowContextUsagePanel(false);
  }, [activeChatId]);

  useEffect(() => {
    if (!showContextUsagePanel) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (contextUsagePanelRef.current?.contains(target)) return;
      if (contextUsageTriggerRef.current?.contains(target)) return;
      setShowContextUsagePanel(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowContextUsagePanel(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [showContextUsagePanel]);

  useEffect(() => {
    if (isModelLocked) setShowModelMenu(false);
  }, [isModelLocked]);
  useEffect(() => {
    if (executionContextLocked) setShowAgentMenu(false);
  }, [executionContextLocked]);
  const hasOpenComposerPopover =
    showModelMenu ||
    showAgentMenu ||
    showPinMenu ||
    showContextUsagePanel ||
    openStatusMenu !== null ||
    slashPanel !== null;

  const autoFocusGuardsRef = useRef({
    autoFocusEnabled,
    workspaceVisible,
    liveState,
    dictationPhase: dictation.phase,
    hasOpenPopover: hasOpenComposerPopover,
  });
  autoFocusGuardsRef.current = {
    autoFocusEnabled,
    workspaceVisible,
    liveState,
    dictationPhase: dictation.phase,
    hasOpenPopover: hasOpenComposerPopover,
  };

  useEffect(() => {
    if (!autoFocusRequest || autoFocusRequest <= lastAutoFocusRequestRef.current) return;
    lastAutoFocusRequestRef.current = autoFocusRequest;

    if (!shouldAutoFocusComposer({
      autoFocusRequest,
      lastHandledRequest: 0,
      ...autoFocusGuardsRef.current,
    })) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      const guards = autoFocusGuardsRef.current;
      if (!shouldAutoFocusComposer({
        autoFocusRequest: 1,
        lastHandledRequest: 0,
        ...guards,
      })) {
        return;
      }
      focusComposerTextarea(textareaRef.current, document, window);
    });

    return () => window.cancelAnimationFrame(frame);
  }, [autoFocusRequest]);
  const [logoHoverText, setLogoHoverText] = useState('');

  const logoHoverPhrases = [
    "Awaiting your command.",
    "Ready to assist!",
    "Systems fully operational.",
    "How can I help today?",
    "Standing by for input.",
    "Ready to execute!",
    "At your service.",
    "Awaiting task parameters.",
    "Shall we begin?",
    "All systems engaged!",
    "Awaiting next directive.",
    "Ready for deployment.",
    "Standing by.",
    "How may I proceed?",
    "Fully initialized!",
    "Awaiting instructions."
  ];

  const handleSlashInput = useCallback((event: React.InputEvent<HTMLTextAreaElement>) => {
    const input = event.nativeEvent;
    const { value, selectionStart, selectionEnd } = event.currentTarget;
    const typedSlash = input.isTrusted && input.inputType === 'insertText' && input.data === '/' &&
      !input.isComposing && selectionStart === selectionEnd && value[selectionStart - 1] === '/';

    setSlashStart(start => start === null && typedSlash ? selectionStart - 1 : null);
    if (typedSlash) setSlashActiveIndex(0);
  }, []);

  const handleSlashSelection = useCallback((event: React.SyntheticEvent<HTMLTextAreaElement>) => {
    const { selectionStart, selectionEnd } = event.currentTarget;
    setSlashStart(start => start !== null && selectionStart === start + 1 && selectionEnd === selectionStart ? start : null);
  }, []);

  const hasCancellableInstructions = Boolean(activeChatId && onCancelChatInstruction && chatInstructions.length);
  const availableSlashCommands = useMemo(() => SLASH_COMMANDS.filter(command => {
    if (isAgentBuilder) return command.action === 'compact' || command.action === 'usage';
    if (command.action === 'cancel-instruction') return hasCancellableInstructions;
    return !chatMode || !['auto', 'plan', 'swarm'].includes(command.action || '');
  }), [chatMode, hasCancellableInstructions, isAgentBuilder]);

  const closeSlashPanel = useCallback(() => setSlashPanel(null), []);
  const closeInstructionMenu = useCallback((restoreFocus = false) => {
    closeSlashPanel();
    if (restoreFocus) requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
  }, [closeSlashPanel]);
  const cancelChatInstruction = useCallback((id?: string) => {
    onCancelChatInstruction?.(id);
    closeInstructionMenu(true);
  }, [closeInstructionMenu, onCancelChatInstruction]);

  const openSlashPanel = useCallback((panel: SlashPanel) => {
    if (panel === 'agents') {
      void loadStoredAgents().then(setStoredAgents);
    }
    if (panel === 'goal') {
      setGoalDraft(readStoredGoal(activeChatId));
    }
    setSlashPanelOffset({ x: 0, y: 0 });
    setSlashPanel(panel);
  }, [activeChatId]);

  const handleComposerDragStart = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (isComposerEditableTarget(event.target)) return;
    event.preventDefault();
  }, []);

  const startSlashPanelDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button,textarea,input,a')) return;

    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const origin = slashPanelOffset;

    const handleMove = (moveEvent: PointerEvent) => {
      const nextOffset = {
        x: origin.x + moveEvent.clientX - startX,
        y: origin.y + moveEvent.clientY - startY,
      };

      if (slashDragFrameRef.current !== null) {
        window.cancelAnimationFrame(slashDragFrameRef.current);
      }
      slashDragFrameRef.current = window.requestAnimationFrame(() => {
        setSlashPanelOffset(nextOffset);
        slashDragFrameRef.current = null;
      });
    };

    const stopDrag = () => {
      if (slashDragFrameRef.current !== null) {
        window.cancelAnimationFrame(slashDragFrameRef.current);
        slashDragFrameRef.current = null;
      }
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', stopDrag);
      window.removeEventListener('pointercancel', stopDrag);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', stopDrag);
    window.addEventListener('pointercancel', stopDrag);
  }, [slashPanelOffset]);

  const selectSlashCommand = useCallback((command: SlashCommand) => {
    if (slashStart === null) return;
    const currentInputValue = latestInputValueRef.current;
    setSlashStart(null);
    if (currentInputValue[slashStart] !== '/') return;

    const replacement = command.action ? '' : command.prompt;
    const nextValue = currentInputValue.slice(0, slashStart) + replacement + currentInputValue.slice(slashStart + 1);
    const nextCaret = slashStart + replacement.length;
    const textarea = textareaRef.current;

    latestInputValueRef.current = nextValue;
    setHasPromptText(Boolean(nextValue.trim()));
    notifyAgentFaceInputChange(currentInputValue, nextValue);
    setInputValue(nextValue);
    if (textarea) {
      window.requestAnimationFrame(() => {
        if (textareaRef.current === textarea && textarea.value === nextValue) {
          textarea.setSelectionRange(nextCaret, nextCaret);
        }
      });
    }

    if (command.action) {
      if (command.action === 'swarm') {
        setSwarmModeActive(!swarmModeActive);
        return;
      }
      if (command.action === 'plan' || command.action === 'auto') {
        void setPlanModeActive(command.action === 'plan');
        return;
      }
      if (command.action === 'pet') {
        onOpenPet();
        return;
      }
      if (command.action === 'compact') {
        if (!onCompact || compacting) return;
        void onCompact().catch((error: unknown) => {
          showComposerNotice('Could not compact context', error instanceof Error ? error.message : 'Please try again.');
        });
        return;
      }
      if (command.action === 'cancel-instruction' && chatInstructions.length === 1) {
        cancelChatInstruction(chatInstructions[0].id);
        return;
      }
      openSlashPanel(command.action);
    }
  }, [cancelChatInstruction, chatInstructions, onOpenPet, openSlashPanel, setInputValue, slashStart, onCompact, compacting, setPlanModeActive, swarmModeActive, setSwarmModeActive, showComposerNotice]);

  const openAgentRoomFromPanel = useCallback(() => {
    closeSlashPanel();
    onOpenAgents();
  }, [closeSlashPanel, onOpenAgents]);

  const openAgentFromPanel = useCallback((agentId: string) => {
    const agent = storedAgents.find(item => item.id === agentId);
    if (agent?.isSetup === false) {
      // Drafts are visible in Agent Room for continued setup, but selecting
      // one here would only produce a 409 at send time. Route the user back
      // to the builder instead of creating a dead chat selection.
      closeSlashPanel();
      onOpenAgents();
      return;
    }
    onAgentChange?.(agentId, agent?.name || agentId);
    closeSlashPanel();
    window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
  }, [closeSlashPanel, onAgentChange, onOpenAgents, storedAgents]);

  const establishGoal = useCallback(() => {
    writeStoredGoal(activeChatId, goalDraft);
    closeSlashPanel();
  }, [activeChatId, closeSlashPanel, goalDraft]);

  const syncGoalTextareaHeight = useCallback(() => {
    const textarea = goalTextareaRef.current;
    if (!textarea) return;
    textarea.style.height = '0px';
    const nextHeight = Math.min(Math.max(textarea.scrollHeight, 86), 176);
    textarea.style.height = `${ nextHeight }px`;
    textarea.style.overflowY = textarea.scrollHeight > 176 ? 'auto' : 'hidden';
  }, []);

  useEffect(() => {
    if (slashPanel !== 'goal') return;
    window.requestAnimationFrame(syncGoalTextareaHeight);
  }, [goalDraft, slashPanel, syncGoalTextareaHeight]);

  useEffect(() => {
    return () => {
      if (slashDragFrameRef.current !== null) {
        window.cancelAnimationFrame(slashDragFrameRef.current);
      }
    };
  }, []);

  useEffect(() => {
    SLASH_COMMANDS.forEach(command => {
      const image = new Image();
      image.decoding = 'sync';
      image.src = command.iconSrc;
    });
  }, []);

  useEffect(() => {
    if (slashActiveIndex >= availableSlashCommands.length) {
      setSlashActiveIndex(Math.max(0, availableSlashCommands.length - 1));
    }
  }, [availableSlashCommands.length, slashActiveIndex]);

  useEffect(() => {
    if (liveState !== 'idle') {
      setSlashStart(null);
      setSlashPanel(null);
    }
  }, [liveState]);

  // Save pasted and dropped files as binary FormData so the renderer never
  // base64-encodes media.
  const saveFileForAgent = useCallback(async (file: File, attachmentId: string, displayName: string) => {
    try {
      const filePath = getNativeFilePath(file);
      if (filePath) {
        setAttachments(prev => prev.map(att => att.id === attachmentId ? {
          ...att,
          uploadStatus: 'done' as const,
          mimeType: getAttachmentMimeType(displayName, file.type),
          size: file.size,
          localPath: filePath,
          preview: /^(?:image|video)\//.test(getAttachmentMimeType(displayName, file.type)) ? buildLocalFilePreviewUrl(filePath) : att.preview,
        } : att));
        return;
      }

      const formData = new FormData();
      formData.append('file', file, displayName);
      formData.append('fileName', displayName);
      formData.append('mimeType', file.type || 'application/octet-stream');

      const res = await fetch('/api/media/upload', {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(120_000),
      });

      if (!res.ok) {
        setAttachments(prev => prev.map(att => att.id === attachmentId ? { ...att, uploadStatus: 'error' as const } : att));
        return;
      }

      const data = await res.json();
      if (!data?.localPath) {
        throw new Error('The upload service did not return a local attachment path.');
      }
      setAttachments(prev => prev.map(att => {
        if (att.id !== attachmentId) return att;
        const mimeType = getAttachmentMimeType(displayName, data.mimeType || file.type);
        const nextPreview = /^(?:image|video)\//.test(mimeType) && data.localPath
          ? buildLocalFilePreviewUrl(data.localPath)
          : att.preview;
        if (nextPreview !== att.preview) revokeObjectPreview(att.preview);
        return {
          ...att,
          uploadStatus: 'done' as const,
          mimeType,
          size: file.size,
          localPath: data.localPath,
          preview: nextPreview,
        };
      }));
    } catch {
      setAttachments(prev => prev.map(att => att.id === attachmentId ? { ...att, uploadStatus: 'error' as const } : att));
    }
  }, [setAttachments]);

  // Attach files instantly, then prepare only files that do not already have a local path.
  const addFilesAndUpload = useCallback((files: File[]) => {
    const validFiles = files.filter(file => file && file.size > 0);
    if (validFiles.length === 0) return;

    notifyAgentFaceFiles(validFiles);

    const newAttachments = validFiles.map((file, index) => {
      const displayName = getAttachmentName(file);
      const localPath = getNativeFilePath(file);
      const mimeType = getAttachmentMimeType(displayName, file.type);
      const isVisualMedia = /^(?:image|video)\//.test(mimeType);
      return {
        id: `${ Date.now() }-${ index }-${ Math.random().toString(36).slice(2) }`,
        file,
        name: displayName,
        mimeType,
        size: file.size,
        preview: isVisualMedia
          ? (localPath ? buildLocalFilePreviewUrl(localPath) : URL.createObjectURL(file))
          : '',
        uploadStatus: localPath ? 'done' as const : 'uploading' as const,
        localPath: localPath || undefined,
      };
    });

    setAttachments(prev => [...prev, ...newAttachments]);

    for (const att of newAttachments) {
      if (att.uploadStatus === 'uploading') {
        void saveFileForAgent(att.file, att.id, att.name);
      }
    }
  }, [setAttachments, saveFileForAgent]);

  useEffect(() => {
    const consumeForActiveChat = () => {
      if (!activeChatId) return;
      const dropped = consumeSidebarDroppedFiles(activeChatId);
      if (dropped.length > 0) addFilesAndUpload(dropped);
    };
    consumeForActiveChat();
    const handleSidebarDrop = (event: Event) => {
      const targetId = (event as CustomEvent<{ chatId?: string }>).detail?.chatId;
      if (targetId && targetId === activeChatId) consumeForActiveChat();
    };
    window.addEventListener(SIDEBAR_FILE_DROP_EVENT, handleSidebarDrop);
    return () => window.removeEventListener(SIDEBAR_FILE_DROP_EVENT, handleSidebarDrop);
  }, [activeChatId, addFilesAndUpload]);

  useEffect(() => {
    const handleClickOutside = () => {
      setOpenPillDrop(null);
      setShowPinMenu(false);
      setSlashStart(null);
      setOpenStatusMenu(null);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpenPillDrop(null);
      setShowPinMenu(false);
      setSlashStart(null);
      setOpenStatusMenu(null);
    };
    if (openPillDrop || showPinMenu || slashStart !== null || openStatusMenu) {
      window.addEventListener('click', handleClickOutside);
      window.addEventListener('keydown', handleEscape);
    }
    return () => {
      window.removeEventListener('click', handleClickOutside);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [openPillDrop, openStatusMenu, showPinMenu, slashStart]);

  const handleComposerValueChange = useCallback((nextValue: string) => {
    const previousValue = latestInputValueRef.current;
    latestInputValueRef.current = nextValue;
    const nextHasPromptText = Boolean(nextValue.trim());
    setHasPromptText(previous => previous === nextHasPromptText ? previous : nextHasPromptText);
    notifyAgentFaceInputChange(previousValue, nextValue);
    if (onInputValueChange) onInputValueChange(nextValue);
    else setInputValue(nextValue);
  }, [onInputValueChange, setInputValue]);

  // Generate a random ID for items
  const genId = () => Math.random().toString(36).substr(2, 9);

  const handlePinFolder = async () => {
    setShowPinMenu(false);
    const desktopApi = (window as any).electronAPI;
    if (typeof desktopApi?.selectFolder !== 'function') {
      showComposerNotice('Desktop picker unavailable', 'Open the EterX desktop app to pin a workspace folder.');
      return;
    }

    try {
      const folderPath = await desktopApi.selectFolder();
      if (!folderPath) return;
      const sysIcon = typeof desktopApi.getFileIcon === 'function'
        ? await desktopApi.getFileIcon(folderPath).catch(() => null)
        : null;
      setPinnedItems(prev => {
        if (prev.some(item => item.path === folderPath)) return prev;
        return [...prev, {
          id: genId(),
          type: 'folder',
          path: folderPath,
          name: folderPath.split(/[/\\]/).pop() || 'Folder',
          systemIcon: sysIcon || undefined,
        }];
      });
    } catch {
      showComposerNotice('Folder picker unavailable', 'EterX could not open the desktop folder picker.');
    }
  };

  const handlePinFiles = async () => {
    setShowPinMenu(false);
    const desktopApi = (window as any).electronAPI;
    if (typeof desktopApi?.selectFiles !== 'function') {
      showComposerNotice('Desktop picker unavailable', 'Open the EterX desktop app to pin local files.');
      return;
    }

    try {
      const filePaths = await desktopApi.selectFiles();
      if (!Array.isArray(filePaths) || filePaths.length === 0) return;
      const newItems = await Promise.all(filePaths.map(async (filePath: string) => {
        const sysIcon = typeof desktopApi.getFileIcon === 'function'
          ? await desktopApi.getFileIcon(filePath).catch(() => null)
          : null;
        return {
          id: genId(),
          type: 'file',
          path: filePath,
          name: filePath.split(/[/\\]/).pop() || 'File',
          systemIcon: sysIcon || undefined,
        };
      }));

      setPinnedItems(prev => {
        const existingPaths = new Set(prev.map(item => item.path));
        const uniqueItems = newItems.filter(item => {
          if (existingPaths.has(item.path)) return false;
          existingPaths.add(item.path);
          return true;
        });
        return uniqueItems.length > 0 ? [...prev, ...uniqueItems] : prev;
      });
    } catch {
      showComposerNotice('File picker unavailable', 'EterX could not open the desktop file picker.');
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      addFilesAndUpload(Array.from(e.target.files));
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    setSlashStart(null);
    const pastedFiles = Array.from(e.clipboardData.files || []);
    const itemFiles = Array.from(e.clipboardData.items || [])
      .filter(item => item.kind === 'file')
      .map(item => item.getAsFile())
      .filter((file): file is File => !!file);
    // Some macOS clipboard providers expose a zero-byte placeholder file
    // before the native image is available. Ignore placeholders so the native
    // clipboard-image fallback below can handle the real screenshot.
    const files = (pastedFiles.length > 0 ? pastedFiles : itemFiles)
      .filter(file => file && file.size > 0);

    if (files.length > 0) {
      e.preventDefault();
      addFilesAndUpload(files);
      return;
    }

    const target = e.currentTarget;
    const currentValue = target.value;
    const start = Math.max(0, Math.min(target.selectionStart ?? currentValue.length, currentValue.length));
    const end = Math.max(start, Math.min(target.selectionEnd ?? start, currentValue.length));
    const eventText = e.clipboardData.getData('text/plain') || e.clipboardData.getData('text');

    // Cancel before the first await. React does not await event handlers, so
    // waiting first would allow the native paste to run a second time.
    e.preventDefault();
    if (!eventText) {
      const nativeImage = await safeReadImageFromClipboard();
      if (nativeImage) {
        const imageFile = await clipboardDataUrlToFile(nativeImage, `pasted-image-${Date.now()}.png`);
        if (imageFile) {
          addFilesAndUpload([imageFile]);
          return;
        }
      }
    }
    const pastedText = eventText || await safeReadTextFromClipboard();
    if (!pastedText) return;
    if (shouldAttachPaste(pastedText)) {
      addFilesAndUpload([new File([pastedText], `Pasted text ${Date.now()}.txt`, { type: PASTED_TEXT_MIME })]);
      return;
    }

    const nextValue = `${currentValue.slice(0, start)}${pastedText}${currentValue.slice(end)}`;
    const previousValue = latestInputValueRef.current;
    latestInputValueRef.current = nextValue;
    setHasPromptText(Boolean(nextValue.trim()));
    notifyAgentFaceInputChange(previousValue, nextValue);
    setInputValue(nextValue);
    requestAnimationFrame(() => {
      if (!target.isConnected) return;
      target.focus();
      target.selectionStart = target.selectionEnd = start + pastedText.length;
    });
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer.types.includes('Files')) e.dataTransfer.dropEffect = 'copy';
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setSlashStart(null);
    const directFiles = Array.from(e.dataTransfer.files || []);
    const itemFiles = directFiles.length > 0
      ? []
      : Array.from(e.dataTransfer.items || [])
        .filter(item => item.kind === 'file')
        .map(item => item.getAsFile())
        .filter((file): file is File => !!file);
    const files = directFiles.length > 0 ? directFiles : itemFiles;
    if (files.length > 0) addFilesAndUpload(files);
  };

  const removeAttachment = (index: number) => {
    // Editing the attachment set cancels the deferred submission intent.
    queuedSendRef.current = null;
    setAttachments(prev => {
      const newArr = [...prev];
      revokeObjectPreview(newArr[index]?.preview);
      newArr.splice(index, 1);
      return newArr;
    });
  };

  const hasPreparingAttachments = attachments.some(att => att.uploadStatus === 'uploading');
  const hasErroredAttachments = attachments.some(att => att.uploadStatus === 'error');
  const hasComposerPayload = hasPromptText || attachments.length > 0 || reviewComments.length > 0 || citations.length > 0;
  // Live, Send (including steering), and Stop share one fixed action slot.
  const composerAction = isStopping || (isAgentRunning && (!hasComposerPayload || isNetworkPaused))
    ? 'stop'
    : isNetworkPaused
      ? 'network-paused'
      : hasComposerPayload || !effectiveShowVoiceControls
        ? 'send'
        : 'live';
  const finishingDictation = dictation.phase === 'finishing';
  const waitForDictation = (composerAction === 'live' && dictation.phase !== 'idle')
    || (composerAction === 'send' && (finishingDictation || dictation.phase === 'starting'));
  const composerActionLabel = waitForDictation
    ? finishingDictation ? 'Finishing transcription' : 'Dictation in progress'
    : composerAction === 'stop'
    ? isStopping ? 'Stopping agent' : 'Stop agent'
    : composerAction === 'network-paused'
      ? 'Waiting for network'
      : composerAction === 'live'
        ? hasBackgroundLiveSession ? 'Move Live to this chat' : 'Start Live Conversation'
        : dictation.phase === 'listening' ? 'Finish dictation and send'
          : isAgentRunning ? 'Send follow-up' : 'Send message';
  const composerActionTooltip = composerAction === 'send' && !waitForDictation
    ? !hasComposerPayload ? 'Type a message to send'
      : hasErroredAttachments ? 'Remove failed attachment'
        : hasPreparingAttachments ? 'Preparing media'
          : composerActionLabel
    : composerActionLabel;
  // Capability validation belongs to the provider adapter. The composer must
  // never drop or block a real file just because a model catalogue entry uses
  // an unfamiliar vision/media name; the selected provider receives the
  // original binary and returns its native validation error if necessary.
  const getAttachmentCompatibilityIssue = useCallback((): { title: string; message: string } | null => null, []);

  const handleStopClick = useCallback(() => {
    const chatKey = activeChatId || 'new_chat';
    if (stopRequestsRef.current.has(chatKey)) return;

    queuedSendRef.current = null;
    setStoppingChatIds(previous => new Set(previous).add(chatKey));
    const stopPromise = (async () => {
      try {
        const accepted = await handleStop();
        if (accepted === false) {
          showComposerNotice('Stop request was not accepted', 'The run may already have finished. Try again if it is still active.');
        }
      } catch (error: unknown) {
        showComposerNotice('Could not stop the run', String(error instanceof Error ? error.message : error || 'Please try again.').slice(0, 180));
      } finally {
        stopRequestsRef.current.delete(chatKey);
        setStoppingChatIds(previous => {
          if (!previous.has(chatKey)) return previous;
          const next = new Set(previous);
          next.delete(chatKey);
          return next;
        });
      }
    })();

    stopRequestsRef.current.set(chatKey, stopPromise);
  }, [activeChatId, handleStop, showComposerNotice]);

  const implementingPlan = useRef(false);
  const replaceComposerDraft = useCallback((value: string) => {
    latestInputValueRef.current = value;
    setInputValue(value);
    setHasPromptText(Boolean(value.trim()));
    setSlashStart(null);
  }, [setInputValue]);

  const implementPlan = useCallback(async (draft: string) => {
    if (!onImplementPlan || !taskTracker?.planId || taskTracker.status !== 'proposed' || implementingPlan.current || isAgentRunning || !activeChatId) return;
    if (!activeConfiguredChatModel || isNetworkPaused || managedWorkspace.busy) return;
    const owner = activeChatId;
    if (latestInputValueRef.current !== draft || attachments.length) return;
    let cleared = false;
    implementingPlan.current = true;
    try {
      if (prepareManagedWorkspace && runLocation !== 'local' && !await managedWorkspace.choose(runLocation)) return;
      if (!ownsComposer(owner) || latestInputValueRef.current !== draft || !await setPlanModeActive(false)) return;
      if (!ownsComposer(owner) || readChatPlanMode(owner) || latestInputValueRef.current !== draft) return;
      if (draft) {
        replaceComposerDraft('');
        cleared = true;
      }
      const sent = await onImplementPlan({ planId: taskTracker.planId, revision: taskTracker.revision || 1 });
      if (sent === false) throw new Error('The implementation request was not accepted.');
    } catch (error) {
      if (ownsComposer(owner)) {
        if (cleared && !latestInputValueRef.current) replaceComposerDraft(draft);
        showComposerNotice('Could not start implementation', error instanceof Error ? error.message : 'Please try again.');
      }
    } finally {
      implementingPlan.current = false;
    }
  }, [onImplementPlan, taskTracker, isAgentRunning, activeChatId, activeConfiguredChatModel, isNetworkPaused, managedWorkspace, setPlanModeActive, prepareManagedWorkspace, runLocation, showComposerNotice, attachments.length, replaceComposerDraft, ownsComposer]);

  const dispatchPrompt = useCallback(async () => {
    const owner = activeChatId;
    const draft = latestInputValueRef.current;
    if (modeRequestsRef.current.has(`${owner || 'new_chat'}:plan`) || implementingPlan.current) return;
    const command = chatMode || isAgentBuilder ? null : draft.match(/^\/(plan|auto)(?:\s+([\s\S]*))?$/i);
    const message = command ? command[2] || '' : draft;
    if (command) {
      const planning = command[1].toLowerCase() === 'plan';
      if (!await setPlanModeActive(planning) || !ownsComposer(owner) || latestInputValueRef.current !== draft) return;
      replaceComposerDraft(message);
      if (!message.trim() && !attachments.length) return;
    }
    if (!chatMode && !isAgentBuilder && !isAgentRunning && !attachments.length && taskTracker?.status === 'proposed' && taskTracker.planId && onImplementPlan
      && command?.[1]?.toLowerCase() !== 'plan' && /^(?:please\s+)?implement\s+(?:(?:the|this|that)\s+)?(?:proposed\s+|implementation\s+)?plan[.!]?$/i.test(message.trim())) {
      await implementPlan(message);
      return;
    }
    if (isAgentRunning) { handleSteer(); return; }
    withPreparedWorkspace(() => {
      if (!ownsComposer(owner) || latestInputValueRef.current !== message) return;
      notifyAgentFaceSend();
      handleSend();
    });
  }, [activeChatId, chatMode, isAgentBuilder, attachments.length, setPlanModeActive, replaceComposerDraft, taskTracker, onImplementPlan, implementPlan, isAgentRunning, handleSteer, withPreparedWorkspace, handleSend, ownsComposer]);

  useEffect(() => {
    if (dictation.phase !== 'idle' || isLiveActive || isStopping || (!isAgentBuilder && managedWorkspace.busy) || queuedSendRef.current !== activeComposerChatKey || hasPreparingAttachments || hasErroredAttachments) return;
    if (!latestInputValueRef.current.trim() && attachments.length === 0 && reviewComments.length === 0 && citations.length === 0) {
      queuedSendRef.current = null;
      return;
    }
    if (isNetworkPaused) return;
    if (!isAgentRunning && !activeConfiguredChatModel) {
      queuedSendRef.current = null;
      showComposerNotice('Select a model', 'Choose a model in the picker. Connect a subscription or add an API key in Settings.');
      return;
    }
    queuedSendRef.current = null;
    const attachmentIssue = getAttachmentCompatibilityIssue();
    if (attachmentIssue) {
      showComposerNotice(attachmentIssue.title, attachmentIssue.message);
      return;
    }
    void dispatchPrompt();
  }, [dictation.phase, isLiveActive, isStopping, isAgentBuilder, managedWorkspace.busy, activeComposerChatKey, activeConfiguredChatModel, attachments.length, reviewComments.length, citations.length, getAttachmentCompatibilityIssue, hasErroredAttachments, hasPreparingAttachments, isNetworkPaused, isAgentRunning, dispatchPrompt, showComposerNotice]);

  const submitDraft = useCallback(() => {
    if (finishingDictation) return;
    if (modeRequestsRef.current.has(`${activeComposerChatKey}:plan`) || implementingPlan.current) return;
    if (isStopping && !isLiveActive) return;
    if (!isAgentBuilder && managedWorkspace.busy) {
      showComposerNotice('Preparing workspace', 'Your workspace is still being created. Send your message once it is ready.');
      return;
    }
    const hasCurrentPayload = Boolean(latestInputValueRef.current.trim()) || attachments.length > 0 || reviewComments.length > 0 || citations.length > 0;
    if (isNetworkPaused) {
      onNetworkPausedAction();
      return;
    }
    if (isLiveActive && attachments.length > 0) {
      showComposerNotice('Attachments are saved in your draft', 'End Live to send this message with its attachments.');
      return;
    }
    if (hasPreparingAttachments) {
      queuedSendRef.current = activeComposerChatKey;
      showComposerNotice('Preparing attachments', 'Your message will send as soon as every attachment is ready.');
      return;
    }
    if (hasErroredAttachments) {
      showComposerNotice('Attachment upload failed', 'Remove the failed attachment or add it again before sending.');
      return;
    }
    const attachmentIssue = getAttachmentCompatibilityIssue();
    if (attachmentIssue) {
      showComposerNotice(attachmentIssue.title, attachmentIssue.message);
      return;
    }

    if (isLiveActive) {
      const textToSubmit = latestInputValueRef.current.trim();
      if (textToSubmit) {
        if (!onLiveSendText || onLiveSendText(textToSubmit) === false) {
          showComposerNotice('Live message not sent', 'Your draft is kept. Wait for Live to connect, then send again.');
          return;
        }
        latestInputValueRef.current = '';
        setHasPromptText(false);
        setInputValue('');
      }
      return;
    }

    if (!isAgentRunning && !activeConfiguredChatModel) {
      showComposerNotice('Select a model', 'Choose a model in the picker. Connect a subscription or add an API key in Settings.');
      return;
    }
    // Never invoke the send handler for an empty composer. This can happen
    // when Enter is pressed while the UI is transitioning between states.
    if (!hasCurrentPayload) return;
    void dispatchPrompt();
  }, [finishingDictation, isAgentBuilder, managedWorkspace.busy, activeComposerChatKey, activeConfiguredChatModel, attachments.length, reviewComments.length, citations.length, getAttachmentCompatibilityIssue, hasErroredAttachments, hasPreparingAttachments, isLiveActive, isNetworkPaused, isAgentRunning, isStopping, onLiveSendText, onNetworkPausedAction, dispatchPrompt, setInputValue, showComposerNotice]);

  const submitPrompt = useDictationSubmit(dictation, submitDraft);
  const slashMenuVisible = slashStart !== null && !slashPanel && liveState === 'idle';
  const isSlashCommandDisabled = useCallback((command: SlashCommand) => {
    if (command.action === 'compact') return compacting || !onCompact;
    const mode = command.action === 'auto' ? 'plan' : command.action;
    return (mode === 'plan' || mode === 'swarm') && pendingModes.has(`${activeChatId || 'new_chat'}:${mode}`);
  }, [activeChatId, compacting, onCompact, pendingModes]);
  const selectableSlashCommands = useMemo(() => availableSlashCommands.filter(command => !isSlashCommandDisabled(command)), [availableSlashCommands, isSlashCommandDisabled]);
  const selectedSlashCommand = availableSlashCommands[slashActiveIndex];
  const activeSlashCommand = selectableSlashCommands.includes(selectedSlashCommand) ? selectedSlashCommand : selectableSlashCommands[0];

  React.useLayoutEffect(() => {
    if (!slashMenuVisible || !activeSlashCommand) return;
    const list = slashMenuRef.current?.querySelector<HTMLElement>('[data-menu-scroll-region]');
    const row = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!list || !row) return;
    const padding = Math.min(12, list.clientHeight / 4);
    const rowTop = row.offsetTop;
    const rowBottom = rowTop + row.offsetHeight;
    if (rowTop < list.scrollTop + padding) list.scrollTop = rowTop - padding;
    else if (rowBottom > list.scrollTop + list.clientHeight - padding) list.scrollTop = rowBottom - list.clientHeight + padding;
  }, [activeSlashCommand, slashMenuVisible]);

  useEffect(() => {
    if (slashMenuVisible || slashPanel || showContextUsagePanel) {
      setStashMenuOpen(false);
    }
  }, [showContextUsagePanel, slashMenuVisible, slashPanel]);

  const stashCurrentDraft = useCallback(() => {
    if (isLiveActive || finishingDictation) return;
    const draft = {
      prompt: latestInputValueRef.current,
      citations,
      reviewComments,
    };
    if (!hasStashableDraft(draft)) {
      if (stashEntries.length > 0) setStashMenuOpen((value) => !value);
      return;
    }
    const result = addStashEntry(draft);
    if (!result.ok) {
      showStashStatus(result.error || 'Could not stash draft.', true);
      return;
    }
    replaceComposerDraft('');
    clearCitations(projectPickerOwner);
    clearReviewComments(projectPickerOwner);
    setStashPulseKey((key) => key + 1);
    showStashStatus(attachments.length > 0 ? 'Stashed (attachments kept)' : 'Draft stashed');
  }, [attachments.length, citations, finishingDictation, isLiveActive, projectPickerOwner, replaceComposerDraft, reviewComments, showStashStatus, stashEntries.length]);

  const restoreStashItem = useCallback((entryId: string) => {
    const result = popStashEntryWithSwap(entryId, {
      prompt: latestInputValueRef.current,
      citations,
      reviewComments,
    });
    if (!result.ok || !result.restored) {
      showStashStatus(result.error || 'Could not restore draft.', true);
      return;
    }
    clearCitations(projectPickerOwner);
    clearReviewComments(projectPickerOwner);
    restoreCitations(projectPickerOwner, result.restored.citations);
    restoreReviewComments(projectPickerOwner, result.restored.reviewComments);
    replaceComposerDraft(result.restored.prompt);
    setStashMenuOpen(false);
    if (result.swapped) setStashPulseKey((key) => key + 1);
    showStashStatus(result.swapped ? 'Restored (previous draft stashed)' : 'Draft restored');
    window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
  }, [citations, projectPickerOwner, replaceComposerDraft, reviewComments, showStashStatus, textareaRef]);

  const handleTextareaKeyDown = useCallback((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter also finalizes IME composition. Do not submit while an input method
    // is still composing a character (keyCode 229 covers missing native
    // composition flags).
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 's') {
      if (!isLiveActive) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) stashCurrentDraft();
      }
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const { key, shiftKey } = event;

    if (slashMenuVisible && !shiftKey) {
      if ((key === 'ArrowDown' || key === 'ArrowUp') && activeSlashCommand) {
        event.preventDefault();
        const index = selectableSlashCommands.indexOf(activeSlashCommand);
        const direction = key === 'ArrowDown' ? 1 : -1;
        const next = selectableSlashCommands[(index + direction + selectableSlashCommands.length) % selectableSlashCommands.length];
        setSlashActiveIndex(availableSlashCommands.indexOf(next));
        return;
      }
      if ((key === 'Enter' || key === 'Tab') && activeSlashCommand) {
        event.preventDefault();
        if (!event.repeat) selectSlashCommand(activeSlashCommand);
        return;
      }
      if (key === 'Escape') {
        event.preventDefault();
        setSlashStart(null);
        return;
      }
    }

    if (key === 'Enter' && !shiftKey && readPromptEnterBehavior() === 'send') {
      event.preventDefault();
      if (!event.repeat && (event.currentTarget.value.trim() || (!isLiveActive && (attachments.length > 0 || reviewComments.length > 0 || citations.length > 0)))) submitPrompt();
      return;
    }
    if (key === 'Enter' || (key === 'ArrowDown' && !shiftKey)) insertComposerLineBreak(event);
  }, [activeSlashCommand, attachments.length, reviewComments.length, citations.length, availableSlashCommands, isLiveActive, selectSlashCommand, selectableSlashCommands, slashMenuVisible, stashCurrentDraft, submitPrompt]);

  const liveAnimateState: any = { boxShadow: 'none' };
  const liveTransition: any = { duration: 0.2, ease: "easeOut" };

  const isEmptyHome = !suppressEmptyHome && traceLogsLength === 0 && liveState === 'idle';
  // New chats can already have a reserved/persisted ID while still showing
  // the centered empty composer. Anchor direction follows layout, not ID.
  const isNewChatHome = isEmptyHome;
  const readComposerDraft = useCallback(() => latestInputValueRef.current, []);
  const insertMachineResult = useCallback((text: string) => {
    replaceComposerDraft([latestInputValueRef.current.trimEnd(), text].filter(Boolean).join('\n\n'));
  }, [replaceComposerDraft]);
  const showWorkspaceRail = !isAgentBuilder && (isNewChatHome || runLocation !== 'local' || openStatusMenu === 'project');
  const resolvedComposerPlaceholder = dictation.phase === 'listening' ? 'Listening…'
    : finishingDictation ? 'Transcribing…'
      : composerPlaceholder || (isLiveActive ? "Type..." : isThinking ? "Send a message while EterX works" : planModeActive && !chatMode ? "What would you like to plan?" : isNewChatHome ? "What should EterX work on?" : "Message EterX");
  const toggleStatusMenu = useCallback((event: React.MouseEvent, menu: Exclude<StatusRailMenu, null>) => {
    event.stopPropagation();
    setOpenPillDrop(null);
    setShowPinMenu(false);
    setShowAgentMenu(false);
    setShowModelMenu(false);
    setOpenStatusMenu(prev => prev === menu ? null : menu);
  }, []);
  const openProjectsFromRail = useCallback(() => {
    setOpenStatusMenu(null);
    onOpenProjects();
  }, [onOpenProjects]);
  // Keep the composer visually centered with enough breathing room to match
  // the wider Codex-style input surface on desktop. The compact layout keeps
  // its existing constrained width for narrow/embedded views.
  const shellMaxWidth = isCompressed ? 'max-w-[460px]' : 'max-w-[1105px]';
  const inputSidePadding = isCompressed ? 'px-11' : 'px-5 sm:px-6';
  const composerRadius = isCompressed ? 'rounded-[24px]' : 'rounded-[26px]';
  const modelOptions = useMemo<ChatModelOption[]>(() => {
    return storedModelSettings.modelEntries.map(entry => {
      const mode = MODEL_PROVIDER_MODE[entry.provider];
      const label = subscriptionModelLabel(entry.provider, entry.modelId) || formatModelName(entry.modelId);
      return {
        optionKey: modelEntryKey(entry.provider, entry.modelId),
        id: mode,
        provider: entry.provider,
        label,
        compactLabel: label,
        modelName: entry.modelId,
        modelId: entry.modelId,
      };
    });
  }, [storedModelSettings.modelEntries]);
  const activeModelSelection = propChatModelSelection !== undefined ? propChatModelSelection : storedModelSettings.chatModelSelection;
  const selectedModel = modelOptions.find(option => option.optionKey === activeModelSelection) || null;
  
  const getThinkingTarget = useCallback((option: ChatModelOption | null) => option ? ({
    provider: option.provider,
    modelName: option.modelId || option.modelName,
    capabilities: storedModelSettings.thinkingCapabilities[option.optionKey],
  }) : null, [storedModelSettings.thinkingCapabilities]);

  const getThinkingLevelOptions = useCallback((option: ChatModelOption | null) => {
    const target = getThinkingTarget(option);
    return target
      ? getModelThinkingOptions(target.provider, target.modelName, target.capabilities, { includeLabelDetails: false })
      : [];
  }, [getThinkingTarget]);

  const activeThinkingOptions = useMemo(() => getThinkingLevelOptions(selectedModel), [selectedModel, getThinkingLevelOptions]);
  const getEffectiveThinkingLevel = useCallback((option: ChatModelOption | null) => {
    if (!option) return null;
    const target = getThinkingTarget(option);
    if (!target) return null;
    const options = getThinkingLevelOptions(option);
    if (options.length === 0) return null;
    // The selected model's level belongs to this composer/chat. The persisted
    // per-model value is only a default for models that are not active here;
    // otherwise opening chat B can rewrite chat A's reasoning level merely
    // because both use the same model.
    const composerOwnedLevel = option.optionKey === selectedModel?.optionKey
      ? thinkingLevel
      : undefined;
    const storedLevel = modelThinkingLevels[option.optionKey];
    const resolvedCapabilities = resolveModelThinkingCapabilities(target.provider, target.modelName, target.capabilities);
    const requestedLevel = composerOwnedLevel
      || storedLevel
      || resolvedCapabilities?.defaultLevel
      || options.find(item => item.id === 'medium')?.id
      || options.find(item => item.id === 'low')?.id
      || options.find(item => item.id !== 'off')?.id
      || options[0].id;
    return normalizeThinkingLevelForModel(
      requestedLevel,
      target.provider,
      target.modelName,
      target.capabilities,
    );
  }, [getThinkingLevelOptions, getThinkingTarget, modelThinkingLevels, selectedModel?.optionKey, thinkingLevel]);
  const normalizedActiveThinkingLevel = useMemo(() => {
    return getEffectiveThinkingLevel(selectedModel);
  }, [getEffectiveThinkingLevel, selectedModel]);
  const selectedThinkingLevel = useMemo(() => {
    return normalizedActiveThinkingLevel
      ? activeThinkingOptions.find(option => option.id === normalizedActiveThinkingLevel) || activeThinkingOptions[0]
      : undefined;
  }, [activeThinkingOptions, normalizedActiveThinkingLevel]);
  const modelDisplayLabel = selectedModel?.label ?? 'Select a model';
  const getEffectiveFastMode = useCallback((option: ChatModelOption | null) => {
    if (!option) return null;
    const supported = getModelFastMode(option.optionKey);
    if (supported === null) return null;
    if (option.optionKey === selectedModel?.optionKey && propFastMode !== undefined) {
      return propFastMode;
    }
    return supported;
  }, [propFastMode, selectedModel?.optionKey, storedModelSettings]);
  const modelFastEnabled = getEffectiveFastMode(selectedModel) === true;

  // Normalize this composer's active level without rewriting model defaults.
  // Only an explicit thinking-level edit should persist a new default; a
  // catalog refresh or another chat rendering must not overwrite that choice.
  useEffect(() => {
    if (!selectedModel || !normalizedActiveThinkingLevel) return;
    if (normalizedActiveThinkingLevel !== normalizeMainAgentThinkingLevel(thinkingLevel)) {
      onThinkingLevelChange(normalizedActiveThinkingLevel, false);
    }
  }, [normalizedActiveThinkingLevel, onThinkingLevelChange, selectedModel, thinkingLevel]);

  const handleModelThinkingChange = useCallback((option: ChatModelOption, level: MainAgentThinkingLevel) => {
    const target = getThinkingTarget(option);
    if (!target) return;
    const normalizedLevel = normalizeThinkingLevelForModel(
      level,
      target.provider,
      target.modelName,
      target.capabilities,
    );
    reportTelemetryInteraction({ kind: 'model-selected', selection: 'thinking', provider: target.provider,
      model: target.modelName, effort: normalizedLevel });
    const next = { ...readModelThinkingLevels(), [option.optionKey]: normalizedLevel };
    setModelThinkingLevels(next);
    persistModelThinkingLevels(next);
    if (option.optionKey === selectedModel?.optionKey) {
      onThinkingLevelChange(normalizedLevel, true);
    }
    emitModelSettingsUpdate({
      type: 'model-thinking-level-updated',
      modelKey: option.optionKey,
      thinkingLevel: normalizedLevel,
    });
  }, [getThinkingTarget, onThinkingLevelChange, selectedModel?.optionKey]);

  const handleModelFastChange = useCallback((option: ChatModelOption, enabled: boolean) => {
    if (!setModelFastMode(option.optionKey, enabled)) return;
    if (option.optionKey === selectedModel?.optionKey) {
      onFastModeChange?.(enabled);
    }
    setStoredModelSettings(readStoredModelSettings());
    emitModelSettingsUpdate({ type: 'model-fast-mode-updated', modelKey: option.optionKey });
  }, [onFastModeChange, selectedModel?.optionKey]);

  useEffect(() => {
    const el = composerShellRef.current;
    if (!el) return;

    const dock = composerDockRef.current;
    let lastWidth = -1;
    const updateComposerWidth = (width: number) => {
      const rounded = Math.ceil(width);
      if (rounded === lastWidth) return;
      lastWidth = rounded;
      dock?.style.setProperty('--eterx-composer-actual-width', `${rounded}px`);
    };

    const observer = new ResizeObserver((entries) => {
      for (let entry of entries) {
        const width = entry.contentRect.width;
        updateComposerWidth(width);
      }
    });

    updateComposerWidth(el.getBoundingClientRect().width);
    observer.observe(el);
    return () => {
      observer.disconnect();
      dock?.style.removeProperty('--eterx-composer-actual-width');
    };
  }, []);

  useLayoutEffect(() => {
    const shell = composerShellRef.current;
    const controls = composerControlsRef.current;
    const modelContent = modelButtonContentRef.current;
    if (!shell || !controls || !modelContent) return;

    const fits = () => controls.scrollWidth <= controls.clientWidth + 1
      && modelContent.scrollWidth <= modelContent.clientWidth + 1;
    const updateRailLayout = () => {
      if (!controls.clientWidth) return;

      // Reset any horizontal overflow scroll before measuring so returned space
      // always lets the label and context meter expand smoothly.
      modelContent.scrollLeft = 0;

      // Check the real labels and controls in priority order. Fixed breakpoints
      // cannot account for the selected model, agent, or active dictation controls.
      shell.dataset.railLayout = 'inline';
      if (fits()) return;
      if (showAgentSelector) {
        shell.dataset.railLayout = 'compact';
        if (fits()) return;
      }
      shell.dataset.railLayout = 'minimal';
      setShowContextUsagePanel(false);
    };

    updateRailLayout();
    const resizeObserver = new ResizeObserver(updateRailLayout);
    resizeObserver.observe(controls);
    const dictationControl = controls.querySelector('.eterx-composer-dictation-control');
    if (dictationControl) resizeObserver.observe(dictationControl);
    // Re-run whenever dynamic controls inside the groups mount/unmount (e.g. async permissions).
    const mutationObserver = new MutationObserver(updateRailLayout);
    for (const group of controls.querySelectorAll('.eterx-chat-controls-left, .eterx-chat-controls-right')) {
      mutationObserver.observe(group, { childList: true });
    }
    const fonts = document.fonts;
    fonts.addEventListener('loadingdone', updateRailLayout);
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      fonts.removeEventListener('loadingdone', updateRailLayout);
    };
  }, [activeAgentDisplay.label, composerPermissions.defaultToFullAccess, hasContextUsage, isCompressed,
    isLiveActive, modelDisplayLabel, modelFastEnabled, selectedThinkingLevel?.label,
    showAgentSelector, showComposerControls, showComposerPermissions, effectiveShowVoiceControls]);

  // The composer is an absolute overlay. Keep the feed's bottom inset equal
  // to the complete dock height, including the queued-follow-up rail, so the
  // overlay never hides the latest content or changes scrollbar math.
  useEffect(() => {
    const dock = composerDockRef.current;
    const column = dock?.parentElement;
    if (!dock || !column) return;

    let lastInset = '';
    let lastPadding = '';
    let lastScrollbarSpace = '';
    let insetFrame = 0;
    const updateBottomInset = () => {
      insetFrame = 0;
      const feed = column.querySelector<HTMLElement>('.eterx-chat-feed-scroll');
      if (feed) {
        const scrollbarSpace = `${Math.max(0, feed.offsetWidth - feed.clientWidth)}px`;
        if (scrollbarSpace !== lastScrollbarSpace) {
          lastScrollbarSpace = scrollbarSpace;
          column.style.setProperty('--eterx-chat-scrollbar-space', scrollbarSpace);
        }
      }
      const height = Math.ceil(dock.getBoundingClientRect().height);
      const padding = getComputedStyle(dock).paddingTop;
      if (padding !== lastPadding) {
        lastPadding = padding;
        dock.style.setProperty('--eterx-composer-top-padding', padding);
      }
      const inset = `${ Math.max(160, height + 12) }px`;
      if (inset === lastInset) return;
      lastInset = inset;
      column.style.setProperty('--eterx-chat-composer-inset', inset);
      column.style.setProperty('--eterx-chat-feed-bottom-space', inset);
    };
    const scheduleInset = () => { if (!insetFrame) insetFrame = requestAnimationFrame(updateBottomInset); };

    updateBottomInset();
    const observer = new ResizeObserver(scheduleInset);
    observer.observe(dock);
    observer.observe(column);
    window.addEventListener('resize', scheduleInset);

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', scheduleInset);
      cancelAnimationFrame(insetFrame);
      column.style.removeProperty('--eterx-chat-composer-inset');
      column.style.removeProperty('--eterx-chat-feed-bottom-space');
      column.style.removeProperty('--eterx-chat-scrollbar-space');
    };
  }, [isCompressed, isEmptyHome, queuedFollowUps.length]);

  const selectChatModelOption = useCallback((option: ChatModelOption) => {
    // Resolve while the option is still inactive, so its saved level wins
    // over the previous model's composer-owned level. React batches both
    // callbacks into the same selection update, including sub-agent surfaces.
    const nextThinkingLevel = getEffectiveThinkingLevel(option);
    reportTelemetryInteraction({ kind: 'model-selected', selection: 'model', provider: option.provider,
      model: option.modelId || option.modelName, effort: nextThinkingLevel ?? undefined });
    if (onModelSelectionChange) {
      onModelSelectionChange(option.optionKey);
    }
    onFastModeChange?.(undefined);
    if (nextThinkingLevel) {
      onThinkingLevelChange(nextThinkingLevel, true);
    }
    if (modelSelectionScope === 'surface') {
      return;
    }
    const nextOverrides = { ...storedModelSettings.modelOverrides, [option.provider]: option.modelId || option.modelName };

    appStorage.setItems({
      [CHAT_MODEL_SELECTION_STORAGE_KEY]: option.optionKey,
      [MODEL_OVERRIDE_STORAGE_KEY]: JSON.stringify(nextOverrides),
    });
    writeStoredAgentMode(option.id);
    setStoredModelSettings(prev => ({
      ...prev,
      modelOverrides: nextOverrides,
      chatModelSelection: option.optionKey,
    }));
    emitModelSettingsUpdate({
      type: 'model-selection-updated',
      modelOverrides: nextOverrides,
      chatModelSelection: option.optionKey,
    });
    syncRuntimeModelOverrides(nextOverrides);
    onModeChange(option.id);
  }, [getEffectiveThinkingLevel, onFastModeChange, onThinkingLevelChange, modelSelectionScope, onModeChange, storedModelSettings.modelOverrides, onModelSelectionChange]);
  const controlPopoutVerticalClass = 'bottom-[calc(100%+8px)]';
  const pillPopoutVerticalClass = isEmptyHome ? 'bottom-full mb-2' : 'bottom-[calc(100%+72px)] mb-0';
  const contextUsageBreakdown = useMemo(() => (
    (contextUsage?.breakdownSource === 'serialized_payload' || contextUsage?.breakdown) && contextUsage?.breakdown
      ? normalizeContextUsageBreakdown(contextUsage.breakdown, contextUsage.usedTokens)
      : null
  ), [contextUsage?.breakdownSource, contextUsage?.breakdown, contextUsage?.usedTokens]);
  const contextUsageRows = useMemo(() => (
    contextUsageBreakdown
      ? CONTEXT_USAGE_CATEGORIES
          .filter(({ key }) => (key !== 'providerOverhead' && key !== 'instructions') || contextUsageBreakdown[key] > 0)
          .map(category => ({
            ...category,
            label: category.key === 'skills'
              ? 'Loaded skills'
              : category.key === 'subagentDefinitions' ? 'Subagent definitions' : category.label,
            tokens: contextUsageBreakdown[category.key],
          }))
      : []
  ), [contextUsageBreakdown]);
  const instructionSegment = useMemo(() => contextUsageRows.find(row => row.key === 'instructions'), [contextUsageRows]);
  const dockPositionClass = isEmptyHome
    ? 'top-[45%] -translate-y-1/2'
    : `eterx-chat-input-dock-active top-auto bottom-0 ${isCompressed ? 'pb-4 pt-8' : 'pb-5 pt-10'}`;
  const surfaceRadiusClass = isLiveActive
    ? inputValue.includes('\n') || inputValue.length > 55 ? 'rounded-[22px]' : 'rounded-full'
    : composerRadius;
  const surfacePaddingClass = isLiveActive ? 'p-1' : isCompressed ? 'pt-2 pb-2' : 'pt-2.5 pb-2';
  const surfaceBorderClass = 'border border-transparent';

  return (
    <div ref={composerDockRef} className={`eterx-chat-input-dock absolute left-0 right-0 z-30 flex w-full flex-col items-center ${dockPositionClass} ${inputSidePadding}`}
      data-home={isEmptyHome ? 'true' : 'false'}
      data-compressed={isCompressed ? 'true' : 'false'}
      onDragStart={handleComposerDragStart}
    >
        <AnimatePresence>{showScrollBottom && traceLogsLength > 0 && !isEmptyHome && !showModelMenu && !showAgentMenu && !showContextUsagePanel && !slashMenuVisible && !slashPanel && !openStatusMenu && (
          <motion.button
            type="button"
            aria-label="Jump to latest message"
            onClick={onScrollToBottom}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, pointerEvents: 'auto' }}
            exit={{ opacity: 0, pointerEvents: 'none' }}
            transition={{ duration: reduceMotion ? 0 : 0.12 }}
            style={{ top: 'calc(var(--eterx-composer-top-padding, 0px) - 36px)' }}
            className="eterx-composer-scroll-latest absolute z-[70] flex h-8 w-8 items-center justify-center rounded-full border border-white/15 bg-[#18181b]/55 text-white/85 shadow-[0_8px_24px_rgba(0,0,0,0.34)] backdrop-blur-md transition-[background-color,border-color,color,box-shadow] hover:bg-[#26262a]/72 hover:text-white cursor-pointer"
          >
            <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
          </motion.button>
        )}</AnimatePresence>

      {dictationError && (
        <div role="alert" className="mb-2 flex items-center gap-3 rounded-xl border border-amber-400/20 bg-[#25221d] px-3 py-2 text-[12px] text-amber-100">
          <span className="min-w-0 flex-1 break-words">{dictationError}</span>
          {onDismissDictationError && (
            <button type="button" onClick={onDismissDictationError} aria-label="Dismiss dictation error" className="shrink-0 rounded-lg p-1 text-amber-200/80 hover:bg-white/10 hover:text-amber-100">
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
      {liveError && (
        <div role="alert" className="mb-2 flex items-center gap-3 rounded-xl border border-amber-400/20 bg-[#25221d] px-3 py-2 text-[12px] text-amber-100">
          <span className="min-w-0 flex-1 break-words">{liveError}</span>
          {!isLiveActive && <button type="button" disabled={managedWorkspace.busy} onClick={startLiveWithWorkspace} className="shrink-0 rounded-lg px-2 py-1 font-medium hover:bg-white/10">Retry Live</button>}
        </div>
      )}
      {isEmptyHome && !isThinking && (
          <div
            className={`absolute bottom-full left-1/2 -translate-x-1/2 flex flex-col items-center w-full pointer-events-none ${ isCompressed ? 'mb-4 max-w-[460px]' : 'mb-6 max-w-[660px]' }`}
          >
            <div className={`flex w-fit max-w-full items-center ${ isCompressed ? 'gap-3' : 'gap-5'}`}>
              <div
                className={`relative inline-flex shrink-0 items-center justify-center group cursor-pointer pointer-events-auto transition-all duration-500 ease-[cubic-bezier(0.2,0.8,0.2,1)] hover:scale-105 ${ isCompressed ? 'h-[44px] w-[44px]' : 'h-[58px] w-[58px]' }`}
                onMouseEnter={() => {
                  setLogoHoverText(logoHoverPhrases[Math.floor(Math.random() * logoHoverPhrases.length)]);
                  setIsLogoHovered(true);
                }}
                onMouseLeave={() => setIsLogoHovered(false)}
                onFocus={() => {
                  if (!isLogoHovered) {
                    setLogoHoverText(logoHoverPhrases[Math.floor(Math.random() * logoHoverPhrases.length)]);
                    setIsLogoHovered(true);
                  }
                }}
                onBlur={() => setIsLogoHovered(false)}
              >
                <AgentFace
                  size={isCompressed ? 'work' : 'welcome'}
                  mode="idle"
                  interactive
                  ariaLabel="EterX agent face"
                  className="transition-transform duration-500 ease-out group-hover:scale-110"
                />
                <AnimatePresence>
                  {isLogoHovered && (
                    <motion.div
                      initial={{ opacity: 0, y: 12, x: '-50%', scale: 0.9, filter: "blur(4px)" }}
                      animate={{ opacity: 1, y: 0, x: '-50%', scale: 1, filter: "blur(0px)" }}
                      exit={{ opacity: 0, y: 8, x: '-50%', scale: 0.95, filter: "blur(2px)" }}
                      transition={{ type: "spring", stiffness: 300, damping: 25 }}
                      className="eterx-composer-popout absolute bottom-full left-1/2 z-50 isolate flex max-w-[calc(100vw-24px)] items-center justify-center whitespace-nowrap rounded-[14px] border border-white/10 bg-[#111111]/60 px-4 py-2.5 shadow-none backdrop-blur-[24px] pointer-events-auto origin-bottom"
                    >
                      {/* Glass tail using rotated square placed behind */}
                      <div className="eterx-composer-popout-caret pointer-events-none absolute -bottom-[5px] left-1/2 z-0 h-[12px] w-[12px] -translate-x-1/2 rotate-45 rounded-[2px] border-b border-r border-white/10 bg-[#111111]/60 shadow-none backdrop-blur-[24px]"></div>

                      <span className="eterx-logo-popout-text relative z-10 min-w-0 truncate text-[13px] font-medium tracking-wide text-transparent bg-clip-text bg-gradient-to-b from-white via-white/90 to-white/50 drop-shadow-none">
                        {logoHoverText}
                      </span>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
              <h1 className={`eterx-home-greeting m-0 min-w-0 select-none border-none bg-transparent p-0 text-left font-sans font-medium leading-[1.08] tracking-tight text-[var(--foreground)] shadow-none ${ isCompressed ? 'max-w-[360px] truncate text-[30px]' : 'text-[44px] whitespace-nowrap'}`}>
                {greeting}
              </h1>
            </div>
          </div>
      )}

      {!isEmptyHome && (executionPhase === 'steering' || executionPhase === 'waiting_input' || executionPhase === 'waiting_background' || executionPhase === 'stopping' || executionPhase === 'settling' || pendingSteerCount > 0) && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none mb-1.5 flex w-full max-w-full items-center justify-start px-1"
          style={{ width: 'var(--eterx-composer-actual-width, var(--eterx-composer-max, 680px))' }}
        >
          <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-0.5 text-[11px] text-white/70 backdrop-blur-sm">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                executionPhase === 'stopping'
                  ? 'bg-rose-400'
                  : executionPhase === 'waiting_input'
                    ? 'bg-amber-300'
                    : 'bg-emerald-300 animate-pulse'
              }`}
            />
            <span>
              {executionPhase === 'stopping'
                ? 'Stopping…'
                : executionPhase === 'settling'
                  ? 'Finishing up…'
                  : executionPhase === 'waiting_input'
                    ? (waitingReason || 'Waiting for your answer…')
                    : executionPhase === 'steering' || pendingSteerCount > 0
                      ? (pendingSteerCount > 1 ? `Steering live (${pendingSteerCount})…` : 'Steering live…')
                      : activeBackgroundCount > 0
                        ? `Waiting on ${activeBackgroundCount} background task${activeBackgroundCount === 1 ? '' : 's'}…`
                        : 'Waiting on background work…'}
            </span>
          </span>
        </div>
      )}

      {!isEmptyHome && (queuedFollowUps.length > 0 || queueHeld) && (
        <div
          role="region"
          aria-label="Queued follow-ups"
          className="eterx-queued-followup-rail pointer-events-auto mb-1.5 w-full max-w-full"
          style={{ width: 'var(--eterx-composer-actual-width, var(--eterx-composer-max, 680px))' }}
        >
          <div className="w-full">
            {(queueHeld || (onToggleQueueHold && queuedFollowUps.some(item => item.serverBacked))) && (
              <div className="mb-1.5 flex items-center justify-end gap-2 px-1 text-[11px] text-white/55">
                {queueHeld && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/12 px-2 py-0.5 text-amber-200/90">
                    <Pause className="h-3 w-3" strokeWidth={2} />
                    <span>{queueHeldReason || 'Queue paused'}</span>
                  </span>
                )}
                {onToggleQueueHold && (
                  <button
                    type="button"
                    onClick={() => { void onToggleQueueHold(!queueHeld); }}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] text-white/65 transition-colors hover:bg-white/[0.08] hover:text-white/90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-white/30"
                    aria-label={queueHeld ? 'Resume queued follow-ups' : 'Pause queued follow-ups'}
                  >
                    {queueHeld ? <Play className="h-3 w-3" strokeWidth={2} /> : <Pause className="h-3 w-3" strokeWidth={2} />}
                    <span>{queueHeld ? 'Resume queue' : 'Pause queue'}</span>
                  </button>
                )}
              </div>
            )}
            <div className="flex max-h-[220px] flex-col items-end gap-2 overflow-y-auto overscroll-contain px-0.5 pb-0.5 eterx-scrollbar">
              {queuedFollowUps.map((message, idx) => {
                const attachmentCount = message.attachments?.length || message.attachmentCount || 0;
                const fallbackLabel = `${ attachmentCount } attachment${ attachmentCount === 1 ? '' : 's' }`;
                const queueActionKey = `${message.chatId || activeComposerChatKey}:${message.id}`;
                const isSending = sendingQueuedFollowUpIds.has(queueActionKey);
                const isPending = message.deliveryState === 'pending';
                const isEditable = Boolean(onEditQueuedFollowUp && message.serverBacked && message.lane !== 'steering_handoff' && message.lane !== 'automatic' && !isPending);
                const isEditing = editingQueuedId === message.id;
                const prevItem = idx > 0 ? queuedFollowUps[idx - 1] : undefined;
                const nextItem = idx < queuedFollowUps.length - 1 ? queuedFollowUps[idx + 1] : undefined;
                const afterNextItem = idx < queuedFollowUps.length - 2 ? queuedFollowUps[idx + 2] : undefined;
                const canMoveUp = Boolean(onReorderQueuedFollowUp && message.serverBacked && prevItem?.serverBacked && message.lane !== 'steering_handoff' && prevItem.lane !== 'steering_handoff' && message.lane !== 'automatic' && prevItem.lane !== 'automatic');
                const canMoveDown = Boolean(onReorderQueuedFollowUp && message.serverBacked && nextItem?.serverBacked && message.lane !== 'steering_handoff' && nextItem.lane !== 'steering_handoff' && message.lane !== 'automatic' && nextItem.lane !== 'automatic');
                const actionLabel = message.deliveryState === 'rejected' || message.deliveryState === 'uncertain'
                  ? 'Retry' : isThinking ? message.rendererOwned ? 'Send next' : 'Steer' : 'Send now';
                const commitEdit = async () => {
                  const trimmed = editingQueuedText.trim();
                  if (!trimmed || !onEditQueuedFollowUp) return;
                  if (!beginQueueAction(`${queueActionKey}:edit`)) return;
                  try {
                    const ok = await onEditQueuedFollowUp(message.id, trimmed, message.chatId);
                    if (ok === false) showComposerNotice('Could not update queued message', 'The message may have already started.');
                    else {
                      setEditingQueuedId(null);
                      setEditingQueuedText('');
                    }
                  } finally {
                    finishQueueAction(`${queueActionKey}:edit`);
                  }
                };
                return (
                  <div key={message.id} data-composer-arrival={message.id === arrivingFollowUpId || undefined} className="group/pending flex max-w-[90%] min-w-0 shrink-0 items-center gap-1.5 rounded-[20px] bg-[#202020] px-3.5 py-2.5 text-[13px] leading-5 text-[var(--foreground)]">
                    <div className="min-w-0 flex-1">
                      {isEditing ? (
                        <div className="flex flex-col gap-1.5">
                          <textarea
                            value={editingQueuedText}
                            onChange={e => setEditingQueuedText(e.target.value)}
                            onKeyDown={e => {
                              if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault();
                                void commitEdit();
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                setEditingQueuedId(null);
                                setEditingQueuedText('');
                              }
                            }}
                            rows={2}
                            autoFocus
                            className="w-full min-w-[200px] resize-none rounded-lg border border-white/15 bg-black/30 px-2 py-1 text-[13px] leading-5 text-[var(--foreground)] outline-hidden focus:border-white/30"
                            aria-label="Edit queued message"
                          />
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => { setEditingQueuedId(null); setEditingQueuedText(''); }}
                              className="rounded-full px-2 py-0.5 text-[11px] text-white/60 hover:bg-white/[0.08] hover:text-white/90"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={!editingQueuedText.trim()}
                              onClick={() => { void commitEdit(); }}
                              className="rounded-full bg-white/12 px-2.5 py-0.5 text-[11px] text-white/90 hover:bg-white/20 disabled:opacity-40"
                            >
                              Save
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          {message.text && <div className="whitespace-pre-wrap break-words">{message.text}</div>}
                          {message.attachments?.length
                            ? <QueuedMessageAttachments attachments={message.attachments} media={chatMedia} />
                            : attachmentCount > 0 && <span className="text-xs text-[var(--muted-foreground)]">{fallbackLabel}</span>}
                          {(message.deliveryState || message.steerWhenReadyRunId) && (
                            <div role="status" className="mt-1 text-[11px] text-[var(--muted-foreground)]">
                              {message.steerWhenReadyRunId
                                ? 'Parked — will steer as soon as this turn starts…'
                                : isPending ? 'Queuing…' : message.deliveryState === 'uncertain' ? 'Waiting for confirmation…' : 'Not sent. Retry when ready.'}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                    {!isEditing && (canMoveUp || canMoveDown) && (
                      <div className="flex shrink-0 flex-col gap-0.5">
                        <button
                          type="button"
                          disabled={!canMoveUp}
                          onClick={async () => {
                            if (!canMoveUp || !prevItem || !onReorderQueuedFollowUp) return;
                            await onReorderQueuedFollowUp(message.id, prevItem.id, message.chatId);
                          }}
                          className="flex h-4 w-5 items-center justify-center rounded text-white/40 transition-colors hover:bg-white/[0.08] hover:text-white/85 disabled:opacity-25"
                          aria-label="Move queued message up"
                          title="Move up"
                        >
                          <ArrowUp className="h-3 w-3" strokeWidth={2} />
                        </button>
                        <button
                          type="button"
                          disabled={!canMoveDown}
                          onClick={async () => {
                            if (!canMoveDown || !onReorderQueuedFollowUp) return;
                            await onReorderQueuedFollowUp(message.id, afterNextItem?.id ?? null, message.chatId);
                          }}
                          className="flex h-4 w-5 items-center justify-center rounded text-white/40 transition-colors hover:bg-white/[0.08] hover:text-white/85 disabled:opacity-25"
                          aria-label="Move queued message down"
                          title="Move down"
                        >
                          <ArrowDown className="h-3 w-3" strokeWidth={2} />
                        </button>
                      </div>
                    )}
                    {!isEditing && isEditable && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingQueuedId(message.id);
                          setEditingQueuedText(message.text || '');
                        }}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white/50 transition-colors hover:bg-white/[0.08] hover:text-white/85 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-white/30"
                        aria-label="Edit queued follow-up"
                        title="Edit"
                      >
                        <Pencil className="h-3.5 w-3.5" strokeWidth={2} />
                      </button>
                    )}
                    {!isEditing && (
                    <button
                      type="button"
                      disabled={!onSendQueuedFollowUp || isSending || isPending}
                      onClick={async () => {
                        if (!onSendQueuedFollowUp || isSending) return;
                        if (!beginQueueAction(queueActionKey)) return;
                        try {
                          const sent = await onSendQueuedFollowUp(message);
                          if (sent === false) showComposerNotice('Message was not sent', 'The queued message is still available. Try again.');
                        } catch {
                          showComposerNotice('Could not send queued message', 'Please try again.');
                        } finally {
                          finishQueueAction(queueActionKey);
                        }
                      }}
                      className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-full px-2 text-[11px] text-white/65 transition-colors hover:bg-white/[0.08] hover:text-white/90 disabled:cursor-default disabled:opacity-45 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-white/30"
                      aria-label={`${actionLabel} queued message`}
                      aria-busy={isSending || isPending}
                      title={actionLabel === 'Steer' ? 'Send this message to the active agent' : actionLabel}
                    >
                      {isSending || isPending ? <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/25 border-t-white/80" /> : <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={2.05} />}
                      <span>{actionLabel}</span>
                    </button>
                    )}
                    <button
                      type="button"
                      disabled={!onRemoveQueuedFollowUp}
                      onClick={async () => {
                        if (!onRemoveQueuedFollowUp) return;
                        const removalKey = `${queueActionKey}:remove`;
                        if (!beginQueueAction(removalKey)) return;
                        try {
                          const removed = await onRemoveQueuedFollowUp(message.id, message.chatId);
                          if (removed === false) showComposerNotice('Could not remove queued message', 'The removal was not confirmed. Please try again.');
                        } catch {
                          showComposerNotice('Could not remove queued message', 'Please try again.');
                        } finally {
                          finishQueueAction(removalKey);
                        }
                      }}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white/50 transition-colors hover:bg-white/[0.08] hover:text-white/80 disabled:opacity-40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-white/30"
                      aria-label="Remove queued follow-up"
                      title="Remove"
                    >
                      <X className="h-3.5 w-3.5" strokeWidth={2} />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <div
        ref={composerShellRef}
        className={`eterx-composer-shell w-full ${ shellMaxWidth } flex flex-col pointer-events-auto relative`}
         style={!isCompressed ? { width: '100%' } : undefined}
          data-compressed={isCompressed ? 'true' : undefined}
          data-composer-controls={showComposerControls ? undefined : 'hidden'}
         data-new-chat={isNewChatHome ? 'true' : undefined}
         data-status-rail={showWorkspaceRail ? 'true' : undefined}
         data-agent-builder={isAgentBuilder ? 'true' : undefined}
         data-typing={hasPromptText ? 'true' : undefined}
         onDragStart={handleComposerDragStart}
      >
        {topBanner}
        {workspaceVisible && activeChatId && !isLiveActive && <MachineChatStrip parent={activeChatId} />}
        {activeChatId && approvalRunActive && <ComposerToolApprovals key={activeChatId} chatId={activeChatId} />}

        <AnimatePresence>
          {showContextUsagePanel && contextUsage && contextUsage.contextWindow > 0 && (() => {
            const safeUsedTokens = Math.max(0, Math.round(contextUsage.usedTokens));
            const safeContextWindow = Math.max(1, Math.round(contextUsage.contextWindow));
            const utilization = Math.max(0, Math.min(100, (safeUsedTokens / safeContextWindow) * 100));
            const remainingTokens = Math.max(0, safeContextWindow - safeUsedTokens);
            const compaction = contextUsage.compaction;
            const compactionCancelled = compaction?.phase === 'failed'
              && /cancelled|canceled|stopped by user/i.test(compaction.summary || '');
            const compactionTitle = compaction?.phase === 'failed'
              ? compactionCancelled ? 'Context compaction stopped' : 'Failed to compact'
              : compaction?.phase === 'compacted'
                ? ''
                : compaction?.phase === 'retrying'
                  ? 'Retrying compaction'
                  : compaction?.phase === 'compacting' ? 'Compacting context' : '';
            return (
              <motion.section
                ref={contextUsagePanelRef}
                role="dialog"
                aria-label="Context usage details"
                initial={{ opacity: 0, y: 8, scale: 0.985 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 6, scale: 0.99 }}
                transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
                className="eterx-context-usage-panel eterx-frosted-overlay absolute bottom-[calc(100%+10px)] left-0 z-[85] w-full max-h-[min(520px,calc(100vh-170px))] overflow-y-auto eterx-scrollbar rounded-[16px] border px-3.5 pb-3 pt-2 shadow-2xl"
                onClick={event => event.stopPropagation()}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="eterx-context-panel-title text-[14px] font-semibold tracking-[-0.01em]">Context usage</h2>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span
                      className="eterx-context-panel-meta text-[10.5px] font-medium tabular-nums"
                      title={contextUsage.cacheStatus?.detail || 'No provider cache measurement is available.'}
                      aria-label={contextUsage.cacheStatus?.detail || 'No provider cache measurement is available.'}
                    >
                      {contextUsage.cacheStatus?.label || 'Cache unreported'}
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowContextUsagePanel(false)}
                      aria-label="Close context usage"
                      className="eterx-context-panel-close flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors"
                    >
                      <X className="h-4 w-4" strokeWidth={1.9} />
                    </button>
                  </div>
                </div>

                <div className="mt-3 flex items-end justify-between gap-4 tabular-nums">
                  <div>
                    <div className="eterx-context-panel-percent text-[13px] font-semibold">
                      {formatContextUsagePercent(utilization)} used
                    </div>
                    <div className="eterx-context-panel-meta mt-0.5 text-[10.5px] font-medium">
                      {formatContextUsageTokenCount(remainingTokens)} tokens available
                    </div>
                  </div>
                  <div className="eterx-context-panel-total text-right text-[12px] font-medium">
                    {formatContextUsageTokenCount(safeUsedTokens)} / {formatExactContextTokens(safeContextWindow)} tokens
                  </div>
                </div>
                {contextUsage.contextLimitNote && (
                  <div className="eterx-context-panel-meta mt-1 text-[10.5px] leading-4">
                    {contextUsage.contextLimitNote}
                  </div>
                )}
                {contextUsage.measurementNote && (
                  <div className="eterx-context-panel-meta mt-1 text-[10.5px] leading-4">
                    {contextUsage.measurementNote}
                  </div>
                )}

                <div className="eterx-context-panel-track mt-2 h-1.5 overflow-hidden rounded-full">
                  <div className="flex h-full overflow-hidden rounded-full" style={{ width: `${utilization}%` }}>
                    {contextUsageRows.length > 0
                      ? contextUsageRows.filter(row => row.tokens > 0).map(row => (
                          <span
                            key={row.key}
                            className="h-full min-w-[2px] border-r border-black/20 last:border-r-0"
                            style={{ backgroundColor: row.color, width: `${(row.tokens / Math.max(1, safeUsedTokens)) * 100}%` }}
                            aria-hidden="true"
                          />
                        ))
                      : <span className="eterx-context-panel-unclassified h-full w-full" aria-hidden="true" />}
                  </div>
                </div>

                {contextUsage.cacheStatus && (
                  <section className="mt-3" aria-label="Prompt cache">
                    <div className="flex items-baseline justify-between gap-3">
                      <h3 className="eterx-context-panel-title text-[11px] font-semibold">Prompt cache</h3>
                      {contextUsage.providerMetrics && (
                        <span className="eterx-context-panel-meta text-[10.5px]">
                          {contextUsage.providerMetrics.scope === 'turn' ? 'Whole turn' : 'Latest request'}
                        </span>
                      )}
                    </div>
                    {contextUsage.providerMetrics?.cacheHitRatio != null && (
                      <div className="eterx-context-panel-track mt-1.5 h-1.5 overflow-hidden rounded-full"
                        role="meter" aria-label="Cached input" aria-valuemin={0} aria-valuemax={100}
                        aria-valuenow={Number((100 * contextUsage.providerMetrics.cacheHitRatio).toFixed(2))}>
                        <div className="h-full rounded-full bg-emerald-500" style={{ width: `${100 * contextUsage.providerMetrics.cacheHitRatio}%` }} />
                      </div>
                    )}
                    <div className="eterx-context-panel-meta mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] leading-4 tabular-nums">
                      {contextUsage.providerMetrics?.cachedInputTokens != null && <span>{contextUsage.providerMetrics.cachedInputTokens.toLocaleString()} cached</span>}
                      {contextUsage.providerMetrics?.uncachedInputTokens != null && <span>{contextUsage.providerMetrics.uncachedInputTokens.toLocaleString()} uncached</span>}
                      {!!contextUsage.providerMetrics?.unreportedInputTokens && <span>{contextUsage.providerMetrics.unreportedInputTokens.toLocaleString()} without cache detail</span>}
                      {contextUsage.providerMetrics?.cacheWriteTokens != null && <span>{contextUsage.providerMetrics.cacheWriteTokens.toLocaleString()} written</span>}
                      {contextUsage.cacheStatus.sessionReused != null && (
                        <span title="Session reuse keeps the conversation available. The provider reports cached tokens separately.">
                          {contextUsage.cacheStatus.sessionReused ? 'Continued provider session' : 'New provider session'}
                        </span>
                      )}
                      {contextUsage.providerMetrics?.cacheHitRatio == null && contextUsage.providerMetrics?.cachedInputTokens == null
                        && !contextUsage.providerMetrics?.cacheWriteTokens && <span>{contextUsage.cacheStatus.detail}</span>}
                    </div>
                  </section>
                )}

                {contextUsageRows.length > 0 && (
                  <>
                    <h3 className="eterx-context-panel-title mt-3 text-[11px] font-semibold">Request composition</h3>
                    <div className={`eterx-context-panel-rows mt-1 grid ${isCompressed ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-2'} gap-x-6 gap-y-0.5`}>
                      {contextUsageRows.map(row => (
                        <div key={row.key} className="eterx-context-panel-row flex h-7 items-center gap-2.5 rounded-[8px] px-1.5">
                          <span className="h-3 w-3 shrink-0 rounded-[3px]" style={{ backgroundColor: row.color }} aria-hidden="true" />
                          <span className="eterx-context-panel-row-label min-w-0 flex-1 truncate text-[12px] font-medium">{row.label}</span>
                          <span className="eterx-context-panel-row-value shrink-0 text-[12px] font-medium tabular-nums" title={row.key === 'instructions' ? `${row.tokens.toLocaleString()} tokens · retained across compaction` : undefined}>
                            {formatContextUsageTokenCount(row.tokens)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {compaction && compaction.phase !== 'compacted' && compactionTitle && (
                  <div
                    className="eterx-context-compaction-state mt-3 rounded-[10px] px-2.5 py-2"
                    data-phase={compaction.phase}
                    role={compaction.phase === 'failed' && !compactionCancelled ? 'alert' : 'status'}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="eterx-context-compaction-title text-[11px] font-semibold">{compactionTitle}</span>
                      {compaction.timestamp && (
                        <span className="eterx-context-panel-meta shrink-0 text-[9.5px] font-medium">
                          {new Date(compaction.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      )}
                    </div>
                    <div className="eterx-context-compaction-copy mt-0.5 text-[10px] leading-[14px]">
                      {compaction.phase === 'failed' ? (
                        <>
                          Full context preserved.
                          {!compactionCancelled && compaction.nextAttemptTokens ? ` Next attempt at ${formatContextTokenCount(compaction.nextAttemptTokens)} tokens.` : ''}
                          {!compactionCancelled && compaction.nextContextWindow ? ` Chat budget raised to ${formatContextTokenCount(compaction.nextContextWindow)}.` : ''}
                        </>
                      ) : (
                        <>
                          Preserving continuity from {compaction.beforeTokensEstimated === false ? '' : 'approximately '}{formatContextTokenCount(compaction.beforeTokens || 0)} tokens.
                        </>
                      )}
                    </div>
                  </div>
                )}
              </motion.section>
            );
          })()}
        </AnimatePresence>

        {!isAgentBuilder && slashPanel === 'agents' && (
          <div
            className="eterx-composer-popout absolute bottom-[calc(100%+12px)] left-1/2 z-40 w-[min(320px,calc(100vw-64px))] select-none overflow-hidden rounded-[20px] border border-white/[0.10] bg-[#1C1C1C] p-1.5 text-[#F2F0EC] shadow-none"
            style={{ transform: `translate(calc(-50% + ${ slashPanelOffset.x }px), ${ slashPanelOffset.y }px)` }}
            onClick={(event) => event.stopPropagation()}
          >
            <div
              className="flex h-9 cursor-grab touch-none items-center justify-between gap-3 px-2 active:cursor-grabbing"
              onPointerDown={startSlashPanelDrag}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <span className="truncate text-[13px] font-semibold tracking-normal text-white">Agents</span>
              </span>
              <button
                type="button"
                onClick={closeSlashPanel}
                aria-label="Close agents"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-white/52 transition-colors hover:bg-white/[0.06] hover:text-white"
              >
                <X className="h-3.5 w-3.5" strokeWidth={2.4} />
              </button>
            </div>

            <div className="max-h-[214px] overflow-y-auto pr-1 pb-1 eterx-scrollbar">
              {storedAgents.filter(agent => agent.isSetup !== false).length > 0 ? (
                storedAgents.filter(agent => agent.isSetup !== false).map(agent => (
                  <button
                    key={agent.id}
                    type="button"
                    onClick={() => openAgentFromPanel(agent.id)}
                    className={`group flex min-h-[40px] w-full items-center rounded-[13px] px-3 py-2 text-left transition-colors duration-75 ${ selectedAgent === agent.id ? 'bg-white/[0.08]' : 'hover:bg-white/[0.055]' }`}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-semibold text-[#F2F0EC] group-hover:text-white">
                        {agent.name}
                      </span>
                      <span className="block truncate text-[11px] font-medium text-[#8C8984]">
                        {agent.accessType || agent.description || 'Custom agent'}
                      </span>
                    </span>
                    {selectedAgent === agent.id && <Check className="ml-2 h-3.5 w-3.5 shrink-0 text-white" strokeWidth={2.4} />}
                  </button>
                ))
              ) : (
                <button
                  type="button"
                  onClick={openAgentRoomFromPanel}
                  className="flex min-h-[112px] w-full flex-col items-center justify-center rounded-[22px] px-5 text-center transition-colors duration-75 hover:bg-white/[0.04]"
                >
                  <span className="text-[14px] font-semibold text-[#F2F0EC]">No agents found</span>
                  <span className="mt-1.5 text-[12px] font-medium leading-5 text-[#8C8984]">
                    Go to agent room and create your own agent
                  </span>
                </button>
              )}
            </div>
          </div>
        )}

        {slashPanel === 'goal' && (
          <div
            className="eterx-composer-popout absolute bottom-[calc(100%+12px)] left-1/2 z-40 w-[min(420px,calc(100vw-64px))] select-none overflow-hidden rounded-[22px] border border-white/[0.10] bg-[#242424] p-2 text-[#F2F0EC] shadow-none"
            style={{ transform: `translate(calc(-50% + ${ slashPanelOffset.x }px), ${ slashPanelOffset.y }px)` }}
            onClick={(event) => event.stopPropagation()}
          >
            <div
              className="flex min-h-10 cursor-grab touch-none items-center justify-between gap-2 px-2 active:cursor-grabbing"
              onPointerDown={startSlashPanelDrag}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <img src="/icons/agent-ui/commands/goal.svg" alt="" aria-hidden="true" className="eterx-agent-ui-icon h-4 w-4 shrink-0 object-contain" />
                <span className="truncate text-[14px] font-semibold tracking-normal text-white">Goal</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={closeSlashPanel}
                  className="rounded-full px-2.5 py-1.5 text-[12px] font-semibold text-[#A7A39E] transition-colors hover:bg-white/[0.055] hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={establishGoal}
                  className="rounded-full bg-[#F2EFEA] px-3 py-1.5 text-[12px] font-semibold text-black transition-colors hover:bg-white"
                >
                  Establish
                </button>
              </span>
            </div>

            <div className="px-1 pb-1 pt-1">
              <textarea
                ref={goalTextareaRef}
                value={goalDraft}
                onChange={(event) => setGoalDraft(event.target.value)}
                onInput={syncGoalTextareaHeight}
                placeholder="Write the goal for this chat..."
                className="block min-h-[86px] w-full resize-none rounded-[16px] border border-white/[0.08] bg-[#1D1D1D] px-3.5 py-3 text-[13.5px] font-medium leading-5 text-[#F2F0EC] outline-hidden placeholder:text-[#716E69] focus:border-white/[0.16] eterx-scrollbar select-text"
              />
            </div>
          </div>
        )}

        {(slashPanel === 'usage' || (!isAgentBuilder && slashPanel === 'workspace')) && (
          <div className={`eterx-context-usage-panel absolute bottom-[calc(100%+8px)] left-1/2 z-[85] -translate-x-1/2 w-[calc(100%-32px)] ${isCompressed ? 'max-w-[488px]' : 'max-w-[752px]'} overflow-y-auto rounded-[20px] border p-4`} role="dialog" aria-label={slashPanel === 'usage' ? 'Chat usage' : 'Workspace'} onKeyDown={event => { if (event.key === 'Escape') closeSlashPanel(); }}>
            <div className="mb-4 flex items-center justify-between">
              <h2 className="eterx-context-panel-title text-sm font-semibold">{slashPanel === 'usage' ? 'Chat usage' : 'Workspace'}</h2>
              <button type="button" autoFocus onClick={closeSlashPanel} aria-label="Close panel" className="grid h-7 w-7 place-items-center rounded-lg opacity-70 hover:bg-white/10 hover:opacity-100"><X className="h-4 w-4" /></button>
            </div>
            {slashPanel === 'usage' ? <>
              <p className="text-xs opacity-75">Total token use in <span className="font-medium text-[var(--context-panel-title,inherit)]">{chatTitle}</span></p>
              <div className="my-2 text-3xl font-semibold tabular-nums tracking-tight">{chatUsage?.receipts ? chatUsage.total.toLocaleString() : 'Not reported yet'}</div>
              <dl className="mt-4 space-y-3 text-[12.5px]">
                {[
                  ['Total input tokens', chatUsage?.inputMeasured ? chatUsage.input.toLocaleString() : 'Not reported'],
                  ['Total output tokens', chatUsage?.outputMeasured ? chatUsage.output.toLocaleString() : 'Not reported'],
                  ['Cache hit rate', chatUsage?.cacheHitRate == null ? 'Not reported' : `${(chatUsage.cacheHitRate * 100).toFixed(1)}%`],
                  ['Cached input tokens', chatUsage?.cacheMeasuredRequests ? chatUsage.cached.toLocaleString() : 'Not reported'],
                  ['Cache write tokens', chatUsage?.cacheWriteReports ? chatUsage.cacheWrites.toLocaleString() : 'Not reported'],
                  [chatUsage?.latestCacheScope === 'turn' ? 'Latest turn cache hit' : 'Latest request cache hit', chatUsage?.latestCacheHitRate == null ? 'Not reported' : `${(chatUsage.latestCacheHitRate * 100).toFixed(1)}%`],
                  ['Latest agent', chatUsage?.latestCacheOwner || 'Not reported'],
                  ['Latest model', chatUsage?.latestCacheModel || 'Not reported'],
                  ['Cache reporting coverage', chatUsage?.cacheReportingCoverage == null ? 'Not reported' : `${(chatUsage.cacheReportingCoverage * 100).toFixed(1)}% of input tokens`],
                  ['Current context (active agent)', contextUsage && contextUsage.contextWindow > 0
                    ? `${contextUsage.usedTokens.toLocaleString()} / ${contextUsage.contextWindow.toLocaleString()} tokens` : 'Not measured yet'],
                ].map(([label, value]) => <div key={label} className="flex items-center justify-between gap-4"><dt className="opacity-65">{label}</dt><dd className="text-right font-medium tabular-nums">{value}</dd></div>)}
              </dl>
              {chatUsage?.latestCacheExplanation && <p className="mt-3 text-xs leading-relaxed opacity-75">{chatUsage.latestCacheExplanation}</p>}
              <p className="mt-3 text-[11px] leading-relaxed opacity-60">The hit rate uses only input tokens with provider cache counts. It includes cold starts and requests after compaction. Cache writes are part of uncached input. A subscription turn can include several model calls. Chat totals include workers, and the context gauge follows the active agent.</p>
            </> : <>
              <div className="flex items-center gap-3 rounded-xl bg-white/[0.04] p-3">
                <Folder className="h-5 w-5 shrink-0 opacity-65" />
                <div className="min-w-0 flex-1"><p className="text-[13px] font-medium">{activeWorkspacePath ? workspaceName : 'No workspace selected'}</p><p className="mt-1 break-all text-xs opacity-60">{activeWorkspacePath || 'Choose a folder for this chat.'}</p></div>
              </div>
              <div className="mt-3 flex items-center gap-2">
                <button type="button" disabled={projectPickerLocked} onClick={() => { closeSlashPanel(); setOpenStatusMenu('project'); }} className="rounded-lg bg-white/[0.06] px-3 py-2 text-xs font-medium text-[var(--context-panel-title,inherit)] hover:bg-white/10 disabled:opacity-40">{activeWorkspacePath ? 'Change workspace' : 'Select workspace'}</button>
                <button type="button" disabled={projectPickerLocked} onClick={() => { setOpenStatusMenu(null); void handleSelectFolderDialog(); }} className="rounded-lg px-3 py-2 text-xs font-medium hover:bg-white/10 disabled:opacity-40">Browse folders</button>
                {activeWorkspacePath && <button type="button" disabled={projectPickerLocked} onClick={() => handleWorkspacePathChange(null)} className="ml-auto rounded-lg px-3 py-2 text-xs opacity-60 hover:bg-white/10 disabled:opacity-40">Remove</button>}
              </div>
              {executionContextLocked && <p className="mt-3 text-xs opacity-60">Workspace changes are available when this run finishes.</p>}
            </>}
          </div>
        )}

        <AnimatePresence>{slashMenuVisible && (
          <AdaptiveMenu
            fade
            preferredSide="top"
            heightLimit={284}
            menuRef={slashMenuRef}
            id={slashMenuId}
            style={{ transform: 'translateX(-50%)' }}
            className={`eterx-composer-popout eterx-slash-menu eterx-frosted-overlay absolute left-1/2 z-[85] flex w-[calc(100%-32px)] flex-col ${ isCompressed ? 'max-w-[488px]' : 'max-w-[752px]' } select-none p-1.5`}
            role="listbox"
            aria-label="Slash commands"
          >
            <div data-menu-scroll-region className="relative max-h-[270px] overflow-y-auto overscroll-contain eterx-composer-scroll-fade">
              {availableSlashCommands.map((command, index) => {
                const active = command === activeSlashCommand;
                const disabled = isSlashCommandDisabled(command);
                const planningChoice = command.action === 'plan' || command.action === 'auto';
                const isModeCommand = planningChoice || command.action === 'swarm';
                const modeEnabled = planningChoice ? planModeActive === (command.action === 'plan') : command.action === 'swarm' && swarmModeActive;
                return (
                  <button
                    key={command.id}
                    id={`${slashMenuId}-${command.id}`}
                    type="button"
                    role="option"
                    aria-selected={active}
                    aria-label={isModeCommand ? `${command.label}, ${modeEnabled ? 'enabled' : 'disabled'}` : undefined}
                    data-mode-enabled={modeEnabled ? 'true' : undefined}
                    disabled={disabled}
                    onMouseEnter={() => { if (!disabled) setSlashActiveIndex(index); }}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => selectSlashCommand(command)}
                    className={`${isModeCommand ? 'eterx-composer-mode-option' : ''} flex min-h-[32px] w-full items-center gap-2 rounded-[9px] px-2.5 py-1 text-left transition-colors duration-75 ${ active ? 'bg-white/[0.07] text-white' : 'text-[#D7D4CE] hover:bg-white/[0.045] hover:text-white' }`}
                  >
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                      {command.action === 'compact' ? <BookText className={`h-4 w-4 ${compacting ? 'animate-pulse' : ''}`} />
                        : command.action === 'plan' ? <Lightbulb className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                        : command.action === 'swarm' ? <Network className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                        : command.action === 'usage' ? <BarChart3 className="h-4 w-4" />
                        : command.action === 'workspace' ? <FolderCog className="h-4 w-4" />
                        : command.action === 'cancel-instruction' ? <CircleSlash className="h-4 w-4" aria-hidden="true" /> : <Route className="h-4 w-4" />}
                    </span>
                    <span className="flex min-w-0 flex-1 items-baseline gap-2">
                      <span className="shrink-0 text-[12px] font-medium tracking-normal">
                        {command.label}
                      </span>
                      <span className="eterx-composer-command-description min-w-0 truncate text-[11.5px] font-normal text-[#8C8984]">
                        {command.action === 'compact' && compactMainChat ? (compacting ? 'Compacting main chat…' : 'Compact the main chat’s context')
                          : command.action === 'compact' && compacting ? 'Compacting context…'
                            : modeEnabled && command.action === 'swarm' ? 'Enabled · click to turn off' : command.description}
                      </span>
                    </span>
                    {modeEnabled && <Check className="eterx-composer-mode-check h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          </AdaptiveMenu>
        )}</AnimatePresence>

        <AnimatePresence>{slashPanel === 'cancel-instruction' && hasCancellableInstructions && (
          <CancelChatInstructionsMenu anchor={composerShellRef} instructions={chatInstructions} onCancel={cancelChatInstruction} onClose={closeInstructionMenu} />
        )}</AnimatePresence>

        {!isLiveActive && (stashEntries.length > 0 || hasPromptText || citations.length > 0 || reviewComments.length > 0 || Boolean(stashStatus)) && (
          <div
            className={`eterx-stash-shoulder-dock ${slashMenuVisible || slashPanel || showContextUsagePanel ? 'is-receded' : ''}`}
          >
            {stashEntries.length > 0 && (
              <button
                key={stashPulseKey}
                ref={stashButtonRef}
                type="button"
                data-prompt-stash-badge="true"
                className={`eterx-stash-shoulder-tab ${stashPulseKey > 0 ? 'is-pulsing' : ''} ${stashMenuOpen ? 'is-open' : ''}`}
                aria-expanded={stashMenuOpen}
                aria-haspopup="dialog"
                aria-label={`Stashed drafts: ${stashEntries.length}. Open stash.`}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => setStashMenuOpen((value) => !value)}
              >
                <Bookmark className="h-[13px] w-[13px] shrink-0 opacity-75" strokeWidth={1.9} aria-hidden="true" />
                <span>Stash</span>
                <span key={stashPulseKey} className={`eterx-stash-shoulder-count ${stashPulseKey > 0 ? 'is-pulsing' : ''}`}>
                  {stashEntries.length}
                </span>
              </button>
            )}
            {(hasPromptText || citations.length > 0 || reviewComments.length > 0) && (
              <button
                type="button"
                className="eterx-stash-shoulder-save"
                title="Stash draft (Ctrl+Shift+S)"
                aria-label="Stash current draft"
                onPointerDown={(event) => event.preventDefault()}
                onClick={stashCurrentDraft}
              >
                <BookmarkPlus className="h-[12.5px] w-[12.5px] shrink-0" strokeWidth={1.9} aria-hidden="true" />
                <span>{stashEntries.length > 0 ? 'Save' : 'Stash'}</span>
              </button>
            )}
            {stashStatus && (
              <span
                role="status"
                aria-live="polite"
                className={`eterx-stash-shoulder-status ${stashStatus.error ? 'is-error' : ''}`}
              >
                {stashStatus.text}
              </span>
            )}
            <ComposerStashMenu
              open={stashMenuOpen}
              entries={stashEntries}
              hasCurrentDraft={hasPromptText || citations.length > 0 || reviewComments.length > 0}
              anchorRef={stashButtonRef}
              onRestore={restoreStashItem}
              onDelete={(entryId) => {
                if (!removeStashEntry(entryId)) showStashStatus('Could not delete draft.', true);
              }}
              onClearAll={() => {
                if (!clearPromptStash()) showStashStatus('Could not clear stash.', true);
                else setStashMenuOpen(false);
              }}
              onClose={() => setStashMenuOpen(false)}
            />
          </div>
        )}

        <motion.div
          animate={liveAnimateState}
          transition={liveTransition}
          className={`eterx-composer-surface eterx-composer-main relative z-[1] flex w-full flex-col overflow-visible backdrop-blur-[28px] shadow-none transition-all duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)] ${surfaceRadiusClass} ${surfacePaddingClass} ${surfaceBorderClass} ${isNewChatHome ? 'eterx-new-chat-composer-surface' : ''}`}
          style={!isCompressed ? { width: '100%', alignSelf: 'center' } : undefined}
          data-live={isLiveActive ? 'true' : undefined}
          data-entering-conversation={enteringConversation && !isEmptyHome && !isLiveActive ? 'true' : undefined}
        >
          <input type="file" multiple ref={fileInputRef} onChange={handleFileSelect} className="hidden" />

          {/* ═══ LIVE MODE HEADER BANNER (Disabled per user request) ═══ */}
          {false && isLiveActive && (
            <div className="mx-3 mt-0 mb-0 px-3 py-1 flex items-center justify-between bg-white/[0.04] backdrop-blur-xl border border-white/[0.08] rounded-full shadow-none">
              <div className="flex items-center gap-1">
                <Tooltip text={isSpeakerMuted ? "Unmute system voice" : "Mute system voice"} side="top">
                  <button type="button" onClick={onToggleSpeakerMute} className={`w-7 h-7 flex items-center justify-center rounded-full transition-all ${isSpeakerMuted ? 'text-rose-400 bg-rose-500/20' : 'text-white/80 hover:bg-white/10'}`}>
                    {isSpeakerMuted ? <PremiumVolumeX className="w-3.5 h-3.5" /> : <PremiumVolume2 className="w-3.5 h-3.5" />}
                  </button>
                </Tooltip>
                <Tooltip text={isMicMuted ? "Unmute microphone" : "Mute microphone"} side="top">
                  <button type="button" onClick={onToggleMicMute} className={`w-7 h-7 flex items-center justify-center rounded-full transition-all ${isMicMuted ? 'text-rose-400 bg-rose-500/20' : 'text-white/80 hover:bg-white/10'}`}>
                    {isMicMuted ? <PremiumMicOff className="w-3.5 h-3.5" /> : <PremiumMic className="w-3.5 h-3.5" />}
                  </button>
                </Tooltip>
              </div>

              <div className="flex items-center gap-2.5">
                <LiveVolumeBars compact store={liveVolumeStore} mic={liveMicVolume} />
                {liveActiveTool && <Shimmer className="text-[11.5px] font-medium text-[#C8C1B8]">{(liveActiveTool ?? '').replace(/_/g, ' ')}...</Shimmer>}
              </div>

              <div className="flex items-center gap-2">
                <span className="flex items-center gap-1.5 text-[10.5px] font-semibold tracking-wide text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2.5 py-0.5 rounded-full">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  LIVE
                </span>
                <button type="button" onClick={onLiveStop} className="w-6 h-6 flex items-center justify-center rounded-full bg-rose-500/20 text-rose-400 border border-rose-500/30 hover:bg-rose-500/40 transition-all">
                  <CircleSlash className="w-3 h-3" />
                </button>
              </div>
            </div>
          )}

          {/* ═══ AUTO-EXPANDING LIVE TYPING BAR ═══ */}
          {isLiveActive && (
            <div className="flex items-end justify-between w-full min-h-[44px] max-h-[160px] pl-4 pr-1.5 py-1 relative transition-all duration-200">
              {liveState === 'connecting' ? (
                <div className="flex-1 flex items-center min-h-[42px] py-2 pl-1 select-none">
                  <Shimmer className="text-[14.5px] font-medium text-[#C8C1B8]">Connecting...</Shimmer>
                </div>
              ) : (
                <ComposerTextarea
                  ownerKey={`${ activeComposerChatKey }:live`}
                  revision={composerDraftRevision}
                  value={inputValue}
                  onValueChange={handleComposerValueChange}
                  onKeyDown={handleTextareaKeyDown}
                  placeholder="Type..."
                  className="eterx-composer-editor eterx-composer-scroll-fade min-w-0 flex-1 bg-transparent border-0 outline-hidden ring-0 text-[14.5px] text-[#F0F0F0] placeholder:text-[#6B6964] font-normal pr-3 resize-none min-h-[42px] max-h-[min(150px,28dvh)] leading-[1.45] py-2"
                  style={{ caretColor: '#F0F0F0' }}
                />
              )}
              <button
                type="button"
                onClick={submitPrompt}
                disabled={liveState === 'connecting' || !hasPromptText}
                aria-label="Send live message"
                className={`eterx-live-message-send-button w-[34px] h-[34px] mb-0.5 shrink-0 flex items-center justify-center rounded-full transition-all duration-200 ${
                  liveState !== 'connecting' && hasPromptText
                    ? 'bg-[var(--composer-send-surface)] text-[var(--composer-send-ink)] hover:bg-[var(--composer-send-hover)] shadow-none active:scale-95 cursor-pointer'
                    : 'bg-[#2D2D2D] text-[#8C8984] hover:bg-[#333333] hover:text-white cursor-pointer opacity-70'
                }`}
              >
                <PremiumSend className="h-[18px] w-[18px]" />
              </button>
            </div>
          )}

          {!isLiveActive && (<div className={`eterx-composer-input-row ${ isCompressed ? 'px-4' : 'px-5' } pb-1 min-h-[42px] flex items-center relative z-10`}>
            <AnimatePresence mode="wait">
              {/* ═══ GEMINI LIVE — Modern Centered Visualization ═══ */}
              {false ? (
                <motion.div
                  key="live-overlay"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.4 }}
                  className="flex items-center justify-center w-full min-h-[44px] relative"
                >
                  {/* Left Side: Mute Controls (Ultra-Aesthetic Circular Pill) */}
                  <div className="absolute left-1.5 top-1/2 -translate-y-1/2 flex items-center p-1 bg-white/[0.03] backdrop-blur-[24px] border border-white/[0.08] rounded-full shadow-none transition-all duration-300 hover:bg-white/[0.05] hover:border-white/[0.12] gap-0.5">
                    <Tooltip text={isSpeakerMuted ? "Unmute system voice" : "Mute system voice"} side="top">
                      <button
                        onClick={onToggleSpeakerMute}
                        className={`w-[34px] h-[34px] flex items-center justify-center rounded-full transition-all duration-300 group ${ isSpeakerMuted ? 'text-[#E2765A] bg-[#E2765A]/15' : 'text-[#F4F4F4] hover:bg-white/10 hover:text-white active:scale-95' }`}
                      >
                        {isSpeakerMuted ? (
                          <PremiumVolumeX className="w-[16px] h-[16px] transition-transform duration-300 group-hover:scale-110" strokeWidth={2.2} />
                        ) : (
                          <PremiumVolume2 className="w-[16px] h-[16px] transition-transform duration-300 group-hover:scale-110" strokeWidth={2.2} />
                        )}
                      </button>
                    </Tooltip>

                    <Tooltip text={isMicMuted ? "Unmute your microphone" : "Mute your microphone"} side="top">
                      <button
                        onClick={onToggleMicMute}
                        className={`w-[34px] h-[34px] flex items-center justify-center rounded-full transition-all duration-300 group ${ isMicMuted ? 'text-[#E2765A] bg-[#E2765A]/15' : 'text-[#F4F4F4] hover:bg-white/10 hover:text-white active:scale-95' }`}
                      >
                        {isMicMuted ? (
                          <PremiumMicOff className="w-[17px] h-[17px] transition-transform duration-300 group-hover:scale-110" strokeWidth={2.2} />
                        ) : (
                          <PremiumMic className="w-[17px] h-[17px] transition-transform duration-300 group-hover:scale-110" strokeWidth={2.2} />
                        )}
                      </button>
                    </Tooltip>
                  </div>

                  <motion.div
                    className="flex items-center gap-6"
                    animate={{ x: liveActiveTool ? -20 : 0 }}
                    transition={{ type: 'spring', bounce: 0.15, duration: 0.6 }}
                  >
                    <LiveVolumeBars store={liveVolumeStore} state={liveState} mic={liveMicVolume} model={liveModelVolume} />
                  </motion.div>

                  {/* Absolute positioned End Button and Status Text on the right */}
                  <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-3">
                    <AnimatePresence mode="wait">
                      {liveState === 'connecting' ? (
                        <motion.span
                          key="connecting"
                          initial={{ opacity: 0, x: 10 }}
                          animate={{ opacity: 1, x: 0 }}
                          className="text-[12.5px] text-[#F0F0F0] tracking-wide font-medium whitespace-nowrap"
                        >
                          <Shimmer className="text-[12.5px] font-medium text-[#C8C1B8]">Connecting...</Shimmer>
                        </motion.span>
                      ) : liveActiveTool ? (
                        <motion.span
                          key="tool"
                          initial={{ opacity: 0, x: 10 }}
                          animate={{ opacity: 1, x: 0 }}
                          exit={{ opacity: 0, x: -10 }}
                          transition={{ duration: 0.3 }}
                          className="text-[12.5px] text-[#F0F0F0] tracking-wide font-medium whitespace-nowrap"
                        >
                          <Shimmer className="text-[12.5px] font-medium text-[#C8C1B8]">
                            {(() => {
                              switch (liveActiveTool) {
                                case 'web_search': return 'Searching Web...';
                                case 'run_terminal_command': return 'Working...';
                                case 'store_chat_memory': return 'Updating Memory...';
                                case 'read_chat_memory': return 'Reading Memory...';
                                case 'change_voice': return 'Configuring Voice...';
                                case 'get_system_time': return 'Checking Time...';
                                case 'end_call': return 'Ending Call...';
                                default: return (liveActiveTool ?? '').replace(/_/g, ' ') + '...';
                              }
                            })()}
                          </Shimmer>
                        </motion.span>
                      ) : null}
                    </AnimatePresence>

                    {/* Dark live control */}
                    <button
                      type="button"
                      onClick={onLiveStop}
                      aria-label="End live conversation"
                      className="w-[42px] h-[42px] flex items-center justify-center rounded-full bg-black/40 backdrop-blur-md border border-white/10 transition-all duration-300 hover:bg-black/60 hover:scale-105 hover:border-white/20 active:scale-95 shadow-none group"
                    >
                      <span className="h-[13px] w-[13px] rounded-[3px] bg-[#E8E6E3] opacity-95 transition-all duration-200 ease-out group-hover:scale-[0.92] group-hover:bg-white" aria-hidden="true" />
                    </button>
                  </div>
                </motion.div>
              ) : (
                <div className="eterx-composer-textarea-wrap relative w-full">
                  <AnimatePresence>{!chatMode && !isAgentBuilder && (planModeActive || swarmModeActive) && (
                    <ComposerFade collapse>
                    <div className="eterx-composer-mode-row" role="group" aria-label="Active modes">
                      {([{ kind: 'plan', active: planModeActive, label: 'Plan', tooltip: 'Explore and propose changes', Icon: Lightbulb, toggle: setPlanModeActive },
                        { kind: 'swarm', active: swarmModeActive, label: 'Swarm', tooltip: 'Coordinate a team', Icon: Network, toggle: setSwarmModeActive }] as const).filter(mode => mode.active).map(mode => {
                        const pending = pendingModes.has(`${activeChatId || 'new_chat'}:${mode.kind}`);
                        return (
                          <Tooltip key={mode.kind} text={mode.tooltip} side="top" delay={350} contentHeight={30} cardClassName="eterx-composer-mode-tooltip" showOnFocus>
                            <span className="eterx-composer-mode-chip" data-mode={mode.kind} data-pending={pending ? 'true' : undefined} aria-busy={pending}>
                              <mode.Icon className="eterx-composer-mode-icon" strokeWidth={1.75} aria-hidden="true" />
                              <span className="eterx-composer-mode-label">{mode.label}</span>
                              <button
                                type="button"
                                aria-label={`Turn off ${mode.label} mode`}
                                disabled={pending}
                                onClick={() => {
                                  mode.toggle(false);
                                  window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
                                }}
                                className="eterx-composer-mode-remove"
                              >
                                <X className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                              </button>
                            </span>
                          </Tooltip>
                        );
                      })}
                    </div>
                    </ComposerFade>
                  )}</AnimatePresence>

                  {/* Folders, Files, and Attachments rendered in a unified upper row */}
                  <AnimatePresence>{(pinnedItems.length > 0 || attachments.length > 0) && (
                    <ComposerFade collapse>
                    <ComposerScrollArea horizontal
                      className="eterx-pinned-items w-full min-w-0 overflow-x-auto overscroll-x-contain"
                      contentClassName="eterx-composer-attachment-list flex w-max min-w-full items-start gap-3 pt-0.5 pb-3"
                    >
                      {/* Pinned Folders and Files */}
                      {pinnedItems.map((item) => {
                        const isFolder = item.type === 'folder';
                        const iconSrc = isFolder
                          ? '/icons/agent-ui/folder.png'
                          : (item.systemIcon || getFileIconPath(item.path));

                        const getDisplayType = () => {
                          if (isFolder) return 'Folder';
                          const ext = item.path.split('.').pop()?.toLowerCase();
                          if (!ext || ext === item.path.toLowerCase()) return 'File';

                          switch (ext) {
                            case 'ts': return 'TypeScript';
                            case 'tsx': return 'React';
                            case 'js': return 'JavaScript';
                            case 'jsx': return 'React';
                            case 'py': return 'Python';
                            case 'md': return 'Markdown';
                            case 'json': return 'JSON';
                            case 'html': return 'HTML';
                            case 'css': return 'CSS';
                            case 'yaml':
                            case 'yml': return 'YAML';
                            case 'pdf': return 'PDF';
                            case 'png':
                            case 'jpg':
                            case 'jpeg':
                            case 'gif':
                            case 'webp': return 'Image';
                            case 'sh':
                            case 'bash':
                            case 'zsh': return 'Shell';
                            default: return ext.toUpperCase();
                          }
                        };

                        const displayType = getDisplayType();
                        const isPreviewable = !isFolder && isDocumentPreviewFile(item.path);

                        return (
                          <div
                            key={item.id}
                            role={isPreviewable ? 'button' : undefined}
                            tabIndex={isPreviewable ? 0 : undefined}
                            aria-label={isPreviewable ? `Preview ${item.name}` : undefined}
                            onClick={event => {
                              if (isPreviewable) {
                                dispatchChatPreview(event.currentTarget, 'eterx-preview-document', { filePath: item.path });
                              }
                            }}
                            onKeyDown={event => {
                              if (!isPreviewable || event.target !== event.currentTarget || !['Enter', ' '].includes(event.key)) return;
                              event.preventDefault();
                              dispatchChatPreview(event.currentTarget, 'eterx-preview-document', { filePath: item.path });
                            }}
                            className={`relative flex items-center bg-[var(--muted)] text-[var(--foreground)] border border-[var(--border)] rounded-[12px] pl-1.5 pr-8 py-1.5 min-w-[125px] max-w-[200px] shadow-none select-none h-[42px] shrink-0 ${ isPreviewable ? 'cursor-pointer' : 'cursor-default' }`}
                          >
                            {/* Left Icon Square Box */}
                            <div className="w-[30px] h-[30px] rounded-[8px] bg-[var(--background)]/60 border border-[var(--border)] flex items-center justify-center shrink-0">
                              <img
                                src={iconSrc}
                                alt=""
                                className="w-[18px] h-[18px] object-contain shrink-0"
                              />
                            </div>

                            {/* Title and Subtitle */}
                            <div className="flex flex-col ml-2 overflow-hidden justify-center min-w-0">
                              <span className="text-[11.5px] font-semibold text-[var(--foreground)] truncate leading-snug">
                                {item.name}
                              </span>
                              <span className="text-[9px] font-bold text-[var(--muted-foreground)] tracking-wider leading-none mt-0.5">
                                {displayType}
                              </span>
                            </div>

                            {/* Delete button (top right) */}
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setPinnedItems(pinnedItems.filter(i => i.id !== item.id));
                              }}
                              className="absolute top-1.5 right-1.5 w-[16px] h-[16px] flex items-center justify-center rounded-full bg-[var(--foreground)] text-[var(--background)] transition-opacity hover:opacity-85 shrink-0"
                            >
                              <X className="w-2.5 h-2.5" strokeWidth={3.5} />
                            </button>
                          </div>
                        );
                      })}

                      {/* File Attachments (Uploaded) */}
                      {attachments.map((att, i) => {
                        const mimeType = String(att.mimeType || att.file?.type || '').toLowerCase();
                        const isImage = mimeType.startsWith('image/');
                        const isVideo = mimeType.startsWith('video/');
                        const displayName = att.name || att.file?.name || 'file';
                        const extension = displayName.split('.').pop()?.toUpperCase() || 'FILE';
                        const isPreparing = att.uploadStatus === 'uploading';
                        const isErrored = att.uploadStatus === 'error';

                        if (isImage || isVideo) {
                          return (
                            <div
                              key={att.id || i}
                              className={`relative w-24 h-24 shrink-0 overflow-hidden rounded-2xl bg-black/40 border ${ isErrored ? 'border-[#E2765A]/45' : 'border-white/[0.08]' } shadow-none select-none group`}
                            >
                              <button
                                type="button"
                                aria-label={`Preview ${displayName}`}
                                disabled={isPreparing || !att.preview}
                                className="block h-full w-full cursor-pointer disabled:cursor-default"
                                onClick={(event) => {
                                  previewTriggerRef.current = event.currentTarget;
                                  handleResetZoom();
                                  if (isVideo) setPreviewVideo({ url: att.preview, name: displayName });
                                  else {
                                    setPreviewImages([att.preview]);
                                    setPreviewImageName(displayName);
                                    setFailedPreviewImage(null);
                                    setPreviewImage(att.preview);
                                  }
                                }}
                              >
                                {isVideo ? (
                                  <video src={att.preview} muted playsInline preload="metadata" className={`h-full w-full object-cover ${ isErrored ? 'opacity-40 grayscale' : 'opacity-100' }`} />
                                ) : (
                                  <img
                                    src={att.preview}
                                    alt=""
                                    className={`w-full h-full object-cover ${ isErrored ? 'opacity-40 grayscale' : 'opacity-100' }`}
                                  />
                                )}
                              </button>
                              <AnimatePresence>{isPreparing && (
                                <ComposerFade className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-2xl bg-black/25">
                                  <span className="h-5 w-5 animate-spin rounded-full border-2 border-white/30 border-t-white/85" />
                                </ComposerFade>
                              )}</AnimatePresence>
                              {isErrored && (
                                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/28 rounded-2xl">
                                  <AlertCircle className="w-6 h-6 text-[#F0B6A7]" strokeWidth={2.2} />
                                </div>
                              )}
                              {/* Delete button (top right) */}
                              <button
                                type="button"
                                aria-label={`Remove ${displayName}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  removeAttachment(i);
                                }}
                                className="absolute top-1.5 right-1.5 w-5 h-5 flex items-center justify-center rounded-full bg-white text-black transition-colors hover:bg-neutral-200 shrink-0 shadow-none z-10"
                              >
                                <X className="w-2.5 h-2.5" strokeWidth={3} />
                              </button>
                            </div>
                          );
                        }

                        // For non-image files, render the card layout
                        const iconSrc = getFileIconPath(displayName);
                        const isTextPreviewable = att.mimeType === PASTED_TEXT_MIME || ['TXT', 'MD', 'CSV', 'TSV', 'JSON', 'LOG'].includes(extension);
                        const isDocPreviewable = (isDocumentPreviewFile(displayName) || isTextPreviewable) && !isPreparing && !isErrored;

                        return (
                          <div
                            key={att.id || i}
                            onClick={event => {
                              if (isDocPreviewable) {
                                const targetPath = att.localPath || att.name;
                                if (isTextPreviewable) dispatchChatPreview(event.currentTarget, 'eterx-preview-text', { filePath: targetPath, file: att.file, name: displayName });
                                else dispatchChatPreview(event.currentTarget, 'eterx-preview-document', { filePath: targetPath });
                              }
                            }}
                            role="button"
                            tabIndex={isDocPreviewable ? 0 : -1}
                            aria-label={`Preview ${displayName}`}
                            aria-disabled={!isDocPreviewable}
                            onKeyDown={event => {
                              if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                                event.preventDefault(); event.currentTarget.click();
                              }
                            }}
                            className={`relative flex items-center bg-[var(--muted)] text-[var(--foreground)] border ${ isErrored ? 'border-[#E2765A]/45' : 'border-[var(--border)]' } rounded-[12px] pl-1.5 pr-8 py-1.5 min-w-[125px] max-w-[260px] shadow-none select-none h-[42px] shrink-0 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-current ${ isDocPreviewable ? 'cursor-pointer' : 'cursor-default' }`}
                          >
                            {/* Left Icon Square Box */}
                            <div className="w-[30px] h-[30px] rounded-[8px] bg-[var(--background)]/60 border border-[var(--border)] flex items-center justify-center shrink-0 overflow-hidden relative">
                              <img
                                src={iconSrc}
                                alt=""
                                className="w-[18px] h-[18px] object-contain shrink-0"
                              />
                              {isPreparing && (
                                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/20">
                                  <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/25 border-t-white/80" />
                                </div>
                              )}
                              {isErrored && (
                                <div className="absolute inset-0 flex items-center justify-center bg-black/28">
                                  <AlertCircle className="w-4 h-4 text-[#F0B6A7]" strokeWidth={2.2} />
                                </div>
                              )}
                            </div>

                            {/* Title and Subtitle */}
                            <div className="flex flex-col ml-2 overflow-hidden justify-center min-w-0">
                              <span className="text-[11.5px] font-semibold text-[var(--foreground)] truncate leading-snug">
                                {att.mimeType === PASTED_TEXT_MIME ? 'Pasted text' : displayName}
                              </span>
                              <span className={`text-[9px] font-bold tracking-wider leading-none mt-0.5 ${ isErrored ? 'text-[#F0B6A7]' : 'text-[var(--muted-foreground)]' }`}>
                                {isErrored ? 'Failed' : isPreparing ? <Shimmer>Preparing</Shimmer> : att.mimeType === PASTED_TEXT_MIME ? `${formatAttachmentSize(att.size || att.file?.size || 0)} · Read on demand` : extension}
                              </span>
                            </div>

                            {/* Delete button (top right) */}
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                removeAttachment(i);
                              }}
                              className="absolute top-1.5 right-1.5 w-[16px] h-[16px] flex items-center justify-center rounded-full bg-[var(--foreground)] text-[var(--background)] transition-opacity hover:opacity-85 shrink-0"
                            >
                              <X className="w-2.5 h-2.5" strokeWidth={3.5} />
                            </button>
                          </div>
                        );
                      })}
                    </ComposerScrollArea>
                    </ComposerFade>
                  )}</AnimatePresence>
                  {!isLiveActive && (reviewComments.length > 0 || citations.length > 0) && (
                    <div className="eterx-composer-context-bar relative">
                    <div className="eterx-composer-review-chips eterx-scrollbar" role="list" aria-label="Queued context">
                      {citations.map(citation => {
                        const preview = citation.text.replace(/\s+/g, ' ').trim();
                        const showSourceLabel = citation.sourceLabel && citation.sourceLabel !== 'Reply';
                        return (
                          <div key={citation.id} role="listitem" className="eterx-composer-quote-chip" title={citation.text}>
                            <button
                              type="button"
                              className="eterx-composer-quote-chip-main"
                              aria-label="Jump to quoted passage in chat"
                              onClick={() => {
                                window.dispatchEvent(new CustomEvent('eterx-jump-citation', {
                                  detail: { owner: projectPickerOwner, quote: citation },
                                }));
                              }}
                            >
                              <Quote size={11} strokeWidth={2.1} className="eterx-composer-quote-chip-icon shrink-0" aria-hidden="true" />
                              {showSourceLabel && (
                                <span className="eterx-composer-quote-chip-source">{citation.sourceLabel}</span>
                              )}
                              <span className="eterx-composer-review-chip-preview">{preview}</span>
                            </button>
                            <button
                              type="button"
                              className="eterx-composer-quote-chip-remove"
                              aria-label="Remove quoted passage"
                              onClick={() => removeCitation(projectPickerOwner, citation.id)}
                            >
                              <X size={11} strokeWidth={2.3} />
                            </button>
                          </div>
                        );
                      })}
                      {reviewComments.map(comment => {
                        const fileName = comment.filePath.replace(/\\/g, '/').split('/').pop() || comment.filePath;
                        return (
                          <div key={comment.id} role="listitem" className="eterx-composer-review-chip" title={`${comment.filePath} (${comment.rangeLabel})\n${comment.text}`}>
                            <button
                              type="button"
                              aria-label={`Open ${fileName} in Review`}
                              onClick={() => openWorkspaceReview(projectPickerOwner, { selected: comment.filePath, hideViewed: false })}
                            >
                              <span className="eterx-composer-review-chip-file">{fileName}</span>
                              <span className="eterx-composer-review-chip-range">:{comment.rangeLabel}</span>
                              <span className="eterx-composer-review-chip-preview">{comment.text}</span>
                            </button>
                            <button
                              type="button"
                              aria-label={`Remove comment on ${fileName}`}
                              onClick={() => removeReviewComment(projectPickerOwner, comment.id)}
                            >
                              <X size={11} strokeWidth={2.5} />
                            </button>
                          </div>
                        );
                      })}
                      {reviewComments.length + citations.length > 1 && (
                        <button
                          type="button"
                          className="eterx-diff-comment-cancel shrink-0"
                          onClick={() => {
                            clearReviewComments(projectPickerOwner);
                            clearCitations(projectPickerOwner);
                          }}
                        >
                          Clear all
                        </button>
                      )}
                    </div>
                    </div>
                  )}
                  <ComposerTextarea
                    ref={textareaRef}
                    presentDictation={dictation.presentDraft}
                    ownerKey={activeComposerChatKey}
                    revision={composerDraftRevision}
                    value={inputValue}
                    onValueChange={handleComposerValueChange}
                    onKeyDown={handleTextareaKeyDown}
                    onInput={handleSlashInput}
                    onSelect={handleSlashSelection}
                    onBlur={() => setSlashStart(null)}
                    onClick={(event) => {
                      event.stopPropagation();
                      setSlashStart(null);
                    }}
                    onPaste={handlePaste}
                    data-eterx-paste-handler="controlled"
                    onDragOver={handleDragOver}
                    onDrop={handleDrop}
                    placeholder={resolvedComposerPlaceholder}
                    spellCheck={false}
                    aria-label={resolvedComposerPlaceholder}
                    aria-controls={slashMenuVisible ? slashMenuId : undefined}
                    aria-activedescendant={slashMenuVisible && activeSlashCommand ? `${slashMenuId}-${activeSlashCommand.id}` : undefined}
                    className="eterx-composer-textarea eterx-composer-editor eterx-composer-scroll-fade w-full appearance-none border-0 bg-transparent shadow-none outline-hidden ring-0 text-[14.25px] font-normal focus:border-0 focus:outline-hidden focus:ring-0 min-h-[30px] resize-none leading-[1.5] selection:bg-white/15 transition-colors duration-200 relative z-0 py-0.5"
                  />
                </div>
              )}
            </AnimatePresence>
          </div>)}

          {!isLiveActive && (
          <div ref={composerControlsRef} className={`eterx-chat-controls ${ isCompressed ? 'px-2.5' : 'px-3.5' } mt-0 relative z-10`}>
            <div className="eterx-chat-controls-left">
              <Tooltip text="Attach images, PDFs, Office files, code, audio, or video" side="top">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  aria-label="Attach files"
                  className={`${inputControlButton} eterx-composer-attach-button`}
                >
                  <div className={inputControlSheen} />
                  <PremiumPlus className="eterx-composer-control-icon w-[17px] h-[17px]" strokeWidth={1.8} />
                </button>
              </Tooltip>
              <div className="relative eterx-pin-control hidden">
                <Tooltip text="Pin folder or files" side="top" disabled={showPinMenu}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenPillDrop(null);
                      setShowPinMenu(prev => !prev);
                    }}
                    className={inputControlButton}
                    aria-label="Pin folder or files"
                    aria-haspopup="menu"
                    aria-expanded={showPinMenu}
                  >
                    <div className={inputControlSheen} />
                    <img
                      src="/icons/agent-ui/pin.png"
                      alt="Pin"
                      className={`eterx-composer-control-icon h-[23px] w-[23px] object-contain opacity-100 invert brightness-200 ${ showPinMenu ? '-rotate-12' : '' }`}
                    />
                  </button>
                </Tooltip>

                <AnimatePresence>{showPinMenu && (
                  <AdaptiveMenu fade preferredSide="top"
                    style={{ transform: 'translateX(-50%)' }}
                    className={`eterx-composer-popout eterx-pin-popout eterx-frosted-overlay absolute ${ controlPopoutVerticalClass } left-1/2 z-[120] flex w-[148px] origin-bottom flex-col rounded-[12px] p-[4px]`}
                  >
                    <span className="eterx-composer-popout-caret pointer-events-none absolute -bottom-[4px] left-1/2 z-0 h-[9px] w-[9px] -translate-x-1/2 rotate-45 border-b border-r border-white/[0.065] bg-[#111111]" />
                    <button type="button" onClick={handlePinFolder} className="group/menu relative z-10 flex h-[38px] w-full items-center gap-[8px] rounded-[10px] px-[8px] text-left text-white transition-all duration-150 hover:bg-white/[0.095] hover:shadow-none focus-visible:bg-white/[0.095] focus-visible:outline-hidden active:scale-[0.99]">
                      <span className="flex h-[23px] w-[23px] shrink-0 items-center justify-center text-white transition-colors">
                        <PinFolderIcon className="h-[22px] w-[22px]" />
                      </span>
                      <span className="min-w-0 text-[13px] font-semibold leading-none tracking-[-0.004em]">
                        Folder
                      </span>
                    </button>
                    <div className="relative z-10 mx-[8px] h-px bg-white/[0.05]" />
                    <button type="button" onClick={handlePinFiles} className="group/menu relative z-10 flex h-[38px] w-full items-center gap-[8px] rounded-[10px] px-[8px] text-left text-white transition-all duration-150 hover:bg-white/[0.095] hover:shadow-none focus-visible:bg-white/[0.095] focus-visible:outline-hidden active:scale-[0.99]">
                      <span className="flex h-[23px] w-[23px] shrink-0 items-center justify-center text-white transition-colors">
                        <PinFileIcon className="h-[22px] w-[22px]" />
                      </span>
                      <span className="min-w-0 text-[13px] font-semibold leading-none tracking-[-0.004em]">
                        Files
                      </span>
                    </button>
                  </AdaptiveMenu>
                )}</AnimatePresence>
              </div>
            </div>

            <div className="eterx-chat-controls-right flex items-center gap-1.5">
              {/* Context usage indicator: show the current chat's configured window and usage. */}
              {showComposerControls && hasContextUsage && (() => {
                const safeContextWindow = Math.max(1, Math.round(contextUsage!.contextWindow));
                const safeUsedTokens = Math.max(0, Math.round(
                  Number.isFinite(contextUsage!.usedTokens) ? contextUsage!.usedTokens : 0,
                ));
                const exactUtilization = Math.max(0, Math.min(100, (safeUsedTokens / safeContextWindow) * 100));
                const instructionShare = safeUsedTokens > 0 && instructionSegment
                  ? exactUtilization * instructionSegment.tokens / safeUsedTokens : 0;
                const usedPercent = formatContextUsagePercent(exactUtilization);
                const leftPercent = formatContextUsagePercent(100 - exactUtilization);
                const contextLabel = contextUsage!.isEstimated ? 'Estimated context' : 'Context window';
                return (
                <Tooltip
                  side="top"
                  delay={0}
                  contentWidth={170}
                  contentHeight={68}
                  cardClassName="eterx-context-usage-tooltip !rounded-[10px]"
                  content={(
                    <div className="flex h-[68px] w-full flex-col items-center justify-center px-2 text-center">
                      <div className="eterx-context-usage-label text-[11px] font-medium leading-[14px]">
                        {contextLabel}
                      </div>
                      <div className="eterx-context-usage-primary mt-px whitespace-nowrap text-[12.5px] font-semibold leading-4">
                        {usedPercent} used <span className="eterx-context-usage-muted font-medium">({leftPercent} left)</span>
                      </div>
                      <div className="eterx-context-usage-secondary whitespace-nowrap text-[11.5px] font-medium leading-[15px] tabular-nums">
                        {formatContextTokenCount(safeUsedTokens)} / {formatContextTokenCount(safeContextWindow)} tokens used
                      </div>
                    </div>
                  )}
                >
                  <button
                    ref={contextUsageTriggerRef}
                    type="button"
                    onClick={() => setShowContextUsagePanel(open => !open)}
                    className="eterx-context-usage-trigger relative grid h-[38px] w-[24px] shrink-0 place-items-center"
                    aria-label={`${contextLabel}, ${usedPercent} used`}
                    aria-expanded={showContextUsagePanel}
                    aria-haspopup="dialog"
                    data-open={showContextUsagePanel ? 'true' : undefined}
                    data-phase={contextUsage!.compaction?.phase}
                    aria-busy={contextUsage!.compaction?.phase === 'compacting' || contextUsage!.compaction?.phase === 'retrying'}
                  >
                    <svg viewBox="0 0 24 24" className="h-4 w-4 -rotate-90" aria-hidden="true">
                      <circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" strokeWidth="2.4" opacity="0.22" />
                      <circle
                        cx="12"
                        cy="12"
                        r="7.5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                        pathLength="100"
                        strokeDasharray={`${exactUtilization} 100`}
                        visibility={exactUtilization > 0 ? 'visible' : 'hidden'}
                      />
                      {instructionSegment && instructionShare > 0 && (
                        <circle
                          cx="12" cy="12" r="7.5" fill="none" pathLength="100"
                          stroke={instructionSegment.color} strokeWidth="2.4" strokeLinecap="round"
                          strokeDasharray={`${instructionShare} 100`}
                          strokeDashoffset={instructionShare - exactUtilization}
                        />
                      )}
                    </svg>
                  </button>
                </Tooltip>
                );
              })()}
              {showAgentSelector && (
                <div ref={agentSelectorRef} className="eterx-agent-selector relative min-w-0">
                  <button
                    type="button"
                    disabled={executionContextLocked}
                    onClick={() => {
                      if (executionContextLocked) return;
                      setShowAgentMenu(prev => !prev);
                    }}
                    aria-disabled={executionContextLocked}
                    aria-haspopup="dialog"
                    aria-expanded={showAgentMenu}
                    aria-label={`Agent: ${activeAgentDisplay.label}`}
                    title={executionContextLocked ? `${activeAgentDisplay.label} is the active worker for this tab` : isThinking ? 'Changes apply to the next turn; the active run keeps its agent.' : activeAgentDisplay.description}
                    data-open={showAgentMenu ? 'true' : undefined}
                    className={`eterx-agent-button ${ isCompressed ? 'max-w-[160px] pl-2 pr-1.5' : 'max-w-[232px] pl-2.5 pr-2' } flex h-[32px] w-full min-w-0 items-center justify-between gap-1.5 rounded-full border border-transparent bg-transparent transition-colors duration-150 group ${ executionContextLocked ? 'cursor-default' : 'cursor-pointer' }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                        <Brain
                          className="eterx-agent-ui-icon eterx-selector-icon h-4 w-4 shrink-0"
                          strokeWidth={1.75}
                          aria-hidden="true"
                        />
                        <span className="eterx-selector-label min-w-0 truncate text-[12.75px] font-medium tracking-[-0.005em] transition-colors">
                          {activeAgentDisplay.label}
                        </span>
                    </span>
                    <span className="eterx-selector-chevron-wrapper flex h-4 w-4 shrink-0 items-center justify-center transition-colors duration-100 ease-out">
                      <ChevronDown className={`eterx-selector-chevron h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${ showAgentMenu ? 'rotate-180' : '' }`} strokeWidth={1.9} />
                    </span>
                  </button>

                  <AnimatePresence initial={false}>
                  {showAgentMenu && !executionContextLocked && (
                    <AdaptiveMenu key="agent-selector-menu" fade preferredSide={isNewChatHome ? 'bottom' : 'top'} allowFlip={!isNewChatHome} heightLimit={380}
                      portalAnchorRef={agentSelectorRef}
                      menuRef={agentMenuRef}
                      style={{ width: codingDetails ? 320 : 224 }}
                      className="eterx-composer-popout eterx-agent-popout eterx-frosted-overlay fixed flex overflow-hidden max-w-[calc(100vw-32px)] flex-col p-1.5"
                      role="dialog"
                       aria-label="Chat and agent selection"
                    >
                      <div
                        data-menu-scroll-region
                        className="eterx-agent-menu-scroll eterx-composer-scroll-fade min-h-0 flex-1 overflow-y-auto overscroll-contain"
                        onScroll={() => { if (agentToolsMenu) setAgentToolsMenu(null); }}
                      >
                      {codingDetails ? <CodingModeDetails modeId={codingDetails} onBack={closeCodingDetails} /> : <>
                      {/* Header */}
                      <div className="eterx-menu-heading px-2.5 pt-1 pb-1.5">
                        <span className="text-[11.5px] font-semibold text-white/50">Agents</span>
                      </div>

                      {/* Chat (direct conversation path) */}
                      <button
                        type="button"
                        data-agent-tools-trigger="chat"
                        data-agent-tools-open={agentToolsMenu?.agent === 'chat' ? 'true' : undefined}
                        onContextMenu={event => openAgentToolsMenu(event, 'chat')}
                        onClick={() => {
                          setAgentToolsMenu(null);
                          onAgentChange?.(null, 'Chat', true);
                          setShowAgentMenu(false);
                        }}
                        aria-pressed={chatMode}
                        className={`flex w-full items-center gap-2.5 px-2.5 py-1.5 rounded-[10px] text-left transition-all duration-150 ${ chatMode
                          ? 'bg-white/[0.08] text-white font-medium shadow-none'
                          : 'text-[#E8E6E3] hover:bg-white/[0.05] active:bg-white/[0.12]'
                          }`}
                      >
                        <span className="text-[12px] font-normal truncate flex-1">Chat</span>
                        {chatMode && <Check className="h-3.5 w-3.5 shrink-0 text-white" strokeWidth={2.05} />}
                      </button>

                      {/* General (default) */}
                      <button
                        type="button"
                        data-agent-tools-trigger="general"
                        data-agent-tools-open={agentToolsMenu?.agent === 'general' ? 'true' : undefined}
                        onContextMenu={event => openAgentToolsMenu(event, 'general')}
                        onClick={() => {
                          setAgentToolsMenu(null);
                          onAgentChange?.(null, 'General', false);
                          setShowAgentMenu(false);
                        }}
                        aria-pressed={!chatMode && !selectedAgent}
                        className={`eterx-agent-option flex w-full items-center gap-2.5 px-2.5 py-1.5 rounded-[10px] text-left transition-all duration-150 ${ !chatMode && !selectedAgent
                          ? 'bg-white/[0.08] text-white font-medium shadow-none'
                          : 'text-[#E8E6E3] hover:bg-white/[0.055] active:bg-white/[0.12]'
                          }`}
                      >
                        <span className="text-[12px] font-normal truncate flex-1">General</span>
                        {!chatMode && !selectedAgent && <Check className="h-3.5 w-3.5 shrink-0 text-white" strokeWidth={2.05} />}
                      </button>

                      {CODING_MODES.map(mode => {
                        const selected = !chatMode && getCodingMode(selectedAgent)?.id === mode.id;
                        return <div
                          key={mode.id}
                          data-selected={selected}
                          data-agent-tools-open={agentToolsMenu?.agent === mode.id ? 'true' : undefined}
                          onContextMenu={event => openAgentToolsMenu(event, mode.id)}
                          className={`eterx-coding-menu-row eterx-agent-option flex items-center rounded-[10px] ${selected ? 'bg-white/[0.08]' : ''}`}
                        >
                          <button type="button" data-agent-tools-trigger={mode.id} onClick={() => {
                            setAgentToolsMenu(null);
                            onAgentChange?.(mode.id, mode.label, false);
                            setShowAgentMenu(false);
                          }} aria-pressed={selected}
                            className="flex min-w-0 flex-1 items-center gap-2 rounded-[10px] px-2.5 py-1.5 text-left hover:bg-white/[0.055] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px]">
                            <span className="flex-1 text-[12px] font-normal">{mode.label}</span>
                            {selected && <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.05} aria-hidden="true" />}
                          </button>
                          <button type="button" aria-label={`View ${mode.label} tools`} aria-haspopup="dialog" data-coding-info={mode.id}
                            onClick={() => {
                              setAgentToolsMenu(null);
                              setCodingDetails(mode.id);
                            }}
                            className="mr-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-lg opacity-60 hover:bg-white/[0.055] hover:opacity-100 focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px]">
                            <Info className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
                          </button>
                        </div>;
                      })}

                      {/* Autonomous is a sidecar proxy toggle, not a primary agent
                          selection. Chat stays direct even when this is enabled. */}
                      <div className="eterx-agent-menu-divider mx-2 mt-1 mb-1 h-px bg-white/[0.08]" aria-hidden="true" />
                      <button
                        type="button"
                        onClick={() => {
                          void onProxyToggle();
                        }}
                        aria-pressed={proxyEnabled}
                        title={proxyEnabled ? 'Turn Autonomous off and hide Proxy' : 'Turn Autonomous on and show Proxy'}
                        className={`eterx-agent-option eterx-autonomous-agent-option group flex w-full items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-left transition-all duration-150 ${ proxyEnabled
                          ? 'bg-white/[0.08] text-white font-medium shadow-none'
                          : 'text-[#E8E6E3] hover:bg-white/[0.055] active:bg-white/[0.12]'
                          }`}
                      >
                        <span className="min-w-0 flex-1 text-[12px] font-medium">Autonomous</span>
                        <span
                          className={`eterx-autonomous-checkbox grid h-4 w-4 shrink-0 place-items-center rounded-[6px] border transition-all duration-150 ${ proxyEnabled
                            ? 'border-white/70 bg-white text-[#202020]'
                            : 'border-white/25 bg-white/[0.04] text-transparent group-hover:border-white/45'
                            }`}
                          aria-hidden="true"
                        >
                          <Check className="h-2.5 w-2.5" strokeWidth={2.5} />
                        </span>
                        <span className="sr-only">{proxyEnabled ? 'Disable' : 'Enable'} Autonomous proxy</span>
                      </button>

                      {/* Separator + custom agents from agent room */}
                      {availableAgents.length > 0 && (
                        <>
                          <div className="eterx-agent-menu-divider mx-2 my-1 h-[1px] bg-white/[0.06]" />
                          <div className="eterx-menu-section-heading px-2.5 py-0.5">
                            <span className="text-[11px] font-semibold text-white/50">Custom agents</span>
                          </div>
                          <div>
                            {availableAgents.map(agent => (
                              <button
                                key={agent.agentId}
                                type="button"
                                data-agent-tools-trigger={'custom-' + agent.agentId}
                                data-agent-tools-open={agentToolsMenu?.customId === agent.agentId ? 'true' : undefined}
                                onContextMenu={agent.kind === 'flow' ? undefined : event => openAgentToolsMenu(event, 'custom', agent)}
                                onClick={() => {
                                  onAgentChange?.(agent.agentId, agent.name, false);
                                  setShowAgentMenu(false);
                                }}
                                aria-pressed={selectedAgent === agent.agentId}
                                className={`flex min-h-[32px] w-full items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-left transition-all duration-150 ${ selectedAgent === agent.agentId
                                  ? 'bg-white/[0.08] text-white font-medium shadow-none'
                                  : 'text-[#E8E6E3] hover:bg-white/[0.05] active:bg-white/[0.12]'
                                  }`}
                              >
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate text-[12px] font-normal">{agent.name}</span>
                                  {(agent.presentation?.category || agent.presentation?.description || agent.mission) && (
                                    <span className="eterx-agent-option-description block truncate text-[11px] font-normal leading-[1.4] text-white/60">
                                      {agent.presentation?.category || agent.presentation?.description || agent.mission}
                                    </span>
                                  )}
                                </span>
                                {selectedAgent === agent.agentId && <Check className="h-3.5 w-3.5 shrink-0 text-white" strokeWidth={2.05} />}
                              </button>
                            ))}
                          </div>
                        </>
                      )}

                      {/* Link to Agent Room */}
                      <div className="eterx-agent-menu-divider mx-2 my-1 h-[1px] bg-white/[0.06]" />
                      <button
                        onClick={() => {
                          setShowAgentMenu(false);
                          onOpenAgents?.();
                        }}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[10px] text-[var(--composer-menu-muted)] hover:text-[var(--composer-menu-ink)] hover:bg-white/[0.05] active:bg-white/[0.12] transition-all duration-150"
                      >
                        <span className="text-[11.5px] font-normal">Go to agent room</span>
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
                      </button>
                      </>}
                      </div>
                    </AdaptiveMenu>
                  )}
                  </AnimatePresence>
                  <AnimatePresence>
                    {showAgentMenu && !executionContextLocked && agentToolsMenu && (
                      <AgentToolsContextMenu
                        key={agentToolsMenu.customId ? 'custom-' + agentToolsMenu.customId : 'agent-tools-menu'}
                        anchor={agentToolsMenu}
                        menuRef={agentToolsMenuRef}
                        onClose={closeAgentToolsMenu}
                      />
                    )}
                  </AnimatePresence>
                </div>
              )}

              {showComposerPermissions && <ComposerPermissionSelector key={activeComposerChatKey} permission={composerPermissions} />}

              {/* The Agent Builder uses the same turn-scoped model selection as every
                  other agent chat. Keeping this control mounted lets a builder chat
                  switch provider/model immediately for its next turn. */}
              <div ref={modelSelectorRef} className="eterx-model-selector relative w-fit max-w-full min-w-0">
                <button
                  type="button"
                  disabled={isModelLocked}
                  onClick={() => setShowModelMenu(open => !open)}
                  data-open={showModelMenu ? 'true' : undefined}
                  aria-expanded={showModelMenu}
                  aria-haspopup="dialog"
                  aria-controls={showModelMenu ? modelPickerDialogId : undefined}
                  aria-label={isModelLocked ? 'Model selection is locked while the agent is running' : selectedModel ? `Selected model: ${modelDisplayLabel}` : modelDisplayLabel}
                  className="eterx-model-button inline-flex h-[32px] w-fit max-w-full min-w-0 items-center justify-start gap-1.5 rounded-full border border-transparent bg-transparent px-2 transition-colors duration-150 group cursor-pointer disabled:cursor-not-allowed disabled:opacity-55"
                >
                  <span ref={modelButtonContentRef} className="eterx-model-button-content flex min-w-0 items-center gap-1.5"
                    onWheel={event => {
                      const label = event.currentTarget;
                      if (event.ctrlKey || label.scrollWidth <= label.clientWidth) return;
                      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
                      label.scrollLeft += delta * (event.deltaMode === 1 ? 16 : 1);
                      event.stopPropagation();
                    }}>
                      {selectedModel && (
                        <ModelProviderIconAsset
                          provider={selectedModel.provider}
                          className="eterx-model-provider-icon size-3.5 shrink-0"
                        />
                      )}
                      <span className="eterx-selector-label min-w-0 truncate text-[12.75px] font-medium tracking-[-0.005em] transition-colors">
                        {modelDisplayLabel}
                      </span>
                      {selectedThinkingLevel?.label && (
                        <span className="eterx-model-thinking-closed-label shrink-0 truncate text-[12px] font-normal leading-4">
                          {selectedThinkingLevel.label}
                        </span>
                      )}
                      {modelFastEnabled && (
                        <Zap role="img" aria-label="Speed mode enabled"
                          className="eterx-model-fast-indicator size-3 shrink-0 fill-current">
                          <title>Speed mode enabled</title>
                        </Zap>
                      )}
                  </span>
                  <span className="eterx-selector-chevron-wrapper flex h-4 w-4 shrink-0 items-center justify-center transition-colors duration-100 ease-out">
                    <ChevronDown className={`eterx-selector-chevron h-3.5 w-3.5 transition-transform duration-[120ms] motion-reduce:transition-none ${ showModelMenu ? 'rotate-180' : '' }`} strokeWidth={1.9} />
                  </span>
                </button>

                {workspaceVisible && <AnimatePresence initial={false}>
                  {showModelMenu && (
                    <ChatModelPicker
                      key="chat-model-picker"
                      id={modelPickerDialogId}
                      anchorRef={modelSelectorRef}
                      openBelow={isNewChatHome}
                      models={modelOptions}
                      permission={showComposerPermissions ? composerPermissions : undefined}
                      onOpenApiSettings={onOpenSettingsTab && (() => {
                        closeModelPicker();
                        onOpenSettingsTab('api');
                      })}
                      onOpenSubscriptionSettings={onOpenSettingsTab && (provider => {
                        closeModelPicker();
                        onOpenSettingsTab('subscription', provider);
                      })}
                      selectedModel={selectedModel}
                      browsedViews={modelPickerViews}
                      onBrowseView={(source, view) => setModelPickerViews(previous => previous[source] === view ? previous : { ...previous, [source]: view })}
                      scrollPositions={modelPickerScrollPositions}
                      providerLabels={MODEL_PROVIDER_LABEL}
                      getThinkingOptions={getThinkingLevelOptions}
                      getThinkingLevel={getEffectiveThinkingLevel}
                      getFastMode={getEffectiveFastMode}
                      onSelectModel={selectChatModelOption}
                      onSelectThinking={handleModelThinkingChange}
                      onChangeFastMode={handleModelFastChange}
                      onClose={closeModelPicker}
                    />
                  )}
                </AnimatePresence>}
              </div>

              {effectiveShowVoiceControls && <DictationButton dictation={dictation} onClick={toggleSpeech}
                onVoiceSettings={onOpenSettingsTab && (() => onOpenSettingsTab('voice'))} />}

              <div className="eterx-composer-action-slot">
                <Tooltip text={composerActionTooltip} side="top">
                  <button
                    type="button"
                    onClick={composerAction === 'stop' ? handleStopClick : composerAction === 'network-paused' ? onNetworkPausedAction : composerAction === 'live' ? startLiveWithWorkspace : submitPrompt}
                    disabled={isStopping || waitForDictation || (composerAction === 'send' && !hasComposerPayload) || (!isAgentBuilder && (composerAction === 'send' || composerAction === 'live') && managedWorkspace.busy)}
                    aria-label={composerActionLabel}
                    aria-busy={isStopping || waitForDictation || composerAction === 'network-paused'}
                    data-active={composerAction === 'live' && hasAnyLiveSession ? 'true' : undefined}
                    className={`eterx-control-button w-[32px] h-[32px] shrink-0 flex items-center justify-center rounded-full shadow-none group relative overflow-hidden ${
                      composerAction === 'stop'
                        ? `eterx-composer-stop-button eterx-composer-action-stop transition-none ${isStopping ? 'cursor-wait' : 'cursor-pointer active:scale-[0.95]'}`
                        : composerAction === 'send'
                          ? `eterx-composer-send-button eterx-composer-action-send transition-none active:scale-[0.95] ${hasErroredAttachments ? 'opacity-60 cursor-not-allowed' : ''}`
                          : composerAction === 'live'
                            ? `eterx-composer-live-button border border-transparent transition-all duration-150 cursor-pointer ${hasAnyLiveSession ? '!bg-[#252525] !text-[#10B981] !border-emerald-500/50' : ''}`
                            : 'eterx-composer-status-button border border-transparent transition-all duration-150'
                    }`}
                  >
                    <div className={composerAction === 'live' ? inputControlSheen : 'absolute inset-0 bg-gradient-to-t from-black/0 to-black/5'} />
                    {composerAction === 'stop' ? (
                      isStopping ? (
                        <span className="eterx-composer-stop-pending h-[11px] w-[11px] animate-spin rounded-full border-[1.75px] border-white/30 border-t-white" aria-hidden="true" />
                      ) : (
                        <span className="eterx-composer-stop-icon block h-[10.5px] w-[10.5px] rounded-[2.5px] bg-current" aria-hidden="true" />
                      )
                    ) : composerAction === 'network-paused' ? (
                      <motion.div
                        className="eterx-composer-spinner w-[16px] h-[16px] rounded-full border-[2px] border-white/20 border-t-white"
                        animate={{ rotate: 360 }}
                        transition={{ duration: 0.82, repeat: Infinity, ease: 'linear' }}
                        aria-hidden="true"
                      />
                    ) : composerAction === 'live' ? (
                      <PremiumAudioLines className={`eterx-composer-control-icon eterx-composer-live-icon relative z-[1] w-[17px] h-[17px] transition-all duration-200 ease-out group-hover:scale-[1.04] ${hasAnyLiveSession ? '!text-[#10B981] scale-[1.05]' : ''}`} strokeWidth={1.8} />
                    ) : (
                      <PremiumSend className="eterx-composer-control-icon h-[17px] w-[17px]" />
                    )}
                  </button>
                </Tooltip>
              </div>
            </div>
          </div>
          )}
        </motion.div>

        {showWorkspaceRail && (
          <div
            className="eterx-new-chat-status-rail"
            aria-label="Workspace status"
          >
            <div className="eterx-new-chat-status-scroll" aria-hidden={false}>
              <div className="eterx-new-chat-status-anchor">
                <button
                  type="button"
                  className={`eterx-new-chat-status-item ${ openStatusMenu === 'project' ? 'is-open' : '' }`}
                  aria-label={`Workspace ${ workspaceName }`}
                  aria-haspopup="dialog"
                  aria-expanded={openStatusMenu === 'project'}
                  title={activeWorkspacePath || 'Choose a workspace for this chat'}
                  disabled={projectPickerLocked}
                  onClick={(event) => toggleStatusMenu(event, 'project')}
                >
                  <FolderClosed className="eterx-new-chat-status-icon" strokeWidth={1.9} />
                  <span>{workspaceName}</span>
                  <ChevronDown className="eterx-new-chat-status-chevron" strokeWidth={2.1} />
                </button>
                <AnimatePresence>{openStatusMenu === 'project' && (
                  <ProjectFolderPicker
                    workspacePath={activeWorkspacePath}
                    workspaceName={workspaceName}
                    locked={projectPickerLocked}
                    onSelect={handleWorkspacePathChange}
                    onBrowse={() => void handleSelectFolderDialog()}
                    onClose={() => setOpenStatusMenu(null)}
                  />
                )}</AnimatePresence>
              </div>

              <div className="eterx-new-chat-status-anchor">
                <button
                  type="button"
                  className={`eterx-new-chat-status-item ${ openStatusMenu === 'run' ? 'is-open' : '' }`}
                  aria-label={runLocationLabel}
                  aria-haspopup="dialog"
                  aria-expanded={openStatusMenu === 'run'}
                  onClick={(event) => toggleStatusMenu(event, 'run')}
                >
                  {runLocation === 'local' ? (
                    <LaptopMinimal className="eterx-new-chat-status-icon" strokeWidth={1.9} />
                  ) : runLocation === 'worktree' ? (
                    <GitFork className="eterx-new-chat-status-icon" strokeWidth={1.9} />
                  ) : (
                    <Terminal className="eterx-new-chat-status-icon" strokeWidth={1.9} />
                  )}
                  <span>{managedWorkspace.busy ? 'Preparing workspace…' : runLocationLabel}</span>
                  {machinesDesktop && machineTaskBadge > 0 && (
                    <b className="eterx-run-rail-badge" data-waiting={machineWaitingCount > 0}>{machineTaskBadge}</b>
                  )}
                  <ChevronDown className="eterx-new-chat-status-chevron" strokeWidth={2.1} />
                </button>
                <AnimatePresence>{openStatusMenu === 'run' && (
                    <AdaptiveMenu
                      fade
                      className="eterx-composer-popout eterx-status-popout eterx-status-popout-run eterx-frosted-overlay"
                      preferredSide={isNewChatHome ? 'bottom' : 'top'}
                      role="dialog"
                      aria-label="Run on and workspace menu"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <div data-menu-scroll-region className="overflow-y-auto overscroll-contain eterx-composer-scroll-fade">
                        {!runDetailsOpen && machinesDesktop && onOpenSettingsTab && (
                          <>
                            <RunOnMenuSection
                              onSelectLocal={() => setOpenStatusMenu(null)}
                              onSelectMachine={id => {
                                setOpenStatusMenu(null);
                                openMachineDialog({ page: 'new', id, initial: readComposerDraft() });
                              }}
                              onOpenHistory={() => {
                                setOpenStatusMenu(null);
                                openMachineDialog({ page: 'history' });
                              }}
                              onManage={() => {
                                setOpenStatusMenu(null);
                                onOpenSettingsTab('machines');
                              }}
                            />
                            <div className="eterx-run-menu-separator" role="separator" />
                          </>
                        )}
                        <WorkspaceLocationMenu location={runLocation} workspace={managedWorkspace.workspace}
                          retentionDays={managedWorkspace.retentionDays} busy={managedWorkspace.busy} error={managedWorkspace.error}
                          locked={executionContextLocked || isThinking} choose={managedWorkspace.choose} update={managedWorkspace.update}
                          heading={machinesDesktop && onOpenSettingsTab ? 'Workspace' : 'Start in'}
                          onDetailsChange={setRunDetailsOpen} />
                      </div>
                    </AdaptiveMenu>
                )}</AnimatePresence>
              </div>

              {managedWorkspace.workspace?.kind === 'sandbox' && <span className="eterx-workspace-rail-expiry" title={managedWorkspace.workspace.expiresAt ? new Date(managedWorkspace.workspace.expiresAt).toLocaleString() : 'Automatic deletion is disabled for this workspace'}>
                {managedWorkspace.workspace.status === 'expired' ? 'Expired' : managedWorkspace.workspace.expiresAt ? `Expires ${new Date(managedWorkspace.workspace.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : 'Kept'}
              </span>}

              <GitBranchControl
                root={activeWorkspacePath}
                owner={workspaceOwnerId || activeChatId || 'terminal-draft-initial'}
                open={openStatusMenu === 'branch'}
                onToggle={event => toggleStatusMenu(event, 'branch')}
                onClose={() => setOpenStatusMenu(null)}
              />
              {isNewChatHome && onSelectDraftInstruction && (
                <ChatInstructionPicker
                  key={workspaceOwnerId}
                  open={openStatusMenu === 'instructions'}
                  selection={chatInstructions}
                  onToggle={event => toggleStatusMenu(event, 'instructions')}
                  onSelect={onSelectDraftInstruction}
                />
              )}
            </div>
          </div>
        )}
      </div>

      {workspaceVisible && onOpenSettingsTab && (
        <MachineDialogHost
          parent={activeChatId || ''}
          readDraft={readComposerDraft}
          onInsert={insertMachineResult}
        />
      )}
      {workspaceVisible && <AttachmentTextPreviewHost composerRef={composerDockRef} />}
      {workspaceVisible && <AttachmentDocumentPreviewHost composerRef={composerDockRef} />}
      {/* Lightbox Preview Modal */}
      {workspaceVisible && composerNotice && typeof window !== 'undefined' && createPortal(
        <div className={`pointer-events-none inset-x-0 top-3 z-[11000] flex justify-center px-4 ${composerNoticeTarget ? 'absolute' : 'fixed'}`}>
        <motion.div
          initial={{ opacity: 0, y: -12, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: -8, scale: 0.98 }}
          role="alert"
          aria-live="assertive"
          className="eterx-composer-notice pointer-events-auto flex w-[360px] max-w-full items-start gap-3 rounded-2xl border p-4 backdrop-blur-xl"
        >
          <span className="eterx-composer-notice-icon mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full border">
            <AlertCircle className="h-4 w-4" strokeWidth={2.2} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[13.5px] font-semibold leading-5">{composerNotice.title}</span>
            <span className="eterx-composer-notice-detail mt-0.5 block break-words text-[12.5px] leading-5">{composerNotice.message}</span>
          </span>
          <button
            type="button"
            onClick={() => setComposerNotice(null)}
            className="eterx-composer-notice-dismiss grid h-7 w-7 shrink-0 place-items-center rounded-lg transition-colors"
            aria-label="Dismiss notification"
          >
            <X className="h-4 w-4" strokeWidth={2.2} />
          </button>
        </motion.div>
        </div>,
        composerNoticeTarget || document.body,
      )}

      {workspaceVisible && typeof window !== 'undefined' && createPortal(
        <AnimatePresence>{previewImage && (
        <ComposerFade
          ref={imagePreviewDialogRef}
          onClick={closeImagePreview}
          className="eterx-image-viewer fixed inset-0 z-[100000] flex items-center justify-center overflow-hidden select-none cursor-zoom-out pointer-events-auto"
          role="dialog"
          aria-modal="true"
          aria-label="Image preview"
          onKeyDown={event => {
            event.stopPropagation();
            if (event.key === 'Tab') {
              const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
              const first = buttons[0];
              const last = buttons[buttons.length - 1];
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
              }
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              closeImagePreview();
            }
            if (failedPreviewImage !== previewImage && (event.key === '+' || event.key === '=')) {
              event.preventDefault();
              changePreviewZoom(0.25);
            }
            if (failedPreviewImage !== previewImage && (event.key === '-' || event.key === '_')) {
              event.preventDefault();
              changePreviewZoom(-0.25);
            }
            if (event.key === '0' || event.key === 'r' || event.key === 'R') {
              event.preventDefault();
              handleResetZoom();
            }
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault();
              navigatePreviewImage(event.key === 'ArrowLeft' ? -1 : 1);
            }
          }}
        >
          {/* Top-Right Modern Close Button */}
          {previewImages.length > 1 && (
            <span className="absolute left-5 top-16 text-xs font-medium tabular-nums opacity-70" aria-live="polite">
              {previewImages.indexOf(previewImage) + 1} / {previewImages.length}
            </span>
          )}
            <button
              type="button"
              autoFocus
              title="Close (Esc)"
              aria-label="Close image preview"
              onClick={(event) => {
                event.stopPropagation();
                closeImagePreview();
              }}
              className="eterx-image-viewer-close absolute z-[100005] grid h-11 w-11 place-items-center rounded-full cursor-pointer pointer-events-auto transition-all active:scale-95"
            >
              <X className="h-5 w-5" strokeWidth={2} />
            </button>

          {/* Previous / Next Navigation Arrows for multi-images */}
          {previewImages.length > 1 && (
            <div className="absolute inset-x-5 top-1/2 z-[100005] flex justify-between pointer-events-none -translate-y-1/2">
              {[-1, 1].map(direction => {
                const isDisabled = direction < 0
                  ? previewImages.indexOf(previewImage) <= 0
                  : previewImages.indexOf(previewImage) >= previewImages.length - 1;
                return (
                  <button
                    key={direction}
                    type="button"
                    aria-label={direction < 0 ? 'Previous image' : 'Next image'}
                    aria-disabled={isDisabled}
                    className="eterx-image-viewer-nav-btn pointer-events-auto grid h-10 w-10 cursor-pointer place-items-center rounded-full text-base aria-disabled:cursor-default aria-disabled:opacity-20"
                    onClick={event => { event.stopPropagation(); navigatePreviewImage(direction); }}
                  >
                    {direction < 0 ? <ChevronLeft className="h-5 w-5" strokeWidth={2} /> : <ChevronRight className="h-5 w-5" strokeWidth={2} />}
                  </button>
                );
              })}
            </div>
          )}

          {/* Inner relative container that defines the viewing viewport of the image */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-w-[90vw] max-h-[82vh] flex items-center justify-center overflow-visible"
          >
            <img
              key={previewImage}
              hidden={failedPreviewImage === previewImage}
              src={previewImage}
              alt="Preview"
              onError={() => setFailedPreviewImage(previewImage)}
              onLoad={() => setFailedPreviewImage(null)}
              style={{
                transform: `translate(${ panX }px, ${ panY }px) scale(${ zoomScale })`,
                cursor: zoomScale > 1 ? (isDragging ? 'grabbing' : 'grab') : 'zoom-in',
                transition: isDragging ? 'none' : 'transform 0.15s cubic-bezier(0.2, 0, 0, 1)',
                transformOrigin: 'center center'
              }}
              onMouseDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (zoomScale > 1) {
                  setIsDragging(true);
                  setDragStart({ x: e.clientX - panX, y: e.clientY - panY });
                }
              }}
              onMouseMove={(e) => {
                if (isDragging) {
                  const x = e.clientX - dragStart.x;
                  const y = e.clientY - dragStart.y;
                  setImageView(view => ({ ...view, x, y }));
                }
              }}
              onMouseUp={() => setIsDragging(false)}
              onMouseLeave={() => setIsDragging(false)}
              onDoubleClick={handleToggleZoom}
              className={`${failedPreviewImage === previewImage ? 'hidden' : 'block'} max-w-[calc(100vw-112px)] max-h-[calc(100dvh-180px)] object-contain rounded-[14px] shadow-[0_20px_60px_rgba(0,0,0,0.5)] border border-white/10 select-none`}
            />
            {failedPreviewImage === previewImage && (
              <div role="status" className="eterx-image-viewer-toolbar flex w-[360px] max-w-[calc(100vw-112px)] flex-col items-center gap-3 rounded-2xl border px-6 py-7 text-center text-sm">
                <ImageIcon className="h-8 w-8 opacity-50" aria-hidden="true" />
                <span className="font-semibold">Image unavailable</span>
                <span className="text-xs leading-5 opacity-70">The source may have been moved or removed.</span>
                <button type="button" className="eterx-image-viewer-btn rounded-lg border border-current/20 px-4 py-2" onClick={closeImagePreview}>Close preview</button>
              </div>
            )}
          </div>

          {/* Modern Floating Toolbar Island at bottom */}
          {failedPreviewImage !== previewImage && <div
            onClick={e => e.stopPropagation()}
            className="eterx-image-viewer-toolbar pointer-events-auto absolute bottom-7 left-1/2 -translate-x-1/2 flex items-center gap-1 px-3 py-1.5 rounded-full shadow-[0_12px_40px_rgba(0,0,0,0.5)] z-[100005] select-none"
          >
            {previewImages.length > 1 && (
              <>
                <span className="px-2 text-[11.5px] font-medium opacity-75 tabular-nums">
                  {previewImages.indexOf(previewImage) + 1} <span className="opacity-40">/</span> {previewImages.length}
                </span>
                <div className="eterx-image-viewer-divider h-4 w-px my-auto" />
              </>
            )}

            {/* Zoom Out Button */}
            <Tooltip text="Zoom out (-)" side="top">
              <button
                type="button"
                onClick={() => changePreviewZoom(-0.25)}
                aria-disabled={zoomScale <= 0.25}
                aria-label="Zoom out"
                className="eterx-image-viewer-btn flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-all active:scale-95 aria-disabled:cursor-default aria-disabled:opacity-30"
              >
                <Minus className="h-4 w-4" strokeWidth={2} />
              </button>
            </Tooltip>

            {/* Zoom Level Indicator / Fit Toggle */}
            <Tooltip text="Click to reset (0)" side="top">
              <button
                type="button"
                onClick={handleResetZoom}
                aria-label="Reset zoom to 100%"
                className="eterx-image-viewer-pct flex h-8 min-w-[54px] items-center justify-center rounded-full px-2 text-[12px] font-semibold tabular-nums transition-all hover:bg-white/[0.08] active:scale-95 cursor-pointer"
              >
                {Math.round(zoomScale * 100)}%
              </button>
            </Tooltip>

            {/* Zoom In Button */}
            <Tooltip text="Zoom in (+)" side="top">
              <button
                type="button"
                onClick={() => changePreviewZoom(0.25)}
                aria-disabled={zoomScale >= 5}
                aria-label="Zoom in"
                className="eterx-image-viewer-btn flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-all active:scale-95 aria-disabled:cursor-default aria-disabled:opacity-30"
              >
                <Plus className="h-4 w-4" strokeWidth={2} />
              </button>
            </Tooltip>

            <div className="eterx-image-viewer-divider h-4 w-px mx-0.5 my-auto" />

            {/* Reset / Fit to Screen Button */}
            <Tooltip text="Fit to screen (R)" side="top">
              <button
                type="button"
                onClick={handleResetZoom}
                aria-label="Fit to screen"
                className="eterx-image-viewer-btn flex h-8 w-8 items-center justify-center rounded-full transition-all active:scale-95 cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            </Tooltip>

            <ImagePreviewActions key={previewImage} source={previewImage} name={previewImageName} />
          </div>}
        </ComposerFade>
        )}</AnimatePresence>,
        document.body,
      )}

      {workspaceVisible && previewVideo && typeof window !== 'undefined' && createPortal(
        <div
          onClick={() => setPreviewVideo(null)}
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/90 p-5 backdrop-blur-md"
        >
          <div role="dialog" aria-modal="true" aria-label={previewVideo.name || 'Video preview'}
            onClick={event => event.stopPropagation()}
            onKeyDown={event => { if (event.key === 'Escape') setPreviewVideo(null); }}
            className="relative w-full max-w-[980px] overflow-hidden rounded-[18px] border border-white/10 bg-[#0d0d0d] shadow-none">
            <video src={previewVideo.url} controls autoPlay playsInline className="max-h-[78vh] w-full bg-black object-contain" />
            <div className="flex items-center justify-between gap-3 border-t border-white/10 px-4 py-3 text-[12px] text-white/65">
              <span className="truncate">{previewVideo.name || 'Video preview'}</span>
              <div className="flex shrink-0 items-center gap-2">
                <a href={previewVideo.url} download={previewVideo.name || 'video.mp4'} className="rounded-md px-2 py-1 text-white/80 hover:bg-white/10">Download</a>
                <button type="button" autoFocus onClick={() => setPreviewVideo(null)} className="rounded-full border border-white/10 px-3 py-1 text-white/80 transition-colors hover:bg-white/10 hover:text-white">Close</button>
              </div>
            </div>
          </div>
        </div>,
        document.body,
      )}

    </div>
  );
};
