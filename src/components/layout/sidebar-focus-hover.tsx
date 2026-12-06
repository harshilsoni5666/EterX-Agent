import React from 'react';
import { createPortal } from 'react-dom';
import { motion, useIsPresent, useReducedMotion } from 'framer-motion';
import { GitCommitHorizontal } from 'lucide-react';
import type { ChatCommitReceipt } from '../../lib/git/chat-commits';
import { useVisibleWorkspaceLease } from '../../lib/sidebar-focus-signals';

type PreviewKind = 'chat' | 'commits';
const CHAT_HOVER_DELAY = 520;
const WARM_CHAT_HOVER_DELAY = 120;
const REOPEN_WINDOW_MS = 400;
const COMMIT_HOVER_DELAY = 300;
const PREFETCH_HOVER_DELAY = 150;
const CLOSE_BRIDGE_DELAY = 140;
let lastHoverClosedAt = 0;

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
  const [open, setOpen] = React.useState<PreviewKind | null>(null);
  const [position, setPosition] = React.useState<{ left: number; top: number } | null>(null);
  useVisibleWorkspaceLease(row, workspacePath, desktop && present && workspaceSignalsEnabled);

  const clearTimers = React.useCallback(() => {
    window.clearTimeout(timer.current);
    window.clearTimeout(closeTimer.current);
    window.clearTimeout(prefetchTimer.current);
  }, []);

  const dismiss = React.useCallback(() => {
    clearTimers();
    hoverKind.current = null;
    setOpen(current => {
      if (current) lastHoverClosedAt = Date.now();
      return null;
    });
    setPosition(null);
  }, [clearTimers]);

  const scheduleDismiss = React.useCallback(() => {
    window.clearTimeout(timer.current);
    window.clearTimeout(prefetchTimer.current);
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      if (panel.current?.matches(':hover') || row.current?.matches(':hover')) return;
      dismiss();
    }, CLOSE_BRIDGE_DELAY);
  }, [dismiss]);

  React.useEffect(() => () => clearTimers(), [clearTimers]);
  React.useEffect(() => {
    if (disabled || (open === 'commits' && !commits.length)) dismiss();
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
    window.addEventListener('resize', place);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('pointerdown', dismissOutside, true);
    return () => {
      observer?.disconnect();
      if (open === 'commits') trigger.removeAttribute('aria-describedby');
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('pointerdown', dismissOutside, true);
    };
  }, [disabled, dismiss, id, open]);

  const show = (kind: PreviewKind) => {
    if (disabled || (kind === 'commits' && !commits.length)) return;
    window.clearTimeout(timer.current);
    window.clearTimeout(closeTimer.current);
    if (kind !== open) setPosition(null);
    setOpen(kind);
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
        const kind = previewKind(event.target);
        if (kind === hoverKind.current) return;
        window.clearTimeout(timer.current);
        window.clearTimeout(prefetchTimer.current);
        hoverKind.current = kind;
        if (!kind) {
          dismiss();
          return;
        }
        if (onIntentPrefetch) prefetchTimer.current = window.setTimeout(onIntentPrefetch, PREFETCH_HOVER_DELAY);
        const warm = open !== null || Date.now() - lastHoverClosedAt <= REOPEN_WINDOW_MS;
        const delay = kind === 'commits' ? COMMIT_HOVER_DELAY : (warm ? WARM_CHAT_HOVER_DELAY : CHAT_HOVER_DELAY);
        timer.current = window.setTimeout(() => show(kind), delay);
      }}
      onPointerLeave={event => {
        hoverKind.current = null;
        if (event.pointerType === 'mouse') scheduleDismiss();
        else dismiss();
      }}
      onWheel={dismiss}
      onPointerDown={() => {
        onIntentPrefetch?.();
        dismiss();
      }}
      onFocusCapture={event => {
        if (!event.target.matches(':focus-visible')) return;
        const kind = previewKind(event.target);
        if (kind) show(kind);
      }}
      onBlurCapture={event => {
        const nextTarget = event.relatedTarget as Node | null;
        if (nextTarget && (row.current?.contains(nextTarget) || panel.current?.contains(nextTarget))) return;
        dismiss();
      }}
      onClickCapture={event => {
        if (!(event.target instanceof Element) || !event.target.closest(COMMIT_BADGE)) return;
        show('commits');
      }}
      onKeyDownCapture={event => {
        if (event.key === 'Escape' && (open || hoverKind.current)) {
          event.stopPropagation();
          dismiss();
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
          style={position || { visibility: 'hidden' }}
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
