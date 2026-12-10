'use client';

import { AlarmClock, ChevronDown, MoreHorizontal } from 'lucide-react';
import { memo, useId, useMemo, useState, useSyncExternalStore } from 'react';
import { parseScheduledTaskCache, readScheduledTaskCache, subscribeScheduledTasks } from '../../lib/scheduled-task-sync';
import { formatScheduledDateTime, hasActiveTaskSchedule, scheduledTaskChatId, type ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import { ScheduledTaskMenu } from '../ui/scheduled-task-menu';
import { ActivityDisclosure } from './activity-disclosure';
import styles from './scheduled-work.module.css';

const statusLabels = {
  scheduled: '', queued: 'Queued', running: 'Running', paused: 'Paused',
  completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled',
};

export const ScheduledWork = memo(function ScheduledWork({ chatId, disabled, onViewTask }: {
  chatId: string;
  disabled: boolean;
  onViewTask: (task: ScheduledTaskRecord) => void;
}) {
  const headingId = useId();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const cache = useSyncExternalStore(subscribeScheduledTasks, readScheduledTaskCache, () => '');
  const tasks = useMemo(() => parseScheduledTaskCache(cache)
    .filter(task => task.originChatId === chatId || scheduledTaskChatId(task) === chatId)
    .sort((a, b) => Number(hasActiveTaskSchedule(b)) - Number(hasActiveTaskSchedule(a)) ||
      (a.scheduledTimestamp - b.scheduledTimestamp)), [cache, chatId]);
  if (!tasks.length) return null;

  return (
    <section className="eterx-work-panel-section" aria-labelledby={headingId}>
      <h2 className={styles.heading}>
        <button type="button" className="eterx-work-panel-row" disabled={disabled}
          aria-expanded={open} aria-controls={open ? listId : undefined} onClick={() => setOpen(value => !value)}>
          <AlarmClock size={16} aria-hidden="true" />
          <span id={headingId} className="eterx-work-panel-label">Scheduled work</span>
          <span className="eterx-work-panel-meta">{tasks.length}</span>
          <ChevronDown size={14} data-open={open} aria-hidden="true" />
        </button>
      </h2>
      <ActivityDisclosure id={listId} open={open}>
        <ul className={styles.tasks}>
          {tasks.map(task => {
            const run = task.history?.at(-1);
            const scheduled = hasActiveTaskSchedule(task);
            const at = task.runNowRequestedAt ?? (scheduled || task.status === 'paused'
              ? task.scheduledTimestamp : run?.completedAt ?? run?.startedAt ?? task.scheduledTimestamp);
            const date = new Date(at);
            const time = formatScheduledDateTime(at, date.toDateString() !== new Date().toDateString());
            const lastRunFailed = scheduled && run?.status === 'failed';
            const status = task.runNowRequestedAt ? 'queued' : lastRunFailed ? 'failed' : task.status;
            const statusLabel = status === 'failed' && lastRunFailed ? 'Last run failed' : statusLabels[status];
            const label = [task.title, statusLabel, time, 'Scheduling options'].filter(Boolean).join(', ');
            return (
              <li key={task.id}>
                <ScheduledTaskMenu task={task} className={`eterx-work-panel-row ${styles.task}`}
                  disabled={disabled} onViewTask={onViewTask} label={label}>
                  <span className={styles.label}>
                    <strong className={styles.title} title={task.title}>{task.title}</strong>
                    {(statusLabel || time) && <span className={styles.details}>
                      {statusLabel && <span title={task.lastError} data-status={status}>{statusLabel}</span>}
                      {time && <time dateTime={date.toISOString()}>{time}</time>}
                    </span>}
                  </span>
                  <MoreHorizontal size={16} aria-hidden="true" />
                </ScheduledTaskMenu>
              </li>
            );
          })}
        </ul>
      </ActivityDisclosure>
    </section>
  );
});
