'use client';

import { AlarmClock } from 'lucide-react';
import { memo, useId, useMemo, useSyncExternalStore } from 'react';
import { parseScheduledTaskCache, readScheduledTaskCache, subscribeScheduledTasks } from '../../lib/scheduled-task-sync';
import { formatScheduledDateTime, hasActiveTaskSchedule, scheduledTaskChatId, type ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import { ScheduledTaskMenu } from '../ui/scheduled-task-menu';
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
  const cache = useSyncExternalStore(subscribeScheduledTasks, readScheduledTaskCache, () => '');
  const tasks = useMemo(() => parseScheduledTaskCache(cache)
    .filter(task => task.originChatId === chatId || scheduledTaskChatId(task) === chatId)
    .sort((a, b) => Number(hasActiveTaskSchedule(b)) - Number(hasActiveTaskSchedule(a)) ||
      (a.scheduledTimestamp - b.scheduledTimestamp)), [cache, chatId]);
  if (!tasks.length) return null;

  return (
    <section className="eterx-work-panel-section" aria-labelledby={headingId}>
      <div className="eterx-work-panel-heading">
        <AlarmClock size={15} aria-hidden="true" />
        <h2 id={headingId} className="eterx-work-panel-label">Scheduled work</h2>
      </div>
      <ul className={styles.tasks}>
        {tasks.map(task => {
          const run = task.history?.at(-1);
          const at = task.runNowRequestedAt ?? (hasActiveTaskSchedule(task) || task.status === 'paused'
            ? task.scheduledTimestamp : run?.completedAt ?? run?.startedAt ?? task.scheduledTimestamp);
          const date = new Date(at);
          const time = formatScheduledDateTime(at, date.toDateString() !== new Date().toDateString());
          const failed = hasActiveTaskSchedule(task) && run?.status === 'failed';
          const status = task.runNowRequestedAt ? 'Queued' : failed ? 'Last run failed' : statusLabels[task.status];
          const label = [task.title, status, time, 'Scheduling options'].filter(Boolean).join(', ');
          return (
            <li key={task.id}>
              <ScheduledTaskMenu task={task} className="eterx-work-panel-row eterx-work-panel-development-row"
                disabled={disabled} onViewTask={onViewTask} label={label}>
                <span className="eterx-work-panel-development-label">
                  <strong title={task.title}>{task.title}</strong>
                  {status && <small title={task.lastError} className={styles.status} data-status={failed ? 'failed' : task.status}>{status}</small>}
                </span>
                {time && <time className="eterx-work-panel-meta" dateTime={date.toISOString()}>{time}</time>}
              </ScheduledTaskMenu>
            </li>
          );
        })}
      </ul>
    </section>
  );
});
