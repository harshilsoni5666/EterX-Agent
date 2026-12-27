import React from 'react';
import { subscribeVisibleInterval } from '../../lib/app-visibility';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import {
  AlarmClockCheck, AlarmClockOff, Archive, ArchiveRestore, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleCheck,
  Clock3, Copy, ExternalLink, Filter, FolderClosed, FolderOpen, FolderSearch, Hash, History, LayoutList, ListFilter, MessageCircleQuestionMark, MessagesSquare,
  MoreHorizontal, PencilLine, Pin, PinOff, Play, Plus, RefreshCw, RotateCcw, Search, Settings, SquareCheck,
  SquarePen, Trash2, X,
} from 'lucide-react';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import { Tooltip } from '../ui/tooltip';
import { appStorage, appStorageReady, subscribeAppStorageKeys } from '../../lib/client-storage';
import { preloadAppPanel } from '../../lib/preload-app-panel';
import { readRecentProjects, RECENT_PROJECTS_KEY, rememberProject, type RecentProject } from '../../lib/project-folders';
import { buildSidebarNavigation, DEFAULT_SIDEBAR_PREFERENCES, getSidebarProjects, type SidebarChat, type SidebarPreferences } from '../../lib/sidebar-navigation';
import { isSidebarNavigationPreference, readSidebarPreferences, saveSidebarProject, setSidebarEntries, setSidebarOption, setSidebarOrderKeys } from '../../lib/sidebar-navigation-preferences';
import type { ActiveView } from './workspace-navigation';
import { IMPORT_LABELS, type ImportOrigin } from '../../lib/imports/types';
import { chatMatchesScope, chatWorkspaceKey, chatWorkspaceName, RECENTS_CHAT_SCOPE, type ChatScope } from '../../lib/chat-scope';
import { canSettleFocusItem, FOCUS_GROUPS, readFocusTrace, type ChatFocusDisposition, type ChatFocusMutation, type ChatFocusUpdate, type FocusGroup, type FocusQuestionTarget, type FocusStatus } from '../../lib/chat-focus';
import { canSnoozeChat, MAX_SERVER_RUN_SNOOZE_MS, resolveSnoozeOptions } from '../../lib/sidebar-snooze';
import { DESKTOP_SIDEBAR_MIN_WIDTH, showSidebarUndoNotice, useDesktopSidebarPreferences } from '../../lib/sidebar-triage';
import { planForwardNavigation, planSidebarReorder, resolveSidebarFolderDot, shouldRecedeSidebarRow } from '../../lib/sidebar-sort';
import {
  CHAT_MENU_GAP,
  CHAT_MENU_INSET,
  getChatSubmenuPlacement,
  handleSidebarTreeKeyDown,
  type ChatSubmenuPlacement,
} from '../../lib/sidebar-pointer';
import { useChatTerminalCounts } from '../../lib/chat-terminal-store';
import { useDevelopmentSummaries, useWorkspaceBranches } from '../../lib/sidebar-focus-signals';
import type { DevelopmentLink } from '../../lib/development/links';
import { getAskUserResponseKey } from '../../lib/ask-user';
import { useLiveChat, type LiveChatLedger } from '../../lib/live-chat-ledger';
import { formatScheduledDateTime, type ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import { FocusChatPreview, FocusRowContent, FocusRowTitle, FocusTaskRow, useFocusDeviceInfo, useSidebarFocus, type FocusRowVariant } from './sidebar-focus';
import { FocusScrollArea } from './focus-scroll-area';
import { FocusQuestionButton, FocusRowActions } from './sidebar-focus-actions';
import { updateScheduledTaskFocus } from '../../lib/scheduled-task-sync';
import { FocusChatHover } from './sidebar-focus-hover';
import { CustomSnoozeDialog } from './custom-snooze-dialog';
import { useFocusTriage } from './sidebar-focus-triage';
import {
  collectTransferFiles,
  getFocusAutoSettleCandidates,
  orderFocusDragIds,
  planFocusDragInsertion,
  queueSidebarDroppedFiles,
  resolveFocusMultiSelect,
  useDesktopFocusDrag,
  useDesktopFocusList,
  useDesktopFocusSweep,
  type FocusDragCommit,
} from './desktop-focus-list';
import { FocusFolder } from './sidebar-focus-folder';
import { ChatHistoryNotice, type ChatHistoryStatus } from '../chat/chat-history-notice';
import { ProjectPickerLabel, ProjectPickerSearch } from './project-folder-picker';
import pickerStyles from './project-folder-picker.module.css';
import sidebarStyles from './sidebar-navigation.module.css';
import { getClientPlatform, getPrimaryModifierLabel } from '../../lib/platform';
import { SidebarHistory, SidebarNavigationDialog, SidebarOrganizationMenu, useSidebarTitleOverflowSync, type SidebarEdit } from './sidebar-navigation';
import { SidebarProjectDialog } from './sidebar-project-dialog';

const SIDEBAR_DEFAULT_WIDTH = 276;
const SIDEBAR_LEGACY_DEFAULT_WIDTHS = new Set([256, 308]);
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_AUTO_CLOSE_EDGE = 28;
const MAIN_PANE_MIN_WIDTH = 640;
const SIDEBAR_WIDTH_STORAGE_KEY = 'eterx.sidebar.width';
const FOCUS_SHELVES_STORAGE_KEY = 'eterx.sidebar.focusShelves';
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const CHAT_RENDER_BATCH = 160;
const INITIAL_SETTLED_COUNT = 10;
const MORE_SETTLED_COUNT = 25;
const CHAT_SCROLL_SELECTOR = '[data-sidebar-chat-scroll]';

function SidebarLoadingSpinner({ className = 'h-5 w-5' }: { className?: string }) {
  // The sidebar deliberately suppresses SVG transforms. Rotate a dedicated
  // wrapper so icon hover rules cannot freeze a loading indicator.
  return (
    <span className={`eterx-sidebar-loading-spinner ${className}`} aria-hidden="true">
      <svg viewBox="0 0 16 16" fill="none" className="h-full w-full">
        <circle
          cx="8"
          cy="8"
          r="6.5"
          stroke="currentColor"
          strokeOpacity="0.22"
          strokeWidth="1.5"
        />
        <path
          d="M8 1.5A6.5 6.5 0 0 1 12.979 12.178"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}

function SidebarRestoreEdge({ onOpen }: { onOpen: () => void }) {
  const start = React.useRef<{ pointerId: number; x: number } | null>(null);
  return (
    <button
      type="button"
      aria-label="Restore sidebar"
      aria-controls="eterx-sidebar-content"
      className="eterx-sidebar-restore-edge"
      onPointerDown={event => {
        if (event.button !== 0 || event.pointerType !== 'mouse') return;
        start.current = { pointerId: event.pointerId, x: event.clientX };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (start.current?.pointerId !== event.pointerId || event.clientX - start.current.x < SIDEBAR_AUTO_CLOSE_EDGE) return;
        start.current = null;
        onOpen();
      }}
      onLostPointerCapture={() => { start.current = null; }}
      onClick={event => {
        onOpen();
        if (event.detail === 0) requestAnimationFrame(() => {
          const content = document.getElementById('eterx-sidebar-content');
          content?.querySelector<HTMLButtonElement>('.eterx-sidebar-toggle, nav button')?.focus();
        });
      }}
    />
  );
}

function SidebarChatTitleInput({
  initialTitle,
  value,
  className,
  onChange,
  onFinish,
}: {
  initialTitle: string;
  value: string;
  className: string;
  onChange: (value: string) => void;
  onFinish: (nextTitle: string | null, restoreFocus: boolean) => void;
}) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  const finishedRef = React.useRef(false);

  React.useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.select();
  }, []);

  const finish = (save: boolean, restoreFocus: boolean) => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    const trimmed = value.trim();
    onFinish(save && trimmed && trimmed !== initialTitle ? trimmed : null, restoreFocus);
  };

  return (
    <input
      ref={inputRef}
      value={value}
      aria-label="Chat title"
      onChange={event => onChange(event.target.value)}
      onBlur={() => finish(true, false)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          finish(true, true);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          finish(false, true);
        }
      }}
      className={className}
      onClick={event => event.stopPropagation()}
    />
  );
}

function SidebarChatQuestion({ chatId, statusId, title, ledger, focusedQuestion, onOpenQuestion }: {
  chatId: string;
  statusId: string;
  title: string;
  ledger: LiveChatLedger;
  focusedQuestion?: FocusQuestionTarget | null;
  onOpenQuestion: SidebarProps['onOpenFocusQuestion'];
}) {
  const subscribe = React.useCallback((listener: () => void) => ledger.subscribeChat(chatId, listener), [chatId, ledger]);
  const readQuestion = React.useCallback(() => {
    const chat = ledger.getChat(chatId);
    return chat ? getAskUserResponseKey(readFocusTrace(chat.traceLogs).question) : '';
  }, [chatId, ledger]);
  const responseKey = React.useSyncExternalStore(subscribe, readQuestion, () => '');

  return (
    <div id={statusId} className="eterx-sidebar-chat-status">
      {responseKey && (
        <button
          type="button"
          className="eterx-sidebar-chat-input"
          aria-label={`Needs input. Answer question from ${title}`}
          aria-expanded={focusedQuestion?.chatId === chatId && focusedQuestion.responseKey === responseKey}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            onOpenQuestion({ chatId, responseKey }, event.currentTarget);
          }}
        >
          <MessageCircleQuestionMark size={13} strokeWidth={1.8} aria-hidden="true" />
          <span>Needs input</span>
        </button>
      )}
    </div>
  );
}

function getSnoozeOptions(now: number) {
  const today = new Date(now);
  const evening = new Date(today);
  evening.setHours(18, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const nextWeek = new Date(today);
  const daysUntilMonday = (8 - today.getDay()) % 7 || 7;
  nextWeek.setDate(today.getDate() + daysUntilMonday);
  nextWeek.setHours(9, 0, 0, 0);
  return [
    { label: 'This evening', wakeAt: evening.getTime() },
    { label: 'In 1 hour', wakeAt: now + HOUR_MS },
    { label: 'In 3 hours', wakeAt: now + 3 * HOUR_MS },
    { label: 'Tomorrow', wakeAt: tomorrow.getTime() },
    { label: 'Next week', wakeAt: nextWeek.getTime() },
  ].filter(option => option.wakeAt > now);
}

async function setThreadSnooze(chatId: string, runId: string, wakeAt: number | null) {
  const response = await fetch('/api/agent/snooze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId, runId, wakeAt }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || 'Could not update the snooze time. Try again.');
  }
}

function ImportOriginMark({ origin, folder }: { origin: ImportOrigin; folder?: string | null }) {
  const provider = origin.provider;
  const label = `Imported from ${IMPORT_LABELS[provider]}${folder ? ` · ${folder}` : ''}`;
  return (
    <span className="eterx-sidebar-import-origin" title={label} role="img" aria-label={`Imported from ${IMPORT_LABELS[provider]}`}>
      {provider === 'cursor' ? <>
        <img className="eterx-sidebar-import-logo eterx-sidebar-import-logo-cursor-dark" src="/icons/import-providers/cursor-dark.png" alt="" draggable={false} />
        <img className="eterx-sidebar-import-logo eterx-sidebar-import-logo-cursor-light" src="/icons/import-providers/cursor-light.png" alt="" draggable={false} />
      </> : <img className={`eterx-sidebar-import-logo eterx-sidebar-import-logo-${provider}`} src={provider === 'codex' ? '/icons/providers/openai.svg' : '/icons/import-providers/claude.png'} alt="" draggable={false} />}
    </span>
  );
}

const getSidebarViewportMax = (viewportWidth: number) => viewportWidth < DESKTOP_SIDEBAR_MIN_WIDTH
  ? SIDEBAR_MAX_WIDTH
  : Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, viewportWidth - MAIN_PANE_MIN_WIDTH));

const getSidebarViewportMin = (_viewportWidth: number) => {
  return SIDEBAR_MIN_WIDTH;
};
const clampSidebarWidth = (width: number) => {
  const viewportWidth = typeof window === 'undefined' ? 1440 : window.innerWidth;
  const responsiveMin = getSidebarViewportMin(viewportWidth);
  const responsiveMax = getSidebarViewportMax(viewportWidth);
  return Math.min(responsiveMax, Math.max(responsiveMin, Math.round(width)));
};
const getAdaptiveSidebarDefault = (_viewportWidth: number) => {
  return SIDEBAR_DEFAULT_WIDTH;
};

const formatChatUpdatedAt = (updatedAt: number, now: number) => {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return '';

  const age = Math.max(0, now - updatedAt);
  if (age < MINUTE_MS) return 'now';
  if (age < HOUR_MS) return `${ Math.max(1, Math.floor(age / MINUTE_MS)) }m`;
  if (age < DAY_MS) return `${ Math.max(1, Math.floor(age / HOUR_MS)) }h`;
  if (age < 30 * DAY_MS) return `${ Math.max(1, Math.floor(age / DAY_MS)) }d`;

  const date = new Date(updatedAt);
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};

const SidebarToggleIcon = ({ isOpen, isHovered, sizeClass = "w-[18px] h-[18px]" }: { isOpen: boolean, isHovered: boolean, sizeClass?: string }) => {
  if (isOpen) {
    if (isHovered) {
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className={`${ sizeClass } text-[var(--sidebar-hover-text)] transition-colors duration-150`}>
          <rect x="3" y="3" width="18" height="18" rx="5" />
          <path d="M9 3v18" />
          <path d="M16 15l-3-3 3-3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    }

    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className={`${ sizeClass } text-[var(--sidebar-muted-text)] transition-colors duration-150`}>
        <rect x="3" y="3" width="18" height="18" rx="5" />
        <path d="M9 3v18" />
      </svg>
    );
  }

  if (isHovered) {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className={`${ sizeClass } text-[var(--sidebar-hover-text)] transition-colors duration-150`}>
        <rect x="3" y="3" width="18" height="18" rx="5" />
        <path d="M9 3v18" />
        <path d="M13 9l3 3-3 3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className={`${ sizeClass } text-[var(--sidebar-muted-text)] transition-colors duration-150`}>
      <rect x="3" y="3" width="18" height="18" rx="5" />
      <path d="M9 3v18" />
    </svg>
  );
};

const handleMenuKeyboardNavigation = (event: React.KeyboardEvent<HTMLElement>) => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitem"], button[role="menuitemradio"]'),
  ).filter(item => !item.disabled);
  if (items.length === 0) return;

  const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
  let nextIndex = currentIndex;
  if (event.key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
  if (event.key === 'ArrowUp') nextIndex = currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
  if (event.key === 'Home') nextIndex = 0;
  if (event.key === 'End') nextIndex = items.length - 1;
  event.preventDefault();
  if (nextIndex !== currentIndex) items[nextIndex]?.focus();
};

type ChatSubmenuKind = 'project' | 'section' | 'snooze' | 'run-snooze';

function SidebarScopeMenuItem({ label, title, icon, selected, onSelect }: {
  label: React.ReactNode;
  title?: string;
  icon: React.ReactNode;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button type="button" role="menuitemradio" aria-checked={selected} data-menu-autofocus={selected || undefined}
      title={title ?? (typeof label === 'string' ? label : undefined)}
      onClick={onSelect} className={pickerStyles.row}>
      {icon}
      {typeof label === 'string' ? <span className={pickerStyles.label + ' ' + pickerStyles.name}>{label}</span> : label}
      {selected && <Check className={pickerStyles.check} strokeWidth={2} aria-hidden="true" />}
    </button>
  );
}

const lightweightSidebarCss = `
:root[data-theme="dark"] .eterx-sidebar-shell {
    --sidebar-hover-bg: rgba(255, 255, 255, 0.055);
    --sidebar-chat-hover-bg: rgba(255, 255, 255, 0.055);
    --sidebar-chat-active-bg: rgba(255, 255, 255, 0.085);
    --sidebar-toggle-hover-bg: rgba(255, 255, 255, 0.06);
    --sidebar-active-bg: rgba(255, 255, 255, 0.085);
    --sidebar-toggle-active-bg: rgba(255, 255, 255, 0.09);
    --sidebar-active-border: transparent;
    --sidebar-active-fade: rgba(15, 15, 15, 0.96);
    --sidebar-menu-bg: #0f0f0f;
    --sidebar-menu-border: transparent;
    --sidebar-active-shadow: none;
    --sidebar-unread-dot: #4ea1ff;
    --sidebar-unread-dot-ring: rgba(78, 161, 255, 0.18);
    --sidebar-muted-text: #8f8f8f;
    --sidebar-time-text: #8f8f8f;
    --sidebar-hover-text: #f1f3f7;
    --sidebar-active-text: #f1f3f7;
    --sidebar-strong-text: #f1f3f7;
    --sidebar-status-blue: #9ccaff;
  }

  :root[data-theme="light"] .eterx-sidebar-shell {
    --sidebar-hover-bg: #EDEDEB;
    --sidebar-chat-hover-bg: #ededeb;
    --sidebar-chat-active-bg: #e3e3e0;
    --sidebar-toggle-hover-bg: #EDEDEB;
    --sidebar-active-bg: #E3E3E0;
    --sidebar-toggle-active-bg: #DADAD6;
    --sidebar-hover-border: transparent;
    --sidebar-active-border: rgba(0, 0, 0, 0.08);
    --sidebar-focus-ring: transparent;
    --sidebar-active-fade: #E8E8E8;
    --sidebar-menu-bg: #FFFFFF;
    --sidebar-menu-border: transparent;
    --sidebar-active-shadow: none;
    --sidebar-unread-dot: #228BE6;
    --sidebar-unread-dot-ring: rgba(34, 139, 230, 0.16);
    --sidebar-time-text: rgba(75, 73, 69, 0.62);
    --sidebar-status-blue: #215d9a;
    animation: none !important;
  }

  :root[data-theme="light"] .eterx-sidebar-shell[data-focus-mode="true"] {
    --sidebar-active-bg: #ffffff;
    --sidebar-active-border: rgba(0, 0, 0, 0.09);
  }

  .eterx-sidebar-shell .eterx-sidebar-profile,
  .eterx-sidebar-shell .eterx-sidebar-profile-card,
  .eterx-sidebar-shell .eterx-sidebar-profile-avatar,
  .eterx-sidebar-shell .eterx-sidebar-avatar,
  .eterx-sidebar-menu {
    -webkit-backdrop-filter: none !important;
    backdrop-filter: none !important;
    box-shadow: none !important;
  }

  .eterx-sidebar-shell[hidden] {
    display: none !important;
  }

  .eterx-sidebar-restore-edge {
    position: absolute;
    inset: var(--eterx-shell-topbar-height) auto 0 0;
    width: 5px;
    z-index: 101;
    background: transparent;
    cursor: ew-resize;
  }

  .eterx-sidebar-restore-edge:hover,
  .eterx-sidebar-restore-edge:focus-visible {
    background: color-mix(in srgb, var(--sidebar-status-blue) 35%, transparent);
  }

  .eterx-sidebar-focus-list {
    --sidebar-focus-working: #5ca8ff;
    --sidebar-focus-done: #68d6b5;
    --sidebar-focus-input: #74a8ff;
    --sidebar-focus-schedule: #efbd79;
    --sidebar-focus-error: #f29a9c;
    --sidebar-focus-claude-color: #db886d;
    display: flex;
    flex-direction: column;
    min-block-size: 0;
  }

  :root[data-theme="light"] .eterx-sidebar-focus-list {
    --sidebar-focus-working: #215d9a;
    --sidebar-focus-done: #16765d;
    --sidebar-focus-input: #2b5cb8;
    --sidebar-focus-schedule: #805019;
    --sidebar-focus-error: #a63843;
    --sidebar-focus-claude-color: #9d4c32;
  }

  .eterx-focus-scroll-root {
    position: relative;
    display: flex;
    flex: 1 1 0;
    min-block-size: 0;
    overflow: hidden;
  }

  .eterx-focus-scrollbar-track {
    position: absolute;
    top: 4px;
    right: 2px;
    bottom: 4px;
    width: 8px;
    padding-left: 4px;
    z-index: 15;
    opacity: 0;
    transition: opacity 220ms ease 250ms;
    touch-action: none;
  }

  .eterx-focus-scrollbar-track:is([data-hovering], [data-scrolling], [data-dragging], :hover) {
    opacity: 1;
    transition-delay: 0ms;
  }

  .eterx-focus-scrollbar-thumb {
    width: 100%;
    border-radius: 9999px;
    background: rgb(255 255 255 / 16%);
    transition: background-color 120ms ease;
    cursor: pointer;
  }

  .eterx-focus-scrollbar-track:is(:hover, [data-dragging]) .eterx-focus-scrollbar-thumb {
    background: rgb(255 255 255 / 32%);
  }

  :root[data-theme="light"] .eterx-focus-scrollbar-thumb {
    background: rgb(0 0 0 / 15%);
  }

  :root[data-theme="light"] .eterx-focus-scrollbar-track:is(:hover, [data-dragging]) .eterx-focus-scrollbar-thumb {
    background: rgb(0 0 0 / 28%);
  }

  .eterx-sidebar-recents-scroll {
    scroll-behavior: auto;
  }

  .eterx-sidebar-focus-scroll {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-block-size: 0;
    overflow: hidden auto;
    scrollbar-width: none;
    overscroll-behavior: contain;
  }

  .eterx-sidebar-focus-unified {
    flex: 1 1 0;
    width: 100%;
    height: 100%;
    padding: 4px 8px 8px;
  }

  .eterx-sidebar-focus-unified[data-focus-dragging="true"] {
    padding-bottom: 52px;
  }

  .eterx-sidebar-focus-scroll[data-focus-dragging="true"] {
    cursor: grabbing;
    user-select: none;
    overflow-anchor: none;
    --focus-slide: transform 125ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }

  .eterx-sidebar-focus-scroll[data-focus-dragging="true"] .eterx-sidebar-focus-row {
    content-visibility: visible;
    transition: var(--focus-slide), opacity 140ms ease;
  }

  .eterx-sidebar-focus-scroll[data-focus-dragging="true"] .eterx-sidebar-focus-row:not([data-dragging="true"]):hover {
    background: transparent;
  }

  .eterx-sidebar-focus-scroll[data-focus-dragging="true"] .eterx-sidebar-focus-row:not([data-dragging="true"]) :is(.eterx-focus-row-actions, .eterx-sidebar-focus-options) {
    opacity: 0 !important;
    pointer-events: none !important;
  }

  .eterx-sidebar-focus-scroll[hidden] {
    display: none;
  }

  .eterx-sidebar-focus-scroll > * {
    flex-shrink: 0;
  }

  .eterx-sidebar-focus-shelf {
    display: flex;
    flex-direction: column;
    flex: 0 0 auto;
    gap: 2px;
    min-block-size: 32px;
  }

  .eterx-sidebar-focus-shelf-push {
    margin-top: auto;
    padding-top: 8px;
  }

  .eterx-focus-drag-boundary {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 0;
    margin: 0;
    padding: 0 8px;
    overflow: hidden;
    font-size: 11px;
    font-weight: 500;
    letter-spacing: 0.02em;
    color: color-mix(in srgb, var(--sidebar-muted-text) 78%, transparent);
    user-select: none;
    transition: var(--focus-slide, transform 0s), color 120ms ease;
  }

  .eterx-focus-drag-boundary::after {
    content: "";
    flex: 1;
    height: 1px;
    background: color-mix(in srgb, var(--sidebar-active-border) 55%, transparent);
    transition: background-color 120ms ease;
  }

  .eterx-focus-drag-boundary[data-pinned-divider="true"] {
    height: 1px;
    margin: 3px 8px;
    padding: 0;
    overflow: visible;
  }

  .eterx-focus-drag-boundary[data-pinned-divider="true"]::after {
    background: color-mix(in srgb, var(--sidebar-active-border) 68%, transparent);
  }

  .eterx-focus-drag-boundary[data-visible="true"],
  .eterx-focus-drag-boundary[data-drop-active="true"] {
    height: 24px;
    margin: 0;
    padding: 0 8px;
  }

  .eterx-focus-drag-boundary[data-drop-active="true"] {
    color: var(--sidebar-status-blue);
  }

  .eterx-focus-drag-boundary[data-drop-active="true"]::after {
    background: color-mix(in srgb, var(--sidebar-status-blue) 45%, transparent);
  }

  .eterx-focus-section-placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 36px;
    margin: 2px 4px;
    padding: 0 10px;
    border-radius: 6px;
    border: 1px dashed color-mix(in srgb, var(--sidebar-active-border) 85%, transparent);
    color: var(--sidebar-muted-text);
    font-size: 12px;
    font-weight: 500;
    user-select: none;
    transition: color 120ms ease, border-color 120ms ease, background-color 120ms ease;
  }

  .eterx-focus-section-placeholder[data-drop-active="true"] {
    color: var(--sidebar-status-blue);
    border-color: color-mix(in srgb, var(--sidebar-status-blue) 58%, transparent);
    background: color-mix(in srgb, var(--sidebar-status-blue) 9%, transparent);
  }

  .eterx-focus-drag-badges {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-left: auto;
    flex-shrink: 0;
    pointer-events: none;
  }

  .eterx-focus-drag-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--sidebar-active-border) 55%, transparent);
    color: var(--sidebar-strong-text);
    font-size: 10.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }

  .eterx-focus-drop-verb-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 20px;
    padding: 0 6px;
    border-radius: 4px;
    border: 1px solid color-mix(in srgb, var(--sidebar-status-blue) 42%, transparent);
    background: color-mix(in srgb, var(--sidebar-status-blue) 12%, transparent);
    color: var(--sidebar-status-blue);
    font-size: 11px;
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
  }

  .eterx-sidebar-focus-row {
    position: relative;
    display: flex;
    align-items: center;
    flex-shrink: 0;
    width: 100%;
    padding: 6px 10px;
    border: 1px solid transparent;
    border-radius: 6px;
    text-align: left;
    cursor: pointer;
    content-visibility: auto;
    contain-intrinsic-block-size: auto 78px;
    transition: none;
  }

  .eterx-sidebar-focus-row[data-recede-working="true"]:not([aria-current="page"], [aria-pressed="true"], [data-multi-selected="true"], :has(:focus-visible)) {
    opacity: 0.78;
  }

  .eterx-sidebar-focus-row[data-has-draft="true"]:not([aria-current="page"], [aria-pressed="true"], [data-multi-selected="true"]) {
    background: color-mix(in srgb, #f59e0b 3.5%, transparent);
  }

  .eterx-sidebar-focus-row[data-has-draft="true"]:not([aria-current="page"], [aria-pressed="true"], [data-multi-selected="true"]):is(:hover, :focus-visible) {
    background: color-mix(in srgb, #f59e0b 6.5%, transparent);
  }

  .eterx-sidebar-focus-row:is(:hover, :focus-visible, [data-menu-open="true"]),
  .eterx-sidebar-focus-group:is(:hover, :focus-visible) {
    background: var(--sidebar-chat-hover-bg, var(--sidebar-hover-bg));
  }

  .eterx-sidebar-focus-row:is([aria-current="page"], [aria-pressed="true"]) {
    background: var(--sidebar-active-bg);
    border-color: var(--sidebar-active-border);
  }

  .eterx-sidebar-focus-row[data-multi-selected="true"] {
    background: color-mix(in srgb, var(--sidebar-status-blue) 10%, var(--sidebar-active-bg));
    border-color: color-mix(in srgb, var(--sidebar-status-blue) 35%, transparent);
  }

  .eterx-sidebar-focus-card {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    min-width: 0;
    flex: 1;
    row-gap: 3px;
  }

  .eterx-sidebar-focus-row-header,
  .eterx-sidebar-focus-row-footer,
  .eterx-sidebar-focus-title-line {
    display: flex;
    align-items: center;
    min-width: 0;
    gap: 6px;
  }

  .eterx-sidebar-focus-row-header,
  .eterx-sidebar-focus-row-footer {
    min-height: 18px;
    color: var(--sidebar-muted-text);
    font-size: 12px;
    line-height: 16px;
  }

  .eterx-sidebar-focus-row-header {
    height: 20px;
    min-height: 20px;
  }

  .eterx-sidebar-focus-machine {
    min-width: 0;
    flex: 100 1 0%;
    max-width: max-content;
    display: flex;
    align-items: center;
    gap: 5px;
    color: var(--sidebar-muted-text);
  }

  .eterx-sidebar-focus-machine svg {
    flex-shrink: 0;
    opacity: 0.85;
  }

  .eterx-sidebar-focus-workspace,
  .eterx-sidebar-focus-detail {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .eterx-sidebar-focus-workspace {
    color: var(--sidebar-muted-text);
    font-weight: 400;
  }

  .eterx-sidebar-focus-title-line {
    align-items: baseline;
  }

  .eterx-sidebar-focus-title,
  .eterx-sidebar-focus-title-input {
    color: var(--sidebar-strong-text);
    font-size: 14px;
    font-weight: 500;
    line-height: 20px;
    min-width: 0;
  }

  .eterx-sidebar-focus-title {
    display: block;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .eterx-sidebar-focus-title.eterx-sidebar-focus-title-wrap {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    white-space: normal;
    overflow-wrap: anywhere;
    text-overflow: clip;
  }

  .eterx-focus-pin-indicator {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 15px;
    height: 15px;
    border-radius: 4px;
    color: var(--sidebar-muted-text);
    opacity: 0.72;
    cursor: pointer;
    transition: color 120ms ease, opacity 120ms ease;
  }

  .eterx-focus-pin-indicator .eterx-focus-unpin-icon {
    display: none;
  }

  .eterx-focus-pin-indicator:is(:hover, :focus-visible) {
    color: var(--sidebar-strong-text);
    opacity: 1;
  }

  .eterx-focus-pin-indicator:is(:hover, :focus-visible) .eterx-focus-pin-icon {
    display: none;
  }

  .eterx-focus-pin-indicator:is(:hover, :focus-visible) .eterx-focus-unpin-icon {
    display: block;
  }

  .eterx-sidebar-focus-row.eterx-sidebar-focus-row-slim {
    height: 36px;
    min-height: 36px;
    padding: 0 9px;
    contain-intrinsic-block-size: auto 36px;
  }

  .eterx-sidebar-focus-card.eterx-sidebar-focus-card-slim {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 6px;
  }

  .eterx-sidebar-focus-slim-title {
    min-width: 0;
    flex: 1;
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .eterx-sidebar-focus-card-slim .eterx-sidebar-focus-title {
    font-size: 13.5px;
    line-height: 19px;
  }

  [data-desktop-focus-scroll] {
    --focus-fade-top: 0px;
    --focus-fade-bottom: 0px;
    mask-image: linear-gradient(to bottom, transparent, black var(--focus-fade-top), black calc(100% - var(--focus-fade-bottom)), transparent);
  }

  [data-desktop-focus-scroll][data-scroll-top] { --focus-fade-top: 14px; }
  [data-desktop-focus-scroll][data-scroll-bottom] { --focus-fade-bottom: 14px; }

  .eterx-sidebar-focus-row[data-swept],
  .eterx-sidebar-focus-row[data-drop-position="inside"],
  .eterx-focus-folder-drop[data-drop-active="true"] > .eterx-focus-folder > .eterx-focus-folder-header {
    background: var(--sidebar-active-bg);
    border-color: var(--sidebar-status-blue);
  }

  .eterx-sidebar-focus-shelf[data-drop-active="true"] > .eterx-sidebar-focus-group {
    color: var(--sidebar-status-blue);
    background: color-mix(in srgb, var(--sidebar-status-blue) 9%, var(--sidebar-active-bg));
  }

  .eterx-sidebar-focus-row[data-dragging="true"] {
    z-index: 35;
    position: relative;
    opacity: 1 !important;
    cursor: grabbing;
    background: var(--sidebar-active-bg);
    border-color: color-mix(in srgb, var(--sidebar-status-blue) 32%, var(--sidebar-active-border));
    box-shadow: 0 12px 28px rgb(0 0 0 / 0.48), 0 0 0 1px color-mix(in srgb, var(--sidebar-active-border) 80%, transparent);
    transition: background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease !important;
    will-change: transform;
  }

  :root[data-theme="light"] .eterx-sidebar-focus-row[data-dragging="true"] {
    box-shadow: 0 10px 24px rgb(0 0 0 / 0.14), 0 0 0 1px color-mix(in srgb, var(--sidebar-active-border) 90%, transparent);
  }

  .eterx-sidebar-focus-row[data-drag-secondary="true"] {
    display: none !important;
  }

  .eterx-focus-jump-hint {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    border-radius: 4px;
    border: 1px solid var(--sidebar-active-border);
    background: var(--sidebar-active-bg);
    color: var(--sidebar-muted-text);
    font-size: 10.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }

  .eterx-focus-folder {
    margin: 4px 0 0;
  }

  .eterx-focus-folder-header {
    position: relative;
    display: flex;
    align-items: center;
    min-height: 32px;
    color: color-mix(in srgb, var(--sidebar-strong-text) 90%, transparent);
    border: 1px solid transparent;
    border-radius: 7px;
  }

  .eterx-focus-folder-header:hover { background: var(--sidebar-chat-hover-bg, var(--sidebar-hover-bg)); }
  .eterx-focus-folder-header > button:first-child {
    display: flex;
    min-width: 0;
    flex: 1;
    align-items: center;
    height: 32px;
    padding: 0 9px;
    gap: 8px;
    font-size: 13.5px;
    font-weight: 500;
    cursor: pointer;
    text-align: left;
  }

  .eterx-focus-folder-chevron {
    flex-shrink: 0;
    color: var(--sidebar-muted-text);
    transition: rotate 140ms ease;
  }
  .eterx-focus-folder-header[data-collapsed="true"] .eterx-focus-folder-chevron { rotate: -90deg; }

  .eterx-focus-folder-count {
    font-size: 12px;
    font-weight: 400;
    color: var(--sidebar-muted-text);
    font-variant-numeric: tabular-nums;
  }

  .eterx-focus-folder-add {
    position: absolute;
    right: 24px;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    border-radius: 5px;
    color: var(--sidebar-muted-text);
    opacity: 0;
    pointer-events: none;
    cursor: pointer;
    transition: opacity 120ms ease, color 120ms ease, background-color 120ms ease;
  }

  .eterx-focus-folder-add:hover {
    color: var(--sidebar-strong-text);
    background: color-mix(in srgb, var(--sidebar-strong-text) 9%, transparent);
  }

  .eterx-focus-folder-header:is(:hover, :has(:focus-visible)) > .eterx-focus-folder-add {
    opacity: 1;
    pointer-events: auto;
  }

  .eterx-focus-folder-header:is(:hover, :has(:focus-visible)) .eterx-focus-folder-count {
    opacity: 0;
  }

  .eterx-focus-folder-dot {
    border-radius: 50%;
    width: 6px;
    height: 6px;
    flex: 0 0 auto;
    background: var(--sidebar-status-blue);
  }

  .eterx-focus-folder-dot[data-kind="failed"] { background: var(--sidebar-focus-error); }
  .eterx-focus-folder-dot[data-kind="attention"] { background: var(--sidebar-focus-schedule); }
  .eterx-focus-folder-dot[data-kind="unread"] { background: var(--sidebar-focus-done); }
  .eterx-focus-folder-dot[data-kind="working"] { background: var(--sidebar-focus-working); }
  .eterx-focus-folder > div:not(.eterx-focus-folder-header) .eterx-sidebar-focus-row { padding-left: 33px; }

  .eterx-focus-show-more {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    height: 32px;
    padding: 0 10px 0 33px;
    border-radius: 7px;
    color: var(--sidebar-muted-text);
    cursor: pointer;
    font-size: 12px;
    transition: color 120ms ease, background-color 120ms ease;
  }
  .eterx-focus-show-more:hover {
    background: var(--sidebar-chat-hover-bg, var(--sidebar-hover-bg));
    color: var(--sidebar-strong-text);
  }

  .eterx-focus-empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 24px 10px;
    text-align: center;
    font-size: 12px;
    color: color-mix(in srgb, var(--sidebar-muted-text) 78%, transparent);
  }

  .eterx-focus-empty-action {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 7px;
    border: 1px solid var(--sidebar-active-border);
    font-size: 11px;
    font-weight: 500;
    color: var(--sidebar-muted-text);
    cursor: pointer;
    transition: background-color 120ms ease, color 120ms ease;
  }

  .eterx-focus-empty-action:hover {
    background: var(--sidebar-chat-hover-bg, var(--sidebar-hover-bg));
    color: var(--sidebar-strong-text);
  }

  .eterx-sidebar-focus-card[data-compact] {
    row-gap: 1px;
  }

  .eterx-focus-workspace-label {
    display: inline-flex;
    flex: 0 0 auto;
    min-width: 0;
    gap: 5px;
    align-items: center;
  }

  .eterx-focus-workspace-label:has(.eterx-sidebar-focus-workspace) {
    flex: 100 1 0%;
    max-width: max-content;
  }

  .eterx-focus-workspace-dim {
    filter: grayscale(1);
    opacity: .48;
  }

  .eterx-sidebar-focus-row:is(:has(:focus-visible), [aria-current], [data-multi-selected="true"]) .eterx-focus-workspace-dim {
    filter: none;
    opacity: 1;
  }

  .eterx-focus-branch-chip,
  .eterx-focus-meta-chip,
  .eterx-focus-dev-chip,
  .eterx-focus-terminal-chip,
  .eterx-focus-provider-stack {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    min-width: 0;
    color: var(--sidebar-muted-text);
    white-space: nowrap;
    font-size: 11px;
  }

  .eterx-focus-branch-chip {
    flex: 0 1 auto;
    min-width: 0;
    max-width: max-content;
  }

  .eterx-focus-footer-end {
    margin-inline-start: auto;
    display: inline-flex;
    flex: 100 1 0%;
    min-width: 0;
    max-width: max-content;
    justify-content: flex-end;
    align-items: center;
    gap: 6px;
  }

  .eterx-focus-branch-chip > span,
  .eterx-focus-dev-chip > span {
    text-overflow: ellipsis;
    overflow: hidden;
  }

  .eterx-focus-branch-chip > svg,
  .eterx-focus-dev-chip > svg,
  .eterx-focus-meta-chip > svg {
    flex: 0 0 auto;
  }

  :is(.eterx-focus-terminal-chip, .eterx-focus-dev-chip, .eterx-focus-preview-link) {
    border-radius: 5px;
    cursor: pointer;
    padding: 2px 3px;
  }

  :is(.eterx-focus-terminal-chip, .eterx-focus-dev-chip, .eterx-focus-preview-link):is(:hover, :focus-visible) {
    background: var(--sidebar-hover-bg);
    color: var(--sidebar-hover-text);
  }

  .eterx-focus-dev-chip[data-pr-state="merged"] {
    color: var(--sidebar-status-blue);
  }

  .eterx-focus-terminal-chip svg {
    animation: eterx-focus-terminal-pulse 2s ease-in-out infinite;
  }

  @keyframes eterx-focus-terminal-pulse {
    0%, 100% { opacity: .65; }
    50% { opacity: 1; }
  }

  .eterx-focus-provider-stack {
    flex: 0 0 auto;
    gap: 0;
    opacity: 0.78;
  }

  .eterx-sidebar-focus-row:is(:has(:focus-visible), [aria-current="page"], [aria-pressed="true"], [data-multi-selected="true"]) .eterx-focus-provider-stack {
    opacity: 1;
  }

  .eterx-sidebar-focus-provider-prior {
    opacity: .55;
    filter: grayscale(1);
    margin-right: -4px;
  }

  .eterx-focus-draft-row {
    display: flex;
    min-height: 34px;
    align-items: center;
    gap: 7px;
    margin: 0 2px 4px;
    padding: 5px 8px;
    border-radius: 7px;
    color: var(--sidebar-muted-text);
    font-size: 12px;
    cursor: pointer;
  }

  .eterx-focus-draft-row:is(:hover, :focus-visible, [aria-current]) {
    color: var(--sidebar-hover-text);
    background: var(--sidebar-hover-bg);
  }

  .eterx-focus-draft-pill {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    color: var(--sidebar-focus-schedule);
  }

  .eterx-sidebar-focus-status:is([data-status="approval"], [data-status="limited"]) {
    color: var(--sidebar-focus-schedule);
  }

  .eterx-sidebar-focus-status:is([data-status="waiting"], [data-status="pending"]) {
    color: var(--sidebar-muted-text);
  }

  .eterx-focus-preview-link {
    display: flex;
    align-items: center;
    text-align: left;
    gap: 5px;
  }

  .eterx-sidebar-focus-row[data-title-pending] .eterx-sidebar-focus-title {
    animation: eterx-focus-terminal-pulse 2s ease-in-out infinite;
  }

  .eterx-sidebar-focus-title-input {
    width: 100%;
    background: transparent;
  }

  .eterx-sidebar-focus-row:not([data-focus-status], [aria-current="page"], [aria-pressed="true"], [data-focus-unread]) .eterx-sidebar-focus-title {
    color: var(--sidebar-strong-text);
    font-weight: 500;
  }

  .eterx-sidebar-focus-row:not([aria-current="page"], [aria-pressed="true"], [data-multi-selected="true"], [data-focus-unread]) .eterx-sidebar-focus-card[data-recede] .eterx-sidebar-focus-title {
    color: color-mix(in srgb, var(--sidebar-strong-text) 75%, transparent);
    font-weight: 400;
  }

  .eterx-sidebar-focus-row:not(:hover, :has(:focus-visible), [aria-current="page"], [aria-pressed="true"], [data-multi-selected="true"], [data-focus-unread]) .eterx-sidebar-focus-card-slim[data-recede] .eterx-sidebar-focus-title {
    color: var(--sidebar-muted-text);
    font-weight: 400;
  }

  .eterx-sidebar-focus-age,
  .eterx-sidebar-focus-status {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }

  .eterx-sidebar-focus-age {
    color: color-mix(in srgb, var(--sidebar-muted-text) 82%, transparent);
    font-weight: 400;
  }

  .eterx-sidebar-focus-status {
    color: var(--sidebar-working-text);
    font-weight: 500;
  }

  .eterx-sidebar-focus-status-icon,
  .eterx-sidebar-focus-provider {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
  }

  .eterx-sidebar-focus-provider {
    justify-content: center;
    width: 15px;
    height: 15px;
    color: var(--sidebar-text);
    --provider-icon-neutral: currentColor;
  }

  .eterx-sidebar-focus-claude {
    width: 15px;
    height: 15px;
    background: var(--sidebar-focus-claude-color);
    mask: url("/icons/files/claude.svg") center / contain no-repeat;
  }

  .eterx-sidebar-focus-status[data-status="done"] {
    color: var(--sidebar-focus-done);
  }

  .eterx-sidebar-focus-status[data-status="input"] {
    color: var(--sidebar-focus-input);
  }

  .eterx-sidebar-focus-status:is([data-status="scheduled"], [data-status="queued"]) {
    color: var(--sidebar-focus-schedule);
  }

  .eterx-sidebar-focus-status[data-status="failed"] {
    color: var(--sidebar-focus-error);
  }

  .eterx-sidebar-focus-status:is([data-status="paused"], [data-status="stopped"]) {
    color: var(--sidebar-muted-text);
  }

  .eterx-sidebar-focus-status[data-status="working"] {
    color: var(--sidebar-focus-working);
  }

  .eterx-sidebar-focus-status[data-status="working"] .eterx-sidebar-focus-status-icon svg {
    animation: eterx-sidebar-spin 2.8s linear infinite;
    will-change: transform;
  }

  @media (prefers-reduced-motion: reduce) {
    .eterx-sidebar-focus-row,
    .eterx-focus-drag-boundary,
    .eterx-focus-section-placeholder {
      transition: none !important;
    }

    .eterx-sidebar-focus-status[data-status="working"] .eterx-sidebar-focus-status-icon svg {
      animation: none;
    }
  }

  .eterx-sidebar-focus-group {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-height: 32px;
    padding: 0 10px;
    color: color-mix(in srgb, var(--sidebar-muted-text) 92%, transparent);
    border-radius: 7px;
    cursor: pointer;
    font-size: 12px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    transition: color 120ms ease, background-color 120ms ease;
  }

  .eterx-sidebar-focus-group-count {
    margin-inline-start: auto;
    font-size: 12px;
    font-weight: 400;
    color: color-mix(in srgb, var(--sidebar-muted-text) 78%, transparent);
  }

  .eterx-sidebar-focus-group svg {
    color: color-mix(in srgb, var(--sidebar-muted-text) 78%, transparent);
    transition: rotate 140ms ease;
  }

  .eterx-sidebar-focus-group[aria-expanded="false"] svg {
    rotate: -90deg;
  }

  .eterx-sidebar-shell :is(.eterx-sidebar-focus-row, .eterx-sidebar-focus-group, .eterx-sidebar-focus-title-input):focus-visible {
    outline: 1px solid color-mix(in srgb, var(--sidebar-strong-text) 36%, transparent) !important;
    outline-offset: -1px;
  }

  .eterx-sidebar-focus-status:is([data-status="snoozed"], [data-status="woke"]) {
    color: var(--sidebar-focus-schedule);
  }

  .eterx-sidebar-focus-status.eterx-focus-slim-snooze[data-status="snoozed"] {
    color: var(--sidebar-focus-working);
    font-weight: 400;
  }

  .eterx-sidebar-focus-status[data-status="settled"] {
    color: var(--sidebar-focus-done);
  }

  .eterx-sidebar-focus-list:has([data-focus-leaving]) .eterx-focus-list-empty {
    display: none;
  }

  .eterx-focus-row-end {
    position: relative;
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: flex-end;
    height: 20px;
    min-height: 20px;
    margin-inline-start: auto;
    min-width: 0;
  }

  .eterx-focus-row-end[data-has-input] {
    display: flex;
    gap: 4px;
  }

  .eterx-focus-row-result {
    display: inline-flex;
    align-items: center;
  }

  .eterx-focus-row-actions {
    position: absolute;
    right: 0;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    gap: 2px;
    opacity: 0;
    pointer-events: none;
  }

  .eterx-sidebar-focus-row:is(:hover, :has(:focus-visible)) .eterx-focus-row-end[data-has-actions] .eterx-focus-row-result,
  .eterx-focus-row-end:has(
    .eterx-focus-row-actions[data-interacting],
    .eterx-focus-row-actions [data-state="open"],
    .eterx-focus-row-actions [role="alert"]
  ) .eterx-focus-row-result {
    position: absolute;
    right: 0;
    top: 50%;
    transform: translateY(-50%);
    opacity: 0;
    pointer-events: none;
  }

  .eterx-sidebar-focus-row:is(:hover, :has(:focus-visible)) .eterx-focus-row-end[data-has-actions] .eterx-focus-row-actions,
  .eterx-focus-row-end:has(
    .eterx-focus-row-actions[data-interacting],
    .eterx-focus-row-actions [data-state="open"],
    .eterx-focus-row-actions [role="alert"]
  ) .eterx-focus-row-actions {
    position: static;
    transform: none;
    margin-inline-end: -4px;
    opacity: 1;
    pointer-events: auto;
  }

  .eterx-focus-row-actions > button,
  .eterx-focus-input-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    height: 20px;
    min-height: 20px;
    padding: 0 5px;
    border-radius: 6px;
    background: transparent;
    font-size: 12px;
    font-weight: 400;
    line-height: 16px;
    color: var(--sidebar-muted-text);
    cursor: pointer;
    white-space: nowrap;
    transition: color 120ms ease, background-color 120ms ease;
  }

  .eterx-focus-row-actions > button:disabled {
    opacity: .5;
    cursor: wait;
  }

  .eterx-sidebar-focus-row:is(:hover, :has(:focus-visible)) .eterx-focus-row-end:has(.eterx-focus-woke-button),
  .eterx-focus-row-end:has(.eterx-focus-woke-button) {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .eterx-sidebar-focus-row:is(:hover, :has(:focus-visible)) .eterx-focus-row-end:has(.eterx-focus-woke-button) .eterx-focus-row-result {
    position: static;
    transform: none;
    opacity: 1;
    pointer-events: auto;
  }

  .eterx-focus-woke-button {
    position: relative;
    display: grid;
    height: 20px;
    min-height: 20px;
    padding: 0 4px;
    border-radius: 5px;
    cursor: pointer;
  }

  .eterx-focus-woke-button > span {
    display: inline-flex;
    align-items: center;
    justify-content: end;
    gap: 3px;
    grid-area: 1 / 1;
  }

  .eterx-focus-woke-dismiss,
  .eterx-focus-woke-button:is(:hover, :focus-visible) .eterx-focus-woke-default {
    visibility: hidden;
  }

  .eterx-focus-woke-button:is(:hover, :focus-visible) .eterx-focus-woke-dismiss {
    visibility: visible;
  }

  .eterx-focus-undo-notice {
    position: absolute;
    inset: auto 8px 8px;
    z-index: 31;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    border: 1px solid var(--composer-menu-line);
    border-radius: 9px;
    background: var(--composer-menu-surface);
    color: var(--composer-menu-ink);
    box-shadow: var(--composer-menu-shadow);
    padding: 7px 9px;
    font-size: 12px;
  }

  .eterx-focus-undo-notice button {
    flex: 0 0 auto;
    border-radius: 5px;
    color: var(--sidebar-status-blue);
    cursor: pointer;
    padding: 2px 5px;
  }

  .eterx-focus-undo-notice button:hover {
    background: var(--sidebar-hover-bg);
  }

  .eterx-focus-input-button {
    display: inline-grid;
    justify-items: end;
    padding: 0 4px;
  }

  .eterx-focus-input-state {
    grid-area: 1 / 1;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .eterx-focus-input-answer,
  .eterx-sidebar-focus-row:is(:hover, :has(:focus-visible)) .eterx-focus-input-default {
    visibility: hidden;
  }

  .eterx-sidebar-focus-row:is(:hover, :has(:focus-visible)) .eterx-focus-input-answer {
    visibility: visible;
  }

  .eterx-focus-row-actions > button:is(:hover, :focus-visible, [data-state="open"]),
  .eterx-sidebar-focus-row:is(:hover, :has(:focus-visible)) .eterx-focus-input-button,
  .eterx-focus-input-button:is(:hover, :focus-visible, [aria-expanded="true"]) {
    color: var(--sidebar-strong-text);
    background: transparent;
  }

  .eterx-sidebar-focus-row:is(:hover, :has(:focus-visible)) .eterx-focus-input-button,
  .eterx-focus-input-button:is(:hover, :focus-visible, [aria-expanded="true"]) {
    background: color-mix(in srgb, var(--sidebar-strong-text) 7%, transparent);
  }

  .eterx-focus-row-actions > button:focus-visible,
  .eterx-focus-input-button:focus-visible {
    outline: 1px solid currentColor;
    outline-offset: -1px;
  }

  .eterx-focus-action-error {
    position: absolute;
    inset-inline: 8px;
    top: calc(100% - 2px);
    z-index: 20;
    padding: 6px 8px;
    border-radius: 6px;
    background: var(--sidebar-menu-bg);
    color: var(--sidebar-focus-error);
  }

  @media (hover: none) {
    .eterx-focus-row-end[data-has-actions] {
      display: flex;
      gap: 4px;
    }

    .eterx-focus-row-end[data-has-actions] > .eterx-focus-row-result,
    .eterx-focus-row-end[data-has-actions] > .eterx-focus-row-actions {
      position: static;
      transform: none;
      opacity: 1;
      pointer-events: auto;
    }
  }

  .eterx-focus-preview-anchor {
    min-width: 0;
    flex-shrink: 0;
  }

  .eterx-sidebar-focus-commits {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    gap: 3px;
    min-height: 20px;
    padding: 0 4px;
    border-radius: 5px;
    color: var(--sidebar-focus-done);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }

  .eterx-sidebar-focus-commits:is(:hover, :focus-visible) {
    background: color-mix(in srgb, var(--sidebar-focus-done) 12%, transparent);
  }

  .eterx-sidebar-focus-commits:focus-visible {
    outline: 1px solid var(--sidebar-focus-done);
    outline-offset: -1px;
  }

  .eterx-focus-preview {
    --focus-preview-muted: var(--sidebar-muted-text);
    --focus-preview-commit: #68d6b5;
    --sidebar-focus-claude-color: #db886d;
    position: fixed;
    z-index: 99999;
    width: min(320px, calc(100vw - 20px));
    max-height: calc(100vh - 20px);
    overflow: hidden;
    border: 1px solid color-mix(in srgb, var(--sidebar-strong-text) 10%, transparent);
    border-radius: 9px;
    background: color-mix(in srgb, var(--eterx-menu-surface) 88%, transparent);
    -webkit-backdrop-filter: blur(20px) saturate(160%);
    backdrop-filter: blur(20px) saturate(160%);
    color: var(--sidebar-strong-text);
    box-shadow: 0 18px 40px -12px rgba(0, 0, 0, 0.45), var(--eterx-menu-shadow);
    font-size: 12px;
    line-height: 1.4;
    pointer-events: none;
  }

  .eterx-focus-preview.eterx-focus-preview-interactive {
    pointer-events: auto;
  }

  :root[data-theme="light"] .eterx-focus-preview {
    --focus-preview-commit: #17775d;
    --sidebar-focus-claude-color: #9d4c32;
  }

  .eterx-focus-preview[data-kind="commits"] {
    width: min(364px, calc(100vw - 20px));
  }

  .eterx-focus-preview-details,
  .eterx-focus-preview-commits {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
  }

  .eterx-focus-preview-body {
    display: grid;
    row-gap: 6px;
    padding-left: 2px;
    color: var(--focus-preview-muted);
  }

  .eterx-focus-preview-footer {
    display: grid;
    row-gap: 4px;
    padding-top: 8px;
    padding-left: 2px;
    border-top: 1px solid color-mix(in srgb, var(--sidebar-strong-text) 8%, transparent);
    color: var(--focus-preview-muted);
  }

  .eterx-focus-preview-details > strong {
    display: -webkit-box;
    overflow: hidden;
    font-size: 12px;
    font-weight: 500;
    line-height: 1.3;
    overflow-wrap: anywhere;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
  }

  .eterx-focus-preview-line,
  .eterx-focus-preview-commits > li {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: 7px;
  }

  .eterx-focus-preview-warning {
    color: var(--sidebar-focus-schedule);
  }

  .eterx-focus-preview-line > svg,
  .eterx-focus-preview-commits > li > svg,
  .eterx-focus-preview-commits code {
    flex-shrink: 0;
  }

  .eterx-focus-preview-line > svg,
  .eterx-focus-preview-date,
  .eterx-focus-preview-more {
    color: var(--focus-preview-muted);
  }

  .eterx-focus-preview-warning > svg {
    color: var(--sidebar-focus-schedule);
  }

  .eterx-focus-preview-line > span:last-child,
  .eterx-focus-preview-commits > li > span {
    min-width: 0;
    overflow: hidden;
    color: color-mix(in srgb, var(--sidebar-strong-text) 78%, transparent);
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .eterx-focus-preview-date > span:last-child {
    color: var(--focus-preview-muted);
  }

  .eterx-focus-preview-commits > li > svg {
    color: var(--focus-preview-commit);
  }

  .eterx-focus-preview-commits code {
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }

  .eterx-sidebar-project-search {
    color: var(--sidebar-muted-text);
    background: color-mix(in srgb, var(--sidebar-strong-text) 7%, transparent);
    border: 1px solid color-mix(in srgb, var(--sidebar-strong-text) 8%, transparent);
  }

  .eterx-sidebar-project-search:focus-within {
    color: var(--sidebar-hover-text);
    background: color-mix(in srgb, var(--sidebar-strong-text) 10%, transparent);
    border-color: color-mix(in srgb, var(--sidebar-hover-text) 18%, transparent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--sidebar-hover-text) 8%, transparent);
  }

  .eterx-sidebar-project-search input {
    color: var(--sidebar-strong-text);
  }

  .eterx-sidebar-project-loading {
    animation: eterx-sidebar-spin 0.8s linear infinite;
  }

  .eterx-sidebar-loading-spinner {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    transform-origin: center;
    animation: eterx-sidebar-spin 0.95s linear infinite;
    will-change: transform;
  }

  @keyframes eterx-sidebar-loading-pulse {
    0%, 100% { opacity: 0.45; }
    50% { opacity: 1; }
  }

  @media (prefers-reduced-motion: reduce) {
    .eterx-sidebar-loading-spinner {
      animation: eterx-sidebar-loading-pulse 1.4s ease-in-out infinite;
      will-change: opacity;
    }
  }



  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-profile,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-profile,
  .eterx-sidebar-shell .eterx-sidebar-profile {
    background: rgba(255, 255, 255, 0.20) !important;
    border-top-color: rgba(31, 31, 29, 0.065) !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-profile {
    background: transparent !important;
    border-top-color: transparent !important;
  }

  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-profile {
    background: transparent !important;
    border-top-color: transparent !important;
    -webkit-backdrop-filter: none !important;
    backdrop-filter: none !important;
  }

  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-profile-card {
    background: rgba(255, 255, 255, 0.86) !important;
    border-color: rgba(31, 31, 29, 0.08) !important;
    box-shadow: 0 1px 2px rgba(31, 31, 29, 0.04), inset 0 1px 0 rgba(255, 255, 255, 0.82) !important;
  }

  .eterx-sidebar-resize-handle {
    position: absolute;
    top: calc(var(--eterx-shell-topbar-height) + 6px);
    left: calc(var(--eterx-shell-sidebar-width) - 4px);
    bottom: 8px;
    z-index: 135;
    width: 8px;
    pointer-events: none;
  }

  .eterx-sidebar-resize-target {
    position: absolute;
    inset: 0;
    outline: none;
    cursor: col-resize;
    touch-action: none;
    pointer-events: auto;
    -webkit-app-region: no-drag;
  }

  .eterx-sidebar-resize-handle::before {
    content: "";
    position: absolute;
    top: 14px;
    bottom: 14px;
    left: 50%;
    transform: translateX(-50%);
    width: 1px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.16);
    opacity: 0;
    transition: opacity 160ms ease, background 160ms ease, width 160ms ease;
  }

  .eterx-sidebar-resize-handle:hover::before,
  .eterx-sidebar-resize-handle:has(.eterx-sidebar-resize-target:focus-visible)::before,
  .eterx-sidebar-resize-handle-active::before {
    width: 2px;
    background: rgba(255, 255, 255, 0.42);
    opacity: 0.72;
  }

  :root[data-theme="light"] .eterx-sidebar-resize-handle::before {
    background: rgba(31, 31, 29, 0.18);
  }

  :root[data-theme="light"] .eterx-sidebar-resize-handle:hover::before,
  :root[data-theme="light"] .eterx-sidebar-resize-handle:has(.eterx-sidebar-resize-target:focus-visible)::before,
  :root[data-theme="light"] .eterx-sidebar-resize-handle-active::before {
    background: rgba(31, 31, 29, 0.34);
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-profile-card,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-profile-card,
  .eterx-sidebar-shell .eterx-sidebar-profile-card {
    background: rgba(255, 255, 255, 0.30) !important;
    border-color: rgba(31, 31, 29, 0.065) !important;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.72) !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-profile-card {
    background: transparent !important;
    border-color: transparent !important;
    box-shadow: none !important;
  }

  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-profile-card {
    background: transparent !important;
    border-color: transparent !important;
    box-shadow: none !important;
    -webkit-backdrop-filter: none !important;
    backdrop-filter: none !important;
  }

  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-settings-button {
    background: transparent !important;
    border-color: transparent !important;
    box-shadow: none !important;
    -webkit-backdrop-filter: none !important;
    backdrop-filter: none !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-profile-avatar,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-avatar,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-profile-avatar,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-avatar,
  .eterx-sidebar-shell .eterx-sidebar-profile-avatar,
  .eterx-sidebar-shell .eterx-sidebar-avatar {
    background: var(--sidebar-active-bg) !important;
    border-color: transparent !important;
    color: var(--sidebar-active-text) !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-toggle:hover,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-settings-button:hover,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-profile-icon-button:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-toggle:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-settings-button:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-profile-icon-button:hover,
  .eterx-sidebar-shell .eterx-sidebar-toggle:hover,
  .eterx-sidebar-shell .eterx-sidebar-settings-button:hover,
  .eterx-sidebar-shell .eterx-sidebar-profile-icon-button:hover,
  .eterx-sidebar-menu button:hover {
    background: var(--sidebar-hover-bg) !important;
    border-color: transparent !important;
    box-shadow: none !important;
    transform: none !important;
    filter: none !important;
  }

  .eterx-sidebar-shell svg,
  .eterx-sidebar-shell svg:hover,
  .eterx-sidebar-shell .group:hover svg,
  .eterx-sidebar-menu button:hover svg,
  .eterx-sidebar-menu .eterx-sidebar-menu-chevron {
    transform: none !important;
    filter: none !important;
  }

  .eterx-sidebar-shell .eterx-sidebar-import-origin {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    flex: 0 0 14px;
    opacity: .9;
  }

  .eterx-sidebar-shell .eterx-sidebar-import-logo {
    display: block;
    width: 14px;
    height: 14px;
    object-fit: contain;
  }

  .eterx-sidebar-shell .eterx-sidebar-import-logo-codex {
    filter: brightness(0) invert(1);
  }

  .eterx-sidebar-shell .eterx-sidebar-import-logo-cursor-dark {
    display: block;
  }

  .eterx-sidebar-shell .eterx-sidebar-import-logo-cursor-light {
    display: none;
  }

  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-import-logo-codex {
    filter: brightness(0);
  }

  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-import-logo-cursor-dark {
    display: none;
  }

  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-import-logo-cursor-light {
    display: block;
  }

  .eterx-sidebar-shell .eterx-sidebar-unread-dot {
    width: 7px;
    height: 7px;
    flex-shrink: 0;
    border-radius: 999px;
    background: var(--sidebar-unread-dot, #459df1);
    box-shadow: 0 0 0 2px var(--sidebar-unread-dot-ring, transparent);
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-status:empty {
    display: none;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-status {
    display: flex;
    margin-inline: 6px 5px;
  }

  @keyframes eterx-sidebar-spin {
    to {
      transform: rotate(360deg);
    }
  }

  /* Match the CSS-only response of the chat rows inside All Chats search
     across every sidebar interaction. Keeping this scoped here prevents the
     app-wide hover policy from reintroducing slower filters or transforms. */
  @media (hover: hover) and (pointer: fine) {
    .eterx-sidebar-shell button:not(:disabled),
    .eterx-sidebar-shell [role="button"]:not(.eterx-sidebar-focus-row, .eterx-focus-pin-indicator, [aria-disabled="true"]),
    .eterx-sidebar-menu button:not(:disabled) {
      transition-property: background-color, border-color, color, opacity !important;
      transition-duration: 120ms !important;
      transition-timing-function: ease-out !important;
      transition-delay: 0ms !important;
      will-change: auto !important;
    }

    .eterx-sidebar-shell button [class*="transition-colors"],
    .eterx-sidebar-shell [role="button"] [class*="transition-colors"],
    .eterx-sidebar-menu button [class*="transition-colors"] {
      transition-property: background-color, border-color, color, opacity !important;
      transition-duration: 120ms !important;
      transition-timing-function: ease-out !important;
      transition-delay: 0ms !important;
    }

    .eterx-sidebar-shell button:hover,
    .eterx-sidebar-shell [role="button"]:hover,
    .eterx-sidebar-menu button:hover {
      transform: none !important;
      filter: none !important;
    }
  }

  /* Navigation rows stay completely still in both themes. This rule is kept
     after the shared interaction policy so no later hover/focus transition,
     ring, shadow, or border can be reintroduced. */

  /* Settings follows the same quiet interaction language as primary nav. */
  .eterx-sidebar-shell .eterx-sidebar-settings-footer::before {
    content: '';
    position: absolute;
    inset: -10px 0 auto;
    height: 10px;
    background: linear-gradient(to top, var(--sidebar-canvas), transparent);
    pointer-events: none;
  }

  .eterx-sidebar-shell .eterx-sidebar-settings-footer {
    border-top: 1px solid color-mix(in srgb, var(--sidebar-muted-text) 14%, transparent);
  }

  .eterx-sidebar-shell .eterx-sidebar-settings-button,
  .eterx-sidebar-shell .eterx-sidebar-settings-button:hover,
  .eterx-sidebar-shell .eterx-sidebar-settings-button:active,
  .eterx-sidebar-shell .eterx-sidebar-settings-button:focus,
  .eterx-sidebar-shell .eterx-sidebar-settings-button:focus-visible {
    border: 1px solid transparent !important;
    border-color: transparent !important;
    outline: none !important;
    box-shadow: none !important;
    transform: none !important;
    filter: none !important;
    transition: none !important;
    --tw-ring-offset-shadow: 0 0 transparent !important;
    --tw-ring-shadow: 0 0 transparent !important;
  }

  .eterx-sidebar-shell .eterx-sidebar-settings-trigger {
    position: relative;
  }

  .eterx-sidebar-shell .eterx-sidebar-settings-trigger:is(:disabled, :not(:hover, :focus-visible))::before {
    content: none;
  }

  :root[data-theme] .eterx-app-shell .eterx-sidebar-shell .eterx-sidebar-settings-trigger:not(:disabled):is(:hover, :focus-visible) {
    background: var(--sidebar-hover-bg) !important;
    color: var(--sidebar-hover-text) !important;
  }

  :root[data-theme] .eterx-sidebar-shell .eterx-sidebar-settings-trigger:focus-visible {
    outline: 2px solid var(--composer-focus) !important;
    outline-offset: 2px;
  }

  @media (prefers-reduced-motion: reduce) {
    .eterx-sidebar-shell *,
    .eterx-sidebar-menu {
      animation-duration: 0.01ms !important;
      animation-iteration-count: 1 !important;
      transition-duration: 0.01ms !important;
      scroll-behavior: auto !important;
    }
  }


`;

interface ChatSession extends ChatFocusDisposition, SidebarChat {
  traceLogs: any[];
  modelSelection?: string;
  titleState?: 'temporary' | 'generated' | 'manual';
  summaryOnly?: boolean;
}

type ChatActionKind = 'copy' | 'window' | 'snooze' | 'resume' | 'triage';

interface SidebarProps {
  isOpen: boolean;
  desktop: boolean;
  titlebarExternal?: boolean;
  setIsOpen: (open: boolean) => void;
  createNewChat: (projectPath?: string, options?: { focusComposer?: boolean }) => void;
  chatScope: ChatScope;
  onChatScopeChange: (scope: ChatScope) => void;
  chats: ChatSession[];
  liveChatLedger: LiveChatLedger;
  focusGroup: FocusGroup | null;
  onFocusGroupChange: (group: FocusGroup | null) => void;
  onSetChatSettled: (id: string, settled: boolean) => void;
  onUpdateChatFocus: (id: string, update: ChatFocusUpdate, expectedUpdatedAt?: number) => ChatFocusMutation | null;
  draftChatIds?: ReadonlySet<string>;
  terminalDraftId: string;
  onOpenChatTerminal: (chatId: string) => void;
  onOpenDevelopmentLink: (chatId: string, link: DevelopmentLink) => void;
  onPrefetchChat: (chatId: string) => Promise<void>;
  focusedQuestion?: FocusQuestionTarget | null;
  onOpenFocusQuestion: (target: FocusQuestionTarget, trigger: HTMLButtonElement) => void;
  onOpenFocusTask: (task: ScheduledTaskRecord) => void;
  onScheduleInChat: (chatId: string) => void;
  historyStatus: ChatHistoryStatus;
  retryHistory: () => void;
  activeChatId: string | null;
  additionalActiveChatIds?: Set<string> | string[];
  loadChat: (id: string, options?: { focusComposer?: boolean }) => void;
  copyChat: (id: string) => Promise<void>;
  openChatWindow: (id: string) => Promise<void>;
  deleteChat: (id: string) => void;
  deleteChats?: (ids: string[]) => void;
  renameChat: (id: string, newTitle: string) => void;
  moveChatToProject: (id: string, path: string | null) => void;
  onSearchClick: () => void;
  isSearchOpen: boolean;
  activeView: ActiveView;
  setActiveView: (view: 'chat') => void;
  runningChats?: Set<string>;
  unreadChats?: Set<string>;
  onSettingsClick?: () => void;
}

export const Sidebar = React.memo<SidebarProps>(
  ({
    isOpen, desktop, titlebarExternal = false, setIsOpen, createNewChat, chatScope: selectedChatScope, onChatScopeChange, chats, historyStatus, retryHistory, activeChatId, additionalActiveChatIds, loadChat, copyChat, openChatWindow, deleteChat, deleteChats, renameChat, moveChatToProject, onSearchClick, isSearchOpen, activeView, setActiveView, runningChats, unreadChats, onSettingsClick,
    liveChatLedger, focusGroup, onFocusGroupChange, onSetChatSettled, onUpdateChatFocus, draftChatIds, terminalDraftId,
    onOpenChatTerminal, onOpenDevelopmentLink, onPrefetchChat, focusedQuestion, onOpenFocusQuestion, onOpenFocusTask, onScheduleInChat,
}) => {
  const reduceMotion = useReducedMotion();
  const [menuState, setMenuState] = React.useState<{
    id: string;
    rowKey: string;
    x: number;
    y: number;
    anchoredToButton?: boolean;
  } | null>(null);
  const copyPlainText = React.useCallback(async (text: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    throw new Error('Clipboard access is unavailable.');
  }, []);
  const [chatMenuPosition, setChatMenuPosition] = React.useState<{ rowKey: string; left: number; top: number } | null>(null);
  const [pendingChatAction, setPendingChatAction] = React.useState<{ id: string; kind: ChatActionKind } | null>(null);
  const chatActionPending = pendingChatAction !== null;
  const chatActionPendingRef = React.useRef(false);
  const [chatActionError, setChatActionError] = React.useState<{ id: string; kind: ChatActionKind; message: string } | null>(null);
  const runChatAction = async (action: (id: string) => Promise<void>, id: string, kind: ChatActionKind) => {
    if (chatActionPendingRef.current) return;
    chatActionPendingRef.current = true;
    setPendingChatAction({ id, kind });
    setChatActionError(null);
    if (kind !== 'snooze') setChatSubmenu(null);
    try {
      await action(id);
      setMenuState(current => current?.id === id ? null : current);
      if (kind === 'snooze' || kind === 'resume' || kind === 'triage') restoreChatMenuFocus(menuState?.rowKey);
    } catch (error) {
      setChatSubmenu(null);
      setChatActionError({ id, kind, message: error instanceof Error ? error.message : 'Could not complete the action. Please try again.' });
    } finally {
      chatActionPendingRef.current = false;
      setPendingChatAction(null);
    }
  };
  React.useEffect(() => { setChatActionError(null); }, [menuState]);
  const [toggleHovered, setToggleHovered] = React.useState(false);
  const [isMobile, setIsMobile] = React.useState(false);
  const [viewportWidth, setViewportWidth] = React.useState(1440);
  const [sidebarWidth, setSidebarWidth] = React.useState(SIDEBAR_DEFAULT_WIDTH);
  const [isResizingSidebar, setIsResizingSidebar] = React.useState(false);
  const focusMode = focusGroup !== null;
  const desktopFocus = desktop && focusMode;
  const sidebarMounted = isOpen || desktop;
  const desktopPreferences = useDesktopSidebarPreferences();
  const branches = useWorkspaceBranches(desktopFocus && isOpen && desktopPreferences.rowPlacement.branch !== 'hidden');
  const developmentSummaries = useDevelopmentSummaries(desktopFocus);
  const terminalCounts = useChatTerminalCounts(desktopFocus && isOpen);
  const hasFreshDraft = desktopFocus && desktopPreferences.showUnsentDrafts &&
    (!!draftChatIds?.has('new_chat') || !!terminalCounts.get(terminalDraftId));
  const [focusSelectedIds, setFocusSelectedIds] = React.useState<Set<string>>(() => new Set());
  const focusSelectionAnchorRef = React.useRef<string | null>(null);
  const focusFolderTargetsRef = React.useRef<Map<string, { path?: string; label: string }>>(new Map());
  const [jumpHintsVisible, setJumpHintsVisible] = React.useState(false);
  const [focusFileDropId, setFocusFileDropId] = React.useState<string | null>(null);
  const [focusLiveAnnouncement, setFocusLiveAnnouncement] = React.useState('');
  const triage = useFocusTriage({ desktop, updateChat: onUpdateChatFocus, advance: advanceAfterTriage });
  const [customSnooze, setCustomSnooze] = React.useState<{ ids: string[]; title: string; trigger: HTMLElement | null } | null>(null);
  const [focusShelves, setFocusShelves] = React.useState({ pinned: true, working: false, snoozed: false, settled: false });
  const focusShelvesChanged = React.useRef(false);
  const focusDevice = useFocusDeviceInfo(focusMode && isOpen);
  React.useEffect(() => {
    if (!focusMode) return;
    let disposed = false;
    void appStorageReady.then(() => {
      if (disposed || focusShelvesChanged.current) return;
      const saved = appStorage.getItem(FOCUS_SHELVES_STORAGE_KEY);
      if (saved !== null) {
        const expanded = saved.split(',');
        setFocusShelves({
          pinned: !saved.split(',').includes('pinned:collapsed'),
          working: expanded.includes('working'),
          snoozed: expanded.includes('snoozed'),
          settled: expanded.includes('settled'),
        });
      }
    });
    return () => { disposed = true; };
  }, [focusMode]);
  const chatScope = focusMode && !desktop ? RECENTS_CHAT_SCOPE : selectedChatScope;
  const selectedProjectPath = chatScope.kind === 'project' ? chatScope.path : null;
  const selectedImportFolder = chatScope.kind === 'folder' ? chatScope.name : null;
  const [navigationPreferences, setNavigationPreferences] = React.useState<SidebarPreferences>(DEFAULT_SIDEBAR_PREFERENCES);
  const [recentProjects, setRecentProjects] = React.useState<RecentProject[]>([]);
  const [navigationEdit, setNavigationEdit] = React.useState<SidebarEdit | null>(null);
  const [projectDialogTrigger, setProjectDialogTrigger] = React.useState<HTMLButtonElement | null>(null);
  const [revealProjectKey, setRevealProjectKey] = React.useState<string | null>(null);
  const clearRevealedProject = React.useCallback(() => setRevealProjectKey(null), []);
  React.useEffect(() => {
    const readPreferences = () => setNavigationPreferences(readSidebarPreferences());
    const readProjects = () => setRecentProjects(readRecentProjects());
    const stopPreferences = subscribeAppStorageKeys(isSidebarNavigationPreference, readPreferences);
    const stopProjects = subscribeAppStorageKeys([RECENT_PROJECTS_KEY], readProjects);
    readPreferences();
    readProjects();
    return () => { stopPreferences(); stopProjects(); };
  }, []);
  const importFolders = React.useMemo(() => [...new Set([
    ...chats.map(chat => chat.importFolder), selectedImportFolder,
  ].filter((folder): folder is string => Boolean(folder)))].sort((a, b) => a.localeCompare(b)), [chats, selectedImportFolder]);
  const [scopeMenuOpen, setScopeMenuOpen] = React.useState(false);
  const [scopeSearch, setScopeSearch] = React.useState('');
  const scopeMenuId = React.useId();
  const scopeMenuAnchorRef = React.useRef<HTMLDivElement>(null);
  const scopeMenuTriggerRef = React.useRef<HTMLButtonElement>(null);
  const scopeMenuRef = React.useRef<HTMLDivElement>(null);
  const scopeMenuListRef = React.useRef<HTMLDivElement>(null);
  const closeScopeMenu = React.useCallback((restoreFocus = false) => {
    if (restoreFocus) scopeMenuTriggerRef.current?.focus({ preventScroll: true });
    setScopeMenuOpen(false);
  }, []);
  React.useEffect(() => {
    if (isOpen) return;
    closeScopeMenu();
    setMenuState(null);
    setCustomSnooze(null);
    setFocusFileDropId(null);
    setJumpHintsVisible(false);
    setNavigationEdit(null);
    setProjectDialogTrigger(null);
  }, [closeScopeMenu, isOpen]);
  const chatMenuRef = React.useRef<HTMLDivElement>(null);
  const submenuTriggerRefs = React.useRef<Record<ChatSubmenuKind, HTMLButtonElement | null>>({
    project: null,
    section: null,
    snooze: null,
    'run-snooze': null,
  });
  const submenuRef = React.useRef<HTMLDivElement>(null);
  const submenuListRef = React.useRef<HTMLDivElement>(null);
  const submenuCloseTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [chatSubmenu, setChatSubmenu] = React.useState<(ChatSubmenuPlacement & { kind: ChatSubmenuKind }) | null>(null);
  const chatSubmenuKind = chatSubmenu?.kind;
  const chatSubmenuKindRef = React.useRef<ChatSubmenuKind | null>(null);
  chatSubmenuKindRef.current = chatSubmenuKind ?? null;
  const chatSubmenuStacked = chatSubmenu?.side === 'stacked';
  const chatSubmenuStackedRef = React.useRef(false);
  chatSubmenuStackedRef.current = chatSubmenuStacked;
  const [submenuSearch, setSubmenuSearch] = React.useState('');
  const keepSubmenuOpen = React.useCallback(() => {
    if (submenuCloseTimer.current) clearTimeout(submenuCloseTimer.current);
    submenuCloseTimer.current = null;
  }, []);
  const returnToChatActions = () => {
    keepSubmenuOpen();
    const kind = chatSubmenuKindRef.current;
    setChatSubmenu(null);
    window.requestAnimationFrame(() => {
      const trigger = kind ? submenuTriggerRefs.current[kind] : null;
      const fallback = chatMenuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
      (trigger && !trigger.disabled ? trigger : fallback ?? chatMenuRef.current)?.focus({ preventScroll: true });
    });
  };
  const scheduleSubmenuClose = React.useCallback((expectedKind?: ChatSubmenuKind) => {
    const kindToClose = expectedKind ?? chatSubmenuKindRef.current;
    if (!kindToClose || chatSubmenuStackedRef.current) return;
    keepSubmenuOpen();
    submenuCloseTimer.current = setTimeout(() => {
      submenuCloseTimer.current = null;
      if (chatSubmenuKindRef.current !== kindToClose) return;
      const panel = submenuRef.current;
      const trigger = submenuTriggerRefs.current[kindToClose];
      if (panel?.contains(document.activeElement) || panel?.matches(':hover') || trigger?.matches(':hover')) return;
      setChatSubmenu(current => current?.kind === kindToClose ? null : current);
    }, 180);
  }, [keepSubmenuOpen]);
  const focusSubmenu = React.useCallback(() => {
    const panel = submenuRef.current;
    const target = panel?.querySelector<HTMLInputElement>('input[data-menu-autofocus]')
      ?? panel?.querySelector<HTMLButtonElement>('button[role="menuitemradio"][aria-checked="true"]:not(:disabled)')
      ?? panel?.querySelector<HTMLButtonElement>('button[role="menuitemradio"]:not(:disabled), button[role="menuitem"]:not([data-submenu-back]):not(:disabled)')
      ?? panel?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
    target?.focus({ preventScroll: true });
  }, []);
  const openChatSubmenu = (kind: ChatSubmenuKind, enterMenu: boolean) => {
    keepSubmenuOpen();
    const trigger = submenuTriggerRefs.current[kind];
    const parent = chatMenuRef.current;
    if (!trigger || !parent) return;
    const currentHeight = chatSubmenuKindRef.current === kind ? submenuRef.current?.offsetHeight ?? 0 : 0;
    const placement = getChatSubmenuPlacement(
      parent.getBoundingClientRect(), trigger.getBoundingClientRect().top,
      currentHeight, window.innerWidth, window.innerHeight,
    );
    // Replacing the action list requires an explicit click or key press.
    if (!enterMenu && placement.side === 'stacked') return;
    setChatSubmenu(previous => previous?.kind === kind ? previous : { ...placement, kind });
    if (chatSubmenuKindRef.current !== kind) setSubmenuSearch('');
    if (enterMenu) window.requestAnimationFrame(focusSubmenu);
  };
  React.useLayoutEffect(() => {
    setChatSubmenu(null);
    setSubmenuSearch('');
    return keepSubmenuOpen;
  }, [keepSubmenuOpen, menuState]);
  const chatMenuButtonRefs = React.useRef<Record<string, HTMLButtonElement | null>>({});
  const closeChatMenuFromTab = (rowKey: string) => {
    // Let the browser continue tabbing from the sidebar trigger instead of the portal.
    const rowTrigger = Array.from(chatListRef.current?.querySelectorAll<HTMLElement>('[data-row-key]') ?? [])
      .find(element => element.dataset.rowKey === rowKey);
    (chatMenuButtonRefs.current[rowKey] ?? rowTrigger)?.focus({ preventScroll: true });
    setMenuState(null);
  };

  React.useLayoutEffect(() => {
    if (!menuState) {
      setChatMenuPosition(null);
      return;
    }
    const reposition = () => {
      const menu = chatMenuRef.current;
      if (!menu) return;
      const anchor = menuState.anchoredToButton ? chatMenuButtonRefs.current[menuState.rowKey]?.getBoundingClientRect() : null;
      const anchorTop = anchor?.top ?? menuState.y;
      const anchorBottom = anchor?.bottom ?? menuState.y;
      const height = menu.offsetHeight;
      const spaceBelow = window.innerHeight - anchorBottom - CHAT_MENU_GAP - CHAT_MENU_INSET;
      const spaceAbove = anchorTop - CHAT_MENU_GAP - CHAT_MENU_INSET;
      const openAbove = height > spaceBelow && spaceAbove > spaceBelow;
      const top = Math.max(CHAT_MENU_INSET, Math.min(
        openAbove ? anchorTop - height - CHAT_MENU_GAP : anchorBottom + CHAT_MENU_GAP,
        window.innerHeight - height - CHAT_MENU_INSET,
      ));
      const left = Math.max(CHAT_MENU_INSET, Math.min(
        (anchor?.right ?? menuState.x) - 16, window.innerWidth - menu.offsetWidth - CHAT_MENU_INSET,
      ));
      setChatMenuPosition(previous => previous?.rowKey === menuState.rowKey && previous.left === left && previous.top === top
        ? previous : { rowKey: menuState.rowKey, left, top });
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    if (chatMenuRef.current) observer.observe(chatMenuRef.current);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [menuState]);

  const projectOptions = React.useMemo(
    () => getSidebarProjects(chats, recentProjects, selectedProjectPath, navigationPreferences),
    [chats, recentProjects, selectedProjectPath, navigationPreferences],
  );
  const navigation = React.useMemo(() => buildSidebarNavigation(chats, projectOptions, chatScope, navigationPreferences),
    [chats, projectOptions, chatScope, navigationPreferences]);
  const visibleProjectOptions = React.useMemo(
    () => projectOptions.filter(project => !navigationPreferences.hiddenProjects.has(project.key)),
    [projectOptions, navigationPreferences.hiddenProjects],
  );
  const moveQuery = submenuSearch.trim().toLowerCase();
  const matchingMoveProjects = visibleProjectOptions.filter(project => project.label.toLowerCase().includes(moveQuery) || project.path.toLowerCase().includes(moveQuery));
  const moveCurrentPath = chatSubmenuKind === 'project' ? chatWorkspaceKey(chats.find(chat => chat.id === menuState?.id)?.workspacePath) : '';
  const matchingSections = chatSubmenuKind === 'section' ? Array.from(navigationPreferences.sections)
    .filter(([, name]) => name.toLowerCase().includes(moveQuery)) : [];
  const scopeQuery = scopeSearch.trim().toLowerCase();
  const matchingScopeProjects = visibleProjectOptions.filter(project => project.label.toLowerCase().includes(scopeQuery) || project.path.toLowerCase().includes(scopeQuery));
  const matchingScopeFolders = importFolders.filter(folder => folder.toLowerCase().includes(scopeQuery));
  React.useLayoutEffect(() => {
    if (!chatSubmenuKind) return;
    const panel = submenuRef.current;
    const trigger = submenuTriggerRefs.current[chatSubmenuKind];
    const parent = chatMenuRef.current;
    if (!panel || !trigger || !parent) return;
    const reposition = () => {
      const next = getChatSubmenuPlacement(
        parent.getBoundingClientRect(), trigger.getBoundingClientRect().top,
        panel.offsetHeight, window.innerWidth, window.innerHeight,
      );
      setChatSubmenu(previous => previous && (
        previous.side !== next.side || previous.left !== next.left || previous.top !== next.top
        || previous.width !== next.width || previous.maxHeight !== next.maxHeight
      ) ? { ...next, kind: chatSubmenuKind } : previous);
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    observer.observe(panel);
    observer.observe(trigger);
    parent.addEventListener('scroll', reposition);
    window.addEventListener('resize', reposition);
    return () => {
      observer.disconnect();
      parent.removeEventListener('scroll', reposition);
      window.removeEventListener('resize', reposition);
    };
  }, [chatMenuPosition, chatSubmenuKind]);

  React.useLayoutEffect(() => {
    if (chatSubmenuStacked && !submenuRef.current?.contains(document.activeElement)) focusSubmenu();
  }, [focusSubmenu, chatSubmenuStacked]);

  const activeProject = React.useMemo(
    () => projectOptions.find(project => chatWorkspaceKey(project.path) === chatWorkspaceKey(selectedProjectPath)) || null,
    [projectOptions, selectedProjectPath],
  );
  const scopeLabel = selectedImportFolder || activeProject?.label || 'All chats';
  const ScopeIcon = chatScope.kind === 'recents' ? MessagesSquare : FolderClosed;
  const ScopeChevron = scopeMenuOpen ? ChevronUp : ChevronDown;
  const focusChats = React.useMemo(() => desktopFocus ? chats.filter(chat =>
    !navigationPreferences.archivedChats.has(chat.id) && chatMatchesScope(chat, chatScope)) : chats,
  [chatScope, chats, desktopFocus, navigationPreferences.archivedChats]);
  const focusSortMode = desktopFocus
    ? desktopPreferences.sortFocusBy === 'created'
      ? 'oldest'
      : desktopPreferences.sortFocusBy === 'title'
        ? 'title'
        : navigationPreferences.sort
    : 'recent';
  const { groups: focusGroups, details: focusDetails, unlinkedTasks, taskStates, clock: focusClock, getWorkspace } = useSidebarFocus({
    enabled: focusMode, desktop: desktopFocus, ledger: liveChatLedger, chats: focusChats, chatScope, runningChats,
    pinnedChatIds: desktopFocus ? navigationPreferences.pinnedChats : undefined,
    pinOrderKeys: desktopFocus ? navigationPreferences.pinOrderKeys : undefined,
    activeOrderKeys: desktopFocus ? navigationPreferences.activeOrderKeys : undefined,
    sortMode: focusSortMode,
    pendingTriageIds: desktopFocus ? triage.pendingIds : undefined,
    workingShelfEnabled: !desktopFocus || desktopPreferences.workingShelfEnabled,
  });
  const focusExitStatuses = React.useMemo(() => {
    const statuses = new Map<string, FocusStatus | undefined>();
    focusDetails.forEach((value, id) => statuses.set('chat:' + id, value.status));
    taskStates.forEach((value, id) => statuses.set('task:' + id, value.status));
    return statuses;
  }, [focusDetails, taskStates]);
  const preserveFocusRows = (key: string, rows: React.ReactNode) => focusMode && !desktopFocus ? (
    <AnimatePresence key={key} custom={focusExitStatuses} initial={false}>{rows}</AnimatePresence>
  ) : rows;
  const activeChatIds = React.useMemo(() => (
    activeView === 'chat' ? new Set([activeChatId, ...(additionalActiveChatIds ?? [])]) : new Set<string | null>()
  ), [activeChatId, activeView, additionalActiveChatIds]);
  function advanceAfterTriage(ids: ReadonlySet<string>) {
    if (activeView !== 'chat') return;
    const target = planForwardNavigation({
      activeChatId,
      dismissedIds: ids,
      orderedVisibleLists: focusSections.filter(section => section.id !== 'settled' && section.id !== 'snoozed').map(section => section.chats),
      fallbackProjectPath: selectedProjectPath ?? chats.find(chat => chat.id === activeChatId)?.workspacePath,
    });
    if (target?.kind === 'chat') loadChat(target.chatId, { focusComposer: false });
    if (target?.kind === 'new-chat') createNewChat(target.projectPath ?? undefined, { focusComposer: false });
  }

  const toggleFocusPin = (ids: string | readonly string[]) => {
    const idList = (Array.isArray(ids) ? [...ids] : [ids]).filter(Boolean);
    if (idList.length === 0) return;
    const prefs = readSidebarPreferences();
    const allPinned = idList.every(id => prefs.pinnedChats.has(id));
    setSidebarEntries('pinned-chat', idList, allPinned ? null : '1');
    if (allPinned) {
      showSidebarUndoNotice({
        label: idList.length === 1 ? 'Unpinned chat' : `Unpinned ${idList.length} chats`,
        undo: () => { setSidebarEntries('pinned-chat', idList, '1'); },
      });
    }
    setFocusLiveAnnouncement(allPinned ? 'Unpinned selection' : 'Pinned selection');
  };

  const wakeFocusChats = async (ids: readonly string[]) => {
    for (const id of ids) {
      const live = liveChatLedger.getChat(id);
      const trace = live && readFocusTrace(live.traceLogs);
      if (trace?.threadSnooze && trace.snoozableRunId) await setThreadSnooze(id, trace.snoozableRunId, null);
    }
    triage.change(ids, 'unsnooze');
  };

  const resolveFocusActionIds = (chatId: string): string[] => {
    if (desktopFocus && focusSelectedIds.size > 1 && focusSelectedIds.has(chatId)) {
      const existing = new Set(focusChats.map(chat => chat.id));
      const matched = [...focusSelectedIds].filter(id => existing.has(id));
      if (matched.length > 0) return matched;
    }
    return [chatId];
  };

  const showCustomSnooze = (ids: string | string[], trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null) => {
    const idList = Array.isArray(ids) ? ids : [ids];
    if (idList.length === 0) return;
    const title = idList.length === 1
      ? (chats.find(chat => chat.id === idList[0])?.title ?? '')
      : `${idList.length} selected chats`;
    setCustomSnooze({ ids: idList, title, trigger });
  };
  const closeCustomSnooze = () => {
    const trigger = customSnooze?.trigger;
    const id = customSnooze?.ids[0];
    setCustomSnooze(null);
    window.requestAnimationFrame(() => {
      if (trigger?.isConnected && !trigger.closest('[inert], [hidden]')) {
        trigger.focus({ preventScroll: true });
        return;
      }
      const row = Array.from(chatListRef.current?.querySelectorAll<HTMLElement>('[data-chat-id]:not([inert] *)') ?? [])
        .find(candidate => candidate.dataset.chatId === id);
      (row ?? scopeMenuTriggerRef.current)?.focus({ preventScroll: true });
    });
  };
  const commitFocusDrag = (commit: FocusDragCommit) => {
    const { dragIds, sourceGroup, target } = commit;
    if (dragIds.length === 0) return;

    if (target.kind === 'folder' && target.folderKey) {
      const folder = focusFolderTargetsRef.current.get(target.folderKey);
      if (!folder) return;
      shiftGuard.current?.recordInput();
      for (const id of dragIds) {
        moveChatToProject(id, folder.path ?? null);
      }
      setFocusSelectedIds(new Set());
      setFocusLiveAnnouncement(`Moved ${dragIds.length} ${dragIds.length === 1 ? 'chat' : 'chats'} to ${folder.label}`);
      return;
    }

    const targetGroup = target.group;
    if (targetGroup === 'working') return;
    shiftGuard.current?.recordInput();

    if (targetGroup === 'settled') {
      const settleable = dragIds.filter(id => {
        const detail = focusDetails.get(id);
        return detail && !detail.isLiveRun && detail.group !== 'settled' && canSettleFocusItem(detail.status);
      });
      if (settleable.length > 0) {
        triage.change(settleable, 'settle');
        setFocusSelectedIds(new Set());
        setFocusLiveAnnouncement(`Settled ${settleable.length} ${settleable.length === 1 ? 'chat' : 'chats'}`);
      }
      return;
    }

    if (targetGroup === 'snoozed') {
      const snoozable = dragIds.filter(id => {
        const detail = focusDetails.get(id);
        return detail && !detail.runWakeAt && canSnoozeChat({
          hasPendingInput: detail.status === 'input',
          hasPendingApproval: detail.status === 'approval',
          queuedTurnAt: detail.queuedTurnAt,
          now: focusClock,
        });
      });
      if (snoozable.length > 0) {
        const defaultWakeAt = resolveSnoozeOptions(Date.now(), {
          includeIndefinite: false,
          presets: desktopPreferences.snoozePresets,
        }).find(option => option.id === 'in-3-hours')?.wakeAt ?? Date.now() + 3 * HOUR_MS;
        triage.change(snoozable, 'snooze', defaultWakeAt);
        setFocusSelectedIds(new Set());
        setFocusLiveAnnouncement(`Snoozed ${snoozable.length} ${snoozable.length === 1 ? 'chat' : 'chats'}`);
      }
      return;
    }

    const settledIds = dragIds.filter(id => focusDetails.get(id)?.group === 'settled');
    const snoozedIds = dragIds.filter(id => focusDetails.get(id)?.group === 'snoozed' && !focusDetails.get(id)?.runWakeAt);
    const pinnedSourceIds = dragIds.filter(id => focusDetails.get(id)?.group === 'pinned');

    const field = targetGroup === 'pinned' ? 'pin-order' : 'active-order';
    const existingKeys = field === 'pin-order' ? navigationPreferences.pinOrderKeys : navigationPreferences.activeOrderKeys;
    const existingIds = (targetGroup === 'pinned' ? focusGroups.pinned : focusGroups.attention).map(c => c.id);
    const { updatedKeys } = planFocusDragInsertion({
      existingIds,
      movedIds: dragIds,
      insertIndex: target.insertIndex ?? existingIds.length,
      existingKeys,
    });
    setSidebarOrderKeys(field, updatedKeys);

    if (settledIds.length > 0) triage.change(settledIds, 'unsettle');
    if (snoozedIds.length > 0) void wakeFocusChats(snoozedIds);

    if (targetGroup === 'pinned') {
      const toPin = dragIds.filter(id => focusDetails.get(id)?.group !== 'pinned');
      if (toPin.length > 0) setSidebarEntries('pinned-chat', toPin, '1');
    } else if (pinnedSourceIds.length > 0 || sourceGroup === 'pinned') {
      setSidebarEntries('pinned-chat', pinnedSourceIds.length > 0 ? pinnedSourceIds : dragIds, null);
    }

    setFocusSelectedIds(new Set());
    setFocusLiveAnnouncement(
      targetGroup === 'pinned'
        ? `Pinned ${dragIds.length} ${dragIds.length === 1 ? 'chat' : 'chats'}`
        : pinnedSourceIds.length > 0 || sourceGroup === 'pinned'
          ? `Unpinned ${dragIds.length} ${dragIds.length === 1 ? 'chat' : 'chats'}`
          : 'Updated chat order',
    );
  };
  const focusSections = React.useMemo(() => FOCUS_GROUPS.map(section => {
    const { id } = section;
    const expanded = id === 'attention' || focusShelves[id];
    return {
      ...section,
      expanded,
      count: focusGroups[id].length + unlinkedTasks[id].length,
      chats: expanded ? focusGroups[id] : focusGroups[id].filter(chat => activeChatIds.has(chat.id)),
      tasks: expanded ? unlinkedTasks[id] : [],
    };
  }), [activeChatIds, focusGroups, focusShelves, unlinkedTasks]);
  const focusJumpTargets = React.useMemo(() => {
    if (!desktopFocus) return [] as ChatSession[];
    const seen = new Set<string>();
    const list: ChatSession[] = [];
    for (const groupId of ['pinned', 'attention', 'working'] as const) {
      const section = focusSections.find(s => s.id === groupId);
      if (!section) continue;
      for (const chat of section.chats) {
        if (seen.has(chat.id)) continue;
        seen.add(chat.id);
        list.push(chat);
        if (list.length >= 9) return list;
      }
    }
    return list;
  }, [desktopFocus, focusSections]);
  const jumpHintByChatId = React.useMemo(() => {
    const map = new Map<string, number>();
    focusJumpTargets.forEach((chat, index) => { map.set(chat.id, index + 1); });
    return map;
  }, [focusJumpTargets]);
  const displayedChats = React.useMemo(() => (
    focusMode ? focusSections.flatMap(section => section.chats) : navigation.selectableChats
  ), [navigation.selectableChats, focusMode, focusSections]);
  React.useEffect(() => {
    if (!desktopFocus || focusSelectedIds.size === 0) return;
    const validIds = new Set(focusChats.map(chat => chat.id));
    let changed = false;
    const next = new Set<string>();
    focusSelectedIds.forEach(id => {
      if (validIds.has(id)) next.add(id);
      else changed = true;
    });
    if (changed) setFocusSelectedIds(next);
  }, [desktopFocus, focusChats, focusSelectedIds]);
  React.useEffect(() => {
    if (triage.notice?.label) setFocusLiveAnnouncement(triage.notice.label);
    else if (triage.error) setFocusLiveAnnouncement(triage.error);
  }, [triage.error, triage.notice]);
  React.useEffect(() => {
    if (!desktopFocus) return;
    if (desktopPreferences.autoSettleAfterDays === null && !desktopPreferences.autoSettleOnPrMerge) return;
    const candidates = getFocusAutoSettleCandidates({
      items: focusGroups.attention.flatMap(chat => {
        if (chat.keepOpen || activeChatIds.has(chat.id)) return [];
        const detail = focusDetails.get(chat.id);
        const summary = developmentSummaries.get(chat.id);
        const prs = summary?.pullRequests ?? [];
        const hasOpenPr = prs.some(link => link.item.state !== 'merged' && link.item.state !== 'closed');
        const allPrsMerged = prs.length > 0 && prs.every(link => link.item.state === 'merged');
        return [{
          id: chat.id,
          group: detail?.group ?? 'attention',
          status: detail?.status,
          updatedAt: chat.updatedAt,
          activityAt: detail?.settledAt ?? chat.updatedAt,
          isPinned: navigationPreferences.pinnedChats.has(chat.id),
          isWorking: Boolean(detail?.isLiveRun),
          hasOpenPullRequest: hasOpenPr,
          allPullRequestsMerged: allPrsMerged,
        }];
      }),
      afterDays: desktopPreferences.autoSettleAfterDays,
      autoSettleOnPrMerge: desktopPreferences.autoSettleOnPrMerge,
      keepPullRequests: desktopPreferences.autoSettleKeepPullRequests,
      now: focusClock,
    });
    for (const id of candidates) {
      onUpdateChatFocus(id, { focusSettled: true, focusWakeAt: null });
    }
  }, [
    activeChatIds, desktopFocus, desktopPreferences.autoSettleAfterDays,
    desktopPreferences.autoSettleKeepPullRequests, desktopPreferences.autoSettleOnPrMerge,
    developmentSummaries, focusClock, focusDetails, focusGroups.attention,
    navigationPreferences.pinnedChats, onUpdateChatFocus,
  ]);
  const focusGroupButtons = React.useRef<Partial<Record<FocusGroup, HTMLButtonElement | null>>>({});
  const menuChat = menuState ? chats.find(chat => chat.id === menuState.id) : undefined;
  const menuChatPinned = menuChat ? navigationPreferences.pinnedChats.has(menuChat.id) : false;
  const menuChatArchived = menuChat ? navigationPreferences.archivedChats.has(menuChat.id) : false;
  const menuChatSection = menuChat ? navigationPreferences.chatSections.get(menuChat.id) ?? '' : '';
  const menuFocusChat = focusMode && menuState ? focusDetails.get(menuState.id) : undefined;
  const menuBatchIds = menuState ? resolveFocusActionIds(menuState.id) : [];
  const isBatchMenu = menuBatchIds.length > 1;
  const menuBatchSnoozableIds = isBatchMenu
    ? menuBatchIds.filter(id => {
        const d = focusDetails.get(id);
        return d && !d.runWakeAt && canSnoozeChat({
          hasPendingInput: d.status === 'input',
          hasPendingApproval: d.status === 'approval',
          queuedTurnAt: d.queuedTurnAt,
          now: focusClock,
        });
      })
    : [];
  const showRunOptions = Boolean(menuState && runningChats?.has(menuState.id));
  const liveMenuChat = useLiveChat(showRunOptions ? liveChatLedger : undefined, menuState?.id || '');
  const menuRun = liveMenuChat ? readFocusTrace(liveMenuChat.traceLogs) : undefined;
  const menuRunId = menuRun?.snoozableRunId;
  const [visibleChatCount, setVisibleChatCount] = React.useState(CHAT_RENDER_BATCH);
  const [settledCount, setSettledCount] = React.useState(INITIAL_SETTLED_COUNT);

  React.useEffect(() => {
    if (!scopeMenuOpen) return;
    if (!isOpen) {
      closeScopeMenu();
      return;
    }
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (!scopeMenuTriggerRef.current?.contains(target) && !scopeMenuRef.current?.contains(target)) closeScopeMenu();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeScopeMenu(true);
      }
    };
    const frameId = window.requestAnimationFrame(() => {
      const menu = scopeMenuRef.current;
      const selected = menu?.querySelector<HTMLButtonElement>('[data-menu-autofocus]');
      const item = menu?.querySelector<HTMLInputElement>('input[type="search"]')
        ?? selected
        ?? menu?.querySelector<HTMLButtonElement>('button[role="menuitemradio"]');
      item?.focus({ preventScroll: true });
      item?.scrollIntoView({ block: 'nearest' });
    });
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.cancelAnimationFrame(frameId);
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [closeScopeMenu, isOpen, scopeMenuOpen]);

  React.useEffect(() => {
    if (!menuState) return;
    const frameId = window.requestAnimationFrame(() => {
      const menu = chatMenuRef.current;
      const firstAction = menu?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
      (firstAction ?? menu)?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [menuState]);

  const restoreChatMenuFocus = React.useCallback((rowKey: string | undefined) => {
    if (!rowKey) return;
    window.requestAnimationFrame(() => {
      const row = Array.from(chatListRef.current?.querySelectorAll<HTMLElement>('[data-row-key]:not([inert] *)') ?? [])
        .find(candidate => candidate.dataset.rowKey === rowKey);
      (chatMenuButtonRefs.current[rowKey] ?? row ?? scopeMenuTriggerRef.current)?.focus({ preventScroll: true });
    });
  }, []);

  const handleChatScroll = (event: React.UIEvent<HTMLDivElement>, chatCount: number) => {
    const container = event.currentTarget;
    if (
      visibleChatCount < chatCount &&
      container.scrollHeight - container.scrollTop - container.clientHeight < 320
    ) {
      setVisibleChatCount(current => current < chatCount ? Math.min(chatCount, current + CHAT_RENDER_BATCH) : current);
    }
  };

  const [now, setNow] = React.useState(() => Date.now());
  const resizeStartRef = React.useRef({ x: 0, width: SIDEBAR_DEFAULT_WIDTH });
  const resizeCurrentWidthRef = React.useRef(SIDEBAR_DEFAULT_WIDTH);
  const preferredSidebarWidthRef = React.useRef(SIDEBAR_DEFAULT_WIDTH);
  const resizeLastClientXRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    const handleResize = () => {
      setIsMobile(window.innerWidth < 768);
      setViewportWidth(window.innerWidth);
    };
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  React.useEffect(() => subscribeVisibleInterval(() => setNow(Date.now()), MINUTE_MS), []);

  React.useEffect(() => {
    const restoreWidth = () => {
      const storedWidth = Number(appStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY));
      if (Number.isFinite(storedWidth) && storedWidth >= SIDEBAR_MIN_WIDTH && storedWidth <= SIDEBAR_MAX_WIDTH) {
        if (SIDEBAR_LEGACY_DEFAULT_WIDTHS.has(storedWidth)) {
          appStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(SIDEBAR_DEFAULT_WIDTH));
          preferredSidebarWidthRef.current = SIDEBAR_DEFAULT_WIDTH;
          const nextWidth = clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
          resizeCurrentWidthRef.current = nextWidth;
          setSidebarWidth(nextWidth);
          return;
        }
        preferredSidebarWidthRef.current = storedWidth;
        const nextWidth = clampSidebarWidth(storedWidth);
        resizeCurrentWidthRef.current = nextWidth;
        setSidebarWidth(nextWidth);
        return;
      }
      const adaptiveWidth = clampSidebarWidth(getAdaptiveSidebarDefault(window.innerWidth));
      resizeCurrentWidthRef.current = adaptiveWidth;
      setSidebarWidth(adaptiveWidth);
    };
    restoreWidth();
    void appStorageReady.then(restoreWidth);
  }, []);

  React.useEffect(() => {
    if (isResizingSidebar) return;
    const width = Math.min(getSidebarViewportMax(viewportWidth), Math.max(getSidebarViewportMin(viewportWidth), preferredSidebarWidthRef.current));
    resizeCurrentWidthRef.current = width;
    setSidebarWidth(width);
  }, [isResizingSidebar, viewportWidth]);

  React.useEffect(() => {
    document.documentElement.style.setProperty('--eterx-shell-sidebar-width', `${sidebarWidth}px`);
  }, [sidebarWidth]);

  React.useEffect(() => () => {
    document.documentElement.style.removeProperty('--eterx-shell-sidebar-width');
  }, []);

  React.useEffect(() => {
    if (!isResizingSidebar) return;

    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const handlePointerMove = (event: PointerEvent) => {
      resizeLastClientXRef.current = event.clientX;
      const nextWidth = resizeStartRef.current.width + event.clientX - resizeStartRef.current.x;
      const clampedWidth = clampSidebarWidth(nextWidth);
      resizeCurrentWidthRef.current = clampedWidth;
      setSidebarWidth(clampedWidth);
    };

    const stopResize = () => {
      if (resizeLastClientXRef.current !== null && resizeLastClientXRef.current <= SIDEBAR_AUTO_CLOSE_EDGE) {
        setIsResizingSidebar(false);
        setIsOpen(false);
        return;
      }

      setIsResizingSidebar(false);
      preferredSidebarWidthRef.current = resizeCurrentWidthRef.current;
      appStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(resizeCurrentWidthRef.current));
    };

    const cancelResize = () => {
      resizeLastClientXRef.current = null;
      resizeCurrentWidthRef.current = resizeStartRef.current.width;
      setSidebarWidth(resizeStartRef.current.width);
      setIsResizingSidebar(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancelResize();
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', stopResize);
    window.addEventListener('pointercancel', cancelResize);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', cancelResize);

    return () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      resizeLastClientXRef.current = null;
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', stopResize);
      window.removeEventListener('pointercancel', cancelResize);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', cancelResize);
    };
  }, [isResizingSidebar, setIsOpen]);

  const chatListRef = React.useRef<HTMLDivElement>(null);
  const focusScopeKey = chatScope.kind === 'project' ? 'project:' + chatWorkspaceKey(chatScope.path)
    : chatScope.kind === 'folder' ? 'import:' + chatScope.name : 'all';
  const focusLayoutKey = React.useMemo(() => desktopFocus ? JSON.stringify([
    visibleChatCount, settledCount, desktopPreferences.groupFocusByProject, desktopPreferences.rowPlacement,
    focusSections.map(section => [section.id, section.expanded, section.chats.map(chat => chat.id), section.tasks.map(task => task.id)]),
  ]) : '', [desktopFocus, visibleChatCount, settledCount, desktopPreferences.groupFocusByProject, desktopPreferences.rowPlacement, focusSections]);
  const prepareForDropRef = React.useRef<() => void>(() => {});
  const focusDragMeta = React.useMemo(() => {
    const pinnedIds = focusGroups.pinned.slice(0, visibleChatCount).map(chat => chat.id);
    const attentionIds = focusGroups.attention.slice(0, visibleChatCount).map(chat => chat.id);
    const orderedAllIds = [
      ...focusGroups.pinned,
      ...focusGroups.attention,
      ...focusGroups.working,
      ...focusGroups.snoozed,
      ...focusGroups.settled,
    ].map(chat => chat.id);
    const chatGroups = new Map<string, FocusGroup>();
    const settleEligibleIds = new Set<string>();
    const snoozeEligibleIds = new Set<string>();
    focusDetails.forEach((detail, id) => {
      chatGroups.set(id, detail.group);
      if (!detail.isLiveRun && detail.group !== 'settled' && canSettleFocusItem(detail.status)) {
        settleEligibleIds.add(id);
      }
      if (!detail.runWakeAt && canSnoozeChat({
        hasPendingInput: detail.status === 'input',
        hasPendingApproval: detail.status === 'approval',
        queuedTurnAt: detail.queuedTurnAt,
        now: focusClock,
      })) {
        snoozeEligibleIds.add(id);
      }
    });
    return { pinnedIds, attentionIds, orderedAllIds, chatGroups, settleEligibleIds, snoozeEligibleIds };
  }, [focusClock, focusDetails, focusGroups, visibleChatCount]);
  const [editingChatRow, setEditingChatRow] = React.useState<string | null>(null);
  const [editTitle, setEditTitle] = React.useState('');

  const [isSelectMode, setIsSelectMode] = React.useState(false);
  const focusDrag = useDesktopFocusDrag({
    listRef: chatListRef,
    enabled: desktopFocus && isOpen && !isSelectMode && editingChatRow === null,
    groupByProject: desktopFocus && desktopPreferences.groupFocusByProject && chatScope.kind === 'recents' && !isSelectMode,
    pinnedIds: focusDragMeta.pinnedIds,
    attentionIds: focusDragMeta.attentionIds,
    orderedAllIds: focusDragMeta.orderedAllIds,
    selectedIds: focusSelectedIds,
    chatGroups: focusDragMeta.chatGroups,
    settleEligibleIds: focusDragMeta.settleEligibleIds,
    snoozeEligibleIds: focusDragMeta.snoozeEligibleIds,
    onBeforeCommit: () => prepareForDropRef.current(),
    onCommit: commitFocusDrag,
  });
  const { shiftGuard, prepareForDrop } = useDesktopFocusList(
    chatListRef, desktopFocus && isOpen, focusLayoutKey, focusScopeKey, Boolean(focusDrag.ui),
  );
  prepareForDropRef.current = prepareForDrop;
  const dragPointerXRef = React.useRef<number | null>(null);
  const dragPointerYRef = React.useRef<number | null>(null);
  const lastDragTouchedChatRef = React.useRef<string | null>(null);
  const selectedChatIdsRef = React.useRef<Set<string>>(new Set());
  const dragSelectStateRef = React.useRef<boolean>(true);
  const dragEdgeStateRef = React.useRef<{ direction: 'up' | 'down' | null; enteredAt: number }>({ direction: null, enteredAt: 0 });

  const [isProjectPending, startProjectTransition] = React.useTransition();

  const [selectedChatIds, setSelectedChatIds] = React.useState<Set<string>>(new Set());
  const [showDeleteConfirm, setShowDeleteConfirm] = React.useState(false);
  const [isDeleting, setIsDeleting] = React.useState(false);
  useSidebarTitleOverflowSync(
    chatListRef,
    !focusMode && isOpen,
    `${displayedChats.length}:${isSelectMode}:${visibleChatCount}:${editingChatRow ?? ''}`,
  );
  const sweep = useDesktopFocusSweep(chatListRef, desktopFocus && isOpen && !isSelectMode, (ids, action) => {
    shiftGuard.current?.recordInput();
    try { triage.change(ids, action); }
    catch (error) { triage.setError(error instanceof Error ? error.message : 'Could not update these chats.'); }
  });

  React.useEffect(() => {
    if (!desktopFocus || !isOpen) {
      setJumpHintsVisible(false);
      return;
    }
    const isMac = getClientPlatform() === 'macos';
    const isPrimaryOnly = (event: KeyboardEvent) => isMac
      ? event.metaKey && !event.ctrlKey && !event.altKey
      : event.ctrlKey && !event.metaKey && !event.altKey;
    const hasOpenOverlay = () => Boolean(
      menuState || scopeMenuOpen || customSnooze || navigationEdit || projectDialogTrigger || isSelectMode || editingChatRow,
    );
    let hintTimer: number | undefined;
    const clearHints = () => {
      window.clearTimeout(hintTimer);
      hintTimer = undefined;
      setJumpHintsVisible(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (hasOpenOverlay()) {
        clearHints();
        return;
      }
      if ((event.key === (isMac ? 'Meta' : 'Control')) && !event.altKey && !event.shiftKey && !event.repeat) {
        if (hintTimer === undefined) {
          hintTimer = window.setTimeout(() => {
            hintTimer = undefined;
            if (!hasOpenOverlay()) setJumpHintsVisible(true);
          }, 200);
        }
        return;
      }
      if (!event.shiftKey && isPrimaryOnly(event) && event.key >= '1' && event.key <= '9') {
        const targetChat = focusJumpTargets[Number(event.key) - 1];
        if (!targetChat) return;
        event.preventDefault();
        clearHints();
        setFocusSelectedIds(new Set());
        loadChat(targetChat.id);
        setActiveView('chat');
      } else {
        window.clearTimeout(hintTimer);
        hintTimer = undefined;
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === (isMac ? 'Meta' : 'Control')) clearHints();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', clearHints);
    document.addEventListener('visibilitychange', clearHints);
    return () => {
      clearHints();
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', clearHints);
      document.removeEventListener('visibilitychange', clearHints);
    };
  }, [
    customSnooze, desktopFocus, editingChatRow, focusJumpTargets, isOpen, isSelectMode,
    loadChat, menuState, navigationEdit, projectDialogTrigger, scopeMenuOpen, setActiveView,
  ]);

  // Smart drag selection states
  const [isDragSelecting, setIsDragSelecting] = React.useState(false);
  const [dragSelectState, setDragSelectState] = React.useState<boolean>(true);
  const previousChatScopeKeyRef = React.useRef<string | null>(null);
  const previousFocusGroupRef = React.useRef<FocusGroup | null>(null);
  const revealedActiveChatRef = React.useRef<string | null>(null);
  const suppressRevealChatIdRef = React.useRef<string | null>(null);
  const activeFocusGroup = activeChatId ? focusDetails.get(activeChatId)?.group : undefined;

  const openChatFromSidebar = React.useCallback((chatId: string) => {
    // Rows activated inside the sidebar are already in the user's viewport;
    // never jump scrollTop toward another copy (e.g. Pinned) or clip edge.
    suppressRevealChatIdRef.current = chatId;
    loadChat(chatId);
    setActiveView('chat');
  }, [loadChat, setActiveView]);

  React.useEffect(() => {
    const activeSection = activeFocusGroup ? focusSections.find(section => section.id === activeFocusGroup)?.chats ?? [] : displayedChats;
    const activeIndex = activeChatId ? activeSection.findIndex(chat => chat.id === activeChatId) : -1;
    const requiredCount = Math.max(CHAT_RENDER_BATCH, Math.ceil((activeIndex + 1) / CHAT_RENDER_BATCH) * CHAT_RENDER_BATCH);
    if (previousChatScopeKeyRef.current !== focusScopeKey || previousFocusGroupRef.current !== focusGroup) {
      previousChatScopeKeyRef.current = focusScopeKey;
      previousFocusGroupRef.current = focusGroup;
      revealedActiveChatRef.current = null;
      suppressRevealChatIdRef.current = null;
      setVisibleChatCount(requiredCount);
      setSettledCount(INITIAL_SETTLED_COUNT);
      setScopeMenuOpen(false);
      setMenuState(null);
      setIsSelectMode(false);
      setSelectedChatIds(new Set());
      selectedChatIdsRef.current = new Set();
      const list = chatListRef.current;
      if (list?.matches(CHAT_SCROLL_SELECTOR)) list.scrollTop = 0;
      list?.querySelectorAll<HTMLElement>(CHAT_SCROLL_SELECTOR).forEach(container => { container.scrollTop = 0; });
    } else if (activeIndex >= visibleChatCount) {
      setVisibleChatCount(requiredCount);
    }
  }, [activeChatId, activeFocusGroup, displayedChats, focusGroup, focusScopeKey, focusSections, visibleChatCount]);

  React.useEffect(() => {
    if (!isOpen) return;
    if (!activeChatId) {
      revealedActiveChatRef.current = null;
      suppressRevealChatIdRef.current = null;
      return;
    }
    if (activeView !== 'chat') return;
    if (suppressRevealChatIdRef.current) {
      const suppressed = suppressRevealChatIdRef.current === activeChatId;
      suppressRevealChatIdRef.current = null;
      if (suppressed) {
        revealedActiveChatRef.current = activeChatId;
        return;
      }
    }
    if (revealedActiveChatRef.current === activeChatId) return;
    const list = chatListRef.current;
    if (!list) return;
    const candidates = Array.from(list.querySelectorAll<HTMLElement>('[data-chat-id]:not([data-focus-leaving] *)'))
      .filter(element => element.dataset.chatId === activeChatId && element.getClientRects().length > 0)
      .map(row => {
        const container = row.closest<HTMLElement>(CHAT_SCROLL_SELECTOR);
        if (!container || container.clientHeight <= 0) return null;
        const top = row.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
        const bottom = top + row.offsetHeight;
        const viewTop = container.scrollTop;
        const viewBottom = viewTop + container.clientHeight;
        const distance = top < viewTop ? viewTop - top : bottom > viewBottom ? bottom - viewBottom : 0;
        return { container, top, bottom, viewTop, viewBottom, distance };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    if (candidates.length === 0) return;
    if (candidates.some(entry => entry.distance <= 1)) {
      revealedActiveChatRef.current = activeChatId;
      return;
    }
    const target = candidates.reduce((best, entry) => entry.distance < best.distance ? entry : best);
    if (target.top < target.viewTop) target.container.scrollTop = target.top;
    else if (target.bottom > target.viewBottom) {
      target.container.scrollTop = target.bottom - target.container.clientHeight;
    }
    revealedActiveChatRef.current = activeChatId;
  }, [activeChatId, activeView, displayedChats, focusGroup, focusScopeKey, isOpen, visibleChatCount]);

  const isNewChatActive = activeView === 'chat' && !activeChatId;
  const handleSidebarResizePointerDown = React.useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (isMobile || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    event.stopPropagation();
    resizeStartRef.current = { x: event.clientX, width: sidebarWidth };
    resizeCurrentWidthRef.current = sidebarWidth;
    resizeLastClientXRef.current = event.clientX;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setIsResizingSidebar(true);
  }, [isMobile, sidebarWidth]);

  const handleSidebarResizeKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isMobile) return;
    const min = getSidebarViewportMin(viewportWidth);
    const max = getSidebarViewportMax(viewportWidth);
    let nextWidth = sidebarWidth;

    if (event.key === 'ArrowLeft') nextWidth = Math.max(min, sidebarWidth - 16);
    if (event.key === 'ArrowRight') nextWidth = Math.min(max, sidebarWidth + 16);
    if (event.key === 'Home') nextWidth = min;
    if (event.key === 'End') nextWidth = max;
    if (nextWidth === sidebarWidth) return;

    event.preventDefault();
    preferredSidebarWidthRef.current = nextWidth;
    resizeCurrentWidthRef.current = nextWidth;
    setSidebarWidth(nextWidth);
    appStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(nextWidth));
  }, [isMobile, sidebarWidth, viewportWidth]);

  const resetSidebarWidth = () => {
    preferredSidebarWidthRef.current = SIDEBAR_DEFAULT_WIDTH;
    const width = clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    resizeCurrentWidthRef.current = width;
    setSidebarWidth(width);
    appStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(SIDEBAR_DEFAULT_WIDTH));
  };

  React.useEffect(() => {
    selectedChatIdsRef.current = selectedChatIds;
  }, [selectedChatIds]);

  React.useEffect(() => {
    dragSelectStateRef.current = dragSelectState;
  }, [dragSelectState]);

  const commitSelectedChatIds = React.useCallback((next: Set<string>) => {
    selectedChatIdsRef.current = next;
    setSelectedChatIds(next);
  }, []);

  const applyChatSelection = React.useCallback((chatId: string, shouldSelect: boolean) => {
    const current = selectedChatIdsRef.current;
    if (shouldSelect ? current.has(chatId) : !current.has(chatId)) return false;

    const next = new Set(current);
    if (shouldSelect) next.add(chatId);
    else next.delete(chatId);

    commitSelectedChatIds(next);
    return true;
  }, [commitSelectedChatIds]);

  React.useEffect(() => {
    const stopDragSelection = () => {
      dragPointerXRef.current = null;
      dragPointerYRef.current = null;
      lastDragTouchedChatRef.current = null;
      dragEdgeStateRef.current = { direction: null, enteredAt: 0 };
      setIsDragSelecting(false);
    };

    if (isDragSelecting) {
      window.addEventListener('pointerup', stopDragSelection);
      window.addEventListener('pointercancel', stopDragSelection);
      window.addEventListener('blur', stopDragSelection);
      return () => {
        window.removeEventListener('pointerup', stopDragSelection);
        window.removeEventListener('pointercancel', stopDragSelection);
        window.removeEventListener('blur', stopDragSelection);
      };
    }
  }, [isDragSelecting]);

  // Auto-scroll logic for drag selection
  React.useEffect(() => {
    let frameId: number | null = null;
    let lastTimestamp = 0;
    let previousContainer: HTMLElement | null = null;

    const scrollContainerAtPointer = (pointerY: number) => {
      const list = chatListRef.current;
      if (!list || list.matches(CHAT_SCROLL_SELECTOR)) return list;
      const rect = list.getBoundingClientRect();
      const containers = Array.from(list.querySelectorAll<HTMLElement>(CHAT_SCROLL_SELECTOR))
        .filter(container => container.clientHeight > 0);
      if (pointerY < rect.top) return containers[0] ?? null;
      if (pointerY > rect.bottom) return containers.at(-1) ?? null;
      return containers.find(container => {
        const area = container.getBoundingClientRect();
        return pointerY >= area.top && pointerY <= area.bottom;
      }) ?? null;
    };

    const applySelectionAtPointer = (container: HTMLElement, pointerX: number, pointerY: number) => {
      const rect = container.getBoundingClientRect();
      if (pointerX < rect.left - 18 || pointerX > rect.right + 18) return;

      const sampleX = Math.min(rect.right - 14, Math.max(rect.left + 14, Number.isFinite(pointerX) ? pointerX : rect.left + rect.width / 2));
      const inset = Math.min(12, rect.height / 2);
      const sampleY = Math.min(rect.bottom - inset, Math.max(rect.top + inset, pointerY));
      const target = document.elementFromPoint(sampleX, sampleY);
      let row = target?.closest('[data-chat-id]');
      if (!row || !container.contains(row)) {
        const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-chat-id]:not([data-focus-leaving] *)'));
        row = rows.find(item => {
          const rowRect = item.getBoundingClientRect();
          return sampleY >= rowRect.top && sampleY <= rowRect.bottom;
        }) ?? null;

        if (!row && (pointerY < rect.top || pointerY > rect.bottom)) {
          const visibleRows = rows.filter(item => {
            const rowRect = item.getBoundingClientRect();
            return rowRect.bottom >= rect.top && rowRect.top <= rect.bottom;
          });
          row = pointerY < rect.top ? visibleRows[0] ?? null : visibleRows[visibleRows.length - 1] ?? null;
        }
      }
      if (!row || !container.contains(row)) return;

      const chatId = row.getAttribute('data-chat-id');
      if (!chatId || lastDragTouchedChatRef.current === chatId) return;

      lastDragTouchedChatRef.current = chatId;
      applyChatSelection(chatId, dragSelectStateRef.current);
    };

    const handlePointerMove = (e: PointerEvent) => {
      dragPointerXRef.current = e.clientX;
      dragPointerYRef.current = e.clientY;
    };

    const tick = (timestamp: number) => {
      const pointerX = dragPointerXRef.current;
      const pointerY = dragPointerYRef.current;
      const container = pointerY === null ? null : scrollContainerAtPointer(pointerY);
      if (container !== previousContainer) {
        dragEdgeStateRef.current = { direction: null, enteredAt: timestamp };
        previousContainer = container;
      }

      if (container && pointerX !== null && pointerY !== null) {
        const rect = container.getBoundingClientRect();
        const isHorizontallyInside = pointerX >= rect.left - 18 && pointerX <= rect.right + 18;
        const edgeZone = Math.min(86, rect.height / 3, Math.max(58, rect.height * 0.18));
        const outsideLimit = 72;
        const maxVelocity = 1040;
        const topDistance = pointerY - rect.top;
        const bottomDistance = rect.bottom - pointerY;
        let velocity = 0;
        let direction: 'up' | 'down' | null = null;

        if (isHorizontallyInside && topDistance < edgeZone && pointerY >= rect.top - outsideLimit) {
          direction = 'up';
          const outsideBoost = pointerY < rect.top ? Math.min(1.22, 1 + (rect.top - pointerY) / 260) : 1;
          const strength = Math.min(1, Math.max(0, (edgeZone - topDistance) / edgeZone));
          velocity = -maxVelocity * outsideBoost * Math.pow(strength, 1.35);
        } else if (isHorizontallyInside && bottomDistance < edgeZone && pointerY <= rect.bottom + outsideLimit) {
          direction = 'down';
          const outsideBoost = pointerY > rect.bottom ? Math.min(1.22, 1 + (pointerY - rect.bottom) / 260) : 1;
          const strength = Math.min(1, Math.max(0, (edgeZone - bottomDistance) / edgeZone));
          velocity = maxVelocity * outsideBoost * Math.pow(strength, 1.35);
        }

        if (direction !== dragEdgeStateRef.current.direction) {
          dragEdgeStateRef.current = { direction, enteredAt: timestamp };
        }

        if (velocity !== 0) {
          const egeDwell = Math.max(0, timestamp - dragEdgeStateRef.current.enteredAt);
          const dwellFactor = Math.min(1, egeDwell / 180);
          const delta = lastTimestamp ? Math.min(32, timestamp - lastTimestamp) / 1000 : 1 / 60;
          container.scrollTop += velocity * dwellFactor * delta;
        }
        applySelectionAtPointer(container, pointerX, pointerY);
      }

      lastTimestamp = timestamp;
      frameId = window.requestAnimationFrame(tick);
    };

    const handlePointerRawUpdate = handlePointerMove as EventListener;

    if (isDragSelecting) {
      window.addEventListener('pointermove', handlePointerMove, { passive: true });
      window.addEventListener('pointerrawupdate', handlePointerRawUpdate, { passive: true });
      frameId = window.requestAnimationFrame(tick);
      return () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerrawupdate', handlePointerRawUpdate);
        if (frameId !== null) window.cancelAnimationFrame(frameId);
        dragPointerXRef.current = null;
        dragPointerYRef.current = null;
        lastDragTouchedChatRef.current = null;
        dragEdgeStateRef.current = { direction: null, enteredAt: 0 };
      };
    }
  }, [applyChatSelection, isDragSelecting]);

  React.useEffect(() => {
    if (!isSelectMode || selectedChatIds.size === 0) return;

    const validIds = new Set(displayedChats.map(chat => chat.id));
    const current = selectedChatIdsRef.current;
    const next = new Set([...current].filter(id => validIds.has(id)));
    if (next.size !== current.size) commitSelectedChatIds(next);
  }, [commitSelectedChatIds, displayedChats, isSelectMode, selectedChatIds.size]);

  const chatIds = React.useMemo(() => displayedChats.map(chat => chat.id), [displayedChats]);
  const allChatsSelected = chatIds.length > 0 && chatIds.every(id => selectedChatIds.has(id));
  const selectedCount = selectedChatIds.size;

  const exitSelectMode = React.useCallback(() => {
    dragPointerXRef.current = null;
    dragPointerYRef.current = null;
    lastDragTouchedChatRef.current = null;
    dragEdgeStateRef.current = { direction: null, enteredAt: 0 };
    setIsDragSelecting(false);
    setShowDeleteConfirm(false);
    setIsSelectMode(false);
    commitSelectedChatIds(new Set());
  }, [commitSelectedChatIds]);

  const enterSelectMode = React.useCallback(() => {
    if (displayedChats.length === 0) return;
    setMenuState(null);
    setScopeMenuOpen(false);
    setShowDeleteConfirm(false);
    setIsSelectMode(true);
    commitSelectedChatIds(new Set());
  }, [commitSelectedChatIds, displayedChats.length]);

  const changeFocusGroup = (group: FocusGroup | null) => {
    if (group === focusGroup) return;
    exitSelectMode();
    setEditingChatRow(null);
    onFocusGroupChange(group);
  };

  const handleSelectAllToggle = React.useCallback(() => {
    if (chatIds.length === 0) return;
    commitSelectedChatIds(allChatsSelected ? new Set() : new Set(chatIds));
  }, [allChatsSelected, chatIds, commitSelectedChatIds]);

  React.useEffect(() => {
    const handleKeyDown = (KeyboardEvent: any) => {
      if (KeyboardEvent.key === 'Escape') {
        if (showDeleteConfirm || isSelectMode || menuState || focusSelectedIds.size > 0) {
          KeyboardEvent.preventDefault();
          const openMenuRow = menuState?.rowKey;
          setMenuState(null);
          if (showDeleteConfirm) setShowDeleteConfirm(false);
          else if (isSelectMode) exitSelectMode();
          else if (openMenuRow) restoreChatMenuFocus(openMenuRow);
          else setFocusSelectedIds(new Set());
        }
      }

      if ((KeyboardEvent.ctrlKey || KeyboardEvent.metaKey) && KeyboardEvent.key.toLowerCase() === 'a' && isSelectMode) {
        KeyboardEvent.preventDefault();
        handleSelectAllToggle();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [exitSelectMode, focusSelectedIds.size, handleSelectAllToggle, isSelectMode, menuState, restoreChatMenuFocus, showDeleteConfirm]);

  const handleBulkDelete = () => {
    if (isDeleting) return;
    const validIds = new Set([...displayedChats.map(chat => chat.id), ...focusChats.map(chat => chat.id)]);
    const idsToDelete = [...selectedChatIds].filter(id => validIds.has(id));
    if (idsToDelete.length === 0) {
      setShowDeleteConfirm(false);
      setIsSelectMode(false);
      setFocusSelectedIds(new Set());
      commitSelectedChatIds(new Set());
      return;
    }

    setIsDeleting(true);

    if (deleteChats) deleteChats(idsToDelete);
    else idsToDelete.forEach(id => deleteChat(id));

    window.setTimeout(() => {
      commitSelectedChatIds(new Set());
      setFocusSelectedIds(new Set());
      setIsDeleting(false);
      setShowDeleteConfirm(false);
      setIsSelectMode(false);
    }, 180);
  };

  const handleScopeSelect = (scope: ChatScope) => {
    closeScopeMenu(true);
    if (!desktopFocus) changeFocusGroup(null);
    startProjectTransition(() => onChatScopeChange(scope));
  };

  const toggleFocusMode = () => {
    changeFocusGroup(focusMode ? null : 'attention');
  };

  const renderSubmenuTrigger = (
    kind: ChatSubmenuKind,
    label: string,
    icon: React.ReactNode,
    disabled = chatActionPending,
  ) => {
    const isOpen = chatSubmenuKind === kind;
    const opensLeft = isOpen && chatSubmenu?.side === 'left';
    const Chevron = opensLeft ? ChevronLeft : ChevronRight;
    return (
      <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={isOpen}
        ref={element => { submenuTriggerRefs.current[kind] = element; }}
        disabled={disabled} aria-controls={isOpen ? 'sidebar-chat-submenu' : undefined}
        data-active={isOpen || undefined} className="eterx-sidebar-action-item"
        onPointerEnter={event => {
          if (event.pointerType === 'mouse' && !disabled) openChatSubmenu(kind, false);
        }}
        onPointerLeave={event => {
          if (event.pointerType === 'mouse' && isOpen) scheduleSubmenuClose(kind);
        }}
        onClick={() => openChatSubmenu(kind, true)}
        onKeyDown={event => {
          const openKey = opensLeft ? 'ArrowLeft' : 'ArrowRight';
          if (event.key !== openKey) return;
          event.preventDefault();
          event.stopPropagation();
          openChatSubmenu(kind, true);
        }}>
        {icon}
        <span>{label}</span>
        <Chevron className="eterx-sidebar-action-trailing" strokeWidth={1.75} aria-hidden="true" />
      </button>
    );
  };

  const closeAfterSubmenuChoice = () => {
    setChatSubmenu(null);
    setMenuState(null);
    restoreChatMenuFocus(menuState?.rowKey);
  };

  React.useEffect(() => {
    const handleClickOutside = () => setMenuState(null);
    if (menuState) {
      document.addEventListener('click', handleClickOutside);
    }
    return () => document.removeEventListener('click', handleClickOutside);
  }, [menuState]);

  const showHistoryToolbar = focusMode || isSelectMode || !navigation.allChats;
  const renderScopePicker = (compact = false) => (
    <div ref={scopeMenuAnchorRef} className={compact ? undefined : "relative flex min-w-0 flex-1"}>
      <button
        ref={scopeMenuTriggerRef}
        type="button"
        aria-label={`Chat scope: ${scopeLabel}`}
        title={compact ? "Browse chats" : scopeLabel}
        aria-haspopup="menu"
        aria-expanded={scopeMenuOpen}
        aria-controls={scopeMenuOpen ? scopeMenuId : undefined}
        onClick={() => {
          if (!scopeMenuOpen) setScopeSearch('');
          setScopeMenuOpen(open => !open);
        }}
        onKeyDown={event => {
          if (event.key !== 'ArrowDown') return;
          event.preventDefault();
          setScopeSearch('');
          setScopeMenuOpen(true);
        }}
        className={compact ? sidebarStyles.iconButton : "eterx-sidebar-project-filter"}
      >
        {compact ? <FolderSearch size={15} aria-hidden="true" /> : (
          <>
            <ScopeIcon size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="min-w-0 truncate">{scopeLabel}</span>
            <ScopeChevron size={12} strokeWidth={1.75} aria-hidden="true" />
          </>
        )}
      </button>
      {scopeMenuOpen && (
        <AdaptiveMenu
          id={scopeMenuId}
          portalAnchorRef={scopeMenuAnchorRef}
          portalAlign="start"
          menuRef={scopeMenuRef}
          heightLimit={360}
          fade
          role="menu"
          aria-label="Chat scope"
          aria-orientation="vertical"
          data-project-picker=""
          data-sidebar-menu=""
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Tab') {
              closeScopeMenu(true);
              return;
            }
            if (!(event.target instanceof HTMLInputElement) || ['ArrowDown', 'ArrowUp'].includes(event.key)) {
              handleMenuKeyboardNavigation(event);
            }
          }}
          className={sidebarStyles.menu + " " + pickerStyles.surface}
        >
          {(importFolders.length > 0 || visibleProjectOptions.length > 0) && <ProjectPickerSearch
            value={scopeSearch}
            placeholder="Search folders and projects"
            onChange={value => {
              setScopeSearch(value);
              if (scopeMenuListRef.current) scopeMenuListRef.current.scrollTop = 0;
            }}
          />}
          <div ref={scopeMenuListRef} className={pickerStyles.list}>
            <SidebarScopeMenuItem
              label="All chats"
              icon={<MessagesSquare className={pickerStyles.icon} strokeWidth={1.8} aria-hidden="true" />}
              selected={(!focusMode || desktopFocus) && chatScope.kind === 'recents'}
              onSelect={() => handleScopeSelect(RECENTS_CHAT_SCOPE)}
            />
            {matchingScopeFolders.length > 0 && <div className="px-2 pt-2 pb-1 text-[11px] text-[var(--composer-menu-muted)]">Folders</div>}
            {matchingScopeFolders.map(folder => (
              <SidebarScopeMenuItem
                key={folder}
                label={folder}
                icon={<FolderClosed className={pickerStyles.icon} strokeWidth={1.8} aria-hidden="true" />}
                selected={selectedImportFolder === folder}
                onSelect={() => handleScopeSelect({ kind: 'folder', name: folder })}
              />
            ))}
            {matchingScopeFolders.length > 0 && matchingScopeProjects.length > 0 && <div className="px-2 pt-2 pb-1 text-[11px] text-[var(--composer-menu-muted)]">Projects</div>}
            {matchingScopeProjects.map(project => (
              <SidebarScopeMenuItem
                key={project.path}
                label={<ProjectPickerLabel project={project} />}
                title={project.label}
                icon={<FolderClosed className={pickerStyles.icon} strokeWidth={1.8} aria-hidden="true" />}
                selected={chatWorkspaceKey(activeProject?.path) === chatWorkspaceKey(project.path)}
                onSelect={() => handleScopeSelect({ kind: 'project', path: project.path })}
              />
            ))}
            {scopeQuery && matchingScopeProjects.length === 0 && matchingScopeFolders.length === 0 &&
              <div role="status" className={pickerStyles.status}>No matching folders or projects.</div>}
          </div>
        </AdaptiveMenu>
      )}
    </div>
  );
  const organizeSidebar = (
    <SidebarOrganizationMenu preferences={navigationPreferences} projects={projectOptions} onEdit={setNavigationEdit}
      onOrganize={() => {
        if (!navigation.allChats) handleScopeSelect(RECENTS_CHAT_SCOPE);
        window.requestAnimationFrame(() => {
          chatListRef.current?.querySelector<HTMLButtonElement>('[aria-label="Organize sidebar"]')?.focus({ preventScroll: true });
        });
      }} />
  );
  const selectChatsButton = (
    <button type="button" className={sidebarStyles.iconButton} aria-label="Select chats" title="Select chats"
      disabled={displayedChats.length === 0} onClick={enterSelectMode}>
      <SquareCheck size={15} aria-hidden="true" />
    </button>
  );
  const addProjectButton = (
    <button type="button" className={sidebarStyles.iconButton} aria-label="Create project" title="Create project"
      aria-haspopup="dialog" aria-expanded={projectDialogTrigger !== null}
      onClick={event => setProjectDialogTrigger(event.currentTarget)}>
      <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
    </button>
  );
  const registerProject = (path: string, name: string) => {
    const key = saveSidebarProject(path, name);
    const groups = ['projects', `project:${key}`];
    const sectionId = navigationPreferences.projectSections.get(key);
    if (navigationPreferences.pinnedProjects.has(key)) groups.push('pinned');
    else if (sectionId) groups.push(`section:${sectionId}`);
    setSidebarEntries('hidden-project', [key], null);
    setSidebarEntries('expanded', groups, 'true');
    setSidebarOption('organization', 'project');
    rememberProject(path);
    setRevealProjectKey(key);
    setProjectDialogTrigger(null);
  };

  const renderChatSections = (renderChatRow: (chat: ChatSession, listId?: string, variant?: FocusRowVariant) => React.ReactNode) => {
    const renderRemainingChats = (chatCount: number) => chatCount > visibleChatCount && (
      <div className="px-3 py-2 text-center text-[11px] text-[var(--sidebar-muted-text)]">
        Scroll for {chatCount - visibleChatCount} older chats
      </div>
    );
    if (!focusMode) {
      if (isSelectMode) return displayedChats.slice(0, visibleChatCount).map(chat => renderChatRow(chat));
      return <SidebarHistory model={navigation} preferences={navigationPreferences} activeChatIds={activeChatIds}
        runningChats={runningChats} onEdit={setNavigationEdit} onScope={handleScopeSelect}
        onCreate={path => { createNewChat(path); setActiveView("chat"); }} renderChat={renderChatRow}
        projectActions={<>{organizeSidebar}{addProjectButton}</>}
        revealProjectKey={revealProjectKey} onRevealProject={clearRevealedProject} showEmpty={historyStatus === 'ready'}
        recentActions={!showHistoryToolbar && (
          <>
            {renderScopePicker(true)}
            {selectChatsButton}
            {!navigation.byProject && <>{organizeSidebar}{addProjectButton}</>}
          </>
        )} />;
    }

    const renderFocusTasks = (section: typeof focusSections[number], limit = section.tasks.length) => (
      preserveFocusRows('tasks', !isSelectMode && section.tasks.slice(0, limit).map(task => (
        <FocusTaskRow
          key={task.id}
          task={task}
          workspace={getWorkspace(task)}
          status={taskStates.get(task.id)?.status}
          deviceName={focusDevice.name}
          deviceKind={focusDevice.kind}
          now={now}
          layout={desktopFocus ? desktopPreferences : undefined}
          variant={desktopFocus && desktopPreferences.slimShelvesEnabled && section.id === 'settled' ? 'slim' : 'card'}
          onOpen={onOpenFocusTask}
          onSettle={desktopFocus ? triage.settleTask : undefined}
        />
      )))
    );

    const renderProjectFolders = (rows: ChatSession[]) => {
      const folderRows = new Map<string, { label: string; path?: string; scope: ChatScope; rows: ChatSession[] }>();
      for (const chat of rows) {
        const path = chat.workspacePath?.trim();
        const key = path ? chatWorkspaceKey(path) : chat.importFolder ? 'import:' + chat.importFolder : 'no-project';
        let folder = folderRows.get(key);
        if (!folder) {
          folder = {
            label: path ? navigationPreferences.projectNames.get(key) || chatWorkspaceName(path) : chat.importFolder || 'No project',
            path,
            scope: path ? { kind: 'project', path } : chat.importFolder ? { kind: 'folder', name: chat.importFolder } : RECENTS_CHAT_SCOPE,
            rows: [],
          };
          folderRows.set(key, folder);
        }
        folder.rows.push(chat);
      }
      focusFolderTargetsRef.current.clear();
      folderRows.forEach((folder, key) => {
        focusFolderTargetsRef.current.set(key, { path: folder.path, label: folder.label });
      });
      return [...folderRows].sort(([left], [right]) =>
        Number(navigationPreferences.pinnedProjects.has(right)) - Number(navigationPreferences.pinnedProjects.has(left)),
      ).map(([key, folder]) => (
        <div
          key={key}
          className="eterx-focus-folder-drop"
          data-focus-folder-key={desktopFocus ? key : undefined}
          data-drop-active={desktopFocus && focusDrag.ui?.target?.kind === 'folder' && focusDrag.ui.target.folderKey === key ? 'true' : undefined}
        >
          <FocusFolder
            folderKey={key}
            label={folder.label}
            path={folder.path}
            workspace={folder.rows[0] ? getWorkspace(folder.rows[0]) : undefined}
            pinned={navigationPreferences.pinnedProjects.has(key)}
            rows={folder.rows}
            activeIds={activeChatIds}
            dot={resolveSidebarFolderDot(folder.rows.map(chat => ({
              status: focusDetails.get(chat.id)?.status,
              hasUnread: unreadChats?.has(chat.id),
              isWorking: runningChats?.has(chat.id),
            })))}
            renderRow={chat => renderChatRow(chat, 'main', desktopPreferences.multilineFolderRows ? 'folder-multiline' : 'folder')}
            onBrowse={() => handleScopeSelect(folder.scope)}
            onCreate={() => {
              if (!folder.path) onChatScopeChange(folder.scope);
              createNewChat(folder.path);
              setActiveView('chat');
            }}
            onError={triage.setError}
          />
        </div>
      ));
    };

    const renderFocusRows = (section: typeof focusSections[number]) => {
      if (desktopFocus && section.id === 'settled') {
        const sorted = [
          ...section.chats.map(chat => ({ id: chat.id, at: focusDetails.get(chat.id)?.settledAt ?? chat.updatedAt, chat })),
          ...section.tasks.map(task => ({ id: 'task:' + task.id, at: task.focusSettledAt ?? task.updatedAt ?? task.createdAt, task })),
        ].sort((left, right) => right.at - left.at);
        const visible = sorted.filter((row, index) => index < settledCount || activeChatIds.has(row.id));
        return (
          <>
            {visible.map(row => 'chat' in row ? renderChatRow(row.chat) : renderFocusTasks({ ...section, tasks: [row.task] }))}
            {section.expanded && sorted.length > visible.length && (
              <button type="button" data-sidebar-tree-item="true" className="eterx-focus-show-more"
                onClick={() => setSettledCount(count => count + MORE_SETTLED_COUNT)}>
                Show {Math.min(MORE_SETTLED_COUNT, sorted.length - visible.length)} older settled
              </button>
            )}
          </>
        );
      }
      const rows = section.chats.slice(0, visibleChatCount);
      const groupByProject = desktopFocus && section.id === 'attention' && desktopPreferences.groupFocusByProject
        && chatScope.kind === 'recents' && !isSelectMode;
      return (
      <>
        {renderFocusTasks(section)}
        {groupByProject ? renderProjectFolders(rows) : preserveFocusRows('chats', rows.map(chat => renderChatRow(chat)))}
        {renderRemainingChats(section.chats.length)}
      </>
      );
    };

    const renderFocusShelf = (section: typeof focusSections[number], pushToBottom = false) => {
      const { id: shelf, expanded, label, count, empty } = section;
      if (shelf === 'pinned' || shelf === 'attention' || (count === 0 && shelf !== 'settled')) return null;
      const sectionId = 'eterx-sidebar-focus-' + shelf;
      const isDraggingNow = desktopFocus && Boolean(focusDrag.ui);
      const acceptsDrop = desktopFocus && shelf !== 'working';
      const isDropActive = acceptsDrop && focusDrag.ui?.target?.kind === 'shelf' && focusDrag.ui.target.group === shelf;
      const dragIdSet = focusDrag.ui ? new Set(focusDrag.ui.dragIds) : null;
      const remainingCount = dragIdSet
        ? section.chats.filter(chat => !dragIdSet.has(chat.id)).length + section.tasks.length
        : count;
      const showSettledPlaceholder = shelf === 'settled' && expanded && isDraggingNow && (
        remainingCount === 0 && (focusDrag.ui!.sourceGroup !== 'settled' || focusDrag.ui!.target?.group !== 'settled')
      );
      return (
        <section
          key={shelf}
          className={`eterx-sidebar-focus-shelf${pushToBottom ? ' eterx-sidebar-focus-shelf-push' : ''}`}
          data-sidebar-section-group={desktopFocus || undefined}
          data-focus-shelf={desktopFocus ? shelf : undefined}
          data-drop-active={isDropActive ? 'true' : undefined}
        >
          <button
            ref={button => { focusGroupButtons.current[shelf] = button; }}
            type="button"
            aria-expanded={expanded}
            aria-controls={sectionId}
            data-sidebar-tree-item={desktopFocus ? 'true' : undefined}
            onClick={() => {
              if (isSelectMode) exitSelectMode();
              const next = { ...focusShelves, [shelf]: !expanded };
              focusShelvesChanged.current = true;
              setFocusShelves(next);
              const expandedShelves = (['working', 'snoozed', 'settled'] as const).filter(key => next[key]);
              if (!next.pinned) expandedShelves.push('pinned:collapsed' as never);
              appStorage.setItem(FOCUS_SHELVES_STORAGE_KEY, expandedShelves.join(','));
            }}
            className="eterx-sidebar-focus-group"
          >
            <span>{label}</span>
            <span className="eterx-sidebar-focus-group-count">{count}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          </button>
          <div
            id={sectionId}
            hidden={!expanded && section.chats.length === 0}
          >
            {showSettledPlaceholder ? (
              <div
                data-focus-section-placeholder="settled"
                className="eterx-focus-section-placeholder"
                data-drop-active={isDropActive ? 'true' : undefined}
              >
                Drop to settle
              </div>
            ) : expanded && count === 0 && (
              <p className="px-2.5 py-2 text-[12px] text-[var(--sidebar-muted-text)]">{empty}</p>
            )}
            {renderFocusRows(section)}
          </div>
        </section>
      );
    };

    const pinned = focusSections.find(section => section.id === 'pinned');
    const attention = focusSections.find(section => section.id === 'attention')!;
    const shelves = focusSections.filter(section => section.id !== 'pinned' && section.id !== 'attention');
    const workingCount = focusGroups.working.length + unlinkedTasks.working.length;
    const snoozedCount = focusGroups.snoozed.length + unlinkedTasks.snoozed.length;
    const settledTotal = focusGroups.settled.length + unlinkedTasks.settled.length;
    const firstBottomShelfId = shelves.find(section => section.count > 0 || section.id === 'settled')?.id;
    const pinnedCount = (pinned?.chats.length ?? 0) + (pinned?.tasks.length ?? 0);
    const showPinnedDivider = pinnedCount > 0 && (attention.chats.length > 0 || attention.tasks.length > 0);
    const hasTopItems = hasFreshDraft || pinnedCount > 0 || attention.chats.length > 0 || attention.tasks.length > 0;
    const showScopedEmpty = historyStatus === 'ready' && !hasTopItems && workingCount === 0 && snoozedCount === 0;
    const isFocusDragging = desktopFocus && Boolean(focusDrag.ui);
    const dragIdSet = focusDrag.ui ? new Set(focusDrag.ui.dragIds) : null;
    const draggingAllAttentionOut = Boolean(
      isFocusDragging
      && focusDrag.ui?.sourceGroup === 'attention'
      && focusGroups.attention.every(chat => dragIdSet!.has(chat.id))
      && unlinkedTasks.attention.length === 0
      && focusDrag.ui?.target?.group !== 'attention',
    );
    const showActivePlaceholder = isFocusDragging
      && !desktopPreferences.groupFocusByProject
      && ((attention.chats.length === 0 && unlinkedTasks.attention.length === 0) || draggingAllAttentionOut);
    const activeFilterName = selectedImportFolder
      || (selectedProjectPath
        ? (navigationPreferences.projectNames.get(chatWorkspaceKey(selectedProjectPath)) || chatWorkspaceName(selectedProjectPath))
        : null);
    return (
      <FocusScrollArea
        className="eterx-sidebar-focus-scroll eterx-sidebar-focus-unified"
        data-sidebar-chat-scroll
        data-desktop-focus-scroll={desktopFocus || undefined}
        data-focus-dragging={isFocusDragging ? 'true' : undefined}
        onScroll={event => handleChatScroll(event, attention.chats.length + (pinned?.chats.length ?? 0))}
      >
        {hasFreshDraft && !isSelectMode && (
          <button type="button" className="eterx-focus-draft-row" data-sidebar-tree-item="true"
            aria-current={isNewChatActive ? 'page' : undefined}
            onClick={() => { createNewChat(); setActiveView('chat'); }}>
            <PencilLine size={14} aria-hidden="true" />
            <span>New chat draft</span>
          </button>
        )}
        {desktopFocus && (
          <div
            data-focus-drag-boundary="pinned"
            className="eterx-focus-drag-boundary"
            data-visible={isFocusDragging ? 'true' : undefined}
            data-drop-active={focusDrag.ui?.target?.group === 'pinned' ? 'true' : undefined}
          >
            <span>Pinned</span>
          </div>
        )}
        {pinned && pinnedCount > 0 && renderFocusRows({ ...pinned, expanded: true, chats: focusGroups.pinned, tasks: unlinkedTasks.pinned })}
        {(showPinnedDivider || isFocusDragging) && (
          <div
            data-focus-drag-boundary="attention"
            className="eterx-focus-drag-boundary"
            data-visible={isFocusDragging ? 'true' : undefined}
            data-pinned-divider={!isFocusDragging && showPinnedDivider ? 'true' : undefined}
            data-drop-active={isFocusDragging && focusDrag.ui?.target?.kind === 'order' && focusDrag.ui.target.group === 'attention' ? 'true' : undefined}
          >
            {isFocusDragging && <span>Active</span>}
          </div>
        )}
        {showActivePlaceholder && (
          <div
            data-focus-section-placeholder="attention"
            className="eterx-focus-section-placeholder"
            data-drop-active={focusDrag.ui?.target?.kind === 'order' && focusDrag.ui.target.group === 'attention' ? 'true' : undefined}
          >
            Drop to move to Active
          </div>
        )}
        {!isFocusDragging && showScopedEmpty && isProjectPending ? (
          <div role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-[var(--sidebar-muted-text)]">
            <SidebarLoadingSpinner className="h-4 w-4" /> Switching chat view…
          </div>
        ) : !isFocusDragging && showScopedEmpty && (activeFilterName || settledTotal === 0) && (
          <div className="eterx-focus-empty-state eterx-focus-list-empty">
            <span>
              {activeFilterName
                ? (settledTotal > 0 ? `No active chats in ${activeFilterName}` : `No chats in ${activeFilterName} yet`)
                : (FOCUS_GROUPS.find(group => group.id === 'attention')?.empty || 'No chats waiting for you')}
            </span>
            {activeFilterName && (
              <button
                type="button"
                className="eterx-focus-empty-action"
                onClick={() => handleScopeSelect(RECENTS_CHAT_SCOPE)}
              >
                Show all chats
              </button>
            )}
          </div>
        )}
        {(attention.chats.length > 0 || attention.tasks.length > 0) && renderFocusRows(attention)}
        {shelves.map(section => renderFocusShelf(section, section.id === firstBottomShelfId))}
      </FocusScrollArea>
    );
  };

  return (
    <>

      <style suppressHydrationWarning dangerouslySetInnerHTML={{ __html: lightweightSidebarCss }} />
      <motion.aside
        animate={{
          opacity: 1
        }}
        transition={reduceMotion ? { duration: 0 } : { duration: 0.28, ease: [0.2, 0.8, 0.2, 1] }}
        data-focus-mode={focusMode || undefined}
        inert={!isOpen}
        hidden={!isOpen}
        className="eterx-sidebar-shell relative shadow-none flex flex-col shrink-0 z-[100] h-full overflow-hidden [-webkit-app-region:no-drag]"
      >

        <div id="eterx-sidebar-content" className="relative z-10 flex flex-col h-full w-full overflow-hidden">
          {titlebarExternal ? (
            <div aria-hidden="true" className="eterx-sidebar-topbar eterx-mac-sidebar-topbar-spacer shrink-0" />
          ) : (
            <div className="eterx-sidebar-topbar h-[var(--eterx-shell-topbar-height)] px-2.5 tracking-tight flex items-center justify-start [-webkit-app-region:drag]">
              <Tooltip text={isOpen ? "Close sidebar" : "Open sidebar"} side="right">
                <button
                  type="button"
                  onMouseDown={event => event.stopPropagation()}
                  onMouseEnter={() => setToggleHovered(true)}
                  onMouseLeave={() => setToggleHovered(false)}
                  onFocus={() => setToggleHovered(true)}
                  onBlur={() => setToggleHovered(false)}
                  onClick={(e) => { e.stopPropagation(); setIsOpen(!isOpen); }}
                  aria-label={isOpen ? "Close sidebar" : "Open sidebar"}
                  aria-expanded={isOpen}
                  aria-controls="eterx-sidebar-content"
                  className="eterx-sidebar-toggle h-8 w-8 rounded-[8px] bg-transparent transition-colors duration-150 ease-out text-[var(--sidebar-muted-text)] flex items-center justify-center cursor-pointer border border-transparent hover:bg-[var(--sidebar-toggle-hover-bg)] hover:border-transparent hover:text-[var(--sidebar-hover-text)] active:bg-[var(--sidebar-toggle-active-bg)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)] [-webkit-app-region:no-drag]"
                >
                  <SidebarToggleIcon isOpen={isOpen} isHovered={toggleHovered} sizeClass="w-[18px] h-[18px]" />
                </button>
              </Tooltip>
              {isOpen && (
                <span className="eterx-sidebar-brand-text text-[var(--sidebar-text)] font-bold text-[19px] ml-2.5 select-none tracking-[0.01em] [-webkit-app-region:no-drag] leading-none flex items-center h-8 translate-y-[0.5px]">
                  EterX
                </span>
              )}
            </div>
          )}

          <nav aria-label="Chat actions" className={sidebarStyles.quickActions}>
            <button type="button" className={sidebarStyles.newChat}
              aria-label="New chat" aria-current={isNewChatActive ? "page" : undefined}
              onClick={() => { createNewChat(); setActiveView("chat"); }}>
              <SquarePen size={16} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
              {isOpen && <span>New chat</span>}
            </button>
            {isOpen && (
              <>
                <Tooltip text="Focus mode" side="bottom" delay={450}>
                  <button type="button" aria-label="Focus mode" aria-pressed={focusMode}
                    aria-controls="eterx-sidebar-recent-chats" onClick={toggleFocusMode}
                    className={sidebarStyles.iconButton + " " + sidebarStyles.focusToggle}>
                    <ListFilter size={16} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </Tooltip>
                <Tooltip text={`Search all chats · ${getPrimaryModifierLabel()} K`} side="bottom" delay={450} disabled={isSearchOpen}>
                  <button type="button" aria-label="Search all chats" aria-haspopup="dialog"
                    aria-expanded={isSearchOpen} onClick={onSearchClick} className={sidebarStyles.iconButton}>
                    <Search size={15} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </Tooltip>
              </>
            )}
          </nav>

          {/* Expanded chat list */}
          {sidebarMounted ? (
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden pt-1.5">
              {showHistoryToolbar && <div className="relative z-30 mb-1.5 flex min-h-7 items-center justify-between pl-3.5 pr-2">
                {isSelectMode ? (
                  <span className="text-[13px] font-medium text-[var(--sidebar-muted-text)]">{selectedCount} selected</span>
                ) : renderScopePicker()}
                <div className="flex shrink-0 items-center gap-1">
                  {!focusMode && !isSelectMode && organizeSidebar}
                  <AnimatePresence mode="popLayout">
                    {isSelectMode ? (
                      <motion.div
                        key="select-actions"
                        initial={{ opacity: 0, scale: 0.8 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.8 }}
                        className="flex items-center gap-1"
                      >
                        <Tooltip text={allChatsSelected ? "Clear selection" : "Select all chats"} side="right">
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); handleSelectAllToggle(); }}
                            disabled={displayedChats.length === 0}
                            className={`h-7 w-7 inline-flex items-center justify-center rounded-[8px] hover:bg-[var(--sidebar-hover-bg)] disabled:text-[var(--sidebar-muted-text)] disabled:hover:bg-transparent transition-colors ${ allChatsSelected ? 'text-[var(--sidebar-active-text)] bg-[var(--sidebar-active-bg)]' : 'text-[var(--sidebar-muted-text)]' }`}
                          >
                            <Check className="w-[13px] h-[13px]" strokeWidth={2.6} />
                          </button>
                        </Tooltip>
                        <Tooltip text="Delete selected" side="right">
                          <button
                            type="button"
                            aria-label="Delete selected chats"
                            onClick={(e) => { e.stopPropagation(); selectedCount > 0 && setShowDeleteConfirm(true); }}
                            className={`h-7 w-7 inline-flex items-center justify-center rounded-[8px] transition-colors ${ selectedCount > 0 ? 'text-[#EF4444] hover:bg-red-500/10' : 'text-[#555350] cursor-not-allowed' }`}
                          >
                            <Trash2 size={14} strokeWidth={1.8} aria-hidden="true" />
                          </button>
                        </Tooltip>
                        <Tooltip text="Cancel selection" side="right">
                          <button
                            type="button"
                            aria-label="Cancel chat selection"
                            onClick={(e) => { e.stopPropagation(); exitSelectMode(); }}
                            className="h-7 w-7 inline-flex items-center justify-center rounded-[8px] text-[var(--sidebar-muted-text)] hover:bg-[var(--sidebar-hover-bg)] hover:text-[var(--sidebar-hover-text)] transition-colors"
                          >
                            <X className="w-[14px] h-[14px]" strokeWidth={2.5} />
                          </button>
                        </Tooltip>
                      </motion.div>
                    ) : selectChatsButton}
                  </AnimatePresence>
                </div>
              </div>}

              <div
                id="eterx-sidebar-recent-chats"
                role={focusMode ? 'region' : undefined}
                aria-label={focusMode ? 'Focus mode threads' : undefined}
                ref={chatListRef}
                data-sidebar-chat-scroll={focusMode ? undefined : true}
                onKeyDown={desktopFocus ? event => {
                  if (event.key === 'F2' && !event.ctrlKey && !event.metaKey && !event.altKey && !isSelectMode) {
                    const row = (event.target instanceof Element ? event.target.closest<HTMLElement>('[data-sidebar-row="thread"][data-chat-id]') : null);
                    const id = row?.dataset.chatId;
                    const chat = id ? chats.find(item => item.id === id) : undefined;
                    if (chat && focusDetails.get(chat.id)?.group !== 'working') {
                      event.preventDefault();
                      event.stopPropagation();
                      setEditingChatRow(`main:${chat.id}`);
                      setEditTitle(chat.title);
                      return;
                    }
                  }
                  handleSidebarTreeKeyDown(event, chatListRef.current);
                } : undefined}
                onPointerDownCapture={desktopFocus ? event => {
                  if (shiftGuard.current?.shouldSuppressPress(event.target)) {
                    event.preventDefault();
                    event.stopPropagation();
                  } else shiftGuard.current?.recordInput();
                } : undefined}
                onClickCapture={desktopFocus ? event => {
                  if (event.detail && (focusDrag.suppressClick() || sweep.suppressClick() || shiftGuard.current?.shouldSuppressPress(event.target))) {
                    event.preventDefault();
                    event.stopPropagation();
                  }
                } : undefined}
                onContextMenuCapture={desktopFocus ? event => {
                  if (shiftGuard.current?.shouldSuppressPress(event.target)) {
                    event.preventDefault();
                    event.stopPropagation();
                  }
                } : undefined}
                onScroll={!focusMode && isSelectMode ? event => handleChatScroll(event, displayedChats.length) : undefined}
                className={`relative z-10 min-h-0 min-w-0 flex-1 ${focusMode
                  ? 'eterx-sidebar-focus-list overflow-hidden'
                  : 'eterx-sidebar-recents-scroll eterx-scrollbar space-y-0.5 overflow-x-hidden overflow-y-auto overscroll-contain px-2'}`}
                style={{ scrollBehavior: isDragSelecting ? 'auto' : undefined }}
              >
                <ChatHistoryNotice status={historyStatus} onRetry={retryHistory}
                  className="mx-1 my-2 rounded-xl px-3 py-2 text-[var(--sidebar-muted-text)]" />
                {historyStatus === 'ready' && !focusMode && (isSelectMode || !navigation.allChats) && displayedChats.length === 0 && !navigationPreferences.showArchivedChats && (
                  isProjectPending ? (
                    <div role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-[var(--sidebar-muted-text)]">
                      <SidebarLoadingSpinner className="h-4 w-4" /> Switching chat view…
                    </div>
                  ) : (
                    <div className="eterx-sidebar-empty eterx-focus-list-empty px-3 py-2 text-[12.5px] text-[var(--sidebar-muted-text)]">
                      {selectedImportFolder ? 'No chats in this folder yet' : selectedProjectPath ? 'No chats in this project yet' : 'No recent chats'}
                    </div>
                  )
                )}
                {renderChatSections((chat, listId = 'main', folderVariant) => {
                    const rowKey = `${listId}:${chat.id}`;
                    const statusId = `sidebar-chat-status-${rowKey}`;
                    const isActive = activeChatIds.has(chat.id);
                    const focusChat = focusDetails.get(chat.id);
                    const focusWorkspace = focusMode ? getWorkspace(chat) : undefined;
                    const focusCommits = focusChat?.commits ?? [];
                    const branchInfo = focusWorkspace && branches.get(chatWorkspaceKey(focusWorkspace.path));
                    const developmentSummary = developmentSummaries.get(chat.id);
                    const hasUnsentDraft = desktopFocus && desktopPreferences.showUnsentDrafts && !isActive && !!draftChatIds?.has(chat.id);
                    const openLink = (link: DevelopmentLink) => onOpenDevelopmentLink(chat.id, link);
                    const importProvider = chat.importOrigin?.provider === 'claude' ? 'anthropic'
                      : chat.importOrigin?.provider === 'codex' ? 'codex' : undefined;
                    const isWorking = focusMode ? focusChat?.status === 'working' : runningChats?.has(chat.id) ?? false;
                    const hasUnread = !isWorking && (!focusMode || !isActive) && (unreadChats?.has(chat.id) ?? false);
                    const isMenuOpen = menuState?.rowKey === rowKey;
                    const isSelected = selectedChatIds.has(chat.id);
                    const isArchived = navigationPreferences.archivedChats.has(chat.id);
                    const isPinned = navigationPreferences.pinnedChats.has(chat.id);
                    const activityAt = focusChat?.settledAt ?? chat.updatedAt;
                    const timeLabel = formatChatUpdatedAt(activityAt, now);
                    const updatedTime = timeLabel && new Date(activityAt).toLocaleString();
                    const focusStatus = focusChat?.status === 'stopped' || (focusChat?.status === 'done' && !hasUnread)
                      ? undefined : focusChat?.status;
                    const task = focusChat?.task;
                    const variant: FocusRowVariant = folderVariant ?? (desktopFocus && desktopPreferences.slimShelvesEnabled &&
                      (focusChat?.group === 'snoozed' || focusChat?.group === 'settled') ? 'slim' : 'card');
                    const recede = desktopFocus && !!focusChat && shouldRecedeSidebarRow({
                      group: focusChat.group, hasUnread, isActive, isSelected,
                      needsAttention: ['input', 'approval', 'failed', 'limited', 'pending'].includes(focusChat.status ?? ''),
                      isWoke: !!focusChat.wokeAt,
                    });
                    const canSettle = focusChat && (focusChat.group !== 'snoozed' || !desktopFocus)
                      && !focusChat.isLiveRun && canSettleFocusItem(focusChat.status);
                    const canSnooze = desktopFocus && !!focusChat && !focusChat.runWakeAt && canSnoozeChat({
                      hasPendingInput: focusChat.status === 'input',
                      hasPendingApproval: focusChat.status === 'approval',
                      queuedTurnAt: focusChat.queuedTurnAt,
                      now: focusClock,
                    });
                    const sweepAction = desktopFocus && focusChat && !isSelectMode
                      ? canSettle ? focusChat.group === 'settled' ? 'unsettle' : 'settle'
                        : focusChat.group === 'snoozed' && !focusChat.runWakeAt ? 'unsnooze' : undefined
                      : undefined;
                    const rowActionIds = resolveFocusActionIds(chat.id);
                    const focusActions = focusChat && !isSelectMode && (desktopFocus || canSettle) ? (
                      <FocusRowActions
                        title={rowActionIds.length > 1 ? `${rowActionIds.length} selected chats` : chat.title}
                        settled={focusChat.group === 'settled'}
                        snoozed={desktopFocus && focusChat.group === 'snoozed'}
                        compact={desktopFocus && (variant !== 'card' || desktopPreferences.compactRows || sidebarWidth < 212)}
                        canSnooze={canSnooze}
                        snoozePresets={desktopFocus ? desktopPreferences.snoozePresets : undefined}
                        onSnooze={canSnooze ? wakeAt => {
                          triage.change(rowActionIds, 'snooze', wakeAt);
                          if (rowActionIds.length > 1) setFocusSelectedIds(new Set());
                        } : undefined}
                        onOpenCustomSnooze={canSnooze ? () => showCustomSnooze(rowActionIds) : undefined}
                        onUnsnooze={desktopFocus && focusChat.group === 'snoozed' ? () => {
                          void wakeFocusChats(rowActionIds);
                          if (rowActionIds.length > 1) setFocusSelectedIds(new Set());
                        } : undefined}
                        onActionSweepStart={sweepAction ? event => sweep.start(event, chat.id, sweepAction) : undefined}
                        onSettle={canSettle ? async () => {
                          const settled = focusChat.group !== 'settled';
                          if (desktopFocus) {
                            triage.change(rowActionIds, settled ? 'settle' : 'unsettle');
                            if (rowActionIds.length > 1) setFocusSelectedIds(new Set());
                          } else {
                            if (task) await updateScheduledTaskFocus(task.id, { action: settled ? 'settle' : 'restore' });
                            onSetChatSettled(chat.id, settled);
                          }
                        } : undefined}
                      />
                    ) : undefined;
                    const questionKey = getAskUserResponseKey(focusChat?.question);
                    const focusInput = questionKey && !isSelectMode ? (
                      <FocusQuestionButton
                        title={chat.title}
                        expanded={focusedQuestion?.chatId === chat.id && focusedQuestion.responseKey === questionKey}
                        onOpen={trigger => onOpenFocusQuestion({ chatId: chat.id, responseKey: questionKey }, trigger)}
                      />
                    ) : undefined;
                    const chatTitle = editingChatRow === rowKey && !isWorking ? (
                      <SidebarChatTitleInput
                        initialTitle={chat.title}
                        value={editTitle}
                        onChange={setEditTitle}
                        onFinish={(nextTitle, restoreFocus) => {
                          if (nextTitle) renameChat(chat.id, nextTitle);
                          setEditingChatRow(null);
                          if (restoreFocus) {
                            window.requestAnimationFrame(() => {
                              const rowEl = Array.from(chatListRef.current?.querySelectorAll<HTMLElement>('[data-row-key]') ?? [])
                                .find(element => element.dataset.rowKey === rowKey);
                              rowEl?.focus({ preventScroll: true });
                            });
                          }
                        }}
                        className={focusMode ? 'eterx-sidebar-focus-title-input'
                          : 'min-w-0 flex-1 border-0 bg-transparent p-0 text-current outline-offset-2'}
                      />
                    ) : focusMode ? (
                      <FocusRowTitle title={chat.title} wrapTwoLines={desktopFocus && (variant === 'folder-multiline' || variant === 'card' && desktopPreferences.titleWrapTwoLines)} />
                    ) : (
                      <span data-sidebar-chat-title="" className={sidebarStyles.chatTitle} title={chat.title}>{chat.title}</span>
                    );
                    const chatOptionsButton = (
                      <button
                        type="button"
                        aria-label="Chat options"
                        aria-haspopup="menu"
                        aria-expanded={isMenuOpen}
                        ref={(element) => {
                          if (element) chatMenuButtonRefs.current[rowKey] = element;
                          else delete chatMenuButtonRefs.current[rowKey];
                        }}
                        className={focusMode ? 'eterx-sidebar-focus-options'
                          : sidebarStyles.iconButton}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isMenuOpen) {
                            setMenuState(null);
                          } else {
                            const rect = e.currentTarget.getBoundingClientRect();
                            setMenuState({ id: chat.id, rowKey, x: rect.right, y: rect.bottom, anchoredToButton: true });
                          }
                        }}
                      >
                        <MoreHorizontal size={16} aria-hidden="true" />
                      </button>
                    );

                    const isFocusMultiSelected = desktopFocus && !isSelectMode && focusSelectedIds.has(chat.id);
                    const isDraggedLead = desktopFocus && focusDrag.ui?.activeId === chat.id;
                    const isDraggedSecondary = desktopFocus && Boolean(focusDrag.ui && focusDrag.ui.activeId !== chat.id && focusDrag.ui.dragIds.includes(chat.id));
                    const rowDropPosition = desktopFocus && focusFileDropId === chat.id ? 'inside' : undefined;
                    const row = (
                      <div
                        key={chat.id}
                        role="button"
                        tabIndex={0}
                        aria-label={`Open chat ${ chat.title }${ focusChat?.status ? ', ' + focusChat.status : isWorking ? ', working' : hasUnread ? ', unread agent update' : '' }`}
                        aria-describedby={!focusMode && !isSelectMode ? statusId : undefined}
                        aria-pressed={isSelectMode ? isSelected : undefined}
                        onPointerDown={(e) => {
                          if (isSelectMode) {
                            e.preventDefault();
                            try { e.currentTarget.setPointerCapture(e.pointerId); } catch { }
                            dragPointerXRef.current = e.clientX;
                            dragPointerYRef.current = e.clientY;
                            lastDragTouchedChatRef.current = chat.id;
                            setIsDragSelecting(true);
                            const willSelect = !selectedChatIdsRef.current.has(chat.id);
                            dragSelectStateRef.current = willSelect;
                            setDragSelectState(willSelect);
                            applyChatSelection(chat.id, willSelect);
                            return;
                          }
                          if (desktopFocus && editingChatRow !== rowKey) {
                            focusDrag.start(e, chat.id, focusChat?.group);
                          }
                        }}
                        onDragOver={desktopFocus && !isSelectMode ? event => {
                          if (!event.dataTransfer.types.includes('Files')) return;
                          event.preventDefault();
                          event.dataTransfer.dropEffect = 'copy';
                          setFocusFileDropId(current => (current === chat.id ? current : chat.id));
                        } : undefined}
                        onDragLeave={desktopFocus ? event => {
                          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                            setFocusFileDropId(current => (current === chat.id ? null : current));
                          }
                        } : undefined}
                        onDrop={desktopFocus && !isSelectMode ? event => {
                          setFocusFileDropId(null);
                          if (!event.dataTransfer.types.includes('Files')) return;
                          const files = collectTransferFiles(event.dataTransfer);
                          if (files.length > 0) {
                            event.preventDefault();
                            event.stopPropagation();
                            queueSidebarDroppedFiles(chat.id, files);
                            openChatFromSidebar(chat.id);
                            setFocusLiveAnnouncement(`Attached ${files.length} ${files.length === 1 ? 'file' : 'files'} to ${chat.title}`);
                          }
                        } : undefined}
                        onContextMenu={(e) => {
                          if (!e.currentTarget.contains(e.target as Node)) return;
                          if (isSelectMode) {
                            e.preventDefault();
                            return;
                          }
                          e.preventDefault();
                          e.stopPropagation();
                          setMenuState({ id: chat.id, rowKey, x: e.clientX, y: e.clientY });
                        }}
                        onDoubleClick={desktopFocus && !isSelectMode ? event => {
                          if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || isWorking) return;
                          if (event.target instanceof Element && event.target.closest('button, a, input, [role="button"]')) return;
                          event.preventDefault();
                          event.stopPropagation();
                          setEditingChatRow(rowKey);
                          setEditTitle(chat.title);
                        } : undefined}
                        data-chat-id={chat.id}
                        data-row-key={rowKey}
                        data-sidebar-row={desktopFocus ? 'thread' : undefined}
                        data-sidebar-tree-item={desktopFocus ? 'true' : undefined}
                        data-sweep-action={sweepAction}
                        data-swept={sweep.swept.has(chat.id) || undefined}
                        data-recede-working={desktopFocus && recede && focusStatus === 'working' ? 'true' : undefined}
                        data-has-draft={desktopFocus && hasUnsentDraft ? 'true' : undefined}
                        data-multi-selected={isFocusMultiSelected ? 'true' : undefined}
                        data-dragging={isDraggedLead ? 'true' : undefined}
                        data-drag-secondary={isDraggedSecondary ? 'true' : undefined}
                        data-drop-position={rowDropPosition}
                        data-focus-status={focusStatus}
                        data-title-pending={desktopFocus && isWorking && chat.titleState === 'temporary' || undefined}
                        data-focus-unread={focusMode && hasUnread ? 'true' : undefined}
                        data-menu-open={isMenuOpen ? 'true' : undefined}
                        aria-current={isActive && !isSelectMode ? 'page' : undefined}
                        onClick={(event) => {
                          // Portaled row actions must not activate the conversation.
                          if (!isSelectMode && event.currentTarget.contains(event.target as Node)) {
                            if (desktopFocus) {
                              const toggleKey = getClientPlatform() === 'macos' ? event.metaKey : event.ctrlKey;
                              if (event.shiftKey || toggleKey) {
                                event.preventDefault();
                                const next = resolveFocusMultiSelect({
                                  orderedIds: displayedChats.map(item => item.id),
                                  selectedIds: focusSelectedIds,
                                  anchorId: focusSelectionAnchorRef.current,
                                  clickedId: chat.id,
                                  shiftKey: event.shiftKey,
                                  toggleKey,
                                });
                                setFocusSelectedIds(next.selectedIds);
                                focusSelectionAnchorRef.current = next.anchorId;
                                return;
                              }
                              if (focusSelectedIds.size > 0) setFocusSelectedIds(new Set());
                              focusSelectionAnchorRef.current = chat.id;
                            }
                            openChatFromSidebar(chat.id);
                          }
                        }}
                        onKeyDown={(event) => {
                          if (event.target !== event.currentTarget) return;
                          if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) && !isSelectMode) {
                            event.preventDefault();
                            const triggerButton = chatMenuButtonRefs.current[rowKey];
                            if (triggerButton) {
                              triggerButton.click();
                            } else {
                              const rect = event.currentTarget.getBoundingClientRect();
                              setMenuState({ id: chat.id, rowKey, x: rect.left + Math.min(rect.width - 24, 180), y: rect.top + Math.min(rect.height, 28) });
                            }
                            return;
                          }
                          if (event.key !== 'Enter' && event.key !== ' ') return;
                          event.preventDefault();
                          if (isSelectMode) {
                            applyChatSelection(chat.id, !isSelected);
                            return;
                          }
                          openChatFromSidebar(chat.id);
                        }}
                        className={focusMode
                          ? `eterx-sidebar-focus-row ${variant !== 'card' ? 'eterx-sidebar-focus-row-slim' : ''} ${isSelectMode ? 'select-none touch-none' : ''}`
                          : sidebarStyles.chatRow + (isSelectMode ? ' select-none touch-none' : '')}
                      >
                        {isSelectMode && (
                          <span
                            className={`eterx-sidebar-select-check mr-2 flex h-[17px] w-[17px] shrink-0 items-center justify-center rounded-[5px] border text-transparent transition-colors duration-150 ${ isSelected ? 'text-[#181714]' : '' }`}
                            aria-hidden="true"
                          >
                            {isSelected && <Check className="h-[11px] w-[11px]" strokeWidth={3} />}
                          </span>
                        )}

                        {focusWorkspace ? (
                          <FocusRowContent
                            rowId={'chat:' + chat.id}
                            titleLabel={chat.title}
                            layout={desktopFocus ? desktopPreferences : undefined}
                            variant={variant}
                            recede={recede}
                            pinned={desktopFocus && isPinned}
                            onUnpin={desktopFocus && !isArchived ? () => toggleFocusPin(rowActionIds) : undefined}
                            workspace={focusWorkspace}
                            status={focusStatus}
                            age={timeLabel}
                            date={updatedTime}
                            now={focusClock}
                            nextRunAt={desktopFocus ? focusChat?.nextRunAt : undefined}
                            title={chatTitle}
                            deviceName={focusDevice.name}
                            deviceKind={focusDevice.kind}
                            startedAt={focusChat?.startedAt}
                            actions={focusActions}
                            input={focusInput}
                            onDismissWoke={desktopFocus && focusChat?.wokeAt ? () => triage.dismissWoke(chat.id, focusChat.wokeAt!) : undefined}
                            model={focusChat?.model}
                            providerHistory={focusChat?.providerHistory}
                            branchInfo={branchInfo}
                            worktree={chat.runLocation === 'worktree'}
                            developmentSummary={!isSelectMode ? developmentSummary : undefined}
                            runningSubagents={focusChat?.runningSubagents}
                            terminalCount={terminalCounts.get(chat.id)}
                            hasUnsentDraft={hasUnsentDraft}
                            jumpHint={desktopFocus && jumpHintsVisible && !isSelectMode ? jumpHintByChatId.get(chat.id) : undefined}
                            onOpenTerminal={!isSelectMode && desktopFocus ? () => onOpenChatTerminal(chat.id) : undefined}
                            onOpenDevelopmentLink={!isSelectMode && desktopFocus ? openLink : undefined}
                            fallback={importProvider}
                            commits={!isSelectMode ? focusCommits : undefined}
                            isDragging={isDraggedLead}
                            dragCount={isDraggedLead ? focusDrag.ui?.dragIds.length : 1}
                            dropVerb={isDraggedLead ? focusDrag.ui?.dropVerb : null}
                            dragTargetGroup={isDraggedLead ? (focusDrag.ui?.target?.group ?? null) : null}
                          />
                        ) : (
                          <>
                            <div className={sidebarStyles.chatContent}>
                              <div className={sidebarStyles.chatTitleWrap}>{chatTitle}</div>
                              {!isSelectMode && editingChatRow !== rowKey && (
                                <div className={sidebarStyles.chatMeta}>
                                  {chat.importOrigin && <ImportOriginMark origin={chat.importOrigin} folder={chat.importFolder} />}
                                  <SidebarChatQuestion chatId={chat.id} statusId={statusId} title={chat.title}
                                    ledger={liveChatLedger} focusedQuestion={focusedQuestion} onOpenQuestion={onOpenFocusQuestion} />
                                  <span className={sidebarStyles.chatStatus} aria-hidden="true">
                                    {isWorking ? <SidebarLoadingSpinner className="size-4" />
                                      : hasUnread ? <span className="eterx-sidebar-unread-dot" />
                                      : isPinned ? <Pin size={12} strokeWidth={1.75} /> : null}
                                  </span>
                                </div>
                              )}
                            </div>
                            {!isSelectMode && editingChatRow !== rowKey && (
                              <div className={sidebarStyles.chatActions}>
                                {!isArchived && (
                                  <button type="button" className={sidebarStyles.iconButton} aria-pressed={isPinned}
                                    aria-label={isPinned ? "Unpin chat" : "Pin chat"} title={isPinned ? "Unpin chat" : "Pin chat"}
                                    onClick={event => {
                                      event.stopPropagation();
                                      setSidebarEntries("pinned-chat", [chat.id], isPinned ? null : "1");
                                    }}>
                                    {isPinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
                                  </button>
                                )}
                                {chatOptionsButton}
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    );
                    return focusWorkspace ? (
                      <FocusChatHover
                        key={chat.id}
                        desktop={desktopFocus}
                        disabled={!isOpen || isSelectMode || Boolean(menuState) || scopeMenuOpen || editingChatRow === rowKey || Boolean(focusDrag.ui)}
                        workspacePath={focusWorkspace.path}
                        workspaceSignalsEnabled={isOpen && desktopPreferences.rowPlacement.branch !== 'hidden'}
                        onIntentPrefetch={desktopFocus ? () => { void onPrefetchChat(chat.id); } : undefined}
                        commits={focusCommits}
                        preview={
                          <FocusChatPreview
                            title={chat.title}
                            workspace={focusWorkspace}
                            deviceName={focusDevice.name}
                            deviceKind={focusDevice.kind}
                            status={focusChat?.status}
                            settled={focusChat?.group === 'settled'}
                            date={updatedTime}
                            model={focusChat?.model}
                            providerHistory={focusChat?.providerHistory}
                            branchInfo={branchInfo}
                            worktree={chat.runLocation === 'worktree'}
                            terminalCount={terminalCounts.get(chat.id)}
                            developmentSummary={developmentSummary}
                            hasUnsentDraft={hasUnsentDraft}
                            onOpenDevelopmentLink={desktopFocus ? openLink : undefined}
                            fallback={importProvider}
                            commits={focusCommits}
                            task={task}
                            nextRunAt={focusChat?.nextRunAt}
                          />
                        }
                      >
                        {row}
                      </FocusChatHover>
                    ) : row;
                })}
              </div>
              {desktop && (triage.notice || triage.error) && (
                <div className="eterx-focus-undo-notice">
                  <span role={triage.error ? 'alert' : 'status'}>{triage.error || triage.notice?.label}</span>
                  {triage.error ? <button type="button" onClick={() => triage.setError('')}>Dismiss</button>
                    : <button type="button" onClick={() => void triage.undo()}>Undo</button>}
                </div>
              )}
              {desktopFocus && (
                <div className="sr-only" aria-live="polite" aria-atomic="true">{focusLiveAnnouncement}</div>
              )}
            </div>
          ) : (
            <div className="flex-1" />
          )}

          {/* Bottom Profile Area */}
          {sidebarMounted ? (
            <div className="eterx-sidebar-profile eterx-sidebar-settings-footer relative z-10 shrink-0 px-2 py-1.5">
              <Tooltip text="Open settings" side="right">
                <button
                  type="button"
                  onPointerEnter={() => preloadAppPanel('settings')}
                  onFocus={() => preloadAppPanel('settings')}
                  onClick={onSettingsClick}
                  disabled={!onSettingsClick}
                  aria-label="Open settings"
                className="eterx-sidebar-profile-card eterx-sidebar-settings-button eterx-sidebar-settings-trigger flex h-[38px] w-full cursor-pointer items-center gap-2.5 rounded-[8px] border border-transparent px-2 text-left text-[var(--sidebar-text)] transition-colors duration-150 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)] group"
                >
                  <span className="eterx-sidebar-profile-action flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] border border-transparent text-current transition-colors">
                    <Settings size={15} strokeWidth={1.8} aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-current transition-colors">
                    Settings
                  </span>
                </button>
              </Tooltip>
            </div>
          ) : (
            <div className="eterx-sidebar-profile relative z-10 px-2 py-2 border-t border-transparent bg-transparent flex flex-col items-center">
              <Tooltip text="Settings" side="right">
                <button
                  type="button"
                  onPointerEnter={() => preloadAppPanel('settings')}
                  onFocus={() => preloadAppPanel('settings')}
                  onClick={onSettingsClick}
                  aria-label="Open settings"
                  disabled={!onSettingsClick}
                  className="eterx-sidebar-profile-icon-button eterx-sidebar-settings-trigger w-[38px] h-[38px] flex items-center justify-center rounded-[12px] text-[var(--sidebar-muted-text)] border border-transparent hover:bg-[var(--sidebar-hover-bg)] hover:text-[var(--sidebar-hover-text)] transition-colors duration-150 group"
                >
                  <Settings size={18} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
          )}
        </div>
      </motion.aside>
        {isOpen && !isMobile && (
          <div
            className={`eterx-sidebar-resize-handle ${ isResizingSidebar ? 'eterx-sidebar-resize-handle-active' : '' }`}
          >
            <div
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="Resize sidebar"
              aria-valuemin={getSidebarViewportMin(viewportWidth)}
              aria-valuemax={getSidebarViewportMax(viewportWidth)}
              aria-valuenow={sidebarWidth}
              onPointerDown={handleSidebarResizePointerDown}
              onKeyDown={handleSidebarResizeKeyDown}
              onDoubleClick={desktop ? resetSidebarWidth : undefined}
              className="eterx-sidebar-resize-target"
            />
          </div>
        )}
      {desktop && !isOpen && <SidebarRestoreEdge onOpen={() => setIsOpen(true)} />}
      {desktopFocus && customSnooze && (
        <CustomSnoozeDialog
          key={customSnooze.ids.join(',')}
          open={isOpen}
          title={customSnooze.title}
          onClose={closeCustomSnooze}
          onSubmit={wakeAt => {
            triage.change(customSnooze.ids, 'snooze', wakeAt);
            if (customSnooze.ids.length > 1) setFocusSelectedIds(new Set());
          }}
        />
      )}

      {navigationEdit && <SidebarNavigationDialog edit={navigationEdit} onClose={() => setNavigationEdit(null)} />}
      {projectDialogTrigger && <SidebarProjectDialog trigger={projectDialogTrigger} onCreate={registerProject}
        onClose={() => setProjectDialogTrigger(null)} />}
      {menuState && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-[999999]"
          onClick={(e) => { e.stopPropagation(); setMenuState(null); }}
          onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setMenuState(null); }}
        >
          <AnimatePresence>
            <motion.div
              ref={chatMenuRef}
              initial={reduceMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: reduceMotion ? 0 : 0.12, ease: 'easeOut' }}
              role="menu"
              tabIndex={-1}
              inert={chatSubmenuStacked}
              aria-label={isBatchMenu
                ? `${menuBatchIds.length} selected chats`
                : `Chat options for ${menuChat?.title || 'conversation'}`}
              aria-busy={chatActionPending}
              aria-orientation="vertical"
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  if (chatSubmenu) returnToChatActions();
                  else {
                    setMenuState(null);
                    restoreChatMenuFocus(menuState.rowKey);
                  }
                  return;
                }
                if (event.key === 'Tab') {
                  closeChatMenuFromTab(menuState.rowKey);
                  return;
                }
                handleMenuKeyboardNavigation(event);
              }}
              onClick={(e) => e.stopPropagation()}
              onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
              style={{
                position: 'fixed',
                left: chatMenuPosition?.rowKey === menuState.rowKey ? chatMenuPosition.left : menuState.x,
                top: chatMenuPosition?.rowKey === menuState.rowKey ? chatMenuPosition.top : menuState.y,
                visibility: chatMenuPosition?.rowKey === menuState.rowKey && !chatSubmenuStacked ? 'visible' : 'hidden',
              }}
              data-sidebar-menu=""
              className={sidebarStyles.menu + " flex flex-col"}
            >
              {chatActionError?.id === menuState.id && <div role="alert" className="mb-1 rounded-lg bg-[var(--eterx-menu-hover)] px-2.5 py-2 text-xs leading-relaxed text-[var(--sidebar-text)]">
                <p>{chatActionError.message}</p>
                {(chatActionError.kind === 'copy' || chatActionError.kind === 'window') && (
                  <button type="button" role="menuitem" disabled={chatActionPending}
                    onClick={(event) => { event.stopPropagation(); void runChatAction(chatActionError.kind === 'copy' ? copyChat : openChatWindow, menuState.id, chatActionError.kind); }}
                    className="mt-1.5 inline-flex items-center gap-1.5 px-1.5 py-1 text-[var(--foreground)] hover:underline">
                    <RefreshCw className="h-3 w-3" aria-hidden="true" /> Try again
                  </button>
                )}
              </div>}
              {isBatchMenu ? (
                <>
                  <div className="px-2.5 py-1 text-[11px] font-medium text-[var(--sidebar-muted-text)]">
                    {menuBatchIds.length} chats selected
                  </div>
                  {(() => {
                    const settleable = menuBatchIds.filter(id => {
                      const d = focusDetails.get(id);
                      return d && !d.isLiveRun && d.group !== 'settled' && canSettleFocusItem(d.status);
                    });
                    const restorable = menuBatchIds.filter(id => focusDetails.get(id)?.group === 'settled');
                    const wakeable = menuBatchIds.filter(id => focusDetails.get(id)?.group === 'snoozed' && !focusDetails.get(id)?.runWakeAt);
                    const allPinned = menuBatchIds.every(id => navigationPreferences.pinnedChats.has(id));
                    const archivable = menuBatchIds.filter(id => !runningChats?.has(id));
                    return (
                      <>
                        {settleable.length > 0 && (
                          <button type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                            onClick={() => {
                              triage.change(settleable, 'settle');
                              setFocusSelectedIds(new Set());
                              setMenuState(null);
                            }}>
                            <CircleCheck strokeWidth={1.75} aria-hidden="true" /> Settle {settleable.length} chats
                          </button>
                        )}
                        {restorable.length > 0 && (
                          <button type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                            onClick={() => {
                              triage.change(restorable, 'unsettle');
                              setFocusSelectedIds(new Set());
                              setMenuState(null);
                            }}>
                            <RotateCcw strokeWidth={1.75} aria-hidden="true" /> Move {restorable.length} to Attention Needed
                          </button>
                        )}
                        {menuBatchSnoozableIds.length > 0 && renderSubmenuTrigger(
                          'snooze',
                          `Snooze ${menuBatchSnoozableIds.length} chats`,
                          <Clock3 strokeWidth={1.75} aria-hidden="true" />,
                        )}
                        {wakeable.length > 0 && (
                          <button type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                            onClick={() => {
                              void wakeFocusChats(wakeable);
                              setFocusSelectedIds(new Set());
                              setMenuState(null);
                            }}>
                            <Play strokeWidth={1.75} aria-hidden="true" /> Wake {wakeable.length} chats
                          </button>
                        )}
                        <button type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                          onClick={() => {
                            toggleFocusPin(menuBatchIds);
                            setFocusSelectedIds(new Set());
                            setMenuState(null);
                          }}>
                          {allPinned ? <PinOff strokeWidth={1.75} aria-hidden="true" /> : <Pin strokeWidth={1.75} aria-hidden="true" />}
                          {allPinned ? `Unpin ${menuBatchIds.length} chats` : `Pin ${menuBatchIds.length} chats`}
                        </button>
                        {archivable.length > 0 && (
                          <button type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                            onClick={() => {
                              setSidebarEntries('archived-chat', archivable, '1');
                              advanceAfterTriage(new Set(archivable));
                              showSidebarUndoNotice({
                                label: `Archived ${archivable.length} chats`,
                                undo: () => setSidebarEntries('archived-chat', archivable, null),
                              });
                              setFocusSelectedIds(new Set());
                              setMenuState(null);
                            }}>
                            <Archive strokeWidth={1.75} aria-hidden="true" /> Archive {archivable.length} chats
                          </button>
                        )}
                        <div role="separator" className="eterx-sidebar-action-divider" />
                        <button type="button" role="menuitem" className="eterx-sidebar-action-item eterx-sidebar-menu-danger" disabled={chatActionPending}
                          onClick={() => {
                            setMenuState(null);
                            if (desktopPreferences.confirmDelete) {
                              commitSelectedChatIds(new Set(menuBatchIds));
                              setShowDeleteConfirm(true);
                            } else {
                              if (deleteChats) deleteChats(menuBatchIds);
                              else menuBatchIds.forEach(id => deleteChat(id));
                              setFocusSelectedIds(new Set());
                            }
                          }}>
                          <Trash2 strokeWidth={1.75} aria-hidden="true" /> Delete {menuBatchIds.length} chats
                        </button>
                        <button type="button" role="menuitem" className="eterx-sidebar-action-item"
                          onClick={() => { setFocusSelectedIds(new Set()); setMenuState(null); }}>
                          <X strokeWidth={1.75} aria-hidden="true" /> Clear selection
                        </button>
                      </>
                    );
                  })()}
                </>
              ) : (
                <>
              {menuRunId && (
                <>
                  {renderSubmenuTrigger(
                    'run-snooze',
                    desktopFocus
                      ? menuRun?.threadSnooze ? 'Change run pause' : 'Pause agent run'
                      : menuRun?.threadSnooze ? 'Change snooze' : 'Snooze thread',
                    <Clock3 strokeWidth={1.75} aria-hidden="true" />,
                  )}
                  {menuRun?.threadSnooze && (
                    <button type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                      onClick={() => void runChatAction(id => setThreadSnooze(id, menuRunId, null), menuState.id, 'resume')}>
                      {pendingChatAction?.id === menuState.id && pendingChatAction.kind === 'resume' ? (
                        <><SidebarLoadingSpinner className="h-4 w-4" /> <span role="status">Resuming…</span></>
                      ) : <><Play strokeWidth={1.75} aria-hidden="true" /> Resume now</>}
                    </button>
                  )}
                  <div role="separator" className="eterx-sidebar-action-divider" />
                </>
              )}
              <button type="button" role="menuitem" disabled={chatActionPending}
                onClick={(event) => { event.stopPropagation(); void runChatAction(copyChat, menuState.id, 'copy'); }}
                className="eterx-sidebar-action-item">
                {pendingChatAction?.id === menuState.id && pendingChatAction.kind === 'copy' ? <>
                  <SidebarLoadingSpinner className="h-4 w-4" />
                  <span aria-live="polite">Copying…</span>
                </> : <><Copy strokeWidth={1.75} aria-hidden="true" /> Copy Chat</>}
              </button>
              {menuFocusChat?.task && (
                <button type="button" role="menuitem" onClick={event => {
                  event.stopPropagation();
                  onOpenFocusTask(menuFocusChat.task!);
                  setMenuState(null);
                }} className="eterx-sidebar-action-item">
                  <AlarmClockCheck strokeWidth={1.75} aria-hidden="true" /> View scheduled task
                </button>
              )}
              {focusMode && (
                <button type="button" role="menuitem" onClick={event => {
                  event.stopPropagation();
                  setMenuState(null);
                  onScheduleInChat(menuState.id);
                }} className="eterx-sidebar-action-item">
                  <AlarmClockCheck strokeWidth={1.75} aria-hidden="true" /> Schedule task…
                </button>
              )}
              {desktopFocus && menuFocusChat && !menuFocusChat.runWakeAt && canSnoozeChat({
                hasPendingInput: menuFocusChat.status === 'input',
                hasPendingApproval: menuFocusChat.status === 'approval',
                queuedTurnAt: menuFocusChat.queuedTurnAt,
                now: focusClock,
              }) && renderSubmenuTrigger(
                'snooze',
                menuFocusChat.group === 'snoozed' ? 'Change snooze' : 'Snooze',
                <Clock3 strokeWidth={1.75} aria-hidden="true" />,
              )}
              {desktopFocus && menuFocusChat?.group === 'snoozed' && !menuFocusChat.runWakeAt && (
                <button type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                  onClick={() => void runChatAction(id => wakeFocusChats([id]), menuState.id, 'triage')}>
                  <AlarmClockOff strokeWidth={1.75} aria-hidden="true" /> Wake now
                </button>
              )}
              {menuFocusChat && !menuFocusChat.isLiveRun &&
                (menuFocusChat.group !== 'snoozed' || !desktopFocus) && canSettleFocusItem(menuFocusChat.status) && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={chatActionPending}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (desktopFocus) {
                      void runChatAction(async id => triage.change([id], menuFocusChat.group === 'settled' ? 'unsettle' : 'settle'), menuState.id, 'triage');
                      return;
                    }
                    onSetChatSettled(menuState.id, menuFocusChat.group !== 'settled');
                    setMenuState(null);
                    window.requestAnimationFrame(() => {
                      const shelf = focusGroupButtons.current.settled;
                      (shelf ?? scopeMenuTriggerRef.current)?.focus({ preventScroll: true });
                    });
                  }}
                  className="eterx-sidebar-action-item"
                >
                  {menuFocusChat.group === 'settled' ? (
                    <><RotateCcw strokeWidth={1.75} aria-hidden="true" /> Un-settle chat</>
                  ) : (
                    <><CircleCheck strokeWidth={1.75} aria-hidden="true" /> Settle chat</>
                  )}
                </button>
              )}
              {desktopFocus && (menuChat?.workspacePath || menuChat?.importFolder) && (() => {
                const targetScope: ChatScope = menuChat.workspacePath
                  ? { kind: 'project', path: menuChat.workspacePath }
                  : { kind: 'folder', name: menuChat.importFolder! };
                const alreadyFiltered = menuChat.workspacePath
                  ? chatWorkspaceKey(selectedProjectPath) === chatWorkspaceKey(menuChat.workspacePath)
                  : selectedImportFolder === menuChat.importFolder;
                const filterName = menuChat.workspacePath
                  ? (navigationPreferences.projectNames.get(chatWorkspaceKey(menuChat.workspacePath)) || chatWorkspaceName(menuChat.workspacePath))
                  : menuChat.importFolder!;
                return (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={chatActionPending}
                    className="eterx-sidebar-action-item"
                    onClick={() => {
                      handleScopeSelect(alreadyFiltered ? RECENTS_CHAT_SCOPE : targetScope);
                      setMenuState(null);
                    }}
                  >
                    <Filter strokeWidth={1.75} aria-hidden="true" />
                    <span className="truncate">{alreadyFiltered ? 'Show all chats' : `Filter by ${filterName}`}</span>
                  </button>
                );
              })()}
              {desktopFocus && menuChat?.workspacePath && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={chatActionPending}
                  onClick={event => {
                    event.stopPropagation();
                    void runChatAction(() => copyPlainText(menuChat.workspacePath!), menuState.id, 'copy');
                  }}
                  className="eterx-sidebar-action-item"
                >
                  <FolderOpen strokeWidth={1.75} aria-hidden="true" /> Copy project path
                </button>
              )}
              {desktopFocus && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={chatActionPending}
                  onClick={event => {
                    event.stopPropagation();
                    void runChatAction(() => copyPlainText(menuState.id), menuState.id, 'copy');
                  }}
                  className="eterx-sidebar-action-item"
                >
                  <Hash strokeWidth={1.75} aria-hidden="true" /> Copy chat ID
                </button>
              )}
              <button type="button" role="menuitem" disabled={chatActionPending}
                onClick={(event) => { event.stopPropagation(); void runChatAction(openChatWindow, menuState.id, 'window'); }}
                className="eterx-sidebar-action-item">
                {pendingChatAction?.id === menuState.id && pendingChatAction.kind === 'window' ? <>
                  <SidebarLoadingSpinner className="h-4 w-4" />
                  <span aria-live="polite">Opening…</span>
                </> : <><ExternalLink strokeWidth={1.75} aria-hidden="true" /> Open in New Window</>}
              </button>
              <div role="separator" className="eterx-sidebar-action-divider" />
              {(!focusMode || desktopFocus) && !menuChatArchived && (
                <button type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                  onClick={() => {
                    if (desktop) toggleFocusPin(menuState.id);
                    else setSidebarEntries('pinned-chat', [menuState.id], menuChatPinned ? null : '1');
                    setMenuState(null);
                    restoreChatMenuFocus(menuState.rowKey);
                  }}>
                  {menuChatPinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
                  {menuChatPinned ? 'Unpin chat' : 'Pin chat'}
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                disabled={chatActionPending || menuFocusChat?.group === 'working' || runningChats?.has(menuState.id)}
                onClick={(e) => {
                  e.stopPropagation();
                  setEditingChatRow(menuState.rowKey);
                  setEditTitle(menuChat?.title || '');
                  setMenuState(null);
                }}
                className="eterx-sidebar-action-item"
              >
                <PencilLine strokeWidth={1.75} aria-hidden="true" /> Rename
              </button>
              {renderSubmenuTrigger('project', 'Move to project', <FolderClosed strokeWidth={1.75} aria-hidden="true" />)}
              {!focusMode && !menuChatArchived && renderSubmenuTrigger('section', 'Section', <LayoutList strokeWidth={1.75} aria-hidden="true" />)}

              {(!focusMode || desktopFocus) && (
                <button type="button" role="menuitem" className="eterx-sidebar-action-item"
                  disabled={chatActionPending || (!menuChatArchived && showRunOptions)}
                  onClick={() => {
                    setSidebarEntries('archived-chat', [menuState.id], menuChatArchived ? null : '1');
                    if (desktop && !menuChatArchived) {
                      if (desktopFocus) advanceAfterTriage(new Set([menuState.id]));
                      showSidebarUndoNotice({ label: 'Archived chat', undo: () => setSidebarEntries('archived-chat', [menuState.id], null) });
                    }
                    setMenuState(null);
                    restoreChatMenuFocus(menuState.rowKey);
                  }}>
                  {menuChatArchived ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />}
                  {menuChatArchived ? 'Restore chat' : 'Archive chat'}
                </button>
              )}

              <div role="separator" className="eterx-sidebar-action-divider" />

              <button
                type="button"
                role="menuitem"
                disabled={chatActionPending}
                className="eterx-sidebar-action-item eterx-sidebar-menu-danger"
                onClick={(e) => {
                  e.stopPropagation();
                  deleteChat(menuState.id);
                  setMenuState(null);
                }}
              >
                <Trash2 strokeWidth={1.75} aria-hidden="true" /> Delete
              </button>
                </>
              )}
            </motion.div>
          </AnimatePresence>
          {chatSubmenu && (() => {
            const isPickerSubmenu = chatSubmenu.kind === 'project' || chatSubmenu.kind === 'section';
            const snoozeTargetIds = isBatchMenu ? menuBatchSnoozableIds : [menuState.id];
            const anySnoozeLiveRun = isBatchMenu
              ? snoozeTargetIds.some(id => focusDetails.get(id)?.isLiveRun)
              : Boolean(menuFocusChat?.isLiveRun);
            const submenuAriaLabel = chatSubmenu.kind === 'section'
              ? 'Chat section'
              : chatSubmenu.kind === 'project'
                ? 'Move chat to project'
                : chatSubmenu.kind === 'run-snooze'
                  ? (desktopFocus ? 'Pause agent run' : 'Snooze thread')
                  : (isBatchMenu ? `Snooze ${snoozeTargetIds.length} chats` : 'Snooze chat');
            return (
              <div
                key={chatSubmenu.kind}
                ref={submenuRef}
                id="sidebar-chat-submenu"
                role="menu"
                aria-label={submenuAriaLabel}
                aria-orientation="vertical"
                data-project-picker={isPickerSubmenu ? '' : undefined}
                data-sidebar-menu=""
                className={sidebarStyles.menu + (isPickerSubmenu ? ' ' + pickerStyles.surface : ' flex flex-col') + ' fixed'}
                style={{
                  left: chatSubmenu.left,
                  top: chatSubmenu.top,
                  width: chatSubmenu.width,
                  maxHeight: chatSubmenu.maxHeight,
                }}
                onPointerEnter={keepSubmenuOpen}
                onPointerLeave={(event) => {
                  if (event.pointerType === 'mouse') scheduleSubmenuClose(chatSubmenu.kind);
                }}
                onFocusCapture={keepSubmenuOpen}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) scheduleSubmenuClose(chatSubmenu.kind);
                }}
                onClick={(event) => event.stopPropagation()}
                onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.nativeEvent.isComposing) return;
                  const searchHasFocus = event.target instanceof HTMLInputElement;
                  const backKey = chatSubmenu.side === 'left' ? 'ArrowRight' : 'ArrowLeft';
                  if (event.key === 'Escape' || (event.key === backKey && !searchHasFocus)) {
                    event.preventDefault();
                    returnToChatActions();
                    return;
                  }
                  if (event.key === 'Tab') {
                    closeChatMenuFromTab(menuState.rowKey);
                    return;
                  }
                  if (searchHasFocus && event.key === 'ArrowDown') {
                    event.preventDefault();
                    event.currentTarget.querySelector<HTMLButtonElement>('button[role="menuitemradio"]:not(:disabled), button[role="menuitem"]:not(:disabled)')?.focus();
                    return;
                  }
                  if (searchHasFocus && event.key !== 'ArrowUp') return;
                  handleMenuKeyboardNavigation(event);
                }}
              >
                {chatSubmenuStacked && (
                  <>
                    <button type="button" role="menuitem" data-submenu-back=""
                      className={isPickerSubmenu ? pickerStyles.row : 'eterx-sidebar-action-item'}
                      onClick={returnToChatActions}>
                      <ChevronLeft className={isPickerSubmenu ? pickerStyles.icon : undefined} strokeWidth={1.8} aria-hidden="true" />
                      {isPickerSubmenu ? <span className={pickerStyles.label}>Chat options</span> : <span>Chat options</span>}
                    </button>
                    {!isPickerSubmenu && <div role="separator" className="eterx-sidebar-action-divider" />}
                  </>
                )}
                {chatSubmenu.kind === 'snooze' ? (
                  <>
                    {!isBatchMenu && menuFocusChat?.group === 'snoozed' && !menuFocusChat.runWakeAt && (
                      <>
                        <button type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                          onClick={() => void runChatAction(id => wakeFocusChats([id]), menuState.id, 'triage')}>
                          <AlarmClockOff strokeWidth={1.75} aria-hidden="true" /> Wake now
                        </button>
                        <div role="separator" className="eterx-sidebar-action-divider" />
                      </>
                    )}
                    {resolveSnoozeOptions(Date.now(), {
                      includeIndefinite: !anySnoozeLiveRun,
                      maxMs: anySnoozeLiveRun ? MAX_SERVER_RUN_SNOOZE_MS : undefined,
                      presets: desktopPreferences.snoozePresets,
                    }).map(option => (
                      <button key={option.id} type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                        onClick={() => {
                          if (snoozeTargetIds.length === 0) return;
                          triage.change(snoozeTargetIds, 'snooze', option.wakeAt);
                          if (isBatchMenu) setFocusSelectedIds(new Set());
                          setMenuState(null);
                        }}>
                        <span>{option.label}</span>
                        {option.subtitle && (
                          <span className="ms-auto ps-4 text-end text-[12px] font-normal tabular-nums text-[var(--sidebar-muted-text)]">{option.subtitle}</span>
                        )}
                      </button>
                    ))}
                    <div role="separator" className="eterx-sidebar-action-divider" />
                    <button type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                      onClick={() => {
                        const anchor = chatMenuButtonRefs.current[menuState.rowKey] ?? null;
                        setMenuState(null);
                        showCustomSnooze(snoozeTargetIds, anchor);
                      }}>
                      <span>Custom...</span>
                    </button>
                  </>
                ) : chatSubmenu.kind === 'run-snooze' ? (
                  <>
                    {menuRunId ? getSnoozeOptions(Date.now()).map(({ label, wakeAt }) => (
                      <button key={label} type="button" role="menuitem" className="eterx-sidebar-action-item"
                        disabled={chatActionPending}
                        onClick={() => void runChatAction(id => setThreadSnooze(id, menuRunId, wakeAt), menuState.id, 'snooze')}>
                        <span>{label}</span>
                        <span className="ms-auto ps-4 text-end text-[11px] font-normal tabular-nums text-[var(--sidebar-muted-text)]">{formatScheduledDateTime(wakeAt, false)}</span>
                      </button>
                    )) : <p role="status" className="px-3 py-2 text-xs text-[var(--sidebar-muted-text)]">This run has ended.</p>}
                    {pendingChatAction?.id === menuState.id && pendingChatAction.kind === 'snooze' && (
                      <span role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-[var(--sidebar-muted-text)]">
                        <SidebarLoadingSpinner className="h-3 w-3" /> Setting snooze…
                      </span>
                    )}
                  </>
                ) : (
                  <>
                    {(chatSubmenu.kind === 'section' ? navigationPreferences.sections.size > 0 : projectOptions.length > 0) && (
                      <ProjectPickerSearch placeholder={chatSubmenu.kind === 'section' ? 'Search sections' : 'Search projects'}
                        value={submenuSearch} onChange={value => {
                      setSubmenuSearch(value);
                      if (submenuListRef.current) submenuListRef.current.scrollTop = 0;
                    }} />)}
                    <div ref={submenuListRef} className={pickerStyles.list} role="group" aria-label="Destinations">
                      {chatSubmenu.kind === 'section' ? (
                        <>
                          <SidebarScopeMenuItem label="No section"
                            icon={<X className={pickerStyles.icon} strokeWidth={1.75} aria-hidden="true" />}
                            selected={!navigationPreferences.sections.has(menuChatSection)}
                            onSelect={() => {
                              setSidebarEntries('chat-section', [menuState.id], null);
                              closeAfterSubmenuChoice();
                            }} />
                          {matchingSections.map(([id, name]) => (
                            <SidebarScopeMenuItem key={id} label={name} selected={menuChatSection === id}
                              icon={<LayoutList className={pickerStyles.icon} aria-hidden="true" />}
                              onSelect={() => {
                                setSidebarEntries('chat-section', [menuState.id], id);
                                closeAfterSubmenuChoice();
                              }} />
                          ))}
                          {moveQuery && matchingSections.length === 0 && <div role="status" className={pickerStyles.status}>No matching sections.</div>}
                          <button type="button" role="menuitem" className={pickerStyles.row} onClick={() => {
                            setNavigationEdit({ kind: 'section', name: '', trigger: chatMenuButtonRefs.current[menuState.rowKey],
                              assign: { field: 'chat-section', id: menuState.id } });
                            setMenuState(null);
                          }}>
                            <Plus className={pickerStyles.icon} aria-hidden="true" />
                            <span className={pickerStyles.label}>New section</span>
                          </button>
                        </>
                      ) : (
                        <>
                          {[null, ...matchingMoveProjects].map(project => {
                            const path = project?.path ?? null;
                            const isCurrent = moveCurrentPath === chatWorkspaceKey(path);
                            const Icon = project ? FolderClosed : History;
                            return (
                              <SidebarScopeMenuItem key={path || 'no-project'} title={project?.label ?? 'No project'} selected={isCurrent}
                                label={project ? <ProjectPickerLabel project={project} /> : 'No project'}
                                icon={<Icon className={pickerStyles.icon} strokeWidth={1.8} aria-hidden="true" />}
                                onSelect={() => {
                                  if (!isCurrent) moveChatToProject(menuState.id, path);
                                  closeAfterSubmenuChoice();
                                }} />
                            );
                          })}
                          {projectOptions.length === 0 && <div className={pickerStyles.status}>Choose a workspace folder in a chat to add a project here.</div>}
                          {moveQuery && matchingMoveProjects.length === 0 && <div role="status" className={pickerStyles.status}>No matching projects.</div>}
                        </>
                      )}
                    </div>
                  </>
                )}
              </div>
            );
          })()}
        </div>,
        document.body
      )}

      {/* Confirmation Modal */}
      {typeof document !== 'undefined' && createPortal(
        <AnimatePresence>
          {showDeleteConfirm && (
            <motion.div
              className="fixed inset-0 z-[1000] flex items-center justify-center transition-colors duration-200 ease-out bg-black/60 backdrop-blur-xs"
              onClick={(e) => { e.stopPropagation(); !isDeleting && setShowDeleteConfirm(false); }}
            >
              <motion.div
                initial={reduceMotion ? false : { opacity: 0, scale: 0.95, y: 10 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, scale: 0.95, y: 10 }}
                transition={reduceMotion ? { duration: 0 } : undefined}
                onClick={(e) => e.stopPropagation()}
                role="dialog"
                aria-modal="true"
                aria-labelledby="eterx-delete-chats-title"
                aria-describedby="eterx-delete-chats-description"
                className="bg-[#141414] border border-white/[0.08] shadow-none rounded-[24px] p-6 max-w-[360px] w-full mx-4 flex flex-col gap-6 relative overflow-hidden"
              >
                <div className="flex flex-col gap-2 relative z-10">
                  <h3 id="eterx-delete-chats-title" className="text-[#E8E6E3] text-[18px] font-semibold">Delete {selectedChatIds.size} chats?</h3>
                  <p id="eterx-delete-chats-description" className="text-[#A3A19E] text-[14px] leading-relaxed">
                    Are you sure you want to delete the selected chats? This action cannot be undone and the history will be lost forever.
                  </p>
                </div>
                <div className="flex items-center justify-end gap-3 w-full relative z-10">
                  <button
                    type="button"
                    onClick={() => setShowDeleteConfirm(false)}
                    disabled={isDeleting}
                    className={`px-4 py-2 rounded-[12px] text-[#A3A19E] hover:text-[#E8E6E3] hover:bg-white/[0.05] transition-colors text-[14px] font-medium ${ isDeleting ? 'opacity-50 cursor-not-allowed pointer-events-none' : '' }`}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleBulkDelete}
                    disabled={isDeleting}
                    className={`relative flex items-center justify-center gap-2 py-2 rounded-[12px] bg-[#EF4444] text-white transition-[width,background-color,color] duration-200 ease-out text-[14px] font-medium overflow-hidden ${ isDeleting ? 'w-[150px] cursor-not-allowed hover:bg-[#EF4444]' : 'w-[130px] hover:bg-[#DC2626]' }`}
                  >
                    <span className={`transition-transform duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)] whitespace-nowrap ${ isDeleting ? '-translate-x-3' : 'translate-x-0' }`}>
                      {isDeleting ? 'Deleting' : 'Delete Forever'}
                    </span>
                    {isDeleting && (
                      <motion.div
                        initial={{ opacity: 0, scale: 0.5, x: 10 }}
                        animate={{ opacity: 1, scale: 1, x: 0 }}
                        className="absolute right-[14px] w-[14px] h-[14px] border-[2px] border-white/20 border-t-white rounded-full animate-spin"
                      />
                    )}
                  </button>
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}
    </>
  );
});
