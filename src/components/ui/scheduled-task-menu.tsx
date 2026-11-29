'use client';

import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { AlarmClock, CalendarClock, ExternalLink, Play, XCircle } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type PointerEvent, type ReactNode } from 'react';
import { runScheduledTaskNow, updateScheduledTask, updateScheduledTaskFocus } from '../../lib/scheduled-task-sync';
import { hasActiveTaskSchedule, parseScheduledDateTime, scheduledDateFields, type ScheduledTaskRecord } from '../../lib/scheduled-tasks';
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
  const [open, setOpen] = useState(false);
  const [editingTime, setEditingTime] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [minimumDate, setMinimumDate] = useState('');
  const dateInput = useRef<HTMLInputElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const explicit = useRef(false);
  const saving = useRef(false);

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => { if (editingTime) dateInput.current?.focus(); }, [editingTime]);

  const changeOpen = (next: boolean) => {
    window.clearTimeout(timer.current);
    setOpen(next);
    onOpenChange?.(next);
    if (!next) {
      setEditingTime(false);
      setError('');
    }
  };

  const leave = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    window.clearTimeout(timer.current);
    if (!explicit.current && !saving.current) timer.current = window.setTimeout(() => changeOpen(false), 180);
  };

  const save = async (change: () => Promise<unknown>) => {
    if (saving.current) return;
    explicit.current = true;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      await change();
      changeOpen(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to update this task.');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const editTime = () => {
    explicit.current = true;
    const now = Date.now();
    const next = task.scheduledTimestamp > now ? task.scheduledTimestamp : (Math.floor(now / 60_000) + 1) * 60_000;
    const fields = scheduledDateFields(next);
    setDate(fields.customDate);
    setTime(fields.triggerTime);
    setMinimumDate(scheduledDateFields(now).customDate);
    setError('');
    setEditingTime(true);
  };

  const submitTime = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const at = parseScheduledDateTime(date, time.trim());
    if (!Number.isFinite(at) || at <= Date.now()) {
      setError('Choose a future date and enter a time in HH:MM format.');
      return;
    }
    void save(() => updateScheduledTaskFocus(task.id, { action: 'reschedule', at }));
  };

  const running = task.status === 'running';
  const cancellable = hasActiveTaskSchedule(task) || task.status === 'paused' || Boolean(task.runNowRequestedAt);
  // Radix forwards this focus hook through Content at runtime.
  const openFocusProps = {
    onOpenAutoFocus: (event: Event) => { if (!explicit.current) event.preventDefault(); },
  };

  return (
    <DropdownMenu.Root modal={false} open={open} onOpenChange={next => {
      if (next) explicit.current = true;
      changeOpen(next);
    }}>
      <DropdownMenu.Trigger asChild>
        <button type="button" className={className} disabled={disabled} aria-label={label ?? `Scheduling options for ${task.title}`}
          onClick={event => event.stopPropagation()}
          onPointerDown={event => {
            if (event.button === 0 && open && !explicit.current) {
              explicit.current = true;
              event.preventDefault();
            }
          }}
          onPointerEnter={event => {
            if (event.pointerType !== 'mouse' || disabled) return;
            window.clearTimeout(timer.current);
            if (open) return;
            explicit.current = false;
            timer.current = window.setTimeout(() => changeOpen(true), 220);
          }}
          onPointerLeave={leave}>
          {children ?? <AlarmClock size={15} aria-hidden="true" />}
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className={`eterx-sidebar-menu eterx-focus-run-menu ${styles.menu}`} aria-label={`Scheduled work for ${task.title}`}
          side="bottom" align="end" sideOffset={5} collisionPadding={12}
          onPointerEnter={() => window.clearTimeout(timer.current)} onPointerLeave={leave}
          {...openFocusProps}
          onCloseAutoFocus={event => { if (!explicit.current) event.preventDefault(); }}
          onClick={event => event.stopPropagation()}>
          {editingTime ? (
            <form className={styles.editor} noValidate onSubmit={submitTime} onKeyDown={event => {
              if (event.key !== 'Escape') event.stopPropagation();
            }}>
              <label>Date<input ref={dateInput} type="date" min={minimumDate} value={date} onChange={event => setDate(event.target.value)} /></label>
              <label>Time<input type="text" placeholder="HH:MM" maxLength={5} value={time} onChange={event => setTime(event.target.value)} /></label>
              <div className={styles.editorActions}>
                <button type="button" disabled={busy} onClick={() => { setEditingTime(false); setError(''); }}>Back</button>
                <button type="submit" disabled={busy}>Save time</button>
              </div>
            </form>
          ) : (
            <>
              {!running && !task.runNowRequestedAt && (
                <DropdownMenu.Item className="eterx-sidebar-menu-item" disabled={busy} onSelect={event => {
                  event.preventDefault();
                  void save(() => runScheduledTaskNow(task.id));
                }}><Play size={14} aria-hidden="true" />Run now</DropdownMenu.Item>
              )}
              {!running && (
                <DropdownMenu.Item className="eterx-sidebar-menu-item" disabled={busy} onSelect={event => {
                  event.preventDefault();
                  editTime();
                }}><CalendarClock size={14} aria-hidden="true" />Change time</DropdownMenu.Item>
              )}
              <DropdownMenu.Item className="eterx-sidebar-menu-item" disabled={busy} onSelect={() => onViewTask(task)}>
                <ExternalLink size={14} aria-hidden="true" />View in Tasks
              </DropdownMenu.Item>
              {!running && cancellable && (
                <DropdownMenu.Item className={`eterx-sidebar-menu-item ${styles.cancel}`} disabled={busy} onSelect={event => {
                  event.preventDefault();
                  void save(() => updateScheduledTask({ id: task.id, action: 'cancel-schedule' }));
                }}><XCircle size={14} aria-hidden="true" />Cancel schedule</DropdownMenu.Item>
              )}
            </>
          )}
          {error && <p className={styles.error} role="alert">{error}</p>}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
