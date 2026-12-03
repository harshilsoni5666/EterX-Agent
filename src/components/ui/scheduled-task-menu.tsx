'use client';

import { AlarmClock, CalendarClock, ExternalLink, Play, XCircle } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type PointerEvent, type ReactNode } from 'react';
import { runScheduledTaskNow, updateScheduledTask, updateScheduledTaskFocus } from '../../lib/scheduled-task-sync';
import { hasActiveTaskSchedule, parseScheduledDateTime, scheduledDateFields, type ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import { AdaptiveMenu } from './adaptive-menu';
import styles from './scheduled-task-menu.module.css';

export function ScheduledTaskMenu({ task, children, className, label, disabled, onOpenChange, onViewTask }: {
  task: ScheduledTaskRecord;
  children?: ReactNode;
  className?: string;
  label?: string;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
  onViewTask: (task: ScheduledTaskRecord) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<{ date: string; time: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const dateInput = useRef<HTMLInputElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const pinned = useRef(false);
  const saving = useRef(false);
  const visible = open && !disabled;
  const editing = draft !== null;

  const close = useCallback((restoreFocus = false) => {
    window.clearTimeout(timer.current);
    pinned.current = false;
    setOpen(false);
    setDraft(null);
    setError('');
    onOpenChange?.(false);
    if (restoreFocus && trigger.current?.isConnected && !trigger.current.closest('[inert]')) {
      trigger.current.focus({ preventScroll: true });
    }
  }, [onOpenChange]);

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => { if (disabled && open) close(); }, [close, disabled, open]);
  useEffect(() => { if (editing) dateInput.current?.focus({ preventScroll: true }); }, [editing]);
  useEffect(() => {
    if (!visible) return;
    const dismissOutside = (event: Event) => {
      if (!(event.target instanceof Node)) return;
      if (!menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) close();
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside, true);
    };
  }, [close, visible]);

  const show = () => {
    window.clearTimeout(timer.current);
    setOpen(true);
    onOpenChange?.(true);
  };

  const leave = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    window.clearTimeout(timer.current);
    if (!pinned.current && !saving.current && !menu.current?.contains(document.activeElement)) {
      timer.current = window.setTimeout(() => close(), 200);
    }
  };

  const save = async (change: () => Promise<unknown>) => {
    if (saving.current) return;
    pinned.current = true;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      await change();
      close(Boolean(menu.current));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to update this task.');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const editTime = () => {
    pinned.current = true;
    const now = Date.now();
    const nextMinute = (Math.floor(now / 60_000) + 1) * 60_000;
    const { customDate, triggerTime } = scheduledDateFields(Math.max(nextMinute, task.scheduledTimestamp));
    setError('');
    setDraft({ date: customDate, time: triggerTime });
  };

  const submitTime = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!draft) return;
    const at = parseScheduledDateTime(draft.date, draft.time.trim().padStart(5, '0'));
    if (!Number.isFinite(at) || at <= Date.now()) {
      setError('Choose a future date and enter a 24-hour time like 23:00.');
      return;
    }
    void save(() => updateScheduledTaskFocus(task.id, { action: 'reschedule', at }));
  };

  const running = task.status === 'running';
  const cancellable = hasActiveTaskSchedule(task) || task.status === 'paused' || Boolean(task.runNowRequestedAt);

  return (
    <>
      <button ref={trigger} type="button" className={className} disabled={disabled}
        aria-label={label ?? `Scheduling options for ${task.title}`} aria-haspopup="dialog"
        aria-expanded={visible} aria-controls={visible ? id : undefined} data-state={visible ? 'open' : 'closed'}
        onClick={event => {
          event.stopPropagation();
          if (visible && pinned.current) { close(); return; }
          pinned.current = true;
          if (visible) {
            window.clearTimeout(timer.current);
            menu.current?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)')?.focus({ preventScroll: true });
          } else show();
        }}
        onPointerEnter={event => {
          if (event.pointerType !== 'mouse' || disabled) return;
          window.clearTimeout(timer.current);
          if (!visible) timer.current = window.setTimeout(show, 220);
        }}
        onPointerLeave={leave}>
        {children ?? <AlarmClock size={15} aria-hidden="true" />}
      </button>
      {visible && <AdaptiveMenu portalAnchorRef={trigger} menuRef={menu} heightLimit={300}
        id={id} role="dialog" aria-label={`${editing ? 'Change time for' : 'Scheduled work for'} ${task.title}`}
        className={`eterx-sidebar-action-menu ${styles.menu}`} data-schedule-controls
        onPointerEnter={() => window.clearTimeout(timer.current)} onPointerLeave={leave}
        onClick={event => event.stopPropagation()}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === 'Escape') { event.preventDefault(); close(true); }
        }}>
        {draft ? (
          <form className={styles.editor} noValidate onSubmit={submitTime}>
            <label>Date<input ref={dateInput} type="date" min={scheduledDateFields(Date.now()).customDate} value={draft.date}
              disabled={busy} onChange={event => setDraft({ ...draft, date: event.target.value })} /></label>
            <label>Time<input type="text" placeholder="HH:MM" maxLength={5} value={draft.time}
              disabled={busy} onChange={event => setDraft({ ...draft, time: event.target.value })} /></label>
            <div className={styles.editorActions}>
              <button type="button" disabled={busy} onClick={() => {
                setDraft(null);
                setError('');
                requestAnimationFrame(() => menu.current?.querySelector<HTMLElement>('[data-change-scheduled-time]')?.focus({ preventScroll: true }));
              }}>Back</button>
              <button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save time'}</button>
            </div>
          </form>
        ) : (
          <>
            {!running && (task.runNowRequestedAt ? (
              <span className="eterx-sidebar-action-item" role="status"><Play strokeWidth={1.75} aria-hidden="true" /> Run queued</span>
            ) : (
              <button type="button" className="eterx-sidebar-action-item" disabled={busy} onClick={() => void save(() => runScheduledTaskNow(task.id))}>
                <Play strokeWidth={1.75} aria-hidden="true" /> Run now
              </button>
            ))}
            {!running && <button type="button" className="eterx-sidebar-action-item" disabled={busy} onClick={editTime} data-change-scheduled-time>
              <CalendarClock strokeWidth={1.75} aria-hidden="true" /> Change time
            </button>}
            <button type="button" className="eterx-sidebar-action-item" disabled={busy} onClick={() => { close(); onViewTask(task); }}>
              <ExternalLink strokeWidth={1.75} aria-hidden="true" /> View in Tasks
            </button>
            {!running && cancellable && (
              <>
                <div role="separator" className="eterx-sidebar-action-divider" />
                <button type="button" className="eterx-sidebar-action-item eterx-sidebar-menu-danger" disabled={busy}
                  onClick={() => void save(() => updateScheduledTask({ id: task.id, action: 'cancel-schedule' }))}>
                  <XCircle strokeWidth={1.75} aria-hidden="true" /> Cancel schedule
                </button>
              </>
            )}
          </>
        )}
        {error && <p className={styles.error} role="alert">{error}</p>}
      </AdaptiveMenu>}
    </>
  );
}
