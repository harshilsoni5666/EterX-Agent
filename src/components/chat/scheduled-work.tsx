'use client';

import { AlarmClock } from 'lucide-react';
import { useId, useMemo, useSyncExternalStore } from 'react';
import { parseScheduledTaskCache, readScheduledTaskCache, subscribeScheduledTasks } from '../../lib/scheduled-task-sync';
import { formatScheduledDateTime, hasActiveTaskSchedule, scheduledTaskChatId, type ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import { ScheduledTaskMenu } from '../ui/scheduled-task-menu';
import styles from './scheduled-work.module.css';

const statusLabels = {
  scheduled: '', queued: 'Queued', running: 'Running', paused: 'Paused',
  completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled',
};

export function ScheduledWork({ chatId, onViewTask }: {
  chatId: string;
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
    <section className={styles.section} aria-labelledby={headingId}>
      <div className={styles.heading}>
        <AlarmClock size={15} aria-hidden="true" />
        <h2 id={headingId}>Scheduled work</h2>
      </div>
      <ul className={`${styles.tasks} eterx-scrollbar`}>
        {tasks.map(task => {
          const run = task.history?.at(-1);
          const at = task.runNowRequestedAt ?? (hasActiveTaskSchedule(task) || task.status === 'paused'
            ? task.scheduledTimestamp : run?.completedAt ?? run?.startedAt ?? task.scheduledTimestamp);
          const date = new Date(at);
          const time = formatScheduledDateTime(at, date.toDateString() !== new Date().toDateString());
          const failed = hasActiveTaskSchedule(task) && run?.status === 'failed';
          const status = task.runNowRequestedAt ? 'Queued' : failed ? 'Last run failed' : statusLabels[task.status];
          return (
            <li key={task.id} className={styles.row}>
              <span className={styles.title} title={task.lastError || task.title}>{task.title}</span>
              {status && <span className={styles.status} data-status={failed ? 'failed' : task.status}>{status}</span>}
              <ScheduledTaskMenu task={task} className={styles.time} onViewTask={onViewTask}
                label={`Scheduling options for ${task.title}${time ? `, ${time}` : ''}`}>
                {time ? <time dateTime={date.toISOString()}>{time}</time> : 'Options'}
              </ScheduledTaskMenu>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
