'use client';

import { AlarmClock, ChevronDown, MoreHorizontal } from 'lucide-react';
import { memo, useId, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { parseScheduledTaskCache, readScheduledTaskCache, subscribeScheduledTasks } from '../../lib/scheduled-task-sync';
import { formatScheduledDateTime, hasActiveTaskSchedule, scheduledTaskChatId, type ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import { ScheduledTaskMenu } from '../ui/scheduled-task-menu';
import { ActivityDisclosure } from './activity-disclosure';
import { syncWorkPanelOverflows } from './work-panel-layout';
import { usePanelScrollEdges } from './work-panel-sections';
import styles from './scheduled-work.module.css';

const statusLabels = {
  scheduled: '', queued: 'Queued', running: 'Running', paused: 'Paused',
  completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled',
};

export function useScheduledWork(chatId: string) {
  const cache = useSyncExternalStore(subscribeScheduledTasks, readScheduledTaskCache, () => '');
  return useMemo(() => parseScheduledTaskCache(cache)
    .filter(task => task.originChatId === chatId || scheduledTaskChatId(task) === chatId)
    .sort((a, b) => Number(hasActiveTaskSchedule(b)) - Number(hasActiveTaskSchedule(a)) ||
      (a.scheduledTimestamp - b.scheduledTimestamp)), [cache, chatId]);
}

export const ScheduledWork = memo(function ScheduledWork({ tasks, disabled, onViewTask }: {
  tasks: ScheduledTaskRecord[];
  disabled: boolean;
  onViewTask: (task: ScheduledTaskRecord) => void;
}) {
  const headingId = useId();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const listScroll = usePanelScrollEdges<HTMLDivElement, HTMLUListElement>(open);

  useLayoutEffect(() => {
    if (!open) return;
    listScroll.sync();
    syncWorkPanelOverflows(listScroll.contentRef.current);
  }, [listScroll.contentRef, listScroll.sync, open, tasks]);

  if (!tasks.length) return null;

  return (
    <section className="eterx-work-panel-section" aria-labelledby={headingId}>
      <h2 className={styles.heading}>
        <button type="button" className="eterx-work-panel-row" disabled={disabled}
          aria-expanded={open} aria-controls={open ? listId : undefined} onClick={() => setOpen(value => !value)}>
          <AlarmClock size={16} aria-hidden="true" />
          <span id={headingId} className="eterx-work-panel-label" data-work-panel-fade="">Scheduled work</span>
          <span className="eterx-work-panel-meta">{tasks.length}</span>
          <ChevronDown size={14} data-open={open} aria-hidden="true" />
        </button>
      </h2>
      <ActivityDisclosure id={listId} open={open}>
        <div className={styles.listGroup}>
          <div className="eterx-work-panel-body" data-scroll-edges={listScroll.edges}>
            <div ref={listScroll.scrollRef} className={`eterx-work-panel-scroll ${styles.tasksScroll}`}
              role="region" aria-label="Scheduled work list" tabIndex={listScroll.edges === 'none' ? undefined : 0}
              onScroll={listScroll.sync}>
              <ul ref={listScroll.contentRef} className={styles.tasks}>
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
                        <span className="eterx-work-panel-label" data-work-panel-fade=""
                          title={[task.title, statusLabel, time, status === 'failed' && task.lastError].filter(Boolean).join('\n')}>
                          {task.title}
                        </span>
                        <MoreHorizontal size={15} className={styles.more} aria-hidden="true" />
                      </ScheduledTaskMenu>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        </div>
      </ActivityDisclosure>
    </section>
  );
});
