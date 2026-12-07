'use client';

import React from 'react';
import { createPortal } from 'react-dom';
import { AlarmClock, Calendar, Clock3, Infinity as InfinityIcon, X } from 'lucide-react';
import { addSnoozeDays, INDEFINITE_SNOOZE_UNTIL, MAX_SERVER_RUN_SNOOZE_MS, formatSnoozeWakeLabel } from '../../lib/sidebar-snooze';
import { scheduledDateFields } from '../../lib/scheduled-tasks';

interface CustomSnoozeDialogProps {
  open: boolean;
  title: string;
  isLiveRun?: boolean;
  onClose: () => void;
  onSubmit: (wakeAt: number) => void | Promise<void>;
}

type DurationUnit = 'minutes' | 'hours' | 'days';

export function CustomSnoozeDialog({ open, title, isLiveRun = false, onClose, onSubmit }: CustomSnoozeDialogProps) {
  const [mode, setMode] = React.useState<'duration' | 'datetime'>('duration');
  const [amount, setAmount] = React.useState('2');
  const [unit, setUnit] = React.useState<DurationUnit>('hours');
  const [dateValue, setDateValue] = React.useState('');
  const [timeValue, setTimeValue] = React.useState('09:00');
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const amountRef = React.useRef<HTMLInputElement>(null);
  const dialogRef = React.useRef<HTMLDialogElement>(null);
  const submitInFlight = React.useRef(false);
  const titleId = React.useId();

  React.useEffect(() => {
    if (!open) return;
    const now = Date.now();
    const defaultTarget = addSnoozeDays(new Date(now), 1);
    const { customDate, triggerTime } = scheduledDateFields(defaultTarget);
    setDateValue(customDate);
    setTimeValue(triggerTime);
    setMode('duration');
    setAmount('2');
    setUnit('hours');
    setError('');
    setBusy(false);
    const dialog = dialogRef.current;
    dialog?.showModal();
    amountRef.current?.focus({ preventScroll: true });
    amountRef.current?.select();
    return () => dialog?.close();
  }, [open]);

  if (!open || typeof document === 'undefined') return null;

  const computeWakeTimestamp = (now: number) => {
    if (mode === 'duration') {
      const value = Number(amount);
      if (!Number.isSafeInteger(value) || value < 1) return NaN;
      if (unit === 'days') return addSnoozeDays(new Date(now), value);
      return now + value * (unit === 'hours' ? 3_600_000 : 60_000);
    }

    const wake = new Date(`${dateValue}T${timeValue}`);
    if (!Number.isFinite(wake.getTime())) return NaN;
    const roundTrip = scheduledDateFields(wake.getTime());
    return roundTrip.customDate === dateValue && roundTrip.triggerTime === timeValue ? wake.getTime() : NaN;
  };

  const now = Date.now();
  const previewAt = computeWakeTimestamp(now);
  const previewWake = previewAt > now && previewAt < INDEFINITE_SNOOZE_UNTIL ? formatSnoozeWakeLabel(previewAt, now) : '';

  const submit = async (wakeAt: number) => {
    if (submitInFlight.current) return;
    submitInFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await onSubmit(wakeAt);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to snooze thread.');
    } finally {
      submitInFlight.current = false;
      setBusy(false);
    }
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const now = Date.now();
    const wakeAt = computeWakeTimestamp(now);
    if (!Number.isSafeInteger(wakeAt) || wakeAt <= now || wakeAt >= INDEFINITE_SNOOZE_UNTIL) {
      setError(mode === 'duration' ? 'Enter a valid positive duration.' : 'Choose a valid future date and time.');
    } else if (isLiveRun && wakeAt - now > MAX_SERVER_RUN_SNOOZE_MS) {
      setError('Active agent runs can be paused for up to 8 days.');
    } else {
      void submit(wakeAt);
    }
  };

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="m-auto w-[min(360px,calc(100vw-32px))] rounded-[12px] border border-[var(--composer-menu-line)] bg-[color-mix(in_srgb,var(--composer-menu-surface)_42%,var(--background))] text-[var(--composer-menu-ink)] shadow-[var(--composer-menu-shadow)] backdrop:bg-black/60"
      onCancel={event => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={event => {
        event.stopPropagation();
        if (!busy && event.target === event.currentTarget) onClose();
      }}
    >
      <div className="p-4">
        <div className="mb-3 flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 id={titleId} className="flex items-center gap-1.5 text-[14px] font-semibold">
              <Clock3 size={15} className="shrink-0 opacity-80" aria-hidden="true" />
              <span>Custom snooze</span>
            </h3>
            <p className="mt-0.5 truncate text-[12px] text-[var(--sidebar-muted-text)]">{title || 'Conversation'}</p>
          </div>
          <button
            type="button"
            aria-label="Close custom snooze"
            disabled={busy}
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-[7px] text-[var(--sidebar-muted-text)] hover:bg-[var(--composer-menu-active)] hover:text-[var(--composer-menu-ink)]"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="mb-3 grid grid-cols-2 gap-1 rounded-[10px] bg-[color-mix(in_srgb,var(--composer-menu-ink)_7%,transparent)] p-1">
          <button
            type="button"
            onClick={() => { setMode('duration'); setError(''); }}
            className={`flex items-center justify-center gap-1.5 rounded-[7px] py-1.5 text-[12px] font-medium transition-colors ${mode === 'duration' ? 'bg-[var(--composer-menu-active)] text-[var(--composer-menu-ink)]' : 'text-[var(--sidebar-muted-text)] hover:text-[var(--composer-menu-ink)]'}`}
          >
            <AlarmClock size={13} aria-hidden="true" /> Duration
          </button>
          <button
            type="button"
            onClick={() => { setMode('datetime'); setError(''); }}
            className={`flex items-center justify-center gap-1.5 rounded-[7px] py-1.5 text-[12px] font-medium transition-colors ${mode === 'datetime' ? 'bg-[var(--composer-menu-active)] text-[var(--composer-menu-ink)]' : 'text-[var(--sidebar-muted-text)] hover:text-[var(--composer-menu-ink)]'}`}
          >
            <Calendar size={13} aria-hidden="true" /> Date & time
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-3">
          {mode === 'duration' ? (
            <div className="flex items-center gap-2">
              <input
                ref={amountRef}
                type="number"
                min={1}
                step={1}
                value={amount}
                disabled={busy}
                aria-label="Snooze duration amount"
                onChange={event => { setAmount(event.target.value); setError(''); }}
                className="w-24 rounded-[8px] border border-[var(--composer-menu-line)] bg-transparent px-2.5 py-1.5 text-[13px] tabular-nums outline-hidden focus:border-[var(--composer-focus)]"
              />
              <select
                value={unit}
                disabled={busy}
                aria-label="Snooze duration unit"
                onChange={event => { setUnit(event.target.value as DurationUnit); setError(''); }}
                className="flex-1 rounded-[8px] border border-[var(--composer-menu-line)] bg-[color-mix(in_srgb,var(--composer-menu-surface)_42%,var(--background))] px-2.5 py-1.5 text-[13px] outline-hidden focus:border-[var(--composer-focus)]"
              >
                <option value="minutes">Minutes</option>
                <option value="hours">Hours</option>
                <option value="days">Days</option>
              </select>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1 text-[11.5px] text-[var(--sidebar-muted-text)]">
                Date
                <input
                  type="date"
                  min={scheduledDateFields(Date.now()).customDate}
                  value={dateValue}
                  disabled={busy}
                  onChange={event => { setDateValue(event.target.value); setError(''); }}
                  className="rounded-[8px] border border-[var(--composer-menu-line)] bg-transparent px-2.5 py-1.5 text-[12.5px] text-[var(--composer-menu-ink)] outline-hidden focus:border-[var(--composer-focus)]"
                />
              </label>
              <label className="flex flex-col gap-1 text-[11.5px] text-[var(--sidebar-muted-text)]">
                Time
                <input
                  type="time"
                  value={timeValue}
                  disabled={busy}
                  onChange={event => { setTimeValue(event.target.value); setError(''); }}
                  className="rounded-[8px] border border-[var(--composer-menu-line)] bg-transparent px-2.5 py-1.5 text-[12.5px] text-[var(--composer-menu-ink)] outline-hidden focus:border-[var(--composer-focus)]"
                />
              </label>
            </div>
          )}

          {previewWake && (
            <p className="text-[11.5px] text-[var(--sidebar-muted-text)]">
              Wakes {previewWake}
            </p>
          )}
          {error && <p role="alert" className="text-[12px] text-[var(--sidebar-focus-error,#f29a9c)]">{error}</p>}

          <div className="mt-1 flex items-center justify-between gap-2">
            {!isLiveRun ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void submit(INDEFINITE_SNOOZE_UNTIL)}
                className="inline-flex items-center gap-1.5 rounded-[8px] border border-[var(--composer-menu-line)] px-2.5 py-1.5 text-[12px] text-[var(--sidebar-muted-text)] hover:bg-[var(--composer-menu-active)] hover:text-[var(--composer-menu-ink)]"
              >
                <InfinityIcon size={13} aria-hidden="true" /> Indefinitely
              </button>
            ) : <span />}

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="rounded-[8px] border border-[var(--composer-menu-line)] px-3 py-1.5 text-[12.5px] hover:bg-[var(--composer-menu-active)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy}
                className="rounded-[8px] bg-[var(--composer-menu-active)] px-3 py-1.5 text-[12.5px] font-medium hover:brightness-110 disabled:opacity-50"
              >
                {busy ? 'Snoozing…' : 'Snooze'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </dialog>,
    document.body,
  );
}
