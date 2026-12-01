import React from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { X, ChevronLeft, ChevronRight, ChevronDown, Check, FolderClosed, History, Search, AlarmClockCheck, ChevronUp, CircleCheck, Clock3, Link as LinkIcon, ListFilter, MessageCircleQuestionMark, Play, RotateCcw, Users } from 'lucide-react';
import { PremiumEdit, PremiumStar, PremiumFolder, PremiumTrash, PremiumDashboard, PremiumAgent, PremiumChannels, PremiumMoreHorizontal, PremiumCheckSquare, PremiumSettings } from '../ui/premium-icons';
import { CopyChatIcon, OpenChatWindowIcon } from '../ui/chat-menu-icons';
import { LoaderCircle, RefreshCw } from 'lucide-react';
import { Tooltip } from '../ui/tooltip';
import { appStorage, appStorageReady } from '../../lib/client-storage';
import { preloadAppPanel } from '../../lib/preload-app-panel';
import { IMPORT_LABELS, type ImportOrigin } from '../../lib/imports/types';
import { chatMatchesScope, chatWorkspaceKey, chatWorkspaceName, RECENTS_CHAT_SCOPE, type ChatScope } from '../../lib/chat-scope';
import { canSettleFocusItem, FOCUS_GROUPS, readFocusTrace, type ChatFocusDisposition, type FocusGroup, type FocusQuestionTarget, type FocusStatus } from '../../lib/chat-focus';
import { getAskUserResponseKey } from '../../lib/ask-user';
import { useLiveChat, type LiveChatLedger } from '../../lib/live-chat-ledger';
import { formatScheduledDateTime, type ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import type { ThreadSnoozeState } from '../../lib/agent/thread-snooze';
import { FocusChatPreview, FocusRowContent, FocusTaskRow, formatFocusDate, shortFocusTaskTitle, useSidebarFocus } from './sidebar-focus';
import { FocusQuestionButton, FocusRowActions } from './sidebar-focus-actions';
import { updateScheduledTaskFocus } from '../../lib/scheduled-task-sync';
import { FocusChatHover } from './sidebar-focus-hover';
import { ChatHistoryNotice, type ChatHistoryStatus } from '../chat/chat-history-notice';

const SIDEBAR_DEFAULT_WIDTH = 308;
const SIDEBAR_LEGACY_DEFAULT_WIDTH = 256;
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_SCOPE_MENU_MAX_WIDTH = 200;
const SIDEBAR_AUTO_CLOSE_EDGE = 28;
const SIDEBAR_WIDTH_STORAGE_KEY = 'eterx.sidebar.width';
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const CHAT_RENDER_BATCH = 160;
const emptySidebarChatStatus = { responseKey: '', snooze: undefined as ThreadSnoozeState | undefined };

function SidebarLoadingSpinner({ className = 'h-5 w-5' }: { className?: string }) {
  // The sidebar deliberately suppresses SVG transforms. Rotate a dedicated
  // wrapper so icon hover rules cannot freeze a loading indicator.
  return (
    <span className={`eterx-sidebar-loading-spinner ${className}`} aria-hidden="true">
      <LoaderCircle className="h-full w-full" strokeWidth={1.75} />
    </span>
  );
}

function SidebarChatStatus({ chatId, title, working, ledger, focusedQuestion, onOpenQuestion }: {
  chatId: string;
  title: string;
  working: boolean;
  ledger: LiveChatLedger;
  focusedQuestion?: FocusQuestionTarget | null;
  onOpenQuestion: SidebarProps['onOpenFocusQuestion'];
}) {
  const subscribe = React.useCallback((listener: () => void) => ledger.subscribeChat(chatId, listener), [chatId, ledger]);
  const readStatus = React.useMemo(() => {
    let snapshot = emptySidebarChatStatus;
    return () => {
      const chat = ledger.getChat(chatId);
      const trace = chat && readFocusTrace(chat.traceLogs);
      const responseKey = getAskUserResponseKey(trace?.question);
      const snooze = trace?.threadSnooze;
      if (snapshot.responseKey !== responseKey || snapshot.snooze?.wakeAt !== snooze?.wakeAt || snapshot.snooze?.phase !== snooze?.phase) {
        snapshot = { responseKey, snooze };
      }
      return snapshot;
    };
  }, [chatId, ledger]);
  const { responseKey, snooze } = React.useSyncExternalStore(subscribe, readStatus, () => emptySidebarChatStatus);

  return (
    <div id={`sidebar-chat-status-${chatId}`} className="eterx-sidebar-chat-status">
      {responseKey ? (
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
          <MessageCircleQuestionMark size={12} strokeWidth={1.9} aria-hidden="true" />
          Needs input
        </button>
      ) : working && snooze ? (
        <span className="eterx-sidebar-chat-progress eterx-sidebar-chat-snoozed"
          title={`Resumes ${formatScheduledDateTime(snooze.wakeAt)}`}>
          <Clock3 size={13} strokeWidth={1.75} aria-hidden="true" />
          {snooze.phase === 'snoozing' ? 'Snoozing…' : 'Snoozed'}
          {snooze.phase === 'snoozed' && (
            <span className="eterx-sidebar-chat-snooze-time">{formatScheduledDateTime(snooze.wakeAt)}</span>
          )}
        </span>
      ) : working ? (
        <span className="eterx-sidebar-chat-progress">
          <span className="eterx-sidebar-running-indicator" aria-hidden="true" />
          Working
        </span>
      ) : null}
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
      {isFavorite && <PremiumStar className="eterx-sidebar-favorite-icon w-3.5 h-3.5 text-yellow-500/90 mr-1.5 shrink-0" />}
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
  if (nextIndex === currentIndex || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;

  event.preventDefault();
  items[nextIndex]?.focus();
};

function SidebarScopeMenuItem({ label, title = label, icon, selected, onSelect }: {
  label: string;
  title?: string;
  icon: React.ReactNode;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button type="button" role="menuitemradio" aria-checked={selected} title={title}
      onClick={onSelect} className="eterx-sidebar-menu-item">
      {icon}
      <span className="eterx-sidebar-scope-label">{label}</span>
      {selected
        ? <Check size={13} strokeWidth={2} aria-hidden="true" />
        : <ChevronRight size={13} strokeWidth={1.8} className="eterx-sidebar-menu-chevron" aria-hidden="true" />}
    </button>
  );
}

function useSidebarScrollFades() {
  const [fades, setFades] = React.useState({ top: false, bottom: false });
  const updateFades = React.useCallback((container: HTMLElement) => {
    const maxScrollTop = container.scrollHeight - container.clientHeight;
    const top = maxScrollTop > 1 && container.scrollTop > 1;
    const bottom = maxScrollTop > 1 && container.scrollTop < maxScrollTop - 1;
    setFades(current => current.top === top && current.bottom === bottom ? current : { top, bottom });
  }, []);
  return [fades, updateFades] as const;
}

const lightweightSidebarCss = `
  .eterx-sidebar-menu .eterx-sidebar-snooze-menu-item {
    display: flex;
    align-items: center;
    width: 100%;
    min-height: 34px;
    gap: 9px;
    padding: 6px 10px;
    text-align: start;
    font-size: 13px;
    font-weight: 500;
  }

  :root .eterx-sidebar-menu.eterx-move-project-menu {
    border-radius: 12px !important;
    background: color-mix(in srgb, var(--background, #202020) 90%, var(--foreground, #fff) 10%) !important;
    padding: 5px !important;
    gap: 0 !important;
  }
  :root .eterx-move-project-menu .eterx-sidebar-menu-item {
    min-height: 34px;
    padding: 7px 9px !important;
    gap: 9px !important;
    border-radius: 7px !important;
    font-size: 12px !important;
    line-height: 18px;
  }
  :root .eterx-move-project-menu .eterx-move-project-list {
    scrollbar-width: thin;
    scrollbar-color: var(--sidebar-muted-text) transparent;
  }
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
    --sidebar-snooze-text: #e5b97d;
    background: var(--sidebar-bg) !important;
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
    --sidebar-snooze-text: #86551f;
    background: linear-gradient(180deg, #FFFFFF 0%, var(--sidebar-bg) 72%, #F7F7F5 100%) !important;
    animation: none !important;
    will-change: auto;
  }

  .eterx-sidebar-shell .eterx-sidebar-sheen,
  .eterx-sidebar-shell .eterx-sidebar-recents,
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

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-recents,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-recents,
  .eterx-sidebar-shell .eterx-sidebar-recents {
    -webkit-backdrop-filter: blur(16px) saturate(1.08) !important;
    backdrop-filter: blur(16px) saturate(1.08) !important;
    border-color: transparent !important;
    box-shadow: none !important;
  }

  .eterx-sidebar-scroll-area {
    --sidebar-scroll-fade-size: 18px;
    scrollbar-width: none !important;
    scrollbar-gutter: auto !important;
    scroll-padding-block: var(--sidebar-scroll-fade-size);
    overscroll-behavior: contain;
  }

  .eterx-sidebar-scroll-area::-webkit-scrollbar {
    display: none !important;
  }

  .eterx-sidebar-scroll-area[data-fade-top] {
    --sidebar-scroll-fade-top: var(--sidebar-scroll-fade-size);
  }

  .eterx-sidebar-scroll-area[data-fade-bottom] {
    --sidebar-scroll-fade-bottom: var(--sidebar-scroll-fade-size);
  }

  .eterx-sidebar-scroll-area:is([data-fade-top], [data-fade-bottom]) {
    mask-image: linear-gradient(
      to bottom,
      transparent 0%,
      #000 var(--sidebar-scroll-fade-top, 0px),
      #000 calc(100% - var(--sidebar-scroll-fade-bottom, 0px)),
      transparent 100%
    );
  }

  .eterx-sidebar-secondary-nav {
    display: grid;
    grid-template-rows: minmax(0, 1fr);
    overflow: clip;
    transition: grid-template-rows 180ms ease-out, opacity 150ms ease-out;
  }

  .eterx-sidebar-secondary-nav[inert] {
    grid-template-rows: minmax(0, 0fr);
    opacity: 0;
  }

  .eterx-sidebar-recents {
    --sidebar-focus-done: #68d6b5;
    --sidebar-focus-input: #c9bcff;
    --sidebar-focus-schedule: #efbd79;
    --sidebar-focus-error: #f29a9c;
    --sidebar-focus-claude-color: #db886d;
  }

  :root[data-theme="light"] .eterx-sidebar-recents {
    --sidebar-focus-done: #16765d;
    --sidebar-focus-input: #6548a8;
    --sidebar-focus-schedule: #805019;
    --sidebar-focus-error: #a63843;
    --sidebar-focus-claude-color: #9d4c32;
  }

  .eterx-sidebar-focus-list {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding: 5px 7px 10px;
  }

  .eterx-sidebar-focus-row {
    position: relative;
    display: flex;
    align-items: center;
    flex-shrink: 0;
    width: 100%;
    padding: 8px 9px;
    border-radius: 8px;
    text-align: left;
    cursor: pointer;
    transition: background-color 140ms ease;
  }

  .eterx-sidebar-focus-row:is(:hover, :focus-visible, [data-menu-open="true"]),
  .eterx-sidebar-focus-group:is(:hover, :focus-visible) {
    background: var(--sidebar-chat-hover-bg, var(--sidebar-hover-bg));
  }

  .eterx-sidebar-focus-row:is([aria-current="page"], [aria-pressed="true"]),
  .eterx-sidebar-focus-group[aria-pressed="true"] {
    background: var(--sidebar-chat-active-bg, var(--sidebar-hover-bg));
  }

  .eterx-sidebar-focus-card {
    display: grid;
    min-width: 0;
    flex: 1;
    row-gap: 5px;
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
    font-size: 12px;
    line-height: 1.3;
  }

  .eterx-sidebar-focus-row-footer {
    font-size: 11.5px;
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
    color: var(--sidebar-text);
    font-weight: 520;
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
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
    overflow-wrap: anywhere;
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

  .eterx-sidebar-focus-status[data-status="working"] .eterx-sidebar-focus-status-icon {
    animation: eterx-sidebar-spin 1s linear infinite;
  }

  @media (prefers-reduced-motion: reduce) {
    .eterx-sidebar-focus-row,
    .eterx-sidebar-focus-status-icon {
      animation: none !important;
      transition: none !important;
    }
  }

  .eterx-sidebar-focus-groups {
    position: relative;
    z-index: 10;
    display: grid;
    flex-shrink: 0;
    gap: 4px;
    padding: 9px 7px 0;
  }

  .eterx-sidebar-focus-group {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 31px;
    padding: 0 9px;
    color: var(--sidebar-muted-text);
    border-radius: 7px;
    cursor: pointer;
    font-size: 12.5px;
    font-weight: 560;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .eterx-sidebar-focus-group-rule {
    min-width: 8px;
    height: 1px;
    flex: 1;
    background: currentColor;
    opacity: 0.22;
  }

  .eterx-sidebar-focus-group[aria-pressed="true"] {
    color: var(--sidebar-active-text);
  }

  .eterx-sidebar-focus-group[aria-pressed="true"] .eterx-sidebar-focus-group-rule {
    opacity: 0.38;
  }

  .eterx-sidebar-focus-options:hover {
    background: var(--sidebar-hover-bg);
  }

  .eterx-sidebar-shell :is(.eterx-sidebar-focus-row, .eterx-sidebar-focus-group, .eterx-sidebar-focus-options, .eterx-sidebar-focus-title-input):focus-visible {
    outline: 1px solid color-mix(in srgb, var(--sidebar-strong-text) 36%, transparent) !important;
    outline-offset: -1px;
  }

  .eterx-sidebar-focus-group[aria-pressed="true"] svg {
    rotate: 180deg;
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

  .eterx-sidebar-project-filter {
    width: max-content;
    min-width: 0;
    max-width: 100%;
    flex: 0 1 auto;
    min-height: 26px;
    -webkit-tap-highlight-color: transparent;
    background: transparent;
  }

  .eterx-sidebar-project-filter:hover,
  .eterx-sidebar-project-filter:focus-visible,
  .eterx-sidebar-project-filter.is-open {
    background: var(--sidebar-active-bg);
    border-color: transparent !important;
    box-shadow: none;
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

  :root .eterx-sidebar-menu.eterx-sidebar-scope-menu {
    border-radius: 14px !important;
    transform-origin: top left;
  }

  :root .eterx-sidebar-menu.eterx-sidebar-scope-menu .eterx-sidebar-menu-item {
    display: flex;
    align-items: center;
    width: 100%;
    min-height: 32px;
    gap: 8px;
    padding: 4px 9px;
    border-radius: 9px !important;
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
  }

  .eterx-sidebar-scope-menu .eterx-sidebar-menu-item[aria-checked="true"] {
    --eterx-menu-hover: var(--eterx-menu-selected);
  }

  .eterx-sidebar-scope-menu .eterx-sidebar-menu-item > svg {
    flex-shrink: 0;
  }

  .eterx-sidebar-scope-label {
    --scope-label-fade-size: 14px;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: clip;
    text-align: start;
    padding-inline-end: var(--scope-label-fade-size);
    mask-image: linear-gradient(var(--scope-label-fade-direction, to right), #000 calc(100% - var(--scope-label-fade-size)), transparent);
  }

  .eterx-sidebar-scope-label:dir(rtl) {
    --scope-label-fade-direction: to left;
  }

  .eterx-sidebar-project-filter .eterx-sidebar-scope-label {
    --scope-label-fade-size: 8px;
  }

  .eterx-sidebar-scope-menu .eterx-sidebar-scope-label {
    flex: 1;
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



  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-recents {
    -webkit-backdrop-filter: none !important;
    backdrop-filter: none !important;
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
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-active.eterx-sidebar-chat-working,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-active,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-selected,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-active.eterx-sidebar-chat-working,
  .eterx-sidebar-shell .eterx-sidebar-chat-active,
  .eterx-sidebar-shell .eterx-sidebar-chat-selected,
  .eterx-sidebar-shell .eterx-sidebar-chat-active.eterx-sidebar-chat-working {
    /* A current or selected chat keeps its fill when hovered. */
    --sidebar-hover-bg: var(--sidebar-chat-active-bg);
    background: var(--sidebar-hover-bg) !important;
    border-color: transparent !important;
    box-shadow: none !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-active,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-selected,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-chat-active.eterx-sidebar-chat-working {
    border-radius: 10px !important;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-working:not(.eterx-sidebar-chat-active) {
    background: transparent !important;
    border-color: transparent !important;
    box-shadow: none !important;
  }

  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-chat-working:not(.eterx-sidebar-chat-active) {
    background: transparent !important;
    border-color: transparent !important;
    box-shadow: none !important;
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
    align-items: center;
    min-width: 0;
    margin-bottom: 2px;
    color: var(--sidebar-status-blue, #81baff);
    font-size: 11px;
    font-weight: 600;
    line-height: 16px;
  }

  .eterx-sidebar-shell :is(.eterx-sidebar-chat-progress, .eterx-sidebar-chat-input) {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-input {
    padding: 0 6px;
    border: 0;
    border-radius: 5px;
    background: color-mix(in srgb, currentColor 12%, transparent);
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-input:is(:hover, :focus-visible, [aria-expanded="true"]) {
    background: color-mix(in srgb, currentColor 22%, transparent);
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-input:focus-visible {
    outline: 1px solid currentColor;
    outline-offset: -1px;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-snoozed {
    color: var(--sidebar-snooze-text, #e5b97d);
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-snooze-time {
    color: var(--sidebar-time-text);
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-time {
    opacity: 1;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-row:is(:hover, :focus-within, [data-menu-open="true"]) .eterx-sidebar-chat-time {
    opacity: 0;
  }

  .eterx-sidebar-shell .eterx-sidebar-running-indicator {
    width: 13px;
    height: 13px;
    flex-shrink: 0;
    border-radius: 50%;
    background: conic-gradient(from 35deg, transparent 16%, color-mix(in srgb, currentColor 25%, transparent) 48%, currentColor 97%);
    mask: radial-gradient(farthest-side, transparent calc(100% - 1.6px), #000 calc(100% - 1.1px));
    animation: eterx-sidebar-spin 950ms linear infinite;
  }

  @media (hover: none) {
    .eterx-sidebar-shell .eterx-sidebar-chat-row .eterx-sidebar-chat-time {
      opacity: 0;
    }
    .eterx-sidebar-shell .eterx-sidebar-chat-row .eterx-sidebar-chat-menu-button {
      opacity: 1;
    }
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-working .eterx-sidebar-chat-title {
    background: none !important;
    color: var(--sidebar-working-text) !important;
    -webkit-text-fill-color: currentColor !important;
    animation: none !important;
    text-shadow: none !important;
  }

  .eterx-sidebar-shell .eterx-sidebar-chat-active.eterx-sidebar-chat-working .eterx-sidebar-chat-title {
    color: var(--sidebar-active-text) !important;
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

  /* Settings follows the same quiet interaction language as primary nav. */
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

  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-settings-button:hover,
  :root[data-theme="light"] .eterx-sidebar-shell .eterx-sidebar-settings-button:focus-visible {
    background: #E7E7E7 !important;
    color: #2B2B2B !important;
  }

  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-settings-button:hover,
  :root[data-theme="dark"] .eterx-sidebar-shell .eterx-sidebar-settings-button:focus-visible {
    background: var(--sidebar-hover-bg) !important;
    color: var(--sidebar-hover-text) !important;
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

    .eterx-sidebar-shell .eterx-sidebar-running-indicator {
      animation: none;
    }

    .eterx-sidebar-shell .eterx-sidebar-chat-title-overflow {
      animation: none !important;
      transform: none !important;
    }
  }


`;

interface ChatSession extends ChatFocusDisposition {
  id: string;
  title: string;
  updatedAt: number;
  traceLogs: any[];
  modelSelection?: string;
  isFavorite?: boolean;
  workspacePath?: string | null;
  importOrigin?: ImportOrigin;
  importFolder?: string;
}

interface SidebarProject {
  path: string;
  name: string;
  updatedAt: number;
}

const normalizeProjectPath = (value: unknown) => String(value || '').trim();
type ChatActionKind = 'copy' | 'window' | 'snooze' | 'resume';

interface SidebarProps {
  isOpen: boolean;
  titlebarExternal?: boolean;
  setIsOpen: (open: boolean) => void;
  createNewChat: () => void;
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
  activeView: 'chat' | 'agents' | 'channels' | 'projects';
  setActiveView: (view: 'chat' | 'agents' | 'channels' | 'projects') => void;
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
    x: number;
    y: number;
    dropUp: boolean;
    anchoredToButton?: boolean;
    snoozeRunId?: string;
  } | null>(null);
  const [chatMenuPosition, setChatMenuPosition] = React.useState<{ id: string; left: number; top: number } | null>(null);
  const [pendingChatAction, setPendingChatAction] = React.useState<{ id: string; kind: ChatActionKind } | null>(null);
  const chatActionPending = pendingChatAction !== null;
  const chatActionPendingRef = React.useRef(false);
  const [chatActionError, setChatActionError] = React.useState<{ id: string; kind: ChatActionKind; message: string } | null>(null);
  const runChatAction = async (action: (id: string) => Promise<void>, id: string, kind: ChatActionKind) => {
    if (chatActionPendingRef.current) return;
    chatActionPendingRef.current = true;
    setPendingChatAction({ id, kind });
    setChatActionError(null);
    setMoveProjectMenu(null);
    try {
      await action(id);
      setMenuState(current => current?.id === id ? null : current);
      if (kind === 'snooze' || kind === 'resume') restoreChatMenuFocus(id);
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
  const chatScope = focusMode ? RECENTS_CHAT_SCOPE : selectedChatScope;
  const selectedProjectPath = chatScope.kind === 'project' ? chatScope.path : null;
  const selectedImportFolder = chatScope.kind === 'folder' ? chatScope.name : null;
  const importFolders = React.useMemo(() => [...new Set([
    ...chats.map(chat => chat.importFolder), selectedImportFolder,
  ].filter((folder): folder is string => Boolean(folder)))].sort((a, b) => a.localeCompare(b)), [chats, selectedImportFolder]);
  const [projectMenuOpen, setProjectMenuOpen] = React.useState(false);
  const [projectMenuPosition, setProjectMenuPosition] = React.useState({ top: 0, left: 0, width: SIDEBAR_SCOPE_MENU_MAX_WIDTH });
  const projectMenuRef = React.useRef<HTMLDivElement>(null);
  const projectMenuPortalRef = React.useRef<HTMLDivElement>(null);
  const projectMenuScrollRef = React.useRef<HTMLDivElement>(null);
  const [projectMenuScrollFades, updateProjectMenuScrollFades] = useSidebarScrollFades();
  const chatMenuRef = React.useRef<HTMLDivElement>(null);
  const moveProjectTriggerRef = React.useRef<HTMLButtonElement>(null);
  const moveProjectMenuRef = React.useRef<HTMLDivElement>(null);
  const moveProjectCloseTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [moveProjectMenu, setMoveProjectMenu] = React.useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  const [moveProjectSearch, setMoveProjectSearch] = React.useState('');
  const keepMoveProjectMenuOpen = () => {
    if (moveProjectCloseTimer.current) clearTimeout(moveProjectCloseTimer.current);
    moveProjectCloseTimer.current = null;
  };
  const scheduleMoveProjectMenuClose = () => {
    keepMoveProjectMenuOpen();
    moveProjectCloseTimer.current = setTimeout(() => setMoveProjectMenu(null), 180);
  };
  const openMoveProjectMenu = (focus = false) => {
    keepMoveProjectMenuOpen();
    const trigger = moveProjectTriggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const parent = chatMenuRef.current?.getBoundingClientRect() || rect;
    const width = Math.min(224, window.innerWidth - 16);
    const maxHeight = Math.min(360, window.innerHeight - 16);
    const left = parent.right + 6 + width <= window.innerWidth - 8
      ? parent.right + 6
      : Math.max(8, parent.left - width - 6);
    setMoveProjectMenu(previous => previous || { left, top: Math.max(8, rect.top - 5), width, maxHeight });
    if (focus) window.requestAnimationFrame(() => moveProjectMenuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitemradio"]')?.focus());
  };
  React.useEffect(() => {
    setMoveProjectMenu(null);
    setMoveProjectSearch('');
    return () => {
      if (moveProjectCloseTimer.current) clearTimeout(moveProjectCloseTimer.current);
    };
  }, [menuState]);
  const chatMenuButtonRefs = React.useRef<Record<string, HTMLButtonElement | null>>({});

  React.useLayoutEffect(() => {
    if (!menuState) {
      setChatMenuPosition(null);
      return;
    }
    const reposition = () => {
      const menu = chatMenuRef.current;
      if (!menu) return;
      const anchor = menuState.anchoredToButton ? chatMenuButtonRefs.current[menuState.id]?.getBoundingClientRect() : null;
      const anchorTop = anchor?.top ?? menuState.y;
      const anchorBottom = anchor?.bottom ?? menuState.y;
      const gap = 4;
      const margin = 8;
      const height = menu.offsetHeight;
      const spaceBelow = window.innerHeight - anchorBottom - gap - margin;
      const spaceAbove = anchorTop - gap - margin;
      const openAbove = height > spaceBelow && spaceAbove > spaceBelow;
      const top = Math.max(margin, Math.min(
        openAbove ? anchorTop - height - gap : anchorBottom + gap,
        window.innerHeight - height - margin,
      ));
      const left = Math.max(margin, Math.min((anchor?.right ?? menuState.x) - 16, window.innerWidth - menu.offsetWidth - margin));
      setChatMenuPosition(previous => previous?.id === menuState.id && previous.left === left && previous.top === top
        ? previous : { id: menuState.id, left, top });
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

  const projects = React.useMemo<SidebarProject[]>(() => {
    const byPath = new Map<string, SidebarProject>();
    if (selectedProjectPath) {
      byPath.set(chatWorkspaceKey(selectedProjectPath), {
        path: selectedProjectPath,
        name: chatWorkspaceName(selectedProjectPath),
        updatedAt: 0,
      });
    }
    chats.forEach(chat => {
      const path = normalizeProjectPath(chat.workspacePath);
      if (!path) return;
      const key = chatWorkspaceKey(path);
      const existing = byPath.get(key);
      if (!existing || chat.updatedAt > existing.updatedAt) {
        byPath.set(key, {
          path,
          name: chatWorkspaceName(path),
          updatedAt: chat.updatedAt,
        });
      }
    });
    return [...byPath.values()].sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
      return a.name.localeCompare(b.name);
    });
  }, [chats, selectedProjectPath]);

  const matchingMoveProjects = React.useMemo(() => {
    const query = projects.length > 6 ? moveProjectSearch.trim().toLowerCase() : '';
    return projects.filter(project => !query || `${project.name} ${project.path}`.toLowerCase().includes(query));
  }, [projects, moveProjectSearch]);
  const duplicateProjectNames = React.useMemo(() => {
    const counts = new Map<string, number>();
    projects.forEach(project => counts.set(project.name.toLowerCase(), (counts.get(project.name.toLowerCase()) || 0) + 1));
    return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
  }, [projects]);
  const moveProjectMenuOpen = Boolean(moveProjectMenu);
  React.useLayoutEffect(() => {
    if (!moveProjectMenuOpen) return;
    const reposition = () => {
      const panel = moveProjectMenuRef.current;
      const trigger = moveProjectTriggerRef.current;
      if (!panel || !trigger) return;
      const rect = trigger.getBoundingClientRect();
      const parent = chatMenuRef.current?.getBoundingClientRect() || rect;
      const width = Math.min(224, window.innerWidth - 16);
      const maxHeight = Math.min(360, window.innerHeight - 16);
      const height = Math.min(panel.scrollHeight + 2, maxHeight);
      const left = parent.right + 5 + width <= window.innerWidth - 8
        ? parent.right + 5
        : parent.left - width - 5 >= 8 ? parent.left - width - 5 : Math.max(8, window.innerWidth - width - 8);
      const top = Math.max(8, Math.min(rect.top - 5, window.innerHeight - height - 8));
      setMoveProjectMenu(previous => previous && (previous.left !== left || previous.top !== top || previous.width !== width || previous.maxHeight !== maxHeight)
        ? { left, top, width, maxHeight } : previous);
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    if (moveProjectMenuRef.current) observer.observe(moveProjectMenuRef.current);
    window.addEventListener('resize', reposition);
    return () => { observer.disconnect(); window.removeEventListener('resize', reposition); };
  }, [moveProjectMenuOpen, matchingMoveProjects.length]);

  const activeProject = React.useMemo(
    () => projects.find(project => chatWorkspaceKey(project.path) === chatWorkspaceKey(selectedProjectPath)) || null,
    [projects, selectedProjectPath],
  );
  const scopeLabel = focusMode ? 'Focus mode' : selectedImportFolder || activeProject?.name || 'Recents';
  const filteredChats = React.useMemo(
    () => chatScope.kind === 'recents' ? chats : chats.filter(chat => chatMatchesScope(chat, chatScope)),
    [chats, chatScope],
  );
  const { groups: focusGroups, details: focusDetails, unlinkedTasks, taskStates, getWorkspace } = useSidebarFocus({
    enabled: focusMode, ledger: liveChatLedger, chats: filteredChats, chatScope, runningChats,
  });
  const focusExitStatuses = React.useMemo(() => {
    const statuses = new Map<string, FocusStatus | undefined>();
    focusDetails.forEach((value, id) => statuses.set('chat:' + id, value.status));
    taskStates.forEach((value, id) => statuses.set('task:' + id, value.status));
    return statuses;
  }, [focusDetails, taskStates]);
  const preserveFocusRows = (key: string, rows: React.ReactNode) => focusGroup ? (
    <AnimatePresence key={key + focusGroup} custom={focusExitStatuses} initial={false}>{rows}</AnimatePresence>
  ) : rows;
  const displayedChats = focusGroup ? focusGroups[focusGroup] : filteredChats;
  const displayedTasks = focusGroup ? unlinkedTasks[focusGroup] : [];
  const focusGroupButtons = React.useRef<Partial<Record<FocusGroup, HTMLButtonElement | null>>>({});
  const menuFocusChat = focusMode && menuState ? focusDetails.get(menuState.id) : undefined;
  const showRunOptions = Boolean(!focusMode && menuState && runningChats?.has(menuState.id));
  const liveMenuChat = useLiveChat(showRunOptions ? liveChatLedger : undefined, menuState?.id || '');
  const menuRun = liveMenuChat ? readFocusTrace(liveMenuChat.traceLogs) : undefined;
  const menuRunId = menuRun?.snoozableRunId;
  const [visibleChatCount, setVisibleChatCount] = React.useState(CHAT_RENDER_BATCH);
  const [recentScrollFades, updateRecentScrollFades] = useSidebarScrollFades();
  const visibleChats = React.useMemo(
    () => displayedChats.slice(0, visibleChatCount),
    [displayedChats, visibleChatCount]
  );

  React.useEffect(() => {
    if (!projectMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!projectMenuRef.current?.contains(event.target as Node) && !projectMenuPortalRef.current?.contains(event.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setProjectMenuOpen(false);
        window.requestAnimationFrame(() => projectMenuRef.current?.querySelector<HTMLButtonElement>('button')?.focus());
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [projectMenuOpen]);

  React.useEffect(() => {
    if (!projectMenuOpen) return;
    const frameId = window.requestAnimationFrame(() => {
      const menu = projectMenuPortalRef.current;
      const selected = menu?.querySelector<HTMLButtonElement>('button[role="menuitemradio"][aria-checked="true"]');
      (selected || menu?.querySelector<HTMLButtonElement>('button[role="menuitemradio"]'))?.focus();
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [projectMenuOpen]);

  React.useEffect(() => {
    if (!menuState) return;
    const frameId = window.requestAnimationFrame(() => {
      chatMenuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]')?.focus();
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [menuState]);

  const restoreChatMenuFocus = React.useCallback((chatId: string | null) => {
    if (!chatId) return;
    window.requestAnimationFrame(() => chatMenuButtonRefs.current[chatId]?.focus());
  }, []);

  const handleRecentChatsScroll = React.useCallback((event: React.UIEvent<HTMLDivElement>) => {
    const container = event.currentTarget;
    if (focusMode) updateRecentScrollFades(container);
    if (
      visibleChatCount < displayedChats.length &&
      container.scrollHeight - container.scrollTop - container.clientHeight < 320
    ) {
      setVisibleChatCount(current => Math.min(displayedChats.length, current + CHAT_RENDER_BATCH));
    }
  }, [displayedChats.length, focusMode, updateRecentScrollFades, visibleChatCount]);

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

  const scrollContainerRef = React.useRef<HTMLDivElement>(null);
  const dragPointerXRef = React.useRef<number | null>(null);
  const dragPointerYRef = React.useRef<number | null>(null);
  const lastDragTouchedChatRef = React.useRef<string | null>(null);
  const selectedChatIdsRef = React.useRef<Set<string>>(new Set());
  const dragSelectStateRef = React.useRef<boolean>(true);
  const dragEdgeStateRef = React.useRef<{ direction: 'up' | 'down' | null; enteredAt: number }>({ direction: null, enteredAt: 0 });

  const [isProjectPending, startProjectTransition] = React.useTransition();

  const [editingChatId, setEditingChatId] = React.useState<string | null>(null);
  const [editTitle, setEditTitle] = React.useState('');

  const [isSelectMode, setIsSelectMode] = React.useState(false);
  const [selectedChatIds, setSelectedChatIds] = React.useState<Set<string>>(new Set());
  const [showDeleteConfirm, setShowDeleteConfirm] = React.useState(false);
  const [isDeleting, setIsDeleting] = React.useState(false);

  React.useEffect(() => {
    const container = projectMenuScrollRef.current;
    if (!container) return;

    const refreshFades = () => updateProjectMenuScrollFades(container);
    refreshFades();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(refreshFades);
    observer.observe(container);
    return () => observer.disconnect();
  }, [isOpen, isSelectMode, projectMenuOpen, importFolders.length, projects.length, updateProjectMenuScrollFades]);

  // Smart drag selection states
  const [isDragSelecting, setIsDragSelecting] = React.useState(false);
  const [dragSelectState, setDragSelectState] = React.useState<boolean>(true);
  const previousChatScopeRef = React.useRef<ChatScope | null>(null);
  const previousFocusGroupRef = React.useRef<FocusGroup | null>(null);
  const revealedActiveChatRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    const activeIndex = activeChatId ? displayedChats.findIndex(chat => chat.id === activeChatId) : -1;
    const requiredCount = Math.max(CHAT_RENDER_BATCH, Math.ceil((activeIndex + 1) / CHAT_RENDER_BATCH) * CHAT_RENDER_BATCH);
    if (previousChatScopeRef.current !== chatScope || previousFocusGroupRef.current !== focusGroup) {
      previousChatScopeRef.current = chatScope;
      previousFocusGroupRef.current = focusGroup;
      revealedActiveChatRef.current = null;
      setVisibleChatCount(requiredCount);
      setProjectMenuOpen(false);
      setMenuState(null);
      setIsSelectMode(false);
      setSelectedChatIds(new Set());
      selectedChatIdsRef.current = new Set();
      if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
    } else if (activeIndex >= visibleChatCount) {
      setVisibleChatCount(requiredCount);
    }
  }, [activeChatId, chatScope, displayedChats, focusGroup, visibleChatCount]);

  React.useEffect(() => {
    if (!isOpen || !activeChatId || activeView !== 'chat') {
      revealedActiveChatRef.current = null;
      return;
    }
    if (revealedActiveChatRef.current === activeChatId) return;
    const container = scrollContainerRef.current;
    const row = container && Array.from(container.querySelectorAll<HTMLElement>('[data-chat-id]'))
      .find(element => element.dataset.chatId === activeChatId);
    if (!container || !row) return;
    const top = row.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
    if (top < container.scrollTop) container.scrollTop = top;
    else if (top + row.offsetHeight > container.scrollTop + container.clientHeight) {
      container.scrollTop = top + row.offsetHeight - container.clientHeight;
    }
    revealedActiveChatRef.current = activeChatId;
  }, [activeChatId, activeView, chatScope, displayedChats, focusGroup, isOpen, visibleChatCount]);

  React.useEffect(() => {
    const container = scrollContainerRef.current;
    if (!focusMode || !container) return;

    const refreshFades = () => updateRecentScrollFades(container);
    refreshFades();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(refreshFades);
    observer.observe(container);
    return () => observer.disconnect();
  }, [isOpen, isProjectPending, isSelectMode, displayedChats.length, displayedTasks.length, focusGroup, focusMode, updateRecentScrollFades, visibleChatCount]);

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

    const applySelectionAtPointer = (pointerX: number, pointerY: number) => {
      const container = scrollContainerRef.current;
      if (!container) return;

      const rect = container.getBoundingClientRect();
      if (pointerX < rect.left - 18 || pointerX > rect.right + 18) return;

      const sampleX = Math.min(rect.right - 14, Math.max(rect.left + 14, Number.isFinite(pointerX) ? pointerX : rect.left + rect.width / 2));
      const sampleY = Math.min(rect.bottom - 12, Math.max(rect.top + 12, pointerY));
      const target = document.elementFromPoint(sampleX, sampleY);
      let row = target?.closest('[data-chat-id]');
      if (!row || !container.contains(row)) {
        const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-chat-id]'));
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
      const container = scrollContainerRef.current;
      const pointerX = dragPointerXRef.current;
      const pointerY = dragPointerYRef.current;

      if (container && pointerX !== null && pointerY !== null) {
        const rect = container.getBoundingClientRect();
        const isHorizontallyInside = pointerX >= rect.left - 18 && pointerX <= rect.right + 18;
        const edgeZone = Math.min(86, Math.max(58, rect.height * 0.18));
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
        applySelectionAtPointer(pointerX, pointerY);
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
    setProjectMenuOpen(false);
    setShowDeleteConfirm(false);
    setIsSelectMode(true);
    commitSelectedChatIds(new Set());
  }, [commitSelectedChatIds, displayedChats.length]);

  const changeFocusGroup = (group: FocusGroup | null) => {
    if (group === focusGroup) return;
    exitSelectMode();
    setEditingChatId(null);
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
          const openMenuId = menuState?.id || null;
          setMenuState(null);
          if (showDeleteConfirm) setShowDeleteConfirm(false);
          else if (isSelectMode) exitSelectMode();
          else restoreChatMenuFocus(openMenuId);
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

  const handleScopeSelect = (scope: ChatScope, group: FocusGroup | null = null) => {
    setProjectMenuOpen(false);
    changeFocusGroup(group);
    startProjectTransition(() => onChatScopeChange(scope));
    window.requestAnimationFrame(() => projectMenuRef.current?.querySelector<HTMLButtonElement>('button')?.focus());
  };

  React.useEffect(() => {
    const handleClickOutside = () => setMenuState(null);
    if (menuState) {
      document.addEventListener('click', handleClickOutside);
    }
    return () => document.removeEventListener('click', handleClickOutside);
  }, [menuState]);

  return (
    <>

      <style suppressHydrationWarning dangerouslySetInnerHTML={{ __html: lightweightSidebarCss }} />
      <motion.aside
        animate={{
          opacity: 1
        }}
        transition={reduceMotion ? { duration: 0 } : { duration: 0.28, ease: [0.2, 0.8, 0.2, 1] }}
        className="eterx-sidebar-shell relative bg-[var(--sidebar-bg)] shadow-none flex flex-col shrink-0 z-[100] h-full overflow-hidden [-webkit-app-region:no-drag]"
      >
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
          <nav aria-label="Primary navigation" className={`px-3 pb-1.5 ${ isOpen ? 'pt-1.5' : 'pt-0' }`}>
            {isOpen ? (
              // Expanded "New Chat" Button
              <Tooltip text="Start a fresh conversation" side="right">
                <button
                  type="button"
                  aria-current={isNewChatActive ? 'page' : undefined}
                  onMouseDown={(e) => triggerGlassClick(e, 'new-chat-expanded')}
                  onClick={() => { createNewChat(); setActiveView('chat'); }}
                  style={glassClickStyle('new-chat-expanded')}
                  className={`eterx-sidebar-click-surface eterx-sidebar-nav-item eterx-sidebar-new-chat ${ glassClickClass('new-chat-expanded') } ${ isNewChatActive ? 'eterx-sidebar-nav-active' : '' } w-full h-[38px] flex items-center justify-between px-3 text-[13.5px] font-medium transition-colors duration-150 ease-out group relative overflow-hidden ${ isNewChatActive
                      ? 'text-[var(--sidebar-active-text)] bg-[var(--sidebar-active-bg)] rounded-[13px]'
                      : 'text-[var(--sidebar-text)] bg-transparent rounded-[13px]'
                    }`}
                >
                  <div className="flex items-center gap-3 relative z-10">
                    <PremiumEdit className={`w-[16px] h-[16px] transition-colors duration-150 ease-out ${ isNewChatActive ? 'text-[var(--sidebar-active-text)]' : 'text-[var(--sidebar-icon)]' }`} strokeWidth={2.0} />
                    New chat
                  </div>
                </button>
              </Tooltip>
            ) : (
              // Collapsed Circular "New Chat" Button
              <Tooltip text="New chat" side="right">
                <button
                  type="button"
                  aria-current={isNewChatActive ? 'page' : undefined}
                  onMouseDown={(e) => triggerGlassClick(e, 'new-chat-collapsed')}
                  onClick={() => { createNewChat(); setActiveView('chat'); }}
                  style={glassClickStyle('new-chat-collapsed')}
                  className={`eterx-sidebar-click-surface eterx-sidebar-nav-item eterx-sidebar-new-chat ${ glassClickClass('new-chat-collapsed') } ${ isNewChatActive ? 'eterx-sidebar-nav-active' : '' } w-[38px] h-[38px] flex items-center justify-center transition-colors duration-150 ease-out group relative mx-auto ${ isNewChatActive
                      ? 'text-[var(--sidebar-active-text)] bg-[var(--sidebar-active-bg)] rounded-full'
                      : 'text-[var(--sidebar-text)] bg-transparent rounded-full'
                    }`}
                >
                  <PremiumEdit className={`w-[16px] h-[16px] transition-colors duration-150 relative z-10 ${ isNewChatActive ? 'text-[var(--sidebar-active-text)]' : 'text-[var(--sidebar-icon)]' }`} strokeWidth={2.0} />
                </button>
              </Tooltip>
            )}

            <div className="eterx-sidebar-secondary-nav" inert={isOpen && focusMode}>
              <div className={isOpen ? "space-y-0.5 pt-1" : "space-y-1.5 pt-1.5"}>
                {[
                  { id: 'tasks', label: 'Tasks', icon: AlarmClockCheck, tooltip: 'Manage tasks', preload: () => preloadAppPanel('projects'), onClick: () => setActiveView('projects'), active: activeView === 'projects' },
                  { id: 'agents', label: 'Agents', icon: Users, tooltip: 'Manage agents', preload: () => preloadAppPanel('agents'), onClick: () => setActiveView('agents'), active: activeView === 'agents' },
                  { id: 'channels', label: 'Channels', icon: LinkIcon, tooltip: 'Deploy agents to channels', preload: () => preloadAppPanel('channels'), onClick: () => setActiveView('channels'), active: activeView === 'channels' },
                ].map(item => {
                  const Icon = item.icon;
                  const isActive = item.active;

                  if (isOpen) {
                    return (
                      <Tooltip key={item.id} text={item.tooltip} side="right">
                        <button
                          type="button"
                          aria-current={isActive ? 'page' : undefined}
                          onPointerEnter={item.preload}
                          onFocus={item.preload}
                          onMouseDown={(e) => triggerGlassClick(e, `nav-${ item.id }`)}
                          onClick={item.onClick}
                          style={glassClickStyle(`nav-${ item.id }`)}
                          className={`eterx-sidebar-click-surface eterx-sidebar-nav-item ${ glassClickClass(`nav-${ item.id }`) } ${ isActive ? 'eterx-sidebar-nav-active' : '' } w-full h-[38px] flex items-center gap-3 px-3 text-[13.5px] font-medium rounded-[12px] transition-colors duration-150 ease-out group relative overflow-hidden ${ isActive
                              ? 'text-[var(--sidebar-active-text)] bg-[var(--sidebar-active-bg)]'
                              : 'text-[var(--sidebar-text)]'
                            }`}
                        >
                          <Icon
                            className={`w-[16px] h-[16px] transition-colors duration-150 ease-out relative z-10 ${ isActive ? 'text-[var(--sidebar-active-text)]' : 'text-[var(--sidebar-icon)]'
                              }`}
                            strokeWidth={2.0}
                          />
                          <span className="relative z-10 whitespace-nowrap">{item.label}</span>
                        </button>
                      </Tooltip>
                    );
                  } else {
                    return (
                      <Tooltip key={item.id} text={item.tooltip} side="right">
                        <button
                          type="button"
                          aria-label={item.label}
                          aria-current={isActive ? 'page' : undefined}
                          onPointerEnter={item.preload}
                          onFocus={item.preload}
                          onMouseDown={(e) => triggerGlassClick(e, `nav-${ item.id }`)}
                          onClick={item.onClick}
                          style={glassClickStyle(`nav-${ item.id }`)}
                          className={`eterx-sidebar-click-surface eterx-sidebar-nav-item ${ glassClickClass(`nav-${ item.id }`) } ${ isActive ? 'eterx-sidebar-nav-active' : '' } w-[38px] h-[38px] flex items-center justify-center rounded-full transition-colors duration-150 ease-out group relative mx-auto ${ isActive
                              ? 'text-[var(--sidebar-active-text)] bg-[var(--sidebar-active-bg)]'
                              : 'text-[var(--sidebar-text)]'
                            }`}
                        >
                          <Icon
                            className={`w-[16px] h-[16px] transition-colors duration-150 ease-out relative z-10 ${ isActive ? 'text-[var(--sidebar-active-text)]' : 'text-[var(--sidebar-icon)]'
                              }`}
                            strokeWidth={2.0}
                          />
                        </button>
                      </Tooltip>
                    );
                  }
                })}
              </div>
            </div>
          </nav>

          {/* Expanded Recents List */}
          {isOpen ? (
            <div className="eterx-sidebar-recents min-h-0 flex-1 mt-0 ml-1 mr-1 mb-1 bg-transparent rounded-[16px] border border-transparent flex flex-col py-3 overflow-hidden relative">
              <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-transparent" />
              <div className="flex items-center justify-between pl-3.5 pr-1.5 mb-1.5 min-h-[26px] relative z-30">
                <div ref={projectMenuRef} className="relative flex min-w-0 flex-1">
                  {isSelectMode ? (
                    <span className="eterx-sidebar-section-title text-[13px] font-medium text-[var(--sidebar-muted-text)] tracking-normal shrink-0 transition-colors duration-150">
                      {`${ selectedCount } selected`}
                    </span>
                  ) : (
                    <button
                      type="button"
                      aria-label={`Chat scope: ${scopeLabel}`}
                      title={scopeLabel}
                      aria-haspopup="menu"
                      aria-expanded={projectMenuOpen}
                      onClick={(event) => {
                        event.stopPropagation();
                        const bounds = event.currentTarget.getBoundingClientRect();
                        const menuWidth = Math.min(SIDEBAR_SCOPE_MENU_MAX_WIDTH, Math.max(180, sidebarWidth - 48), window.innerWidth - 16);
                        setProjectMenuPosition({
                          top: Math.round(bounds.bottom + 6),
                          left: Math.max(8, Math.min(Math.round(bounds.left), window.innerWidth - menuWidth - 8)),
                          width: menuWidth,
                        });
                        setProjectMenuOpen(open => !open);
                      }}
                      className={`eterx-sidebar-project-filter group/filter flex min-w-0 max-w-full items-center gap-1 rounded-full border border-transparent px-2 py-1 text-left text-[13px] font-medium text-[var(--sidebar-muted-text)] transition-[background-color,border-color,color,box-shadow,transform] duration-150 ease-out hover:bg-[var(--sidebar-hover-bg)] hover:text-[var(--sidebar-hover-text)] active:scale-[0.985] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)] ${ projectMenuOpen ? 'is-open' : '' }`}
                    >
                      <span className="eterx-sidebar-section-title eterx-sidebar-scope-label">
                        {scopeLabel}
                      </span>
                      <ChevronDown className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${ projectMenuOpen ? 'rotate-180' : '' }`} strokeWidth={2.1} />
                    </button>
                  )}

                  {!isSelectMode && projectMenuOpen && typeof document !== 'undefined' && createPortal(
                    <motion.div
                      ref={projectMenuPortalRef}
                      initial={reduceMotion ? false : { opacity: 0, y: -4, scale: 0.98 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={reduceMotion ? undefined : { opacity: 0, y: -3, scale: 0.98 }}
                      transition={reduceMotion ? { duration: 0 } : { duration: 0.14, ease: 'easeOut' }}
                      role="menu"
                      aria-label="Chat scope"
                      aria-orientation="vertical"
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          setProjectMenuOpen(false);
                          window.requestAnimationFrame(() => projectMenuRef.current?.querySelector<HTMLButtonElement>('button')?.focus());
                          return;
                        }
                        handleMenuKeyboardNavigation(event);
                      }}
                      style={{
                        position: 'fixed',
                        ...projectMenuPosition,
                        maxHeight: `min(360px, calc(100dvh - ${projectMenuPosition.top + 8}px))`,
                      }}
                      className="eterx-sidebar-menu eterx-sidebar-scope-menu z-[120] flex min-w-0 flex-col overflow-hidden border"
                    >
                      <div
                        ref={projectMenuScrollRef}
                        onScroll={event => updateProjectMenuScrollFades(event.currentTarget)}
                        data-fade-top={projectMenuScrollFades.top || undefined}
                        data-fade-bottom={projectMenuScrollFades.bottom || undefined}
                        className="eterx-sidebar-scroll-area min-h-0 overflow-y-auto p-1"
                      >
                        <SidebarScopeMenuItem
                          label="Recents"
                          icon={<History size={15} strokeWidth={1.8} aria-hidden="true" />}
                          selected={!focusMode && chatScope.kind === 'recents'}
                          onSelect={() => handleScopeSelect(RECENTS_CHAT_SCOPE)}
                        />
                        <SidebarScopeMenuItem
                          label="Focus mode"
                          icon={<ListFilter size={15} strokeWidth={1.8} aria-hidden="true" />}
                          selected={focusMode}
                          onSelect={() => handleScopeSelect(RECENTS_CHAT_SCOPE, focusGroup ?? 'attention')}
                        />
                        {importFolders.length > 0 && <div className="px-2 pt-2 pb-1 text-[10px] text-[var(--sidebar-muted-text)]">Folders</div>}
                        {importFolders.map(folder => (
                          <SidebarScopeMenuItem
                            key={folder}
                            label={folder}
                            icon={<FolderClosed size={15} strokeWidth={1.8} aria-hidden="true" />}
                            selected={selectedImportFolder === folder}
                            onSelect={() => handleScopeSelect({ kind: 'folder', name: folder })}
                          />
                        ))}
                        {importFolders.length > 0 && projects.length > 0 && <div className="px-2 pt-2 pb-1 text-[10px] text-[var(--sidebar-muted-text)]">Projects</div>}
                        {projects.map(project => (
                          <SidebarScopeMenuItem
                            key={project.path}
                            label={project.name}
                            title={project.path}
                            icon={<FolderClosed size={15} strokeWidth={1.8} aria-hidden="true" />}
                            selected={chatWorkspaceKey(activeProject?.path) === chatWorkspaceKey(project.path)}
                            onSelect={() => handleScopeSelect({ kind: 'project', path: project.path })}
                          />
                        ))}
                      </div>
                    </motion.div>,
                    document.body
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Tooltip text="Search all chats · Ctrl K" side="right">
                    <button
                      type="button"
                      aria-label="Search all chats"
                      onMouseDown={(event) => triggerGlassClick(event, 'search-chats')}
                      onClick={(event) => { event.stopPropagation(); onSearchClick(); }}
                      style={glassClickStyle('search-chats')}
                      className={`eterx-sidebar-click-surface ${ glassClickClass('search-chats') } h-7 w-7 inline-flex items-center justify-center rounded-[8px] border border-transparent text-[var(--sidebar-muted-text)] transition-colors hover:bg-[var(--sidebar-hover-bg)] hover:text-[var(--sidebar-hover-text)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)]`}
                    >
                      <Search className="w-[14px] h-[14px]" strokeWidth={2.1} aria-hidden="true" />
                    </button>
                  </Tooltip>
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
                            <PremiumTrash className="w-[14px] h-[14px]" />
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
                            <PremiumCheckSquare className="w-[14px] h-[14px]" strokeWidth={2.1} />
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
                aria-label={FOCUS_GROUPS.find(group => group.id === focusGroup)?.label}
                ref={scrollContainerRef}
                onScroll={handleRecentChatsScroll}
                data-fade-top={focusMode && recentScrollFades.top ? true : undefined}
                data-fade-bottom={focusMode && recentScrollFades.bottom ? true : undefined}
                className={`eterx-sidebar-recents-scroll relative z-10 min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto ${focusMode
                  ? 'eterx-sidebar-focus-list eterx-sidebar-scroll-area'
                  : 'eterx-scrollbar space-y-0.5 overscroll-contain px-2'}`}
                style={{ scrollBehavior: isDragSelecting ? 'auto' : undefined }}
              >
                <ChatHistoryNotice status={historyStatus} onRetry={retryHistory}
                  className="mx-1 my-2 rounded-xl px-3 py-2 text-[var(--sidebar-muted-text)]" />
                {preserveFocusRows('tasks:', !isSelectMode && displayedTasks.map(task => (
                  <FocusTaskRow
                    key={task.id}
                    task={task}
                    workspace={getWorkspace(task)}
                    status={taskStates.get(task.id)?.status}
                    onOpen={onOpenFocusTask}
                  />
                )))}
                {historyStatus === 'ready' && displayedChats.length === 0 && displayedTasks.length === 0 && (
                  isProjectPending ? (
                    <div role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-[var(--sidebar-muted-text)]">
                      <SidebarLoadingSpinner className="h-4 w-4" /> Switching chat view…
                    </div>
                  ) : (
                    <div className="eterx-sidebar-empty eterx-focus-list-empty px-3 py-2 text-[12.5px] text-[var(--sidebar-muted-text)]">
                      {focusGroup ? FOCUS_GROUPS.find(group => group.id === focusGroup)?.empty
                        : selectedImportFolder ? 'No chats in this folder yet' : selectedProjectPath ? 'No chats in this project yet' : 'No recent chats'}
                    </div>
                  )
                )}
                {preserveFocusRows('chats:', visibleChats.map((chat) => {
                    const isActive = (activeChatId === chat.id || (additionalActiveChatIds instanceof Set ? additionalActiveChatIds.has(chat.id) : Array.isArray(additionalActiveChatIds) ? additionalActiveChatIds.includes(chat.id) : false)) && activeView === 'chat';
                    const focusChat = focusDetails.get(chat.id);
                    const focusWorkspace = focusMode ? getWorkspace(chat) : undefined;
                    const focusCommits = focusChat?.commits ?? [];
                    const importProvider = chat.importOrigin?.provider === 'claude' ? 'anthropic'
                      : chat.importOrigin?.provider === 'codex' ? 'codex' : undefined;
                    const isWorking = focusMode ? focusChat?.group === 'working' : runningChats?.has(chat.id) ?? false;
                    const hasUnread = !isWorking && (!focusMode || !isActive) && (unreadChats?.has(chat.id) ?? false);
                    const isMenuOpen = menuState?.id === chat.id;
                    const isSelected = selectedChatIds.has(chat.id);
                    const timeLabel = formatChatUpdatedAt(chat.updatedAt, now);
                    const updatedTime = timeLabel && new Date(chat.updatedAt).toLocaleString();
                    const task = focusChat?.task;
                    const focusMetadata = focusChat?.nextRunAt
                      ? [task && shortFocusTaskTitle(task.title), formatFocusDate(focusChat.nextRunAt)].filter(Boolean).join(' · ')
                      : task ? shortFocusTaskTitle(task.title) : undefined;
                    const canSettle = focusChat && canSettleFocusItem(focusChat.status);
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
                    const chatTitle = editingChatId === chat.id && !isWorking ? (
                      <input
                        autoFocus
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        onBlur={() => {
                          if (editTitle.trim() && editTitle !== chat.title) renameChat(chat.id, editTitle.trim());
                          setEditingChatId(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            if (editTitle.trim() && editTitle !== chat.title) renameChat(chat.id, editTitle.trim());
                            setEditingChatId(null);
                          } else if (e.key === 'Escape') {
                            setEditingChatId(null);
                          }
                        }}
                        className={focusMode ? 'eterx-sidebar-focus-title-input'
                          : 'bg-transparent border-none outline-hidden text-[var(--sidebar-strong-text)] font-medium w-full text-[13px] leading-normal relative z-10 p-0 m-0'}
                        onClick={(e) => e.stopPropagation()}
                      />
                    ) : focusMode ? (
                      <>
                        <span className="eterx-sidebar-focus-title" title={chat.title}>{chat.title}</span>
                        {chat.isFavorite && <PremiumStar className="size-3 shrink-0 text-yellow-500/90" aria-hidden="true" />}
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
                        ref={(element) => { chatMenuButtonRefs.current[chat.id] = element; }}
                        onMouseDown={focusMode ? undefined : (e) => triggerGlassClick(e, `chat-menu-${ chat.id }`)}
                        style={focusMode ? undefined : glassClickStyle(`chat-menu-${ chat.id }`)}
                        className={focusMode ? 'eterx-sidebar-focus-options'
                          : `eterx-sidebar-click-surface eterx-sidebar-chat-menu-button ${ glassClickClass(`chat-menu-${ chat.id }`) } absolute inset-0 z-20 flex items-center justify-center rounded-[8px] transition-opacity duration-150 ease-out focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)] ${ isMenuOpen ? 'opacity-100 text-[var(--sidebar-active-text)]' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 text-[var(--sidebar-muted-text)]' }`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isMenuOpen) {
                            setMenuState(null);
                          } else {
                            const rect = e.currentTarget.getBoundingClientRect();
                            const dropUp = rect.bottom + 350 > window.innerHeight;
                            setMenuState({ id: chat.id, x: rect.right, y: dropUp ? rect.top : rect.bottom, dropUp, anchoredToButton: true });
                          }
                        }}
                      >
                        <PremiumMoreHorizontal className="w-4 h-4 transition-colors duration-150" />
                      </button>
                    );

                    const row = (
                      <div
                        key={chat.id}
                        role="button"
                        tabIndex={0}
                        aria-label={`Open chat ${ chat.title }${ focusChat?.status ? ', ' + focusChat.status : hasUnread ? ', unread agent update' : '' }`}
                        aria-describedby={!focusMode && !isSelectMode ? `sidebar-chat-status-${chat.id}` : undefined}
                        aria-pressed={isSelectMode ? isSelected : undefined}
                        onPointerDown={(e) => {
                          if (!focusMode) triggerGlassClick(e, `chat-${ chat.id }`);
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
                          setMenuState({ id: chat.id, x: e.clientX, y: e.clientY, dropUp: e.clientY + 350 > window.innerHeight });
                        }}
                        data-chat-id={chat.id}
                        data-focus-status={focusChat?.status}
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
                            chatMenuButtonRefs.current[chat.id]?.click();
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
                        style={focusMode ? undefined : glassClickStyle(`chat-${ chat.id }`)}
                        className={focusMode
                          ? `eterx-sidebar-focus-row ${isSelectMode ? 'select-none touch-none' : ''}`
                          : `eterx-sidebar-click-surface eterx-sidebar-chat-row ${ glassClickClass(`chat-${ chat.id }`) } ${ isActive && !isSelectMode ? 'eterx-sidebar-chat-active' : '' } ${ isWorking && !isSelectMode ? 'eterx-sidebar-chat-working' : '' } ${ hasUnread && !isSelectMode ? 'eterx-sidebar-chat-unread' : '' } ${ isSelectMode && isSelected ? 'eterx-sidebar-chat-selected' : '' } w-full min-h-[38px] text-left px-3 transition-colors duration-150 ease-out flex items-center group cursor-pointer text-[13px] leading-normal rounded-[10px] border relative z-0 overflow-hidden ${ isActive && !isSelectMode ? 'bg-[var(--sidebar-active-bg)] text-[var(--sidebar-active-text)] border-transparent font-medium' : isWorking && !isSelectMode ? 'bg-transparent text-[var(--sidebar-text)] border-transparent' : 'text-[var(--sidebar-text)] border-transparent' } ${ isSelectMode && isSelected ? 'bg-[var(--sidebar-active-bg)] text-[var(--sidebar-active-text)] border-transparent' : '' } ${ isSelectMode ? 'select-none touch-none' : '' }`}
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
                            status={focusChat?.status}
                            age={timeLabel}
                            date={updatedTime}
                            title={chatTitle}
                            metadata={focusMetadata}
                            actions={focusActions}
                            input={focusInput}
                            model={focusChat?.model}
                            fallback={importProvider}
                            options={!isSelectMode ? chatOptionsButton : undefined}
                            commits={!isSelectMode ? focusCommits : undefined}
                          />
                        ) : (
                          <>
                            <div className="eterx-sidebar-chat-content relative z-10 flex min-w-0 flex-1 flex-col py-1">
                              {!isSelectMode && (
                                <SidebarChatStatus chatId={chat.id} title={chat.title} working={isWorking}
                                  ledger={liveChatLedger} focusedQuestion={focusedQuestion} onOpenQuestion={onOpenFocusQuestion} />
                              )}
                              {chatTitle}
                            </div>

                            {!isSelectMode && (
                              <div className="eterx-sidebar-chat-meta ml-1.5 flex shrink-0 items-center justify-end relative z-10">
                                {chat.importOrigin && <ImportOriginMark origin={chat.importOrigin} folder={chat.importFolder} />}
                                {hasUnread && <span className="eterx-sidebar-unread-dot" title="Unread agent update" aria-hidden="true" />}
                                <div className="relative w-7 h-7 shrink-0 flex items-center justify-center">
                                  {!isWorking && !hasUnread && timeLabel && (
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
                        disabled={isSelectMode || Boolean(menuState) || projectMenuOpen || editingChatId === chat.id}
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
                  }))}
                {visibleChatCount < displayedChats.length && (
                  <div className="px-3 py-2 text-center text-[11px] text-[var(--sidebar-muted-text)]">
                    Scroll for {displayedChats.length - visibleChatCount} older chats
                  </div>
                )}
              </div>
              {focusGroup && (
                <div className="eterx-sidebar-focus-groups" role="group" aria-label="Focus mode groups">
                  {FOCUS_GROUPS.map(group => (
                    <button
                      key={group.id}
                      ref={button => { focusGroupButtons.current[group.id] = button; }}
                      type="button"
                      aria-pressed={focusGroup === group.id}
                      aria-controls="eterx-sidebar-recent-chats"
                      onClick={() => changeFocusGroup(group.id)}
                      className="eterx-sidebar-focus-group"
                    >
                      <span>{group.label} ({focusGroups[group.id].length + unlinkedTasks[group.id].length})</span>
                      <span className="eterx-sidebar-focus-group-rule" aria-hidden="true" />
                      <ChevronUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="flex-1" />
          )}

          {/* Bottom Profile Area */}
          {isOpen ? (
            <div className="eterx-sidebar-profile relative z-10 px-2 py-2 border-t border-transparent bg-transparent">
              <Tooltip text="Open settings" side="right">
                <button
                  type="button"
                  onMouseDown={(e) => triggerGlassClick(e, 'profile-card')}
                  onPointerEnter={() => preloadAppPanel('settings')}
                  onFocus={() => preloadAppPanel('settings')}
                  onClick={onSettingsClick}
                  disabled={!onSettingsClick}
                  aria-label="Open settings"
                style={glassClickStyle('profile-card')}
                className={`eterx-sidebar-click-surface eterx-sidebar-profile-card eterx-sidebar-settings-button ${ glassClickClass('profile-card') } flex h-[42px] w-full cursor-pointer items-center gap-3 rounded-[10px] border border-transparent px-3 text-left text-[var(--sidebar-text)] transition-colors duration-150 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)] group`}
                >
                  <span className="eterx-sidebar-profile-action flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] border border-transparent text-current transition-colors">
                    <PremiumSettings className="w-4 h-4 transition-colors duration-150" strokeWidth={2.15} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-current transition-colors">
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
                  onMouseDown={(e) => triggerGlassClick(e, 'profile-settings-collapsed')}
                  onPointerEnter={() => preloadAppPanel('settings')}
                  onFocus={() => preloadAppPanel('settings')}
                  onClick={onSettingsClick}
                  aria-label="Open settings"
                  disabled={!onSettingsClick}
                  style={glassClickStyle('profile-settings-collapsed')}
                  className={`eterx-sidebar-click-surface eterx-sidebar-profile-icon-button ${ glassClickClass('profile-settings-collapsed') } w-[38px] h-[38px] flex items-center justify-center rounded-[12px] text-[var(--sidebar-muted-text)] border border-transparent hover:bg-[var(--sidebar-hover-bg)] hover:text-[var(--sidebar-hover-text)] transition-colors duration-150 group`}
                >
                  <PremiumSettings className="w-[18px] h-[18px] transition-colors duration-150" strokeWidth={2.15} />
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

      {menuState && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-[999999]"
          onClick={(e) => { e.stopPropagation(); setMenuState(null); }}
          onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setMenuState(null); }}
        >
          <AnimatePresence>
            <motion.div
              ref={chatMenuRef}
              initial={reduceMotion ? false : { opacity: 0, y: menuState.dropUp ? 5 : -5, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reduceMotion ? undefined : { opacity: 0, scale: 0.95 }}
              transition={reduceMotion ? { duration: 0 } : { duration: 0.15, ease: "easeOut" }}
              role="menu"
              aria-label={menuState.snoozeRunId ? 'Snooze thread' : `Chat options for ${ chats.find(chat => chat.id === menuState.id)?.title || 'conversation' }`}
              aria-busy={chatActionPending}
              aria-orientation="vertical"
              onKeyDown={(event) => {
                if (menuState.snoozeRunId && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
                  event.preventDefault();
                  event.stopPropagation();
                  setMenuState({ ...menuState, snoozeRunId: undefined });
                  return;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  const chatId = menuState.id;
                  setMenuState(null);
                  restoreChatMenuFocus(chatId);
                  return;
                }
                handleMenuKeyboardNavigation(event);
              }}
              onClick={(e) => e.stopPropagation()}
              onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
              style={{
                position: 'fixed',
                left: chatMenuPosition?.id === menuState.id ? chatMenuPosition.left : menuState.x,
                top: chatMenuPosition?.id === menuState.id ? chatMenuPosition.top : menuState.y,
                visibility: chatMenuPosition?.id === menuState.id ? 'visible' : 'hidden',
                maxHeight: 'calc(100dvh - 16px)',
                maxWidth: 'calc(100vw - 16px)',
                overflowY: 'auto',
              }}
              className="eterx-sidebar-menu w-52 max-h-[calc(100vh-16px)] overflow-y-auto bg-[var(--sidebar-menu-bg)] border border-transparent rounded-[12px] p-1.5 flex flex-col gap-0.5"
            >
              {chatActionError?.id === menuState.id && <div role="alert" className="mx-1 mb-1 rounded-lg bg-[var(--sidebar-hover-bg)] px-3 py-2 text-xs leading-relaxed text-[var(--sidebar-muted-text)]">
                <p>{chatActionError.message}</p>
                {(chatActionError.kind === 'copy' || chatActionError.kind === 'window') && (
                  <button type="button" role="menuitem" disabled={chatActionPending}
                    onClick={(event) => { event.stopPropagation(); void runChatAction(chatActionError.kind === 'copy' ? copyChat : openChatWindow, menuState.id, chatActionError.kind); }}
                    className="mt-1.5 inline-flex items-center gap-1.5 rounded-md py-1 text-[var(--sidebar-text)] hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)]">
                    <RefreshCw className="h-3 w-3" aria-hidden="true" /> Try again
                  </button>
                )}
              </div>}
              {menuState.snoozeRunId ? (
                <>
                  <button type="button" role="menuitem" className="eterx-sidebar-menu-item eterx-sidebar-snooze-menu-item"
                    onClick={() => setMenuState({ ...menuState, snoozeRunId: undefined })}>
                    <ChevronLeft className="h-4 w-4 shrink-0" aria-hidden="true" /> Chat options
                  </button>
                  {menuRunId === menuState.snoozeRunId ? getSnoozeOptions(Date.now()).map(({ label, wakeAt }) => (
                    <button key={label} type="button" role="menuitem" className="eterx-sidebar-menu-item eterx-sidebar-snooze-menu-item"
                      disabled={chatActionPending}
                      onClick={() => void runChatAction(id => setThreadSnooze(id, menuRunId, wakeAt), menuState.id, 'snooze')}>
                      <span className="min-w-0 flex-1">{label}</span>
                      <span className="shrink-0 tabular-nums opacity-70">{formatScheduledDateTime(wakeAt, false)}</span>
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
                  <button type="button" role="menuitem" disabled={chatActionPending}
                    className="eterx-sidebar-menu-item eterx-sidebar-snooze-menu-item"
                    aria-haspopup="menu"
                    onClick={() => setMenuState({ ...menuState, snoozeRunId: menuRunId })}
                    onKeyDown={event => {
                      if (event.key !== 'ArrowRight') return;
                      event.preventDefault();
                      setMenuState({ ...menuState, snoozeRunId: menuRunId });
                    }}>
                    <Clock3 className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="flex-1">{menuRun?.threadSnooze ? 'Change snooze' : 'Snooze thread'}</span>
                    <ChevronRight className="eterx-sidebar-menu-chevron h-4 w-4 shrink-0" aria-hidden="true" />
                  </button>
                  {menuRun?.threadSnooze && (
                    <button type="button" role="menuitem" className="eterx-sidebar-menu-item eterx-sidebar-snooze-menu-item" disabled={chatActionPending}
                      onClick={() => void runChatAction(id => setThreadSnooze(id, menuRunId, null), menuState.id, 'resume')}>
                      {pendingChatAction?.id === menuState.id && pendingChatAction.kind === 'resume' ? (
                        <><SidebarLoadingSpinner className="h-4 w-4" /> <span role="status">Resuming…</span></>
                      ) : <><Play className="h-4 w-4 shrink-0" aria-hidden="true" /> Resume now</>}
                    </button>
                  )}
                </>
              )}
              <button type="button" role="menuitem" disabled={chatActionPending}
                onClick={(event) => { event.stopPropagation(); void runChatAction(copyChat, menuState.id, 'copy'); }}
                className="eterx-sidebar-menu-item w-full px-3 py-2 text-[13px] font-medium text-[var(--sidebar-muted-text)] hover:text-[var(--sidebar-hover-text)] hover:bg-[var(--sidebar-hover-bg)] rounded-[10px] flex items-center gap-3 transition-colors duration-150 text-left disabled:opacity-50 disabled:cursor-wait">
                {pendingChatAction?.id === menuState.id && pendingChatAction.kind === 'copy' ? <>
                  <SidebarLoadingSpinner className="h-4 w-4" />
                  <span aria-live="polite">Copying…</span>
                </> : <><CopyChatIcon className="w-4 h-4 shrink-0" strokeWidth={1.75} aria-hidden="true" /> Copy Chat</>}
              </button>
              {menuFocusChat?.task && (
                <button type="button" role="menuitem" onClick={event => {
                  event.stopPropagation();
                  onOpenFocusTask(menuFocusChat.task!);
                  setMenuState(null);
                }} className="eterx-sidebar-menu-item flex w-full items-center gap-3 rounded-[10px] px-3 py-2 text-left text-[13px] font-medium text-[var(--sidebar-muted-text)]">
                  <AlarmClockCheck className="h-4 w-4 shrink-0" aria-hidden="true" />View scheduled task
                </button>
              )}
              {focusMode && (
                <button type="button" role="menuitem" onClick={event => {
                  event.stopPropagation();
                  setMenuState(null);
                  onScheduleInChat(menuState.id);
                }} className="eterx-sidebar-menu-item flex w-full items-center gap-3 rounded-[10px] px-3 py-2 text-left text-[13px] font-medium text-[var(--sidebar-muted-text)]">
                  <AlarmClockCheck className="h-4 w-4 shrink-0" aria-hidden="true" />Schedule task…
                </button>
              )}
              {menuFocusChat && canSettleFocusItem(menuFocusChat.status) && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={chatActionPending}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSetChatSettled(menuState.id, menuFocusChat.group !== 'settled');
                    setMenuState(null);
                    if (focusGroup) window.requestAnimationFrame(() => focusGroupButtons.current[focusGroup]?.focus());
                  }}
                  className="eterx-sidebar-menu-item flex w-full items-center gap-3 rounded-[10px] px-3 py-2 text-left text-[13px] font-medium text-[var(--sidebar-muted-text)] disabled:opacity-50"
                >
                  {menuFocusChat.group === 'settled' ? (
                    <><RotateCcw className="h-4 w-4 shrink-0" aria-hidden="true" /> Move to Attention Needed</>
                  ) : (
                    <><CircleCheck className="h-4 w-4 shrink-0" aria-hidden="true" /> Settle chat</>
                  )}
                </button>
              )}
              <button type="button" role="menuitem" disabled={chatActionPending}
                onClick={(event) => { event.stopPropagation(); void runChatAction(openChatWindow, menuState.id, 'window'); }}
                className="eterx-sidebar-menu-item w-full px-3 py-2 text-[13px] font-medium text-[var(--sidebar-muted-text)] hover:text-[var(--sidebar-hover-text)] hover:bg-[var(--sidebar-hover-bg)] rounded-[10px] flex items-center gap-3 transition-colors duration-150 text-left disabled:opacity-50 disabled:cursor-wait">
                {pendingChatAction?.id === menuState.id && pendingChatAction.kind === 'window' ? <>
                  <SidebarLoadingSpinner className="h-4 w-4" />
                  <span aria-live="polite">Opening…</span>
                </> : <><OpenChatWindowIcon className="w-4 h-4 shrink-0" strokeWidth={1.75} aria-hidden="true" /> Open in New Window</>}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={chatActionPending || menuFocusChat?.group === 'working' || runningChats?.has(menuState.id)}
                onClick={(e) => {
                  e.stopPropagation();
                  setEditingChatId(menuState.id);
                  setEditTitle(chats.find(c => c.id === menuState.id)?.title || "");
                  setMenuState(null);
                }}
                className="eterx-sidebar-menu-item w-full px-3 py-2 text-[13px] font-medium text-[var(--sidebar-muted-text)] hover:text-[var(--sidebar-hover-text)] hover:bg-[var(--sidebar-hover-bg)] rounded-[10px] flex items-center gap-3 transition-colors duration-150 ease-out text-left group/btn"
              >
                <PremiumEdit className="w-4 h-4 text-[var(--sidebar-icon)] group-hover/btn:text-[var(--sidebar-hover-text)] transition-colors duration-150" /> Rename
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
                className="eterx-sidebar-menu-item w-full px-3 py-2 text-[13px] font-medium text-[var(--sidebar-muted-text)] hover:text-[var(--sidebar-hover-text)] hover:bg-[var(--sidebar-hover-bg)] rounded-[10px] flex items-center gap-3 transition-colors duration-150 ease-out text-left group/btn"
              >
                <PremiumStar className="w-4 h-4 text-[var(--sidebar-icon)] group-hover/btn:text-[var(--sidebar-hover-text)] transition-colors duration-150" />
                {chats.find(c => c.id === menuState.id)?.isFavorite ? 'Remove from favorites' : 'Add to favorites'}
              </button>
              <button
                ref={moveProjectTriggerRef}
                type="button"
                role="menuitem"
                disabled={chatActionPending}
                aria-haspopup="menu"
                aria-expanded={Boolean(moveProjectMenu)}
                data-active={moveProjectMenu ? 'true' : undefined}
                aria-controls={moveProjectMenu ? 'sidebar-move-project-menu' : undefined}
                onPointerEnter={() => openMoveProjectMenu()}
                onPointerLeave={scheduleMoveProjectMenuClose}
                onClick={() => openMoveProjectMenu(true)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowRight') {
                    event.preventDefault();
                    event.stopPropagation();
                    openMoveProjectMenu(true);
                  }
                }}
                className={`eterx-sidebar-menu-item w-full px-3 py-2 text-[13px] font-medium text-[var(--sidebar-muted-text)] hover:text-[var(--sidebar-hover-text)] hover:bg-[var(--sidebar-hover-bg)] rounded-[10px] flex items-center gap-3 transition-colors duration-150 ease-out text-left justify-between group/btn ${moveProjectMenu ? 'bg-[var(--sidebar-hover-bg)] text-[var(--sidebar-hover-text)]' : ''}`}
              >
                <div className="flex items-center gap-3">
                  <FolderClosed className="w-4 h-4 text-[var(--sidebar-icon)] group-hover/btn:text-[var(--sidebar-hover-text)] transition-colors duration-150" strokeWidth={2.0} /> Move to Project
                </div>
                <ChevronRight className="eterx-sidebar-menu-chevron w-4 h-4 text-[var(--sidebar-muted-text)] transition-colors duration-150" />
              </button>

              <div className="h-[1px] w-full bg-[var(--sidebar-menu-border)] my-1 rounded-full" />

              <button
                type="button"
                role="menuitem"
                disabled={chatActionPending}
                className="eterx-sidebar-menu-danger w-full px-3 py-2 text-[13px] font-medium text-[var(--sidebar-danger-text)] hover:text-[var(--sidebar-danger-text)] hover:bg-[var(--sidebar-danger-bg)] rounded-[10px] flex items-center gap-3 transition-colors duration-150 ease-out text-left group/btn"
                onClick={(e) => {
                  e.stopPropagation();
                  deleteChat(menuState.id);
                  setMenuState(null);
                }}
              >
                <PremiumTrash className="w-4 h-4 transition-colors duration-150" /> Delete
              </button>
                </>
              )}
            </motion.div>
          </AnimatePresence>
          {moveProjectMenu && (
            <div
              ref={moveProjectMenuRef}
              id="sidebar-move-project-menu"
              role="menu"
              aria-label="Move chat to project"
              aria-orientation="vertical"
              className="eterx-sidebar-menu eterx-move-project-menu fixed z-10 flex flex-col overflow-hidden border border-[var(--sidebar-menu-border)] shadow-xl"
              style={moveProjectMenu}
              onPointerEnter={keepMoveProjectMenuOpen}
              onPointerLeave={() => {
                if (!moveProjectMenuRef.current?.contains(document.activeElement)) scheduleMoveProjectMenuClose();
              }}
              onFocusCapture={keepMoveProjectMenuOpen}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) scheduleMoveProjectMenuClose();
              }}
              onClick={(event) => event.stopPropagation()}
              onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Escape' || event.key === 'ArrowLeft') {
                  event.preventDefault();
                  setMoveProjectMenu(null);
                  moveProjectTriggerRef.current?.focus();
                  return;
                }
                if (event.key === 'Tab') {
                  setMoveProjectMenu(null);
                  setMenuState(null);
                  restoreChatMenuFocus(menuState.id);
                  return;
                }
                if (event.target instanceof HTMLInputElement && !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
                handleMenuKeyboardNavigation(event);
              }}
            >
              <div className="flex shrink-0 items-center justify-between px-2.5 py-1.5 text-[11px] font-medium text-[var(--sidebar-muted-text)]">
                <span>Move to</span>
                <span className="tabular-nums opacity-60">{projects.length} {projects.length === 1 ? 'project' : 'projects'}</span>
              </div>
              {projects.length > 6 && (
                <div className="relative mx-1 mb-1.5 shrink-0">
                  <Search className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-[var(--sidebar-muted-text)]" aria-hidden="true" />
                  <input
                    type="search"
                    aria-label="Search projects"
                    placeholder="Search projects…"
                    value={moveProjectSearch}
                    onChange={event => setMoveProjectSearch(event.target.value)}
                    className="h-8 w-full rounded-[7px] border border-[var(--sidebar-menu-border)] bg-[var(--sidebar-hover-bg)] pl-7 pr-2 text-[12px] text-[var(--sidebar-text)] placeholder:text-[var(--sidebar-muted-text)] focus:outline-none focus:ring-1 focus:ring-[var(--sidebar-focus-ring)]"
                  />
                </div>
              )}
              <div className="eterx-move-project-list min-h-0 overflow-y-auto overscroll-contain" role="group" aria-label="Destinations">
              {[{ path: null, name: 'No project' }, ...matchingMoveProjects].map(project => {
                const currentPath = chatWorkspaceKey(chats.find(chat => chat.id === menuState.id)?.workspacePath);
                const isCurrent = currentPath === chatWorkspaceKey(project.path);
                return (
                  <button
                    key={project.path || 'no-project'}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isCurrent}
                    title={project.path || 'No project'}
                    className="eterx-sidebar-menu-item flex w-full shrink-0 items-center gap-3 rounded-[10px] px-3 py-2 text-left text-[13px] font-medium text-[var(--sidebar-muted-text)] transition-colors hover:bg-[var(--sidebar-hover-bg)] hover:text-[var(--sidebar-hover-text)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--sidebar-focus-ring)]"
                    onClick={() => {
                      const chatId = menuState.id;
                      if (!isCurrent) moveChatToProject(chatId, project.path);
                      setMoveProjectMenu(null);
                      setMenuState(null);
                      restoreChatMenuFocus(chatId);
                    }}
                  >
                    {project.path ? <FolderClosed className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} /> : <History className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{project.name}</span>
                      {project.path && duplicateProjectNames.has(project.name.toLowerCase()) && <span className="block truncate text-[10px] font-normal opacity-60">{project.path}</span>}
                    </span>
                    <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">{isCurrent && <Check className="h-3.5 w-3.5" />}</span>
                  </button>
                );
              })}
              {projects.length === 0 && <div className="px-3 py-2 text-[12px] leading-relaxed text-[var(--sidebar-muted-text)]">Choose a workspace folder in a chat to add a project here.</div>}
              {projects.length > 0 && matchingMoveProjects.length === 0 && <div role="status" className="px-2.5 py-3 text-[12px] text-[var(--sidebar-muted-text)]">No matching projects.</div>}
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
