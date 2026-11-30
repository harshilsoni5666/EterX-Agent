import React from 'react';
import { Check, MessageCircleQuestionMark, Reply, RotateCcw } from 'lucide-react';
import type { ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import { ScheduledTaskMenu } from '../ui/scheduled-task-menu';

export function FocusRowActions({ settled, task, onViewTask, onSettle }: {
  settled: boolean;
  task?: ScheduledTaskRecord;
  onViewTask?: (task: ScheduledTaskRecord) => void;
  onSettle?: () => void | Promise<void>;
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
        <ScheduledTaskMenu task={task} disabled={busy} onViewTask={onViewTask} onOpenChange={setMenuOpen} />
      )}

      {onSettle && <button type="button" disabled={busy} onClick={event => {
        event.stopPropagation();
        void run(onSettle);
      }}>
        <SettleIcon size={14} aria-hidden="true" />
        {settled ? 'Restore' : 'Settle'}
      </button>}
      {error && <span className="eterx-focus-action-error" role="alert">{error}</span>}
    </span>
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
