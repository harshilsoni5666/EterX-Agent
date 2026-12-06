'use client';

import React from 'react';
import { AlarmClock, Calendar, Check, Clock3, Infinity as InfinityIcon, MessageCircleQuestionMark, Pin, PinOff, Play, Reply, RotateCcw, X } from 'lucide-react';
import type { ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import { MAX_SERVER_RUN_SNOOZE_MS, resolveSnoozeOptions, type SnoozePresetId } from '../../lib/sidebar-snooze';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import { ScheduledTaskMenu } from '../ui/scheduled-task-menu';

export function FocusRowSnoozeButton({
  title,
  snoozed,
  isLiveRun,
  disabled,
  presets,
  onSnooze,
  onUnsnooze,
  onOpenCustom,
  onOpenChange,
}: {
  title: string;
  snoozed: boolean;
  isLiveRun?: boolean;
  disabled?: boolean;
  presets?: readonly SnoozePresetId[];
  onSnooze: (wakeAt: number) => void | Promise<void>;
  onUnsnooze?: () => void | Promise<void>;
  onOpenCustom: () => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = React.useState(false);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);

  const setMenuOpen = React.useCallback((next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  }, [onOpenChange]);

  React.useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    });
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (!menuRef.current?.contains(target) && !triggerRef.current?.contains(target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, setMenuOpen]);

  const options = open
    ? resolveSnoozeOptions(Date.now(), {
      includeIndefinite: !isLiveRun,
      maxMs: isLiveRun ? MAX_SERVER_RUN_SNOOZE_MS : undefined,
      presets,
    })
    : [];

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={snoozed ? `Change snooze for ${title}` : `Snooze ${title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        data-state={open ? 'open' : 'closed'}
        title={snoozed ? 'Change snooze' : 'Snooze'}
        onClick={event => {
          event.stopPropagation();
          setMenuOpen(!open);
        }}
        onPointerDown={event => event.stopPropagation()}
      >
        <Clock3 size={13.5} aria-hidden="true" />
      </button>

      {open && (
        <AdaptiveMenu
          portalAnchorRef={triggerRef}
          menuRef={menuRef}
          heightLimit={320}
          role="menu"
          aria-label={`Snooze options for ${title}`}
          className="eterx-sidebar-action-menu w-56 flex flex-col overflow-y-auto"
          data-schedule-controls
          onClick={event => event.stopPropagation()}
          onKeyDown={event => {
            if (event.key === 'Tab') {
              setMenuOpen(false);
              triggerRef.current?.focus({ preventScroll: true });
              return;
            }
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
            if (!items.length) return;
            const index = items.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
              : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
            event.preventDefault();
            event.stopPropagation();
            items[next].focus();
          }}
        >
          {snoozed && onUnsnooze && (
            <>
              <button
                type="button"
                role="menuitem"
                className="eterx-sidebar-action-item"
                onClick={() => {
                  setMenuOpen(false);
                  triggerRef.current?.focus({ preventScroll: true });
                  void onUnsnooze();
                }}
              >
                <Play size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>Wake now</span>
              </button>
              <div role="separator" className="eterx-sidebar-action-divider" />
            </>
          )}
          {options.map(option => (
            <button
              key={option.id}
              type="button"
              role="menuitem"
              className="eterx-sidebar-action-item"
              onClick={() => {
                const selected = resolveSnoozeOptions(Date.now(), {
                  includeIndefinite: !isLiveRun,
                  maxMs: isLiveRun ? MAX_SERVER_RUN_SNOOZE_MS : undefined,
                  presets,
                }).find(preset => preset.id === option.id);
                setMenuOpen(false);
                triggerRef.current?.focus({ preventScroll: true });
                if (selected) void onSnooze(selected.wakeAt);
              }}
            >
              {option.isIndefinite ? (
                <InfinityIcon size={14} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <AlarmClock size={14} strokeWidth={1.75} aria-hidden="true" />
              )}
              <span>{option.label}</span>
              <span className="ms-auto text-end text-[11px] font-normal tabular-nums text-[var(--sidebar-muted-text)]">
                {option.subtitle}
              </span>
            </button>
          ))}
          <div role="separator" className="eterx-sidebar-action-divider" />
          <button
            type="button"
            role="menuitem"
            className="eterx-sidebar-action-item"
            onClick={() => {
              setMenuOpen(false);
              triggerRef.current?.focus({ preventScroll: true });
              onOpenCustom();
            }}
          >
            <Calendar size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Custom…</span>
          </button>
        </AdaptiveMenu>
      )}
    </>
  );
}

export function FocusRowActions({
  title = 'conversation',
  settled,
  snoozed = false,
  pinned = false,
  compact = false,
  isLiveRun = false,
  canSnooze = false,
  snoozePresets,
  task,
  onViewTask,
  onSettle,
  onSnooze,
  onUnsnooze,
  onOpenCustomSnooze,
  onTogglePin,
  onActionSweepStart,
  disabled = false,
}: {
  title?: string;
  settled: boolean;
  snoozed?: boolean;
  pinned?: boolean;
  compact?: boolean;
  isLiveRun?: boolean;
  canSnooze?: boolean;
  snoozePresets?: readonly SnoozePresetId[];
  task?: ScheduledTaskRecord;
  onViewTask?: (task: ScheduledTaskRecord) => void;
  onSettle?: () => void | Promise<void>;
  onSnooze?: (wakeAt: number) => void | Promise<void>;
  onUnsnooze?: () => void | Promise<void>;
  onOpenCustomSnooze?: () => void;
  onTogglePin?: () => void;
  onActionSweepStart?: (nativeEvent: PointerEvent) => void;
  disabled?: boolean;
}) {
  const [busy, setBusy] = React.useState(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const pending = React.useRef(false);
  const [error, setError] = React.useState('');
  const run = async (action: () => void | Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (failure: unknown) {
      setError(failure instanceof Error ? failure.message : 'Unable to save this change.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const SettleIcon = settled ? RotateCcw : Check;

  return (
    <span className="eterx-focus-row-actions" data-interacting={busy || menuOpen || undefined}>
      {task && onViewTask && (
        <ScheduledTaskMenu task={task} disabled={busy || disabled} onViewTask={onViewTask} onOpenChange={setMenuOpen} />
      )}

      {onTogglePin && (
        <button
          type="button"
          disabled={busy || disabled}
          title={pinned ? 'Unpin' : 'Pin to top'}
          aria-label={pinned ? `Unpin ${title}` : `Pin ${title}`}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            onTogglePin();
          }}
        >
          {pinned ? <PinOff size={13.5} aria-hidden="true" /> : <Pin size={13.5} aria-hidden="true" />}
        </button>
      )}

      {canSnooze && onSnooze && onOpenCustomSnooze && (
        <FocusRowSnoozeButton
          title={title}
          snoozed={snoozed}
          isLiveRun={isLiveRun}
          presets={snoozePresets}
          disabled={busy || disabled}
          onSnooze={wakeAt => run(() => onSnooze(wakeAt))}
          onUnsnooze={onUnsnooze ? () => run(onUnsnooze) : undefined}
          onOpenCustom={onOpenCustomSnooze}
          onOpenChange={setMenuOpen}
        />
      )}

      {snoozed && !onSettle && onUnsnooze && (
        <button
          type="button"
          disabled={busy || disabled}
          title="Wake thread"
          aria-label={`Wake ${title}`}
          onPointerDown={event => {
            event.stopPropagation();
            if (event.button === 0) onActionSweepStart?.(event.nativeEvent);
          }}
          onClick={event => {
            event.stopPropagation();
            void run(onUnsnooze);
          }}
        >
          <Play size={13} aria-hidden="true" />
          {!compact && <span>Wake</span>}
        </button>
      )}

      {onSettle && (
        <button
          type="button"
          disabled={busy || disabled}
          title={settled ? 'Move back to Attention Needed' : 'Settle'}
          aria-label={settled ? `Restore ${title}` : `Settle ${title}`}
          onPointerDown={event => {
            event.stopPropagation();
            if (event.button === 0) onActionSweepStart?.(event.nativeEvent);
          }}
          onClick={event => {
            event.stopPropagation();
            void run(onSettle);
          }}
        >
          <SettleIcon size={13.5} aria-hidden="true" />
          {!compact && <span>{settled ? 'Restore' : 'Settle'}</span>}
        </button>
      )}
      {error && <span className="eterx-focus-action-error" role="alert">{error}</span>}
    </span>
  );
}

export function FocusWokeBadge({
  title,
  date,
  onDismiss,
}: {
  title: string;
  date?: string;
  onDismiss: () => void;
}) {
  return (
    <button
      type="button"
      className="eterx-sidebar-focus-status eterx-focus-woke-button"
      data-status="woke"
      title={date ? `Woke (${date}) · Click to dismiss` : 'Dismiss Woke notification'}
      aria-label={`Dismiss Woke notification for ${title}`}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation();
        onDismiss();
      }}
    >
      <span className="eterx-focus-woke-default" aria-hidden="true">
        <AlarmClock size={14.5} strokeWidth={1.9} />
        <span>Woke</span>
      </span>
      <span className="eterx-focus-woke-dismiss" aria-hidden="true">
        <X size={13.5} strokeWidth={2.1} />
        <span>Dismiss</span>
      </span>
    </button>
  );
}

export function FocusQuestionButton({ title, expanded, onOpen }: {
  title: string;
  expanded: boolean;
  onOpen: (trigger: HTMLButtonElement) => void;
}) {
  return (
    <button type="button" className="eterx-sidebar-focus-status eterx-focus-input-button" data-status="input"
      aria-label={'Answer question from ' + title} aria-expanded={expanded} onClick={event => {
        event.stopPropagation();
        onOpen(event.currentTarget);
      }}>
      <span className="eterx-focus-input-state eterx-focus-input-default" aria-hidden="true">
        <MessageCircleQuestionMark size={15} /> Input
      </span>
      <span className="eterx-focus-input-state eterx-focus-input-answer" aria-hidden="true">
        <Reply size={15} /> Answer
      </span>
    </button>
  );
}
