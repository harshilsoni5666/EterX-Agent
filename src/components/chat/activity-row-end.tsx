import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { normalizeLifecycleTimestamp } from './lifecycle-clock';

const activityTimeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

export function getActivityTimestamp(event?: { startTime?: unknown; timestamp?: unknown; endTime?: unknown } | null) {
  return normalizeLifecycleTimestamp(event?.startTime)
    ?? normalizeLifecycleTimestamp(event?.timestamp)
    ?? normalizeLifecycleTimestamp(event?.endTime);
}

export function ActivityRowEnd({ timestamp, timeId, expandable = false, children }: {
  timestamp: number | null;
  timeId?: string;
  expandable?: boolean;
  children?: ReactNode;
}) {
  return (
    <span className="eterx-activity-row-end">
      {children}
      {timestamp !== null && (
        <time id={timeId} className="eterx-activity-time" dateTime={new Date(timestamp).toISOString()}>
          {activityTimeFormat.format(timestamp)}
        </time>
      )}
      {expandable ? (
        <ChevronRight className="eterx-activity-chevron" size={14} aria-hidden="true" />
      ) : (
        <span className="eterx-activity-chevron" aria-hidden="true" />
      )}
    </span>
  );
}
