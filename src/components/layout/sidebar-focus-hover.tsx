import React from 'react';
import { createPortal } from 'react-dom';
import { motion, useIsPresent, useReducedMotion } from 'framer-motion';
import { GitCommitHorizontal } from 'lucide-react';
import type { ChatCommitReceipt } from '../../lib/git/chat-commits';
import { useVisibleWorkspaceLease } from '../../lib/sidebar-focus-signals';

type PreviewKind = 'chat' | 'commits';
const CHAT_HOVER_DELAY = 600;
const WARM_CHAT_HOVER_DELAY = 260;
const MOVE_SETTLE_DELAY = 220;
const REOPEN_WINDOW_MS = 350;
const COMMIT_HOVER_DELAY = 300;
const PREFETCH_HOVER_DELAY = 220;
const CLOSE_BRIDGE_DELAY = 110;
const MOVE_RESET_DISTANCE_PX = 3;
let lastHoverClosedAt = 0;

interface HoverOwnerEntry {
  id: string;
  isPopupHovered: () => boolean;
  dismissNow: (recordClose?: boolean) => void;
}

interface PendingHoverEntry {
  id: string;
  cancel: () => void;
}

let activeHoverOwner: HoverOwnerEntry | null = null;
let pendingHoverOwner: PendingHoverEntry | null = null;

function cancelPendingHover(exceptId?: string) {
  if (!pendingHoverOwner || pendingHoverOwner.id === exceptId) return;
  const pending = pendingHoverOwner;
  pendingHoverOwner = null;
  pending.cancel();
}

function dismissOtherActiveHover(exceptId?: string, force = false) {
  if (!activeHoverOwner || activeHoverOwner.id === exceptId) return;
  if (!force && activeHoverOwner.isPopupHovered()) return;
  const active = activeHoverOwner;
  activeHoverOwner = null;
  active.dismissNow(true);
}

export const focusRowExit = {
  opacity: [1, 1, 0],
  transition: { duration: 0.36, times: [0, 0.55, 1] },
};

const COMMIT_BADGE = '[data-focus-commit-badge]';
const INTERACTIVE_SKIP = 'button, input, textarea, [data-slot="thread-pin-indicator"], [role="menu"], [data-schedule-controls]';

function previewKind(target: EventTarget | null): PreviewKind | null {
  if (!(target instanceof Element)) return null;
  if (target.closest(COMMIT_BADGE)) return 'commits';
  return target.closest(INTERACTIVE_SKIP) ? null : 'chat';
}

export function FocusChatHover({
  children,
  preview,
  commits,
  disabled: preventPreview,
  onIntentPrefetch,
  workspacePath,
  desktop = false,
  workspaceSignalsEnabled = false,
}: {
  children: React.ReactElement<{ 'aria-describedby'?: string }>;
  preview: React.ReactNode;
  commits: ChatCommitReceipt[];
  disabled: boolean;
  onIntentPrefetch?: () => void;
  workspacePath?: string | null;
  desktop?: boolean;
  workspaceSignalsEnabled?: boolean;
}) {
  const present = useIsPresent();
  const reducedMotion = useReducedMotion();
  const disabled = preventPreview || !present;
  const id = React.useId();
  const row = React.useRef<HTMLDivElement>(null);
  const panel = React.useRef<HTMLDivElement>(null);
  const timer = React.useRef<number | undefined>(undefined);
  const closeTimer = React.useRef<number | undefined>(undefined);
  const prefetchTimer = React.useRef<number | undefined>(undefined);
  const hoverKind = React.useRef<PreviewKind | null>(null);
  const pointerPos = React.useRef<{ x: number; y: number } | null>(null);
  const [open, setOpen] = React.useState<PreviewKind | null>(null);
  const [position, setPosition] = React.useState<{ left: number; top: number } | null>(null);
  useVisibleWorkspaceLease(row, workspacePath, desktop && present && workspaceSignalsEnabled);

  const clearTimers = React.useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = undefined;
    window.clearTimeout(prefetchTimer.current);
    prefetchTimer.current = undefined;
    if (pendingHoverOwner?.id === id) pendingHoverOwner = null;
  }, [id]);

  const dismiss = React.useCallback((recordClose = true) => {
    clearTimers();
    hoverKind.current = null;
    pointerPos.current = null;
    if (activeHoverOwner?.id === id) activeHoverOwner = null;
    setOpen(current => {
      if (current && recordClose) lastHoverClosedAt = Date.now();
      return null;
    });
    setPosition(null);
  }, [clearTimers, id]);

  const scheduleDismiss = React.useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    window.clearTimeout(prefetchTimer.current);
    prefetchTimer.current = undefined;
    if (pendingHoverOwner?.id === id) pendingHoverOwner = null;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = undefined;
      if (panel.current?.matches(':hover') || row.current?.matches(':hover')) return;
      dismiss(true);
    }, CLOSE_BRIDGE_DELAY);
  }, [dismiss, id]);

  React.useEffect(() => () => {
    clearTimers();
    if (activeHoverOwner?.id === id) activeHoverOwner = null;
  }, [clearTimers, id]);
  React.useEffect(() => {
    if (disabled || (open === 'commits' && !commits.length)) dismiss(false);
  }, [commits.length, disabled, dismiss, open]);

  React.useLayoutEffect(() => {
    const trigger = open === 'commits' ? row.current?.querySelector(COMMIT_BADGE) : row.current;
    const popover = panel.current;
    if (disabled || !open || !trigger || !popover) return;

    const place = () => {
      const anchor = trigger.getBoundingClientRect();
      const { width, height } = popover.getBoundingClientRect();
      const gap = 8;
      const margin = 10;
      let left = anchor.right + gap;
      let top = anchor.top;
      if (open === 'commits') {
        left = anchor.right - width;
        top = anchor.top - height - gap;
        if (top < margin) top = anchor.bottom + gap;
      } else if (left + width + margin > window.innerWidth) {
        if (anchor.left - width - gap >= margin) left = anchor.left - width - gap;
        else { left = anchor.left; top = anchor.bottom + gap; }
      }
      setPosition({
        left: Math.max(margin, Math.min(left, window.innerWidth - width - margin)),
        top: Math.max(margin, Math.min(top, window.innerHeight - height - margin)),
      });
    };

    place();
    if (open === 'commits') trigger.setAttribute('aria-describedby', id);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : undefined;
    observer?.observe(trigger);
    observer?.observe(popover);
    const dismissOutside = (event: PointerEvent) => {
      if (
        event.target instanceof Node
        && !row.current?.contains(event.target)
        && !panel.current?.contains(event.target)
      ) {
        dismiss();
      }
    };
    const dismissOnScroll = (event: Event) => {
      if (event.target instanceof Node && panel.current?.contains(event.target)) return;
      dismiss(false);
    };
    window.addEventListener('resize', place);
    window.addEventListener('scroll', dismissOnScroll, true);
    window.addEventListener('pointerdown', dismissOutside, true);
    return () => {
      observer?.disconnect();
      if (open === 'commits') trigger.removeAttribute('aria-describedby');
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', dismissOnScroll, true);
      window.removeEventListener('pointerdown', dismissOutside, true);
    };
  }, [disabled, dismiss, id, open]);

  const show = (kind: PreviewKind) => {
    if (disabled || (kind === 'commits' && !commits.length)) return;
    window.clearTimeout(timer.current);
    timer.current = undefined;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = undefined;
    if (pendingHoverOwner?.id === id) pendingHoverOwner = null;
    dismissOtherActiveHover(id, true);
    activeHoverOwner = {
      id,
      isPopupHovered: () => Boolean(panel.current?.matches(':hover')),
      dismissNow: recordClose => dismiss(recordClose),
    };
    if (kind !== open) setPosition(null);
    setOpen(kind);
  };

  const scheduleShow = (kind: PreviewKind, delay: number) => {
    window.clearTimeout(timer.current);
    pendingHoverOwner = {
      id,
      cancel: () => {
        window.clearTimeout(timer.current);
        timer.current = undefined;
        window.clearTimeout(prefetchTimer.current);
        prefetchTimer.current = undefined;
        hoverKind.current = null;
      },
    };
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      if (pendingHoverOwner?.id === id) pendingHoverOwner = null;
      show(kind);
    }, delay);
  };

  return (
    <motion.div
      ref={row}
      className="eterx-focus-preview-anchor"
      inert={!present}
      data-focus-leaving={!present || undefined}
      layout={desktop || reducedMotion ? false : 'position'}
      exit={desktop || reducedMotion ? undefined : focusRowExit}
      onPointerOver={event => {
        if (disabled || event.pointerType !== 'mouse' || event.buttons) return;
        window.clearTimeout(closeTimer.current);
        closeTimer.current = undefined;
        cancelPendingHover(id);
        const kind = previewKind(event.target);
        if (kind === hoverKind.current) return;
        window.clearTimeout(timer.current);
        timer.current = undefined;
        window.clearTimeout(prefetchTimer.current);
        prefetchTimer.current = undefined;
        hoverKind.current = kind;
        pointerPos.current = { x: event.clientX, y: event.clientY };
        if (!kind) {
          dismiss(false);
          return;
        }
        dismissOtherActiveHover(id, false);
        if (onIntentPrefetch) {
          prefetchTimer.current = window.setTimeout(() => {
            prefetchTimer.current = undefined;
            onIntentPrefetch();
          }, PREFETCH_HOVER_DELAY);
        }
        const warm = open !== null || Date.now() - lastHoverClosedAt <= REOPEN_WINDOW_MS;
        const delay = kind === 'commits' ? COMMIT_HOVER_DELAY : (warm ? WARM_CHAT_HOVER_DELAY : CHAT_HOVER_DELAY);
        scheduleShow(kind, delay);
      }}
      onPointerMove={event => {
        if (disabled || event.pointerType !== 'mouse' || event.buttons) return;
        const kind = hoverKind.current;
        if (!kind || open === kind || timer.current === undefined) return;
        const prev = pointerPos.current;
        pointerPos.current = { x: event.clientX, y: event.clientY };
        if (!prev) return;
        if (Math.hypot(event.clientX - prev.x, event.clientY - prev.y) < MOVE_RESET_DISTANCE_PX) return;
        const warm = activeHoverOwner !== null || Date.now() - lastHoverClosedAt <= REOPEN_WINDOW_MS;
        scheduleShow(kind, kind === 'commits' ? COMMIT_HOVER_DELAY : (warm ? MOVE_SETTLE_DELAY : CHAT_HOVER_DELAY));
      }}
      onPointerLeave={event => {
        hoverKind.current = null;
        pointerPos.current = null;
        if (event.pointerType === 'mouse') scheduleDismiss();
        else dismiss(false);
      }}
      onWheel={() => dismiss(false)}
      onPointerDown={() => {
        onIntentPrefetch?.();
        dismiss(false);
      }}
      onFocusCapture={event => {
        if (!event.target.matches(':focus-visible')) return;
        const kind = previewKind(event.target);
        if (kind) show(kind);
      }}
      onBlurCapture={event => {
        const nextTarget = event.relatedTarget as Node | null;
        if (nextTarget && (row.current?.contains(nextTarget) || panel.current?.contains(nextTarget))) return;
        dismiss(false);
      }}
      onClickCapture={event => {
        if (!(event.target instanceof Element) || !event.target.closest(COMMIT_BADGE)) return;
        show('commits');
      }}
      onKeyDownCapture={event => {
        if (event.key === 'Escape' && (open || hoverKind.current)) {
          event.stopPropagation();
          dismiss(false);
        }
      }}
    >
      {React.cloneElement(children, { 'aria-describedby': open === 'chat' ? id : undefined })}
      {open && !disabled && createPortal(
        <div
          ref={panel}
          id={id}
          role="dialog"
          aria-label={open === 'commits' ? 'Chat commits' : 'Chat preview'}
          className="eterx-focus-preview eterx-focus-preview-interactive"
          data-kind={open}
          style={position || { visibility: 'hidden', pointerEvents: 'none' }}
          onPointerEnter={() => window.clearTimeout(closeTimer.current)}
          onPointerLeave={event => {
            if (event.pointerType === 'mouse') scheduleDismiss();
          }}
        >
          {open === 'chat' ? preview : (
            <ul className="eterx-focus-preview-commits" aria-label="Chat commits">
              {commits.slice(0, 6).map(commit => (
                <li key={commit.hash}>
                  <GitCommitHorizontal size={14} aria-hidden="true" />
                  <code>{commit.hash.slice(0, 8)}</code>
                  <span>{commit.subject}</span>
                </li>
              ))}
              {commits.length > 6 && <li className="eterx-focus-preview-more">{commits.length - 6} more</li>}
            </ul>
          )}
        </div>,
        document.body,
      )}
    </motion.div>
  );
}
