import React from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import {
  AlarmClockCheck, Archive, ArchiveRestore, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleCheck,
  Clock3, Copy, ExternalLink, FolderClosed, History, LayoutList, ListFilter, LoaderCircle, MessageCircleQuestionMark,
  MoreHorizontal, PencilLine, Pin, PinOff, Play, Plus, RefreshCw, RotateCcw, Search, Settings, SquareCheck,
  SquarePen, Star, Trash2, X,
} from 'lucide-react';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import { Tooltip } from '../ui/tooltip';
import { appStorage, appStorageReady, subscribeAppStorageKeys } from '../../lib/client-storage';
import { preloadAppPanel } from '../../lib/preload-app-panel';
import { readRecentProjects, RECENT_PROJECTS_KEY, type RecentProject } from '../../lib/project-folders';
import { buildSidebarNavigation, DEFAULT_SIDEBAR_PREFERENCES, getSidebarProjects, type SidebarChat, type SidebarPreferences } from '../../lib/sidebar-navigation';
import { isSidebarNavigationPreference, readSidebarPreferences, setSidebarEntries } from '../../lib/sidebar-navigation-preferences';
import type { ActiveView } from './workspace-navigation';
import { IMPORT_LABELS, type ImportOrigin } from '../../lib/imports/types';
import { chatWorkspaceKey, RECENTS_CHAT_SCOPE, type ChatScope } from '../../lib/chat-scope';
import { canSettleFocusItem, FOCUS_GROUPS, readFocusTrace, type ChatFocusDisposition, type FocusGroup, type FocusQuestionTarget, type FocusStatus } from '../../lib/chat-focus';
import { getAskUserResponseKey } from '../../lib/ask-user';
import { useLiveChat, type LiveChatLedger } from '../../lib/live-chat-ledger';
import { formatScheduledDateTime, type ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import { FocusChatPreview, FocusRowContent, FocusRowTitle, FocusTaskRow, useFocusDeviceName, useSidebarFocus } from './sidebar-focus';
import { FocusQuestionButton, FocusRowActions } from './sidebar-focus-actions';
import { updateScheduledTaskFocus } from '../../lib/scheduled-task-sync';
import { FocusChatHover } from './sidebar-focus-hover';
import { ChatHistoryNotice, type ChatHistoryStatus } from '../chat/chat-history-notice';
import { ProjectPickerLabel, ProjectPickerSearch } from './project-folder-picker';
import pickerStyles from './project-folder-picker.module.css';
import { SidebarHistory, SidebarNavigationDialog, SidebarOrganizationMenu, type SidebarEdit } from './sidebar-navigation';

const SIDEBAR_DEFAULT_WIDTH = 308;
const SIDEBAR_LEGACY_DEFAULT_WIDTH = 256;
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_AUTO_CLOSE_EDGE = 28;
const SIDEBAR_WIDTH_STORAGE_KEY = 'eterx.sidebar.width';
const FOCUS_SHELVES_STORAGE_KEY = 'eterx.sidebar.focusShelves';
const CHAT_MENU_INSET = 8;
const CHAT_MENU_GAP = 4;
const CHAT_DESTINATION_MENU_WIDTH = 224;
const CHAT_DESTINATION_MENU_MAX_HEIGHT = 360;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const CHAT_RENDER_BATCH = 160;
const CHAT_SCROLL_SELECTOR = '[data-sidebar-chat-scroll]';

function SidebarLoadingSpinner({ className = 'h-5 w-5' }: { className?: string }) {
  // The sidebar deliberately suppresses SVG transforms. Rotate a dedicated
  // wrapper so icon hover rules cannot freeze a loading indicator.
  return (
    <span className={`eterx-sidebar-loading-spinner ${className}`} aria-hidden="true">
      <LoaderCircle className="h-full w-full" strokeWidth={1.75} />
    </span>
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
      </> : <img className={`eterx-sidebar-import-logo eterx-sidebar-import-logo-${provider}`} src={provider === 'codex' ? '/icons/import-providers/codex.png' : '/icons/import-providers/claude.png'} alt="" draggable={false} />}
    </span>
  );
}

const getSidebarViewportMax = (_viewportWidth: number) => SIDEBAR_MAX_WIDTH;

const ChatTitleMarquee = React.memo(({ title, isFavorite }: { title: string; isFavorite?: boolean }) => {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const textViewportRef = React.useRef<HTMLDivElement>(null);
  const textRef = React.useRef<HTMLSpanElement>(null);
  const [overflowDistance, setOverflowDistance] = React.useState(0);
  const [revealing, setRevealing] = React.useState(false);
  const reducedMotion = useReducedMotion();

  React.useEffect(() => {
    const row = containerRef.current?.closest<HTMLElement>('.eterx-sidebar-chat-row');
    const scroller = row?.closest('.eterx-sidebar-recents-scroll');
    if (!row || reducedMotion) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hovering = false;
    let focused = false;
    let scrollingUntil = 0;
    const reset = () => {
      clearTimeout(timer);
      timer = undefined;
      setRevealing(false);
    };
    const start = () => {
      if (timer !== undefined || Date.now() < scrollingUntil) return;
      timer = setTimeout(() => {
        if ((hovering || focused) && !document.hidden && !row.hasAttribute('data-menu-open')) {
          setRevealing(true);
        } else {
          timer = undefined;
        }
      }, 500);
    };
    const onScroll = () => {
      scrollingUntil = Date.now() + 180;
      reset();
    };
    const enter = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || event.buttons) return;
      hovering = true;
      scroller?.addEventListener('scroll', onScroll, { passive: true });
      start();
    };
    const leave = () => {
      hovering = false;
      if (!focused) {
        scroller?.removeEventListener('scroll', onScroll);
        reset();
      }
    };
    const move = (event: PointerEvent) => {
      if (hovering && !event.buttons) start();
    };
    const focus = () => {
      focused = row.matches(':focus-visible');
      if (focused) {
        scroller?.addEventListener('scroll', onScroll, { passive: true });
        start();
      }
    };
    const blur = () => {
      focused = false;
      if (!hovering) scroller?.removeEventListener('scroll', onScroll);
      reset();
    };
    row.addEventListener('pointerenter', enter);
    row.addEventListener('pointerleave', leave);
    row.addEventListener('pointermove', move);
    row.addEventListener('pointerdown', reset);
    row.addEventListener('contextmenu', reset);
    row.addEventListener('focus', focus);
    row.addEventListener('blur', blur);
    window.addEventListener('blur', reset);
    document.addEventListener('visibilitychange', reset);
    return () => {
      clearTimeout(timer);
      scroller?.removeEventListener('scroll', onScroll);
      row.removeEventListener('pointerenter', enter);
      row.removeEventListener('pointerleave', leave);
      row.removeEventListener('pointermove', move);
      row.removeEventListener('pointerdown', reset);
      row.removeEventListener('contextmenu', reset);
      row.removeEventListener('focus', focus);
      row.removeEventListener('blur', blur);
      window.removeEventListener('blur', reset);
      document.removeEventListener('visibilitychange', reset);
    };
  }, [reducedMotion]);

  const measureOverflow = React.useCallback(() => {
    const viewport = textViewportRef.current;
    const text = textRef.current;
    if (!viewport || !text) return;

    const diff = text.scrollWidth - viewport.clientWidth;
    // Include the trailing fade so the final character remains fully readable.
    const nextDistance = diff > 1 ? Math.ceil(diff) + 8 : 0;
    setOverflowDistance(current => current === nextDistance ? current : nextDistance);
  }, []);

  React.useEffect(() => {
    measureOverflow();
    const viewport = textViewportRef.current;
    const container = containerRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(measureOverflow);
    observer.observe(viewport);
    if (container) observer.observe(container);
    if (textRef.current) observer.observe(textRef.current);
    return () => observer.disconnect();
  }, [isFavorite, measureOverflow, title]);

  React.useEffect(() => {
    window.addEventListener('resize', measureOverflow);
    return () => window.removeEventListener('resize', measureOverflow);
  }, [measureOverflow]);

  const reveal = revealing && !reducedMotion && overflowDistance > 0;

  return (
    <div
      ref={containerRef}
      className="eterx-sidebar-chat-title-wrap flex min-w-0 flex-1 items-center overflow-hidden relative z-10"
    >
      {isFavorite && <Star className="eterx-sidebar-favorite-icon w-3.5 h-3.5 text-yellow-500/90 mr-1.5 shrink-0" aria-hidden="true" />}
      <div ref={textViewportRef} data-overflow={overflowDistance > 0 || undefined}
        className="eterx-sidebar-chat-title-viewport min-w-0 flex-1 overflow-hidden">
        <motion.span
          ref={textRef}
          initial={false}
          animate={{ x: reveal ? -overflowDistance : 0 }}
          transition={reducedMotion ? { duration: 0 } : reveal
            ? { duration: Math.max(0.6, overflowDistance / 28), ease: 'linear' }
            : { duration: 0.3, ease: 'easeOut' }}
          className={`eterx-sidebar-chat-title text-current leading-normal whitespace-nowrap ${ overflowDistance > 0 ? 'eterx-sidebar-chat-title-overflow' : '' }`}
        >
          {title}
        </motion.span>
      </div>
    </div>
  );
});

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

type ChatDestinationKind = 'project' | 'section';

type ChatDestinationPlacement = {
  side: 'right' | 'left' | 'stacked';
  left: number;
  top: number;
  width: number;
  maxHeight: number;
};

function getChatDestinationPlacement(
  parent: Pick<DOMRect, 'left' | 'right' | 'top' | 'width'>,
  triggerTop: number,
  panelHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): ChatDestinationPlacement {
  const availableWidth = Math.max(0, viewportWidth - 2 * CHAT_MENU_INSET);
  const flyoutWidth = Math.min(CHAT_DESTINATION_MENU_WIDTH, availableWidth);
  const rightStart = parent.right + CHAT_MENU_GAP;
  const leftStart = parent.left - CHAT_MENU_GAP - flyoutWidth;
  const side = rightStart + flyoutWidth <= viewportWidth - CHAT_MENU_INSET
    ? 'right' : leftStart >= CHAT_MENU_INSET ? 'left' : 'stacked';
  const width = side === 'stacked' ? Math.min(parent.width, availableWidth) : flyoutWidth;
  const stackedLeft = Math.max(CHAT_MENU_INSET, Math.min(parent.left, viewportWidth - width - CHAT_MENU_INSET));
  const left = side === 'right' ? rightStart : side === 'left' ? leftStart : stackedLeft;
  const maxHeight = Math.max(0, Math.min(CHAT_DESTINATION_MENU_MAX_HEIGHT, viewportHeight - 2 * CHAT_MENU_INSET));
  const height = Math.min(panelHeight, maxHeight);
  const preferredTop = side === 'stacked' ? parent.top : triggerTop - 5;
  const top = Math.max(CHAT_MENU_INSET, Math.min(preferredTop, viewportHeight - height - CHAT_MENU_INSET));
  return { side, left, top, width, maxHeight };
}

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
    --sidebar-hover-bg: #262626;
    --sidebar-chat-hover-bg: #282A29;
    --sidebar-chat-active-bg: #2D302F;
    --sidebar-toggle-hover-bg: #262626;
    --sidebar-active-bg: #262626;
    --sidebar-toggle-active-bg: rgba(255, 255, 255, 0.105);
    --sidebar-active-border: rgba(255, 255, 255, 0.08);
    --sidebar-active-fade: rgba(15, 15, 15, 0.96);
    --sidebar-menu-bg: #121212;
    --sidebar-menu-border: transparent;
    --sidebar-active-shadow: 0 4px 12px rgba(0, 0, 0, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.035);
    --sidebar-unread-dot: #77BCFF;
    --sidebar-unread-dot-ring: rgba(119, 188, 255, 0.18);
    --sidebar-time-text: rgba(210, 206, 197, 0.56);
    --sidebar-status-blue: #9ccaff;
    background: var(--sidebar-bg) !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell[data-focus-mode="true"] {
    background: #080808 !important;
  }

  :root[data-theme="light"] .eterx-sidebar-shell {
    --sidebar-hover-bg: #E8E8E8;
    --sidebar-chat-hover-bg: #ECEDEC;
    --sidebar-chat-active-bg: #E2E4E3;
    --sidebar-toggle-hover-bg: #E8E8E8;
    --sidebar-active-bg: #E8E8E8;
    --sidebar-toggle-active-bg: #DEDEDE;
    --sidebar-hover-border: transparent;
    --sidebar-active-border: transparent;
    --sidebar-focus-ring: transparent;
    --sidebar-active-fade: #E8E8E8;
    --sidebar-menu-bg: #FFFFFF;
    --sidebar-menu-border: transparent;
    --sidebar-active-shadow: 0 3px 10px rgba(31, 31, 29, 0.055), inset 0 1px 0 rgba(255, 255, 255, 0.58);
    --sidebar-unread-dot: #228BE6;
    --sidebar-unread-dot-ring: rgba(34, 139, 230, 0.16);
    --sidebar-time-text: rgba(75, 73, 69, 0.62);
    --sidebar-status-blue: #215d9a;
    background: linear-gradient(180deg, #FFFFFF 0%, var(--sidebar-bg) 72%, #F7F7F5 100%) !important;
    animation: none !important;
    will-change: auto;
  }

  .eterx-sidebar-shell .eterx-sidebar-sheen,
  .eterx-sidebar-shell .eterx-sidebar-profile,
  .eterx-sidebar-shell .eterx-sidebar-profile-card,
  .eterx-sidebar-shell .eterx-sidebar-profile-avatar,
  .eterx-sidebar-shell .eterx-sidebar-avatar,
  .eterx-sidebar-menu {
    -webkit-backdrop-filter: none !important;
    backdrop-filter: none !important;
    box-shadow: none !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-sheen,
  .eterx-sidebar-shell .eterx-sidebar-sheen {
    background: transparent !important;
    top: var(--sidebar-glow-start) !important;
    bottom: 0 !important;
    height: auto !important;
    opacity: 1;
    /* Keep one palette timeline while the child layers crossfade on thinking. */
    animation: ambientSidebarPaletteCycle 96s ease-in-out infinite;
  }

  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-sheen {
    background: transparent !important;
    top: 0 !important;
    bottom: 0 !important;
    height: auto !important;
    opacity: 1;
    animation: none;
  }

  .eterx-sidebar-focus-list {
    --sidebar-focus-working: #54a6ff;
    --sidebar-focus-done: #68d6b5;
    --sidebar-focus-input: #c9bcff;
    --sidebar-focus-schedule: #efbd79;
    --sidebar-focus-error: #f29a9c;
    --sidebar-focus-claude-color: #db886d;
  }

  :root[data-theme="light"] .eterx-sidebar-focus-list {
    --sidebar-focus-working: #215d9a;
    --sidebar-focus-done: #16765d;
    --sidebar-focus-input: #6548a8;
    --sidebar-focus-schedule: #805019;
    --sidebar-focus-error: #a63843;
    --sidebar-focus-claude-color: #9d4c32;
  }

  .eterx-sidebar-focus-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 3px 8px 6px;
  }

  .eterx-sidebar-focus-scroll {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-block-size: 0;
    overflow: hidden auto;
    scrollbar-width: none;
    overscroll-behavior: contain;
  }

  .eterx-sidebar-focus-scroll[hidden] {
    display: none;
  }

  .eterx-sidebar-focus-scroll > * {
    flex-shrink: 0;
  }

  .eterx-sidebar-focus-attention {
    flex: 1 1 0;
  }

  .eterx-sidebar-focus-shelves {
    display: flex;
    flex-direction: column;
    flex: 0 1 auto;
    gap: 4px;
    min-block-size: 0;
    max-block-size: min(100%, max(50%, 120px));
  }

  .eterx-sidebar-focus-shelf {
    display: flex;
    flex-direction: column;
    min-block-size: 33px;
  }

  .eterx-sidebar-focus-shelf > .eterx-sidebar-focus-group {
    flex-shrink: 0;
  }

  .eterx-sidebar-focus-row {
    position: relative;
    display: flex;
    align-items: center;
    flex-shrink: 0;
    width: 100%;
    padding: 9px 10px;
    border-radius: 9px;
    text-align: left;
    cursor: pointer;
    transition: background-color 140ms ease;
  }

  .eterx-sidebar-focus-row:is(:hover, :focus-visible, [data-menu-open="true"]),
  .eterx-sidebar-focus-group:is(:hover, :focus-visible) {
    background: var(--sidebar-chat-hover-bg, var(--sidebar-hover-bg));
  }

  .eterx-sidebar-focus-row:is([aria-current="page"], [aria-pressed="true"]) {
    background: var(--sidebar-hover-bg);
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
    min-height: 20px;
    color: var(--sidebar-muted-text);
    font-size: 12.5px;
    line-height: 1.3;
  }

  .eterx-sidebar-focus-machine {
    min-width: 0;
    flex: 1;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .eterx-sidebar-focus-machine svg {
    flex-shrink: 0;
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
    font-weight: 500;
  }

  .eterx-sidebar-focus-title-line {
    align-items: baseline;
  }

  .eterx-sidebar-focus-title,
  .eterx-sidebar-focus-title-input {
    color: var(--sidebar-strong-text);
    font-size: 14.5px;
    font-weight: 600;
    line-height: 1.35;
    min-width: 0;
  }

  .eterx-sidebar-focus-title {
    display: block;
    flex: 1;
    overflow: hidden;
    white-space: nowrap;
  }

  .eterx-sidebar-focus-title[data-overflow] {
    mask-image: linear-gradient(to right, #000 calc(100% - 18px), transparent);
  }

  .eterx-sidebar-focus-title[data-overflow]:dir(rtl) {
    mask-image: linear-gradient(to left, #000 calc(100% - 18px), transparent);
  }

  .eterx-sidebar-focus-title-input {
    width: 100%;
    background: transparent;
  }

  .eterx-sidebar-focus-row:not([data-focus-status], [aria-current="page"], [aria-pressed="true"], [data-focus-unread]) .eterx-sidebar-focus-title {
    color: var(--sidebar-text);
    font-weight: 520;
  }

  .eterx-sidebar-focus-age,
  .eterx-sidebar-focus-status {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
  }

  .eterx-sidebar-focus-status {
    color: var(--sidebar-working-text);
    font-weight: 600;
  }

  .eterx-sidebar-focus-status-icon,
  .eterx-sidebar-focus-provider {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
  }

  .eterx-sidebar-focus-provider {
    justify-content: center;
    width: 18px;
    height: 18px;
    color: var(--sidebar-text);
    --provider-icon-neutral: currentColor;
  }

  .eterx-sidebar-focus-claude {
    width: 18px;
    height: 18px;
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

  @media (prefers-reduced-motion: reduce) {
    .eterx-sidebar-focus-row {
      transition: none !important;
    }
  }

  .eterx-sidebar-focus-group {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-height: 33px;
    padding: 0 10px;
    color: var(--sidebar-muted-text);
    border-radius: 7px;
    cursor: pointer;
    font-size: 12.5px;
    font-weight: 560;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .eterx-sidebar-focus-group-count {
    margin-inline-start: auto;
    font-weight: 400;
  }

  .eterx-sidebar-focus-options:hover {
    background: var(--sidebar-hover-bg);
  }

  .eterx-sidebar-shell :is(.eterx-sidebar-focus-row, .eterx-sidebar-focus-group, .eterx-sidebar-focus-options, .eterx-sidebar-focus-title-input):focus-visible {
    outline: 1px solid color-mix(in srgb, var(--sidebar-strong-text) 36%, transparent) !important;
    outline-offset: -1px;
  }

  .eterx-sidebar-focus-group[aria-expanded="true"] svg {
    rotate: 90deg;
  }

  .eterx-sidebar-focus-options {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 20px;
    border-radius: 5px;
    color: var(--sidebar-muted-text);
    opacity: 0;
  }

  .eterx-sidebar-focus-row:hover .eterx-sidebar-focus-options,
  .eterx-sidebar-focus-row:focus-within .eterx-sidebar-focus-options,
  .eterx-sidebar-focus-options[aria-expanded="true"] {
    opacity: 1;
  }

  @media (hover: none) {
    .eterx-sidebar-focus-options {
      opacity: 1;
    }
  }

  .eterx-sidebar-focus-status:is([data-status="snoozed"], [data-status="woke"]) {
    color: var(--sidebar-focus-schedule);
  }

  .eterx-sidebar-focus-status[data-status="settled"] {
    color: var(--sidebar-focus-done);
  }

  .eterx-sidebar-focus-list:has([data-focus-leaving]) .eterx-focus-list-empty {
    display: none;
  }

  .eterx-focus-row-end {
    display: grid;
    flex-shrink: 0;
    justify-items: end;
    align-items: center;
  }

  .eterx-focus-row-end > * {
    grid-area: 1 / 1;
    min-width: 0;
  }

  .eterx-focus-row-end[data-has-input] {
    display: flex;
    gap: 4px;
  }

  .eterx-focus-row-result {
    display: inline-flex;
    visibility: var(--focus-row-result-visibility, visible);
  }

  .eterx-focus-row-actions {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    visibility: var(--focus-row-actions-visibility, hidden);
  }

  .eterx-sidebar-focus-row:is(:hover, :focus-within) .eterx-focus-row-end[data-has-actions],
  .eterx-focus-row-end:has(
    .eterx-focus-row-actions[data-interacting],
    .eterx-focus-row-actions [data-state="open"],
    .eterx-focus-row-actions [role="alert"]
  ) {
    --focus-row-result-visibility: hidden;
    --focus-row-actions-visibility: visible;
  }

  .eterx-focus-row-actions > button,
  .eterx-focus-input-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    min-height: 22px;
    padding: 0 4px;
    border-radius: 5px;
    cursor: pointer;
    white-space: nowrap;
  }

  .eterx-focus-row-actions > button:disabled {
    opacity: .5;
    cursor: wait;
  }

  .eterx-focus-input-button {
    display: inline-grid;
    justify-items: end;
  }

  .eterx-focus-input-state {
    grid-area: 1 / 1;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .eterx-focus-input-answer,
  .eterx-sidebar-focus-row:is(:hover, :focus-within) .eterx-focus-input-default {
    visibility: hidden;
  }

  .eterx-sidebar-focus-row:is(:hover, :focus-within) .eterx-focus-input-answer {
    visibility: visible;
  }

  .eterx-focus-row-actions > button:is(:hover, :focus-visible, [data-state="open"]),
  .eterx-sidebar-focus-row:is(:hover, :focus-within) .eterx-focus-input-button,
  .eterx-focus-input-button:is(:hover, :focus-visible, [aria-expanded="true"]) {
    background: color-mix(in srgb, currentColor 12%, transparent);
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

    .eterx-focus-row-end[data-has-actions] > :is(.eterx-focus-row-result, .eterx-focus-row-actions) {
      visibility: visible;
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
    width: min(280px, calc(100vw - 20px));
    max-height: calc(100vh - 20px);
    overflow: hidden;
    border: 1px solid var(--eterx-menu-line);
    border-radius: 10px;
    background: var(--eterx-menu-surface);
    color: var(--sidebar-strong-text);
    box-shadow: var(--eterx-menu-shadow);
    font-size: 12px;
    line-height: 1.4;
    pointer-events: none;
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
    display: grid;
    row-gap: 5px;
    padding: 9px 11px;
  }

  .eterx-focus-preview-details > strong {
    display: -webkit-box;
    overflow: hidden;
    margin-bottom: 2px;
    font-size: 13px;
    font-weight: 650;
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

  .eterx-focus-preview-line > span:last-child,
  .eterx-focus-preview-commits > li > span {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .eterx-focus-preview-commits > li > svg {
    color: var(--focus-preview-commit);
  }

  .eterx-focus-preview-commits code {
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-row {
    --sidebar-hover-bg: var(--sidebar-chat-hover-bg);
    --sidebar-active-bg: var(--sidebar-chat-active-bg);
    border-radius: 10px !important;
    font-weight: 450 !important;
    transition-duration: 120ms !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-row {
    border-radius: 10px !important;
  }

  :root[data-theme] .eterx-app-shell .eterx-sidebar-shell .eterx-sidebar-chat-row:focus-visible {
    background: var(--sidebar-hover-bg) !important;
    color: var(--sidebar-hover-text) !important;
    outline: none !important;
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
    transform-origin: center;
    animation: eterx-sidebar-spin 0.85s linear infinite;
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

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-nav-active,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-nav-active,
  .eterx-sidebar-shell .eterx-sidebar-nav-active {
    background: var(--sidebar-active-bg) !important;
    border-color: transparent !important;
    box-shadow: none !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-active,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-selected,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-active,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-selected,
  .eterx-sidebar-shell .eterx-sidebar-chat-active,
  .eterx-sidebar-shell .eterx-sidebar-chat-selected {
    /* A current or selected chat keeps its fill when hovered. */
    --sidebar-hover-bg: var(--sidebar-chat-active-bg);
    background: var(--sidebar-hover-bg) !important;
    border-color: transparent !important;
    box-shadow: none !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-active,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-selected {
    border-radius: 10px !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-active::after,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-active::before,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-nav-active::before,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-active::after,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-active::before,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-nav-active::before,
  .eterx-sidebar-shell .eterx-sidebar-chat-active::after,
  .eterx-sidebar-shell .eterx-sidebar-chat-active::before,
  .eterx-sidebar-shell .eterx-sidebar-nav-active::before {
    content: none !important;
    display: none !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-toggle:hover,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-nav-item:hover,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-row:hover,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-row[data-menu-open="true"],
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-settings-button:hover,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-profile-icon-button:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-toggle:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-nav-item:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-row:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-row[data-menu-open="true"],
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-settings-button:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-profile-icon-button:hover,
  .eterx-sidebar-shell .eterx-sidebar-toggle:hover,
  .eterx-sidebar-shell .eterx-sidebar-nav-item:hover,
  .eterx-sidebar-shell .eterx-sidebar-chat-row:hover,
  .eterx-sidebar-shell .eterx-sidebar-chat-row[data-menu-open="true"],
  .eterx-sidebar-shell .eterx-sidebar-settings-button:hover,
  .eterx-sidebar-shell .eterx-sidebar-profile-icon-button:hover,
  .eterx-sidebar-menu button:hover {
    background: var(--sidebar-hover-bg) !important;
    border-color: transparent !important;
    box-shadow: none !important;
    transform: none !important;
    filter: none !important;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-menu-button {
    background: transparent !important;
    border-color: transparent !important;
    box-shadow: none !important;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-menu-button:hover {
    background: var(--sidebar-hover-bg) !important;
    border-color: transparent !important;
    box-shadow: none !important;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-menu-button:active {
    background: var(--sidebar-toggle-active-bg) !important;
    box-shadow: none !important;
  }


  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-nav-active:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-nav-active:hover,
  .eterx-sidebar-shell .eterx-sidebar-nav-active:hover {
    background: var(--sidebar-active-bg) !important;
    border-color: transparent !important;
    box-shadow: none !important;
    color: var(--sidebar-active-text) !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-new-chat[aria-current="page"] {
    background: var(--eterx-subtle-hover-bg) !important;
    color: var(--sidebar-hover-text) !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-new-chat[aria-current="page"] svg {
    color: #C1C1C1 !important;
  }

  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-nav-item:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-nav-item:focus,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-nav-item:focus-visible {
    border: 1px solid transparent !important;
    border-color: transparent !important;
    outline: none !important;
    box-shadow: none !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-active:hover,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-selected:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-active:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-selected:hover,
  .eterx-sidebar-shell .eterx-sidebar-chat-active:hover,
  .eterx-sidebar-shell .eterx-sidebar-chat-selected:hover {
    background: var(--sidebar-hover-bg) !important;
    border-color: transparent !important;
    box-shadow: none !important;
    color: var(--sidebar-hover-text) !important;
  }

  .eterx-sidebar-shell svg,
  .eterx-sidebar-shell svg:hover,
  .eterx-sidebar-shell .group:hover svg,
  .eterx-sidebar-menu button:hover svg,
  .eterx-sidebar-menu .eterx-sidebar-menu-chevron {
    transform: none !important;
    filter: none !important;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-title,
  .eterx-sidebar-shell .eterx-sidebar-chat-title-wrap {
    text-overflow: clip !important;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-title {
    font-size: 13.5px;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-title {
    display: inline-block !important;
    white-space: nowrap !important;
    overflow: visible !important;
    will-change: auto;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-title-wrap {
    overflow: hidden !important;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-title-viewport[data-overflow="true"] {
    -webkit-mask-image: linear-gradient(90deg, #000 0%, #000 calc(100% - 8px), transparent 100%) !important;
    mask-image: linear-gradient(90deg, #000 0%, #000 calc(100% - 8px), transparent 100%) !important;
  }







  .eterx-sidebar-shell .eterx-sidebar-chat-meta {
    min-width: 0;
    color: var(--sidebar-time-text);
    font-size: 12.5px;
    font-weight: 560;
    letter-spacing: 0;
    transition: opacity 150ms ease, transform 150ms ease, color 150ms ease, width 150ms ease, margin-left 150ms ease;
  }

  .eterx-sidebar-shell .eterx-sidebar-import-origin {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    margin-right: 5px;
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

  .eterx-sidebar-shell .eterx-sidebar-chat-active .eterx-sidebar-chat-meta {
    color: color-mix(in srgb, var(--sidebar-active-text) 64%, transparent);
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

  .eterx-sidebar-shell .eterx-sidebar-chat-input {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-height: 24px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--sidebar-status-blue);
    font-size: 11px;
    font-weight: 600;
    line-height: 16px;
    white-space: nowrap;
    cursor: pointer;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-input svg {
    color: inherit;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-input:is(:hover, [aria-expanded="true"]) span {
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-input:focus-visible {
    outline: 1px solid currentColor;
    outline-offset: 2px;
    border-radius: 3px;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-time {
    opacity: 1;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-row:is(:hover, :focus-within, [data-menu-open="true"]) .eterx-sidebar-chat-time {
    opacity: 0;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-pin {
    flex: 0 0 25px;
    width: 25px;
    height: 27px;
    display: grid;
    place-items: center;
    border-radius: 7px;
    color: var(--sidebar-muted-text);
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-pin:is(:hover, :focus-visible) {
    background: var(--sidebar-hover-bg);
    color: var(--sidebar-hover-text);
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-pin:focus-visible {
    outline: 2px solid var(--sidebar-focus-ring);
    outline-offset: -2px;
  }

  @media (hover: hover) {
    .eterx-sidebar-shell .eterx-sidebar-chat-row:not(:hover, :focus-within, [data-menu-open="true"]) .eterx-sidebar-chat-pin:not([aria-pressed="true"]) {
      position: absolute;
      inset-inline-end: 28px;
      opacity: 0;
      pointer-events: none;
    }
  }

  @media (hover: none) {
    .eterx-sidebar-shell .eterx-sidebar-chat-row .eterx-sidebar-chat-time {
      opacity: 0;
    }
    .eterx-sidebar-shell .eterx-sidebar-chat-row .eterx-sidebar-chat-menu-button {
      opacity: 1;
    }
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
    .eterx-sidebar-shell [role="button"]:not([aria-disabled="true"]),
    .eterx-sidebar-menu button:not(:disabled) {
      transition-property: background-color, border-color, color, opacity !important;
      transition-duration: 120ms !important;
      transition-timing-function: ease-out !important;
      transition-delay: 0ms !important;
      will-change: auto !important;
    }

    .eterx-sidebar-shell button [class*="transition-colors"],
    .eterx-sidebar-shell [role="button"] [class*="transition-colors"],
    .eterx-sidebar-menu button [class*="transition-colors"],
    .eterx-sidebar-shell .eterx-sidebar-chat-time {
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
  .eterx-sidebar-shell .eterx-sidebar-nav-item,
  .eterx-sidebar-shell .eterx-sidebar-new-chat,
  .eterx-sidebar-shell .eterx-sidebar-nav-item:hover,
  .eterx-sidebar-shell .eterx-sidebar-new-chat:hover,
  .eterx-sidebar-shell .eterx-sidebar-nav-item:active,
  .eterx-sidebar-shell .eterx-sidebar-new-chat:active,
  .eterx-sidebar-shell .eterx-sidebar-nav-item:focus,
  .eterx-sidebar-shell .eterx-sidebar-new-chat:focus,
  .eterx-sidebar-shell .eterx-sidebar-nav-item:focus-visible,
  .eterx-sidebar-shell .eterx-sidebar-new-chat:focus-visible,
  .eterx-sidebar-shell .eterx-sidebar-nav-active,
  .eterx-sidebar-shell .eterx-sidebar-nav-active:hover,
  .eterx-sidebar-shell .eterx-sidebar-nav-active:active,
  .eterx-sidebar-shell .eterx-sidebar-nav-active:focus-visible {
    border: 1px solid transparent !important;
    border-color: transparent !important;
    outline: none !important;
    box-shadow: none !important;
    transform: none !important;
    filter: none !important;
    transition: none !important;
    will-change: auto !important;
    --tw-ring-offset-shadow: 0 0 transparent !important;
    --tw-ring-shadow: 0 0 transparent !important;
  }

  .eterx-sidebar-shell .eterx-sidebar-nav-item::before,
  .eterx-sidebar-shell .eterx-sidebar-nav-item::after,
  .eterx-sidebar-shell .eterx-sidebar-new-chat::before,
  .eterx-sidebar-shell .eterx-sidebar-new-chat::after {
    content: none !important;
    display: none !important;
  }

  .eterx-sidebar-new-chat-tool {
    color: var(--sidebar-muted-text);
  }

  .eterx-sidebar-new-chat-tool:hover {
    color: var(--sidebar-hover-text);
  }

  .eterx-sidebar-new-chat-tool:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: -2px;
  }

  .eterx-sidebar-focus-toggle[aria-pressed="true"] {
    color: var(--sidebar-status-blue);
  }

  /* Settings follows the same quiet interaction language as primary nav. */
  .eterx-sidebar-shell .eterx-sidebar-settings-footer::before {
    content: '';
    position: absolute;
    inset: -14px 0 auto;
    height: 14px;
    background: linear-gradient(to top, var(--sidebar-bg), transparent);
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
    background: var(--frosted-background) !important;
    -webkit-backdrop-filter: var(--frosted-filter);
    backdrop-filter: var(--frosted-filter);
    color: var(--sidebar-hover-text) !important;
  }

  :root[data-theme] .eterx-sidebar-shell .eterx-sidebar-settings-trigger:focus-visible {
    outline: 2px solid var(--composer-focus) !important;
    outline-offset: 2px;
  }

  :root[data-theme] .eterx-tooltip-card.eterx-sidebar-settings-tooltip {
    background: var(--frosted-background) !important;
    -webkit-backdrop-filter: var(--frosted-filter);
    backdrop-filter: var(--frosted-filter);
    color: var(--foreground) !important;
    box-shadow: var(--composer-menu-shadow) !important;
  }

  /* The open desktop shell has a 32px geometry buffer behind the workspace.
     Keep it continuous with the real sidebar; the transparent workspace lane
     can then reveal Recents without placing a white block over the feed. */
  :root[data-theme="light"] .eterx-app-shell[data-sidebar-open="true"] .eterx-sidebar-shell {
    background: #F3F3F3 !important;
  }

  :root[data-theme="light"] .eterx-app-shell[data-sidebar-open="true"] .eterx-sidebar-shell > #eterx-sidebar-content {
    background: #F3F3F3 !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .eterx-sidebar-shell *,
    .eterx-sidebar-menu {
      animation-duration: 0.01ms !important;
      animation-iteration-count: 1 !important;
      transition-duration: 0.01ms !important;
      scroll-behavior: auto !important;
    }

    .eterx-sidebar-shell .eterx-sidebar-chat-title-overflow {
      animation: none !important;
      transform: none !important;
    }
  }


`;

interface ChatSession extends ChatFocusDisposition, SidebarChat {
  traceLogs: any[];
  modelSelection?: string;
}

type ChatActionKind = 'copy' | 'window' | 'snooze' | 'resume';

interface SidebarProps {
  isOpen: boolean;
  titlebarExternal?: boolean;
  setIsOpen: (open: boolean) => void;
  createNewChat: (projectPath?: string) => void;
  chatScope: ChatScope;
  onChatScopeChange: (scope: ChatScope) => void;
  chats: ChatSession[];
  liveChatLedger: LiveChatLedger;
  focusGroup: FocusGroup | null;
  onFocusGroupChange: (group: FocusGroup | null) => void;
  onSetChatSettled: (id: string, settled: boolean) => void;
  focusedQuestion?: FocusQuestionTarget | null;
  onOpenFocusQuestion: (target: FocusQuestionTarget, trigger: HTMLButtonElement) => void;
  onOpenFocusTask: (task: ScheduledTaskRecord) => void;
  onScheduleInChat: (chatId: string) => void;
  historyStatus: ChatHistoryStatus;
  retryHistory: () => void;
  activeChatId: string | null;
  additionalActiveChatIds?: Set<string> | string[];
  loadChat: (id: string) => void;
  copyChat: (id: string) => Promise<void>;
  openChatWindow: (id: string) => Promise<void>;
  deleteChat: (id: string) => void;
  deleteChats?: (ids: string[]) => void;
  renameChat: (id: string, newTitle: string) => void;
  toggleFavorite: (id: string) => void;
  moveChatToProject: (id: string, path: string | null) => void;
  onSearchClick: () => void;
  activeView: ActiveView;
  setActiveView: (view: 'chat') => void;
  runningChats?: Set<string>;
  unreadChats?: Set<string>;
  onSettingsClick?: () => void;
  isThinking?: boolean;
}

export const Sidebar = React.memo<SidebarProps>(
  ({
    isOpen, titlebarExternal = false, setIsOpen, createNewChat, chatScope: selectedChatScope, onChatScopeChange, chats, historyStatus, retryHistory, activeChatId, additionalActiveChatIds, loadChat, copyChat, openChatWindow, deleteChat, deleteChats, renameChat, toggleFavorite, moveChatToProject, onSearchClick, activeView, setActiveView, runningChats, unreadChats, onSettingsClick, isThinking,
    liveChatLedger, focusGroup, onFocusGroupChange, onSetChatSettled, focusedQuestion, onOpenFocusQuestion, onOpenFocusTask, onScheduleInChat,
}) => {
  const reduceMotion = useReducedMotion();
  const [menuState, setMenuState] = React.useState<{
    id: string;
    rowKey: string;
    x: number;
    y: number;
    anchoredToButton?: boolean;
    snoozeRunId?: string;
  } | null>(null);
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
    setDestinationMenu(null);
    try {
      await action(id);
      setMenuState(current => current?.id === id ? null : current);
      if (kind === 'snooze' || kind === 'resume') restoreChatMenuFocus(menuState?.rowKey);
    } catch (error) {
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
  const [focusShelves, setFocusShelves] = React.useState({ pinned: true, working: false, snoozed: false, settled: false });
  const focusShelvesChanged = React.useRef(false);
  const focusDeviceName = useFocusDeviceName(focusMode && isOpen);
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
  const chatScope = focusMode ? RECENTS_CHAT_SCOPE : selectedChatScope;
  const selectedProjectPath = chatScope.kind === 'project' ? chatScope.path : null;
  const selectedImportFolder = chatScope.kind === 'folder' ? chatScope.name : null;
  const [navigationPreferences, setNavigationPreferences] = React.useState<SidebarPreferences>(DEFAULT_SIDEBAR_PREFERENCES);
  const [recentProjects, setRecentProjects] = React.useState<RecentProject[]>([]);
  const [navigationEdit, setNavigationEdit] = React.useState<SidebarEdit | null>(null);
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
  const chatMenuRef = React.useRef<HTMLDivElement>(null);
  const snoozeTriggerRef = React.useRef<HTMLButtonElement>(null);
  const returnFocusToSnooze = React.useRef(false);
  const destinationTriggerRefs = React.useRef<Record<ChatDestinationKind, HTMLButtonElement | null>>({ project: null, section: null });
  const destinationMenuRef = React.useRef<HTMLDivElement>(null);
  const destinationListRef = React.useRef<HTMLDivElement>(null);
  const destinationCloseTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [destinationMenu, setDestinationMenu] = React.useState<(ChatDestinationPlacement & { kind: ChatDestinationKind }) | null>(null);
  const destinationKind = destinationMenu?.kind;
  const [destinationSearch, setDestinationSearch] = React.useState('');
  const keepDestinationMenuOpen = React.useCallback(() => {
    if (destinationCloseTimer.current) clearTimeout(destinationCloseTimer.current);
    destinationCloseTimer.current = null;
  }, []);
  const returnToChatActions = () => {
    keepDestinationMenuOpen();
    setDestinationMenu(null);
    if (destinationKind) window.requestAnimationFrame(() => destinationTriggerRefs.current[destinationKind]?.focus());
  };
  const scheduleDestinationMenuClose = () => {
    if (destinationMenu?.side === 'stacked') return;
    keepDestinationMenuOpen();
    destinationCloseTimer.current = setTimeout(() => {
      destinationCloseTimer.current = null;
      const panel = destinationMenuRef.current;
      const trigger = destinationKind && destinationTriggerRefs.current[destinationKind];
      if (panel?.contains(document.activeElement) || panel?.matches(':hover') || (trigger && trigger.matches(':hover'))) return;
      setDestinationMenu(null);
    }, 180);
  };
  const focusDestinationMenu = React.useCallback(() => {
    const panel = destinationMenuRef.current;
    const target = panel?.querySelector<HTMLInputElement>('input[data-menu-autofocus]')
      ?? panel?.querySelector<HTMLButtonElement>('button[role="menuitemradio"][aria-checked="true"]')
      ?? panel?.querySelector<HTMLButtonElement>('button[role="menuitemradio"]');
    target?.focus();
  }, []);
  const openDestinationMenu = (kind: ChatDestinationKind, enterMenu: boolean) => {
    keepDestinationMenuOpen();
    const trigger = destinationTriggerRefs.current[kind];
    const parent = chatMenuRef.current;
    if (!trigger || !parent) return;
    const placement = getChatDestinationPlacement(
      parent.getBoundingClientRect(), trigger.getBoundingClientRect().top,
      destinationMenuRef.current?.offsetHeight ?? 0, window.innerWidth, window.innerHeight,
    );
    // Replacing the action list requires an explicit click or key press.
    if (!enterMenu && placement.side === 'stacked') return;
    setDestinationMenu(previous => previous?.kind === kind ? previous : { ...placement, kind });
    if (destinationKind !== kind) setDestinationSearch('');
    if (enterMenu) window.requestAnimationFrame(focusDestinationMenu);
  };
  React.useLayoutEffect(() => {
    setDestinationMenu(null);
    setDestinationSearch('');
    return keepDestinationMenuOpen;
  }, [keepDestinationMenuOpen, menuState]);
  const chatMenuButtonRefs = React.useRef<Record<string, HTMLButtonElement | null>>({});
  const closeChatMenuFromTab = (rowKey: string) => {
    // Let the browser continue tabbing from the sidebar trigger instead of the portal.
    chatMenuButtonRefs.current[rowKey]?.focus({ preventScroll: true });
    setMenuState(null);
  };
  const closeSnoozeMenu = () => {
    returnFocusToSnooze.current = true;
    setMenuState(current => current ? { ...current, snoozeRunId: undefined } : current);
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
  const moveQuery = destinationSearch.trim().toLowerCase();
  const matchingMoveProjects = projectOptions.filter(project => project.label.toLowerCase().includes(moveQuery) || project.path.toLowerCase().includes(moveQuery));
  const moveCurrentPath = destinationMenu ? chatWorkspaceKey(chats.find(chat => chat.id === menuState?.id)?.workspacePath) : '';
  const matchingSections = destinationKind === 'section' ? Array.from(navigationPreferences.sections)
    .filter(([, name]) => name.toLowerCase().includes(moveQuery)) : [];
  const scopeQuery = scopeSearch.trim().toLowerCase();
  const matchingScopeProjects = projectOptions.filter(project => project.label.toLowerCase().includes(scopeQuery) || project.path.toLowerCase().includes(scopeQuery));
  const matchingScopeFolders = importFolders.filter(folder => folder.toLowerCase().includes(scopeQuery));
  const destinationMenuStacked = destinationMenu?.side === 'stacked';
  React.useLayoutEffect(() => {
    if (!destinationKind) return;
    const panel = destinationMenuRef.current;
    const trigger = destinationTriggerRefs.current[destinationKind];
    const parent = chatMenuRef.current;
    if (!panel || !trigger || !parent) return;
    const reposition = () => {
      const next = getChatDestinationPlacement(
        parent.getBoundingClientRect(), trigger.getBoundingClientRect().top,
        panel.offsetHeight, window.innerWidth, window.innerHeight,
      );
      setDestinationMenu(previous => previous && (
        previous.side !== next.side || previous.left !== next.left || previous.top !== next.top
        || previous.width !== next.width || previous.maxHeight !== next.maxHeight
      ) ? { ...next, kind: destinationKind } : previous);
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
  }, [chatMenuPosition, destinationKind]);

  React.useLayoutEffect(() => {
    if (destinationMenuStacked && !destinationMenuRef.current?.contains(document.activeElement)) focusDestinationMenu();
  }, [focusDestinationMenu, destinationMenuStacked]);

  const activeProject = React.useMemo(
    () => projectOptions.find(project => chatWorkspaceKey(project.path) === chatWorkspaceKey(selectedProjectPath)) || null,
    [projectOptions, selectedProjectPath],
  );
  const scopeLabel = focusMode ? 'Focus mode' : selectedImportFolder || activeProject?.label || 'All chats';
  const ScopeIcon = focusMode ? ListFilter : chatScope.kind === 'recents' ? History : FolderClosed;
  const ScopeChevron = scopeMenuOpen ? ChevronUp : ChevronDown;
  const { groups: focusGroups, details: focusDetails, unlinkedTasks, taskStates, getWorkspace } = useSidebarFocus({
    enabled: focusMode, ledger: liveChatLedger, chats, chatScope, runningChats,
  });
  const focusExitStatuses = React.useMemo(() => {
    const statuses = new Map<string, FocusStatus | undefined>();
    focusDetails.forEach((value, id) => statuses.set('chat:' + id, value.status));
    taskStates.forEach((value, id) => statuses.set('task:' + id, value.status));
    return statuses;
  }, [focusDetails, taskStates]);
  const preserveFocusRows = (key: string, rows: React.ReactNode) => focusMode ? (
    <AnimatePresence key={key} custom={focusExitStatuses} initial={false}>{rows}</AnimatePresence>
  ) : rows;
  const activeChatIds = React.useMemo(() => (
    activeView === 'chat' ? new Set([activeChatId, ...(additionalActiveChatIds ?? [])]) : new Set<string | null>()
  ), [activeChatId, activeView, additionalActiveChatIds]);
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
  const displayedChats = React.useMemo(() => (
    focusMode ? focusSections.flatMap(section => section.chats) : navigation.selectableChats
  ), [navigation.selectableChats, focusMode, focusSections]);
  const focusGroupButtons = React.useRef<Partial<Record<FocusGroup, HTMLButtonElement | null>>>({});
  const menuChat = menuState ? chats.find(chat => chat.id === menuState.id) : undefined;
  const menuChatPinned = menuChat ? navigationPreferences.pinnedChats.has(menuChat.id) : false;
  const menuChatArchived = menuChat ? navigationPreferences.archivedChats.has(menuChat.id) : false;
  const menuChatSection = menuChat ? navigationPreferences.chatSections.get(menuChat.id) ?? '' : '';
  const menuFocusChat = focusMode && menuState ? focusDetails.get(menuState.id) : undefined;
  const showRunOptions = Boolean(menuState && runningChats?.has(menuState.id));
  const liveMenuChat = useLiveChat(showRunOptions ? liveChatLedger : undefined, menuState?.id || '');
  const menuRun = liveMenuChat ? readFocusTrace(liveMenuChat.traceLogs) : undefined;
  const menuRunId = menuRun?.snoozableRunId;
  const [visibleChatCount, setVisibleChatCount] = React.useState(CHAT_RENDER_BATCH);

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
    if (!menuState) {
      returnFocusToSnooze.current = false;
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      const menu = chatMenuRef.current;
      const snoozeTrigger = returnFocusToSnooze.current ? snoozeTriggerRef.current : null;
      returnFocusToSnooze.current = false;
      const firstAction = menu?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
      (snoozeTrigger && !snoozeTrigger.disabled ? snoozeTrigger : firstAction ?? menu)?.focus();
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [menuState]);

  const restoreChatMenuFocus = React.useCallback((rowKey: string | undefined) => {
    if (!rowKey) return;
    window.requestAnimationFrame(() => (chatMenuButtonRefs.current[rowKey] ?? scopeMenuTriggerRef.current)?.focus({ preventScroll: true }));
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

  React.useEffect(() => {
    const intervalId = window.setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => window.clearInterval(intervalId);
  }, []);

  React.useEffect(() => {
    const restoreWidth = () => {
      const storedWidth = Number(appStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY));
      if (Number.isFinite(storedWidth) && storedWidth >= SIDEBAR_MIN_WIDTH && storedWidth <= SIDEBAR_MAX_WIDTH) {
        if (storedWidth === SIDEBAR_LEGACY_DEFAULT_WIDTH) {
          const upgradedWidth = getAdaptiveSidebarDefault(window.innerWidth);
          appStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(upgradedWidth));
          resizeCurrentWidthRef.current = upgradedWidth;
          setSidebarWidth(upgradedWidth);
          return;
        }
        const nextWidth = clampSidebarWidth(storedWidth);
        resizeCurrentWidthRef.current = nextWidth;
        setSidebarWidth(nextWidth);
        return;
      }
      const adaptiveWidth = getAdaptiveSidebarDefault(window.innerWidth);
      resizeCurrentWidthRef.current = adaptiveWidth;
      setSidebarWidth(adaptiveWidth);
    };
    restoreWidth();
    void appStorageReady.then(restoreWidth);
  }, []);

  React.useEffect(() => {
    const responsiveMin = getSidebarViewportMin(viewportWidth);
    const responsiveMax = getSidebarViewportMax(viewportWidth);
    setSidebarWidth(current => Math.min(responsiveMax, Math.max(responsiveMin, current)));
  }, [viewportWidth]);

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
        const adaptiveWidth = getAdaptiveSidebarDefault(window.innerWidth);
        resizeCurrentWidthRef.current = adaptiveWidth;
        setSidebarWidth(adaptiveWidth);
        setIsResizingSidebar(false);
        setIsOpen(false);
        return;
      }

      setIsResizingSidebar(false);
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
  const dragPointerXRef = React.useRef<number | null>(null);
  const dragPointerYRef = React.useRef<number | null>(null);
  const lastDragTouchedChatRef = React.useRef<string | null>(null);
  const selectedChatIdsRef = React.useRef<Set<string>>(new Set());
  const dragSelectStateRef = React.useRef<boolean>(true);
  const dragEdgeStateRef = React.useRef<{ direction: 'up' | 'down' | null; enteredAt: number }>({ direction: null, enteredAt: 0 });

  const [isProjectPending, startProjectTransition] = React.useTransition();

  const [editingChatRow, setEditingChatRow] = React.useState<string | null>(null);
  const [editTitle, setEditTitle] = React.useState('');

  const [isSelectMode, setIsSelectMode] = React.useState(false);
  const [selectedChatIds, setSelectedChatIds] = React.useState<Set<string>>(new Set());
  const [showDeleteConfirm, setShowDeleteConfirm] = React.useState(false);
  const [isDeleting, setIsDeleting] = React.useState(false);

  // Smart drag selection states
  const [isDragSelecting, setIsDragSelecting] = React.useState(false);
  const [dragSelectState, setDragSelectState] = React.useState<boolean>(true);
  const previousChatScopeRef = React.useRef<ChatScope | null>(null);
  const previousFocusGroupRef = React.useRef<FocusGroup | null>(null);
  const revealedActiveChatRef = React.useRef<string | null>(null);
  const activeFocusGroup = activeChatId ? focusDetails.get(activeChatId)?.group : undefined;

  React.useEffect(() => {
    const activeSection = activeFocusGroup ? focusSections.find(section => section.id === activeFocusGroup)?.chats ?? [] : displayedChats;
    const activeIndex = activeChatId ? activeSection.findIndex(chat => chat.id === activeChatId) : -1;
    const requiredCount = Math.max(CHAT_RENDER_BATCH, Math.ceil((activeIndex + 1) / CHAT_RENDER_BATCH) * CHAT_RENDER_BATCH);
    if (previousChatScopeRef.current !== chatScope || previousFocusGroupRef.current !== focusGroup) {
      previousChatScopeRef.current = chatScope;
      previousFocusGroupRef.current = focusGroup;
      revealedActiveChatRef.current = null;
      setVisibleChatCount(requiredCount);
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
  }, [activeChatId, activeFocusGroup, chatScope, displayedChats, focusGroup, focusSections, visibleChatCount]);

  React.useEffect(() => {
    if (!isOpen || !activeChatId || activeView !== 'chat') {
      revealedActiveChatRef.current = null;
      return;
    }
    const revealKey = (activeFocusGroup ?? 'recents') + ':' + activeChatId;
    if (revealedActiveChatRef.current === revealKey) return;
    const list = chatListRef.current;
    const row = list && Array.from(list.querySelectorAll<HTMLElement>('[data-chat-id]:not([data-focus-leaving] *)'))
      .find(element => element.dataset.chatId === activeChatId);
    const container = row?.closest<HTMLElement>(CHAT_SCROLL_SELECTOR);
    if (!container || !row) return;
    const top = row.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    if (top < container.scrollTop) container.scrollTop = top;
    else if (top + row.offsetHeight > container.scrollTop + container.clientHeight) {
      container.scrollTop = top + row.offsetHeight - container.clientHeight;
    }
    revealedActiveChatRef.current = revealKey;
  }, [activeChatId, activeFocusGroup, activeView, chatScope, displayedChats, focusGroup, isOpen, visibleChatCount]);

  const isNewChatActive = activeView === 'chat' && !activeChatId;
  const [glassClick, setGlassClick] = React.useState<{ key: string; x: number; y: number; tick: number } | null>(null);
  const glassClickTimeoutRef = React.useRef<number | null>(null);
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
    resizeCurrentWidthRef.current = nextWidth;
    setSidebarWidth(nextWidth);
    appStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(nextWidth));
  }, [isMobile, sidebarWidth, viewportWidth]);

  React.useEffect(() => {
    selectedChatIdsRef.current = selectedChatIds;
  }, [selectedChatIds]);

  React.useEffect(() => {
    dragSelectStateRef.current = dragSelectState;
  }, [dragSelectState]);

  const triggerGlassClick = React.useCallback((event: React.MouseEvent<HTMLElement> | React.PointerEvent<HTMLElement>, key: string) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const tick = Date.now();
    setGlassClick({
      key,
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      tick,
    });

    if (glassClickTimeoutRef.current !== null) window.clearTimeout(glassClickTimeoutRef.current);
    glassClickTimeoutRef.current = window.setTimeout(() => {
      setGlassClick(current => (current?.tick === tick ? null : current));
    }, 1000);
  }, []);

  const glassClickClass = React.useCallback((key: string) => (
    glassClick?.key === key ? 'eterx-sidebar-glass-clicked' : ''
  ), [glassClick]);

  const glassClickStyle = React.useCallback((key: string): React.CSSProperties | undefined => {
    if (glassClick?.key !== key) return undefined;
    return {
      '--eterx-click-x': `${ glassClick.x }px`,
      '--eterx-click-y': `${ glassClick.y }px`,
    } as React.CSSProperties;
  }, [glassClick]);

  React.useEffect(() => () => {
    if (glassClickTimeoutRef.current !== null) window.clearTimeout(glassClickTimeoutRef.current);
  }, []);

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
        if (showDeleteConfirm || isSelectMode || menuState) {
          KeyboardEvent.preventDefault();
          const openMenuRow = menuState?.rowKey;
          setMenuState(null);
          if (showDeleteConfirm) setShowDeleteConfirm(false);
          else if (isSelectMode) exitSelectMode();
          else restoreChatMenuFocus(openMenuRow);
        }
      }

      if ((KeyboardEvent.ctrlKey || KeyboardEvent.metaKey) && KeyboardEvent.key.toLowerCase() === 'a' && isSelectMode) {
        KeyboardEvent.preventDefault();
        handleSelectAllToggle();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [exitSelectMode, handleSelectAllToggle, isSelectMode, menuState, restoreChatMenuFocus, showDeleteConfirm]);

  const handleBulkDelete = () => {
    if (isDeleting) return;
    const idsToDelete = [...selectedChatIds].filter(id => displayedChats.some(chat => chat.id === id));
    if (idsToDelete.length === 0) {
      setShowDeleteConfirm(false);
      setIsSelectMode(false);
      commitSelectedChatIds(new Set());
      return;
    }

    setIsDeleting(true);

    if (deleteChats) deleteChats(idsToDelete);
    else idsToDelete.forEach(id => deleteChat(id));

    window.setTimeout(() => {
      commitSelectedChatIds(new Set());
      setIsDeleting(false);
      setShowDeleteConfirm(false);
      setIsSelectMode(false);
    }, 180);
  };

  const handleScopeSelect = (scope: ChatScope) => {
    closeScopeMenu(true);
    changeFocusGroup(null);
    startProjectTransition(() => onChatScopeChange(scope));
  };

  const toggleFocusMode = () => {
    changeFocusGroup(focusMode ? null : 'attention');
  };

  const renderDestinationTrigger = (kind: ChatDestinationKind) => {
    const isOpen = destinationKind === kind;
    const Icon = kind === 'project' ? FolderClosed : LayoutList;
    const Chevron = isOpen && destinationMenu?.side === 'left' ? ChevronLeft : ChevronRight;
    return (
      <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={isOpen}
        ref={element => { destinationTriggerRefs.current[kind] = element; }}
        disabled={chatActionPending} aria-controls={isOpen ? 'sidebar-chat-destination-menu' : undefined}
        data-active={isOpen || undefined} className="eterx-sidebar-action-item"
        onPointerEnter={event => {
          if (event.pointerType === 'mouse' && !chatActionPending) openDestinationMenu(kind, false);
        }}
        onPointerLeave={event => {
          if (event.pointerType === 'mouse' && isOpen) scheduleDestinationMenuClose();
        }}
        onClick={() => openDestinationMenu(kind, true)}
        onKeyDown={event => {
          if (event.key !== 'ArrowRight') return;
          event.preventDefault();
          event.stopPropagation();
          openDestinationMenu(kind, true);
        }}>
        <Icon strokeWidth={1.75} aria-hidden="true" /> {kind === 'project' ? 'Move to project' : 'Section'}
        <Chevron className="eterx-sidebar-action-trailing" strokeWidth={1.75} aria-hidden="true" />
      </button>
    );
  };

  const closeAfterDestinationChoice = () => {
    setDestinationMenu(null);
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

  const renderChatSections = (renderChatRow: (chat: ChatSession, listId?: string) => React.ReactNode) => {
    const renderRemainingChats = (chatCount: number) => chatCount > visibleChatCount && (
      <div className="px-3 py-2 text-center text-[11px] text-[var(--sidebar-muted-text)]">
        Scroll for {chatCount - visibleChatCount} older chats
      </div>
    );
    if (!focusMode) {
      if (isSelectMode) return displayedChats.slice(0, visibleChatCount).map(chat => renderChatRow(chat));
      return <SidebarHistory model={navigation} preferences={navigationPreferences} activeChatIds={activeChatIds}
        runningChats={runningChats} onEdit={setNavigationEdit} onScope={handleScopeSelect}
        onCreate={path => { createNewChat(path); setActiveView('chat'); }} renderChat={renderChatRow} />;
    }

    const renderFocusRows = (section: typeof focusSections[number]) => (
      <>
        {preserveFocusRows('tasks', !isSelectMode && section.tasks.map(task => (
          <FocusTaskRow
            key={task.id}
            task={task}
            workspace={getWorkspace(task)}
            status={taskStates.get(task.id)?.status}
            deviceName={focusDeviceName}
            now={now}
            onOpen={onOpenFocusTask}
          />
        )))}
        {preserveFocusRows('chats', section.chats.slice(0, visibleChatCount).map(chat => renderChatRow(chat)))}
        {renderRemainingChats(section.chats.length)}
      </>
    );

    const renderFocusShelf = (section: typeof focusSections[number]) => {
      const { id: shelf, expanded, label, count, empty } = section;
      if (shelf === 'attention' || (count === 0 && shelf !== 'settled')) return null;
      const sectionId = 'eterx-sidebar-focus-' + shelf;
      return (
        <section key={shelf} className="eterx-sidebar-focus-shelf">
          <button
            ref={button => { focusGroupButtons.current[shelf] = button; }}
            type="button"
            aria-expanded={expanded}
            aria-controls={sectionId}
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
            <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          </button>
          <div
            id={sectionId}
            className="eterx-sidebar-focus-scroll"
            data-sidebar-chat-scroll
            onScroll={event => handleChatScroll(event, section.chats.length)}
            hidden={!expanded && section.chats.length === 0}
          >
            {expanded && count === 0 && (
              <p className="px-3 py-2 text-[12.5px] text-[var(--sidebar-muted-text)]">{empty}</p>
            )}
            {renderFocusRows(section)}
          </div>
        </section>
      );
    };

    const pinned = focusSections.find(section => section.id === 'pinned');
    const attention = focusSections.find(section => section.id === 'attention')!;
    const shelves = focusSections.filter(section => section.id !== 'pinned' && section.id !== 'attention');
    return (
      <>
        {pinned && renderFocusShelf(pinned)}
        <div
          className="eterx-sidebar-focus-scroll eterx-sidebar-focus-attention"
          data-sidebar-chat-scroll
          onScroll={event => handleChatScroll(event, attention.chats.length)}
        >
          {renderFocusRows(attention)}
        </div>
        <div className="eterx-sidebar-focus-shelves">
          {shelves.map(renderFocusShelf)}
        </div>
      </>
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
        className="eterx-sidebar-shell relative bg-[var(--sidebar-bg)] shadow-none flex flex-col shrink-0 z-[100] h-full overflow-hidden [-webkit-app-region:no-drag]"
      >
        {!focusMode && (
          <div className="eterx-sidebar-sheen pointer-events-none absolute inset-0 bg-transparent overflow-hidden">
            <div
              className="ambient-glow-layer ambient-glow-idle absolute inset-0"
              style={{ animationPlayState: isThinking ? 'paused' : 'running' }}
            />
            <div
              className={`absolute inset-0 transition-opacity duration-[3000ms] ease-in-out ${isThinking ? 'opacity-100' : 'opacity-0'}`}
            >
              <div
                className="ambient-glow-layer ambient-glow-thinking absolute inset-0"
                style={{ animationPlayState: isThinking ? 'running' : 'paused' }}
              />
            </div>
          </div>
        )}

        <div id="eterx-sidebar-content" className="relative z-10 flex flex-col h-full w-full overflow-hidden">
          {titlebarExternal ? (
            <div aria-hidden="true" className="eterx-sidebar-topbar eterx-mac-sidebar-topbar-spacer shrink-0" />
          ) : (
            <div className="eterx-sidebar-topbar h-[var(--eterx-shell-topbar-height)] px-3 tracking-tight flex items-center justify-start [-webkit-app-region:drag]">
              <Tooltip text={isOpen ? "Close sidebar" : "Open sidebar"} side="right">
                <button
                  type="button"
                  onMouseDown={(e) => { e.stopPropagation(); triggerGlassClick(e, 'sidebar-toggle'); }}
                  onMouseEnter={() => setToggleHovered(true)}
                  onMouseLeave={() => setToggleHovered(false)}
                  onFocus={() => setToggleHovered(true)}
                  onBlur={() => setToggleHovered(false)}
                  onClick={(e) => { e.stopPropagation(); setIsOpen(!isOpen); }}
                  aria-label={isOpen ? "Close sidebar" : "Open sidebar"}
                  aria-expanded={isOpen}
                  aria-controls="eterx-sidebar-content"
                  style={glassClickStyle('sidebar-toggle')}
                  className={`eterx-sidebar-click-surface eterx-sidebar-toggle ${ glassClickClass('sidebar-toggle') } h-8 w-8 rounded-[8px] bg-transparent transition-colors duration-150 ease-out text-[var(--sidebar-muted-text)] flex items-center justify-center cursor-pointer border border-transparent hover:bg-[var(--sidebar-toggle-hover-bg)] hover:border-transparent hover:text-[var(--sidebar-hover-text)] active:bg-[var(--sidebar-toggle-active-bg)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)] [-webkit-app-region:no-drag]`}
                >
                  <SidebarToggleIcon isOpen={isOpen} isHovered={toggleHovered} sizeClass="w-[18px] h-[18px]" />
                </button>
              </Tooltip>
              {isOpen && (
                <span className="eterx-sidebar-brand-text text-[var(--sidebar-text)] font-bold text-[19px] ml-3.5 select-none tracking-[0.01em] [-webkit-app-region:no-drag] leading-none flex items-center h-8 translate-y-[0.5px]">
                  EterX
                </span>
              )}
            </div>
          )}

          {/* Navigation Actions */}
          <nav aria-label="Chat actions" className={`px-3 pb-1 ${ isOpen ? 'pt-1.5' : 'pt-0' }`}>
            {isOpen ? (
              <div className="flex flex-col gap-1">
                <Tooltip text="Start a fresh conversation" side="right">
                  <button
                    type="button"
                    aria-current={isNewChatActive ? 'page' : undefined}
                    onMouseDown={(e) => triggerGlassClick(e, 'new-chat-expanded')}
                    onClick={() => { createNewChat(); setActiveView('chat'); }}
                    style={glassClickStyle('new-chat-expanded')}
                    className={`eterx-sidebar-click-surface eterx-sidebar-nav-item eterx-sidebar-new-chat ${ glassClickClass('new-chat-expanded') } ${ isNewChatActive ? 'eterx-sidebar-nav-active' : '' } w-full h-[38px] flex items-center rounded-[13px] bg-transparent px-3 text-[13.5px] font-medium transition-colors duration-150 ease-out group relative overflow-hidden`}
                  >
                    <span className="flex items-center gap-3 relative z-10 whitespace-nowrap">
                      <SquarePen className={`w-[16px] h-[16px] transition-colors duration-150 ease-out ${ isNewChatActive ? 'text-[var(--sidebar-active-text)]' : 'text-[var(--sidebar-icon)]' }`} strokeWidth={1.8} aria-hidden="true" />
                      New chat
                    </span>
                  </button>
                </Tooltip>
                <div className="grid grid-cols-2 gap-1">
                  <Tooltip text="Focus mode" side="right">
                    <button
                      type="button"
                      aria-label="Focus mode"
                      aria-pressed={focusMode}
                      aria-controls="eterx-sidebar-recent-chats"
                      onClick={toggleFocusMode}
                      className="eterx-sidebar-new-chat-tool eterx-sidebar-focus-toggle flex h-8 w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 text-[12px] font-medium transition-colors"
                    >
                      <ListFilter size={15} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                      <span className="truncate">Focus mode</span>
                    </button>
                  </Tooltip>
                  <Tooltip text="Search all chats · Ctrl K" side="right">
                    <button
                      type="button"
                      aria-label="Search all chats"
                      aria-haspopup="dialog"
                      onClick={onSearchClick}
                      className="eterx-sidebar-new-chat-tool flex h-8 w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 text-[12px] font-medium transition-colors"
                    >
                      <Search size={14} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
                      <span className="truncate">Search chats</span>
                    </button>
                  </Tooltip>
                </div>
              </div>
            ) : (
              // Collapsed Circular "New Chat" Button
              <Tooltip text="New chat" side="right">
                <button
                  type="button"
                  aria-current={isNewChatActive ? 'page' : undefined}
                  onMouseDown={(e) => triggerGlassClick(e, 'new-chat-collapsed')}
                  onClick={() => { createNewChat(); setActiveView('chat'); }}
                  style={glassClickStyle('new-chat-collapsed')}
                  className={`eterx-sidebar-click-surface eterx-sidebar-nav-item eterx-sidebar-new-chat ${ glassClickClass('new-chat-collapsed') } ${ isNewChatActive ? 'eterx-sidebar-nav-active' : '' } w-[38px] h-[38px] flex items-center justify-center rounded-full bg-transparent transition-colors duration-150 ease-out group relative mx-auto`}
                >
                  <SquarePen className={`w-[16px] h-[16px] transition-colors duration-150 relative z-10 ${ isNewChatActive ? 'text-[var(--sidebar-active-text)]' : 'text-[var(--sidebar-icon)]' }`} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </Tooltip>
            )}
          </nav>

          {/* Expanded chat list */}
          {isOpen ? (
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden pt-2">
              <div className="flex items-center justify-between pl-3.5 pr-1.5 mb-1.5 min-h-[26px] relative z-30">
                <div ref={scopeMenuAnchorRef} className="relative flex min-w-0 flex-1">
                  {isSelectMode ? (
                    <span className="eterx-sidebar-section-title text-[13px] font-medium text-[var(--sidebar-muted-text)] tracking-normal shrink-0 transition-colors duration-150">
                      {`${ selectedCount } selected`}
                    </span>
                  ) : (
                    <button
                      ref={scopeMenuTriggerRef}
                      type="button"
                      aria-label={`Chat scope: ${scopeLabel}`}
                      title={scopeLabel}
                      aria-haspopup="menu"
                      aria-expanded={scopeMenuOpen}
                      aria-controls={scopeMenuOpen ? scopeMenuId : undefined}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (!scopeMenuOpen) setScopeSearch('');
                        setScopeMenuOpen(open => !open);
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== 'ArrowDown') return;
                        event.preventDefault();
                        setScopeMenuOpen(true);
                      }}
                      className="eterx-sidebar-project-filter"
                    >
                      <ScopeIcon size={14} strokeWidth={1.75} aria-hidden="true" />
                      <span className="min-w-0 truncate">{scopeLabel}</span>
                      <ScopeChevron size={12} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  )}

                  {!isSelectMode && scopeMenuOpen && (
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
                      className={pickerStyles.surface}
                    >
                      {(importFolders.length > 0 || projectOptions.length > 0) && <ProjectPickerSearch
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
                          icon={<History className={pickerStyles.icon} strokeWidth={1.8} aria-hidden="true" />}
                          selected={!focusMode && chatScope.kind === 'recents'}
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
                <div className="flex shrink-0 items-center gap-1">
                  {!focusMode && !isSelectMode && (
                    <SidebarOrganizationMenu preferences={navigationPreferences} projects={projectOptions} onEdit={setNavigationEdit}
                      onOrganize={() => { if (chatScope.kind !== 'recents') handleScopeSelect(RECENTS_CHAT_SCOPE); }} />
                  )}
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
                    ) : (
                      <motion.div
                        key="select-entry"
                        initial={{ opacity: 0, scale: 0.8 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.8 }}
                        className="flex items-center gap-1"
                      >
                        <Tooltip text="Select chats" side="right">
                          <button
                            type="button"
                            aria-label="Select chats"
                            disabled={displayedChats.length === 0}
                            onMouseDown={(e) => triggerGlassClick(e, 'select-chats')}
                            onClick={(e) => { e.stopPropagation(); enterSelectMode(); }}
                            style={glassClickStyle('select-chats')}
                            className={`eterx-sidebar-click-surface ${ glassClickClass('select-chats') } h-7 w-7 inline-flex items-center justify-center rounded-[8px] border border-transparent text-[var(--sidebar-muted-text)] transition-colors hover:bg-[var(--sidebar-hover-bg)] hover:text-[var(--sidebar-hover-text)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)] disabled:pointer-events-none disabled:text-[var(--sidebar-muted-text)] disabled:opacity-45`}
                          >
                            <SquareCheck size={14} strokeWidth={1.8} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>

              <div
                id="eterx-sidebar-recent-chats"
                role={focusMode ? 'region' : undefined}
                aria-label={focusMode ? 'Focus mode threads' : undefined}
                ref={chatListRef}
                data-sidebar-chat-scroll={focusMode ? undefined : true}
                onScroll={!focusMode && isSelectMode ? event => handleChatScroll(event, displayedChats.length) : undefined}
                className={`relative z-10 min-h-0 min-w-0 flex-1 ${focusMode
                  ? 'eterx-sidebar-focus-list overflow-hidden'
                  : 'eterx-sidebar-recents-scroll eterx-scrollbar space-y-0.5 overflow-x-hidden overflow-y-auto overscroll-contain px-2'}`}
                style={{ scrollBehavior: isDragSelecting ? 'auto' : undefined }}
              >
                <ChatHistoryNotice status={historyStatus} onRetry={retryHistory}
                  className="mx-1 my-2 rounded-xl px-3 py-2 text-[var(--sidebar-muted-text)]" />
                {historyStatus === 'ready' && (focusMode ? focusSections.every(section => section.count === 0)
                  : displayedChats.length === 0 && !navigation.visibleProjects.length && !navigation.pinnedProjects.length
                    && !navigation.sections.length && !navigationPreferences.showArchivedChats) && (
                  isProjectPending ? (
                    <div role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-[var(--sidebar-muted-text)]">
                      <SidebarLoadingSpinner className="h-4 w-4" /> Switching chat view…
                    </div>
                  ) : (
                    <div className="eterx-sidebar-empty eterx-focus-list-empty px-3 py-2 text-[12.5px] text-[var(--sidebar-muted-text)]">
                      {focusMode ? FOCUS_GROUPS.find(group => group.id === 'attention')?.empty
                        : selectedImportFolder ? 'No chats in this folder yet' : selectedProjectPath ? 'No chats in this project yet' : 'No recent chats'}
                    </div>
                  )
                )}
                {renderChatSections((chat, listId = 'main') => {
                    const rowKey = `${listId}:${chat.id}`;
                    const statusId = `sidebar-chat-status-${rowKey}`;
                    const isActive = activeChatIds.has(chat.id);
                    const focusChat = focusDetails.get(chat.id);
                    const focusWorkspace = focusMode ? getWorkspace(chat) : undefined;
                    const focusCommits = focusChat?.commits ?? [];
                    const importProvider = chat.importOrigin?.provider === 'claude' ? 'anthropic'
                      : chat.importOrigin?.provider === 'codex' ? 'codex' : undefined;
                    const isWorking = focusMode ? focusChat?.group === 'working' : runningChats?.has(chat.id) ?? false;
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
                    const canSettle = focusChat && !runningChats?.has(chat.id) && canSettleFocusItem(focusChat.status);
                    const focusActions = focusChat && !isSelectMode && (task || canSettle) ? (
                      <FocusRowActions
                        task={task}
                        onViewTask={onOpenFocusTask}
                        settled={focusChat.group === 'settled'}
                        onSettle={canSettle ? async () => {
                          const settled = focusChat.group !== 'settled';
                          if (task) await updateScheduledTaskFocus(task.id, { action: settled ? 'settle' : 'restore' });
                          onSetChatSettled(chat.id, settled);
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
                      <input
                        autoFocus
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        onBlur={() => {
                          if (editTitle.trim() && editTitle !== chat.title) renameChat(chat.id, editTitle.trim());
                          setEditingChatRow(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            if (editTitle.trim() && editTitle !== chat.title) renameChat(chat.id, editTitle.trim());
                            setEditingChatRow(null);
                          } else if (e.key === 'Escape') {
                            setEditingChatRow(null);
                          }
                        }}
                        className={focusMode ? 'eterx-sidebar-focus-title-input'
                          : 'bg-transparent border-none outline-hidden text-[var(--sidebar-strong-text)] font-medium w-full text-[13px] leading-normal relative z-10 p-0 m-0'}
                        onClick={(e) => e.stopPropagation()}
                      />
                    ) : focusMode ? (
                      <>
                        <FocusRowTitle title={chat.title} />
                        {chat.isFavorite && <Star className="size-3 shrink-0 text-yellow-500/90" aria-hidden="true" />}
                      </>
                    ) : (
                      // Key by the actual title so replacement fully
                      // discards the temporary marquee measurement and
                      // animation state instead of painting both states.
                      <ChatTitleMarquee
                        key={`${chat.id}:${chat.title}`}
                        title={chat.title}
                        isFavorite={chat.isFavorite}
                      />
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
                        onMouseDown={focusMode ? undefined : (e) => triggerGlassClick(e, `chat-menu-${rowKey}`)}
                        style={focusMode ? undefined : glassClickStyle(`chat-menu-${rowKey}`)}
                        className={focusMode ? 'eterx-sidebar-focus-options'
                          : `eterx-sidebar-click-surface eterx-sidebar-chat-menu-button ${ glassClickClass(`chat-menu-${rowKey}`) } absolute inset-0 z-20 flex items-center justify-center rounded-[8px] transition-opacity duration-150 ease-out focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)] ${ isMenuOpen ? 'opacity-100 text-[var(--sidebar-active-text)]' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 text-[var(--sidebar-muted-text)]' }`}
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

                    const row = (
                      <div
                        key={chat.id}
                        role="button"
                        tabIndex={0}
                        aria-label={`Open chat ${ chat.title }${ focusChat?.status ? ', ' + focusChat.status : isWorking ? ', working' : hasUnread ? ', unread agent update' : '' }`}
                        aria-describedby={!focusMode && !isSelectMode ? statusId : undefined}
                        aria-pressed={isSelectMode ? isSelected : undefined}
                        onPointerDown={(e) => {
                          if (!focusMode) triggerGlassClick(e, `chat-${rowKey}`);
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
                          }
                        }}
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
                        data-chat-id={chat.id}
                        data-focus-status={focusStatus}
                        data-focus-unread={focusMode && hasUnread ? 'true' : undefined}
                        data-menu-open={isMenuOpen ? 'true' : undefined}
                        aria-current={isActive && !isSelectMode ? 'page' : undefined}
                        onClick={(event) => {
                          // Portaled row actions must not activate the conversation.
                          if (!isSelectMode && event.currentTarget.contains(event.target as Node)) {
                            loadChat(chat.id); setActiveView('chat');
                          }
                        }}
                        onKeyDown={(event) => {
                          if (event.target !== event.currentTarget) return;
                          if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) && !isSelectMode) {
                            event.preventDefault();
                            chatMenuButtonRefs.current[rowKey]?.click();
                            return;
                          }
                          if (event.key !== 'Enter' && event.key !== ' ') return;
                          event.preventDefault();
                          if (isSelectMode) {
                            applyChatSelection(chat.id, !isSelected);
                            return;
                          }
                          loadChat(chat.id);
                          setActiveView('chat');
                        }}
                        style={focusMode ? undefined : glassClickStyle(`chat-${rowKey}`)}
                        className={focusMode
                          ? `eterx-sidebar-focus-row ${isSelectMode ? 'select-none touch-none' : ''}`
                          : `eterx-sidebar-click-surface eterx-sidebar-chat-row ${ glassClickClass(`chat-${rowKey}`) }
                            w-full min-h-[38px] text-left px-3 transition-colors duration-150 ease-out flex items-center group cursor-pointer
                            text-[13px] leading-normal rounded-[10px] border border-transparent relative z-0 overflow-hidden
                            ${ isActive && !isSelectMode ? 'eterx-sidebar-chat-active bg-[var(--sidebar-active-bg)] text-[var(--sidebar-active-text)] font-medium' : 'text-[var(--sidebar-text)]' }
                            ${ hasUnread && !isSelectMode ? 'eterx-sidebar-chat-unread' : '' }
                            ${ isSelectMode && isSelected ? 'eterx-sidebar-chat-selected bg-[var(--sidebar-active-bg)] text-[var(--sidebar-active-text)]' : '' }
                            ${ isSelectMode ? 'select-none touch-none' : '' }`}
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
                            workspace={focusWorkspace}
                            status={focusStatus}
                            age={timeLabel}
                            date={updatedTime}
                            title={chatTitle}
                            deviceName={focusDeviceName}
                            startedAt={focusChat?.startedAt}
                            actions={focusActions}
                            input={focusInput}
                            model={focusChat?.model}
                            fallback={importProvider}
                            options={!isSelectMode ? chatOptionsButton : undefined}
                            commits={!isSelectMode ? focusCommits : undefined}
                          />
                        ) : (
                          <>
                            <div className="eterx-sidebar-chat-content relative z-10 flex min-w-0 flex-1 items-center py-1">
                              {chatTitle}
                            </div>

                            {!isSelectMode && (
                              <div className="eterx-sidebar-chat-meta ml-1.5 flex shrink-0 items-center justify-end relative z-10">
                                {chat.importOrigin && <ImportOriginMark origin={chat.importOrigin} folder={chat.importFolder} />}
                                {hasUnread && <span className="eterx-sidebar-unread-dot" title="Unread agent update" aria-hidden="true" />}
                                <SidebarChatQuestion chatId={chat.id} statusId={statusId} title={chat.title}
                                  ledger={liveChatLedger} focusedQuestion={focusedQuestion} onOpenQuestion={onOpenFocusQuestion} />
                                {!isArchived && (
                                  <button type="button" className="eterx-sidebar-chat-pin" aria-pressed={isPinned}
                                    aria-label={isPinned ? 'Unpin chat' : 'Pin chat'} title={isPinned ? 'Unpin chat' : 'Pin chat'}
                                    onPointerDown={event => event.stopPropagation()}
                                    onClick={event => {
                                      event.stopPropagation();
                                      setSidebarEntries('pinned-chat', [chat.id], isPinned ? null : '1');
                                    }}>
                                    {isPinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
                                  </button>
                                )}
                                <div className="relative w-7 h-7 shrink-0 flex items-center justify-center">
                                  {isWorking ? (
                                    <span
                                      className="eterx-sidebar-chat-time absolute inset-0 flex items-center justify-center pointer-events-none"
                                      title="Working"
                                      aria-hidden="true"
                                    ><SidebarLoadingSpinner className="size-3.5" /></span>
                                  ) : !hasUnread && timeLabel && (
                                    <span
                                      className="eterx-sidebar-chat-time tabular-nums transition-opacity duration-150 absolute inset-0 flex items-center justify-center pointer-events-none whitespace-nowrap"
                                      title={updatedTime}
                                    >{timeLabel}</span>
                                  )}
                                  {chatOptionsButton}
                                </div>
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    );
                    return focusWorkspace ? (
                      <FocusChatHover
                        key={chat.id}
                        disabled={isSelectMode || Boolean(menuState) || scopeMenuOpen || editingChatRow === rowKey}
                        commits={focusCommits}
                        preview={
                          <FocusChatPreview
                            title={chat.title}
                            workspace={focusWorkspace}
                            status={focusChat?.status}
                            settled={focusChat?.group === 'settled'}
                            date={updatedTime}
                            model={focusChat?.model}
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
            </div>
          ) : (
            <div className="flex-1" />
          )}

          {/* Bottom Profile Area */}
          {isOpen ? (
            <div className="eterx-sidebar-profile eterx-sidebar-settings-footer relative z-10 shrink-0 px-2 py-2">
              <Tooltip text="Open settings" side="right" cardClassName="eterx-sidebar-settings-tooltip eterx-frosted-overlay">
                <button
                  type="button"
                  onMouseDown={(e) => triggerGlassClick(e, 'profile-card')}
                  onPointerEnter={() => preloadAppPanel('settings')}
                  onFocus={() => preloadAppPanel('settings')}
                  onClick={onSettingsClick}
                  disabled={!onSettingsClick}
                  aria-label="Open settings"
                style={glassClickStyle('profile-card')}
                className={`eterx-sidebar-click-surface eterx-sidebar-profile-card eterx-sidebar-settings-button eterx-sidebar-settings-trigger eterx-frosted-overlay ${ glassClickClass('profile-card') } flex h-[42px] w-full cursor-pointer items-center gap-3 rounded-[10px] border border-transparent px-3 text-left text-[var(--sidebar-text)] transition-colors duration-150 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)] group`}
                >
                  <span className="eterx-sidebar-profile-action flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] border border-transparent text-current transition-colors">
                    <Settings size={16} strokeWidth={1.8} aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-current transition-colors">
                    Settings
                  </span>
                </button>
              </Tooltip>
            </div>
          ) : (
            <div className="eterx-sidebar-profile relative z-10 px-2 py-2 border-t border-transparent bg-transparent flex flex-col items-center">
              <Tooltip text="Settings" side="right" cardClassName="eterx-sidebar-settings-tooltip eterx-frosted-overlay">
                <button
                  type="button"
                  onMouseDown={(e) => triggerGlassClick(e, 'profile-settings-collapsed')}
                  onPointerEnter={() => preloadAppPanel('settings')}
                  onFocus={() => preloadAppPanel('settings')}
                  onClick={onSettingsClick}
                  aria-label="Open settings"
                  disabled={!onSettingsClick}
                  style={glassClickStyle('profile-settings-collapsed')}
                  className={`eterx-sidebar-click-surface eterx-sidebar-profile-icon-button eterx-sidebar-settings-trigger eterx-frosted-overlay ${ glassClickClass('profile-settings-collapsed') } w-[38px] h-[38px] flex items-center justify-center rounded-[12px] text-[var(--sidebar-muted-text)] border border-transparent hover:bg-[var(--sidebar-hover-bg)] hover:text-[var(--sidebar-hover-text)] transition-colors duration-150 group`}
                >
                  <Settings size={18} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
          )}
        </div>
      </motion.aside>
        {!isMobile && (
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
              className="eterx-sidebar-resize-target"
            />
          </div>
        )}

      {navigationEdit && <SidebarNavigationDialog edit={navigationEdit} onClose={() => setNavigationEdit(null)} />}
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
              inert={destinationMenuStacked}
              aria-label={menuState.snoozeRunId ? 'Snooze thread' : `Chat options for ${menuChat?.title || 'conversation'}`}
              aria-busy={chatActionPending}
              aria-orientation="vertical"
              onKeyDown={(event) => {
                if (menuState.snoozeRunId && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
                  event.preventDefault();
                  event.stopPropagation();
                  closeSnoozeMenu();
                  return;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  if (destinationMenu) returnToChatActions();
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
                visibility: chatMenuPosition?.rowKey === menuState.rowKey && !destinationMenuStacked ? 'visible' : 'hidden',
              }}
              className="eterx-sidebar-action-menu flex flex-col overflow-y-auto"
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
              {menuState.snoozeRunId ? (
                <>
                  <button type="button" role="menuitem" className="eterx-sidebar-action-item"
                    onClick={closeSnoozeMenu}>
                    <ChevronLeft strokeWidth={1.75} aria-hidden="true" /> Chat options
                  </button>
                  <div role="separator" className="eterx-sidebar-action-divider" />
                  {menuRunId === menuState.snoozeRunId ? getSnoozeOptions(Date.now()).map(({ label, wakeAt }) => (
                    <button key={label} type="button" role="menuitem" className="eterx-sidebar-action-item"
                      disabled={chatActionPending}
                      onClick={() => void runChatAction(id => setThreadSnooze(id, menuRunId, wakeAt), menuState.id, 'snooze')}>
                      <span>{label}</span>
                      <span className="ms-auto text-end text-[11px] font-normal tabular-nums text-[var(--sidebar-text)]">{formatScheduledDateTime(wakeAt, false)}</span>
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
              {menuRunId && (
                <>
                  <button ref={snoozeTriggerRef} type="button" role="menuitem" disabled={chatActionPending}
                    className="eterx-sidebar-action-item"
                    aria-haspopup="menu"
                    onClick={() => setMenuState({ ...menuState, snoozeRunId: menuRunId })}
                    onKeyDown={event => {
                      if (event.key !== 'ArrowRight') return;
                      event.preventDefault();
                      setMenuState({ ...menuState, snoozeRunId: menuRunId });
                    }}>
                    <Clock3 strokeWidth={1.75} aria-hidden="true" />
                    <span>{menuRun?.threadSnooze ? 'Change snooze' : 'Snooze thread'}</span>
                    <ChevronRight className="eterx-sidebar-action-trailing" strokeWidth={1.75} aria-hidden="true" />
                  </button>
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
              {menuFocusChat && !showRunOptions && canSettleFocusItem(menuFocusChat.status) && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={chatActionPending}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSetChatSettled(menuState.id, menuFocusChat.group !== 'settled');
                    setMenuState(null);
                    window.requestAnimationFrame(() => {
                      const shelf = focusGroupButtons.current.settled;
                      (shelf ?? scopeMenuTriggerRef.current)?.focus();
                    });
                  }}
                  className="eterx-sidebar-action-item"
                >
                  {menuFocusChat.group === 'settled' ? (
                    <><RotateCcw strokeWidth={1.75} aria-hidden="true" /> Move to Attention Needed</>
                  ) : (
                    <><CircleCheck strokeWidth={1.75} aria-hidden="true" /> Settle chat</>
                  )}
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
              {!focusMode && !menuChatArchived && (
                <button type="button" role="menuitem" className="eterx-sidebar-action-item" disabled={chatActionPending}
                  onClick={() => {
                    setSidebarEntries('pinned-chat', [menuState.id], menuChatPinned ? null : '1');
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
              <button
                type="button"
                role="menuitem"
                disabled={chatActionPending}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleFavorite(menuState.id);
                  setMenuState(null);
                }}
                className="eterx-sidebar-action-item"
              >
                <Star strokeWidth={1.75} aria-hidden="true" />
                {menuChat?.isFavorite ? 'Remove from favorites' : 'Add to favorites'}
              </button>
              {renderDestinationTrigger('project')}
              {!focusMode && !menuChatArchived && renderDestinationTrigger('section')}

              {!focusMode && (
                <button type="button" role="menuitem" className="eterx-sidebar-action-item"
                  disabled={chatActionPending || (!menuChatArchived && showRunOptions)}
                  onClick={() => {
                    setSidebarEntries('archived-chat', [menuState.id], menuChatArchived ? null : '1');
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
          {destinationMenu && (
            <div
              ref={destinationMenuRef}
              id="sidebar-chat-destination-menu"
              role="menu"
              aria-label={destinationMenu.kind === 'section' ? 'Chat section' : 'Move chat to project'}
              aria-orientation="vertical"
              data-project-picker=""
              className={pickerStyles.surface + ' fixed z-10 flex flex-col overflow-hidden'}
              style={{
                left: destinationMenu.left,
                top: destinationMenu.top,
                width: destinationMenu.width,
                maxHeight: destinationMenu.maxHeight,
              }}
              onPointerEnter={keepDestinationMenuOpen}
              onPointerLeave={(event) => {
                if (event.pointerType === 'mouse') scheduleDestinationMenuClose();
              }}
              onFocusCapture={keepDestinationMenuOpen}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) scheduleDestinationMenuClose();
              }}
              onClick={(event) => event.stopPropagation()}
              onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.nativeEvent.isComposing) return;
                const searchHasFocus = event.target instanceof HTMLInputElement;
                if (event.key === 'Escape' || (event.key === 'ArrowLeft' && !searchHasFocus)) {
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
                  event.currentTarget.querySelector<HTMLButtonElement>('button[role="menuitemradio"]')?.focus();
                  return;
                }
                if (searchHasFocus && event.key !== 'ArrowUp') return;
                handleMenuKeyboardNavigation(event);
              }}
            >
              {destinationMenuStacked && (
                <>
                  <button type="button" role="menuitem" className={pickerStyles.row} onClick={returnToChatActions}>
                    <ChevronLeft className={pickerStyles.icon} strokeWidth={1.8} aria-hidden="true" />
                    <span className={pickerStyles.label}>Chat options</span>
                  </button>
                </>
              )}
              {(destinationMenu.kind === 'section' ? navigationPreferences.sections.size > 0 : projectOptions.length > 0) && (
                <ProjectPickerSearch placeholder={destinationMenu.kind === 'section' ? 'Search sections' : 'Search projects'}
                  value={destinationSearch} onChange={value => {
                setDestinationSearch(value);
                if (destinationListRef.current) destinationListRef.current.scrollTop = 0;
              }} />)}
              <div ref={destinationListRef} className={pickerStyles.list} role="group" aria-label="Destinations">
                {destinationMenu.kind === 'section' ? (
                  <>
                    <SidebarScopeMenuItem label="No section"
                      icon={<X className={pickerStyles.icon} strokeWidth={1.75} aria-hidden="true" />}
                      selected={!navigationPreferences.sections.has(menuChatSection)}
                      onSelect={() => {
                        setSidebarEntries('chat-section', [menuState.id], null);
                        closeAfterDestinationChoice();
                      }} />
                    {matchingSections.map(([id, name]) => (
                      <SidebarScopeMenuItem key={id} label={name} selected={menuChatSection === id}
                        icon={<LayoutList className={pickerStyles.icon} aria-hidden="true" />}
                        onSelect={() => {
                          setSidebarEntries('chat-section', [menuState.id], id);
                          closeAfterDestinationChoice();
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
                            closeAfterDestinationChoice();
                          }} />
                      );
                    })}
                    {projectOptions.length === 0 && <div className={pickerStyles.status}>Choose a workspace folder in a chat to add a project here.</div>}
                    {moveQuery && matchingMoveProjects.length === 0 && <div role="status" className={pickerStyles.status}>No matching projects.</div>}
                  </>
                )}
              </div>
            </div>
          )}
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
