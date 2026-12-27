import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { loadScheduledTaskSnapshot, MAX_SCHEDULED_TASKS, mutateScheduledTasks, settleScheduledTaskRun } from '../../../lib/scheduled-task-store';
import {
  cancelScheduledTask, isScheduledTaskDue, isValidScheduledRecurrence, normalizeScheduledTask, pauseScheduledTask,
  queueScheduledTaskRunNow, rescheduleTask, resumeScheduledTask, scheduledTaskChatId,
  SCHEDULED_TASK_MODES, type ScheduledTaskRun,
} from '../../../lib/scheduled-tasks';
import { isSafeChatId, rejectCrossOrigin } from '../agent/_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };
const id = z.string().min(1);
const optionalChatId = z.string().refine(value => isSafeChatId(value)).optional();
const timestamp = z.number().finite().min(0).max(8_640_000_000_000_000);
const fields = z.object({
  title: z.string().trim().min(1),
  description: z.string().trim().min(1),
  model: z.string().trim().min(1),
  thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).nullable(),
  agentId: z.string().nullable(),
  agentName: z.string().trim().min(1),
  priority: z.enum(['low', 'medium', 'high']),
  recurrence: z.string().trim().toLowerCase(),
  scheduledTimestamp: timestamp,
  workspacePath: z.string().nullable(),
  importFolder: z.string(),
  runLocation: z.enum(['local', 'sandbox', 'worktree']),
  executionMode: z.enum(SCHEDULED_TASK_MODES),
  subagentName: z.string().trim().max(120),
  sources: z.array(z.object({ id, name: z.string(), type: z.string(), path: z.string().trim().min(1) })),
}).partial();

const actionSchema = z.union([
  z.object({ id, action: z.literal('create'), fields, chatId: optionalChatId, originChatId: optionalChatId }),
  z.object({ id, action: z.literal('edit'), fields, expectedUpdatedAt: timestamp.optional(), chatId: optionalChatId.nullable() }),
  z.object({ id, action: z.enum(['delete', 'pause', 'resume', 'cancel-run', 'cancel-schedule', 'claim', 'settle', 'restore']) }),
  z.object({ id, action: z.literal('reschedule'), at: z.union([z.literal('now'), timestamp]) }),
  z.object({ id, action: z.literal('finish'), runId: id, status: z.enum(['completed', 'failed', 'cancelled']), at: timestamp.optional(), error: z.string().optional() }),
  z.object({ id, action: z.literal('defer'), runId: id }),
]);

class TaskActionError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function GET(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  try {
    const since = Number(req.nextUrl.searchParams.get('since'));
    const snapshot = await loadScheduledTaskSnapshot(since);
    return snapshot ? NextResponse.json(snapshot, { headers }) : new NextResponse(null, { status: 204, headers });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Unable to load scheduled tasks.' }, { status: 500, headers });
  }
}

export async function PATCH(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  const parsed = actionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Choose a valid scheduled task and action.' }, { status: 400, headers });
  const body = parsed.data;

  try {
    if (body.action === 'finish') {
      const snapshot = await settleScheduledTaskRun(body.id, body.runId, body.status, Math.min(body.at ?? Date.now(), Date.now()), body.error);
      return NextResponse.json(snapshot, { headers });
    }

    const snapshot = await mutateScheduledTasks(tasks => {
      const now = Date.now();
      const index = tasks.findIndex(task => task.id === body.id);
      const task = tasks[index];
      if (body.action === 'create') {
        if (task) return null;
        if (tasks.length >= MAX_SCHEDULED_TASKS) throw new TaskActionError('The scheduled task limit has been reached.', 409);
        const { title, description, model, recurrence = 'none', scheduledTimestamp = now, thinkingLevel, ...settings } = body.fields;
        if (!title || !description || !model) throw new TaskActionError('Enter a title, instructions, and model.', 400);
        if (!isValidScheduledRecurrence(recurrence, scheduledTimestamp)) throw new TaskActionError('Choose a valid recurrence.', 400);
        const created = normalizeScheduledTask({
          ...settings, id: body.id, title, description, model, recurrence, thinkingLevel: thinkingLevel ?? undefined,
          createdAt: now, updatedAt: now, chatId: body.chatId, originChatId: body.originChatId ?? body.chatId,
          workspacePath: settings.workspacePath ?? null,
        });
        return [rescheduleTask(created, scheduledTimestamp, now), ...tasks];
      }

      if (body.action === 'defer') {
        const run = task?.history?.at(-1);
        if (task?.status !== 'running' || run?.id !== body.runId) return null;
        task.history?.pop();
        task.runCount = Math.max(0, (task.runCount || 1) - 1);
        task.status = run.previousStatus ?? 'queued';
        task.runNowRequestedAt = run.requestedAt;
        task.updatedAt = now;
        return;
      }

      if (!task) throw new TaskActionError('This scheduled task no longer exists.', 404);
      if (task.status === 'running') throw new TaskActionError('This task is already running.', 409);

      switch (body.action) {
        case 'edit': {
          if (body.expectedUpdatedAt !== undefined && task.updatedAt !== body.expectedUpdatedAt) {
            throw new TaskActionError('This task changed while you were editing it. Reopen it to edit the latest version.', 409);
          }
          const { scheduledTimestamp, thinkingLevel, ...changes } = body.fields;
          const recurrence = changes.recurrence ?? task.recurrence;
          if ((changes.recurrence !== undefined || scheduledTimestamp !== undefined) &&
            !isValidScheduledRecurrence(recurrence, scheduledTimestamp ?? task.scheduledTimestamp)) {
            throw new TaskActionError('Choose a valid recurrence.', 400);
          }
          Object.assign(task, changes);
          if (body.chatId !== undefined) task.chatId = body.chatId;
          if (thinkingLevel !== undefined) task.thinkingLevel = thinkingLevel ?? undefined;
          if (scheduledTimestamp !== undefined) {
            tasks[index] = rescheduleTask(task, scheduledTimestamp, now);
            if (task.status === 'paused') tasks[index].status = 'paused';
          }
          break;
        }
        case 'delete':
          return tasks.filter(item => item.id !== task.id);
        case 'pause':
          pauseScheduledTask(task, now);
          break;
        case 'resume':
          resumeScheduledTask(task, now);
          break;
        case 'cancel-schedule':
          cancelScheduledTask(task, now);
          break;
        case 'cancel-run':
          if (task.runNowRequestedAt) task.runNowRequestedAt = undefined;
          else if (isScheduledTaskDue(task, now)) pauseScheduledTask(task, now);
          else return null;
          break;
        case 'reschedule':
          if (body.at === 'now') {
            if (task.runNowRequestedAt) return null;
            queueScheduledTaskRunNow(task, now);
          } else {
            if (body.at < now) throw new TaskActionError('Choose a future date and time.', 400);
            tasks[index] = rescheduleTask(task, body.at, now);
          }
          break;
        case 'settle':
        case 'restore':
          task.focusSettledAt = body.action === 'settle' ? Math.max(now, task.updatedAt ?? 0) : null;
          return;
        case 'claim': {
          const due = isScheduledTaskDue(task, now);
          if (!due && !task.runNowRequestedAt) throw new TaskActionError('This task is no longer due.', 409);
          const chatId = scheduledTaskChatId(task) || randomUUID();
          if (tasks.some(item => item.status === 'running' && scheduledTaskChatId(item) === chatId)) {
            throw new TaskActionError('A scheduled run already owns this chat.', 409);
          }
          const run: ScheduledTaskRun = {
            id: `scheduled_run_${randomUUID()}`, chatId, status: 'running', startedAt: now,
            model: task.model, agentId: task.agentId, agentName: task.agentName,
            requestedAt: task.runNowRequestedAt, previousStatus: task.status,
          };
          if (!due) {
            run.scheduleStatusAfterRun = task.status === 'scheduled' || task.status === 'queued' || task.status === 'paused'
              ? task.status : null;
          }
          task.status = 'running';
          task.chatId = chatId;
          task.runNowRequestedAt = undefined;
          task.focusSettledAt = null;
          task.history = [...(task.history || []), run].slice(-100);
          task.runCount = (task.runCount || 0) + 1;
          break;
        }
      }
      tasks[index].updatedAt = Math.max(now, (task.updatedAt ?? 0) + 1);
    });
    return NextResponse.json(snapshot, { headers });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Unable to update the scheduled task.' }, {
      status: error instanceof TaskActionError ? error.status : 500, headers,
    });
  }
}

// Older profiles can have schedules in renderer storage from before the task store existed.
export async function PUT(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  try {
    const body = await req.json().catch(() => null);
    if (!Array.isArray(body?.tasks)) {
      return NextResponse.json({ error: 'tasks must be an array.' }, { status: 400, headers });
    }
    const snapshot = await mutateScheduledTasks((tasks, current) => current.savedAt || tasks.length ? null : body.tasks, { legacyImport: true });
    return NextResponse.json({ ok: true, ...snapshot }, { headers });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Unable to import legacy scheduled tasks.' }, { status: 500, headers });
  }
}
