export type ScheduledTaskStatus = 'scheduled' | 'paused' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type ScheduledTaskRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export const SCHEDULED_TASK_MODES = ['agent', 'subagent', 'swarm'] as const;
export type ScheduledTaskMode = typeof SCHEDULED_TASK_MODES[number];

export interface ScheduledTaskRun {
  id: string;
  chatId: string;
  status: ScheduledTaskRunStatus;
  startedAt: number;
  completedAt?: number;
  model: string;
  agentId: string | null;
  agentName: string;
  error?: string;
  requestedAt?: number;
  previousStatus?: Exclude<ScheduledTaskStatus, 'running'>;
  /** Manual runs resume this schedule. Null means there was no pending schedule. */
  scheduleStatusAfterRun?: 'scheduled' | 'queued' | 'paused' | null;
}

export interface ScheduledTaskRecord {
  id: string;
  title: string;
  description: string;
  model: string;
  thinkingLevel?: import('./agent/model-routing').MainAgentThinkingLevel;
  agentId: string | null;
  agentName: string;
  priority: 'low' | 'medium' | 'high';
  recurrence: string;
  triggerTime: string;
  dateOption: 'today' | 'tomorrow' | 'custom';
  customDate?: string;
  sources: Array<{ id: string; name: string; type: string; path: string }>;
  /** Device/workspace captured when the schedule was created. */
  workspacePath?: string | null;
  importFolder?: string;
  runLocation?: 'local' | 'sandbox' | 'worktree';
  executionMode?: ScheduledTaskMode;
  subagentName?: string;
  createdAt: number;
  updatedAt?: number;
  scheduledTimestamp: number;
  status: ScheduledTaskStatus;
  executedAt?: number;
  runNowRequestedAt?: number;
  focusSettledAt?: number | null;
  originChatId?: string;
  chatId?: string | null;
  runCount?: number;
  history?: ScheduledTaskRun[];
  lastError?: string;
}

export type ScheduledFocusUpdate = { action: 'reschedule'; at: number | 'now' } | { action: 'settle' | 'restore' };

export type ScheduledTaskFields = Pick<ScheduledTaskRecord,
  'title' | 'description' | 'model' | 'agentId' | 'agentName' | 'priority' | 'recurrence' |
  'sources' | 'scheduledTimestamp' | 'workspacePath' | 'importFolder' | 'runLocation' | 'executionMode' | 'subagentName'
> & { thinkingLevel?: ScheduledTaskRecord['thinkingLevel'] | null };

export type ScheduledTaskOutcome = 'completed' | 'failed' | 'cancelled';

export type ScheduledTaskAction = { id: string } & (ScheduledFocusUpdate |
  { action: 'create'; fields: Partial<ScheduledTaskFields>; chatId?: string; originChatId?: string } |
  { action: 'edit'; fields: Partial<ScheduledTaskFields>; expectedUpdatedAt?: number; chatId?: string | null } |
  { action: 'delete' | 'pause' | 'resume' | 'cancel-run' | 'cancel-schedule' | 'claim' } |
  { action: 'finish'; runId: string; status: ScheduledTaskOutcome; at?: number; error?: string } |
  { action: 'defer'; runId: string });

export function hasActiveTaskSchedule(task: ScheduledTaskRecord) {
  return task.status === 'scheduled' || task.status === 'queued';
}

export function isScheduledTaskDue(task: ScheduledTaskRecord, now: number) {
  return hasActiveTaskSchedule(task) && task.scheduledTimestamp <= now;
}

export function scheduledTaskChatId(task: ScheduledTaskRecord) {
  if (task.chatId === null) return undefined;
  return task.chatId || task.history?.at(-1)?.chatId;
}

const taskPriority = { high: 3, medium: 2, low: 1 };

export function compareQueuedScheduledTasks(a: ScheduledTaskRecord, b: ScheduledTaskRecord) {
  return taskPriority[b.priority] - taskPriority[a.priority] ||
    (a.runNowRequestedAt ?? a.scheduledTimestamp) - (b.runNowRequestedAt ?? b.scheduledTimestamp);
}

export function canRunTaskFromFocus(task: ScheduledTaskRecord, settled: boolean) {
  return task.status !== 'running' && !task.runNowRequestedAt &&
    (settled || hasActiveTaskSchedule(task) || task.status === 'failed' || task.status === 'cancelled');
}

export function queueScheduledTaskRunNow(task: ScheduledTaskRecord, now = Date.now()) {
  if (task.runNowRequestedAt) return;
  task.runNowRequestedAt = now;
  task.updatedAt = now;
  task.focusSettledAt = null;
}

export function pauseScheduledTask(task: ScheduledTaskRecord, now: number) {
  task.status = 'paused';
  task.runNowRequestedAt = undefined;
  task.updatedAt = now;
}

export function resumeScheduledTask(task: ScheduledTaskRecord, now: number) {
  task.status = task.scheduledTimestamp <= now ? 'queued' : 'scheduled';
  task.updatedAt = now;
  task.focusSettledAt = null;
}

export function cancelScheduledTask(task: ScheduledTaskRecord, now: number) {
  task.status = 'cancelled';
  task.runNowRequestedAt = undefined;
  task.focusSettledAt = null;
  task.updatedAt = now;
}

export function scheduledDateFields(at: number) {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  return {
    dateOption: 'custom' as const,
    customDate: [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-'),
    triggerTime: pad(date.getHours()) + ':' + pad(date.getMinutes()),
  };
}

export function parseScheduledDateTime(date: string, time: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return NaN;
  const at = Date.parse(`${date}T${time}:00`);
  if (!Number.isFinite(at)) return NaN;
  const parsed = scheduledDateFields(at);
  return parsed.customDate === date && parsed.triggerTime === time ? at : NaN;
}

export function formatScheduledDateTime(at: number, includeDate = true) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    ...(includeDate ? { month: 'short', day: 'numeric', year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' } as const : {}),
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
}

export function rescheduleTask(task: ScheduledTaskRecord, at: number, now: number): ScheduledTaskRecord {
  return {
    ...task,
    ...scheduledDateFields(at),
    scheduledTimestamp: at,
    updatedAt: now,
    status: at <= now ? 'queued' : 'scheduled',
    runNowRequestedAt: undefined,
    focusSettledAt: null,
  };
}

export function scheduledTaskSection(task: Pick<ScheduledTaskRecord, 'status' | 'runNowRequestedAt'> & { scheduledTimestamp?: number }, now = Date.now()) {
  if (task.runNowRequestedAt || task.status === 'running' || task.status === 'queued') return 'queue';
  if (task.status === 'scheduled') return (task.scheduledTimestamp ?? Infinity) <= now ? 'queue' : 'my-list';
  if (task.status === 'paused') return 'my-list';
  return 'completed';
}

export const SCHEDULED_TASKS_STORAGE_KEY = 'eterx_scheduled_tasks';
const CUSTOM_INTERVAL = /^(\d+)\s*(min|mins|minute|minutes|hour|hours|day|days|week|weeks)$/;

const parseCronField = (field: string, min: number, max: number): Set<number> | null => {
  const values = new Set<number>();
  for (const part of field.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) return null;
    const [, base, rawStep] = match;
    const step = rawStep === undefined ? 1 : Number(rawStep);
    if (!Number.isSafeInteger(step) || step <= 0) return null;
    const [startText, endText] = base.split('-');
    const start = base === '*' ? min : Number(startText);
    const end = endText ? Number(endText) : base === '*' || rawStep !== undefined ? max : start;
    if (start < min || end > max || start > end) return null;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
};

const nextCronOccurrence = (expression: string, after: number): number | null => {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const daysOfMonth = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const daysOfWeek = parseCronField(fields[4], 0, 7);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null;
  const eitherDay = fields[2] !== '*' && fields[4] !== '*';
  const candidate = new Date(Math.floor(after / 60_000) * 60_000 + 60_000);
  const limit = new Date(after);
  limit.setFullYear(limit.getFullYear() + 8);
  while (candidate < limit) {
    const dayOfMonthMatches = daysOfMonth.has(candidate.getDate());
    const dayOfWeekMatches = daysOfWeek.has(candidate.getDay()) || (candidate.getDay() === 0 && daysOfWeek.has(7));
    const dayMatches = eitherDay ? dayOfMonthMatches || dayOfWeekMatches : dayOfMonthMatches && dayOfWeekMatches;
    if (!dayMatches || !months.has(candidate.getMonth() + 1)) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }
    if (minutes.has(candidate.getMinutes()) && hours.has(candidate.getHours())) {
      return candidate.getTime();
    }
    candidate.setTime(candidate.getTime() + 60_000);
  }
  return null;
};

export function computeNextScheduledRun(recurrence: string, after = Date.now()): number | null {
  const rule = String(recurrence || 'none').trim().toLowerCase();
  if (!rule || rule === 'none' || rule === 'once') return null;
  const next = new Date(after);
  if (rule === 'hourly') return after + 60 * 60 * 1000;
  if (rule === 'daily') return after + 24 * 60 * 60 * 1000;
  if (rule === 'weekly') return after + 7 * 24 * 60 * 60 * 1000;
  if (rule === 'weekdays') {
    do {
      next.setDate(next.getDate() + 1);
    } while (next.getDay() === 0 || next.getDay() === 6);
    return next.getTime();
  }
  if (rule.startsWith('custom:')) {
    const custom = rule.slice('custom:'.length).trim();
    const interval = custom.match(CUSTOM_INTERVAL);
    if (interval) {
      const amount = Number(interval[1]);
      const unit = interval[2];
      const multiplier = unit.startsWith('min')
        ? 60 * 1000
        : unit.startsWith('hour')
          ? 60 * 60 * 1000
          : unit.startsWith('day')
            ? 24 * 60 * 60 * 1000
            : 7 * 24 * 60 * 60 * 1000;
      const at = after + amount * multiplier;
      return amount > 0 && Number.isFinite(new Date(at).getTime()) ? at : null;
    }
    return nextCronOccurrence(custom, after);
  }
  return null;
}

export function isValidScheduledRecurrence(recurrence: string, at: number) {
  return ['none', 'once', 'hourly', 'daily', 'weekdays', 'weekly'].includes(recurrence) ||
    (recurrence.startsWith('custom:') && computeNextScheduledRun(recurrence, at) !== null);
}

function nextTaskOccurrence(task: ScheduledTaskRecord, completedAt: number): number | null {
  const rule = task.recurrence.trim().toLowerCase();
  const plannedAt = Number.isFinite(task.scheduledTimestamp) ? task.scheduledTimestamp : completedAt;
  const after = Math.max(plannedAt, completedAt);

  if (rule === 'daily' || rule === 'weekdays' || rule === 'weekly') {
    const planned = new Date(plannedAt);
    const candidate = new Date(after);
    const time = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(task.triggerTime);
    const hour = time ? Number(time[1]) : planned.getHours();
    const minute = time ? Number(time[2]) : planned.getMinutes();
    if (rule === 'weekly') {
      candidate.setDate(candidate.getDate() + (planned.getDay() - candidate.getDay() + 7) % 7);
    }
    const setRunTime = () => candidate.setHours(hour, minute, planned.getSeconds(), planned.getMilliseconds());
    setRunTime();
    if (candidate.getTime() <= after) {
      candidate.setDate(candidate.getDate() + (rule === 'weekly' ? 7 : 1));
      setRunTime();
    }
    if (rule === 'weekdays') {
      while (candidate.getDay() === 0 || candidate.getDay() === 6) candidate.setDate(candidate.getDate() + 1);
      setRunTime();
    }
    return candidate.getTime();
  }

  if (rule.startsWith('custom:') && !CUSTOM_INTERVAL.test(rule.slice('custom:'.length).trim())) {
    return computeNextScheduledRun(rule, after);
  }

  const first = computeNextScheduledRun(rule, plannedAt);
  if (first === null || !Number.isFinite(first) || first <= plannedAt) return null;
  const interval = first - plannedAt;
  return plannedAt + (Math.floor((after - plannedAt) / interval) + 1) * interval;
}

export function finishScheduledTaskRun(
  task: ScheduledTaskRecord,
  run: ScheduledTaskRun,
  status: ScheduledTaskOutcome,
  completedAt: number,
  error?: string,
) {
  run.status = status;
  run.completedAt = completedAt;
  run.error = error;
  task.executedAt = completedAt;
  task.updatedAt = Math.max(task.updatedAt || 0, completedAt);
  task.lastError = error;

  const resume = run.scheduleStatusAfterRun;
  if (resume === null || resume === 'scheduled' || resume === 'queued' || resume === 'paused') {
    task.status = resume ?? status;
    return;
  }

  const next = nextTaskOccurrence(task, completedAt);
  if (next === null || !Number.isFinite(new Date(next).getTime())) {
    task.status = status;
    return;
  }

  const fields = scheduledDateFields(next);
  const rule = task.recurrence.trim().toLowerCase();
  task.status = 'scheduled';
  task.scheduledTimestamp = next;
  task.customDate = fields.customDate;
  task.dateOption = fields.dateOption;
  if (rule !== 'daily' && rule !== 'weekdays' && rule !== 'weekly') {
    task.triggerTime = fields.triggerTime;
  }
}

export function normalizeScheduledTask(task: Partial<ScheduledTaskRecord>): ScheduledTaskRecord {
  const createdAtValue = Number(task.createdAt);
  const createdAt = Number.isFinite(new Date(createdAtValue).getTime()) && createdAtValue > 0 ? createdAtValue : Date.now();
  const model = String(task.model || 'auto');
  const agentId = task.agentId ? String(task.agentId) : null;
  const agentName = String(task.agentName || (agentId === 'coding' ? 'Coding' : 'General'));
  const scheduledTimestamp = Number(task.scheduledTimestamp ?? createdAt);
  const hasValidTime = Number.isFinite(new Date(scheduledTimestamp).getTime());
  const history = Array.isArray(task.history) ? task.history.filter(run => run && typeof run.id === 'string').slice(-100) : [];
  const sources = Array.isArray(task.sources)
    ? task.sources.filter(source => source && typeof source.path === 'string' && source.path.trim()).map(source => ({
      id: source.id || source.path,
      name: source.name || source.path.split(/[/\\]/).pop() || source.path,
      path: source.path,
      type: source.type || 'file',
    })) : [];
  let status = ['scheduled', 'paused', 'queued', 'running', 'completed', 'failed', 'cancelled'].includes(String(task.status))
    ? task.status as ScheduledTaskStatus : 'scheduled';
  let lastError = task.lastError;
  if (status === 'running' && !history.at(-1)?.chatId) {
    status = 'failed';
    lastError = 'This scheduled run has no saved history. Run the task again to start a new attempt.';
  } else if (!hasValidTime && (status === 'scheduled' || status === 'queued')) {
    status = 'failed';
    lastError = 'This task has an invalid date or time. Edit the schedule to choose a new time.';
  }
  return {
    id: String(task.id || `task_${Date.now()}_${Math.floor(Math.random() * 10000)}`),
    title: String(task.title || 'Scheduled task'),
    description: String(task.description || task.title || ''),
    model,
    thinkingLevel: task.thinkingLevel,
    agentId,
    agentName,
    priority: ['low', 'medium', 'high'].includes(String(task.priority)) ? task.priority as ScheduledTaskRecord['priority'] : 'medium',
    recurrence: String(task.recurrence || 'none'),
    triggerTime: String(task.triggerTime || '09:00'),
    dateOption: task.dateOption === 'today' || task.dateOption === 'tomorrow' ? task.dateOption : 'custom',
    customDate: task.customDate,
    sources,
    workspacePath: task.workspacePath === null
      ? null
      : String(task.workspacePath || '').trim() || undefined,
    importFolder: typeof task.importFolder === 'string' ? task.importFolder.trim() || undefined : undefined,
    runLocation: task.runLocation === 'worktree' ? 'worktree' : task.runLocation === 'sandbox'
      ? 'sandbox'
      : task.runLocation === 'local'
        ? 'local'
        : undefined,
    executionMode: task.executionMode && SCHEDULED_TASK_MODES.includes(task.executionMode) ? task.executionMode : undefined,
    subagentName: typeof task.subagentName === 'string' ? task.subagentName.trim().slice(0, 120) : undefined,
    createdAt,
    updatedAt: Number(task.updatedAt || createdAt),
    scheduledTimestamp: hasValidTime ? scheduledTimestamp : createdAt,
    status,
    executedAt: task.executedAt,
    runNowRequestedAt: typeof task.runNowRequestedAt === 'number' && Number.isFinite(task.runNowRequestedAt) && task.runNowRequestedAt > 0
      ? task.runNowRequestedAt : undefined,
    focusSettledAt: typeof task.focusSettledAt === 'number' && Number.isFinite(task.focusSettledAt) ? task.focusSettledAt : null,
    originChatId: task.originChatId,
    chatId: task.chatId,
    runCount: Number(task.runCount) || history.length,
    history,
    lastError,
  };
}
