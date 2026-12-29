'use client';
import { formatModelName } from '../../lib/agent/model-presentation';
import { requestJson } from '../../lib/request-json';
import { readChatBody } from '../../lib/chat-json';
import { isDesktopTelemetryRenderer, resolveTelemetryEnabled } from '../../lib/telemetry/preference';
import { yieldToMainThread } from '../../lib/yield-to-main';
import { DEFAULT_GIT_PREFERENCES, normalizeGitPreferences } from '../../lib/git/preferences';
import { DEFAULT_SCRATCH_RETENTION_DAYS, normalizeScratchRetention } from '../../lib/managed-workspaces';
import { DEFAULT_APPEARANCE, normalizeAppearancePreferences, type AppearancePreferences } from '../../lib/appearance-preferences';
import type { ChatScope } from '../../lib/chat-scope';
import {
  DEFAULT_DESKTOP_SIDEBAR_PREFERENCES,
  updateDesktopSidebarPreferences,
  useDesktopSidebarPreferences,
} from '../../lib/sidebar-triage';
import { DEFAULT_PROMPT_ENTER_BEHAVIOR, normalizePromptEnterBehavior, type PromptEnterBehavior } from '../../lib/chat-composer-preferences';
import type { WorkspaceSource } from '../ui/workspace-avatar';
import { IdentityAvatar } from '../ui/identity-avatar';
import { PremiumSend } from '../ui/premium-icons';
import { ScratchRetentionControl } from './scratch-retention-control';
import { WorkspaceFolderSettings } from './workspace-folder-settings';
import { ContrastControl, DiffPalettePicker } from './diff-appearance-controls';
import { ComposerButtonColorPicker } from './composer-appearance-controls';
import appearanceStyles from './appearance-controls.module.css';
import settingsPanelStyles from './settings-panel.module.css';
import {
  invalidateProviderModelCatalog, isModelCatalogStorageKey,
  PROVIDER_BASE_URLS_STORAGE_KEY, readAvailableModelEntries, refreshSavedModelCatalog,
} from '../../lib/model-catalog-client';
import { formatUpdateBytes, formatUpdateEta, useDesktopUpdates } from '../../lib/desktop-updates';
import { UpdateWhatsNew } from '../updates/release-notes';
import { ProviderIconAsset } from '../ui/provider-icon';
import { ComputerUseSettings } from './computer-use-settings';
import { normalizeComputerControl, type ComputerControl } from '../../lib/computer-control';
import { ConnectionsSettings } from './connections-settings';
import { RemoteSettings } from './remote-settings';
import { MachinesSettings } from './machines-settings';
import { WorkPanelItemsControl, resetWorkPanelLayout, useWorkPanelLayout } from '../chat/work-panel-sections';
import { isDefaultPanelLayout } from '../chat/work-panel-layout';
import { useMachines } from '../../lib/machines';
import { SpeechModelSettings } from './speech-model-settings';
import { VoiceAudioSettings } from './voice-audio-settings';
import { SettingsProfile } from './settings-profile';
import { SubscriptionProviders } from './subscription-providers';
import { getDesktopSubscription } from '../../lib/chatgpt-subscription-client';
import { subscriptionModelLabel, withSubscriptionModels } from '../../lib/subscription-models-client';
import { ModelBadges } from '../updates/model-badges';
import { disconnectAntigravityAccounts } from '../../lib/antigravity-client';
import { clearNativeProviderAccounts } from '../../lib/native-provider-client';
import { NATIVE_PROVIDERS } from '../../lib/native-provider-contract';
import { MODEL_FAST_PREFERENCES_KEY } from '../../lib/model-fast-preferences';
import { TokenUsageRowsSkeleton } from './settings-usage-skeleton';
import { ImportSettings } from './import-settings';
import { SettingsSearch, type SettingsSearchTabInfo } from './settings-search';
import { SETTINGS_TAB_HEADING, type SettingsSearchResult, type SettingsSearchTab } from './settings-search-index';
import { useSettingsNativeChrome, type SettingsNativeChrome } from '../../lib/settings-window-chrome';
import themePreviewStyles from './theme-preview.module.css';
import { buildProfileActivity, EMPTY_PROFILE_ACTIVITY, type ProfileActivityStats } from '../../lib/profile-activity';
import React, { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal, flushSync } from 'react-dom';
import * as Select from '@radix-ui/react-select';
import { motion, AnimatePresence, useIsPresent, useReducedMotion } from 'framer-motion';
import { MAIN_AGENT_MODEL_OPTIONS, type MainAgentMode, type MainAgentProvider } from '../../lib/agent/model-routing';
import {
  AUTO_MODEL_SELECTION,
  API_KEY_PRESENCE_STORAGE_KEY,
  CHAT_CONTEXT_WINDOW_OVERRIDES_STORAGE_KEY,
  CHAT_MODEL_SELECTION_STORAGE_KEY,
  MODEL_API_KEY_PRESENCE_STORAGE_KEY,
  MODEL_API_KEYS_STORAGE_KEY,
  MODEL_CATALOG_STORAGE_KEY,
  MODEL_CONTEXT_WINDOWS_STORAGE_KEY,
  MODEL_OVERRIDE_STORAGE_KEY,
  MODEL_PROVIDER_ORDER,
  MODEL_SELECTOR_SCHEMA_STORAGE_KEY,
  MODEL_SELECTOR_SCHEMA_VERSION,
  MODEL_SELECTOR_STORAGE_KEY,
  MODEL_THINKING_CAPABILITIES_STORAGE_KEY,
  MODEL_WIRE_CAPABILITIES_STORAGE_KEY,
  MODEL_THINKING_LEVELS_STORAGE_KEY,
  composeApiKeysForSelections,
  entriesToModelCatalog,
  isConcreteModelId,
  isEmbeddedModelLabel,
  isModelProvider,
  type SubscriptionProvider,
  modelEntryKey,
  parseModelEntryKey,
  type ModelSelectorEntry,
} from '../../lib/agent/model-selector-store';
import {
  SlidersHorizontal,
  CircleUserRound,
  Palette,
  ShieldCheck,
  Wand2,
  Coins,
  BookText,
  BadgeCheck,
  Key,
  Mic,
  AudioLines,
  Cable,
  SquareTerminal,
  Globe,
  LaptopMinimal,
  Link2,
  RefreshCw,
  SquareCheck,
  Sparkle,
  ArrowDownToLine,
  ArrowUp,
  ArrowDown,
  ExternalLink,
  MonitorSmartphone,
  Server,
  PanelRight,
  Sun,
  Moon,
  ChevronDown,
  RotateCcw,
} from 'lucide-react';
import { transitionEterxTheme, broadcastEterxSettingsUpdate } from '../theme/theme-bridge';
import { appStorage, appStorageReady, isAppStorageLoaded, registerDurableFlush, FOLDER_STORAGE_READY_EVENT } from '../../lib/client-storage';
import { normalizeProviderBaseURL } from '../../lib/agent/provider-runtime';
import { isAppVisible, subscribeVisibleInterval } from '../../lib/app-visibility';
import { resolveModelContextWindow } from '../../lib/agent/model-context-window';
import { readContextUsageMeter } from '../../lib/context-usage-meter';
import { contextMeasurementModel } from '../../lib/context-usage-snapshot';
import { readModelUsage, uniqueModelUsageLogs } from '../../lib/model-usage';
import { selectMainContextLogs } from '../../lib/chat-usage-scope';
import {
  CONTEXT_BUDGET_REVISIONS_KEY, CONTEXT_WINDOW_SIZE_OPTIONS, contextWindowLimitNote, formatExactContextTokens,
  normalizeContextWindow, resolveContextWindowBudget, resolveSavedContextBudget,
} from '../../lib/context-window-policy';
import {
  LIVE_PROVIDER_OPTIONS,
  type LiveModelOption,
  getLiveProvider,
  isLiveModelForProvider,
  normalizeLiveProvider,
} from '../../lib/live/live-provider';
import { getSystemLiveVoiceOptions } from '../../lib/live/voice-catalog';
import { getGeminiLiveThinkingLevels } from '../../lib/live/gemini-live-contract';
import { safeCopyTextToClipboard, safeReadTextFromClipboard } from '../ui/copy-button';
import {
  DEFAULT_SEARCH_SETTINGS,
  normalizeSearchSettings,
  SEARCH_PROVIDER_IDS,
  SEARCH_PROVIDER_META,
  SEARCH_SERVICE_IDS,
  type SearchProvider,
  type SearchService,
  type SearchSettings,
} from '../../lib/search/search-config';
import {
  DEFAULT_IMAGE_SETTINGS,
  IMAGE_PROVIDER_IDS,
  IMAGE_PROVIDER_META,
  normalizeImageSettings,
  type ImageProvider,
  type ImageSettings,
} from '../../lib/image/image-generation-config';
import {
  DEFAULT_VIDEO_SETTINGS,
  VIDEO_PROVIDER_IDS,
  VIDEO_PROVIDER_META,
  isRetiredVideoEndpoint,
  normalizeVideoSettings,
  OPENAI_VIDEO_RETIREMENT,
  type VideoProvider,
  type VideoSettings,
} from '../../lib/video/video-generation-config';

type SettingsGlyphProps = React.SVGProps<SVGSVGElement> & { strokeWidth?: number };
const SETTINGS_CHANNEL = 'eterx-settings';
const settingsEase: [number, number, number, number] = [0.2, 0.8, 0.2, 1];
const SEARCH_CAPABILITY_LABELS: Record<'search' | 'read' | 'crawl' | 'map', string> = {
  search: 'Search',
  read: 'Page reading',
  crawl: 'Crawl',
  map: 'Site map',
};
const SEARCH_SERVICE_META: Record<SearchService, { label: string; description: string }> = {
  search: { label: 'Web search', description: 'Find current sources and ranked results.' },
  read: { label: 'Read pages', description: 'Extract readable content from selected URLs.' },
  crawl: { label: 'Crawl websites', description: 'Follow a site and collect content across pages.' },
  map: { label: 'Map websites', description: 'Discover links without reading every page.' },
  research: { label: 'Deep research', description: 'Run multi-angle research and source synthesis.' },
};
const IMAGE_CAPABILITY_LABELS = {
  text: 'Text to image',
  edit: 'Image editing',
  ratio: 'Aspect ratio',
} as const;

const SettingsGlyph = ({
  children,
  className,
  strokeWidth = 1.9,
  ...props
}: SettingsGlyphProps & { children: React.ReactNode }) => (
  <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden="true" {...props}>
    <g stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </g>
  </svg>
);;

const Shield = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <path d="M12 3.2c2.25 1.65 4.45 2.42 6.6 2.32v5.7c0 4.25-2.2 7.18-6.6 8.78-4.4-1.6-6.6-4.53-6.6-8.78v-5.7c2.15.1 4.35-.67 6.6-2.32Z" />
    <path d="m9.05 12.1 2.05 2 3.95-4.25" />
  </SettingsGlyph>
);

const ChevronRight = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <path d="m9.2 5.2 6.1 6.8-6.1 6.8" />
  </SettingsGlyph>
);

const Monitor = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <rect x="3.8" y="4.7" width="16.4" height="11.1" rx="2.2" />
    <path d="M9.2 20h5.6M12 15.8V20" />
  </SettingsGlyph>
);

const Cpu = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <rect x="6" y="6" width="12" height="12" rx="2.2" />
    <rect x="9.2" y="9.2" width="5.6" height="5.6" rx="1.1" />
    <path d="M9 3.5v2.1M15 3.5v2.1M9 18.4v2.1M15 18.4v2.1M3.5 9h2.1M3.5 15h2.1M18.4 9h2.1M18.4 15h2.1" />
  </SettingsGlyph>
);

const Eye = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <path d="M3.8 12s2.8-5.1 8.2-5.1 8.2 5.1 8.2 5.1-2.8 5.1-8.2 5.1S3.8 12 3.8 12Z" />
    <circle cx="12" cy="12" r="2.35" />
  </SettingsGlyph>
);

const EyeOff = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <path d="M4.2 4.2 19.8 19.8M9.2 6.95A8.5 8.5 0 0 1 12 6.5c5.35 0 8.2 5.5 8.2 5.5a13.2 13.2 0 0 1-2.25 3.02M14.65 14.75A3.25 3.25 0 0 1 9.25 9.35M6.6 8.2A13.2 13.2 0 0 0 3.8 12s2.85 5.5 8.2 5.5c.9 0 1.72-.15 2.48-.42" />
  </SettingsGlyph>
);

const Copy = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <rect x="8" y="8" width="11" height="11" rx="2" />
    <path d="M5 15.6V6.8c0-1 .8-1.8 1.8-1.8h8.8" />
  </SettingsGlyph>
);

const Check = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <path d="m5.3 12.4 4.1 4 9.3-9.1" />
  </SettingsGlyph>
);


const Lock = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <rect x="5" y="10.2" width="14" height="9.2" rx="2.2" />
    <path d="M8.3 10.2V7.9a3.7 3.7 0 0 1 7.4 0v2.3M12 14.1v1.6" />
  </SettingsGlyph>
);

const Search = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <circle cx="10.7" cy="10.7" r="5.6" />
    <path d="m15 15 4.1 4.1" />
  </SettingsGlyph>
);

const Plus = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <path d="M12 5v14M5 12h14" />
  </SettingsGlyph>
);

const Trash2 = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <path d="M5 7h14M9.1 7V5.1h5.8V7M7.1 7.2l.7 12.1h8.4l.7-12.1M10.2 10.8v5M13.8 10.8v5" />
  </SettingsGlyph>
);

const GripVertical = (props: SettingsGlyphProps) => (
  <svg viewBox="0 0 24 24" className={props.className} fill="none" aria-hidden="true">
    <circle cx="9" cy="6.5" r="1.25" fill="currentColor" />
    <circle cx="15" cy="6.5" r="1.25" fill="currentColor" />
    <circle cx="9" cy="12" r="1.25" fill="currentColor" />
    <circle cx="15" cy="12" r="1.25" fill="currentColor" />
    <circle cx="9" cy="17.5" r="1.25" fill="currentColor" />
    <circle cx="15" cy="17.5" r="1.25" fill="currentColor" />
  </svg>
);

const Info = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <circle cx="12" cy="12" r="8.2" />
    <path d="M12 10.8v5M12 7.8h.01" />
  </SettingsGlyph>
);

const X = (props: SettingsGlyphProps) => (
  <SettingsGlyph {...props}>
    <path d="M18 6 6 18M6 6l12 12" />
  </SettingsGlyph>
);

const Spinner = ({ className, ...props }: React.SVGProps<SVGSVGElement>) => (
  <svg
    className={`animate-spin ${className || ''}`}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    <circle
      className="opacity-25"
      cx="12"
      cy="12"
      r="10"
      stroke="currentColor"
      strokeWidth="4"
    />
    <path
      className="opacity-75"
      fill="currentColor"
      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
    />
  </svg>
);

// ─── Settings Shape ────────────────────────────────────
export interface AppSettings extends AppearancePreferences {
  // General
  theme: 'dark' | 'light' | 'system';
  userName: string;
  customInstructions: string;
  fontSize: 'compact' | 'default' | 'comfortable';
  workMode: 'specialist' | 'everyday';
  openDestination: 'eterx' | 'workspace' | 'last';
  scratchRetentionDays: number;
  terminalShell: 'auto' | 'powershell' | 'cmd' | 'git-bash' | 'wsl' | 'zsh' | 'bash' | 'fish' | 'sh';
  selfImprovementEnabled: boolean;
  promptEnterBehavior: PromptEnterBehavior;
  followUpBehavior: 'queue' | 'steer';
  showThinkingInContainer: boolean;
  codeReviewMode: 'inline' | 'detached';
  defaultProjectlessChat: boolean;
  completionNotifications: 'always' | 'important' | 'never';
  reduceMotion: 'system' | 'on' | 'off';
  pointerCursors: boolean;
  diffMarkers: 'color' | 'symbols';
  animationsEnabled: boolean;
  soundEnabled: boolean;
  autoSave: boolean;
  language: string;

  // Agent
  agentMode: MainAgentMode;
  criticEnabled: boolean;
  autoSubAgents: boolean;
  autoOpenWorkPanelOnSubAgentSpawn: boolean;
  maxSubAgents: number;
  memoryHydration: boolean;
  synapseGraphEnabled: boolean;
  groundingSearch: boolean;
  streamResponses: boolean;
  maxRetries: number;
  alwaysFullAccess: boolean;
  shellIntegration: boolean;
  autoOpenEditedFiles: boolean;
  contextCompactionEnabled: boolean;
  contextCompactionModelSelection: string;
  contextCompactionInstructions: string;
  contextWindowSizeSelection: string;
  contextWindowSizeSelectionTouched: boolean;

  // Advanced
  debugMode: boolean;
  telemetry: boolean;
  experimentalFeatures: boolean;
  keyboardShortcuts: boolean;
  hooksEnabled: boolean;
  gitIntegration: boolean;
  gitWorkspaceEnabled: boolean;
  gitAutoDetect: boolean;
  gitBranchPrefix: string;
  gitConfirmPush: boolean;
  gitMergeMethod: 'merge' | 'squash';
  showPrStatus: boolean;
  isolatedEnvironments: boolean;
  worktreesEnabled: boolean;
  browserAccess: boolean;
  computerUse: boolean;
  computerControl: ComputerControl;
  showTokenCount: boolean;
  archiveRetention: '30' | '90' | 'forever';

  // Local microphone dictation
  dictationModel: string;
  dictationLanguage: string;
  microphoneDeviceId: string;
  audioOutputDeviceId: string;

  // Live Convo
  liveConvoEnabled: boolean;
  liveConvoProvider: string;
  liveConvoModel: string;
  liveConvoVoice: string;
  liveConvoLatencyMode: 'ultra-low' | 'balanced' | 'high-quality';
  liveConvoAudioInput: boolean;
  liveConvoAudioOutput: boolean;
  liveAudioCues: boolean;
  liveConvoAgentId: string;
  liveConvoSystemInstruction: string;
}

const DEFAULT_SETTINGS: AppSettings = {
  ...DEFAULT_APPEARANCE,
  theme: 'dark',
  userName: 'Developer',
  customInstructions: '',
  fontSize: 'default',
  workMode: 'everyday',
  openDestination: 'eterx',
  scratchRetentionDays: DEFAULT_SCRATCH_RETENTION_DAYS,
  terminalShell: 'auto',
  selfImprovementEnabled: true,
  promptEnterBehavior: DEFAULT_PROMPT_ENTER_BEHAVIOR,
  followUpBehavior: 'steer',
  showThinkingInContainer: true,
  codeReviewMode: 'inline',
  defaultProjectlessChat: false,
  completionNotifications: 'always',
  reduceMotion: 'system',
  pointerCursors: false,
  diffMarkers: 'color',
  animationsEnabled: true,
  soundEnabled: false,
  autoSave: true,
  language: 'en',
  agentMode: 'think',
  criticEnabled: true,
  autoSubAgents: true,
  autoOpenWorkPanelOnSubAgentSpawn: true,
  maxSubAgents: 5,
  memoryHydration: true,
  synapseGraphEnabled: false,
  groundingSearch: true,
  streamResponses: true,
  maxRetries: 0,
  alwaysFullAccess: false,
  shellIntegration: true,
  autoOpenEditedFiles: true,
  contextCompactionEnabled: true,
  contextCompactionModelSelection: AUTO_MODEL_SELECTION,
  contextCompactionInstructions: '',
  contextWindowSizeSelection: 'model_max',
  contextWindowSizeSelectionTouched: false,
  debugMode: false,
  telemetry: isDesktopTelemetryRenderer(),
  experimentalFeatures: false,
  keyboardShortcuts: true,
  hooksEnabled: false,
  ...DEFAULT_GIT_PREFERENCES,
  showPrStatus: false,
  isolatedEnvironments: true,
  worktreesEnabled: false,
  browserAccess: true,
  computerUse: false,
  computerControl: normalizeComputerControl(),
  showTokenCount: true,
  archiveRetention: '90',
  dictationModel: '',
  dictationLanguage: 'auto',
  microphoneDeviceId: 'default',
  audioOutputDeviceId: 'default',
  liveConvoEnabled: true,
  liveConvoProvider: 'agent-live-convo',
  liveConvoModel: 'auto',
  liveConvoVoice: 'auto',
  liveConvoLatencyMode: 'ultra-low',
  liveConvoAudioInput: true,
  liveConvoAudioOutput: true,
  liveAudioCues: true,
  liveConvoAgentId: '',
  liveConvoSystemInstruction: '',
};

const API_RETRY_OPTIONS = [
  { value: '0', label: 'None', description: 'Make one pass through the configured key pool.' },
  { value: '1', label: '1 retry', description: 'Allow one extra full pass through the key pool.' },
  { value: '2', label: '2 retries', description: 'Allow up to two extra full passes before failing.' },
  { value: '3', label: '3 retries', description: 'Allow up to three extra full passes before failing.' },
];

const compactTokenLabel = (tokens: number) => {
  if (!Number.isFinite(tokens) || tokens <= 0) return 'Not measured yet';
  if (tokens < 1_000) return Math.round(tokens).toLocaleString();
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  return `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1).replace(/\.0$/, '')}k`;
};

const normalizeAppSettings = (value: unknown): AppSettings => {
  const stored = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Partial<AppSettings>
    : {};
  const next = { ...DEFAULT_SETTINGS, ...stored, ...normalizeAppearancePreferences(stored) } as AppSettings;
  next.computerControl = normalizeComputerControl(stored.computerControl || { review: (stored as { autoReview?: boolean }).autoReview });
  next.promptEnterBehavior = normalizePromptEnterBehavior(stored);
  next.telemetry = resolveTelemetryEnabled(stored.telemetry, DEFAULT_SETTINGS.telemetry);
  Object.assign(next, normalizeGitPreferences(stored));
  next.dictationModel = typeof stored.dictationModel === 'string' && stored.dictationModel.trim()
    ? stored.dictationModel : DEFAULT_SETTINGS.dictationModel;
  next.dictationLanguage = typeof stored.dictationLanguage === 'string' && /^(auto|[a-z]{2,3})$/.test(stored.dictationLanguage)
    ? stored.dictationLanguage : 'auto';
  next.microphoneDeviceId = typeof stored.microphoneDeviceId === 'string' && stored.microphoneDeviceId.trim()
    ? stored.microphoneDeviceId : 'default';
  next.audioOutputDeviceId = typeof stored.audioOutputDeviceId === 'string' && stored.audioOutputDeviceId.trim()
    ? stored.audioOutputDeviceId : 'default';
  next.scratchRetentionDays = normalizeScratchRetention(stored.scratchRetentionDays);
  next.theme = stored.theme === 'dark' || stored.theme === 'system' || stored.theme === 'light'
    ? stored.theme
    : DEFAULT_SETTINGS.theme;
  // Steer is the safe default for an active run. Preserve Queue only when it
  // was explicitly selected; old/invalid preference values must not leave the
  // segmented control with no selected option.
  next.followUpBehavior = stored.followUpBehavior === 'queue' ? 'queue' : 'steer';
  const configuredRetries = Number(stored.maxRetries);
  next.maxRetries = Number.isFinite(configuredRetries)
    ? Math.max(0, Math.min(3, Math.floor(configuredRetries)))
    : DEFAULT_SETTINGS.maxRetries;
  next.selfImprovementEnabled = stored.selfImprovementEnabled !== false;
  next.autoOpenWorkPanelOnSubAgentSpawn = stored.autoOpenWorkPanelOnSubAgentSpawn !== false;
  next.alwaysFullAccess = stored.alwaysFullAccess === true;
  next.showTokenCount = stored.showTokenCount !== false;
  next.showThinkingInContainer = stored.showThinkingInContainer !== false;
  next.contextWindowSizeSelection = resolveSavedContextBudget(stored);
  next.contextWindowSizeSelectionTouched = next.contextWindowSizeSelection !== 'model_max';
  return next;
};

const getTerminalShellOptions = (platform: 'unknown' | 'windows' | 'mac' | 'linux', availableShells: string[] = []) => {
  const filterAvailable = (options: Array<{ value: string; label: string }>) => {
    if (!availableShells.length) return options.filter(option => option.value === 'auto');
    return options.filter(option => option.value === 'auto' || availableShells.includes(option.value));
  };
  if (platform === 'mac') {
    return filterAvailable([
      { value: 'auto', label: 'Smart (auto-detect)' },
      { value: 'zsh', label: 'Z shell (zsh)' },
      { value: 'bash', label: 'Bash' },
      { value: 'fish', label: 'Fish' },
      { value: 'sh', label: 'POSIX shell (sh)' },
      { value: 'powershell', label: 'PowerShell (pwsh)' },
    ]);
  }
  if (platform === 'linux') {
    return filterAvailable([
      { value: 'auto', label: 'Smart (auto-detect)' },
      { value: 'bash', label: 'Bash' },
      { value: 'zsh', label: 'Z shell (zsh)' },
      { value: 'fish', label: 'Fish' },
      { value: 'sh', label: 'POSIX shell (sh)' },
      { value: 'powershell', label: 'PowerShell (pwsh)' },
    ]);
  }
  if (platform === 'windows') return filterAvailable([
    { value: 'auto', label: 'Smart (auto-detect)' },
    { value: 'powershell', label: 'PowerShell' },
    { value: 'cmd', label: 'Command Prompt' },
    { value: 'git-bash', label: 'Git Bash' },
    { value: 'wsl', label: 'WSL' },
  ]);
  return [{ value: 'auto', label: 'Smart (auto-detect)' }];
};

type Tab = SettingsSearchTab | 'shortcuts' | 'hooks' | 'worktrees' | 'archives';

const SETTINGS_TABS: readonly SettingsSearchTabInfo[] = [
  { id: 'general', label: 'General', icon: SlidersHorizontal },
  { id: 'profile', label: 'Profile', icon: CircleUserRound },
  { id: 'voice', label: 'Voice', icon: Mic },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'import', label: 'Import', icon: ArrowDownToLine },
  { id: 'configuration', label: 'Configuration', icon: ShieldCheck },
  { id: 'personalization', label: 'Personalization', icon: Wand2 },
  { id: 'tokens', label: 'Tokens', icon: Coins },
  { id: 'context', label: 'Context', icon: BookText },
  { id: 'subscription', label: 'Subscription', icon: BadgeCheck },
  { id: 'api', label: 'API', icon: Key },
  { id: 'live-convo', label: 'Live Convo', icon: AudioLines },
  { id: 'git', label: 'Git', icon: Cable },
  { id: 'environments', label: 'Environments', icon: SquareTerminal },
  { id: 'connections', label: 'Connections', icon: Link2 },
  { id: 'browser', label: 'External service', icon: Globe },
  { id: 'computer', label: 'Computer use', icon: LaptopMinimal },
  { id: 'updates', label: 'Updates', icon: RefreshCw },
  { id: 'remote', label: 'Remote', icon: MonitorSmartphone },
  { id: 'machines', label: 'Machines', icon: Server },
];

const SETTINGS_NAV_GROUPS: ReadonlyArray<{ label?: string; tabIds: readonly Tab[] }> = [
  { tabIds: ['general', 'appearance', 'personalization', 'profile', 'voice'] },
  { label: 'Agents', tabIds: ['configuration', 'context', 'live-convo', 'computer'] },
  { label: 'Models & billing', tabIds: ['subscription', 'api', 'tokens'] },
  { label: 'Code & integrations', tabIds: ['git', 'connections', 'browser', 'import'] },
  { label: 'System', tabIds: ['machines', 'remote', 'environments', 'updates'] },
];

const SettingsSearchTargetContext = React.createContext<string | null>(null);

type LegacyTab = 'agent' | 'advanced' | 'account' | 'models';

type ApiProviderStatus = {
  provider: string;
  accepted: boolean;
  count: number;
  reason?: string;
};

type ModelOverrides = Record<string, string>;

type RuntimeSettingsSnapshot = {
  apiKeys: Record<string, string>;
  liveApiKeys?: Record<string, string>;
  modelApiKeys: Record<string, string>;
  modelOverrides: ModelOverrides;
  baseURLs?: Record<string, string>;
  modelEntries: ModelSelectorEntry[];
  selectionKeys?: string[];
  search?: SearchSettings;
  image?: ImageSettings;
};

const splitApiKeyPool = (value: string | undefined) =>
  String(value || '')
    .split(/[\n,]/)
    .map(key => key.trim())
    .filter(Boolean);

const serializeApiKeyPool = (keys: string[]) =>
  keys.map(key => key.trim()).filter(Boolean).join('\n');

const markContextBudgetEdit = (chatId?: string) => {
  let revisions: any = {};
  try { revisions = JSON.parse(appStorage.getItem(CONTEXT_BUDGET_REVISIONS_KEY) || '{}'); } catch { }
  const now = Math.max(Date.now(), Number(revisions.global || 0) + 1, Number(revisions.chats?.[chatId || ''] || 0) + 1);
  appStorage.setItem(CONTEXT_BUDGET_REVISIONS_KEY, JSON.stringify(chatId
    ? { ...revisions, chats: { ...revisions.chats, [chatId]: now } }
    : { ...revisions, global: now }));
};

const composeRuntimeApiKeys = (
  apiKeys: Record<string, string>,
  modelApiKeys: Record<string, string>,
  modelEntries: ModelSelectorEntry[],
  selectionKeys: string[] = [],
) => composeApiKeysForSelections(
  apiKeys,
  modelApiKeys,
  modelEntries,
  [
    AUTO_MODEL_SELECTION,
    ...modelEntries.map(entry => modelEntryKey(entry.provider, entry.modelId)),
    ...selectionKeys,
  ],
);

const maskApiKey = (key: string) => {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 12) return '•'.repeat(Math.max(8, trimmed.length));
  return `${trimmed.slice(0, 6)}${'•'.repeat(12)}${trimmed.slice(-4)}`;
};

const providerKeyLooksValid = (provider: string, key: string) => {
  const value = key.trim();
  if (!value) return false;
  if (provider === 'gemini') return value.startsWith('AIza') && value.length > 20;
  if (provider === 'openai') return value.length >= 20 && (value.startsWith('sk-') || value.startsWith('sess-'));
  if (provider === 'anthropic') return value.length >= 20 && value.startsWith('sk-ant-');
  if (provider === 'openrouter') return value.length >= 20 && (value.startsWith('sk-or-') || value.startsWith('sk-'));
  if (provider === 'groq') return value.length >= 20;
  if (provider === 'mistral') return value.length >= 16;
  if (provider === 'tavily') return value.length >= 12;
  if (provider === 'github') return value.length >= 20;
  if (['ollama', 'lmstudio', 'vllm', 'llamacpp'].includes(provider)) return value.length >= 1;
  return value.length >= 12;
};


const PROVIDER_LABEL: Record<string, string> = {
  gemini: 'Google Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  grok: 'xAI Grok',
  deepseek: 'DeepSeek',
  mistral: 'Mistral',
  groq: 'Groq',
  cerebras: 'Cerebras',
  sambanova: 'SambaNova',
  together: 'Together AI',
  fireworks: 'Fireworks AI',
  openrouter: 'OpenRouter',
  perplexity: 'Perplexity',
  cohere: 'Cohere',
  deepinfra: 'DeepInfra',
  replicate: 'Replicate',
  novita: 'Novita',
  huggingface: 'Hugging Face',
  elevenlabs: 'ElevenLabs',
  deepgram: 'Deepgram',
  hume: 'Hume AI',
  cartesia: 'Cartesia',
  playht: 'PlayHT',
  ollama: 'Ollama (local)',
  lmstudio: 'LM Studio',
  vllm: 'vLLM',
  llamacpp: 'llama.cpp',
  cloudflare: 'Cloudflare Workers AI',
  nvidia: 'NVIDIA NIM',
  qwen: 'Qwen (DashScope)',
  mimo: 'Xiaomi MiMo',
  tokenhub: 'Tencent TokenHub',
  zai: 'Z.AI (GLM)',
  kimi: 'Kimi (Moonshot)',
  stepfun: 'StepFun',
  minimax: 'MiniMax',
  ollamacloud: 'Ollama Cloud',
  arcee: 'Arcee',
  gmi: 'GMI Cloud',
  kilo: 'Kilo',
  opencode: 'OpenCode',
  upstage: 'Upstage',
  custom: 'Custom endpoint',
};

export interface SettingsPanelProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: Tab | LegacyTab;
  initialSubscriptionProvider?: SubscriptionProvider;
  onTabChange?: (tab: Tab) => void;
  workspaceSources?: readonly WorkspaceSource[];
  workspaceScope?: ChatScope;
  standalone?: boolean;
}

type ContextChatSummary = {
  id: string;
  title: string;
  updatedAt: number;
  usedTokens: number;
  reportedWindow: number;
  modelMaximum: number;
  provider: string;
  modelId: string;
};

const formatTokenMetric = (tokens: number) => {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return Math.round(tokens).toLocaleString();
};

const sentenceCaseLabel = (value: string) => {
  const text = String(value || '').trim();
  return text ? `${text.charAt(0).toUpperCase()}${text.slice(1).toLowerCase()}` : '';
};

const applyUiDensity = (fontSize: AppSettings['fontSize']) => {
  if (typeof document === 'undefined') return;
  const values = fontSize === 'compact'
    ? { size: '13px', lineHeight: '1.38' }
    : fontSize === 'comfortable'
      ? { size: '15px', lineHeight: '1.52' }
      : { size: '14px', lineHeight: '1.45' };
  document.documentElement.style.setProperty('--eterx-ui-font-size', values.size);
  document.documentElement.style.setProperty('--eterx-ui-line-height', values.lineHeight);
};

type TokenUsageStatus = 'loading' | 'ready' | 'error' | 'refresh-error';

type TokenChatSummary = {
  id: string;
  title: string;
  updatedAt: number;
  totalTokens: number;
  promptTokens: number;
  cachedTokens: number;
  uncachedPromptTokens: number;
  outputTokens: number;
  recentRunUsage: number;
  model: string;
  actions: Array<{
    id: string;
    label: string;
    kind: string;
    tokens: number;
    promptTokens: number;
    cachedTokens: number;
    uncachedPromptTokens: number;
    outputTokens: number;
    model: string;
    timestamp: number;
  }>;
};

type StoredTokenMetrics = {
  processedTokens: number;
  promptTokens: number;
  cachedTokens: number;
  uncachedPromptTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  toolUsePromptTokens: number;
};

const EMPTY_STORED_TOKEN_METRICS: StoredTokenMetrics = {
  processedTokens: 0,
  promptTokens: 0,
  cachedTokens: 0,
  uncachedPromptTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  toolUsePromptTokens: 0,
};

const tokenMetricsForStoredLog = (log: any): StoredTokenMetrics => {
  if (log?.type !== 'model_usage') return EMPTY_STORED_TOKEN_METRICS;
  const usage = readModelUsage(log);
  return { ...usage, uncachedPromptTokens: Math.max(0, usage.cacheMeasuredInputTokens - usage.cachedTokens) };
};
const tokenCountForStoredLog = (log: any): number =>
  tokenMetricsForStoredLog(log).processedTokens;

const sumStoredTokenMetrics = (logs: any[]): StoredTokenMetrics =>
  logs.reduce((totals, log) => {
    const metrics = tokenMetricsForStoredLog(log);
    totals.processedTokens += metrics.processedTokens;
    totals.promptTokens += metrics.promptTokens;
    totals.cachedTokens += metrics.cachedTokens;
    totals.uncachedPromptTokens += metrics.uncachedPromptTokens;
    totals.outputTokens += metrics.outputTokens;
    totals.reasoningTokens += metrics.reasoningTokens;
    totals.toolUsePromptTokens += metrics.toolUsePromptTokens;
    return totals;
  }, { ...EMPTY_STORED_TOKEN_METRICS });

const normalizeSettingsTab = (tab: any): Tab => {
  const validTabs: Tab[] = [
    'import',
    'general',
    'profile',
    'voice',
    'appearance',
    'configuration',
    'personalization',
    'shortcuts',
    'tokens',
    'hooks',
    'context',
    'subscription',
    'api',
    'live-convo',
    'git',
    'environments',
    'connections',
    'worktrees',
    'browser',
    'computer',
    'updates',
    'remote',
    'machines',
    'archives'
  ];

  switch (tab) {
    case 'account':
      return 'profile';
    case 'agent':
      return 'configuration';
    case 'models':
    case 'api':
      return 'api';
    case 'live':
    case 'liveconvo':
    case 'live-convo':
      return 'live-convo';
    case 'advanced':
      return 'environments';
    default:
      return validTabs.includes(tab) ? tab : 'general';
  }
};

// ─── Custom Toggle ─────────────────────────────────────
const Toggle: React.FC<{ enabled: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string }> = ({ enabled, onChange, disabled, label }) => (
  <button
    type="button"
    role="switch"
    aria-checked={enabled}
    aria-label={label ?? (enabled ? 'Enabled' : 'Disabled')}
    disabled={disabled}
    onClick={() => !disabled && onChange(!enabled)}
    className={settingsPanelStyles.toggle}
  >
    <span aria-hidden="true" className={settingsPanelStyles.toggleThumb} />
  </button>
);

// ─── Slider ────────────────────────────────────────────
// ─── Setting Row ───────────────────────────────────────
const SettingRow: React.FC<{
  icon: React.ReactNode;
  title: string;
  description: string;
  children: React.ReactNode;
  danger?: boolean;
}> = ({ icon, title, description, children, danger }) => (
  <div data-danger={danger || undefined} data-settings-search-target={title} tabIndex={-1} className="eterx-setting-row mb-2 flex items-center justify-between gap-4">
    <div className="flex min-w-0 flex-1 items-start gap-3">
      <div aria-hidden="true" className={`mt-0.5 hidden shrink-0 sm:flex ${settingsPanelStyles.rowIcon}`}>
        {icon}
      </div>
      <div className="min-w-0">
        <div className="eterx-setting-label">{title}</div>
        <div className="eterx-setting-description">{description}</div>
      </div>
    </div>
    <div className="shrink-0">{children}</div>
  </div>
);

// ─── Section Header ────────────────────────────────────
const InfoHint: React.FC<{ text: string; className?: string }> = ({ text, className = '' }) => (
  <span className={`group/info relative inline-flex shrink-0 items-center ${className}`}>
    <button
      type="button"
      aria-label={text}
      className={`${settingsPanelStyles.infoBadge} focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-[color-mix(in_srgb,var(--settings-text)_28%,transparent)]`}
    >
      <Info className="h-3 w-3" strokeWidth={2.2} aria-hidden="true" />
    </button>
    <span
      role="tooltip"
      data-settings-floating="true"
      className={`${settingsPanelStyles.infoTooltip} pointer-events-none absolute left-0 top-[calc(100%+8px)] z-[80] w-[min(260px,calc(100vw-40px))] px-3 py-2 text-[11.5px] font-medium leading-5 opacity-0 transition-opacity duration-150 group-hover/info:opacity-100 group-focus-within/info:opacity-100`}
    >
      {text}
    </span>
  </span>
);

const SectionHeader: React.FC<{
  title: string;
  badge?: string;
  info?: string;
  tone?: 'success' | 'warning' | 'danger' | 'accent';
}> = ({ title, badge, info, tone }) => (
  <div data-settings-search-target={title} tabIndex={-1} className={settingsPanelStyles.sectionHeader}>
    <h3>{title}</h3>
    {info && <InfoHint text={info} />}
    {badge && (
      <span className={settingsPanelStyles.sectionBadge} data-tone={tone}>{sentenceCaseLabel(badge)}</span>
    )}
  </div>
);

const SettingsAdvanced: React.FC<{
  label?: string;
  targets?: readonly string[];
  defaultOpen?: boolean;
  children: React.ReactNode;
}> = ({ label = 'Advanced', targets = [], defaultOpen = false, children }) => {
  const searchTarget = React.useContext(SettingsSearchTargetContext);
  const matchedTarget = Boolean(searchTarget && targets.includes(searchTarget));
  const [open, setOpen] = useState(defaultOpen);
  const isOpen = open || matchedTarget;
  const panelId = React.useId();

  useEffect(() => {
    if (matchedTarget) setOpen(true);
  }, [matchedTarget]);

  return (
    <div className={settingsPanelStyles.advancedSection}>
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls={panelId}
        onClick={() => setOpen(current => !current)}
        className={settingsPanelStyles.advancedTrigger}
      >
        <ChevronRight className={settingsPanelStyles.advancedChevron} />
        <span>{label}</span>
      </button>
      {isOpen && (
        <div id={panelId} className={settingsPanelStyles.advancedBody}>
          {children}
        </div>
      )}
    </div>
  );
};

function SendPromptRadioRows({ value, onChange, describedBy }: {
  value: PromptEnterBehavior;
  onChange: (value: PromptEnterBehavior) => void;
  describedBy?: string;
}) {
  const name = React.useId();
  const options = [
    { value: 'send', label: 'Enter sends the prompt' },
    { value: 'newline', label: 'Enter adds a new line' },
  ] as const;

  return (
    <div data-settings-search-target="Send a prompt" tabIndex={-1} role="radiogroup" aria-label="Send a prompt" aria-describedby={describedBy} className={settingsPanelStyles.workModes}>
      {options.map(option => {
        const labelId = `${name}-${option.value}-label`;
        const descriptionId = `${name}-${option.value}-description`;
        return (
          <label key={option.value} className={`${settingsPanelStyles.modeOption} ${settingsPanelStyles.promptSendOption}`}>
            <span className="min-w-0 flex-1">
              <span id={labelId} className="eterx-setting-label block">{option.label}</span>
              <span id={descriptionId} className="eterx-setting-description block">
                {option.value === 'send' ? (
                  <>Press <span className={settingsPanelStyles.promptInlineHint}>
                    <kbd className={settingsPanelStyles.promptKey}>Shift</kbd> + <kbd className={settingsPanelStyles.promptKey}>Enter</kbd>
                  </span> to add a new line.</>
                ) : (
                  <>Click <span className={settingsPanelStyles.promptInlineHint}>
                    <span aria-hidden="true" className={settingsPanelStyles.promptSendIcon}><PremiumSend /></span>Send
                  </span> when your prompt is ready.</>
                )}
              </span>
            </span>
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
              aria-labelledby={labelId}
              aria-describedby={descriptionId}
              className={settingsPanelStyles.promptSendRadio}
            />
          </label>
        );
      })}
    </div>
  );
}

// ─── API Key Row ───────────────────────────────────────
const SettingsStack: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="eterx-settings-stack">
    {children}
  </div>
);

const SettingsStackRow: React.FC<{
  title: string;
  searchTarget?: string;
  description?: string;
  children?: React.ReactNode;
  tall?: boolean;
  info?: string;
  onReset?: () => void;
  resetLabel?: string;
}> = ({ title, searchTarget = title, description, children, tall, info, onReset, resetLabel }) => (
  <div data-settings-search-target={searchTarget} tabIndex={-1} className={`eterx-settings-stack-row flex ${tall ? 'flex-col items-start gap-3' : 'flex-wrap items-center justify-between gap-x-5 gap-y-2.5'}`}>
    <div className={`min-w-0 ${tall ? 'w-full' : 'flex-[1_1_12rem]'}`}>
      <div className="eterx-setting-label flex items-center gap-1.5">
        <span>{title}</span>
        {onReset && (
          <button
            type="button"
            onClick={onReset}
            aria-label={resetLabel || `Reset ${title} to default`}
            title={resetLabel || `Reset ${title} to default`}
            className={settingsPanelStyles.resetRowButton}
          >
            <RotateCcw size={12.5} strokeWidth={2} aria-hidden="true" />
          </button>
        )}
        {info && <InfoHint text={info} />}
      </div>
      {description && <div className="eterx-setting-description">{description}</div>}
    </div>
    {children && <div className={`flex min-w-0 max-w-full flex-wrap ${tall ? 'w-full' : 'ml-auto shrink-0'} items-center justify-end gap-2 [&>*]:max-w-full`}>{children}</div>}
  </div>
);

const SelectControl: React.FC<{
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string; description?: string }>;
  width?: string;
  openUp?: boolean;
  ariaLabel?: string;
}> = ({ value, onChange, options, width = 'w-[196px] max-w-full', openUp = false, ariaLabel }) => (
  <div className={`relative ${width} shrink-0`}>
    <ModernSelect value={value} onChange={onChange} options={options} openUp={openUp} ariaLabel={ariaLabel} />
  </div>
);

const SegmentedControl = <T extends string,>({
  value,
  onChange,
  options,
}: {
  value: T;
  onChange: (value: T) => void;
  options: Array<{ value: T; label: string }>;
}) => (
  <div className={settingsPanelStyles.segmentedControl}>
    {options.map(option => (
      <button
        key={option.value}
        type="button"
        onClick={() => onChange(option.value)}
        aria-pressed={value === option.value}
        className={settingsPanelStyles.segment}
      >
        {option.label}
      </button>
    ))}
  </div>
);

const ThemeWorkspacePreview: React.FC<{
  theme: 'light' | 'dark';
  split?: boolean;
}> = ({ theme, split = false }) => (
  <span className={`${themePreviewStyles.workspace} ${themePreviewStyles[theme]}${split ? ` ${themePreviewStyles.split}` : ''}`}>
    <span className={themePreviewStyles.sidebar}>
      <span className={themePreviewStyles.brand}>
        <span className={themePreviewStyles.mark}><Sparkle className={themePreviewStyles.icon} /></span>
        <span className={themePreviewStyles.bar} />
      </span>
      <span className={themePreviewStyles.newChat}>
        <Plus className={themePreviewStyles.icon} />
        <span className={themePreviewStyles.bar} />
      </span>
      <span className={themePreviewStyles.recentChats}>
        <span className={themePreviewStyles.activeChat}><span className={themePreviewStyles.bar} /></span>
        <span className={themePreviewStyles.bar} />
        <span className={themePreviewStyles.bar} />
      </span>
    </span>
    <span className={themePreviewStyles.main}>
      <span className={themePreviewStyles.toolbar}>
        <span className={themePreviewStyles.model}><span className={themePreviewStyles.bar} /></span>
        <PanelRight className={themePreviewStyles.icon} />
      </span>
      <span className={themePreviewStyles.conversation}>
        <span className={themePreviewStyles.prompt}>
          <span className={themePreviewStyles.bar} />
          <span className={themePreviewStyles.bar} />
        </span>
        <span className={themePreviewStyles.reply}>
          <span className={themePreviewStyles.mark}><Sparkle className={themePreviewStyles.icon} /></span>
          <span className={themePreviewStyles.replyLines}>
            <span className={themePreviewStyles.bar} />
            <span className={themePreviewStyles.bar} />
            <span className={themePreviewStyles.bar} />
          </span>
        </span>
      </span>
      <span className={themePreviewStyles.composer}>
        <span className={themePreviewStyles.bar} />
        <span className={themePreviewStyles.send}><ArrowUp className={themePreviewStyles.icon} /></span>
      </span>
    </span>
  </span>
);

const ThemePreviewSelector: React.FC<{
  value: AppSettings['theme'];
  onChange: (value: AppSettings['theme']) => void;
}> = ({ value, onChange }) => {
  const options = [
    { value: 'system', label: 'System', icon: LaptopMinimal },
    { value: 'light', label: 'Light', icon: Sun },
    { value: 'dark', label: 'Dark', icon: Moon },
  ] as const;

  return (
    <div className={themePreviewStyles.selector} role="group" aria-label="Theme">
      <div className={themePreviewStyles.options}>
        {options.map(({ value: theme, label, icon: Icon }) => {
          const selected = value === theme;
          return (
            <button
              key={theme}
              type="button"
              aria-pressed={selected}
              aria-label={`Use ${label.toLowerCase()} theme`}
              onClick={() => onChange(theme)}
              className={themePreviewStyles.option}
            >
              <span className={themePreviewStyles.thumbnail} aria-hidden="true">
                <ThemeWorkspacePreview theme={theme === 'dark' ? 'dark' : 'light'} />
                {theme === 'system' && <ThemeWorkspacePreview theme="dark" split />}
              </span>
              <span className={themePreviewStyles.label}>
                <span className={themePreviewStyles.labelText}>
                  <Icon size={14} strokeWidth={1.8} aria-hidden="true" />
                  {label}
                </span>
                {selected && (
                  <span className={themePreviewStyles.selectionMark} aria-hidden="true">
                    <Check />
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

const SoftButton: React.FC<{ children: React.ReactNode; onClick?: () => void; disabled?: boolean }> = ({ children, onClick, disabled = false }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className={settingsPanelStyles.softButton}
  >
    {children}
  </button>
);

const ApiKeyPoolEditor: React.FC<{
  provider: string;
  providerLabel: string;
  value: string;
  sync?: ApiProviderStatus;
  onChange: (value: string) => void;
  minRows?: number;
  maxRows?: number;
  scopeControl?: React.ReactNode;
  showTest?: boolean;
  testEndpoint?: string;
  testBaseURL?: string;
  testBody?: (key: string) => Record<string, unknown>;
  testProvider?: string;
  testModel?: string;
  testDisabled?: boolean;
}> = ({ provider, providerLabel, value, sync, onChange, minRows = 1, maxRows, scopeControl, showTest = true, testEndpoint, testBaseURL, testBody, testProvider, testModel, testDisabled }) => {
  const buildRows = useCallback((rawValue: string) => {
    const parsed = splitApiKeyPool(rawValue).slice(0, maxRows || Number.POSITIVE_INFINITY);
    const rowCount = Math.max(minRows, parsed.length || 1);
    return Array.from({ length: rowCount }, (_, index) => parsed[index] || '');
  }, [maxRows, minRows]);

  const [rows, setRows] = useState<string[]>(() => {
    const parsed = splitApiKeyPool(value).slice(0, maxRows || Number.POSITIVE_INFINITY);
    const rowCount = Math.max(minRows, parsed.length || 1);
    return Array.from({ length: rowCount }, (_, index) => parsed[index] || '');
  });
  const [visibleRows, setVisibleRows] = useState<Record<number, boolean>>({});
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [testingStatus, setTestingStatus] = useState<Record<number, 'idle' | 'testing' | 'success' | 'partial' | 'failed'>>({});
  const keyRowsRevision = useRef(0);
  const acknowledgedKeyPool = useRef(serializeApiKeyPool(splitApiKeyPool(value)));

  useEffect(() => {
    const normalizedValue = serializeApiKeyPool(splitApiKeyPool(value));
    if (normalizedValue !== acknowledgedKeyPool.current) {
      // A preference reload or another window can replace the keys too.
      // Results for the previous keys must not label the new pool as tested.
      keyRowsRevision.current += 1;
      setTestingStatus({});
      setVisibleRows({});
      setCopiedIndex(null);
    }
    acknowledgedKeyPool.current = normalizedValue;
    // Keep the focused draft/explicit empty row when the parent acknowledges
    // our own edit. Rebuilding on each keystroke shifted and collapsed rows.
    setRows(previous => serializeApiKeyPool(previous) === serializeApiKeyPool(splitApiKeyPool(value))
      ? previous : buildRows(value));
  }, [buildRows, provider, value]);

  useEffect(() => {
    keyRowsRevision.current += 1;
    setVisibleRows({});
    setCopiedIndex(null);
    setDraggedIndex(null);
    setTestingStatus({});
  }, [provider, testEndpoint, testBaseURL, testModel, testProvider]);

  const commitRows = useCallback((nextRows: string[]) => {
    const serialized = serializeApiKeyPool(nextRows);
    acknowledgedKeyPool.current = serialized;
    onChange(serialized);
  }, [onChange]);

  const testKeyConnection = async (index: number, key: string) => {
    if (!key.trim()) return;
    const revision = keyRowsRevision.current;
    setTestingStatus(prev => ({ ...prev, [index]: 'testing' }));
    try {
      const res = await requestJson(testEndpoint || '/api/settings/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(testEndpoint
            ? (testBody ? testBody(key.trim()) : { provider, key: key.trim(), baseURL: testBaseURL || '', model: testModel })
            : { apiKeys: { [provider]: key.trim() }, providers: [provider], replaceRuntimeKeys: true, ...(testBaseURL ? { baseURLs: { [provider]: testBaseURL } } : {}) })
        }),
      });
      const data = await res.json();
      if (revision !== keyRowsRevision.current) return;
      if (res.ok && data?.ok && (testEndpoint
        ? data?.connected !== false && (data?.provider === provider || data?.provider === testProvider)
        : data?.providers?.[provider]?.connected)) {
        const verification = data?.result?.verification;
        setTestingStatus(prev => ({ ...prev, [index]: verification === 'catalog' || verification === 'endpoint' ? 'partial' : 'success' }));
      } else {
        setTestingStatus(prev => ({ ...prev, [index]: 'failed' }));
      }
    } catch {
      if (revision === keyRowsRevision.current) setTestingStatus(prev => ({ ...prev, [index]: 'failed' }));
    }
  };

  const updateRow = (index: number, rawValue: string) => {
    keyRowsRevision.current += 1;
    // Every in-flight test belongs to the old row layout. Pasting can insert
    // several rows, so invalidate all statuses as well as their responses.
    setTestingStatus({});
    setCopiedIndex(null);
    const pastedKeys = splitApiKeyPool(rawValue);
    const next = [...rows];
    if (pastedKeys.length > 1) next.splice(index, 1, ...pastedKeys);
    else next[index] = rawValue;
    const bounded = next.slice(0, maxRows || Number.POSITIVE_INFINITY);
    setRows(bounded.length ? bounded : buildRows(''));
    commitRows(bounded);
  };

  const addRow = () => {
    if (maxRows && rows.length >= maxRows) return;
    setRows(prev => [...prev, '']);
  };

  const moveRow = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
    if (fromIndex >= rows.length || toIndex >= rows.length) return;
    keyRowsRevision.current += 1;
    const next = [...rows];
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);
    setRows(next);
    setVisibleRows({});
    setTestingStatus({});
    setCopiedIndex(null);
    commitRows(next);
  };

  const removeRow = (index: number) => {
    keyRowsRevision.current += 1;
    const next = rows.filter((_, rowIndex) => rowIndex !== index);
    const safeNext = next.length >= minRows ? next : [...next, ...Array.from({ length: minRows - next.length }, () => '')];
    setRows(safeNext);
    setVisibleRows({});
    setTestingStatus({});
    setCopiedIndex(null);
    commitRows(safeNext);
  };

  const clearPool = () => {
    keyRowsRevision.current += 1;
    setRows(buildRows(''));
    setVisibleRows({});
    setTestingStatus({});
    setCopiedIndex(null);
    commitRows([]);
  };

  const copyRow = async (index: number, key: string) => {
    if (!key.trim()) return;
    const revision = keyRowsRevision.current;
    try {
      const didCopy = await safeCopyTextToClipboard(key.trim());
      if (!didCopy || revision !== keyRowsRevision.current) return;
      setCopiedIndex(index);
      window.setTimeout(() => setCopiedIndex(null), 900);
    } catch {
      setCopiedIndex(null);
    }
  };

  const handleKeyPaste = async (event: React.ClipboardEvent<HTMLInputElement>, index: number) => {
    const revision = keyRowsRevision.current;
    // Apply paste through the controlled value. This avoids a macOS Electron
    // renderer dropping the native paste event while keeping selection
    // replacement behavior for a single key and pool expansion for multiline
    // or comma-separated values.
    const target = event.currentTarget;
    const currentValue = target.value || rows[index] || '';
    const start = Math.max(0, Math.min(target.selectionStart ?? currentValue.length, currentValue.length));
    const end = Math.max(start, Math.min(target.selectionEnd ?? start, currentValue.length));
    const eventValue = event.clipboardData.getData('text/plain') || event.clipboardData.getData('text');

    // Cancel before awaiting the native fallback so the renderer cannot also
    // apply the browser's default paste after this controlled update.
    event.preventDefault();
    const pastedValue = eventValue || await safeReadTextFromClipboard();
    if (!pastedValue || revision !== keyRowsRevision.current) return;

    const pastedKeys = splitApiKeyPool(pastedValue);
    if (pastedKeys.length > 1) {
      updateRow(index, pastedValue);
      return;
    }
    updateRow(index, `${currentValue.slice(0, start)}${pastedValue}${currentValue.slice(end)}`);
  };

  const cleanRows = rows.map(row => row.trim());
  const configuredCount = splitApiKeyPool(value).length;
  const acceptedCount = sync?.accepted ? sync.count : 0;
  const invalidCount = Math.max(0, configuredCount - acceptedCount);
  const hasScroll = rows.length > 3;

  return (
    <div className="w-full space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--settings-border)] bg-[var(--settings-control)] px-3.5 py-2.5">
        <div className="min-w-0 flex-[1_1_10rem]">
          <div className="text-[12.5px] font-semibold text-[var(--settings-text)]">
            <span className="truncate">{providerLabel} pool</span>
          </div>
          <div className="mt-0.5 text-[11.5px] text-[var(--settings-muted)]">
            Drag rows to set priority. Valid keys sync to the local gateway in real time.
          </div>
        </div>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {scopeControl}
          <span className="rounded-full border border-[var(--settings-border)] bg-[var(--settings-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--settings-muted)]">
            {acceptedCount || configuredCount} active
          </span>
          {(!maxRows || rows.length < maxRows) && <button
              type="button"
              onClick={addRow}
              className={settingsPanelStyles.softButton}
            >
              <Plus className="h-3.5 w-3.5" />
              Add
            </button>}
        </div>
      </div>

      <div className={`${hasScroll ? 'max-h-[360px] overflow-x-hidden overflow-y-auto pr-1 eterx-scrollbar' : ''} space-y-2`}>
        {rows.map((row, index) => {
          const keyValue = row.trim();
          const duplicate = Boolean(keyValue) && cleanRows.findIndex(key => key === keyValue) !== index;
          const valid = providerKeyLooksValid(provider, keyValue);
          const rowStatus = !keyValue
            ? 'Empty'
            : duplicate
              ? 'Duplicate'
              : valid
                ? 'Ready'
                : 'Check';
          const isVisible = visibleRows[index] === true;

          return (
            <div
              key={`${provider}-${index}`}
              onDragOver={(event) => {
                if (draggedIndex !== null) event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (draggedIndex !== null) moveRow(draggedIndex, index);
                setDraggedIndex(null);
              }}
              className={`rounded-xl border border-[var(--settings-border)] bg-[var(--settings-canvas)] p-3 transition-colors ${draggedIndex === index ? 'border-[var(--settings-border-strong)] bg-[var(--settings-surface-hover)]' : ''}`}
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    draggable
                    onDragStart={(event) => {
                      setDraggedIndex(index);
                      event.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragEnd={() => setDraggedIndex(null)}
                    className="grid h-6 w-6 cursor-grab place-items-center rounded-md text-[var(--settings-subtle)] transition-colors hover:bg-[var(--settings-surface-hover)] hover:text-[var(--settings-text)] active:cursor-grabbing"
                    title="Drag to reorder key priority"
                    aria-label={`Drag API key slot ${index + 1}`}
                  >
                    <GripVertical className="h-3.5 w-3.5" />
                  </button>
                  <span className="text-[11px] font-medium tracking-[0.04em] text-[var(--settings-muted)]">
                    Slot {String(index + 1).padStart(2, '0')}
                  </span>
                </div>
                <span className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                  rowStatus === 'Ready'
                    ? 'bg-[color-mix(in_srgb,var(--settings-success)_13%,transparent)] text-[var(--settings-success)]'
                    : rowStatus === 'Duplicate'
                      ? 'bg-[color-mix(in_srgb,var(--settings-danger)_13%,transparent)] text-[var(--settings-danger)]'
                      : rowStatus === 'Check'
                        ? 'bg-[color-mix(in_srgb,var(--settings-warning)_13%,transparent)] text-[var(--settings-warning)]'
                        : 'bg-[var(--settings-control)] text-[var(--settings-subtle)]'
                }`}>
                  {sentenceCaseLabel(rowStatus)}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={row}
                  onChange={(event) => updateRow(index, event.target.value)}
                  onPaste={(event) => { void handleKeyPaste(event, index); }}
                  data-eterx-paste-handler="controlled"
                  type={isVisible ? 'text' : 'password'}
                  spellCheck={false}
                  placeholder={index === 0 ? 'Paste provider API key' : 'Paste another key'}
                  aria-label={`${providerLabel} key slot ${index + 1}`}
                  className={`${settingsPanelStyles.field} h-[34px] min-w-0 flex-[1_1_8rem] rounded-lg px-3 text-[12px] font-mono transition-colors`}
                />
                <button
                  type="button"
                  onClick={() => setVisibleRows(prev => ({ ...prev, [index]: !prev[index] }))}
                  className="grid h-[34px] w-[34px] place-items-center rounded-lg border border-[var(--settings-border)] bg-[var(--settings-control)] text-[var(--settings-muted)] transition-colors hover:bg-[var(--settings-surface-hover)] hover:text-[var(--settings-text)]"
                  title={isVisible ? 'Hide key' : 'Show key'}
                  aria-label={isVisible ? `Hide key slot ${index + 1}` : `Show key slot ${index + 1}`}
                >
                  {isVisible ? <EyeOff className="h-3.5 w-3.5" aria-hidden="true" /> : <Eye className="h-3.5 w-3.5" aria-hidden="true" />}
                </button>
                {showTest && <button
                  type="button"
                  onClick={() => testKeyConnection(index, row)}
                  disabled={testDisabled || !keyValue || testingStatus[index] === 'testing'}
                  className={`inline-flex h-[34px] min-w-[64px] items-center justify-center gap-1 rounded-lg border px-2.5 text-[11.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                    testingStatus[index] === 'testing'
                      ? 'border-[var(--settings-border)] bg-[var(--settings-control)] text-[var(--settings-muted)]'
                      : testingStatus[index] === 'success'
                        ? 'border-[color-mix(in_srgb,var(--settings-success)_28%,transparent)] bg-[color-mix(in_srgb,var(--settings-success)_12%,transparent)] text-[var(--settings-success)]'
                        : testingStatus[index] === 'failed'
                          ? 'border-[color-mix(in_srgb,var(--settings-danger)_28%,transparent)] bg-[color-mix(in_srgb,var(--settings-danger)_12%,transparent)] text-[var(--settings-danger)]'
                          : 'border-[var(--settings-border)] bg-[var(--settings-control)] text-[var(--settings-muted)] hover:bg-[var(--settings-surface-hover)] hover:text-[var(--settings-text)]'
                  }`}
                  title={testingStatus[index] === 'partial' ? 'The read-only check passed. Key access is checked during generation.' : 'Test key connection'}
                >
                  {testingStatus[index] === 'testing' ? (
                    <Spinner className="h-3.5 w-3.5" />
                  ) : testingStatus[index] === 'success' ? (
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : testingStatus[index] === 'failed' ? (
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : testingStatus[index] === 'partial' ? (
                    <span>Read-only</span>
                  ) : (
                    <span>Test</span>
                  )}
                </button>}
                <button
                  type="button"
                  onClick={() => copyRow(index, row)}
                  disabled={!keyValue}
                  className="grid h-[34px] w-[34px] place-items-center rounded-lg border border-[var(--settings-border)] bg-[var(--settings-control)] text-[var(--settings-muted)] transition-colors hover:bg-[var(--settings-surface-hover)] hover:text-[var(--settings-text)] disabled:cursor-not-allowed disabled:opacity-35"
                  title="Copy key"
                  aria-label={`Copy key slot ${index + 1}`}
                >
                  {copiedIndex === index ? <Check className="h-3.5 w-3.5 text-[var(--settings-success)]" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                </button>
                <button
                  type="button"
                  onClick={() => removeRow(index)}
                  disabled={rows.length === 1 && !keyValue}
                  className="grid h-[34px] w-[34px] place-items-center rounded-lg border border-[var(--settings-border)] bg-[var(--settings-control)] text-[var(--settings-muted)] transition-colors hover:border-[color-mix(in_srgb,var(--settings-danger)_28%,transparent)] hover:bg-[color-mix(in_srgb,var(--settings-danger)_12%,transparent)] hover:text-[var(--settings-danger)] disabled:cursor-not-allowed disabled:opacity-35"
                  title="Remove key"
                  aria-label={`Remove key slot ${index + 1}`}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
              {keyValue && !isVisible && (
                <div className="mt-2 truncate px-1 text-[11px] font-mono text-[var(--settings-subtle)]">
                  {maskApiKey(keyValue)}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-3 text-[11.5px] text-[var(--settings-muted)]">
        <span>
          {invalidCount > 0 ? `${invalidCount} key${invalidCount === 1 ? '' : 's'} need review.` : 'Valid keys are synced into the local gateway only.'}
        </span>
        {configuredCount > 0 && (
          <button type="button" onClick={clearPool} className="text-[var(--settings-muted)] transition-colors hover:text-[var(--settings-danger)]">
            Clear pool
          </button>
        )}
      </div>
    </div>
  );
};

const ProviderMark: React.FC<{ provider: string; className?: string }> = ({ provider, className = '' }) => (
  <span className={`grid h-6 w-6 shrink-0 place-items-center rounded-md border border-[var(--settings-border)] bg-[var(--settings-control)] ${className}`}>
    <ProviderIconAsset provider={provider} className="h-4 w-4" />
  </span>
);

type RouteSettings<Provider extends string> = {
  provider: Provider;
  fallbackProviders: Provider[];
};

function providerRole<Provider extends string>(provider: Provider, settings: RouteSettings<Provider>) {
  if (provider === settings.provider) return 'Primary';
  const fallback = settings.fallbackProviders.indexOf(provider);
  return fallback < 0 ? 'Off' : `Fallback ${fallback + 1}`;
}

type MediaRouteSettings<Provider extends string> = RouteSettings<Provider> & {
  modelByProvider: Partial<Record<Provider, string>>;
  baseURLs: Partial<Record<Provider, string>>;
  apiKeys: Partial<Record<Provider, string[]>>;
};

type MediaProviderDetails = {
  label: string;
  description: string;
  authLabel: string;
  defaultBaseURL: string;
  defaultModel: string;
  models: Array<{ id: string; label: string; description: string }>;
};

function MediaProviderEditor({ kind, provider, meta, model, baseURL, keys, capabilities, notice, onModel, onEndpoint, onKeys }: {
  kind: 'image' | 'video';
  provider: string;
  meta: MediaProviderDetails;
  model: string;
  baseURL: string;
  keys: string[];
  capabilities: string[];
  notice?: string;
  onModel: (value: string) => void;
  onEndpoint: (value: string) => void;
  onKeys: (value: string) => void;
}) {
  const [modelDraft, setModelDraft] = useState({ saved: model, value: model });
  const [endpointDraft, setEndpointDraft] = useState({ saved: baseURL, value: baseURL });
  const modelText = modelDraft.saved === model ? modelDraft.value : model;
  const endpointText = endpointDraft.saved === baseURL ? endpointDraft.value : baseURL;
  const endpoint = endpointText.trim().replace(/\/+$/, '');
  let parsedEndpoint: URL | undefined;
  try { if (endpoint) parsedEndpoint = new URL(endpoint); } catch { /* Report the invalid draft below. */ }
  const invalidEndpoint = Boolean(endpoint && (!parsedEndpoint || !['http:', 'https:'].includes(parsedEndpoint.protocol)
    || parsedEndpoint.username || parsedEndpoint.password || parsedEndpoint.search || parsedEndpoint.hash));
  const selectedModel = modelText.trim() || meta.defaultModel;
  const key = keys[0] || '';
  const request = useMemo(() => ({ provider, key, model: selectedModel, baseURL: endpoint }), [provider, key, selectedModel, endpoint]);
  const [probe, setProbe] = useState<{ request: typeof request; status: 'testing' | 'success' | 'partial' | 'failed'; message: string } | null>(null);
  const currentProbe = probe?.request === request ? probe : null;
  const probeController = useRef<AbortController | null>(null);
  useEffect(() => () => probeController.current?.abort(), [request]);
  const endpointId = React.useId();
  const modelInputRef = useRef<HTMLInputElement>(null);
  const presetMatch = meta.models.some(item => item.id === selectedModel);
  const dropdownModelValue = presetMatch ? selectedModel : (meta.models.some(item => item.id === 'custom') ? 'custom' : '');

  const checkConnection = async () => {
    const controller = new AbortController();
    probeController.current?.abort();
    probeController.current = controller;
    setProbe({ request, status: 'testing', message: 'Checking provider connection…' });
    try {
      const response = await fetch(`/api/settings/${kind}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request), signal: controller.signal,
      });
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok || !data?.ok) throw new Error(data?.error || 'Connection check failed.');
      const partial = data.result?.verification === 'catalog' || data.result?.verification === 'endpoint';
      setProbe({ request, status: partial ? 'partial' : 'success', message: data.result?.message || 'Provider responded to the connection check.' });
    } catch (error) {
      if (!controller.signal.aborted) setProbe({ request, status: 'failed', message: error instanceof Error ? error.message : 'Connection check failed.' });
    }
  };

  return (
    <>
      <SettingsStackRow title="Model" searchTarget={`${kind}-model`} description={`Choose a suggested model or enter a model ID for ${meta.label}.`} tall>
        <div className="flex w-full flex-col gap-2">
          {meta.models.length > 1 && (
            <ModernSelect
              value={dropdownModelValue}
              ariaLabel={`${meta.label} model`}
              placeholder="Custom model"
              onChange={value => {
                if (value === 'custom') {
                  setModelDraft({ saved: model, value: '' });
                  window.requestAnimationFrame(() => modelInputRef.current?.focus());
                  return;
                }
                setModelDraft({ saved: value, value });
                onModel(value);
              }}
              className="w-full"
              options={meta.models.map(item => ({ value: item.id, label: item.label, description: item.description }))}
            />
          )}
          <input ref={modelInputRef} aria-label={`${meta.label} model ID`} value={modelText}
            onChange={event => setModelDraft({ saved: model, value: event.target.value })}
            onBlur={() => { if (selectedModel !== model) onModel(selectedModel); setModelDraft({ saved: selectedModel, value: selectedModel }); }}
            onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
            placeholder="Exact model ID" spellCheck={false} maxLength={240}
            className={`${settingsPanelStyles.field} h-[34px] w-full rounded-lg px-3 text-[12px] font-mono`} />
        </div>
      </SettingsStackRow>
      <SettingsStackRow title="Custom endpoint" searchTarget={`${kind}-endpoint`} description="Enter the base URL for a private relay or provider deployment." tall>
        <div className="w-full">
          <input aria-label={`${meta.label} base URL`} aria-invalid={invalidEndpoint || undefined}
            aria-describedby={invalidEndpoint ? endpointId : undefined} value={endpointText}
            onChange={event => setEndpointDraft({ saved: baseURL, value: event.target.value })}
            onBlur={() => {
              if (invalidEndpoint) return;
              if (endpoint !== baseURL) onEndpoint(endpoint);
              setEndpointDraft({ saved: endpoint, value: endpoint });
            }}
            onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
            placeholder={meta.defaultBaseURL} spellCheck={false} maxLength={2048}
            className={`${settingsPanelStyles.field} h-[34px] w-full rounded-lg px-3 text-[12px] font-mono`} />
          {invalidEndpoint && <p id={endpointId} className="mt-2 text-xs text-[var(--settings-danger)]">Enter an HTTP or HTTPS base URL without credentials, query parameters, or a fragment.</p>}
        </div>
      </SettingsStackRow>
      {!!capabilities.length && (
        <div className="flex flex-wrap gap-2 px-[18px] py-3" aria-label="Provider capabilities">
          {capabilities.map(label => <span key={label} className="rounded-md border border-[var(--settings-border)] bg-[var(--settings-control)] px-2 py-0.5 text-[11px] text-[var(--settings-muted)]">{label}</span>)}
        </div>
      )}
      <SettingsStackRow title="Provider credentials" searchTarget={`${kind}-credentials`}
        description="Add up to three keys for this provider. An empty pool can use a matching model key or an environment key." tall>
        <ApiKeyPoolEditor provider={provider} providerLabel={meta.authLabel} value={keys.join('\n')}
          maxRows={3} testEndpoint={`/api/settings/${kind}`} testBaseURL={endpoint} testModel={selectedModel}
          testDisabled={invalidEndpoint} onChange={onKeys} />
      </SettingsStackRow>
      <SettingsStackRow title="Connection check" searchTarget={`test-${kind}-connection`}
        description="Checks the provider without starting a generation request.">
        <button type="button" disabled={invalidEndpoint || currentProbe?.status === 'testing'}
          onClick={() => void checkConnection()}
          className={settingsPanelStyles.softButton}>
          {currentProbe?.status === 'testing' ? 'Checking…' : 'Check connection'}
        </button>
      </SettingsStackRow>
      {(currentProbe || notice) && (
        <p role="status" className={`px-[18px] py-3 text-[12px] leading-5 ${currentProbe?.status === 'failed' ? 'text-[var(--settings-danger)]'
          : currentProbe?.status === 'success' ? 'text-[var(--settings-success)]' : 'text-[var(--settings-muted)]'}`}>
          {currentProbe?.message || notice}
        </p>
      )}
    </>
  );
}

function MediaProviderSettings<Provider extends string, Settings extends MediaRouteSettings<Provider>>({
  kind, settings, providers, catalog, update, description, capabilities, providerNotice,
}: {
  kind: 'image' | 'video';
  settings: Settings;
  providers: readonly Provider[];
  catalog: Record<Provider, MediaProviderDetails>;
  update: (change: (current: Settings) => Settings) => void;
  description: string;
  capabilities: (provider: Provider) => string[];
  providerNotice?: (provider: Provider, baseURL: string) => string | undefined;
}) {
  const [selected, setSelected] = useState<Provider | null>(null);
  const edited = selected || settings.provider;
  const meta = catalog[edited];
  const baseURL = settings.baseURLs[edited] || '';
  const options = providers.map(provider => ({
    value: provider, label: catalog[provider].label, description: catalog[provider].description,
  }));
  const readSelection = (value: string) => providers.find(provider => provider === value);
  const fallbacks = [...settings.fallbackProviders, ...providers.filter(provider =>
    provider !== settings.provider && !settings.fallbackProviders.includes(provider))];

  const moveFallback = (provider: Provider, offset: -1 | 1) => update(current => {
    const order = [...current.fallbackProviders];
    const index = order.indexOf(provider);
    const target = index + offset;
    if (index < 0 || target < 0 || target >= order.length) return current;
    [order[index], order[target]] = [order[target], order[index]];
    return { ...current, fallbackProviders: order };
  });

  return (
    <>
      <SettingsStack>
        <SettingsStackRow title="Primary provider" searchTarget={`${kind}-provider`} description={description}>
          <ModernSelect ariaLabel={`${kind === 'image' ? 'Image' : 'Video'} primary provider`} value={settings.provider} options={options} className="w-[232px] max-w-full" onChange={value => {
            const provider = readSelection(value);
            if (!provider || provider === settings.provider) return;
            setSelected(null);
            update(current => ({ ...current, provider, fallbackProviders: [current.provider, ...current.fallbackProviders].filter(id => id !== provider) }));
          }} />
        </SettingsStackRow>
        <SettingsStackRow title="Configure provider" searchTarget={`${kind}-configure`}
          description={`${meta.label} · ${providerRole(edited, settings)}`}>
          <ModernSelect ariaLabel={`Configure ${kind} provider`} value={edited} options={options.map(option => ({ ...option, tag: providerRole(option.value, settings) }))}
            className="w-[232px] max-w-full" onChange={value => { const provider = readSelection(value); if (provider) setSelected(provider); }} />
        </SettingsStackRow>
        <MediaProviderEditor key={edited} kind={kind} provider={edited} meta={meta} model={settings.modelByProvider[edited] || meta.defaultModel}
          baseURL={baseURL} keys={settings.apiKeys[edited] || []} capabilities={capabilities(edited)} notice={providerNotice?.(edited, baseURL)}
          onModel={model => update(current => ({ ...current, modelByProvider: { ...current.modelByProvider, [edited]: model } }))}
          onEndpoint={endpoint => update(current => ({ ...current, baseURLs: { ...current.baseURLs, [edited]: endpoint } }))}
          onKeys={value => update(current => ({ ...current, apiKeys: { ...current.apiKeys, [edited]: splitApiKeyPool(value).slice(0, 3) } }))} />
      </SettingsStack>
      <div data-settings-search-target={`${kind}-fallbacks`} tabIndex={-1} className="eterx-settings-stack mt-3">
        <SettingsStackRow title="Fallback providers" description="Enabled providers are tried in the order shown when a request needs another route." />
        {fallbacks.map(provider => {
          const index = settings.fallbackProviders.indexOf(provider);
          const enabled = index >= 0;
          const label = catalog[provider].label;
          return (
            <div key={provider} className="eterx-settings-stack-row flex flex-wrap items-center gap-3">
              <Toggle label={`${label} fallback`} enabled={enabled} onChange={on => update(current => ({
                ...current, fallbackProviders: on ? [...current.fallbackProviders, provider] : current.fallbackProviders.filter(id => id !== provider),
              }))} />
              <ProviderMark provider={provider} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12.5px] font-medium text-[var(--settings-text)]">{label}</div>
                <div className="truncate text-[11px] font-mono text-[var(--settings-muted)]">{settings.modelByProvider[provider] || catalog[provider].defaultModel}</div>
              </div>
              {enabled && (
                <div className="flex shrink-0 items-center gap-1.5">
                  <span className="rounded-full bg-[color-mix(in_srgb,var(--settings-accent)_12%,transparent)] px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-[var(--settings-accent)]">{providerRole(provider, settings)}</span>
                  <button type="button" aria-label={`Move ${label} earlier`} disabled={index === 0}
                    onClick={() => moveFallback(provider, -1)} className="grid h-7 w-7 place-items-center rounded-md text-[var(--settings-muted)] transition-colors hover:bg-[var(--settings-surface-hover)] hover:text-[var(--settings-text)] disabled:opacity-25"><ArrowUp className="h-3.5 w-3.5" aria-hidden="true" /></button>
                  <button type="button" aria-label={`Move ${label} later`} disabled={index === settings.fallbackProviders.length - 1}
                    onClick={() => moveFallback(provider, 1)} className="grid h-7 w-7 place-items-center rounded-md text-[var(--settings-muted)] transition-colors hover:bg-[var(--settings-surface-hover)] hover:text-[var(--settings-text)] disabled:opacity-25"><ArrowDown className="h-3.5 w-3.5" aria-hidden="true" /></button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

function observeSettingsScrollEdges(viewport: HTMLElement | null) {
  const frame = viewport?.parentElement;
  if (!viewport || !frame) return;

  let scrollsVertically = false;
  let scrollsHorizontally = false;
  const updateEdges = () => {
    const { clientHeight, clientWidth, scrollHeight, scrollWidth, scrollTop, scrollLeft } = viewport;
    const remainingY = scrollHeight - clientHeight - scrollTop;
    const remainingX = scrollWidth - clientWidth - scrollLeft;
    frame.toggleAttribute('data-fade-top', scrollsVertically && scrollTop > 1);
    frame.toggleAttribute('data-fade-bottom', scrollsVertically && remainingY > 1);
    frame.toggleAttribute('data-fade-left', scrollsHorizontally && scrollLeft > 1);
    frame.toggleAttribute('data-fade-right', scrollsHorizontally && remainingX > 1);
  };
  const updateLayout = () => {
    const { overflowX, overflowY } = getComputedStyle(viewport);
    scrollsVertically = overflowY === 'auto' || overflowY === 'scroll';
    scrollsHorizontally = overflowX === 'auto' || overflowX === 'scroll';
    frame.style.setProperty('--settings-scrollbar-width', `${viewport.offsetWidth - viewport.clientWidth}px`);
    frame.style.setProperty('--settings-scrollbar-height', `${viewport.offsetHeight - viewport.clientHeight}px`);
    updateEdges();
  };

  updateLayout();
  viewport.addEventListener('scroll', updateEdges, { passive: true });
  const observer = new ResizeObserver(updateLayout);
  observer.observe(viewport);
  if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
  return () => {
    observer.disconnect();
    viewport.removeEventListener('scroll', updateEdges);
  };
}

function SettingsScrollList({ children, className, frameClassName = '', enabled = true }: {
  children: React.ReactNode;
  className: string;
  frameClassName?: string;
  enabled?: boolean;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => observeSettingsScrollEdges(viewportRef.current), [enabled]);

  return (
    <div className={`eterx-settings-scroll-frame relative flex min-h-0 ${frameClassName}`}>
      <div ref={viewportRef} className={`min-w-0 flex-1 ${enabled ? 'overflow-y-auto eterx-scrollbar' : 'overflow-hidden'} ${className}`}>
        <div className={enabled ? 'flow-root' : 'flow-root h-full'}>{children}</div>
      </div>
    </div>
  );
}

const SETTINGS_DROPDOWN_OPEN_EVENT = 'eterx-settings-dropdown-open';

function ModelOptionLabel({ value, label }: { value: string; label: string }) {
  const model = parseModelEntryKey(value);
  if (!model) return <span className="block truncate">{label}</span>;
  return <span className="eterx-model-name-with-badges">
    <span className="truncate">{label}</span>
    <ModelBadges provider={model.provider} modelId={model.modelId} />
  </span>;
}

function exportModelCatalog() {
  const models = withSubscriptionModels(readAvailableModelEntries()).map(({ provider, modelId }) => ({
    provider, modelId, name: subscriptionModelLabel(provider, modelId) || formatModelName(modelId),
  }));
  const json = JSON.stringify({ schema: 'eterx-model-catalog-v1', models }, null, 2);
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'eterx-model-catalog.json';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function useFloatingMenuPosition(
  open: boolean,
  triggerRef: React.RefObject<HTMLElement | null>,
  options: { openUp?: boolean; minWidth?: number; maxWidth?: number; maxHeight?: number } = {},
) {
  const { openUp: preferUp = false, minWidth = 176, maxWidth = 360, maxHeight = 304 } = options;
  const [style, setStyle] = useState<React.CSSProperties | null>(null);
  const [resolvedUp, setResolvedUp] = useState(preferUp);

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined') {
      setStyle(null);
      return;
    }
    const update = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const pad = 12;
      const gap = 5;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const spaceBelow = vh - rect.bottom - gap - pad;
      const spaceAbove = rect.top - gap - pad;
      const shouldOpenUp = preferUp
        ? spaceAbove >= 140 || spaceAbove > spaceBelow
        : spaceBelow < 220 && spaceAbove > spaceBelow;
      const availableHeight = Math.max(120, Math.min(maxHeight, shouldOpenUp ? spaceAbove : spaceBelow));
      const effectiveMaxWidth = Math.max(maxWidth, rect.width);
      const desiredWidth = Math.min(Math.max(rect.width, minWidth), Math.min(effectiveMaxWidth, vw - pad * 2));
      const alignedLeft = rect.right - desiredWidth;
      const clampedLeft = Math.max(pad, Math.min(alignedLeft, vw - desiredWidth - pad));

      setResolvedUp(shouldOpenUp);
      setStyle({
        position: 'fixed',
        left: clampedLeft,
        width: desiredWidth,
        maxHeight: availableHeight,
        ...(shouldOpenUp ? { bottom: vh - rect.top + gap } : { top: rect.bottom + gap }),
      });
    };

    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, triggerRef, preferUp, minWidth, maxWidth, maxHeight]);

  return { style, openUp: resolvedUp };
}

const ModernSelect: React.FC<{
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string; tag?: string; description?: string }>;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  openUp?: boolean;
}> = ({ value, onChange, options, placeholder = 'Select', ariaLabel, className = '', openUp = false }) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<object>({});
  const listId = React.useId();

  const selected = options.find(option => option.value === value);
  const searchable = options.length > 6;
  const hasEmptyValue = options.some(option => option.value === '');
  const useRadix = !searchable && !hasEmptyValue;
  const normalizedQuery = query.trim().toLowerCase();
  const visibleOptions = normalizedQuery
    ? options.filter(option => `${option.label} ${option.value} ${option.description || ''} ${option.tag || ''}`.toLowerCase().includes(normalizedQuery))
    : options;
  const { style: menuStyle, openUp: resolvedOpenUp } = useFloatingMenuPosition(
    open && !useRadix,
    triggerRef,
    { openUp, minWidth: 184, maxWidth: 380, maxHeight: 312 },
  );

  useEffect(() => {
    const closeOtherDropdowns = (event: Event) => {
      const source = (event as CustomEvent<object>).detail;
      if (source !== instanceRef.current) setOpen(false);
    };
    window.addEventListener(SETTINGS_DROPDOWN_OPEN_EVENT, closeOtherDropdowns);
    return () => window.removeEventListener(SETTINGS_DROPDOWN_OPEN_EVENT, closeOtherDropdowns);
  }, []);

  useEffect(() => {
    if (!open || useRadix) return;
    const handleOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handleOutside, true);
    window.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('pointerdown', handleOutside, true);
      window.removeEventListener('keydown', handleEscape, true);
    };
  }, [open, useRadix]);

  useEffect(() => {
    if (!open || useRadix) return;
    const selectedIdx = visibleOptions.findIndex(option => option.value === value);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : (visibleOptions.length ? 0 : -1));
  }, [open, useRadix, normalizedQuery]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open || useRadix) return;
    const el = listRef.current?.querySelector<HTMLElement>('[data-keyboard-active="true"]');
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open, useRadix]);

  const openPortalMenu = () => {
    window.dispatchEvent(new CustomEvent(SETTINGS_DROPDOWN_OPEN_EVENT, { detail: instanceRef.current }));
    setQuery('');
    setOpen(true);
    if (searchable) {
      window.requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  };

  const handlePortalKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    if (!visibleOptions.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(current => (current + 1) % visibleOptions.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(current => (current <= 0 ? visibleOptions.length - 1 : current - 1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(visibleOptions.length - 1);
    } else if (event.key === 'Enter' && activeIndex >= 0 && visibleOptions[activeIndex]) {
      event.preventDefault();
      onChange(visibleOptions[activeIndex].value);
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  if (useRadix) {
    return (
      <div className={`relative ${className}`}>
        <Select.Root
          value={value}
          open={open}
          onOpenChange={(next) => {
            if (next) window.dispatchEvent(new CustomEvent(SETTINGS_DROPDOWN_OPEN_EVENT, { detail: instanceRef.current }));
            setOpen(next);
          }}
          onValueChange={onChange}
        >
          <Select.Trigger
            ref={triggerRef}
            title={selected?.label || placeholder}
            aria-label={ariaLabel ? `${ariaLabel}, ${selected?.label || placeholder}` : undefined}
            className={`eterx-settings-select-trigger ${settingsPanelStyles.selectTrigger}`}
          >
            <span className="min-w-0 truncate">
              <Select.Value placeholder={placeholder}>
                {selected ? <ModelOptionLabel value={selected.value} label={selected.label} /> : undefined}
              </Select.Value>
            </span>
            <Select.Icon asChild>
              <ChevronDown className={settingsPanelStyles.selectChevron} aria-hidden="true" />
            </Select.Icon>
          </Select.Trigger>
          <Select.Portal>
            <Select.Content
              position="popper"
              side={openUp ? 'top' : 'bottom'}
              align="end"
              sideOffset={5}
              collisionPadding={12}
              data-settings-select-menu="true"
              className={`eterx-settings-select-menu ${settingsPanelStyles.selectMenuPortal}`}
              style={{
                minWidth: 'max(var(--radix-select-trigger-width), 184px)',
                maxWidth: 'calc(100vw - 24px)',
                maxHeight: 'min(19.5rem, var(--radix-select-content-available-height))',
              }}
            >
              <Select.Viewport className={`${settingsPanelStyles.selectViewport} eterx-scrollbar`}>
                {options.map(option => (
                  <Select.Item
                    key={option.value}
                    value={option.value}
                    data-active={value === option.value}
                    className={`eterx-settings-select-option ${settingsPanelStyles.selectOption}`}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2">
                        <Select.ItemText>{option.label}</Select.ItemText>
                        {option.tag && <span className={settingsPanelStyles.selectOptionTag}>{option.tag}</span>}
                      </span>
                      {option.description && (
                        <span className={settingsPanelStyles.selectDescription}>
                          {option.description}
                        </span>
                      )}
                    </span>
                    <Select.ItemIndicator className={settingsPanelStyles.selectCheck}>
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    </Select.ItemIndicator>
                  </Select.Item>
                ))}
              </Select.Viewport>
            </Select.Content>
          </Select.Portal>
        </Select.Root>
      </div>
    );
  }

  return (
    <div className={`relative ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        title={selected?.label || placeholder}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && activeIndex >= 0 && visibleOptions[activeIndex] ? `${listId}-opt-${activeIndex}` : undefined}
        aria-label={ariaLabel ? `${ariaLabel}, ${selected?.label || placeholder}` : undefined}
        onClick={() => (open ? setOpen(false) : openPortalMenu())}
        onKeyDown={event => {
          if (open) {
            handlePortalKeyDown(event);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openPortalMenu();
          }
        }}
        className={`eterx-settings-select-trigger ${settingsPanelStyles.selectTrigger}`}
      >
        <span className="min-w-0 truncate">{selected ? <ModelOptionLabel value={selected.value} label={selected.label} /> : placeholder}</span>
        <ChevronDown className={settingsPanelStyles.selectChevron} aria-hidden="true" />
      </button>
      {open && menuStyle && createPortal(
        <div
          ref={menuRef}
          data-settings-select-menu="true"
          data-open-up={resolvedOpenUp}
          style={menuStyle}
          className={`eterx-settings-select-menu ${settingsPanelStyles.selectMenuPortal}`}
        >
          {searchable && (
            <div className={settingsPanelStyles.selectSearch}>
              <div className={settingsPanelStyles.selectSearchInner}>
                <Search className={settingsPanelStyles.selectSearchIcon} aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                  onKeyDown={handlePortalKeyDown}
                  placeholder={`Search ${options.length} options`}
                  aria-label="Filter options"
                  className={settingsPanelStyles.selectSearchInput}
                />
              </div>
            </div>
          )}
          <div ref={listRef} id={listId} role="listbox" aria-label={ariaLabel} className={`${settingsPanelStyles.selectViewport} eterx-scrollbar`}>
            {visibleOptions.map((option, index) => (
              <button
                key={option.value}
                id={`${listId}-opt-${index}`}
                type="button"
                role="option"
                aria-selected={value === option.value}
                data-active={value === option.value}
                data-keyboard-active={index === activeIndex}
                onMouseEnter={() => setActiveIndex(index)}
                onMouseDown={event => event.preventDefault()}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
                className={`eterx-settings-select-option ${settingsPanelStyles.selectOption}`}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center justify-between gap-2">
                    <ModelOptionLabel value={option.value} label={option.label} />
                    {option.tag && <span className={settingsPanelStyles.selectOptionTag}>{option.tag}</span>}
                  </span>
                  {option.description && (
                    <span className={settingsPanelStyles.selectDescription}>
                      {option.description}
                    </span>
                  )}
                </span>
                {value === option.value && <Check className={settingsPanelStyles.selectCheck} aria-hidden="true" />}
              </button>
            ))}
            {visibleOptions.length === 0 && (
              <div className={settingsPanelStyles.selectEmpty}>No matching options</div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
};

const ProviderSelect: React.FC<{
  value: string;
  onChange: (value: string) => void;
  providers: string[];
  ariaLabel?: string;
  className?: string;
}> = ({ value, onChange, providers, ariaLabel, className = '' }) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<object>({});
  const listId = React.useId();

  const label = PROVIDER_LABEL[value] || value || 'Select provider';
  const searchable = providers.length > 6;
  const normalizedQuery = query.trim().toLowerCase();
  const visibleProviders = normalizedQuery
    ? providers.filter(provider => `${PROVIDER_LABEL[provider] || provider} ${provider}`.toLowerCase().includes(normalizedQuery))
    : providers;
  const { style: menuStyle, openUp: resolvedOpenUp } = useFloatingMenuPosition(
    open,
    triggerRef,
    { minWidth: 224, maxWidth: 340, maxHeight: 320 },
  );

  useEffect(() => {
    const closeOtherDropdowns = (event: Event) => {
      const source = (event as CustomEvent<object>).detail;
      if (source !== instanceRef.current) setOpen(false);
    };
    window.addEventListener(SETTINGS_DROPDOWN_OPEN_EVENT, closeOtherDropdowns);
    return () => window.removeEventListener(SETTINGS_DROPDOWN_OPEN_EVENT, closeOtherDropdowns);
  }, []);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handleOutside, true);
    window.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('pointerdown', handleOutside, true);
      window.removeEventListener('keydown', handleEscape, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const selectedIdx = visibleProviders.indexOf(value);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : (visibleProviders.length ? 0 : -1));
  }, [open, normalizedQuery]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>('[data-keyboard-active="true"]');
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  const openMenu = () => {
    window.dispatchEvent(new CustomEvent(SETTINGS_DROPDOWN_OPEN_EVENT, { detail: instanceRef.current }));
    setQuery('');
    setOpen(true);
    if (searchable) {
      window.requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    if (!visibleProviders.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(current => (current + 1) % visibleProviders.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(current => (current <= 0 ? visibleProviders.length - 1 : current - 1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(visibleProviders.length - 1);
    } else if (event.key === 'Enter' && activeIndex >= 0 && visibleProviders[activeIndex]) {
      event.preventDefault();
      onChange(visibleProviders[activeIndex]);
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  return (
    <div className={`relative ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        title={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && activeIndex >= 0 && visibleProviders[activeIndex] ? `${listId}-opt-${activeIndex}` : undefined}
        aria-label={ariaLabel ? `${ariaLabel}, ${label}` : undefined}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={event => {
          if (open) {
            handleKeyDown(event);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openMenu();
          }
        }}
        className={`eterx-settings-select-trigger ${settingsPanelStyles.selectTrigger}`}
      >
        <span className="flex min-w-0 items-center gap-2">
          <ProviderMark provider={value} />
          <span className="truncate">{label}</span>
        </span>
        <ChevronDown className={settingsPanelStyles.selectChevron} aria-hidden="true" />
      </button>
      {open && menuStyle && createPortal(
        <div
          ref={menuRef}
          data-settings-select-menu="true"
          data-open-up={resolvedOpenUp}
          style={menuStyle}
          className={`eterx-settings-select-menu ${settingsPanelStyles.selectMenuPortal}`}
        >
          {searchable && (
            <div className={settingsPanelStyles.selectSearch}>
              <div className={settingsPanelStyles.selectSearchInner}>
                <Search className={settingsPanelStyles.selectSearchIcon} aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder={`Search ${providers.length} providers`}
                  aria-label="Filter providers"
                  className={settingsPanelStyles.selectSearchInput}
                />
              </div>
            </div>
          )}
          <div ref={listRef} id={listId} role="listbox" aria-label={ariaLabel} className={`${settingsPanelStyles.selectViewport} eterx-scrollbar`}>
            {visibleProviders.map((provider, index) => (
              <button
                key={provider}
                id={`${listId}-opt-${index}`}
                type="button"
                role="option"
                aria-selected={value === provider}
                data-active={value === provider}
                data-keyboard-active={index === activeIndex}
                onMouseEnter={() => setActiveIndex(index)}
                onMouseDown={event => event.preventDefault()}
                onClick={() => {
                  onChange(provider);
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
                className={`eterx-settings-select-option ${settingsPanelStyles.selectOption}`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ProviderMark provider={provider} />
                  <span className="truncate">{PROVIDER_LABEL[provider] || provider}</span>
                </span>
                {value === provider && <Check className={settingsPanelStyles.selectCheck} aria-hidden="true" />}
              </button>
            ))}
            {visibleProviders.length === 0 && (
              <div className={settingsPanelStyles.selectEmpty}>No matching providers</div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
};

const ApiKeyRow: React.FC<{
  name: string;
  description?: string;
  icon: React.ReactNode;
  keyValue: string;
  onUpdate: (v: string) => void;
  status?: 'ready' | 'missing' | 'error';
}> = ({ name, description, keyValue, onUpdate, status }) => {
  const [visible, setVisible] = useState(false);
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(keyValue);
  const hasKey = Boolean(keyValue?.trim());
  const rowStatus = status || (hasKey ? 'ready' : 'missing');

  useEffect(() => {
    setDraft(keyValue);
  }, [keyValue]);

  const handleCopy = async () => {
    if (!keyValue) return;
    const didCopy = await safeCopyTextToClipboard(keyValue);
    if (!didCopy) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="mb-2 rounded-lg bg-[#202020] px-5 py-4">
      <div className="flex items-center justify-between gap-3 mb-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className={`h-2.5 w-2.5 rounded-full shrink-0 ${
            rowStatus === 'ready'
              ? 'bg-emerald-300 shadow-none'
              : rowStatus === 'error'
                ? 'bg-red-400'
                : 'bg-white/18'
          }`} />
          <div className="min-w-0">
            <span className="block truncate text-[15px] font-medium text-[#F1F1F1]">{name}</span>
            {description && <span className="mt-1 block truncate text-[13px] text-[#A5A5A5]">{description}</span>}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <span className={`hidden sm:inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold tracking-[0.08em] ${
            rowStatus === 'ready'
              ? 'bg-emerald-500/10 text-emerald-300'
              : rowStatus === 'error'
                ? 'bg-red-500/10 text-red-300'
                : 'bg-white/[0.03] text-[#777]'
          }`}>
            {rowStatus === 'ready' ? 'Ready' : rowStatus === 'error' ? 'Check' : 'Missing'}
          </span>
          <button type="button" onClick={() => setVisible(!visible)} className="p-1.5 rounded-md hover:bg-white/5 text-[#555] hover:text-[#E8E6E3] transition-colors" title={visible ? 'Hide' : 'Show'}>
            {visible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
          </button>
          <button type="button" onClick={handleCopy} className="p-1.5 rounded-md hover:bg-white/5 text-[#555] hover:text-[#E8E6E3] transition-colors" title="Copy">
            {copied ? <Check className="w-3.5 h-3.5 text-white" /> : <Copy className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>
      {editing ? (
        <div className="flex gap-2">
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { onUpdate(draft); setEditing(false); }
              if (e.key === 'Escape') setEditing(false);
            }}
            className={`${settingsPanelStyles.field} flex-1 rounded-lg px-3 py-2 text-[12px] font-mono transition-colors`}
            placeholder="Enter API key..."
          />
          <button type="button" onClick={() => { onUpdate(draft); setEditing(false); }} className="px-3 py-2 bg-white/[0.08] text-[#E8E6E3] rounded-lg text-[12px] font-medium hover:bg-white/[0.12] transition-colors">Save</button>
        </div>
      ) : (
        <div
          onClick={() => setEditing(true)}
          className="bg-[#141414] rounded-lg px-3 py-2 text-[12px] font-mono text-[#666] cursor-pointer transition-colors"
        >
          {keyValue ? (visible ? keyValue : '*'.repeat(Math.min(keyValue.length, 40))) : <span className="text-[#444] italic">Click to add key...</span>}
        </div>
      )}
    </div>
  );
};


// ═══════════════════════════════════════════════════════
// MAIN SETTINGS PANEL
function SettingsOverlay({ children, chrome, standalone }: { children: React.ReactNode; chrome: SettingsNativeChrome; standalone: boolean }) {
  const isPresent = useIsPresent();
  return (
    <div
      inert={!isPresent}
      data-standalone={standalone ? 'true' : 'false'}
      data-native={chrome.isNative ? 'true' : 'false'}
      data-platform={chrome.platform}
      style={chrome.style}
      className={`eterx-settings-panel ${standalone ? 'fixed inset-0 z-[99999] flex items-stretch justify-stretch' : settingsPanelStyles.modalOverlay}`}
    >
      {children}
    </div>
  );
}

// ═══════════════════════════════════════════════════════
export const SettingsPanel: React.FC<SettingsPanelProps> = React.memo(({ isOpen, onClose, initialTab = 'general', initialSubscriptionProvider = 'codex', onTabChange, workspaceSources, workspaceScope, standalone = false }) => {
  const reduceMotion = useReducedMotion();
  const nativeChrome = useSettingsNativeChrome();
  const [activeTab, setActiveTab] = useState<Tab>(normalizeSettingsTab(initialTab));
  const [subscriptionProvider, setSubscriptionProvider] = useState<SubscriptionProvider>(initialSubscriptionProvider);
  const [searchDestination, setSearchDestination] = useState<SettingsSearchResult | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const workPanelLayout = useWorkPanelLayout();
  const { desktop: hasDesktopMachines } = useMachines();
  const desktopSidebarPreferences = useDesktopSidebarPreferences();
  const [terminalPlatform, setTerminalPlatform] = useState<'unknown' | 'windows' | 'mac' | 'linux'>('unknown');

  useEffect(() => {
    if (!isOpen) {
      setSearchDestination(null);
      return;
    }
    setActiveTab(normalizeSettingsTab(initialTab));
  }, [initialTab, isOpen]);
  useEffect(() => {
    if (isOpen) setSubscriptionProvider(initialSubscriptionProvider);
  }, [initialSubscriptionProvider, isOpen]);
  const [searchProbe, setSearchProbe] = useState<{ provider: SearchProvider; status: 'idle' | 'testing' | 'success' | 'failed'; message: string }>({ provider: 'tavily', status: 'idle', message: '' });
  const [browserRuntimeMessage, setBrowserRuntimeMessage] = useState('');
  const [availableTerminalShells, setAvailableTerminalShells] = useState<string[]>([]);
  const [apiKeys, setApiKeys] = useState<Record<string, string>>({});
  const [searchSettings, setSearchSettings] = useState<SearchSettings>(DEFAULT_SEARCH_SETTINGS);
  const [selectedSearchEditor, setSelectedSearchEditor] = useState<SearchProvider | null>(null);
  const [imageSettings, setImageSettings] = useState<ImageSettings>(DEFAULT_IMAGE_SETTINGS);
  const [codexImageProbe, setCodexImageProbe] = useState<{ status: 'testing' | 'success' | 'failed'; message: string } | null>(null);
  const [videoSettings, setVideoSettings] = useState<VideoSettings>(DEFAULT_VIDEO_SETTINGS);
  const [liveApiKeys, setLiveApiKeys] = useState<Record<string, string>>({});
  const [apiSyncStatus, setApiSyncStatus] = useState<'idle' | 'syncing' | 'synced' | 'error'>('idle');
  const [apiSyncMessage, setApiSyncMessage] = useState('Runtime keys are local until synced.');
  const [apiProviderStatus, setApiProviderStatus] = useState<ApiProviderStatus[]>([]);
  const [liveModelCatalog, setLiveModelCatalog] = useState<{ connection: object; models: LiveModelOption[] } | null>(null);
  const [systemLiveVoices, setSystemLiveVoices] = useState<LiveModelOption[]>([]);
  const [liveVoiceCatalog, setLiveVoiceCatalog] = useState<{
    connection: object; model: string; voices: LiveModelOption[];
  } | null>(null);
  const [liveCatalogStatus, setLiveCatalogStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [liveCatalogMessage, setLiveCatalogMessage] = useState('Select a provider to load its live catalog.');
  const [modelOverrides, setModelOverrides] = useState<ModelOverrides>({});
  const [modelEntries, setModelEntries] = useState<ModelSelectorEntry[]>([]);
  const [contextChats, setContextChats] = useState<ContextChatSummary[]>([]);
  const [selectedContextChatId, setSelectedContextChatId] = useState('');
  const [activeContextChatId, setActiveContextChatId] = useState('');
  const [contextChatOverrides, setContextChatOverrides] = useState<Record<string, string>>({});
  const [contextChatsLoading, setContextChatsLoading] = useState(false);
  const [tokenStats, setTokenStats] = useState<ProfileActivityStats>(EMPTY_PROFILE_ACTIVITY);
  const [tokenChats, setTokenChats] = useState<TokenChatSummary[]>([]);
  const [tokenUsageStatus, setTokenUsageStatus] = useState<Record<'profile' | 'tokens', TokenUsageStatus>>({ profile: 'loading', tokens: 'loading' });
  const [selectedTokenChatId, setSelectedTokenChatId] = useState('');
  const [hoveredToken, setHoveredToken] = useState<{
    value: number;
    date: string;
    x: number;
    y: number;
    cellKey?: string;
    recentRunUsage?: number;
    model?: string;
    scope?: 'chat' | 'action';
    promptTokens?: number;
    cachedTokens?: number;
    uncachedPromptTokens?: number;
    outputTokens?: number;
  } | null>(null);
  const [modelApiKeys, setModelApiKeys] = useState<Record<string, string>>({});
  const [providerBaseURLs, setProviderBaseURLs] = useState<Record<string, string>>({});
  const [selectedApiProviderValue, setSelectedApiProviderValue] = useState<MainAgentProvider>('gemini');
  const [selectedApiModelValue, setSelectedApiModelValue] = useState('');
  const [hasChanges, setHasChanges] = useState(false);
  const [computerAccessError, setComputerAccessError] = useState('');
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [showBatmanEgg] = useState(false);
  const [eggQuoteIndex] = useState(0);
  type BackgroundSettings = { keepRuntime: boolean; keepActive: boolean; keepScheduled: boolean; launchAtLogin: boolean };
  const [gatewayConfig, setGatewayConfig] = useState<BackgroundSettings | null>(null);
  const [gatewayRunning, setGatewayRunning] = useState(false);
  const apiKeysRef = useRef<Record<string, string>>({});
  const settingsDialogRef = useRef<HTMLDivElement>(null);
  const settingsNavRef = useRef<HTMLElement>(null);
  const settingsBodyRef = useRef<HTMLDivElement>(null);
  const previouslyFocusedElementRef = useRef<HTMLElement | null>(null);
  const searchSettingsRef = useRef<SearchSettings>(DEFAULT_SEARCH_SETTINGS);
  const imageSettingsRef = useRef<ImageSettings>(DEFAULT_IMAGE_SETTINGS);
  const videoSettingsRef = useRef<VideoSettings>(DEFAULT_VIDEO_SETTINGS);
  const liveApiKeysRef = useRef<Record<string, string>>({});
  const modelApiKeysRef = useRef<Record<string, string>>({});
  const modelOverridesRef = useRef<ModelOverrides>({});
  const providerBaseURLsRef = useRef<Record<string, string>>({});
  const runtimeSettingsHydratedRef = useRef(false);
  const settingsRevisionRef = useRef(0);
  const settingsRef = useRef(settings);
  const contextChatOverridesRef = useRef(contextChatOverrides);
  const runtimeSettingsWriteRef = useRef<Promise<unknown>>(Promise.resolve());
  const runtimeSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runtimeSyncPendingRef = useRef<RuntimeSettingsSnapshot | null>(null);
  const runtimeSyncChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const providerBaseURLSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const providerBaseURLSyncChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const providerBaseURLDirtyRef = useRef(false);
  const { updateState, updateActionError, updateActionPending, runUpdateAction, markUpdateViewed } = useDesktopUpdates(isOpen);
  const installResult = updateState.status === 'installing' ? null : updateState.lastInstall;
  const successfulInstallCompletedAt = installResult?.status === 'succeeded' ? installResult.completedAt : undefined;
  const quietUpdateCheck = !updateState.checkErrorVisible && !updateState.availableVersion && (
    updateState.status === 'idle' || updateState.status === 'pending' ||
    (updateState.status === 'error' && Boolean(updateState.checkError))
  );
  apiKeysRef.current = apiKeys;
  settingsRef.current = settings;
  contextChatOverridesRef.current = contextChatOverrides;
  searchSettingsRef.current = searchSettings;
  imageSettingsRef.current = imageSettings;
  videoSettingsRef.current = videoSettings;
  liveApiKeysRef.current = liveApiKeys;
  modelApiKeysRef.current = modelApiKeys;
  modelOverridesRef.current = modelOverrides;
  const terminalShellOptions = getTerminalShellOptions(terminalPlatform, availableTerminalShells);
  const editedSearchProvider = selectedSearchEditor || searchSettings.provider;
  const primarySearchMeta = SEARCH_PROVIDER_META[searchSettings.provider];
  const selectedSearchMeta = SEARCH_PROVIDER_META[editedSearchProvider];
  const selectedSearchServices = searchSettings.enabledServices[editedSearchProvider] || [...SEARCH_SERVICE_IDS];

  useEffect(() => {
    applyUiDensity(settings.fontSize);
  }, [settings.fontSize]);


  useEffect(() => {
    const userAgent = `${navigator.platform || ''} ${navigator.userAgent || ''}`.toLowerCase();
    const fallbackPlatform = /mac|darwin/.test(userAgent) ? 'mac' : /win/.test(userAgent) ? 'windows' : 'linux';
    setTerminalPlatform(fallbackPlatform);

    fetch('/api/runtime/platform', { cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then(payload => {
        if (!payload) return;
        if (payload.platform === 'windows' || payload.platform === 'mac' || payload.platform === 'linux') {
          setTerminalPlatform(payload.platform);
        }
        if (Array.isArray(payload.shells)) {
          const shells = payload.shells.map(String);
          setAvailableTerminalShells(shells);
          if (!shells.includes(settingsRef.current.terminalShell)) {
            const next = { ...settingsRef.current, terminalShell: 'auto' as const };
            settingsRef.current = next;
            setSettings(next);
            try {
              const saved = JSON.parse(appStorage.getItem('eterx_settings') || '{}');
              const nextStored = { ...saved, terminalShell: 'auto' };
              appStorage.setItem('eterx_settings', JSON.stringify(nextStored));
              broadcastEterxSettingsUpdate(nextStored);
            } catch { }
          }
        }
      })
      .catch(() => {
        // If the runtime probe is unavailable, keep only the portable auto
        // choice so an unverified shell is never offered or persisted.
        setAvailableTerminalShells(['auto']);
        if (settingsRef.current.terminalShell !== 'auto') {
          const next = { ...settingsRef.current, terminalShell: 'auto' as const };
          settingsRef.current = next;
          setSettings(next);
          try {
            const saved = JSON.parse(appStorage.getItem('eterx_settings') || '{}');
            const nextStored = { ...saved, terminalShell: 'auto' };
            appStorage.setItem('eterx_settings', JSON.stringify(nextStored));
            broadcastEterxSettingsUpdate(nextStored);
          } catch { }
        }
      });
  }, []);

  useEffect(() => {
    if (!availableTerminalShells.length) return;
    setSettings(previous => availableTerminalShells.includes(previous.terminalShell)
      ? previous
      : { ...previous, terminalShell: 'auto' });
  }, [availableTerminalShells]);

  const keysChangedRef = useRef(false);

  useEffect(() => {
    if (!isOpen || activeTab !== 'updates') return;
    markUpdateViewed(successfulInstallCompletedAt);
  }, [activeTab, isOpen, markUpdateViewed, successfulInstallCompletedAt, updateState.availableVersion]);

  const backgroundRequest = useRef(0);
  useEffect(() => {
    if (!isOpen) return;
    const desktopApi = (window as any).electronAPI;
    if (!desktopApi?.getBackgroundSettings) return;
    let disposed = false;
    let changed = false;
    const request = ++backgroundRequest.current;
    const offPolicy = desktopApi.onBackgroundSettingsChange?.((policy: BackgroundSettings) => {
      changed = true;
      if (!disposed) setGatewayConfig(policy);
    });
    const offStatus = desktopApi.onGatewayStatus?.((status: any) => setGatewayRunning(Boolean(status?.running)));
    void desktopApi.getBackgroundSettings().then((policy: BackgroundSettings & { running: boolean }) => {
      if (disposed || changed || request !== backgroundRequest.current) return;
      setGatewayConfig(policy);
      setGatewayRunning(policy.running);
    }).catch(() => {});
    return () => {
      disposed = true;
      offPolicy?.();
      offStatus?.();
    };
  }, [isOpen]);

  const saveBackgroundMode = useCallback(async (mode: 'runtime' | 'chats' | 'schedules' | 'login', enabled: boolean) => {
    const desktop = (window as any).electronAPI;
    if (!desktop?.setBackgroundMode || !gatewayConfig) return;
    const request = ++backgroundRequest.current;
    const key = mode === 'runtime' ? 'keepRuntime' : mode === 'chats' ? 'keepActive' : mode === 'schedules' ? 'keepScheduled' : 'launchAtLogin';
    setGatewayConfig(current => current && { ...current, [key]: enabled });
    try {
      const result = await desktop.setBackgroundMode(mode, enabled);
      if (request !== backgroundRequest.current) return;
      if (!result?.ok) throw new Error(result?.error || 'Could not save background settings.');
      setGatewayConfig(result.policy);
      setGatewayRunning(result.running);
    } catch (error) {
      console.warn('Could not update background companion settings:', error);
      const saved = await desktop.getBackgroundSettings().catch(() => gatewayConfig);
      if (request === backgroundRequest.current) setGatewayConfig(saved);
    }
  }, [gatewayConfig]);

  const persistDesktopRuntimeSettings = useCallback(async (
    nextApiKeys: Record<string, string>,
    nextModelApiKeys: Record<string, string>,
    nextModelOverrides: ModelOverrides,
    nextBaseURLs?: Record<string, string>,
  ) => {
    const desktopApi = (window as any)?.electronAPI;
    const snapshot = {
      apiKeys: { ...nextApiKeys },
      liveApiKeys: { ...liveApiKeysRef.current },
      modelApiKeys: { ...nextModelApiKeys },
      modelOverrides: { ...nextModelOverrides },
      baseURLs: { ...(nextBaseURLs ?? providerBaseURLsRef.current) },
      search: normalizeSearchSettings(searchSettingsRef.current),
      image: normalizeImageSettings(imageSettingsRef.current),
      video: normalizeVideoSettings(videoSettingsRef.current),
    };
    const write = async () => {
      let saved = true;
      const computerUse = settingsRef.current.computerUse;
      const writes: Promise<unknown>[] = [
        fetch('/api/settings/runtime', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { ...snapshot, computerUse, computerControl: settingsRef.current.computerControl, browserAccess: settingsRef.current.browserAccess } }),
          signal: AbortSignal.timeout(10_000),
        }).then(response => {
          if (!response.ok) throw new Error(`Folder runtime settings HTTP ${ response.status }`);
          if (settingsRef.current.computerUse === computerUse) setComputerAccessError('');
        }).catch(error => {
          saved = false;
          if (settingsRef.current.computerUse === computerUse) {
            setComputerAccessError('Desktop access could not be saved. Save settings again; press Escape to stop any active computer use.');
          }
          console.warn('Could not persist folder-backed runtime settings:', error);
        }),
      ];
      if (typeof desktopApi?.saveSecureRuntimeSettings === 'function') {
        writes.push(
          desktopApi.saveSecureRuntimeSettings(snapshot)
            .then((result: any) => {
              // OS secure storage is an optional second copy; the encrypted
              // AppData runtime file remains authoritative on Linux systems
              // without a keyring. Treat an available-but-failed secure write
              // as a real durability failure, not an unavailable keyring.
              if (result?.ok === false && result?.available !== false) {
                saved = false;
                console.warn('Could not persist encrypted desktop API settings:', result?.error || 'secure storage unavailable');
              }
            })
            .catch((error: unknown) => {
              saved = false;
              console.warn('Could not persist encrypted desktop API settings:', error);
            }),
        );
      }
      await Promise.all(writes);
      return saved;
    };
    const queuedWrite = runtimeSettingsWriteRef.current.then(write, write);
    runtimeSettingsWriteRef.current = queuedWrite;
    return queuedWrite;
  }, []);

  const eggQuotes = [
    { line1: "BE A MAN.", line2: "FACE DARKNESS" },
    { line1: "NOT AVAILABLE.", line2: "ONLY DARK." },
    { line1: "LIGHT THEME?", line2: "NEVER." },
    { line1: "EMBRACE", line2: "THE VOID." },
    { line1: "LIGHT IS", line2: "FOR THE WEAK." }
  ];

  useEffect(() => {
    if (!isOpen || activeTab !== 'context') return;
    let cancelled = false;
    const controller = new AbortController();
    setContextChatsLoading(true);
    setActiveContextChatId(appStorage.getItem('eterx_active_chat') || '');

    try {
      const rawOverrides = JSON.parse(appStorage.getItem(CHAT_CONTEXT_WINDOW_OVERRIDES_STORAGE_KEY) || '{}');
      const validBudgetSelections = new Set(CONTEXT_WINDOW_SIZE_OPTIONS.map(option => option.value));
      setContextChatOverrides(
        rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)
          ? Object.fromEntries(
              Object.entries(rawOverrides)
                .map(([chatId, value]) => [String(chatId), String(value || '')])
                .filter(([chatId, value]) => Boolean(chatId && validBudgetSelections.has(value))),
            )
          : {},
      );
    } catch {
      setContextChatOverrides({});
    }

    const normalizeChats = async (rawChats: any[]): Promise<ContextChatSummary[]> => {
      const summaries: ContextChatSummary[] = [];
      let batchStarted = performance.now();
      for (const chat of rawChats) {
        if (cancelled) return summaries;
        if (!chat || typeof chat.id !== 'string') continue;
        const logs = selectMainContextLogs(Array.isArray(chat.traceLogs) ? chat.traceLogs : [], chat.id);
        const selection = parseModelEntryKey(chat.modelSelection);
        const meter = readContextUsageMeter(logs, '', selection);
        const usage = meter.latestContextUsage;
        const latestModelLog = meter.latestModelLog;
        const measured = latestModelLog?.type === 'context_compaction' && latestModelLog.usage
          ? latestModelLog.usage : latestModelLog;
        const provider = selection?.provider || String(measured?.provider || '');
        const modelId = selection?.modelId || String(measured?.model || measured?.modelId || '');
        const measuredModel = contextMeasurementModel(usage);
        const measuredModelMatches = measuredModel && measuredModel === contextMeasurementModel({ provider, modelId });
        summaries.push({
          id: String(chat.id),
          title: String(chat.title || 'Untitled chat').trim() || 'Untitled chat',
          updatedAt: Number(chat.updatedAt || 0),
          usedTokens: meter.usedTokens,
          reportedWindow: measuredModelMatches ? normalizeContextWindow(meter.contextWindow) : 0,
          modelMaximum: measuredModelMatches ? normalizeContextWindow(usage?.modelContextWindow) : 0,
          provider,
          modelId,
        });
        if (performance.now() - batchStarted >= 8) {
          await yieldToMainThread();
          batchStarted = performance.now();
        }
      }
      return summaries.sort((left, right) => right.updatedAt - left.updatedAt);
    };

    const applyChats = async (rawChats: any[]) => {
      if (cancelled) return;
      const next = await normalizeChats(rawChats);
      if (cancelled) return;
      setContextChats(next);
      setSelectedContextChatId(previous => {
        if (previous && next.some(chat => chat.id === previous)) return previous;
        const currentChatId = appStorage.getItem('eterx_active_chat') || '';
        return next.find(chat => chat.id === currentChatId)?.id || next[0]?.id || '';
      });
    };

    const durableLoad = requestJson('/api/chats?summary=1', { cache: 'no-store', signal: controller.signal }, 120_000, readChatBody)
      .then(response => response.ok ? response.json() : Promise.reject(new Error('Unable to load chats')));
    Promise.resolve(durableLoad)
      .then(async (snapshot: any) => {
        if (Array.isArray(snapshot?.chats)) await applyChats(snapshot.chats);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setContextChatsLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeTab, isOpen]);

  useEffect(() => {
    if (!isOpen || (activeTab !== 'profile' && activeTab !== 'tokens')) return;
    const usageTab = activeTab;
    let cancelled = false;
    const controller = new AbortController();
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshInFlight: Promise<void> | null = null;
    let lastRevision: number | null = null;
    let lastStatisticsDay = '';

    const updateUsageStatus = (getStatus: (previous: TokenUsageStatus) => TokenUsageStatus) => {
      setTokenUsageStatus(previous => {
        const status = getStatus(previous[usageTab]);
        return status === previous[usageTab] ? previous : { ...previous, [usageTab]: status };
      });
    };

    const refreshTokenStats = () => {
      if (cancelled || !isAppVisible()) return;
      if (refreshInFlight) return refreshInFlight;
      refreshInFlight = (async () => {
       if (lastRevision === null) updateUsageStatus(status => status === 'error' ? 'loading' : status);
       try {
      const statisticsDay = new Date().toDateString();
      const endpoint = lastRevision && statisticsDay === lastStatisticsDay
        ? `/api/chats?summary=1&knownRevision=${lastRevision}` : '/api/chats?summary=1';
      const response = await requestJson(endpoint, { cache: 'no-store', signal: controller.signal }, 120_000, readChatBody);
      if (cancelled || !isAppVisible()) return;
      if (!response.ok) throw new Error('Unable to load chats');
      if (response.status === 204) {
        updateUsageStatus(() => 'ready');
        return;
      }
      const snapshot = await response.json();
      if (!Array.isArray(snapshot?.chats)) throw new Error('Invalid chat snapshot');
      const chats = snapshot.chats;
      const uniqueProviderUsageLogs = (logs: any[]) => uniqueModelUsageLogs(logs)
        .filter(log => tokenCountForStoredLog(log) > 0);
      const nextTokenChats: TokenChatSummary[] = [];
      let batchStarted = performance.now();
      // Profile uses the activity aggregate; only the Tokens tab needs per-chat rows.
      for (const chat of activeTab === 'tokens' ? chats : []) {
          if (!chat || typeof chat.id !== 'string') continue;
          const logs = Array.isArray(chat.traceLogs) ? chat.traceLogs : [];
          const usageLogs = uniqueProviderUsageLogs(logs);
          const totalUsage = sumStoredTokenMetrics(usageLogs);
          const recent = usageLogs[usageLogs.length - 1] || {};
          const modelTotals = usageLogs.reduce((totals: Record<string, number>, log: any) => {
            const model = String(log.model || chat.model || 'Unknown model').trim() || 'Unknown model';
            totals[model] = (totals[model] || 0) + tokenCountForStoredLog(log);
            return totals;
          }, {});
          const dominantModel = Object.entries(modelTotals)
            .sort((left, right) => right[1] - left[1])[0]?.[0] || String(recent.model || chat.model || 'Unmeasured');
          const lastUserIndex = logs.findLastIndex((log: any) => log?.type === 'user_action');
          const recentUsageLogs = uniqueProviderUsageLogs(lastUserIndex >= 0 ? logs.slice(lastUserIndex + 1) : logs);
          const recentRunUsage = sumStoredTokenMetrics(recentUsageLogs).processedTokens;
          const actions = usageLogs
            .slice(-100)
            .map((log: any, index: number) => {
              const provider = String(log.provider || 'Provider');
              const model = String(log.model || chat.model || 'Model');
              const usageMetrics = tokenMetricsForStoredLog(log);
              const phase = log.phase === 'chat_title'
                ? 'Chat title'
                : log.phase === 'telegram_fast'
                  ? 'Telegram response'
                  : Number.isFinite(Number(log.interaction))
                    ? `Model run ${Number(log.interaction)}`
                    : 'Model run';
              return {
                id: String(log.id || `${chat.id}-${index}`),
                label: `${phase} · ${provider} · ${model}`,
                kind: 'Usage',
                tokens: usageMetrics.processedTokens,
                promptTokens: usageMetrics.promptTokens,
                cachedTokens: usageMetrics.cachedTokens,
                uncachedPromptTokens: usageMetrics.uncachedPromptTokens,
                outputTokens: usageMetrics.outputTokens,
                model,
                timestamp: Number(log.timestamp || log.endTime || log.startTime || chat.updatedAt || Date.now()),
              };
            });
          nextTokenChats.push({
            id: String(chat.id),
            title: String(chat.title || 'Untitled chat').trim() || 'Untitled chat',
            updatedAt: Number(chat.updatedAt || 0),
            totalTokens: totalUsage.processedTokens,
            promptTokens: totalUsage.promptTokens,
            cachedTokens: totalUsage.cachedTokens,
            uncachedPromptTokens: totalUsage.uncachedPromptTokens,
            outputTokens: totalUsage.outputTokens,
            recentRunUsage,
            model: dominantModel,
            actions,
          });
          if (performance.now() - batchStarted >= 8) {
            await yieldToMainThread();
            if (cancelled || !isAppVisible()) return;
            batchStarted = performance.now();
          }
      }
      await yieldToMainThread();
      if (cancelled || !isAppVisible()) return;
      if (activeTab === 'tokens') {
        nextTokenChats.sort((left, right) => right.updatedAt - left.updatedAt);
        setTokenChats(nextTokenChats);
        setSelectedTokenChatId(previous => previous && nextTokenChats.some(chat => chat.id === previous) ? previous : nextTokenChats[0]?.id || '');
      } else {
        setTokenStats(buildProfileActivity(chats));
      }
      lastRevision = snapshot.savedAt;
      lastStatisticsDay = statisticsDay;
      updateUsageStatus(() => 'ready');
       } catch {
         // Keep the last successful snapshot visible during transient API or
         // desktop startup failures instead of replacing real cells with an
         // empty grid.
         if (!cancelled) updateUsageStatus(status => status === 'ready' || status === 'refresh-error' ? 'refresh-error' : 'error');
       } finally {
         refreshInFlight = null;
       }
      })();
      return refreshInFlight;
    };
    const scheduleRefresh = () => {
      if (cancelled || refreshTimer !== undefined || !isAppVisible()) return;
      // Coalesce bursts of chat/settings notifications into one history read.
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        void refreshTokenStats();
      }, 250);
    };
    void refreshTokenStats();
    window.addEventListener('eterx_chats_updated', scheduleRefresh);
    window.addEventListener('eterx-settings-updated', scheduleRefresh);
    const unsubscribeVisibility = subscribeVisibleInterval(refreshTokenStats, 5000);
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(refreshTimer);
      window.removeEventListener('eterx_chats_updated', scheduleRefresh);
      window.removeEventListener('eterx-settings-updated', scheduleRefresh);
      unsubscribeVisibility();
    };
  }, [activeTab, isOpen]);

  const persistApiKeyPresence = useCallback((nextApiKeys: Record<string, string>, nextModelApiKeys: Record<string, string>) => {
    const apiKeyPresence = Object.fromEntries(
      Object.entries(nextApiKeys)
        .filter(([, value]) => splitApiKeyPool(value).length > 0)
        .map(([provider]) => [provider, 'configured']),
    );
    const modelApiKeyPresence = Object.fromEntries(
      Object.entries(nextModelApiKeys)
        .filter(([, value]) => splitApiKeyPool(value).length > 0)
        .map(([modelKey]) => [modelKey, 'configured']),
    );
    appStorage.setItem(API_KEY_PRESENCE_STORAGE_KEY, JSON.stringify(apiKeyPresence));
    appStorage.setItem(MODEL_API_KEY_PRESENCE_STORAGE_KEY, JSON.stringify(modelApiKeyPresence));
  }, []);

  const syncApiKeys = useCallback(async (keys: Record<string, string>, silent = false, overrides: ModelOverrides = {}) => {
    const cleanKeys = Object.fromEntries(
      Object.entries(keys)
        .map(([key, value]) => [key, String(value || '').trim()])
        .filter(([, value]) => Boolean(value)),
    );
    const cleanModelOverrides = Object.fromEntries(
      Object.entries(overrides)
        .map(([provider, model]) => [provider, String(model || '').trim()])
        .filter(([provider, model]) => isModelProvider(provider) && Boolean(model)),
    );

    if (!silent) {
      setApiSyncStatus('syncing');
      setApiSyncMessage('Syncing keys with the local EterX runtime...');
    }

    try {
      const res = await fetch('/api/settings/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKeys: cleanKeys,
          modelOverrides: cleanModelOverrides,
          baseURLs: providerBaseURLsRef.current,
          persist: false,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const payload = await res.json();
      if (!res.ok || !payload?.ok) throw new Error(payload?.error || 'Key sync failed');

      setApiProviderStatus(Array.isArray(payload.providers) ? payload.providers : []);
      setApiSyncStatus('synced');
      const modelCount = Array.isArray(payload.modelOverrides)
        ? payload.modelOverrides.filter((item: any) => item?.accepted).length
        : 0;
      setApiSyncMessage(`${ payload.acceptedCount || 0 } key${ payload.acceptedCount === 1 ? '' : 's' } and ${ modelCount } model override${ modelCount === 1 ? '' : 's' } active.`);

    } catch (error: any) {
      setApiSyncStatus('error');
      setApiSyncMessage(error?.message || 'Could not sync API keys.');
    }
  }, []);

  const dispatchRuntimeSync = useCallback(() => {
    const pending = runtimeSyncPendingRef.current;
    runtimeSyncPendingRef.current = null;
    if (!pending) return;

    const selection = appStorage.getItem(CHAT_MODEL_SELECTION_STORAGE_KEY) || AUTO_MODEL_SELECTION;
    const composed = composeRuntimeApiKeys(
      pending.apiKeys,
      pending.modelApiKeys,
      pending.modelEntries,
      [
        selection,
        settings.contextCompactionModelSelection || AUTO_MODEL_SELECTION,
        ...(pending.selectionKeys || []),
      ],
    );
    const run = () => syncApiKeys(composed, false, pending.modelOverrides);
    const queued = runtimeSyncChainRef.current.then(run, run);
    runtimeSyncChainRef.current = queued;
  }, [settings.contextCompactionModelSelection, syncApiKeys]);

  const queueRuntimeSync = useCallback((snapshot: RuntimeSettingsSnapshot, immediate = false) => {
    runtimeSyncPendingRef.current = {
      apiKeys: { ...snapshot.apiKeys },
      modelApiKeys: { ...snapshot.modelApiKeys },
      modelOverrides: { ...snapshot.modelOverrides },
      modelEntries: snapshot.modelEntries.map(entry => ({ ...entry })),
      selectionKeys: snapshot.selectionKeys ? [...snapshot.selectionKeys] : undefined,
    };
    if (runtimeSyncTimerRef.current) clearTimeout(runtimeSyncTimerRef.current);
    if (immediate) {
      dispatchRuntimeSync();
      return;
    }
    runtimeSyncTimerRef.current = setTimeout(() => {
      runtimeSyncTimerRef.current = null;
      dispatchRuntimeSync();
    }, 250);
  }, [dispatchRuntimeSync]);
  const queueRuntimeSyncRef = useRef(queueRuntimeSync);
  queueRuntimeSyncRef.current = queueRuntimeSync;

  const flushRuntimeSync = useCallback(async () => {
    if (runtimeSyncTimerRef.current) {
      clearTimeout(runtimeSyncTimerRef.current);
      runtimeSyncTimerRef.current = null;
    }
    dispatchRuntimeSync();
    await runtimeSyncChainRef.current;
  }, [dispatchRuntimeSync]);

  const performSync = useCallback(async () => {
    if (!keysChangedRef.current && !runtimeSyncPendingRef.current) return;
    keysChangedRef.current = false;
    if (!runtimeSyncPendingRef.current) {
      queueRuntimeSync({
        apiKeys: apiKeysRef.current,
        modelApiKeys: modelApiKeysRef.current,
        modelOverrides: modelOverridesRef.current,
        modelEntries,
      }, true);
    }
    await flushRuntimeSync();
  }, [flushRuntimeSync, modelEntries, queueRuntimeSync]);

  // Load preferences and runtime credentials from the AppData-backed stores.
  useEffect(() => {
    let cancelled = false;
    let loading = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const loadRevision = settingsRevisionRef.current;
    const loadSettings = async () => {
      if (cancelled || loading || runtimeSettingsHydratedRef.current) return;
      loading = true;
      try {
      await appStorageReady;
      // A transient storage failure must never turn an empty in-memory view
      // into a saved empty model/settings snapshot. The storage-ready event
      // below retries synchronization after the durable store recovers.
      if (!isAppStorageLoaded() || cancelled || settingsRevisionRef.current !== loadRevision) return;
      const saved = appStorage.getItem('eterx_settings');
      let nextSettings = normalizeAppSettings(saved ? JSON.parse(saved) : {});
      if (saved) {
        if (!['auto', 'powershell', 'cmd', 'git-bash', 'wsl', 'zsh', 'bash', 'fish', 'sh'].includes(nextSettings.terminalShell)) {
          nextSettings.terminalShell = 'auto';
        }
      }
      const normalizedLiveProvider = normalizeLiveProvider(nextSettings.liveConvoProvider);
      nextSettings.liveConvoProvider = normalizedLiveProvider.value;
      if (!isLiveModelForProvider(normalizedLiveProvider.value, nextSettings.liveConvoModel)) {
        nextSettings.liveConvoModel = 'auto';
      }
      const savedModelOverrides = appStorage.getItem(MODEL_OVERRIDE_STORAGE_KEY);
      const savedProviderBaseURLs = appStorage.getItem(PROVIDER_BASE_URLS_STORAGE_KEY);
      const needsSelectorSchemaMigration = appStorage.getItem(MODEL_SELECTOR_SCHEMA_STORAGE_KEY) !== MODEL_SELECTOR_SCHEMA_VERSION;
      const parsedModelOverrides = savedModelOverrides ? JSON.parse(savedModelOverrides) : {};
      const parsedProviderBaseURLs = savedProviderBaseURLs ? JSON.parse(savedProviderBaseURLs) : {};
      const desktopApi = (window as any)?.electronAPI;
      const folderRuntimeResponse = await fetch('/api/settings/runtime', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
      const folderRuntimePayload = await folderRuntimeResponse.json();
      if (!folderRuntimeResponse.ok || !folderRuntimePayload?.ok || !folderRuntimePayload.settings || typeof folderRuntimePayload.settings !== 'object' || Array.isArray(folderRuntimePayload.settings)) {
        throw new Error('Saved runtime settings could not be loaded.');
      }
      const folderRuntimeSettings = folderRuntimePayload.settings;
      const persistedApiRetries = Number(folderRuntimeSettings?.apiRetries);
      if (Number.isFinite(persistedApiRetries)) {
        nextSettings.maxRetries = Math.max(0, Math.min(3, Math.floor(persistedApiRetries)));
      }
      if (typeof folderRuntimeSettings?.computerUse === 'boolean') {
        nextSettings.computerUse = folderRuntimeSettings.computerUse;
      }
      if (folderRuntimeSettings?.computerControl) {
        nextSettings.computerControl = normalizeComputerControl(folderRuntimeSettings.computerControl);
      }
      if (typeof folderRuntimeSettings?.browserAccess === 'boolean') {
        nextSettings.browserAccess = folderRuntimeSettings.browserAccess;
      }
      if (
        (!saved || !Object.prototype.hasOwnProperty.call(JSON.parse(saved), 'selfImprovementEnabled'))
        && folderRuntimeSettings?.selfImprovement
        && typeof folderRuntimeSettings.selfImprovement === 'object'
      ) {
        nextSettings.selfImprovementEnabled = folderRuntimeSettings.selfImprovement.enabled !== false;
      }
      const secureSettings = typeof desktopApi?.getSecureRuntimeSettings === 'function'
        ? await desktopApi.getSecureRuntimeSettings().catch(() => null)
        : null;
      if (cancelled || settingsRevisionRef.current !== loadRevision) return;
      const secureApiKeys = secureSettings?.available && secureSettings.apiKeys && typeof secureSettings.apiKeys === 'object'
        ? secureSettings.apiKeys
        : null;
      const secureLiveApiKeys = secureSettings?.available && secureSettings.liveApiKeys && typeof secureSettings.liveApiKeys === 'object'
        ? secureSettings.liveApiKeys
        : null;
      const secureModelApiKeys = secureSettings?.available && secureSettings.modelApiKeys && typeof secureSettings.modelApiKeys === 'object'
        ? secureSettings.modelApiKeys
        : null;
      const secureModelOverrides = secureSettings?.available && secureSettings.modelOverrides && typeof secureSettings.modelOverrides === 'object'
        ? secureSettings.modelOverrides
        : null;
      const secureBaseURLs = secureSettings?.available && secureSettings.baseURLs && typeof secureSettings.baseURLs === 'object' && !Array.isArray(secureSettings.baseURLs)
        && Object.keys(secureSettings.baseURLs).length > 0
        ? secureSettings.baseURLs
        : null;
      const secureSearchSettings = secureSettings?.available && secureSettings.search && typeof secureSettings.search === 'object'
        ? secureSettings.search
        : null;
      const secureImageSettings = secureSettings?.available && secureSettings.image && typeof secureSettings.image === 'object'
        ? secureSettings.image
        : null;
      const secureVideoSettings = secureSettings?.available && secureSettings.video && typeof secureSettings.video === 'object'
        ? secureSettings.video
        : null;
      const folderApiKeys = folderRuntimeSettings?.apiKeys && typeof folderRuntimeSettings.apiKeys === 'object'
        ? folderRuntimeSettings.apiKeys
        : null;
      const folderLiveApiKeys = folderRuntimeSettings?.liveApiKeys && typeof folderRuntimeSettings.liveApiKeys === 'object'
        ? folderRuntimeSettings.liveApiKeys
        : null;
      const folderModelApiKeys = folderRuntimeSettings?.modelApiKeys && typeof folderRuntimeSettings.modelApiKeys === 'object'
        ? folderRuntimeSettings.modelApiKeys
        : null;
      const folderModelOverrides = folderRuntimeSettings?.modelOverrides && typeof folderRuntimeSettings.modelOverrides === 'object'
        ? folderRuntimeSettings.modelOverrides
        : null;
      const folderBaseURLs = folderRuntimeSettings && Object.prototype.hasOwnProperty.call(folderRuntimeSettings, 'baseURLs')
        && folderRuntimeSettings.baseURLs && typeof folderRuntimeSettings.baseURLs === 'object' && !Array.isArray(folderRuntimeSettings.baseURLs)
        ? folderRuntimeSettings.baseURLs
        : null;
      const folderSearchSettings = folderRuntimeSettings?.search && typeof folderRuntimeSettings.search === 'object'
        ? folderRuntimeSettings.search
        : null;
      const folderImageSettings = folderRuntimeSettings?.image && typeof folderRuntimeSettings.image === 'object'
        ? folderRuntimeSettings.image
        : null;
      const folderVideoSettings = folderRuntimeSettings?.video && typeof folderRuntimeSettings.video === 'object'
        ? folderRuntimeSettings.video
        : null;
      // The OS-encrypted copy is a migration/recovery fallback. Merging it
      // over the current file resurrects removed keys and stale endpoints.
      const parsedApiKeys = folderApiKeys ?? secureApiKeys ?? {};
      const parsedLiveApiKeys = folderLiveApiKeys ?? secureLiveApiKeys ?? {};
      const parsedModelApiKeys = folderModelApiKeys ?? secureModelApiKeys ?? {};
      const effectiveModelOverrides = folderModelOverrides ?? secureModelOverrides ?? parsedModelOverrides;
      const normalizedApiKeys = parsedApiKeys && typeof parsedApiKeys === 'object'
        ? Object.fromEntries(
          Object.entries(parsedApiKeys as Record<string, unknown>)
            .map(([key, value]) => [key, Array.isArray(value) ? value.filter(item => typeof item === 'string').join('\n') : typeof value === 'string' ? value.trim() : ''])
            .filter(([, value]) => Boolean(value)),
        )
        : {};
      const effectiveSearchSource = folderSearchSettings ?? secureSearchSettings ?? {};
      const effectiveSearchSettings = normalizeSearchSettings(
        { ...effectiveSearchSource, enabled: nextSettings.groundingSearch },
        (folderSearchSettings || secureSearchSettings) ? undefined : normalizedApiKeys.tavily,
      );
      const effectiveImageSource = folderImageSettings ?? secureImageSettings ?? {};
      const effectiveImageSettings = normalizeImageSettings(effectiveImageSource);
      const effectiveVideoSettings = normalizeVideoSettings(folderVideoSettings ?? secureVideoSettings ?? {});
      const normalizedLiveApiKeys = parsedLiveApiKeys && typeof parsedLiveApiKeys === 'object'
        ? Object.fromEntries(
          Object.entries(parsedLiveApiKeys as Record<string, unknown>)
            .map(([key, value]) => [key, Array.isArray(value) ? value.filter(item => typeof item === 'string').join('\n') : typeof value === 'string' ? value.trim() : ''])
            .filter(([, value]) => Boolean(value)),
        )
        : {};
      const normalizedModelApiKeys = parsedModelApiKeys && typeof parsedModelApiKeys === 'object'
        ? Object.fromEntries(
          Object.entries(parsedModelApiKeys as Record<string, unknown>)
            .map(([key, value]) => [key, typeof value === 'string' ? value.trim() : ''])
            .filter(([, value]) => Boolean(value)),
        )
        : {};
      const normalizedModelOverrides = effectiveModelOverrides && typeof effectiveModelOverrides === 'object'
        ? Object.fromEntries(
          Object.entries(effectiveModelOverrides as Record<string, unknown>)
            .map(([provider, model]) => [provider, typeof model === 'string' ? model.trim() : ''])
            .filter(([provider, model]) =>
              isModelProvider(provider)
              && isConcreteModelId(model)
              && !isEmbeddedModelLabel(model)
            ),
        )
        : {};
      settingsRef.current = nextSettings;
      setSettings(nextSettings);
      appStorage.setItem('eterx_settings', JSON.stringify(nextSettings));
      setModelApiKeys(normalizedModelApiKeys);
      appStorage.setItem(MODEL_OVERRIDE_STORAGE_KEY, JSON.stringify(normalizedModelOverrides));
      setModelOverrides(normalizedModelOverrides);
      setApiKeys(normalizedApiKeys);
      modelApiKeysRef.current = normalizedModelApiKeys;
      modelOverridesRef.current = normalizedModelOverrides;
      apiKeysRef.current = normalizedApiKeys;
      searchSettingsRef.current = effectiveSearchSettings;
      setSearchSettings(effectiveSearchSettings);
      imageSettingsRef.current = effectiveImageSettings;
      setImageSettings(effectiveImageSettings);
      videoSettingsRef.current = effectiveVideoSettings;
      setVideoSettings(effectiveVideoSettings);
      setLiveApiKeys(normalizedLiveApiKeys);
      liveApiKeysRef.current = normalizedLiveApiKeys;
      persistApiKeyPresence(normalizedApiKeys, normalizedModelApiKeys);
      const effectiveBaseURLSource = folderBaseURLs ?? secureBaseURLs ?? parsedProviderBaseURLs;
      const effectiveBaseURLs = effectiveBaseURLSource && typeof effectiveBaseURLSource === 'object' && !Array.isArray(effectiveBaseURLSource)
        ? Object.fromEntries(
            Object.entries(effectiveBaseURLSource as Record<string, unknown>)
              .map(([provider, value]) => [provider, typeof value === 'string' ? value.trim() : ''])
              .filter(([provider, value]) => isModelProvider(provider) && Boolean(value)),
          )
        : {};
      providerBaseURLsRef.current = effectiveBaseURLs;
      providerBaseURLDirtyRef.current = folderBaseURLs === null && secureBaseURLs === null && Object.keys(effectiveBaseURLs).length > 0;
      appStorage.setItem(PROVIDER_BASE_URLS_STORAGE_KEY, JSON.stringify(effectiveBaseURLs));
      setProviderBaseURLs(effectiveBaseURLs);

      const needsRuntimeConnectionMigration = (folderApiKeys === null && Object.keys(normalizedApiKeys).length > 0)
        || (folderBaseURLs === null && Object.keys(effectiveBaseURLs).length > 0);
      if (needsSelectorSchemaMigration || needsRuntimeConnectionMigration) {
        const migrationSaved = await persistDesktopRuntimeSettings(
          normalizedApiKeys,
          normalizedModelApiKeys,
          normalizedModelOverrides,
          effectiveBaseURLs,
        );
        if (migrationSaved !== false) {
          appStorage.setItem(MODEL_SELECTOR_SCHEMA_STORAGE_KEY, MODEL_SELECTOR_SCHEMA_VERSION);
        }
      }

      if (cancelled || settingsRevisionRef.current !== loadRevision) return;
      queueRuntimeSyncRef.current({
        apiKeys: normalizedApiKeys,
        modelApiKeys: normalizedModelApiKeys,
        modelOverrides: normalizedModelOverrides,
        modelEntries: readAvailableModelEntries(),
      }, true);
      runtimeSettingsHydratedRef.current = true;
      void refreshSavedModelCatalog();
      } catch (error) {
        console.warn('Could not load runtime settings:', error);
        if (!cancelled && settingsRevisionRef.current === loadRevision) {
          retryTimer = setTimeout(() => { void loadSettings(); }, 3_000);
        }
      } finally {
        loading = false;
      }
    };
    const retryLoad = () => { void loadSettings(); };
    window.addEventListener(FOLDER_STORAGE_READY_EVENT, retryLoad);
    window.addEventListener('focus', retryLoad);
    void loadSettings();
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      window.removeEventListener(FOLDER_STORAGE_READY_EVENT, retryLoad);
      window.removeEventListener('focus', retryLoad);
    };
  }, [persistApiKeyPresence, persistDesktopRuntimeSettings]);

  // Keep an idle Settings panel aligned with another localhost/Electron
  // window. AppData is authoritative; pending edits in this panel are never
  // replaced while the user is actively changing settings.
  useEffect(() => {
    if (hasChanges) return;
    let cancelled = false;
    let loadSequence = 0;
    const readJson = (key: string, fallback: unknown) => {
      try {
        const raw = appStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    };
    const normalizeStringMap = (value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {} as Record<string, string>;
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .map(([key, item]) => [key, Array.isArray(item) ? item.join('\n') : typeof item === 'string' ? item.trim() : ''])
          .filter(([, item]) => Boolean(item)),
      );
    };
    const syncExternalSettings = async () => {
      const sequence = ++loadSequence;
      const loadRevision = settingsRevisionRef.current;
      await appStorageReady;
      if (cancelled || hasChanges || providerBaseURLDirtyRef.current || !isAppStorageLoaded() || !runtimeSettingsHydratedRef.current) return;

      const storedSettings = readJson('eterx_settings', {}) as Record<string, unknown>;
      const storedOverrides = normalizeStringMap(readJson(MODEL_OVERRIDE_STORAGE_KEY, {}));
      const storedBaseURLs = normalizeStringMap(readJson(PROVIDER_BASE_URLS_STORAGE_KEY, {}));

      let runtime: any;
      try {
        const response = await fetch('/api/settings/runtime', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
        const payload = await response.json();
        if (!response.ok || !payload?.ok || !payload.settings || typeof payload.settings !== 'object' || Array.isArray(payload.settings)) return;
        runtime = payload.settings;
      } catch { return; }
      const desktopApi = (window as any)?.electronAPI;
      let secure: any = null;
      try {
        secure = typeof desktopApi?.getSecureRuntimeSettings === 'function'
          ? await desktopApi.getSecureRuntimeSettings()
          : null;
      } catch { }
      if (cancelled || hasChanges || sequence !== loadSequence || settingsRevisionRef.current !== loadRevision) return;
      // Use whole fields from the authoritative file, including empty maps.
      // The encrypted backup must not reintroduce deleted credentials.
      runtime = { ...(secure?.available ? secure : {}), ...runtime };
      const runtimeApiKeys = normalizeStringMap(runtime.apiKeys);
      const runtimeLiveApiKeys = normalizeStringMap(runtime.liveApiKeys);
      const runtimeModelApiKeys = normalizeStringMap(runtime.modelApiKeys);
      const runtimeOverrides = normalizeStringMap(runtime.modelOverrides);
      const runtimeBaseURLs = normalizeStringMap(runtime.baseURLs);
      const runtimeSearchSettings = runtime.search || {};
      const runtimeImageSettings = runtime.image || {};
      const runtimeVideoSettings = runtime.video || {};
      const nextSearchSettings = normalizeSearchSettings(
        runtimeSearchSettings,
        (runtime.search || secure?.search) ? undefined : runtimeApiKeys.tavily,
      );
      const nextImageSettings = normalizeImageSettings(runtimeImageSettings);
      const nextVideoSettings = normalizeVideoSettings(runtimeVideoSettings);
      const nextOverrides = runtime.modelOverrides ? runtimeOverrides : storedOverrides;
      const nextBaseURLs = runtime.baseURLs ? runtimeBaseURLs : storedBaseURLs;
      for (const provider of MODEL_PROVIDER_ORDER) {
        if ((apiKeysRef.current[provider] || '') !== (runtimeApiKeys[provider] || '')
          || normalizeProviderBaseURL(provider, providerBaseURLsRef.current[provider]) !== normalizeProviderBaseURL(provider, nextBaseURLs[provider])) {
          invalidateProviderModelCatalog(provider);
        }
      }
      for (const key of new Set([...Object.keys(modelApiKeysRef.current), ...Object.keys(runtimeModelApiKeys)])) {
        if (modelApiKeysRef.current[key] === runtimeModelApiKeys[key]) continue;
        const entry = parseModelEntryKey(key);
        if (entry) invalidateProviderModelCatalog(entry.provider, undefined, entry.modelId);
      }
      persistApiKeyPresence(runtimeApiKeys, runtimeModelApiKeys);

      const nextAppSettings = normalizeAppSettings({
        ...settingsRef.current, ...storedSettings,
        ...(typeof runtime.computerUse === 'boolean' ? { computerUse: runtime.computerUse } : {}),
        ...(runtime.computerControl ? { computerControl: runtime.computerControl } : {}),
        ...(typeof runtime.browserAccess === 'boolean' ? { browserAccess: runtime.browserAccess } : {}),
      });
      settingsRef.current = nextAppSettings;
      setSettings(nextAppSettings);
      setApiKeys(current => JSON.stringify(current) === JSON.stringify(runtimeApiKeys) ? current : runtimeApiKeys);
      setSearchSettings(current => JSON.stringify(current) === JSON.stringify(nextSearchSettings) ? current : nextSearchSettings);
      setImageSettings(current => JSON.stringify(current) === JSON.stringify(nextImageSettings) ? current : nextImageSettings);
      setVideoSettings(current => JSON.stringify(current) === JSON.stringify(nextVideoSettings) ? current : nextVideoSettings);
      setLiveApiKeys(runtimeLiveApiKeys);
      setModelApiKeys(current => JSON.stringify(current) === JSON.stringify(runtimeModelApiKeys) ? current : runtimeModelApiKeys);
      setModelOverrides(current => JSON.stringify(current) === JSON.stringify(nextOverrides) ? current : nextOverrides);
      setProviderBaseURLs(current => JSON.stringify(current) === JSON.stringify(nextBaseURLs) ? current : nextBaseURLs);
      apiKeysRef.current = runtimeApiKeys;
      searchSettingsRef.current = nextSearchSettings;
      imageSettingsRef.current = nextImageSettings;
      videoSettingsRef.current = nextVideoSettings;
      liveApiKeysRef.current = runtimeLiveApiKeys;
      modelApiKeysRef.current = runtimeModelApiKeys;
      modelOverridesRef.current = nextOverrides;
      providerBaseURLsRef.current = nextBaseURLs;
    };
    const onExternalCommit = (event: Event) => {
      const key = (event as CustomEvent).detail?.key;
      if (isModelCatalogStorageKey(key) || [
        MODEL_THINKING_CAPABILITIES_STORAGE_KEY, MODEL_WIRE_CAPABILITIES_STORAGE_KEY, MODEL_CONTEXT_WINDOWS_STORAGE_KEY,
      ].includes(key)) return;
      void syncExternalSettings();
    };
    window.addEventListener(FOLDER_STORAGE_READY_EVENT, onExternalCommit);
    window.addEventListener('eterx-folder-storage-updated', onExternalCommit);
    window.addEventListener('focus', onExternalCommit);
    return () => {
      cancelled = true;
      window.removeEventListener(FOLDER_STORAGE_READY_EVENT, onExternalCommit);
      window.removeEventListener('eterx-folder-storage-updated', onExternalCommit);
      window.removeEventListener('focus', onExternalCommit);
    };
  }, [hasChanges, persistApiKeyPresence]);

  useEffect(() => {
    const modelKeys = new Set([
      API_KEY_PRESENCE_STORAGE_KEY, MODEL_API_KEY_PRESENCE_STORAGE_KEY,
      PROVIDER_BASE_URLS_STORAGE_KEY, MODEL_CONTEXT_WINDOWS_STORAGE_KEY,
    ]);
    const readModels = (event?: Event) => {
      const key = (event as CustomEvent | undefined)?.detail?.key;
      if (key && !modelKeys.has(key) && !isModelCatalogStorageKey(key)) return;
      setModelEntries(withSubscriptionModels(readAvailableModelEntries()));
    };
    readModels();
    window.addEventListener('eterx-settings-updated', readModels);
    window.addEventListener(FOLDER_STORAGE_READY_EVENT, readModels);
    window.addEventListener('eterx-folder-storage-updated', readModels);
    return () => {
      window.removeEventListener('eterx-settings-updated', readModels);
      window.removeEventListener(FOLDER_STORAGE_READY_EVENT, readModels);
      window.removeEventListener('eterx-folder-storage-updated', readModels);
    };
  }, []);

  useEffect(() => {
    // The initial empty React state must not hide cached catalogs for saved
    // endpoints while the runtime settings request is still in flight.
    if (!runtimeSettingsHydratedRef.current && !providerBaseURLDirtyRef.current) return;
    providerBaseURLsRef.current = providerBaseURLs;
    appStorage.setItem(PROVIDER_BASE_URLS_STORAGE_KEY, JSON.stringify(providerBaseURLs));
    if (!providerBaseURLDirtyRef.current) return;
    if (providerBaseURLSyncTimerRef.current) clearTimeout(providerBaseURLSyncTimerRef.current);
    const snapshot = { ...providerBaseURLs };
    providerBaseURLSyncTimerRef.current = setTimeout(() => {
      providerBaseURLSyncTimerRef.current = null;
      const sync = () => fetch('/api/settings/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseURLs: snapshot }),
        signal: AbortSignal.timeout(10_000),
      }).then(async response => {
        if (!response.ok) return false;
        const runtimeSaved = await persistDesktopRuntimeSettings(
          apiKeysRef.current,
          modelApiKeysRef.current,
          modelOverridesRef.current,
          snapshot,
        );
        if (runtimeSaved === false) return false;
        if (JSON.stringify(providerBaseURLsRef.current) === JSON.stringify(snapshot)) {
          providerBaseURLDirtyRef.current = false;
        }
        return true;
      }).catch(() => {
        providerBaseURLDirtyRef.current = true;
        return false;
      });
      providerBaseURLSyncChainRef.current = providerBaseURLSyncChainRef.current.then(sync, sync);
    }, 250);
    return () => {
      if (providerBaseURLSyncTimerRef.current) {
        clearTimeout(providerBaseURLSyncTimerRef.current);
        providerBaseURLSyncTimerRef.current = null;
      }
    };
  }, [persistDesktopRuntimeSettings, providerBaseURLs]);

  useEffect(() => {
    if (!runtimeSettingsHydratedRef.current) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      await providerBaseURLSyncChainRef.current;
      const saved = await runtimeSettingsWriteRef.current;
      if (!cancelled && saved !== false) void refreshSavedModelCatalog();
    }, 800);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [apiKeys, modelApiKeys, providerBaseURLs]);

  const updateProviderBaseURL = (provider: MainAgentProvider, value: string) => {
    settingsRevisionRef.current += 1;
    providerBaseURLDirtyRef.current = true;
    const next = { ...providerBaseURLsRef.current };
    if (value) next[provider] = value;
    else delete next[provider];
    providerBaseURLsRef.current = next;
    invalidateProviderModelCatalog(provider);
    setProviderBaseURLs(next);
  };

  const flushProviderBaseURLSync = useCallback(async () => {
    const hasPendingTimer = Boolean(providerBaseURLSyncTimerRef.current);
    if (!providerBaseURLDirtyRef.current && !hasPendingTimer) {
      const result = await providerBaseURLSyncChainRef.current;
      if (result !== false) return true;
      // A previous failed request must not permanently poison future update
      // flushes. Mark it dirty and immediately retry the current snapshot.
      providerBaseURLDirtyRef.current = true;
    }
    if (providerBaseURLSyncTimerRef.current) {
      clearTimeout(providerBaseURLSyncTimerRef.current);
      providerBaseURLSyncTimerRef.current = null;
    }
    const snapshot = { ...providerBaseURLsRef.current };
    const sync = () => fetch('/api/settings/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseURLs: snapshot }),
      signal: AbortSignal.timeout(10_000),
    }).then(async response => {
      if (!response.ok) return false;
      const runtimeSaved = await persistDesktopRuntimeSettings(
        apiKeysRef.current,
        modelApiKeysRef.current,
        modelOverridesRef.current,
        snapshot,
      );
      if (runtimeSaved === false) return false;
      if (JSON.stringify(providerBaseURLsRef.current) === JSON.stringify(snapshot)) {
        providerBaseURLDirtyRef.current = false;
      }
      return true;
    }).catch(() => {
      providerBaseURLDirtyRef.current = true;
      return false;
    });
    providerBaseURLSyncChainRef.current = providerBaseURLSyncChainRef.current.then(sync, sync);
    const result = await providerBaseURLSyncChainRef.current;
    return result !== false;
  }, [persistDesktopRuntimeSettings]);

  useEffect(() => {
    return registerDurableFlush(async () => {
      await flushRuntimeSync();
      if (!await flushProviderBaseURLSync()) return false;
      const runtimeSettingsSaved = await runtimeSettingsWriteRef.current.catch(() => false);
      if (runtimeSettingsSaved !== false) return true;
      // Use a complete snapshot for recovery once the saved values are loaded.
      if (!runtimeSettingsHydratedRef.current) return false;
      return persistDesktopRuntimeSettings(
        apiKeysRef.current,
        modelApiKeysRef.current,
        modelOverridesRef.current,
        providerBaseURLsRef.current,
      );
    });
  }, [flushProviderBaseURLSync, flushRuntimeSync, persistDesktopRuntimeSettings]);

  // Fetch active provider key connection status when panel opens
  useEffect(() => {
    if (!isOpen) return;
    const fetchStatus = async () => {
      try {
        const res = await fetch('/api/settings/keys');
        const payload = await res.json();
        if (res.ok && payload.ok) {
          setApiProviderStatus(Array.isArray(payload.providers) ? payload.providers : []);
          setApiSyncStatus('synced');
          const modelCount = Array.isArray(payload.modelOverrides)
            ? payload.modelOverrides.filter((item: any) => item?.accepted).length
            : 0;
          setApiSyncMessage(`${ payload.acceptedCount || 0 } key${ payload.acceptedCount === 1 ? '' : 's' } and ${ modelCount } model override${ modelCount === 1 ? '' : 's' } active.`);
        }
      } catch (e) {
        console.error('Failed to load key status on open:', e);
      }
    };
    void fetchStatus();
  }, [isOpen]);

  const updateSetting = useCallback(<K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    settingsRevisionRef.current += 1;
    // React may evaluate a state updater while rendering. Publish storage and
    // runtime changes from this event handler, never from that updater.
    const commitSetting = () => {
      const safeValue = key === 'followUpBehavior'
        ? (value === 'queue' ? 'queue' : 'steer')
        : value;
      const next = normalizeAppSettings({
        ...settingsRef.current,
        [key]: safeValue,
        ...(key === 'contextWindowSizeSelection' ? { contextWindowSizeSelectionTouched: true } : {}),
      });
      settingsRef.current = next;
      setSettings(next);
      appStorage.setItem('eterx_settings', JSON.stringify(next));
      if (key === 'contextWindowSizeSelection') markContextBudgetEdit();
      broadcastEterxSettingsUpdate(next);
      if (key === 'selfImprovementEnabled') {
        void fetch('/api/settings/self-improvement', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: value !== false }),
        }).catch(error => console.warn('Could not persist self-improvement setting:', error));
      }
      if (key === 'maxRetries') {
        void fetch('/api/settings/runtime', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { apiRetries: next.maxRetries } }),
        }).catch(error => console.warn('Could not persist API retry setting:', error));
      }
      if (key === 'browserAccess') {
        const write = async () => {
          const browserAccess = settingsRef.current.browserAccess;
          try {
            const response = await fetch('/api/settings/runtime', {
              method: 'PUT', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ settings: { browserAccess } }),
              signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok) throw new Error('Browser access could not be saved.');
            if (settingsRef.current.browserAccess === browserAccess) {
              setBrowserRuntimeMessage(browserAccess ? 'Browser control enabled.' : 'Browser control disabled.');
            }
            return true;
          } catch {
            if (settingsRef.current.browserAccess === browserAccess) {
              setBrowserRuntimeMessage('Browser access could not be saved. Save settings again before continuing.');
            }
            return false;
          }
        };
        runtimeSettingsWriteRef.current = runtimeSettingsWriteRef.current.then(write, write);
      }
      if (key === 'computerUse' || key === 'computerControl') {
        setComputerAccessError('');
        const write = async () => {
          const { computerUse, computerControl } = settingsRef.current;
          const current = () => settingsRef.current.computerUse === computerUse
            && JSON.stringify(settingsRef.current.computerControl) === JSON.stringify(computerControl);
          try {
            const response = await fetch('/api/settings/runtime', {
              method: 'PUT', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ settings: { computerUse, computerControl } }),
              signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok) throw new Error('Desktop access could not be saved.');
            if (current()) setComputerAccessError('');
            return true;
          } catch (error) {
            if (current()) {
              setComputerAccessError('Could not save Computer Use settings. Try again. Press Escape to stop an active session.');
            }
            console.warn('Could not persist desktop access:', error);
            return false;
          }
        };
        runtimeSettingsWriteRef.current = runtimeSettingsWriteRef.current.then(write, write);
      }
    };
    if (key === 'theme') {
      transitionEterxTheme(
        value as AppSettings['theme'],
        () => flushSync(commitSetting),
      );
    } else {
      commitSetting();
    }
    setHasChanges(true);
  }, []);

  const updateContextCompactionModelSelection = useCallback((value: string) => {
    updateSetting('contextCompactionModelSelection', value);
    const activeSelection = appStorage.getItem(CHAT_MODEL_SELECTION_STORAGE_KEY) || AUTO_MODEL_SELECTION;
    queueRuntimeSync({
      apiKeys: apiKeysRef.current,
      modelApiKeys: modelApiKeysRef.current,
      modelOverrides: modelOverridesRef.current,
      modelEntries,
      selectionKeys: [activeSelection, value || AUTO_MODEL_SELECTION],
    }, true);
  }, [modelEntries, queueRuntimeSync, updateSetting]);

  const updateContextChatOverride = useCallback((value: string) => {
    if (!selectedContextChatId) return;
    const validSelections = new Set(['global', ...CONTEXT_WINDOW_SIZE_OPTIONS.map(option => option.value)]);
    if (!validSelections.has(value)) return;
    const next = { ...contextChatOverridesRef.current };
    if (value === 'global') delete next[selectedContextChatId];
    else next[selectedContextChatId] = value;
    contextChatOverridesRef.current = next;
    setContextChatOverrides(next);
    appStorage.setItem(CHAT_CONTEXT_WINDOW_OVERRIDES_STORAGE_KEY, JSON.stringify(next));
    markContextBudgetEdit(selectedContextChatId);
    broadcastEterxSettingsUpdate({
      type: 'context-window-overrides-updated',
      chatId: selectedContextChatId,
      contextWindowSizeSelection: value,
    });
    setHasChanges(true);
  }, [selectedContextChatId]);

  const handleClose = useCallback(() => {
    setShowResetConfirm(false);
    void performSync().finally(() => setHasChanges(false));
    onClose();
  }, [performSync, onClose]);

  const openSearchResult = useCallback((result: SettingsSearchResult) => {
    if (result.tab === 'subscription') {
      const provider = NATIVE_PROVIDERS.find(name => result.target.startsWith(name + '-'));
      setSubscriptionProvider(provider ?? (result.target.startsWith('antigravity-') ? 'antigravity' : 'codex'));
    }
    setActiveTab(result.tab);
    setSearchDestination({ ...result });
    onTabChange?.(result.tab);
  }, [onTabChange]);

  const updateApiKey = useCallback((name: string, value: string) => {
    const trimmed = value.trim();
    if (trimmed === (apiKeysRef.current[name] || '')) return;
    settingsRevisionRef.current += 1;
    const next = { ...apiKeysRef.current, [name]: trimmed };
    apiKeysRef.current = next;
    setApiKeys(next);
    persistApiKeyPresence(next, modelApiKeysRef.current);
    invalidateProviderModelCatalog(name, persistDesktopRuntimeSettings(next, modelApiKeysRef.current, modelOverridesRef.current));
    broadcastEterxSettingsUpdate({ type: 'api-keys-updated', apiKeysUpdated: [name] });
    queueRuntimeSync({
      apiKeys: next,
      modelApiKeys: modelApiKeysRef.current,
      modelOverrides: modelOverridesRef.current,
      modelEntries,
    });
    setHasChanges(true);
    keysChangedRef.current = true;
  }, [modelEntries, persistApiKeyPresence, persistDesktopRuntimeSettings, queueRuntimeSync]);

  const updateSearchSettings = useCallback((nextValue: SearchSettings | ((current: SearchSettings) => SearchSettings)) => {
    settingsRevisionRef.current += 1;
    const current = searchSettingsRef.current;
    const next = normalizeSearchSettings(
      typeof nextValue === 'function' ? nextValue(current) : nextValue,
    );
    searchSettingsRef.current = next;
    setSearchSettings(next);
    void persistDesktopRuntimeSettings(apiKeysRef.current, modelApiKeysRef.current, modelOverridesRef.current);
    broadcastEterxSettingsUpdate({ type: 'search-settings-updated', search: next });
    setHasChanges(true);
  }, [persistDesktopRuntimeSettings]);

  const updateImageSettings = useCallback((nextValue: ImageSettings | ((current: ImageSettings) => ImageSettings)) => {
    settingsRevisionRef.current += 1;
    const current = imageSettingsRef.current;
    const next = normalizeImageSettings(typeof nextValue === 'function' ? nextValue(current) : nextValue);
    imageSettingsRef.current = next;
    setImageSettings(next);
    void persistDesktopRuntimeSettings(apiKeysRef.current, modelApiKeysRef.current, modelOverridesRef.current);
    broadcastEterxSettingsUpdate({ type: 'image-settings-updated', image: next });
    setHasChanges(true);
  }, [persistDesktopRuntimeSettings]);

  const checkCodexImageSignIn = useCallback(async () => {
    setCodexImageProbe({ status: 'testing', message: 'Checking local Codex sign-in…' });
    try {
      const response = await fetch('/api/settings/image', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'codex' }),
      });
      const payload = await response.json();
      if (!response.ok || !payload?.ok) throw new Error(payload?.error || 'Could not check Codex sign-in.');
      setCodexImageProbe({ status: 'success', message: payload.result?.message || 'Local sign-in verified.' });
    } catch (error) {
      setCodexImageProbe({ status: 'failed', message: error instanceof Error ? error.message : 'Could not check Codex sign-in.' });
    }
  }, []);

  const updateVideoSettings = useCallback((nextValue: VideoSettings | ((current: VideoSettings) => VideoSettings)) => {
    settingsRevisionRef.current += 1;
    const current = videoSettingsRef.current;
    const next = normalizeVideoSettings(typeof nextValue === 'function' ? nextValue(current) : nextValue);
    videoSettingsRef.current = next;
    setVideoSettings(next);
    void persistDesktopRuntimeSettings(apiKeysRef.current, modelApiKeysRef.current, modelOverridesRef.current);
    broadcastEterxSettingsUpdate({ type: 'video-settings-updated', video: next });
    setHasChanges(true);
  }, [persistDesktopRuntimeSettings]);

  const updateSearchKeyPool = useCallback((provider: SearchProvider, value: string) => {
    updateSearchSettings(current => ({
      ...current,
      apiKeys: { ...current.apiKeys, [provider]: splitApiKeyPool(value).slice(0, 3) },
    }));
  }, [updateSearchSettings]);

  const toggleSearchService = useCallback((provider: SearchProvider, service: SearchService) => {
    updateSearchSettings(current => {
      const currentServices = current.enabledServices[provider] || [...SEARCH_SERVICE_IDS];
      const enabledServices = currentServices.includes(service)
        ? currentServices.filter(item => item !== service)
        : [...currentServices, service];
      return {
        ...current,
        enabledServices: { ...current.enabledServices, [provider]: enabledServices },
      };
    });
  }, [updateSearchSettings]);

  const testSearchConnection = useCallback(async (provider: SearchProvider) => {
    setSearchProbe({ provider, status: 'testing', message: 'Checking live connectivity...' });
    try {
      const response = await fetch('/api/settings/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          key: searchSettingsRef.current.apiKeys[provider]?.[0] || '',
          baseURL: searchSettingsRef.current.baseURLs[provider] || '',
        }),
      });
      const payload = await response.json();
      if (!response.ok || !payload?.ok) throw new Error(payload?.error || 'Connection test failed.');
      setSearchProbe({ provider, status: 'success', message: `${payload.result?.resultCount || 0} live result${payload.result?.resultCount === 1 ? '' : 's'} returned.` });
    } catch (error: any) {
      setSearchProbe({ provider, status: 'failed', message: error?.message || 'Connection test failed.' });
    }
  }, []);

  const toggleSearchFallback = useCallback((provider: SearchProvider) => {
    updateSearchSettings(current => ({
      ...current,
      fallbackProviders: current.fallbackProviders.includes(provider)
        ? current.fallbackProviders.filter(item => item !== provider)
        : [...current.fallbackProviders, provider],
    }));
  }, [updateSearchSettings]);

  const moveSearchFallback = useCallback((provider: SearchProvider, direction: -1 | 1) => {
    updateSearchSettings(current => {
      const index = current.fallbackProviders.indexOf(provider);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= current.fallbackProviders.length) return current;
      const fallbackProviders = [...current.fallbackProviders];
      [fallbackProviders[index], fallbackProviders[target]] = [fallbackProviders[target], fallbackProviders[index]];
      return { ...current, fallbackProviders };
    });
  }, [updateSearchSettings]);

  const updateLiveApiKey = useCallback((name: string, value: string) => {
    const trimmed = value.trim();
    const next = { ...liveApiKeysRef.current };
    if (trimmed) next[name] = trimmed;
    else delete next[name];
    liveApiKeysRef.current = next;
    setLiveApiKeys(next);
    void persistDesktopRuntimeSettings(apiKeysRef.current, modelApiKeysRef.current, modelOverridesRef.current);
    setHasChanges(true);
  }, [persistDesktopRuntimeSettings]);

  useLayoutEffect(() => {
    if (isOpen) return observeSettingsScrollEdges(settingsNavRef.current);
  }, [isOpen]);

  useLayoutEffect(() => {
    if (!isOpen || !settingsBodyRef.current) return;
    settingsBodyRef.current.scrollTop = 0;
    return observeSettingsScrollEdges(settingsBodyRef.current);
  }, [isOpen, activeTab]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    settingsNavRef.current?.querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [isOpen, activeTab]);

  useLayoutEffect(() => {
    if (!isOpen || !searchDestination || searchDestination.tab !== activeTab) return;
    const body = settingsBodyRef.current;
    if (!body) return;

    const findTarget = (name: string) => settingsDialogRef.current?.querySelector<HTMLElement>(
      `[data-settings-search-target="${CSS.escape(name)}"]`,
    );
    const heading = findTarget(SETTINGS_TAB_HEADING);
    const exactTarget = findTarget(searchDestination.target);
    const fallback = searchDestination.fallbackTarget ? findTarget(searchDestination.fallbackTarget) : null;
    const target = exactTarget?.offsetHeight ? exactTarget : fallback || heading;
    if (!target) return;

    if (!body.contains(target)) {
      body.scrollTop = 0;
    } else {
      const targetBounds = target.getBoundingClientRect();
      const offset = targetBounds.top - body.getBoundingClientRect().top;
      body.scrollTop += offset - Math.max(12, (body.clientHeight - targetBounds.height) / 2);
    }
    if (target !== heading) target.dataset.settingsSearchHighlight = 'true';
    target.focus({ preventScroll: true });

    const timeout = window.setTimeout(() => setSearchDestination(null), 2200);
    return () => {
      window.clearTimeout(timeout);
      delete target.dataset.settingsSearchHighlight;
    };
  }, [activeTab, isOpen, searchDestination]);

  // Close on escape
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented
        && !document.querySelector('[data-import-dialog], [data-subscription-dialog], [data-connectors-dialog], [data-settings-select-menu], [data-radix-popper-content-wrapper]')) handleClose();
    };
    if (isOpen) window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, handleClose]);

  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;
    previouslyFocusedElementRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusFrame = window.requestAnimationFrame(() => {
      const dialog = settingsDialogRef.current;
      if (!dialog?.contains(document.activeElement)) dialog?.focus({ preventScroll: true });
    });
    const handleTab = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      if (document.querySelector('[data-import-dialog], [data-subscription-dialog], [data-connectors-dialog], [data-settings-select-menu], [data-radix-popper-content-wrapper]')) return;
      const focusable = Array.from(settingsDialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ) || []).filter(element => element.offsetParent !== null);
      if (!focusable.length) {
        event.preventDefault();
        settingsDialogRef.current?.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === settingsDialogRef.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleTab);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener('keydown', handleTab);
      previouslyFocusedElementRef.current?.focus();
      previouslyFocusedElementRef.current = null;
    };
  }, [isOpen]);

  const activeLiveProvider = getLiveProvider(settings.liveConvoProvider);
  const activeLiveProviderValue = activeLiveProvider.value;
  const activeLiveProviderLabel = activeLiveProvider.label;
  const liveApiKeyProvider = activeLiveProvider.keyProvider;
  const liveApiKeyLabel = activeLiveProvider.label;
  const activeLiveApiKey = liveApiKeys[liveApiKeyProvider] || '';
  const selectedLiveModel = settings.liveConvoModel || 'auto';
  const [liveCatalogRefresh, setLiveCatalogRefresh] = useState(0);
  // Keep a confirmed list on screen when changing the voice or reloading the
  // same connection. Never reuse it for a new key, gateway or agent.
  const sharedLiveKey = activeLiveApiKey ? '' : apiKeys[liveApiKeyProvider];
  const preferredLivePool = activeLiveApiKey ? '' : modelApiKeys[modelEntryKey(activeLiveProvider.provider, selectedLiveModel)];
  const sharedLivePools = activeLiveApiKey ? '' : JSON.stringify(Object.entries(modelApiKeys)
    .filter(([key]) => key.startsWith(activeLiveProvider.provider + ':')));
  const liveBaseURL = providerBaseURLs[activeLiveProvider.provider];
  const liveAgentId = settings.liveConvoAgentId;
  const liveConnection = useMemo(() => ({}),
    [activeLiveProviderValue, activeLiveApiKey, sharedLiveKey, sharedLivePools, preferredLivePool, liveBaseURL, liveAgentId]);
  const liveModels = liveModelCatalog?.connection === liveConnection ? liveModelCatalog.models : undefined;
  const hasLiveModels = Boolean(liveModels?.length);

  useEffect(() => {
    if (!isOpen || activeTab !== 'live-convo' || activeLiveProviderValue === 'model-voice') return;
    const wake = () => {
      if (isAppVisible() && navigator.onLine !== false) setLiveCatalogRefresh(current => current + 1);
    };
    const unsubscribe = subscribeVisibleInterval(wake, 5 * 60_000);
    window.addEventListener('online', wake);
    return () => {
      unsubscribe();
      window.removeEventListener('online', wake);
    };
  }, [activeLiveProviderValue, activeTab, isOpen]);

  useEffect(() => {
    if (!isOpen || activeTab !== 'live-convo' || activeLiveProviderValue === 'model-voice' || hasLiveModels) return;
    setLiveCatalogStatus('loading');
    setLiveCatalogMessage('Loading ' + activeLiveProviderLabel + ' models and voices…');
  }, [isOpen, activeTab, activeLiveProviderValue, activeLiveProviderLabel, hasLiveModels, liveConnection, liveCatalogRefresh, selectedLiveModel]);

  useEffect(() => {
    if (!isOpen || activeTab !== 'live-convo') return;
    if (activeLiveProviderValue === 'model-voice') {
      const loadVoices = () => setSystemLiveVoices(getSystemLiveVoiceOptions());
      loadVoices();
      window.speechSynthesis?.addEventListener('voiceschanged', loadVoices);
      setLiveCatalogStatus('ready');
      setLiveCatalogMessage('Uses models from connected providers. Desktop speech recognition runs locally. Browser speech recognition may use its speech service.');
      return () => window.speechSynthesis?.removeEventListener('voiceschanged', loadVoices);
    }
    const controller = new AbortController();
    const providerValue = activeLiveProviderValue;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const load = async (endpoint: string) => {
        const response = await requestJson(endpoint, {
          signal: controller.signal, method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: providerValue, ...(activeLiveApiKey.trim() ? { key: activeLiveApiKey } : {}),
            agentId: settings.liveConvoAgentId || '', modelId: selectedLiveModel }),
        }, 40_000);
        const payload = await response.json();
        if (!response.ok || !payload?.ok) throw new Error(payload?.error || 'Catalog request failed.');
        return payload;
      };
      const [modelResult, voiceResult] = await Promise.allSettled([
        load('/api/live/models').then(payload => {
          if (!cancelled) setLiveModelCatalog({
            connection: liveConnection,
            models: (Array.isArray(payload.models) ? payload.models : []).map((model: any) => ({
              value: String(model.id || '').trim(), label: String(model.name || model.id || '').trim(),
              tag: model.tag || (payload.source === 'live' ? 'Live API' : 'Catalog'),
              description: String(model.description || model.id || ''),
            })).filter((model: LiveModelOption) => model.value),
          });
          return payload;
        }),
        load('/api/settings/live-voices').then(payload => {
          if (!cancelled) setLiveVoiceCatalog({
            connection: liveConnection, model: selectedLiveModel,
            voices: Array.isArray(payload.voices) ? payload.voices : [],
          });
          return payload;
        }),
      ]);
      if (cancelled) return;
      const failures = [modelResult, voiceResult].flatMap(result => result.status === 'rejected'
        ? [result.reason instanceof Error ? result.reason.message : 'Catalog request failed.'] : []);
      setLiveCatalogStatus(failures.length ? 'error' : 'ready');
      setLiveCatalogMessage(failures.length ? Array.from(new Set(failures)).join(' ')
        : 'Models and voices loaded. Realtime access is confirmed when you start a session.');
    }, 350);
    return () => { cancelled = true; controller.abort(); window.clearTimeout(timer); };
  }, [activeLiveApiKey, activeLiveProviderValue, activeTab, isOpen, liveConnection,
    selectedLiveModel, settings.liveConvoAgentId, liveCatalogRefresh]);

  const liveCatalogOptions = activeLiveProvider.transport === 'model-voice'
    ? [
        { value: 'auto', label: 'Use selected chat model' },
        ...modelEntries.map(entry => ({
          value: modelEntryKey(entry.provider, entry.modelId),
          label: subscriptionModelLabel(entry.provider, entry.modelId) || formatModelName(entry.modelId),
          description: `${PROVIDER_LABEL[entry.provider] || entry.provider} · Saved connection`,
        })),
      ]
    : liveModels || [];
  const resolvedGeminiLiveModel = selectedLiveModel === 'auto'
    ? liveCatalogOptions.find(option => option.value !== 'auto')?.value || ''
    : selectedLiveModel;
  const geminiLiveThinkingLevels = activeLiveProvider.provider === 'gemini'
    ? getGeminiLiveThinkingLevels(resolvedGeminiLiveModel) : [];
  const geminiLiveThinkingOptions = geminiLiveThinkingLevels.length ? [
    { value: 'ultra-low', label: `${geminiLiveThinkingLevels[0][0].toUpperCase()}${geminiLiveThinkingLevels[0].slice(1)} (Lowest latency)` },
    ...(geminiLiveThinkingLevels.includes('medium') ? [{ value: 'balanced', label: 'Medium' }] : []),
    ...(geminiLiveThinkingLevels.includes('high') ? [{ value: 'high-quality', label: 'High' }] : []),
  ] : [];
  // An old preference is never evidence that a connection still offers a model.
  const selectedLiveModelUnavailable = selectedLiveModel !== 'auto' && liveCatalogOptions.length > 0
    && !liveCatalogOptions.some(option => option.value === selectedLiveModel);
  const liveVoiceOptions = activeLiveProvider.transport === 'model-voice' ? systemLiveVoices
    : liveVoiceCatalog?.connection === liveConnection && liveVoiceCatalog.model === selectedLiveModel
      ? liveVoiceCatalog.voices : [];
  const selectedLiveVoice = settings.liveConvoVoice || 'auto';
  const activeLiveVoiceOptions = liveVoiceOptions.length ? liveVoiceOptions
    : [{ value: 'auto', label: 'Auto (Provider default)' }];
  const selectedLiveVoiceUnavailable = selectedLiveVoice !== 'auto' && liveVoiceOptions.length > 0
    && !liveVoiceOptions.some(option => option.value === selectedLiveVoice);

  const providerKeyCount = (provider: string) => {
    const providerKeys = splitApiKeyPool(apiKeys[provider]);
    const modelKeys = modelEntries
      .filter(entry => entry.provider === provider)
      .flatMap(entry => splitApiKeyPool(modelApiKeys[modelEntryKey(entry.provider, entry.modelId)]));
    return Array.from(new Set([...providerKeys, ...modelKeys])).length;
  };
  const providerReady = (provider: string) => providerKeyCount(provider) > 0;
  const providerSync = (provider: string) => apiProviderStatus.find(status => status.provider === provider);
  const selectedModelOption = MAIN_AGENT_MODEL_OPTIONS.find(option => option.id === settings.agentMode) || MAIN_AGENT_MODEL_OPTIONS[0];
  const activeProvider = (selectedModelOption?.provider || 'gemini') as MainAgentProvider;
  const selectedContextChat = contextChats.find(chat => chat.id === selectedContextChatId) || null;
  const selectedContextChatBudget = selectedContextChatId
    ? contextChatOverrides[selectedContextChatId] || 'global'
    : 'global';
  const contextChatMaximum = (chat: ContextChatSummary | null): number => {
    if (!chat) return 0;
    if (!chat.provider || !chat.modelId) return chat.modelMaximum;
    let discovered = 0;
    try {
      discovered = normalizeContextWindow(JSON.parse(appStorage.getItem(MODEL_CONTEXT_WINDOWS_STORAGE_KEY) || '{}')?.[
        modelEntryKey(chat.provider, chat.modelId)
      ]) || 0;
    } catch { }
    return discovered || chat.modelMaximum || resolveModelContextWindow(chat.provider, chat.modelId);
  };
  const selectedChatBudget = resolveContextWindowBudget(
    resolveSavedContextBudget(settings, selectedContextChatBudget), contextChatMaximum(selectedContextChat),
  );
  const effectiveSelectedChatWindow = selectedChatBudget.configuredContextWindow;
  const selectedChatLimitNote = contextWindowLimitNote(selectedChatBudget.requestedContextWindow, selectedChatBudget.modelContextWindow);
  const activeContextChat = contextChats.find(chat => chat.id === activeContextChatId) || null;
  const globalContextBudget = resolveContextWindowBudget(resolveSavedContextBudget(settings), contextChatMaximum(activeContextChat));
  const globalContextLimitNote = contextWindowLimitNote(globalContextBudget.requestedContextWindow, globalContextBudget.modelContextWindow);
  const selectedApiProvider = selectedApiProviderValue || activeProvider;
  const selectedApiProviderLabel = PROVIDER_LABEL[selectedApiProvider] || selectedApiProvider;
  const selectedApiProviderSync = providerSync(selectedApiProvider);
  const selectedApiProviderPoolValue = `provider:${selectedApiProvider}`;
  const apiPoolEntries = useMemo(() => [
    {
      value: selectedApiProviderPoolValue,
      label: 'Provider pool',
      description: `Any ${selectedApiProviderLabel} model`,
      isProviderPool: true,
    },
    ...modelEntries.filter(entry => entry.provider === selectedApiProvider).map(entry => ({
      value: modelEntryKey(entry.provider, entry.modelId),
      label: formatModelName(entry.modelId),
      description: 'Model-specific keys',
      isProviderPool: false,
    })),
  ], [modelEntries, selectedApiProvider, selectedApiProviderLabel, selectedApiProviderPoolValue]);
  const selectedApiPoolEntry =
    apiPoolEntries.find(entry => entry.value === selectedApiModelValue) ||
    apiPoolEntries[0];
  const selectedApiPoolValue = selectedApiPoolEntry?.isProviderPool
    ? apiKeys[selectedApiProvider] || ''
    : modelApiKeys[selectedApiPoolEntry?.value || ''] || '';

  useEffect(() => {
    if (!apiPoolEntries.some(entry => entry.value === selectedApiModelValue)) {
      setSelectedApiModelValue(selectedApiProviderPoolValue);
    }
  }, [apiPoolEntries, selectedApiProviderPoolValue, selectedApiModelValue]);

  const updateModelApiKey = useCallback((modelKey: string, value: string) => {
    const entry = parseModelEntryKey(modelKey);
    if (!entry || value.trim() === (modelApiKeysRef.current[modelKey] || '')) return;
    settingsRevisionRef.current += 1;
    const next = { ...modelApiKeysRef.current };
    const cleanValue = value.trim();
    if (cleanValue) next[modelKey] = cleanValue;
    else delete next[modelKey];
    modelApiKeysRef.current = next;
    setModelApiKeys(next);
    persistApiKeyPresence(apiKeysRef.current, next);
    invalidateProviderModelCatalog(entry.provider,
      persistDesktopRuntimeSettings(apiKeysRef.current, next, modelOverridesRef.current), entry.modelId);
    broadcastEterxSettingsUpdate({ type: 'model-api-keys-updated', modelKey });
    queueRuntimeSync({
      apiKeys: apiKeysRef.current,
      modelApiKeys: next,
      modelOverrides: modelOverridesRef.current,
      modelEntries,
    });
    setHasChanges(true);
    keysChangedRef.current = true;
  }, [modelEntries, persistApiKeyPresence, persistDesktopRuntimeSettings, queueRuntimeSync]);

  if (typeof document === 'undefined') return null;

  const TabHeading = standalone ? 'h1' : 'h2';
  const enterTransition = { duration: reduceMotion ? 0 : 0.2, ease: settingsEase };
  const exitTransition = { duration: reduceMotion ? 0 : 0.14, ease: settingsEase };
  const panelOffset = reduceMotion || standalone ? 0 : 6;

  return createPortal(
    <>
      <AnimatePresence>
        {isOpen && (
          <SettingsOverlay chrome={nativeChrome} standalone={standalone}>
            {!standalone && (
              <motion.div
                aria-hidden="true"
                initial={reduceMotion ? false : { opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0, transition: exitTransition }}
                transition={enterTransition}
                className={settingsPanelStyles.backdrop}
                onClick={handleClose}
              />
            )}
            {!standalone && nativeChrome.isNative && (
              <div
                className={settingsPanelStyles.modalDragStrip}
                data-settings-drag="true"
                aria-hidden="true"
              />
            )}

            {/* Panel */}
            <motion.div
              ref={settingsDialogRef}
              role={standalone ? undefined : 'dialog'}
              aria-label={standalone ? undefined : 'Settings'}
              aria-modal={standalone ? undefined : true}
              tabIndex={-1}
              initial={reduceMotion ? false : { opacity: standalone ? 0.86 : 0, y: panelOffset }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: panelOffset, transition: exitTransition }}
              transition={enterTransition}
              data-standalone={standalone}
              data-native={nativeChrome.isNative ? 'true' : 'false'}
              data-platform={nativeChrome.platform}
              className={`eterx-settings-dialog ${settingsPanelStyles.dialog}`}
            >
              <aside className={settingsPanelStyles.sidebar}>
                {standalone && nativeChrome.isNative && (
                  <div className={settingsPanelStyles.sidebarDragTop} data-settings-drag="true" aria-hidden="true" />
                )}
                <SettingsSearch tabs={SETTINGS_TABS} activeTab={activeTab} onSelect={openSearchResult} />

                <div className={`eterx-settings-scroll-frame eterx-settings-nav-frame ${settingsPanelStyles.navFrame}`}>
                  <nav ref={settingsNavRef} aria-label="Settings sections" className={`eterx-scrollbar ${settingsPanelStyles.navigation}`}>
                    {SETTINGS_NAV_GROUPS.map((group, groupIndex) => (
                      <div
                        key={group.label ?? `group-${groupIndex}`}
                        className={settingsPanelStyles.navGroup}
                        role={group.label ? 'group' : undefined}
                        aria-labelledby={group.label ? `settings-nav-group-${groupIndex}` : undefined}
                      >
                        {group.label && (
                          <div id={`settings-nav-group-${groupIndex}`} className={settingsPanelStyles.navGroupLabel}>
                            {group.label}
                          </div>
                        )}
                        {group.tabIds.map(tabId => {
                          const tab = SETTINGS_TABS.find(item => item.id === tabId);
                          if (!tab) return null;
                          return (
                            <button
                              key={tab.id}
                              type="button"
                              aria-current={activeTab === tab.id ? 'page' : undefined}
                              onClick={() => {
                                setSearchDestination(null);
                                setActiveTab(tab.id);
                                onTabChange?.(tab.id);
                              }}
                              className={settingsPanelStyles.tab}
                            >
                              <tab.icon size={15} strokeWidth={1.75} aria-hidden="true" />
                              <span>{tab.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </nav>
                </div>

                <div className={settingsPanelStyles.sidebarFooter}>
                  <button
                    type="button"
                    aria-current={activeTab === 'profile' ? 'page' : undefined}
                    onClick={() => {
                      setSearchDestination(null);
                      setActiveTab('profile');
                      onTabChange?.('profile');
                    }}
                    className={settingsPanelStyles.sidebarProfileButton}
                    title="Profile & activity"
                  >
                    <IdentityAvatar identity="local-user" name={settings.userName || 'You'} size={24} />
                    <span className={settingsPanelStyles.sidebarProfileName}>
                      {settings.userName?.trim() || 'Profile'}
                    </span>
                  </button>
                </div>

              </aside>

              <div className={settingsPanelStyles.content} data-tab={activeTab}>
                <header className={settingsPanelStyles.topbar} data-settings-drag={standalone && nativeChrome.isNative ? 'true' : undefined}>
                  <div className={settingsPanelStyles.topbarInner} data-settings-drag={standalone && nativeChrome.isNative ? 'true' : undefined}>
                    <div className={settingsPanelStyles.breadcrumb} data-settings-drag={standalone && nativeChrome.isNative ? 'true' : undefined}>
                      <span data-settings-drag={standalone && nativeChrome.isNative ? 'true' : undefined}>Settings</span>
                      <span aria-hidden="true" className={settingsPanelStyles.breadcrumbSlash} data-settings-drag={standalone && nativeChrome.isNative ? 'true' : undefined}>/</span>
                      <TabHeading data-settings-search-target={SETTINGS_TAB_HEADING} tabIndex={-1} className={settingsPanelStyles.title}>
                        {SETTINGS_TABS.find(tab => tab.id === activeTab)?.label}
                      </TabHeading>
                    </div>
                    <div className={settingsPanelStyles.headerActions}>
                      {activeTab === 'tokens' && (
                        <div data-settings-search-target="token-count" tabIndex={-1} className={settingsPanelStyles.headerControl}>
                          <span>Show token count</span>
                          <Toggle label="Show token count" enabled={settings.showTokenCount} onChange={value => updateSetting('showTokenCount', value)} />
                        </div>
                      )}
                      <button type="button" className={settingsPanelStyles.closeButton} aria-label="Close settings" title="Close settings" onClick={handleClose}>
                        <X width={16} height={16} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </header>

                {/* Scrollable Body */}
                <div className="eterx-settings-scroll-frame relative flex min-h-0 flex-1">
                  <div ref={settingsBodyRef} className={`eterx-scrollbar ${settingsPanelStyles.body}`}>
                    <SettingsSearchTargetContext.Provider value={searchDestination?.tab === activeTab ? searchDestination.target : null}>
                    <div key={activeTab} className={settingsPanelStyles.column}>

                      {/* ═══ GENERAL TAB ═══ */}
                      {activeTab === 'general' && (
                        <div>
                          <SectionHeader title="Work mode" />
                          <p className={settingsPanelStyles.sectionIntro}>Choose how EterX handles tasks and works with your workspace.</p>
                          <div data-settings-search-target="work-mode" tabIndex={-1} role="group" aria-label="Work mode" className={`eterx-settings-stack ${settingsPanelStyles.workModes}`}>
                            {[
                              { id: 'everyday' as const, title: 'General', description: 'Work directly with the agent on planning, writing, and everyday tasks.', icon: SquareCheck },
                              { id: 'specialist' as const, title: 'Autonomous', description: 'A proxy agent coordinates with the main agent to complete larger goals.', icon: Sparkle },
                            ].map(mode => {
                              const selected = settings.workMode === mode.id;
                              return (
                                <button
                                  key={mode.id}
                                  type="button"
                                  aria-pressed={selected}
                                  onClick={() => updateSetting('workMode', mode.id)}
                                  className={settingsPanelStyles.modeOption}
                                >
                                  <mode.icon size={16} strokeWidth={1.75} aria-hidden="true" className={settingsPanelStyles.rowIcon} />
                                  <span className="min-w-0 flex-1">
                                    <span className="eterx-setting-label block">{mode.title}</span>
                                    <span className="eterx-setting-description block">{mode.description}</span>
                                  </span>
                                  <span aria-hidden="true" className={settingsPanelStyles.modeIndicator} />
                                </button>
                              );
                            })}
                          </div>

                          <SectionHeader title="Composer" />
                          <p id="settings-send-prompt-hint" className={settingsPanelStyles.sectionIntro}>
                            Press <kbd className={settingsPanelStyles.promptKey}>
                              <span aria-hidden="true">↓</span>
                              <span className="sr-only">Down Arrow</span>
                            </kbd> at the end of your draft to add a line in either mode.
                          </p>
                          <SettingsStack>
                            <SendPromptRadioRows
                              value={settings.promptEnterBehavior}
                              describedBy="settings-send-prompt-hint"
                              onChange={value => updateSetting('promptEnterBehavior', value)}
                            />
                            <SettingsStackRow
                              title="Follow-up behavior"
                              description="Queue follow-ups while EterX runs or steer the current run."
                              onReset={settings.followUpBehavior !== 'steer' ? () => updateSetting('followUpBehavior', 'steer') : undefined}
                              resetLabel="Reset follow-up behavior to Steer"
                            >
                              <SelectControl
                                ariaLabel="Follow-up behavior"
                                width="w-[196px] max-w-full"
                                value={settings.followUpBehavior}
                                onChange={(value) => updateSetting('followUpBehavior', value === 'queue' ? 'queue' : 'steer')}
                                options={[
                                  { value: 'steer', label: 'Steer' },
                                  { value: 'queue', label: 'Queue' },
                                ]}
                              />
                            </SettingsStackRow>
                            <SettingsAdvanced targets={['Code review']}>
                              <SettingsStackRow
                                title="Code review"
                                description="Start review in the current chat when possible or launch a separate review chat."
                                onReset={settings.codeReviewMode !== 'inline' ? () => updateSetting('codeReviewMode', 'inline') : undefined}
                                resetLabel="Reset code review mode to Inline"
                              >
                                <SelectControl
                                  ariaLabel="Code review"
                                  width="w-[196px] max-w-full"
                                  value={settings.codeReviewMode}
                                  onChange={(value) => updateSetting('codeReviewMode', value === 'detached' ? 'detached' : 'inline')}
                                  options={[
                                    { value: 'inline', label: 'Inline' },
                                    { value: 'detached', label: 'Detached' },
                                  ]}
                                />
                              </SettingsStackRow>
                            </SettingsAdvanced>
                          </SettingsStack>

                          <SectionHeader title="Chat" />
                          <SettingsStack>
                            <SettingsStackRow title="Show thinking in container" description="Display a separate expandable card for thinking details in chat.">
                              <Toggle label="Show thinking in container" enabled={settings.showThinkingInContainer} onChange={value => updateSetting('showThinkingInContainer', value)} />
                            </SettingsStackRow>
                          </SettingsStack>

                          <SectionHeader title="Permissions" />
                          <SettingsStack>
                            <SettingsStackRow title="Default to full access" description="Hide the permissions button in all chats. Chats use their saved permission mode when available and Full access otherwise.">
                              <Toggle label="Default to full access" enabled={settings.alwaysFullAccess} onChange={value => updateSetting('alwaysFullAccess', value)} />
                            </SettingsStackRow>
                            <div data-settings-search-target="standalone-computer-use" tabIndex={-1}>
                              <SettingsStackRow title="Computer Use" description="Show the Computer Use button above Usage. Start a desktop task without a chat. Control agent access separately in Computer use.">
                                <Toggle label="Computer Use" enabled={settings.computerControl.standalone}
                                  onChange={standalone => updateSetting('computerControl', { ...settings.computerControl, standalone })} />
                              </SettingsStackRow>
                              {computerAccessError && <p data-tone="danger" className="eterx-setting-description px-[18px] pb-3 -mt-2 text-[var(--settings-danger)]" role="alert">{computerAccessError}</p>}
                            </div>
                          </SettingsStack>

                          <SectionHeader title="Workspace & terminal" />
                          <SettingsStack>
                            <SettingsStackRow
                              title="Default open destination"
                              description="Where files and folders open by default."
                              onReset={settings.openDestination !== DEFAULT_SETTINGS.openDestination ? () => updateSetting('openDestination', DEFAULT_SETTINGS.openDestination) : undefined}
                              resetLabel="Reset default open destination"
                            >
                              <SelectControl
                                ariaLabel="Default open destination"
                                value={settings.openDestination}
                                onChange={(value) => updateSetting('openDestination', value as AppSettings['openDestination'])}
                                options={[
                                  { value: 'eterx', label: 'Default workspace' },
                                  { value: 'workspace', label: 'Active workspace' },
                                  { value: 'last', label: 'Last used' },
                                ]}
                              />
                            </SettingsStackRow>
                            <SettingsStackRow
                              title="Integrated terminal shell"
                              description="Smart automatically selects the best available shell for this operating system."
                              onReset={settings.terminalShell !== 'auto' ? () => updateSetting('terminalShell', 'auto') : undefined}
                              resetLabel="Reset terminal shell to Smart"
                            >
                              <SelectControl
                                ariaLabel="Integrated terminal shell"
                                value={settings.terminalShell}
                                onChange={(value) => updateSetting('terminalShell', value as AppSettings['terminalShell'])}
                                options={terminalShellOptions}
                              />
                            </SettingsStackRow>
                            <SettingsAdvanced targets={['Scratch workspace retention']}>
                              <SettingsStackRow
                                title="Scratch workspace retention"
                                description="Delete temporary workspace files after this many days from creation. Applies to new workspaces; active agents and open terminals delay cleanup. Chat history is kept."
                                onReset={settings.scratchRetentionDays !== DEFAULT_SCRATCH_RETENTION_DAYS ? () => updateSetting('scratchRetentionDays', DEFAULT_SCRATCH_RETENTION_DAYS) : undefined}
                                resetLabel="Reset scratch workspace retention"
                              >
                                <ScratchRetentionControl value={settings.scratchRetentionDays} onChange={days => updateSetting('scratchRetentionDays', days)} />
                              </SettingsStackRow>
                            </SettingsAdvanced>
                          </SettingsStack>

                          <SectionHeader title="Background companion" />
                          <SettingsStack>
                            <SettingsStackRow title="Keep EterX running after closing" description="Close the last window to the system tray. Reopen EterX to see the latest work. Choose Quit EterX to stop everything.">
                              <div className="flex items-center gap-3">
                                <span className={settingsPanelStyles.rowStatus} data-active={Boolean(gatewayConfig?.keepRuntime && gatewayRunning)}>{gatewayConfig?.keepRuntime ? gatewayRunning ? 'Running' : 'On' : 'Off'}</span>
                                <Toggle label="Keep EterX running after closing" enabled={Boolean(gatewayConfig?.keepRuntime)} onChange={value => void saveBackgroundMode('runtime', value)} />
                              </div>
                            </SettingsStackRow>
                            <SettingsStackRow title="Continue active chats in background" description="Keep chats running after closing the last window. With Remote Access and background mode enabled, chats stay available to paired devices even when this switch is off.">
                              <Toggle label="Continue active chats in background" enabled={Boolean(gatewayConfig?.keepActive)} onChange={value => void saveBackgroundMode('chats', value)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Run scheduled chats in background" description="Wake due tasks, create or continue their full chats, and record every run while the window is hidden.">
                              <Toggle label="Run scheduled chats in background" enabled={Boolean(gatewayConfig?.keepScheduled)} onChange={value => void saveBackgroundMode('schedules', value)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Start background companion at sign-in" description="Resume enabled background chats, channels, and due schedules automatically on Windows, macOS, or Linux.">
                              <Toggle label="Start background companion at sign-in" enabled={Boolean(gatewayConfig?.launchAtLogin)} onChange={value => void saveBackgroundMode('login', value)} />
                            </SettingsStackRow>
                          </SettingsStack>

                          <SectionHeader title="Memory & learning" />
                          <SettingsStack>
                            <SettingsStackRow
                              title="Self-improvement"
                              description="Learn a durable model of how you work, plus reusable strategies, failure boundaries, tool affordances, and procedures from completed experience. Turning this off pauses both learning and learned guidance without deleting anything."
                              info="A restricted reflection model reviews observable task trajectories after a run. Learned policies are scoped, reversible guidance: they cannot rewrite EterX's core prompt, safety rules, permissions, or tools. Re-enable this later to continue from the same accumulated experience."
                            >
                              <div className="flex items-center gap-3">
                                <span className={settingsPanelStyles.rowStatus} data-active={settings.selfImprovementEnabled}>
                                  {settings.selfImprovementEnabled ? 'Learning' : 'Paused'}
                                </span>
                                <Toggle
                                  label="Self-improvement"
                                  enabled={settings.selfImprovementEnabled}
                                  onChange={value => updateSetting('selfImprovementEnabled', value)}
                                />
                              </div>
                            </SettingsStackRow>
                            <SettingsStackRow
                              title="Synapse Graph"
                              description="Optional local graph memory for topic continuity, tool evidence, and verified file changes. Existing context and memory systems continue to work when this is off."
                              info="Synapse Graph is off by default. Turn it on only if you want EterX to add its local graph-based context routing to agent runs."
                            >
                              <div className="flex items-center gap-3">
                                <span className={settingsPanelStyles.rowStatus} data-active={settings.synapseGraphEnabled}>
                                  {settings.synapseGraphEnabled ? 'On' : 'Off'}
                                </span>
                                <Toggle label="Synapse Graph" enabled={settings.synapseGraphEnabled} onChange={value => updateSetting('synapseGraphEnabled', value)} />
                              </div>
                            </SettingsStackRow>
                          </SettingsStack>

                          <SectionHeader title="Notifications" />
                          <SettingsStack>
                            <SettingsStackRow
                              title="Turn completion notifications"
                              description="Get notified when long-running agent work completes."
                              onReset={settings.completionNotifications !== DEFAULT_SETTINGS.completionNotifications ? () => updateSetting('completionNotifications', DEFAULT_SETTINGS.completionNotifications) : undefined}
                              resetLabel="Reset turn completion notifications"
                            >
                              <SelectControl
                                ariaLabel="Turn completion notifications"
                                width="w-[196px] max-w-full"
                                value={settings.completionNotifications}
                                onChange={(value) => updateSetting('completionNotifications', value as AppSettings['completionNotifications'])}
                                options={[
                                  { value: 'always', label: 'Always' },
                                  { value: 'important', label: 'Important only' },
                                  { value: 'never', label: 'Never' },
                                ]}
                              />
                            </SettingsStackRow>
                          </SettingsStack>

                          <SectionHeader title="About" />
                          <SettingsStack>
                            <SettingsStackRow title="Open source licenses" description="Third-party notices for bundled dependencies.">
                              <SoftButton
                                onClick={() => {
                                  const url = 'https://github.com/harshilsoni5666/EterX-Agent/blob/main/LICENSE';
                                  if ((window as any).electronAPI?.openExternal) (window as any).electronAPI.openExternal(url);
                                  else window.open(url, '_blank', 'noopener,noreferrer');
                                }}
                              >
                                View
                                <ExternalLink size={13} aria-hidden="true" />
                              </SoftButton>
                            </SettingsStackRow>
                          </SettingsStack>
                        </div>
                      )}

                      {activeTab === 'voice' && (
                        <div>
                          <VoiceAudioSettings
                            microphoneId={settings.microphoneDeviceId}
                            outputId={settings.audioOutputDeviceId}
                            onMicrophoneChange={value => updateSetting('microphoneDeviceId', value)}
                            onOutputChange={value => updateSetting('audioOutputDeviceId', value)}
                            Select={ModernSelect}
                          >
                            <SettingsStackRow title="Live microphone" description="Start Live with microphone input enabled." searchTarget="mic-input">
                              <Toggle label="Live microphone" enabled={settings.liveConvoAudioInput !== false} onChange={value => updateSetting('liveConvoAudioInput', value)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Live speakers" description="Start Live with voice playback enabled." searchTarget="speaker-output">
                              <Toggle label="Live speakers" enabled={settings.liveConvoAudioOutput !== false} onChange={value => updateSetting('liveConvoAudioOutput', value)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Live sound cues" description="Play connection and tool sounds in Agent Live." searchTarget="voice-sound-cues">
                              <Toggle label="Live sound cues" enabled={settings.liveAudioCues !== false} onChange={value => updateSetting('liveAudioCues', value)} />
                            </SettingsStackRow>
                          </VoiceAudioSettings>
                          <SectionHeader title="Speech recognition" />
                          <SpeechModelSettings
                            language={settings.dictationLanguage}
                            modelId={settings.dictationModel}
                            onLanguageChange={value => updateSetting('dictationLanguage', value)}
                            onModelChange={value => updateSetting('dictationModel', value)}
                            Select={ModernSelect}
                          />
                        </div>
                      )}

                      {activeTab === 'import' && <ImportSettings />}

                      {activeTab === 'appearance' && (
                        <div className={appearanceStyles.appearance}>
                          <SettingsStack>
                            <SettingsStackRow title="Theme" description="System follows your device’s appearance." tall>
                              <ThemePreviewSelector
                                value={settings.theme}
                                onChange={(value) => updateSetting('theme', value)}
                              />
                            </SettingsStackRow>

                            <SettingsStackRow
                              title="UI density"
                              description="Adjust spacing and text size."
                              onReset={settings.fontSize !== DEFAULT_SETTINGS.fontSize ? () => updateSetting('fontSize', DEFAULT_SETTINGS.fontSize) : undefined}
                              resetLabel="Reset UI density to Default"
                            >
                              <SelectControl
                                ariaLabel="UI density"
                                value={settings.fontSize}
                                width="w-[var(--appearance-control-width)] max-w-full"
                                onChange={(value) => updateSetting('fontSize', value as AppSettings['fontSize'])}
                                options={[
                                  { value: 'compact', label: 'Compact' },
                                  { value: 'default', label: 'Default' },
                                  { value: 'comfortable', label: 'Comfortable' },
                                ]}
                              />
                            </SettingsStackRow>
                          </SettingsStack>
                          <div>
                            <SectionHeader title="Workspace folder" />
                            <SettingsStack>
                              <WorkspaceFolderSettings sources={workspaceSources} scope={workspaceScope} />
                            </SettingsStack>
                          </div>
                          <div>
                            <SectionHeader title="Focus sidebar" />
                            <SettingsStack>
                              <SettingsStackRow
                                title="Working shelf"
                                description="Group active runs into a dedicated collapsible Working shelf at the bottom of the Focus list."
                              >
                                <Toggle
                                  label="Working shelf"
                                  enabled={desktopSidebarPreferences.workingShelfEnabled}
                                  onChange={value => updateDesktopSidebarPreferences({ workingShelfEnabled: value })}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Group active chats by project"
                                description="Organize Focus Attention chats under collapsible project folders."
                              >
                                <Toggle
                                  label="Group active chats by project"
                                  enabled={desktopSidebarPreferences.groupFocusByProject}
                                  onChange={value => updateDesktopSidebarPreferences({ groupFocusByProject: value })}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Slim Settled & Snoozed rows"
                                description="Use compact single-line rows for Settled and Snoozed threads."
                              >
                                <Toggle
                                  label="Slim Settled and Snoozed rows"
                                  enabled={desktopSidebarPreferences.slimShelvesEnabled}
                                  onChange={value => updateDesktopSidebarPreferences({ slimShelvesEnabled: value })}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Two-line chat titles"
                                description="Wrap longer thread titles onto two lines on Focus cards."
                              >
                                <Toggle
                                  label="Two-line chat titles"
                                  enabled={desktopSidebarPreferences.titleWrapTwoLines}
                                  onChange={value => updateDesktopSidebarPreferences({ titleWrapTwoLines: value })}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Compact cards"
                                description="Tighten Focus card padding and use icon-only hover actions."
                              >
                                <Toggle
                                  label="Compact cards"
                                  enabled={desktopSidebarPreferences.compactRows}
                                  onChange={value => updateDesktopSidebarPreferences({ compactRows: value })}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Show unsent drafts"
                                description="Highlight threads with unsent composer drafts in Focus mode."
                              >
                                <Toggle
                                  label="Show unsent drafts"
                                  enabled={desktopSidebarPreferences.showUnsentDrafts}
                                  onChange={value => updateDesktopSidebarPreferences({ showUnsentDrafts: value })}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Sort Focus threads by"
                                description="Ordering used inside Pinned, Attention, and project folders."
                              >
                                <SelectControl
                                  ariaLabel="Sort Focus threads by"
                                  value={desktopSidebarPreferences.sortFocusBy}
                                  width="w-[var(--appearance-control-width)] max-w-full"
                                  onChange={value => updateDesktopSidebarPreferences({
                                    sortFocusBy: value as typeof desktopSidebarPreferences.sortFocusBy,
                                  })}
                                  options={[
                                    { value: 'updated', label: 'Recent activity' },
                                    { value: 'created', label: 'Created date' },
                                    { value: 'title', label: 'Title (A–Z)' },
                                  ]}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Auto-settle inactive threads"
                                description="Automatically move older Attention threads to Settled after inactivity."
                              >
                                <SelectControl
                                  ariaLabel="Auto-settle inactive threads"
                                  value={desktopSidebarPreferences.autoSettleAfterDays === null ? 'off' : String(desktopSidebarPreferences.autoSettleAfterDays)}
                                  width="w-[var(--appearance-control-width)] max-w-full"
                                  onChange={value => updateDesktopSidebarPreferences({
                                    autoSettleAfterDays: value === 'off' ? null : Number(value),
                                  })}
                                  options={[
                                    { value: 'off', label: 'Off' },
                                    { value: '3', label: 'After 3 days' },
                                    { value: '7', label: 'After 7 days' },
                                    { value: '14', label: 'After 14 days' },
                                    { value: '30', label: 'After 30 days' },
                                  ]}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Auto-settle on PR merge"
                                description="Move linked Attention threads to Settled when their pull request is merged."
                              >
                                <Toggle
                                  label="Auto-settle on PR merge"
                                  enabled={desktopSidebarPreferences.autoSettleOnPrMerge}
                                  onChange={value => updateDesktopSidebarPreferences({ autoSettleOnPrMerge: value })}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Keep open PR threads active"
                                description="Prevent inactivity auto-settle while a linked pull request remains open."
                              >
                                <Toggle
                                  label="Keep open PR threads active"
                                  enabled={desktopSidebarPreferences.autoSettleKeepPullRequests}
                                  onChange={value => updateDesktopSidebarPreferences({ autoSettleKeepPullRequests: value })}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Confirm before deleting threads"
                                description="Show a confirmation dialog before deleting chats from batch or row actions."
                              >
                                <Toggle
                                  label="Confirm before deleting threads"
                                  enabled={desktopSidebarPreferences.confirmDelete}
                                  onChange={value => updateDesktopSidebarPreferences({ confirmDelete: value })}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Reset Focus sidebar layout"
                                description="Restore default Focus card density, shelves, and auto-settle rules."
                              >
                                <SoftButton onClick={() => updateDesktopSidebarPreferences(DEFAULT_DESKTOP_SIDEBAR_PREFERENCES)}>
                                  Reset to defaults
                                </SoftButton>
                              </SettingsStackRow>
                            </SettingsStack>
                          </div>
                          <div>
                            <SectionHeader title="Composer" />
                            <SettingsStack>
                              <SettingsStackRow
                                title="Send button color"
                                description="Choose the color for the active send button in the message composer."
                                tall
                              >
                                <ComposerButtonColorPicker
                                  kind="send"
                                  value={settings.sendButtonColor}
                                  onChange={value => updateSetting('sendButtonColor', value)}
                                />
                              </SettingsStackRow>
                              <SettingsStackRow
                                title="Stop button color"
                                description="Choose the color for the stop button while a response is running."
                                tall
                              >
                                <ComposerButtonColorPicker
                                  kind="stop"
                                  value={settings.stopButtonColor}
                                  onChange={value => updateSetting('stopButtonColor', value)}
                                />
                              </SettingsStackRow>
                            </SettingsStack>
                          </div>
                          <div>
                            <SectionHeader title="Work Panel" />
                            <SettingsStack>
                              <SettingsStackRow
                                title="Work Panel items"
                                description="Choose what the Work Panel shows (including Machine load for CPU, memory, and disk). Right-click the panel for this same list or drag a section to reorder it."
                                onReset={!isDefaultPanelLayout(workPanelLayout) ? resetWorkPanelLayout : undefined}
                                resetLabel="Reset Work Panel items to default"
                              >
                                <WorkPanelItemsControl
                                  showMachineLoad={Boolean(hasDesktopMachines)}
                                  triggerClassName={`eterx-settings-select-trigger ${settingsPanelStyles.selectTrigger} w-[var(--appearance-control-width)] max-w-full`}
                                />
                              </SettingsStackRow>
                            </SettingsStack>
                          </div>
                          <div>
                            <SectionHeader title="Readability" />
                            <SettingsStack>
                              <SettingsStackRow title="Contrast" description="Make interface text and borders more distinct.">
                                <ContrastControl value={settings.uiContrast} onChange={value => updateSetting('uiContrast', value)} />
                              </SettingsStackRow>
                              <SettingsStackRow title="Diff colors" description="Choose a palette for additions, deletions, and change counts." tall>
                                <DiffPalettePicker value={settings.diffPalette} onChange={value => updateSetting('diffPalette', value)} />
                              </SettingsStackRow>
                            </SettingsStack>
                          </div>
                        </div>
                      )}

                      {/* ═══ AGENT TAB ═══ */}
                      {activeTab === 'context' && (
                        <div>
                          <SectionHeader
                            title="Context compaction"
                            badge={settings.contextCompactionEnabled ? 'Active' : 'Off'}
                            tone={settings.contextCompactionEnabled ? 'success' : undefined}
                            info="Compaction runs only at a safe iteration boundary, creates a continuation capsule with the selected model, and resumes the same chat run automatically."
                          />
                          <SettingsStack>
                            <SettingsStackRow
                              title="Automatic compaction"
                              description="Compact a chat before its active model reaches the critical part of its context window. When disabled, history remains uncompressed until the provider limit is reached."
                            >
                              <Toggle label="Automatic compaction" enabled={settings.contextCompactionEnabled} onChange={value => updateSetting('contextCompactionEnabled', value)} />
                            </SettingsStackRow>
                            <SettingsStackRow
                              title="Context window size"
                              description={globalContextLimitNote
                                ? `Current chat: ${globalContextLimitNote}.`
                                : "Sets the working context budget used by the live counter and compaction thresholds. It never exceeds the selected model's actual limit."}
                              info="Untouched settings follow the active model's full supported window. Choose a smaller fixed budget only when you intentionally want a per-request context cap."
                            >
                              <ModernSelect
                                ariaLabel="Context window size"
                                value={settings.contextWindowSizeSelection}
                                onChange={value => updateSetting('contextWindowSizeSelection', value)}
                                className="w-[260px] max-w-full"
                                options={CONTEXT_WINDOW_SIZE_OPTIONS}
                              />
                            </SettingsStackRow>
                            <SettingsStackRow
                              title="Compaction model"
                              description="Used only to create the continuation capsule. Auto follows the model selected for the active chat run."
                              info="The compaction request uses the chosen model’s configured connection."
                            >
                              <ModernSelect
                                ariaLabel="Compaction model"
                                value={settings.contextCompactionModelSelection}
                                onChange={updateContextCompactionModelSelection}
                                className="w-[260px] max-w-full"
                                options={[
                                  {
                                    value: AUTO_MODEL_SELECTION,
                                    label: 'Auto (active chat model)',
                                    description: 'Uses the model running the current chat unless you explicitly choose another.',
                                  },
                                  ...modelEntries.map(entry => ({
                                    value: modelEntryKey(entry.provider, entry.modelId),
                                    label: subscriptionModelLabel(entry.provider, entry.modelId) || formatModelName(entry.modelId),
                                    description: PROVIDER_LABEL[entry.provider] || entry.provider,
                                  })),
                                ]}
                              />
                            </SettingsStackRow>
                          </SettingsStack>

                          <SectionHeader
                            title="Custom instructions"
                            info="These supplement the built-in loss-aware state-transfer prompt without replacing its continuity requirements."
                          />
                          <div className="rounded-xl border border-[var(--settings-border)] bg-[var(--settings-surface)] p-4">
                            <textarea
                              data-settings-search-target="compaction-instructions"
                              aria-label="Context compaction instructions"
                              value={settings.contextCompactionInstructions}
                              onChange={event => updateSetting('contextCompactionInstructions', event.target.value.slice(0, 12000))}
                              placeholder="Add details the context compactor should preserve or emphasize..."
                              rows={6}
                              className={`${settingsPanelStyles.field} min-h-[144px] w-full resize-y rounded-lg px-3.5 py-3 text-[13px] leading-6 transition-colors`}
                            />
                            <div className="mt-2 flex items-center justify-between text-[11.5px] text-[var(--settings-subtle)]">
                              <span>Applied to every model-generated capsule.</span>
                              <span className="tabular-nums">{settings.contextCompactionInstructions.length.toLocaleString()} / 12,000</span>
                            </div>
                          </div>

                          <SectionHeader
                            title="Per-chat context"
                            info="Overrides are stored by exact chat ID. Selecting a larger budget here never changes any other chat."
                          />
                          <div data-settings-search-target="chat-context" tabIndex={-1} className="rounded-xl border border-[var(--settings-border)] bg-[var(--settings-surface)] p-4">
                            {contextChats.length > 0 ? (
                              <div className="space-y-4">
                                <div>
                                  <div className="mb-2 text-[12px] font-medium text-[var(--settings-muted)]">Chat</div>
                                  <ModernSelect
                                    ariaLabel="Select chat"
                                    value={selectedContextChatId}
                                    onChange={setSelectedContextChatId}
                                    className="w-full"
                                    placeholder={contextChatsLoading ? 'Loading chats…' : 'Select a chat'}
                                    options={contextChats.map(chat => ({
                                      value: chat.id,
                                      label: chat.title,
                                      description: `${compactTokenLabel(chat.usedTokens)} used${chat.id === activeContextChatId ? ' · Current chat' : ''}`,
                                    }))}
                                  />
                                </div>
                                <div>
                                  <div className="mb-2 text-[12px] font-medium text-[var(--settings-muted)]">Context budget for this chat</div>
                                  <ModernSelect
                                    ariaLabel="Context budget for this chat"
                                    value={selectedContextChatBudget}
                                    onChange={updateContextChatOverride}
                                    className="w-full"
                                    options={[
                                      {
                                        value: 'global',
                                        label: 'Use global default',
                                        description: `Currently ${CONTEXT_WINDOW_SIZE_OPTIONS.find(option => option.value === settings.contextWindowSizeSelection)?.label || 'Model maximum (default)'}`,
                                      },
                                      ...CONTEXT_WINDOW_SIZE_OPTIONS,
                                    ]}
                                  />
                                </div>
                                {selectedContextChat && (
                                  <div className="grid grid-cols-2 gap-2.5">
                                    <div className="rounded-lg border border-[var(--settings-border)] bg-[var(--settings-control)] px-3.5 py-2.5">
                                      <div className="text-[11px] font-medium text-[var(--settings-subtle)]">Current usage</div>
                                      <div className="mt-0.5 text-[14px] font-semibold tabular-nums text-[var(--settings-text)]">{compactTokenLabel(selectedContextChat.usedTokens)}</div>
                                    </div>
                                    <div className="rounded-lg border border-[var(--settings-border)] bg-[var(--settings-control)] px-3.5 py-2.5">
                                      <div className="text-[11px] font-medium text-[var(--settings-subtle)]">Effective budget</div>
                                      <div className="mt-0.5 text-[14px] font-semibold tabular-nums text-[var(--settings-text)]">
                                        {effectiveSelectedChatWindow > 0
                                          ? `${formatExactContextTokens(effectiveSelectedChatWindow)} tokens`
                                          : 'Model limit not available yet'}
                                      </div>
                                    </div>
                                  </div>
                                )}
                                <p className="text-[12px] leading-5 text-[var(--settings-muted)]">
                                  {selectedChatLimitNote ? `${selectedChatLimitNote}. ` : ''}
                                  Applies at the next safe request boundary for this chat, including an active run.
                                </p>
                              </div>
                            ) : (
                              <div className="flex min-h-[96px] items-center justify-center text-center text-[12.5px] text-[var(--settings-muted)]">
                                {contextChatsLoading ? 'Loading chats…' : 'Start a chat to configure its individual context budget.'}
                              </div>
                            )}
                          </div>

                          <SectionHeader title="Runtime behavior" />
                          <SettingsStack>
                            <SettingsStackRow title="Adaptive protection" description="Compaction normally uses the low-to-mid 90% range of the selected chat window. It starts earlier only when measured model or tool growth predicts the very next cycle would cross the 96% safety boundary." />
                            <SettingsStackRow title="Adaptive retention" description="Information-dense work keeps a larger verbatim tail. Exact references, constraints, failures, tool continuity, and next actions are preserved in the capsule." />
                            <SettingsStackRow title="Per-chat isolation" description="Capsules, locks, counters, and retry state are keyed by the exact chat ID." />
                            <SettingsStackRow title="Safe boundary" description="Compaction starts between model iterations, never during a tool call, file edit, stream, or approval." />
                            <SettingsStackRow title="Automatic resume" description="The same active run continues immediately with its capsule and recent protocol-safe tail." />
                          </SettingsStack>
                        </div>
                      )}

                      {(activeTab === 'profile' || activeTab === 'tokens') && (
                        <div className={activeTab === 'tokens' ? 'flex min-h-0 flex-1 flex-col' : undefined}>
                          {activeTab === 'profile' ? <SettingsProfile
                            name={settings.userName || ''}
                            onNameChange={value => updateSetting('userName', value)}
                            stats={tokenStats}
                            loading={tokenUsageStatus.profile === 'loading'}
                            error={tokenUsageStatus.profile === 'error' ? 'Unable to load activity. Retrying automatically…'
                              : tokenUsageStatus.profile === 'refresh-error' ? 'Unable to refresh. Showing the last loaded activity.' : ''}
                          /> : (() => {
                              const loading = tokenUsageStatus.tokens === 'loading';
                              const loadFailed = tokenUsageStatus.tokens === 'error';
                              const selected = tokenChats.find(chat => chat.id === selectedTokenChatId) || tokenChats[0];
                              const hoverChat = (
                                event: React.MouseEvent,
                                value: number,
                                recentRunUsage: number,
                                model: string,
                                date: string,
                                details: {
                                  scope: 'chat' | 'action';
                                  promptTokens: number;
                                  cachedTokens: number;
                                  uncachedPromptTokens: number;
                                  outputTokens: number;
                                },
                              ) => setHoveredToken({
                                value,
                                recentRunUsage,
                                model,
                                date,
                                ...details,
                                x: event.clientX,
                                y: event.clientY,
                              });
                              return <>
                              <span className="sr-only" role="status">{loading ? 'Loading token usage…' : ''}</span>
                              <div aria-busy={loading} className="flex min-h-[340px] flex-1 flex-col overflow-hidden rounded-xl border border-[var(--settings-border)] bg-[var(--settings-surface)]">
                                <div data-settings-search-target="chat-token-usage" tabIndex={-1} className="eterx-settings-token-list flex min-h-0 flex-1 flex-col p-2">
                                  <div className="px-3 py-2 text-[11px] font-medium tracking-[0.02em] text-[var(--settings-subtle)]">All chats</div>
                                  <SettingsScrollList className="pr-1" frameClassName="flex-1" enabled={!loading}>
                                    {loading ? <TokenUsageRowsSkeleton showCounts={settings.showTokenCount} />
                                      : loadFailed ? <div role="status" className="px-3 py-8 text-center text-[13px] text-[var(--settings-muted)]">Unable to load token usage. Retrying automatically…</div>
                                      : tokenChats.length > 0 ? tokenChats.map(chat => (
                                      <button key={chat.id} type="button" onClick={event => { setSelectedTokenChatId(chat.id); hoverChat(event, chat.totalTokens, chat.recentRunUsage, chat.model, new Date(chat.updatedAt || Date.now()).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }), { scope: 'chat', promptTokens: chat.promptTokens, cachedTokens: chat.cachedTokens, uncachedPromptTokens: chat.uncachedPromptTokens, outputTokens: chat.outputTokens }); }} onMouseEnter={event => hoverChat(event, chat.totalTokens, chat.recentRunUsage, chat.model, new Date(chat.updatedAt || Date.now()).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }), { scope: 'chat', promptTokens: chat.promptTokens, cachedTokens: chat.cachedTokens, uncachedPromptTokens: chat.uncachedPromptTokens, outputTokens: chat.outputTokens })} onMouseLeave={() => setHoveredToken(null)} className={`mb-1 flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-left transition-colors ${selectedTokenChatId === chat.id ? 'bg-[var(--settings-selected)] text-[var(--settings-text)]' : 'text-[var(--settings-text)] hover:bg-[var(--settings-surface-hover)]'}`}>
                                        <span className="min-w-0 truncate text-[13px]">{chat.title}</span>
                                        {settings.showTokenCount && <span className="shrink-0 inline-flex items-center gap-1.5 text-[11px] tabular-nums text-[var(--settings-muted)]" title="Provider-reported input and output tokens"><span>Input {formatTokenMetric(chat.promptTokens)}</span><span className="text-[var(--settings-subtle)]" aria-hidden="true">·</span><span>Output {formatTokenMetric(chat.outputTokens)}</span></span>}
                                      </button>
                                    )) : <div className="px-3 py-8 text-center text-[13px] text-[var(--settings-muted)]">No saved chats yet.</div>}
                                  </SettingsScrollList>
                                </div>
                                <div data-settings-search-target="action-token-usage" tabIndex={-1} className="eterx-settings-token-list flex min-h-0 flex-1 flex-col border-t border-[var(--settings-divider)] p-2">
                                  <div className="flex min-h-[34px] items-center justify-between px-3 py-2"><span className="text-[11px] font-medium tracking-[0.02em] text-[var(--settings-subtle)]">Action usage</span>{!loading && !loadFailed && <span className="max-w-[55%] truncate text-[12px] text-[var(--settings-muted)]">{selected?.title || 'Choose a chat'}</span>}</div>
                                  <SettingsScrollList className="pr-1" frameClassName="flex-1" enabled={!loading}>
                                    {loading ? <TokenUsageRowsSkeleton actions showCounts={settings.showTokenCount} />
                                      : loadFailed ? <div className="px-3 py-8 text-center text-[13px] text-[var(--settings-muted)]">Unable to load action usage.</div>
                                      : selected?.actions?.length ? selected.actions.slice().reverse().map(action => (
                                      <button key={action.id} type="button" onClick={event => hoverChat(event, action.tokens, action.tokens, action.model, action.label, { scope: 'action', promptTokens: action.promptTokens, cachedTokens: action.cachedTokens, uncachedPromptTokens: action.uncachedPromptTokens, outputTokens: action.outputTokens })} onMouseEnter={event => hoverChat(event, action.tokens, action.tokens, action.model, action.label, { scope: 'action', promptTokens: action.promptTokens, cachedTokens: action.cachedTokens, uncachedPromptTokens: action.uncachedPromptTokens, outputTokens: action.outputTokens })} onMouseLeave={() => setHoveredToken(null)} className="mb-1 flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-[var(--settings-surface-hover)]">
                                        <span className="min-w-0 truncate"><span className="mr-2 normal-case text-[10.5px] tracking-[0.02em] text-[var(--settings-subtle)]">{action.kind.charAt(0).toUpperCase() + action.kind.slice(1).toLowerCase()}</span><span className="text-[13px] text-[var(--settings-text)]">{action.label}</span></span>
                                        {settings.showTokenCount && <span className="shrink-0 inline-flex items-center gap-1.5 text-[11px] tabular-nums text-[var(--settings-muted)]" title="Provider-reported input and output tokens"><span>Input {formatTokenMetric(action.promptTokens)}</span><span className="text-[var(--settings-subtle)]" aria-hidden="true">·</span><span>Output {formatTokenMetric(action.outputTokens)}</span></span>}
                                      </button>
                                    )) : <div className="px-3 py-8 text-center text-[13px] text-[var(--settings-muted)]">No recorded actions for this chat.</div>}
                                  </SettingsScrollList>
                                </div>
                              </div>
                              {!loading && !loadFailed && hoveredToken?.model && (
                                <div
                                  role="tooltip"
                                  data-settings-floating="true"
                                  className="pointer-events-none fixed z-[100060] w-max max-w-[260px] rounded-xl border border-[var(--settings-border-strong)] bg-[var(--settings-menu)] px-3.5 py-2.5 text-[12px] text-[var(--settings-text)] shadow-[var(--settings-menu-shadow)]"
                                  style={{
                                    left: Math.max(12, Math.min(hoveredToken.x + 12, window.innerWidth - 272)),
                                    top: hoveredToken.y > 220 ? hoveredToken.y - 178 : Math.min(hoveredToken.y + 14, window.innerHeight - 180),
                                  }}
                                >
                                <div className="space-y-1">
                                  <div className="flex justify-between gap-6"><span>Processed</span><strong>{formatTokenMetric(hoveredToken.value)}</strong></div>
                                  {hoveredToken.scope !== 'action' && <div className="flex justify-between gap-6"><span>Recent run</span><strong>{formatTokenMetric(hoveredToken.recentRunUsage || 0)}</strong></div>}
                                  <div className="flex justify-between gap-6"><span>Input</span><strong>{formatTokenMetric(hoveredToken.promptTokens || 0)}</strong></div>
                                  {hoveredToken.cachedTokens || hoveredToken.uncachedPromptTokens ? <>
                                    <div className="flex justify-between gap-6"><span>Uncached input</span><strong>{formatTokenMetric(hoveredToken.uncachedPromptTokens || 0)}</strong></div>
                                    <div className="flex justify-between gap-6"><span>Cached input</span><strong>{formatTokenMetric(hoveredToken.cachedTokens || 0)}</strong></div>
                                  </> : <div className="flex justify-between gap-6"><span>Cache</span><strong>Not reported</strong></div>}
                                  <div className="flex justify-between gap-6"><span>Output</span><strong>{formatTokenMetric(hoveredToken.outputTokens || 0)}</strong></div>
                                  <div className="flex justify-between gap-6"><span>Model</span><strong className="max-w-[140px] truncate">{formatModelName(hoveredToken.model)}</strong></div>
                                </div>
                              </div>)}
                              </>;
                            })()}
                        </div>
                      )}

                      {activeTab === 'configuration' && (
                        <div>


                          <SectionHeader title="Runtime checks" />
                          <SettingsStack>
                            <SettingsStackRow title="Critic verification" description="Run a verification pass before delivery for higher-risk work.">
                              <Toggle label="Critic verification" enabled={settings.criticEnabled} onChange={v => updateSetting('criticEnabled', v)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Stream responses" description="Show agent output as it is generated.">
                              <Toggle label="Stream responses" enabled={settings.streamResponses} onChange={v => updateSetting('streamResponses', v)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Grounding search" description="Allow current web search when the task needs up-to-date facts.">
                              <Toggle label="Grounding search" enabled={settings.groundingSearch} onChange={v => { updateSetting('groundingSearch', v); updateSearchSettings(current => ({ ...current, enabled: v })); }} />
                            </SettingsStackRow>
                          </SettingsStack>

                          <SectionHeader title="Sub-agents" />
                          <SettingsStack>
                            <SettingsStackRow title="Auto sub-agent spawning" description="Allow EterX to run parallel helper agents when a task benefits from it.">
                              <Toggle label="Auto sub-agent spawning" enabled={settings.autoSubAgents} onChange={v => updateSetting('autoSubAgents', v)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Auto-open Work Panel" description="Open the Work Panel when a sub-agent starts for quick navigation.">
                              <Toggle label="Auto-open Work Panel" enabled={settings.autoOpenWorkPanelOnSubAgentSpawn} onChange={v => updateSetting('autoOpenWorkPanelOnSubAgentSpawn', v)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Concurrent sub-agents" description="Requested helper count per parallel spawn; available resources remain the practical constraint.">
                              <div className="flex items-center gap-2.5">
                                <input
                                  type="number"
                                  min={1}
                                  max={20}
                                  step={1}
                                  value={settings.maxSubAgents}
                                  aria-label="Concurrent sub-agents"
                                  onChange={event => {
                                    const next = Number(event.target.value);
                                    if (Number.isFinite(next) && next >= 1) {
                                      updateSetting('maxSubAgents', Math.min(20, Math.floor(next)));
                                    }
                                  }}
                                  onBlur={event => {
                                    const raw = Number(event.target.value);
                                    const clamped = Number.isFinite(raw) ? Math.max(1, Math.min(20, Math.floor(raw))) : 1;
                                    if (clamped !== settings.maxSubAgents) updateSetting('maxSubAgents', clamped);
                                  }}
                                  className={`${settingsPanelStyles.field} h-[34px] w-16 rounded-lg px-2.5 text-right text-[13px] tabular-nums`}
                                />
                                <span className="text-[12px] text-[var(--settings-muted)]">agents</span>
                              </div>
                            </SettingsStackRow>
                          </SettingsStack>


                        </div>
                      )}

                      {activeTab === 'subscription' && (
                        <SubscriptionProviders provider={subscriptionProvider} onSelect={setSubscriptionProvider} />
                      )}

                      {activeTab === 'api' && (
                        <div>
                          <SectionHeader
                            title="API connections"
                            badge={apiSyncStatus === 'synced' ? 'Saved' : undefined}
                            tone={apiSyncStatus === 'synced' ? 'success' : undefined}
                          />
                          <SettingsStack>
                            <SettingsStackRow
                              title="Provider"
                              description="Choose the API provider this key pool connects to."
                              info="This controls which provider-wide pool you are editing. For example, every Gemini model can use the Gemini provider pool."
                            >
                              <ProviderSelect
                                ariaLabel="API provider"
                                value={selectedApiProvider}
                                onChange={(value) => {
                                  if (!isModelProvider(value)) return;
                                  setSelectedApiProviderValue(value);
                                  setSelectedApiModelValue(`provider:${value}`);
                                }}
                                className="w-[224px] max-w-full"
                                providers={MODEL_PROVIDER_ORDER}
                              />
                            </SettingsStackRow>
                            <SettingsStackRow
                              title="API base URL"
                              description="Use the default endpoint or enter the URL for a gateway or local server."
                            >
                              <div className="flex w-full max-w-[320px] items-center gap-2">
                                <input
                                  aria-label="API base URL"
                                  value={providerBaseURLs[selectedApiProvider] || ''}
                                  onChange={event => updateProviderBaseURL(selectedApiProvider, event.target.value)}
                                  placeholder={selectedApiProvider === 'custom' ? 'https://host.example/v1' : 'Use provider default'}
                                  spellCheck={false}
                                  className={`${settingsPanelStyles.field} h-[34px] min-w-0 flex-1 rounded-lg px-3 text-[12px] font-mono transition-colors`}
                                />
                                {providerBaseURLs[selectedApiProvider] && (
                                  <SoftButton onClick={() => updateProviderBaseURL(selectedApiProvider, '')}>Default</SoftButton>
                                )}
                              </div>
                            </SettingsStackRow>
                            <SettingsStackRow
                              title="API keys"
                              description="Add a provider key to load its available models automatically in the chat picker."
                              info="A model-specific key pool takes priority for that model."
                              tall
                            >
                              <ApiKeyPoolEditor
                                key={`${selectedApiProvider}-${selectedApiPoolEntry.value}`}
                                provider={selectedApiProvider}
                                testBaseURL={providerBaseURLs[selectedApiProvider] || ''}
                                providerLabel={selectedApiPoolEntry.isProviderPool ? `${selectedApiProviderLabel} provider pool` : selectedApiPoolEntry.label}
                                value={selectedApiPoolValue}
                                sync={selectedApiPoolEntry.isProviderPool ? selectedApiProviderSync : undefined}
                                minRows={1}
                                onChange={(nextValue) => {
                                  if (selectedApiPoolEntry.isProviderPool) {
                                    updateApiKey(selectedApiProvider, nextValue);
                                  } else {
                                    updateModelApiKey(selectedApiPoolEntry.value, nextValue);
                                  }
                                }}
                                scopeControl={
                                  <div className="flex items-center gap-2">
                                    <InfoHint text="Choose a model to give it a separate key pool." />
                                    <ModernSelect
                                      ariaLabel="Key pool scope"
                                      value={selectedApiPoolEntry.value}
                                      onChange={(value) => setSelectedApiModelValue(value)}
                                      placeholder="Provider pool"
                                      className="w-[230px] max-w-full"
                                      options={apiPoolEntries}
                                    />
                                  </div>
                                }
                              />
                            </SettingsStackRow>
                            <SettingsStackRow title="Export model catalog" description="Download the models available in EterX, including connected subscriptions.">
                              <SoftButton onClick={exportModelCatalog}>Export model catalog</SoftButton>
                            </SettingsStackRow>
                          </SettingsStack>

                          {apiSyncStatus === 'error' && <p className="mt-2 text-[12px] text-[var(--settings-danger)]" role="status">{apiSyncMessage}</p>}

                          <SectionHeader title="Service APIs" />
                          <SettingsStack>
                            <SettingsStackRow
                              title="API retries"
                              description="Choose how many complete passes the runtime may make through the configured provider key pool."
                              info="None makes one pass. Each retry adds one more full pass; failed keys become eligible again in the next pass."
                            >
                              <ModernSelect
                                ariaLabel="API retries"
                                value={String(settings.maxRetries)}
                                onChange={value => updateSetting('maxRetries', Number(value))}
                                className="w-[220px] max-w-full"
                                options={API_RETRY_OPTIONS}
                              />
                            </SettingsStackRow>
                            <SettingsStackRow title="Code platform" description="GitHub token enables repository-aware actions when needed." tall>
                              <ApiKeyPoolEditor
                                provider="github"
                                providerLabel="GitHub"
                                value={apiKeys.github || ''}
                                sync={providerSync('github')}
                                minRows={1}
                                onChange={(nextValue) => updateApiKey('github', nextValue)}
                              />
                            </SettingsStackRow>
                          </SettingsStack>
                        </div>
                      )}

                      {/* ═══ LIVE CONVO TAB ═══ */}
                      {activeTab === 'live-convo' && (
                        <div>
                          <SectionHeader
                            title="Live Convo"
                            badge={settings.liveConvoEnabled ? 'On' : 'Off'}
                            tone={settings.liveConvoEnabled ? 'success' : undefined}
                            info="Choose a native realtime provider, or speak to any configured model through the agent runtime."
                          />
                          <SettingsStack>
                            <SettingsStackRow
                              title="Live Convo Engine"
                              description="Enable the real-time Agent Live Convo audio and streaming session."
                            >
                              <Toggle
                                label="Live Convo Engine"
                                enabled={settings.liveConvoEnabled ?? true}
                                onChange={(v) => updateSetting('liveConvoEnabled', v)}
                              />
                            </SettingsStackRow>

                            <SettingsStackRow
                              title="Live Provider"
                              description="Use a native voice provider or a model from a connected API or subscription."
                              info="Any configured model uses local desktop dictation and system speech. Native providers use their own realtime audio transports."
                            >
                              <ModernSelect
                                ariaLabel="Live provider"
                                value={activeLiveProvider.value}
                                onChange={(val) => {
                                  updateSetting('liveConvoProvider', val);
                                  updateSetting('liveConvoModel', 'auto');
                                  updateSetting('liveConvoVoice', 'auto');
                                }}
                                className="w-[248px] max-w-full"
                                options={LIVE_PROVIDER_OPTIONS.map(option => ({
                                  value: option.value,
                                  label: option.label,
                                  description: option.description,
                                  tag: option.supportsVision ? 'Vision' : undefined,
                                }))}
                              />
                            </SettingsStackRow>

                            <SettingsStackRow
                              title="Live Model"
                              description={selectedLiveModelUnavailable ? 'The saved model is unavailable. Choose another model from this connection.' : activeLiveProvider.transport === 'model-voice' ? 'Choose a model from a connected API provider or subscription.' : 'Choose a realtime model offered by this provider.'}
                              info={activeLiveProvider.transport === 'model-voice' ? 'Use selected chat model follows your chat picker selection. Tool use depends on the model and server capabilities.' : `Models are loaded for ${activeLiveProvider.label} and never fall back to another provider.`}
                            >
                              <ModernSelect
                                ariaLabel="Live model"
                                value={settings.liveConvoModel || 'auto'}
                                onChange={(val) => updateSetting('liveConvoModel', val)}
                                className="w-[260px] max-w-full"
                                placeholder={selectedLiveModelUnavailable ? 'Model unavailable — choose another' : (settings.liveConvoModel || 'auto') === 'auto' ? 'Auto' : 'Load available models'}
                                options={liveCatalogOptions}
                              />
                            </SettingsStackRow>

                            <SettingsStackRow
                              title="Voice Persona"
                              description={selectedLiveVoiceUnavailable ? 'The saved voice is no longer available for this connection.' : 'Choose the synthesized output voice for live responses.'}
                              info={activeLiveProvider.transport === 'model-voice' ? 'Voices come from your device. The microphone pauses during spoken replies to prevent echo. Choose the dictation model and language in Settings → Voice.' : `Voices are loaded for the selected ${activeLiveProvider.label} model.`}
                            >
                              <ModernSelect
                                ariaLabel="Voice persona"
                                value={settings.liveConvoVoice || 'auto'}
                                onChange={(val) => updateSetting('liveConvoVoice', val)}
                                className="w-[260px] max-w-full"
                                placeholder={selectedLiveVoiceUnavailable ? 'Voice unavailable — choose another' : 'Auto'}
                                options={activeLiveVoiceOptions}
                              />
                            </SettingsStackRow>

                            {activeLiveProvider.requiresAgentId && (
                              <SettingsStackRow
                                title="Conversational Agent ID"
                                description="Required by ElevenLabs to identify the configured Conversational AI agent."
                                info="Create and configure the agent in ElevenLabs, then paste its agent_… ID here. Private agents receive a short-lived signed WebSocket URL from EterX."
                              >
                                <input
                                  aria-label="Conversational Agent ID"
                                  value={settings.liveConvoAgentId || ''}
                                  onChange={(event) => updateSetting('liveConvoAgentId', event.target.value.trim())}
                                  placeholder="agent_…"
                                  className={`${settingsPanelStyles.field} h-[34px] w-[260px] max-w-full rounded-lg px-3 font-mono text-[12.5px] transition-colors`}
                                />
                              </SettingsStackRow>
                            )}

                            <SettingsStackRow
                              title="Provider catalog status"
                              description="Live model and voice catalogs are refreshed whenever the provider, model, or key changes."
                              tall
                            >
                              <div className="flex w-full min-w-0 flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-[var(--settings-border)] bg-[var(--settings-control)] px-3 py-2.5">
                                <div role="status" className={`flex min-w-0 flex-[1_1_12rem] items-start gap-2 text-[12px] leading-relaxed ${liveCatalogStatus === 'error' ? 'text-[var(--settings-danger)]' : 'text-[var(--settings-text)]'}`}>
                                  {liveCatalogStatus === 'loading' && <Spinner className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                                  <span className="min-w-0 [overflow-wrap:anywhere]">{liveCatalogMessage}</span>
                                </div>
                                <SoftButton onClick={() => setLiveCatalogRefresh(value => value + 1)}>Refresh</SoftButton>
                              </div>
                            </SettingsStackRow>

                            {activeLiveProvider.provider === 'gemini' && geminiLiveThinkingOptions.length > 0 && (
                              <SettingsStackRow
                                title="Gemini Thinking Level"
                                description="Choose a thinking level supported by the selected Live model."
                              >
                                <ModernSelect
                                  ariaLabel="Gemini thinking level"
                                  value={settings.liveConvoLatencyMode || 'ultra-low'}
                                  onChange={(val) => updateSetting('liveConvoLatencyMode', val as AppSettings['liveConvoLatencyMode'])}
                                  className="w-[220px] max-w-full"
                                  options={geminiLiveThinkingOptions}
                                />
                              </SettingsStackRow>
                            )}

                          </SettingsStack>

                          {activeLiveProvider.transport !== 'model-voice' && <>
                          <SectionHeader title="Live System Instructions" />
                          <p className={settingsPanelStyles.sectionIntro}>
                            Custom system directives sent to the live API session to define how the live agent speaks and behaves during realtime interaction.
                          </p>
                          <div className="rounded-xl border border-[var(--settings-border)] bg-[var(--settings-surface)] p-4">
                            <textarea
                              data-settings-search-target="live-instructions"
                              aria-label="Live system instructions"
                              value={settings.liveConvoSystemInstruction || ''}
                              onChange={(e) => updateSetting('liveConvoSystemInstruction', e.target.value)}
                              placeholder="e.g. You are a fast, concise live voice coding assistant. Speak directly, avoid long intros, and answer code questions immediately."
                              className={`${settingsPanelStyles.field} min-h-[120px] w-full resize-y rounded-lg px-3.5 py-3 text-[13px] leading-6 transition-colors`}
                            />
                          </div>
                          </>}

                          {activeLiveProvider.transport !== 'model-voice' && <>
                            <SectionHeader title={`${activeLiveProvider.label} API Key`} />
                          <SettingsStack>
                            <SettingsStackRow
                              title="Live Convo Key Pool"
                              description={`Optional dedicated ${activeLiveProvider.label} key pool. When empty, Live uses this provider's saved connection in API. Custom gateway credentials are kept with their configured host.`}
                              tall
                            >
                              <ApiKeyPoolEditor
                                provider={liveApiKeyProvider}
                                providerLabel={liveApiKeyLabel}
                                value={activeLiveApiKey}
                                minRows={1}
                                testEndpoint="/api/live/models"
                                testProvider={activeLiveProvider.value}
                                testBody={(key) => ({ provider: activeLiveProvider.value, key, agentId: settings.liveConvoAgentId || '', testOnly: true })}
                                onChange={(nextValue) => updateLiveApiKey(liveApiKeyProvider, nextValue)}
                              />
                            </SettingsStackRow>
                          </SettingsStack>
                          </>}
                        </div>
                      )}

                      {activeTab === 'personalization' && (
                        <div>
                          <SectionHeader title="Personalization" />
                          <SettingsStack>
                            <SettingsStackRow title="User name" description="Used in local prompts, workspace labels, and generated titles.">
                              <input
                                value={settings.userName || ''}
                                placeholder="Your name"
                                onChange={(e) => updateSetting('userName', e.target.value)}
                                className={`${settingsPanelStyles.field} h-[34px] w-[220px] max-w-full rounded-lg px-3 text-[13px] transition-colors`}
                              />
                            </SettingsStackRow>
                            <SettingsStackRow title="Language" description="Interface language preference for the local app shell.">
                              <SelectControl
                                ariaLabel="Language"
                                width="w-[196px] max-w-full"
                                value={settings.language}
                                onChange={(value) => updateSetting('language', value)}
                                options={[
                                  { value: 'en', label: 'English' },
                                  { value: 'hi', label: 'Hindi' },
                                  { value: 'es', label: 'Spanish' },
                                  { value: 'fr', label: 'French' },
                                  { value: 'de', label: 'German' },
                                  { value: 'ja', label: 'Japanese' },
                                  { value: 'zh', label: 'Chinese' },
                                ]}
                              />
                            </SettingsStackRow>
                            <SettingsStackRow title="Personality" description="Default response style for EterX (shares Work mode in General).">
                              <SelectControl
                                ariaLabel="Personality"
                                width="w-[196px] max-w-full"
                                value={settings.workMode}
                                onChange={(value) => updateSetting('workMode', value as AppSettings['workMode'])}
                                options={[
                                  { value: 'everyday', label: 'Everyday' },
                                  { value: 'specialist', label: 'Specialist' },
                                ]}
                              />
                            </SettingsStackRow>
                          </SettingsStack>

                          <SectionHeader title="Custom instructions" />
                          <p className={settingsPanelStyles.sectionIntro}>Tell EterX more about you, your workflow preferences, and how you want it to behave.</p>
                          <div className="rounded-xl border border-[var(--settings-border)] bg-[var(--settings-surface)] p-4">
                            <textarea
                              data-settings-search-target="personal-instructions"
                              aria-label="Custom instructions"
                              value={settings.customInstructions || ''}
                              onChange={(event) => updateSetting('customInstructions', event.target.value)}
                              placeholder="Add your custom instructions..."
                              className={`${settingsPanelStyles.field} min-h-[200px] w-full resize-y rounded-lg px-3.5 py-3 text-[13px] leading-6 transition-colors`}
                            />
                          </div>


                        </div>
                      )}



                      {activeTab === 'git' && (
                        <div>
                          <SectionHeader title="Git" />
                          <SettingsStack>
                            <SettingsStackRow title="Git integration" description="Show the current branch and enable repository actions in the composer and Git workspace.">
                              <Toggle enabled={settings.gitIntegration} onChange={v => updateSetting('gitIntegration', v)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Git workspace tab" description="Add Git alongside Files, Review, and Terminal. Stage changes, commit, manage branches, and browse history and stashes.">
                              <Toggle enabled={settings.gitWorkspaceEnabled} onChange={v => updateSetting('gitWorkspaceEnabled', v)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Auto-refresh local status" description="Refresh while Git is visible and when returning to the app. Remote fetches, pulls, and pushes always start with your action.">
                              <Toggle enabled={settings.gitAutoDetect} onChange={v => updateSetting('gitAutoDetect', v)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Branch prefix" description="Prefill new branch names. You can edit the full name before creating a branch.">
                              <input aria-label="Git branch prefix" value={settings.gitBranchPrefix} maxLength={120} onChange={event => updateSetting('gitBranchPrefix', event.target.value)} placeholder="feature/" className={`${settingsPanelStyles.field} w-36 rounded-lg px-3 py-2 font-mono text-[13px]`} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Branch merge method" description="Merge creates or fast-forwards a commit. Squash stages the combined changes for you to review and commit.">
                              <SegmentedControl
                                value={settings.gitMergeMethod}
                                onChange={(value) => updateSetting('gitMergeMethod', value)}
                                options={[
                                  { value: 'merge', label: 'Merge' },
                                  { value: 'squash', label: 'Squash' },
                                ]}
                              />
                            </SettingsStackRow>
                            <SettingsStackRow title="Confirm before pushing" description="Review the repository, current branch, and destination remote before publishing commits.">
                              <Toggle enabled={settings.gitConfirmPush} onChange={v => updateSetting('gitConfirmPush', v)} />
                            </SettingsStackRow>
                          </SettingsStack>
                          <p className="mt-3 px-0.5 text-[12.5px] leading-6 text-[var(--settings-muted)]">Open the workspace + menu and choose Git, or use Ctrl/⌘ + Alt + G while the workspace is open. Commits include staged files only. Pull uses fast-forward only. Authentication uses your existing system Git credentials.</p>
                        </div>
                      )}



                      {activeTab === 'browser' && (
                        <div>
                          <SectionHeader
                            title="External service"
                            badge={settings.groundingSearch ? 'On' : 'Off'}
                            tone={settings.groundingSearch ? 'success' : undefined}
                            info="External service is the single control plane for live web search, source extraction, and deep research. Provider credentials remain local and are never placed in chat requests."
                          />

                          <SettingsStack>
                            <SettingsStackRow
                              title="Use built-in model search first"
                              description="When the active model supports native web search, use it first. If it is unavailable or fails, continue automatically through the external provider and key fallback order."
                            >
                              <Toggle label="Use built-in model search first" enabled={searchSettings.preferModelSearch} onChange={v => updateSearchSettings(current => ({ ...current, preferModelSearch: v }))} />
                            </SettingsStackRow>
                            <SettingsStackRow
                              title="Live web intelligence"
                              description="Enable live search, source reading, and deep research through the selected route."
                            >
                              <Toggle label="Live web intelligence" enabled={settings.groundingSearch} onChange={v => { updateSetting('groundingSearch', v); updateSearchSettings(current => ({ ...current, enabled: v })); }} />
                            </SettingsStackRow>
                          </SettingsStack>

                          <div className="mb-4 mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-[11.5px] text-[var(--settings-muted)]">
                            <span>Route: <span className="font-medium text-[var(--settings-text)]">{primarySearchMeta.label}</span>{searchSettings.fallbackProviders.length ? ` + ${searchSettings.fallbackProviders.length} fallback${searchSettings.fallbackProviders.length === 1 ? '' : 's'}` : ''}</span>
                            <span>Credentials: <span className="font-medium text-[var(--settings-text)]">{primarySearchMeta.requiresKey ? `${(searchSettings.apiKeys[searchSettings.provider] || []).length}/3` : 'Not required'}</span></span>
                            <span>Research: <span className="font-medium text-[var(--settings-text)]">{primarySearchMeta.deepResearch === 'native' ? 'Provider-native' : 'Agent-led'}</span></span>
                          </div>

                          <SettingsStack>
                            <SettingsStackRow title="Primary provider" searchTarget="search-provider" description="This external provider runs after enabled built-in search, or first when built-in search is off. Enabled fallbacks follow in order.">
                              <ModernSelect
                                ariaLabel="Search primary provider"
                                value={searchSettings.provider}
                                onChange={(value) => {
                                  if (!SEARCH_PROVIDER_IDS.includes(value as SearchProvider)) return;
                                  const provider = value as SearchProvider;
                                  if (provider === searchSettings.provider) return;
                                  setSelectedSearchEditor(null);
                                  updateSearchSettings(current => ({
                                    ...current,
                                    provider,
                                    fallbackProviders: [current.provider, ...current.fallbackProviders].filter(item => item !== provider),
                                  }));
                                }}
                                className="w-[232px] max-w-full"
                                options={SEARCH_PROVIDER_IDS.map(provider => ({
                                  value: provider,
                                  label: SEARCH_PROVIDER_META[provider].label,
                                  description: SEARCH_PROVIDER_META[provider].description,
                                }))}
                              />
                            </SettingsStackRow>
                            <SettingsStackRow title="Configure provider" searchTarget="search-configure"
                              description={`${selectedSearchMeta.label} · ${providerRole(editedSearchProvider, searchSettings)}`}>
                              <ModernSelect ariaLabel="Configure search provider" value={editedSearchProvider} className="w-[232px] max-w-full"
                                options={SEARCH_PROVIDER_IDS.map(provider => ({
                                  value: provider, label: SEARCH_PROVIDER_META[provider].label, description: SEARCH_PROVIDER_META[provider].description, tag: providerRole(provider, searchSettings),
                                }))}
                                onChange={value => {
                                  const provider = SEARCH_PROVIDER_IDS.find(id => id === value);
                                  if (provider) setSelectedSearchEditor(provider);
                                }} />
                            </SettingsStackRow>
                            {(
                              <SettingsStackRow
                                searchTarget="search-endpoint"
                                title={selectedSearchMeta.requiresEndpoint ? 'Service URL' : 'Custom endpoint'}
                                description={selectedSearchMeta.requiresEndpoint ? `Required for ${selectedSearchMeta.label}. Enter the base URL of the service instance.` : 'Only needed for a private relay or custom deployment.'}
                                tall
                              >
                                <input
                                  type="url"
                                  aria-label={`${selectedSearchMeta.label} base URL`}
                                  key={editedSearchProvider + (searchSettings.baseURLs[editedSearchProvider] || '')}
                                  defaultValue={searchSettings.baseURLs[editedSearchProvider] || ''}
                                  onBlur={event => {
                                    const value = event.currentTarget.value.trim();
                                    if (!event.currentTarget.reportValidity() || value === (searchSettings.baseURLs[editedSearchProvider] || '')) return;
                                    updateSearchSettings(current => ({ ...current, baseURLs: { ...current.baseURLs, [editedSearchProvider]: value } }));
                                  }}
                                  onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
                                  placeholder={selectedSearchMeta.baseURLPlaceholder || selectedSearchMeta.defaultBaseURL || 'Service URL'}
                                  className={`${settingsPanelStyles.field} h-[34px] w-full rounded-lg px-3 text-[12px] font-mono transition-colors`}
                                />
                              </SettingsStackRow>
                            )}
                            <div className="flex flex-wrap items-center gap-2 px-[18px] py-3">
                              <span className="mr-1 text-[11px] text-[var(--settings-subtle)]">This route provides</span>
                              {selectedSearchMeta.capabilities.map(capability => (
                                <span key={capability} className="rounded-full border border-[var(--settings-border)] bg-[var(--settings-control)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--settings-muted)]">{SEARCH_CAPABILITY_LABELS[capability]}</span>
                              ))}
                              <span className="rounded-full border border-[color-mix(in_srgb,var(--settings-accent)_24%,transparent)] bg-[color-mix(in_srgb,var(--settings-accent)_10%,transparent)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--settings-accent)]">{selectedSearchMeta.deepResearch === 'native' ? 'Provider-native research' : 'Agent-led research'}</span>
                            </div>
                            <SettingsStackRow title="Provider services" description="Choose which services this provider can receive. Changes apply to the next agent request and stay scoped to this provider." tall>
                              <div className="w-full divide-y divide-[var(--settings-divider)] overflow-hidden rounded-xl border border-[var(--settings-border)] bg-[var(--settings-canvas)]">
                                {SEARCH_SERVICE_IDS.map(service => {
                                  const enabled = selectedSearchServices.includes(service);
                                  const native = service === 'research'
                                    ? selectedSearchMeta.deepResearch === 'native'
                                    : selectedSearchMeta.capabilities.includes(service === 'read' ? 'read' : service as 'search' | 'crawl' | 'map');
                                  return (
                                    <div key={service} className="flex items-center gap-3 px-3.5 py-2.5">
                                      <Toggle label={SEARCH_SERVICE_META[service].label} enabled={enabled} onChange={() => toggleSearchService(editedSearchProvider, service)} />
                                      <div className="min-w-0 flex-1">
                                        <div className="text-[12.5px] font-medium text-[var(--settings-text)]">{SEARCH_SERVICE_META[service].label}</div>
                                        <div className="mt-0.5 text-[11px] leading-4 text-[var(--settings-muted)]">{SEARCH_SERVICE_META[service].description}</div>
                                      </div>
                                      <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${native ? 'bg-[color-mix(in_srgb,var(--settings-success)_13%,transparent)] text-[var(--settings-success)]' : 'bg-[var(--settings-control)] text-[var(--settings-muted)]'}`}>{native ? 'Provider-native' : 'Agent fallback'}</span>
                                    </div>
                                  );
                                })}
                              </div>
                            </SettingsStackRow>
                            <SettingsStackRow title="Provider credentials" searchTarget="search-credentials" description={selectedSearchMeta.credentialDescription || (selectedSearchMeta.requiresKey ? `Up to three ${selectedSearchMeta.label} keys. Keys are tried in order and rotate after a successful request.` : 'This provider does not require a credential.')} tall>
                              {selectedSearchMeta.requiresKey || editedSearchProvider === 'firecrawl_selfhosted' ? (
                                <ApiKeyPoolEditor
                                  key={`search-${editedSearchProvider}`}
                                  provider={editedSearchProvider}
                                  providerLabel={selectedSearchMeta.credentialLabel || selectedSearchMeta.label}
                                  value={(searchSettings.apiKeys[editedSearchProvider] || []).join('\n')}
                                  minRows={1}
                                  maxRows={3}
                                  testEndpoint="/api/settings/search"
                                  testBaseURL={searchSettings.baseURLs[editedSearchProvider] || ''}
                                  onChange={value => updateSearchKeyPool(editedSearchProvider, value)}
                                />
                              ) : (
                                <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-[var(--settings-border)] bg-[var(--settings-canvas)] px-4 py-3">
                                  <div className="flex min-w-0 items-center gap-3">
                                    <div className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-emerald-500/12 text-[var(--settings-success)]"><Check className="h-4 w-4" /></div>
                                    <div className="min-w-0"><div className="text-[12.5px] font-medium text-[var(--settings-text)]">No API key required</div><div className="mt-0.5 truncate text-[11.5px] text-[var(--settings-muted)]">The endpoint and live response are the connection check.</div></div>
                                  </div>
                                  <button type="button" data-settings-search-target="test-search-connection" onClick={() => void testSearchConnection(editedSearchProvider)} disabled={searchProbe.status === 'testing'} className={settingsPanelStyles.softButton}>{searchProbe.provider === editedSearchProvider && searchProbe.status === 'testing' ? 'Testing...' : 'Test connection'}</button>
                                </div>
                              )}
                            </SettingsStackRow>
                          </SettingsStack>

                          <SectionHeader title="Automatic failover" info="Every enabled provider is tried in order. Each route advertises its own search, reading, crawl, map, and research capabilities so the agent can choose the right action after settings or model changes." />
                          <div className="divide-y divide-[var(--settings-divider)] overflow-hidden rounded-xl border border-[var(--settings-border)] bg-[var(--settings-surface)]">
                            {SEARCH_PROVIDER_IDS.filter(provider => provider !== searchSettings.provider).map(provider => {
                              const enabled = searchSettings.fallbackProviders.includes(provider);
                              const order = searchSettings.fallbackProviders.indexOf(provider);
                              return (
                                <div key={provider} className="flex items-center gap-3 px-[18px] py-3">
                                  <Toggle label={`${enabled ? 'Disable' : 'Enable'} ${SEARCH_PROVIDER_META[provider].label} fallback`} enabled={enabled} onChange={() => toggleSearchFallback(provider)} />
                                  <ProviderMark provider={provider} />
                                  <div className="min-w-0 flex-1"><div className="truncate text-[13px] font-medium text-[var(--settings-text)]">{SEARCH_PROVIDER_META[provider].label}</div><div className="mt-0.5 truncate text-[11.5px] text-[var(--settings-muted)]">{SEARCH_PROVIDER_META[provider].description}</div><div className="mt-1.5 flex flex-wrap gap-1.5">{SEARCH_PROVIDER_META[provider].capabilities.map(capability => <span key={capability} className="rounded-full border border-[var(--settings-border)] bg-[var(--settings-control)] px-1.5 py-0.5 text-[9.5px] text-[var(--settings-muted)]">{SEARCH_CAPABILITY_LABELS[capability]}</span>)}<span className="rounded-full border border-[var(--settings-border)] bg-[var(--settings-control)] px-1.5 py-0.5 text-[9.5px] text-[var(--settings-muted)]">{SEARCH_PROVIDER_META[provider].deepResearch === 'native' ? 'Native research' : 'Agent-led research'}</span></div></div>
                                  {enabled && (
                                    <div className="flex shrink-0 items-center gap-1.5">
                                      <span className="rounded-full bg-[color-mix(in_srgb,var(--settings-accent)_12%,transparent)] px-2 py-0.5 text-[10.5px] font-medium tabular-nums text-[var(--settings-accent)]">Fallback {order + 1}</span>
                                      <button type="button" aria-label={`Move ${SEARCH_PROVIDER_META[provider].label} earlier`} onClick={() => moveSearchFallback(provider, -1)} disabled={order === 0} className="grid h-7 w-7 place-items-center rounded-md text-[var(--settings-muted)] transition-colors hover:bg-[var(--settings-surface-hover)] hover:text-[var(--settings-text)] disabled:opacity-25"><ArrowUp className="h-3.5 w-3.5" aria-hidden="true" /></button>
                                      <button type="button" aria-label={`Move ${SEARCH_PROVIDER_META[provider].label} later`} onClick={() => moveSearchFallback(provider, 1)} disabled={order === searchSettings.fallbackProviders.length - 1} className="grid h-7 w-7 place-items-center rounded-md text-[var(--settings-muted)] transition-colors hover:bg-[var(--settings-surface-hover)] hover:text-[var(--settings-text)] disabled:opacity-25"><ArrowDown className="h-3.5 w-3.5" aria-hidden="true" /></button>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                          {searchProbe.message && searchProbe.provider === editedSearchProvider && (
                            <div role="status" className={`mt-3 rounded-xl border px-4 py-3 text-[12px] leading-5 ${searchProbe.status === 'success' ? 'border-[color-mix(in_srgb,var(--settings-success)_22%,transparent)] bg-[color-mix(in_srgb,var(--settings-success)_8%,transparent)] text-[var(--settings-success)]' : searchProbe.status === 'failed' ? 'border-[color-mix(in_srgb,var(--settings-danger)_22%,transparent)] bg-[color-mix(in_srgb,var(--settings-danger)_8%,transparent)] text-[var(--settings-danger)]' : 'border-[var(--settings-border)] bg-[var(--settings-control)] text-[var(--settings-muted)]'}`}>
                              {searchProbe.message}
                            </div>
                          )}

                          <SectionHeader title="Image generation" badge={imageSettings.enabled ? 'On' : 'Off'} tone={imageSettings.enabled ? 'success' : undefined} info="Generate raster images through the local Codex connection or a configured image provider and save them to your workspace." />
                          <SettingsStack>
                            <SettingsStackRow title="Enable image generation" description="Allow agents to create and save raster images.">
                              <Toggle label="Enable image generation" enabled={imageSettings.enabled} onChange={v => updateImageSettings(current => ({ ...current, enabled: v }))} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Use Codex for ChatGPT plan models" searchTarget="image-codex" description="Images use the ChatGPT account signed in to the local Codex CLI. Run codex login to connect that account.">
                              <div className="flex flex-wrap items-center justify-end gap-3">
                                <button type="button" onClick={() => void checkCodexImageSignIn()} disabled={codexImageProbe?.status === 'testing'} className={settingsPanelStyles.softButton}>{codexImageProbe?.status === 'testing' ? 'Checking sign-in…' : 'Check sign-in'}</button>
                                <Toggle label="Use Codex for ChatGPT plan models" enabled={imageSettings.useCodexForPlanModels} onChange={v => updateImageSettings(current => ({ ...current, useCodexForPlanModels: v }))} />
                              </div>
                            </SettingsStackRow>
                            {codexImageProbe?.message && (
                              <p role="status" className={`px-4 py-3 text-[12px] leading-5 ${codexImageProbe.status === 'failed' ? 'text-[var(--settings-danger)]' : 'text-[var(--settings-muted)]'}`}>{codexImageProbe.message}</p>
                            )}
                          </SettingsStack>
                          <MediaProviderSettings<ImageProvider, ImageSettings>
                            kind="image" providers={IMAGE_PROVIDER_IDS} catalog={IMAGE_PROVIDER_META} settings={imageSettings} update={updateImageSettings}
                            description="This provider handles image requests outside the local Codex route."
                            capabilities={provider => [IMAGE_CAPABILITY_LABELS.text,
                              ...(IMAGE_PROVIDER_META[provider].supportsEditing ? [IMAGE_CAPABILITY_LABELS.edit] : []),
                              ...(IMAGE_PROVIDER_META[provider].supportsAspectRatio ? [IMAGE_CAPABILITY_LABELS.ratio] : []),
                            ]} />

                          <SectionHeader title="Video generation" badge={videoSettings.enabled ? 'On' : 'Off'} tone={videoSettings.enabled ? 'success' : undefined} info="Generate real video files through the selected provider. The agent receives the live provider, model, capabilities, key status, and fallback order before it chooses this tool." />
                          <SettingsStack>
                            <SettingsStackRow title="Enable video generation" description="Allow the video_generator tool to call the selected provider and save returned video files locally.">
                              <Toggle label="Enable video generation" enabled={videoSettings.enabled} onChange={v => updateVideoSettings(current => ({ ...current, enabled: v }))} />
                            </SettingsStackRow>
                          </SettingsStack>
                          <MediaProviderSettings<VideoProvider, VideoSettings>
                            kind="video" providers={VIDEO_PROVIDER_IDS} catalog={VIDEO_PROVIDER_META} settings={videoSettings} update={updateVideoSettings}
                            description="This provider receives the first video generation request."
                            capabilities={provider => {
                              const meta = VIDEO_PROVIDER_META[provider];
                              return [meta.supportsTextToVideo && 'Text to video', meta.supportsImageInput && 'Image to video',
                                meta.supportsAudioOutput && 'Synced audio'].filter((label): label is string => Boolean(label));
                            }}
                            providerNotice={(provider, baseURL) => isRetiredVideoEndpoint(provider, baseURL) ? OPENAI_VIDEO_RETIREMENT : undefined} />

                        </div>
                      )}

                      {activeTab === 'connections' && <ConnectionsSettings />}
                      {activeTab === 'remote' && <RemoteSettings />}
                      {activeTab === 'machines' && <MachinesSettings onOpenRemote={() => setActiveTab('remote')} />}

                      {activeTab === 'computer' && (
                        <ComputerUseSettings
                          settings={settings}
                          onControlChange={value => updateSetting('computerControl', value)}
                          runtimeMessage={browserRuntimeMessage}
                          accessError={computerAccessError}
                          platform={terminalPlatform}
                          onSettingChange={updateSetting}
                        />
                      )}



                      {activeTab === 'environments' && (
                        <div>
                          <SectionHeader title="Developer" />
                          <SettingsStack>
                            <SettingsStackRow title="Debug mode" description="Show detailed internal logs, tool calls, and runtime traces in console.">
                              <Toggle label="Debug mode" enabled={settings.debugMode} onChange={v => updateSetting('debugMode', v)} />
                            </SettingsStackRow>
                            <SettingsStackRow title="Performance telemetry" description="Share usage and performance metrics with PostHog using an installation ID. On by default in the desktop app.">
                              <Toggle label="Performance telemetry" enabled={settings.telemetry} onChange={v => updateSetting('telemetry', v)} />
                            </SettingsStackRow>
                          </SettingsStack>

                          <SectionHeader title="Experimental" badge="Beta" tone="accent" />
                          <SettingsStack>
                            <SettingsStackRow title="Experimental features" description="Enable new capabilities that may still change.">
                              <Toggle label="Experimental features" enabled={settings.experimentalFeatures} onChange={v => updateSetting('experimentalFeatures', v)} />
                            </SettingsStackRow>
                          </SettingsStack>

                          <SectionHeader title="Data" />
                          <SettingsStack>
                            <SettingsStackRow title="Clear agent memory" description="Wipe stored memories, connected credentials, model overrides, and local preferences.">
                              <button
                                type="button"
                                onClick={() => {
                                  if (confirm('This will wipe stored memories, connected credentials, model overrides, and local preferences. Continue?')) {
                                    settingsRevisionRef.current += 1;
                                    appStorage.removeItem('eterx_settings');
                                    appStorage.removeItem('eterx_api_keys');
                                    appStorage.removeItem(API_KEY_PRESENCE_STORAGE_KEY);
                                    appStorage.removeItem(MODEL_OVERRIDE_STORAGE_KEY);
                                    appStorage.removeItem(MODEL_CATALOG_STORAGE_KEY);
                                    appStorage.removeItem(MODEL_SELECTOR_STORAGE_KEY);
                                    appStorage.removeItem(CHAT_MODEL_SELECTION_STORAGE_KEY);
                                    appStorage.removeItem(MODEL_FAST_PREFERENCES_KEY);
                                    appStorage.removeItem(MODEL_API_KEYS_STORAGE_KEY);
                                    appStorage.removeItem(MODEL_API_KEY_PRESENCE_STORAGE_KEY);
                                    appStorage.removeItem(MODEL_THINKING_CAPABILITIES_STORAGE_KEY);
                                    appStorage.removeItem(MODEL_WIRE_CAPABILITIES_STORAGE_KEY);
                                    appStorage.removeItem(MODEL_THINKING_LEVELS_STORAGE_KEY);
                                    appStorage.removeItem(MODEL_CONTEXT_WINDOWS_STORAGE_KEY);
                                    appStorage.removeItem(PROVIDER_BASE_URLS_STORAGE_KEY);
                                    MODEL_PROVIDER_ORDER.forEach(provider => invalidateProviderModelCatalog(provider));
                                    appStorage.removeItem(CHAT_CONTEXT_WINDOW_OVERRIDES_STORAGE_KEY);
                                    settingsRef.current = DEFAULT_SETTINGS;
                                    transitionEterxTheme(DEFAULT_SETTINGS.theme, () => {
                                      flushSync(() => setSettings(DEFAULT_SETTINGS));
                                    });
                                    setApiKeys({});
                                    searchSettingsRef.current = DEFAULT_SEARCH_SETTINGS;
                                    setSearchSettings(DEFAULT_SEARCH_SETTINGS);
                                    imageSettingsRef.current = DEFAULT_IMAGE_SETTINGS;
                                    setImageSettings(DEFAULT_IMAGE_SETTINGS);
                                    videoSettingsRef.current = DEFAULT_VIDEO_SETTINGS;
                                    setVideoSettings(DEFAULT_VIDEO_SETTINGS);
                                    liveApiKeysRef.current = {};
                                    setLiveApiKeys({});
                                    setModelOverrides({});
                                    setModelEntries([]);
                                    setModelApiKeys({});
                                    providerBaseURLDirtyRef.current = true;
                                    setProviderBaseURLs({});
                                    setContextChatOverrides({});
                                    setSelectedApiProviderValue('gemini');
                                    setSelectedApiModelValue('');
                                    setApiSyncStatus('idle');
                                    setApiSyncMessage('Add a provider key to activate the local runtime gateway.');
                                    setApiProviderStatus([]);
                                    broadcastEterxSettingsUpdate(DEFAULT_SETTINGS);
                                    setHasChanges(false);
                                    void (async () => {
                                      try {
                                        await Promise.all([
                                          (window as any)?.electronAPI?.clearSecureRuntimeSettings?.(),
                                          getDesktopSubscription()?.disconnectAll?.(),
                                          disconnectAntigravityAccounts().catch(error => console.warn('Could not disconnect Antigravity accounts:', error)),
                                          clearNativeProviderAccounts().catch(error => console.warn('Could not disconnect local provider accounts:', error)),
                                        ]);
                                        await fetch('/api/settings/runtime', { method: 'DELETE' });
                                        await fetch('/api/settings/keys', {
                                          method: 'POST',
                                          headers: { 'Content-Type': 'application/json' },
                                          body: JSON.stringify({ apiKeys: {}, modelOverrides: {}, baseURLs: {} }),
                                        });
                                      } catch (error) {
                                        console.warn('Could not clear runtime credentials:', error);
                                      }
                                    })();
                                  }
                                }}
                                className={settingsPanelStyles.dangerButton}
                              >
                                Clear data
                              </button>
                            </SettingsStackRow>
                            <SettingsStackRow title="Export all settings" description="Download the complete local configuration as a JSON file.">
                              <SoftButton
                                onClick={() => {
                                  const data = JSON.stringify({
                                    settings,
                                    modelOverrides,
                                    modelCatalog: entriesToModelCatalog(modelEntries),
                                    modelEntries,
                                    note: 'API keys are intentionally excluded from exports. Re-enter them in Settings on the destination machine.',
                                  }, null, 2);
                                  const blob = new Blob([data], { type: 'application/json' });
                                  const url = URL.createObjectURL(blob);
                                  const a = document.createElement('a');
                                  a.href = url; a.download = 'eterx-settings.json';
                                  document.body.appendChild(a); a.click(); a.remove();
                                  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
                                }}
                              >
                                Export
                              </SoftButton>
                            </SettingsStackRow>
                          </SettingsStack>
                        </div>
                      )}

                      {/* ═══ UPDATES TAB ═══ */}
                      {activeTab === 'updates' && (
                        <div className="flex min-h-full flex-col">
                          <SectionHeader title="Application updates" />
                          <div>
                          {installResult && (
                            <p role="status" className={`mb-4 rounded-xl border px-4 py-3 text-[12px] leading-relaxed ${
                              installResult.status === 'succeeded'
                                ? 'border-[color-mix(in_srgb,var(--settings-success)_22%,transparent)] bg-[color-mix(in_srgb,var(--settings-success)_8%,transparent)] text-[var(--settings-success)]'
                                : 'border-[color-mix(in_srgb,var(--settings-warning)_22%,transparent)] bg-[color-mix(in_srgb,var(--settings-warning)_8%,transparent)] text-[var(--settings-warning)]'
                            }`}>
                              {installResult.message}
                            </p>
                          )}
                          <div className="mb-5 rounded-xl border border-[var(--settings-border)] bg-[var(--settings-surface)] p-5">
                            <div className="flex items-start justify-between gap-5">
                              <div>
                                <div className="text-[15px] font-semibold text-[var(--settings-text)]">EterX {updateState.currentVersion}</div>
                                {!quietUpdateCheck && updateState.message && (
                                  <div role={updateState.status === 'error' ? 'alert' : 'status'} className={`mt-1.5 text-[13px] leading-relaxed ${updateState.status === 'error' ? 'text-[var(--settings-danger)]' : 'text-[var(--settings-muted)]'}`}>
                                    {updateState.message}
                                  </div>
                                )}
                              </div>
                              {(!quietUpdateCheck || updateState.checking) && (
                              <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium ${
                                updateState.status === 'current' || updateState.status === 'ready' ? 'bg-[color-mix(in_srgb,var(--settings-success)_13%,transparent)] text-[var(--settings-success)]' :
                                updateState.status === 'available' || updateState.status === 'downloading' || updateState.status === 'installing' ? 'bg-[color-mix(in_srgb,var(--settings-accent)_13%,transparent)] text-[var(--settings-accent)]' :
                                updateState.status === 'pending' ? 'bg-[color-mix(in_srgb,var(--settings-warning)_13%,transparent)] text-[var(--settings-warning)]' :
                                updateState.status === 'error' ? 'bg-[color-mix(in_srgb,var(--settings-danger)_13%,transparent)] text-[var(--settings-danger)]' :
                                'bg-[var(--settings-control)] text-[var(--settings-muted)]'
                              }`}>
                                {updateState.checking ? 'Checking…' : ({
                                  pending: 'Preparing release',
                                  current: 'Up to date',
                                  ready: 'Ready to install',
                                  installing: 'Installing',
                                  available: 'Update available',
                                  downloading: 'Downloading',
                                  checking: 'Checking…',
                                  development: 'Development',
                                  unsupported: 'Unavailable',
                                  error: 'Error',
                                  idle: 'Idle',
                                } as Record<string, string>)[updateState.status] || 'Status unavailable'}
                              </span>
                              )}
                            </div>

                            <div className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-[var(--settings-subtle)]">
                              <span>{updateState.updateHost || 'GitHub Releases'}</span>
                              <span aria-hidden="true">·</span>
                              <span>{updateState.platform === 'win32' ? 'Windows' : updateState.platform === 'darwin' ? 'macOS' : updateState.platform === 'linux' ? 'Linux' : 'Desktop'} {updateState.architecture || ''}</span>
                              {updateState.packageType && <><span aria-hidden="true">·</span><span>{updateState.packageType}</span></>}
                              {updateState.availableVersion && Number(updateState.total) > 0 && (
                                <><span aria-hidden="true">·</span><span>{formatUpdateBytes(updateState.total)}</span></>
                              )}
                              <span aria-hidden="true">·</span>
                              <span>{updateState.automaticChecks === false ? 'Manual checks' : 'Silent automatic checks'}</span>
                            </div>

                            {(updateState.status === 'downloading' || updateState.status === 'ready' || (
                              updateState.status === 'error' && Boolean(updateState.availableVersion) && updateState.percent > 0
                            )) && (
                              <div className="mt-5">
                                <div className="mb-2 flex justify-between text-[11.5px] text-[var(--settings-muted)]">
                                  <span>{updateState.availableVersion ? `Version ${updateState.availableVersion}` : 'Update package'}</span>
                                  <span className="tabular-nums">{Math.round(updateState.percent)}%</span>
                                </div>
                                <div className="h-1.5 overflow-hidden rounded-full bg-[var(--settings-control)]" role="progressbar" aria-label="Update download" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(updateState.percent)}>
                                  <div className="h-full rounded-full bg-[var(--settings-toggle-on)] transition-[width] duration-300" style={{ width: `${Math.max(0, Math.min(100, updateState.percent))}%` }} />
                                </div>
                                {Boolean(updateState.status === 'downloading' || updateState.transferred || updateState.total || updateState.bytesPerSecond) && (
                                  <div className="mt-2 flex justify-between text-[11px] text-[var(--settings-subtle)]">
                                    <span>{formatUpdateBytes(updateState.transferred)}{updateState.total ? ` / ${formatUpdateBytes(updateState.total)}` : ''}</span>
                                    <span>
                                      {updateState.bytesPerSecond
                                        ? [
                                            `${formatUpdateBytes(updateState.bytesPerSecond)}/s`,
                                            updateState.status === 'downloading' ? formatUpdateEta(updateState.transferred, updateState.total, updateState.bytesPerSecond) : '',
                                          ].filter(Boolean).join(' · ')
                                        : updateState.status === 'ready'
                                          ? 'Download verified'
                                          : updateState.status === 'downloading'
                                            ? (updateState.percent >= 100 ? 'Verifying…' : 'Connecting…')
                                            : ''}
                                    </span>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>

                            <div data-settings-search-target="update-actions" tabIndex={-1} className="flex flex-wrap gap-3">
                            {updateState.status === 'installing' ? (
                              <SoftButton disabled>
                                <RefreshCw aria-hidden="true" size={14} className="animate-spin motion-reduce:animate-none" />
                                Installing update…
                              </SoftButton>
                            ) : updateState.status === 'ready' || (
                              updateState.status === 'error' && Boolean(updateState.availableVersion) && updateState.downloadReady
                            ) ? (
                              <button
                                type="button"
                                disabled={Boolean(updateActionPending)}
                                onClick={() => void runUpdateAction('installUpdate')}
                                className="inline-flex min-h-[32px] items-center justify-center rounded-lg bg-[var(--settings-primary)] px-3.5 text-[12.5px] font-medium text-[var(--settings-on-primary)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                {updateState.status === 'error' ? 'Retry restart and update' : 'Restart to update'}
                              </button>
                            ) : updateState.status === 'available' || (
                              updateState.status === 'error' && Boolean(updateState.availableVersion) && !updateState.downloadReady
                            ) ? (
                              <button
                                type="button"
                                disabled={Boolean(updateActionPending) || updateState.checking}
                                onClick={() => void runUpdateAction('downloadUpdate')}
                                className="inline-flex min-h-[32px] items-center justify-center rounded-lg bg-[var(--settings-primary)] px-3.5 text-[12.5px] font-medium text-[var(--settings-on-primary)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                {updateState.status === 'error'
                                  ? 'Retry download'
                                  : Number(updateState.total) > 0
                                    ? `Download EterX ${updateState.availableVersion} (${formatUpdateBytes(updateState.total)})`
                                    : `Download EterX ${updateState.availableVersion}`}
                              </button>
                            ) : (
                              <SoftButton
                                disabled={Boolean(updateActionPending) || updateState.checking || updateState.status === 'checking' || updateState.status === 'downloading' || updateState.status === 'development' || updateState.status === 'unsupported'}
                                onClick={() => void runUpdateAction('checkForUpdates')}
                              >
                                {updateState.checking || updateState.status === 'checking' ? 'Checking…' : updateState.status === 'downloading' ? 'Downloading…' : updateState.status === 'unsupported' ? 'Updates unavailable' : 'Check for updates'}
                              </SoftButton>
                            )}
                            {(updateState.status === 'available' || (updateState.status === 'error' && updateState.availableVersion && !updateState.downloadReady)) && (
                              <SoftButton disabled={Boolean(updateActionPending) || updateState.checking} onClick={() => void runUpdateAction('checkForUpdates')}>
                                {updateState.checking ? 'Checking…' : 'Check again'}
                              </SoftButton>
                            )}
                            {!quietUpdateCheck && (updateState.status === 'error' || updateState.status === 'pending' || updateState.status === 'unsupported') && updateState.releasePage && (
                              <a href={updateState.releasePage} target="_blank" rel="noopener noreferrer" className={settingsPanelStyles.softButton}>
                                Open official releases
                              </a>
                            )}
                          </div>

                          {updateActionError && <p role="alert" className="mt-3 text-[12px] text-[var(--settings-danger)]">{updateActionError}</p>}
                          {updateState.checkErrorVisible && updateState.checkError && updateState.availableVersion && (
                            <p role="alert" className="mt-3 text-[12px] text-[var(--settings-danger)]">{updateState.checkError}</p>
                          )}

                          <p className="mt-5 text-[12px] leading-relaxed text-[var(--settings-muted)]">
                            {updateState.automaticChecks
                              ? 'EterX checks for updates after launch, every 30 minutes while visible, and when you return after a period away. Failed checks retry automatically.'
                              : 'Automatic update checks are not active in this installation.'}
                            {' '}When available, use Check for updates to start a manual check. Download an available version and restart EterX when convenient. Your chats, workspaces, API settings, browser profiles, and preferences are preserved. The update result appears here after restart.
                          </p>
                          {updateState.releaseDate && updateState.availableVersion && (
                            <p className="mt-2 text-[11.5px] text-[var(--settings-subtle)]">
                              Release {updateState.releaseName || `EterX ${updateState.availableVersion}`} published {new Date(updateState.releaseDate).toLocaleString()}
                            </p>
                          )}
                          {updateState.lastCheckedAt && (
                            <p className="mt-2 text-[11.5px] text-[var(--settings-subtle)]">
                              Last successful check {new Date(updateState.lastCheckedAt).toLocaleString()}
                            </p>
                          )}
                          {updateState.nextCheckAt && (
                            <p className="mt-2 text-[11.5px] text-[var(--settings-subtle)]">Next automatic check around {new Date(updateState.nextCheckAt).toLocaleTimeString()}</p>
                          )}
                          </div>
                          <div data-settings-search-target="release-notes" tabIndex={-1}><UpdateWhatsNew state={updateState} /></div>
                        </div>
                      )}

                      {/* ═══ ACCOUNT TAB ═══ */}
                      {false && activeTab === 'profile' && (
                        <div>
                          <SectionHeader title="Profile" />
                          <div className="bg-white/[0.02] rounded-xl p-5 flex items-center gap-4 mb-4">
                            <div className="w-14 h-14 rounded-full bg-[#2B2B2B] flex items-center justify-center text-[#E8E6E3] font-bold text-xl shadow-none shrink-0">
                              {settings.userName?.charAt(0).toUpperCase() || 'U'}
                            </div>
                            <div className="flex-1 min-w-0">
                              <input
                                value={settings.userName || ''}
                                onChange={(e) => updateSetting('userName', e.target.value)}
                                className={`${settingsPanelStyles.field} text-[15px] font-semibold w-full pb-0.5 mb-1 transition-colors`}
                              />
                              <div className="text-[12px] text-[#666] mt-0.5">Local workspace / Desktop Agent</div>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="px-2.5 py-1 bg-emerald-500/10 text-emerald-400 rounded-full text-[11px] font-medium ">
                                Active
                              </span>
                            </div>
                          </div>

                          <SectionHeader title="Usage" />
                          <div className="grid grid-cols-2 gap-3 mb-4">
                            <div className="bg-white/[0.02] rounded-xl p-4">
                              <div className="text-[11px] text-[#555] tracking-wider mb-1">Total chats</div>
                              <div className="text-[24px] font-bold text-[#E8E6E3]">
                                {tokenChats.length}
                              </div>
                            </div>
                            <div className="bg-white/[0.02] rounded-xl p-4">
                              <div className="text-[11px] text-[#555] tracking-wider mb-1">API keys</div>
                              <div className="text-[24px] font-bold text-[#E8E6E3]">{Object.values(apiKeys).filter(Boolean).length}</div>
                            </div>
                          </div>

                        </div>
                      )}

                    </div>
                    </SettingsSearchTargetContext.Provider>
                  </div>
                </div>

                {/* Footer save indicator */}
                {hasChanges && (
                  <div className={settingsPanelStyles.footer}>
                    <div className={`${settingsPanelStyles.column} ${settingsPanelStyles.footerInner}`}>
                      <span className={settingsPanelStyles.saveStatus}>
                        <Check className="size-3.5 shrink-0" aria-hidden="true" /> All changes saved automatically
                      </span>
                      <button type="button" onClick={() => setShowResetConfirm(true)} className={settingsPanelStyles.softButton}>
                        Reset to defaults
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <AnimatePresence>
                {showResetConfirm && (
                  <motion.div
                    initial={reduceMotion ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, transition: exitTransition }}
                    transition={enterTransition}
                    className="absolute inset-0 z-[200] flex items-center justify-center bg-black/50 backdrop-blur-[6px] p-4 pointer-events-auto"
                  >
                    <motion.div
                      initial={reduceMotion ? false : { y: 5 }}
                      animate={{ y: 0 }}
                      exit={{ y: reduceMotion ? 0 : 5, transition: exitTransition }}
                      transition={enterTransition}
                      className="w-full max-w-[340px] rounded-2xl bg-[var(--settings-menu)] p-6 text-center text-[var(--settings-text)] shadow-[var(--settings-menu-shadow)]"
                    >
                      <h4 className="mb-2 text-[17px] font-semibold">Reset to defaults</h4>
                      <p className="mb-6 text-[13px] leading-relaxed text-[var(--settings-muted)]">Are you sure you want to reset all settings to their default values?</p>
                      <div className="flex gap-3 justify-center">
                        <button
                          type="button"
                          onClick={() => setShowResetConfirm(false)}
                          className={`${settingsPanelStyles.softButton} h-9 flex-1`}
                        >
                          Close
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            settingsRevisionRef.current += 1;
                            settingsRef.current = DEFAULT_SETTINGS;
                            transitionEterxTheme(DEFAULT_SETTINGS.theme, () => {
                              flushSync(() => setSettings(DEFAULT_SETTINGS));
                            });
                            updateSetting('computerUse', DEFAULT_SETTINGS.computerUse);
                            void fetch('/api/settings/self-improvement', {
                              method: 'PUT',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ enabled: DEFAULT_SETTINGS.selfImprovementEnabled }),
                            }).catch(() => undefined);
                            setHasChanges(false);
                            setShowResetConfirm(false);
                          }}
                          className={`${settingsPanelStyles.dangerButton} h-9 flex-1`}
                        >
                          Confirm
                        </button>
                      </div>
                    </motion.div>
                  </motion.div>
                )}
              </AnimatePresence>
            </motion.div>
          </SettingsOverlay>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showBatmanEgg && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, transition: { duration: 1 } }}
            className="fixed inset-0 z-[100000] pointer-events-none flex items-center justify-center overflow-hidden"
          >
            {/* Chaotic rising black fumes/smog - OPTIMIZED */}
            {Array.from({ length: 8 }).map((_, i) => (
              <motion.div
                key={i}
                initial={{
                  opacity: 0,
                  scale: 0.5,
                  x: `${ (Math.random() - 0.5) * 100 }vw`,
                  y: '120vh'
                }}
                animate={{
                  opacity: [0, 1, 1],
                  scale: [1, 3, 6],
                  x: `${ (Math.random() - 0.5) * 40 }vw`,
                  y: '-80vh'
                }}
                transition={{
                  duration: 1.8 + Math.random() * 1.2,
                  delay: 0.7 + Math.random() * 0.3,
                  ease: "easeIn"
                }}
                className="absolute w-[60vh] h-[60vh] rounded-full z-10"
                style={{
                  background: 'radial-gradient(circle at center, #020202 0%, transparent 70%)',
                  willChange: 'transform, opacity'
                }}
              />
            ))}

            {/* Solid pitch black fallback that swallows the screen fully towards the end */}
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.8, delay: 1.4 }}
              className="absolute inset-0 bg-[#020202] z-0"
            />

            {/* The Text Reveal */}
            <motion.div
              className="relative z-20 text-center flex flex-col items-center justify-center pt-10"
            >
              <motion.h1
                initial={{ opacity: 0, scale: 0.9, y: 10 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                transition={{ duration: 0.8, delay: 1.5, ease: "easeOut" }}
                className="text-[45px] md:text-[80px] font-black italic tracking-tighter text-white drop-shadow-none uppercase leading-tight"
                style={{ WebkitTextStroke: '1px black' }}
              >
                {eggQuotes[eggQuoteIndex].line1}
              </motion.h1>
              <motion.p
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.8, delay: 2.8, ease: "easeOut" }}
                className="text-[25px] md:text-[40px] font-black text-[#FF1A1A] uppercase tracking-[0.2em] mt-4 drop-shadow-none mix-blend-screen"
                style={{ textShadow: "0 0 15px red, 0 0 40px darkred, 0 0 60px black" }}
              >
                {eggQuotes[eggQuoteIndex].line2}
              </motion.p>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>,
    document.body
  );
});
