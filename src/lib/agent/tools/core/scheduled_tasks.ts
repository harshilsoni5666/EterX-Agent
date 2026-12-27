import { randomUUID } from 'crypto';
import { operateBotRoutine } from '../../telegram-bot-routines';
import { z } from 'zod';
import { ToolDefinition } from '../../schemas';
import { loadChatMetadataById } from '../../../chat-store';
import { MAX_SCHEDULED_TASKS, mutateScheduledTasks, loadScheduledTaskSnapshot } from '../../../scheduled-task-store';
import { cancelScheduledTask, isValidScheduledRecurrence, normalizeScheduledTask, pauseScheduledTask, queueScheduledTaskRunNow, rescheduleTask, resumeScheduledTask, SCHEDULED_TASK_MODES, type ScheduledTaskRecord } from '../../../scheduled-tasks';
import { isModelProvider, modelEntryKey, parseModelEntryKey } from '../../model-selector-store';
import { getModelThinkingOptions, normalizeThinkingLevelForModel } from '../../model-routing';
import { readStoredModelMetadata } from '../../stored-model-metadata';
import { getCodingMode } from '../../../code/coding-modes';
import { isAgentBuilderChatId, loadCustomAgentProfile, readAgentFlowProfile } from '../../builder-agent';

function scheduledModelSettings(selection: unknown, requestedLevel: unknown, context?: any) {
  const inherited = isModelProvider(context?.selectedModelProvider) && context?.selectedModelName
    ? modelEntryKey(context.selectedModelProvider, context.selectedModelName) : '';
  const entry = parseModelEntryKey(selection === undefined ? inherited : selection);
  if (!entry) return { error: 'Choose an exact configured provider:model key. Automatic model substitution is not supported.' };
  const model = modelEntryKey(entry.provider, entry.modelId);
  const capability = readStoredModelMetadata(entry.provider, entry.modelId).thinking;
  const options = getModelThinkingOptions(entry.provider, entry.modelId, capability);
  if (requestedLevel !== undefined && !options.some(option => option.id === requestedLevel)) {
    return { error: options.length ? `This model supports thinking levels: ${options.map(option => option.id).join(', ')}.` : 'This model does not expose an adjustable thinking option.' };
  }
  return { model, thinkingLevel: normalizeThinkingLevelForModel(requestedLevel ?? context?.selectedThinkingLevel ?? context?.thinkingLevel, entry.provider, entry.modelId, capability) };
}

async function scheduledAgent(input: any, context?: any) {
  const inherited = context?.customAgentId || context?.flowId || getCodingMode(context?.agentProfile)?.id;
  const agentId = String(input.agentId === undefined ? inherited || '' : input.agentId || '').trim();
  if (!agentId || agentId === 'general') return { agentId: null, agentName: 'General' };
  const coding = getCodingMode(agentId);
  if (coding) return { agentId: coding.id, agentName: coding.label };
  if (agentId === 'autonomous') return { agentId, agentName: 'Autonomous' };
  if (/^[\w-]+$/.test(agentId)) {
    const flow = await readAgentFlowProfile(agentId);
    if (flow.status === 'ready' && flow.steps.length) return { agentId: flow.flowId, agentName: flow.name || flow.flowId };
    const profile = await loadCustomAgentProfile(agentId);
    if (profile) return { agentId: profile.agentId, agentName: profile.name || profile.agentId };
  }
  return { error: `Ready custom agent or workflow not found for ID ${agentId}.` };
}

export const scheduledTasksTool: ToolDefinition = {
  name: 'scheduled_tasks',
  description: `Create and manage schedules shown in Tasks, Attention Needed, and the chat's Scheduled work section. The first occurrence creates a chat by default. Repeating occurrences continue in the same chat with prior context, and every run is recorded in history. Set continueInCurrentChat to follow up here, or targetChatId to continue a specific existing chat. Use executionMode subagent to delegate to one fresh worker at run time, or swarm when the user asks for Swarm. Each task uses its saved agent, model, thinking level, workspace, and sources.

Use this tool when the user naturally asks to do something later or repeatedly. Resolve relative dates from the system temporal context and pass an exact ISO date/time. Inspect/list before changing an ambiguously named task. Prefer update or rename over creating duplicates.

Operations: list, get, create, update, rename, run_now, pause, resume, cancel, delete. Cancel keeps the task's history. Creating without scheduledAt runs as soon as the desktop companion is available. Recurrence supports none, once, hourly, daily, weekdays, weekly, custom:<number minutes|hours|days|weeks>, or custom:<5-field cron>. Omit modelSelection and agentId to use the current model and agent. agentId accepts null/general, coding-lite, coding-heavy, autonomous, or an exact custom-agent or workflow ID.`,
  category: 'automation',
  inputSchema: z.object({
    operation: z.enum(['list', 'get', 'create', 'update', 'rename', 'run_now', 'pause', 'resume', 'cancel', 'delete']),
    taskId: z.string().optional().describe('Exact task ID for every operation except list/create.'),
    title: z.string().optional().describe('Concise task/chat title.'),
    instructions: z.string().optional().describe('Complete standalone instructions the scheduled chat should execute.'),
    scheduledAt: z.string().optional().describe('Exact ISO date/time including timezone or offset.'),
    recurrence: z.string().optional().describe('none, once, hourly, daily, weekdays, weekly, custom:<interval>, or custom:<5-field cron>.'),
    priority: z.enum(['low', 'medium', 'high']).optional(),
    modelSelection: z.string().optional().describe('Exact configured provider:model key. Omit to use this chat’s selected model.'),
    thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
    agentId: z.string().nullable().optional().describe('null/general, coding, autonomous, or exact custom-agent ID.'),
    agentName: z.string().optional(),
    continueInCurrentChat: z.boolean().optional().describe('Use this conversation as the run destination.'),
    targetChatId: z.string().nullable().optional().describe('An existing conversation ID. Use null to start a new chat on the next run.'),
    executionMode: z.enum(SCHEDULED_TASK_MODES).optional(),
    subagentName: z.string().trim().max(120).optional().describe('Optional name for the worker created in subagent mode.'),
    sources: z.array(z.object({ path: z.string(), name: z.string().optional(), type: z.string().optional() })).optional(),
  }),
  outputSchema: z.any(),
  execute: async (input: any, context?: any) => {
    if (context?.telegramBot) return operateBotRoutine(input, context);
    if (input.operation === 'list') {
      const snapshot = await loadScheduledTaskSnapshot();
      return { success: true, tasks: snapshot.tasks, total: snapshot.tasks.length };
    }

    if (input.operation === 'get') {
      const snapshot = await loadScheduledTaskSnapshot();
      const task = snapshot.tasks.find(item => item.id === input.taskId);
      return task
        ? { success: true, task, history: [...(task.history || [])].reverse() }
        : { success: false, message: `Scheduled task not found: ${input.taskId || '(missing ID)'}` };
    }

    const timestamp = input.scheduledAt === undefined ? undefined : Date.parse(String(input.scheduledAt));
    if (timestamp !== undefined && !Number.isFinite(timestamp)) {
      return { success: false, message: 'scheduledAt must be a valid ISO date and time with a timezone or offset.' };
    }

    const owner = String(context?.ownerChatId || context?.chatId || context?.projectId || '').trim();
    const originChatId = /^[\w.:-]+$/.test(owner) && !isAgentBuilderChatId(owner) ? owner : undefined;
    let chatId: string | null | undefined;
    let destination: Pick<ScheduledTaskRecord, 'workspacePath' | 'runLocation' | 'importFolder'> | undefined;
    if (input.operation === 'create' || input.operation === 'update') {
      chatId = input.targetChatId !== undefined ? input.targetChatId : input.continueInCurrentChat ? originChatId : undefined;
      if (typeof chatId === 'string') {
        chatId = chatId.trim();
        if (!chatId || isAgentBuilderChatId(chatId)) return { success: false, message: 'Choose an existing conversation as the destination.' };
        if (chatId !== originChatId) {
          const chat = await loadChatMetadataById(chatId) as typeof destination | null;
          if (!chat) return { success: false, message: 'The destination conversation is unavailable.' };
          destination = { workspacePath: chat.workspacePath ?? null, runLocation: chat.runLocation, importFolder: chat.importFolder };
        }
      } else if (chatId === undefined && input.continueInCurrentChat) {
        return { success: false, message: 'This context has no conversation that can receive scheduled runs.' };
      }
    }

    if (input.operation === 'create') {
      const title = String(input.title || '').trim();
      const instructions = String(input.instructions || '').trim();
      if (!title || !instructions) return { success: false, message: 'title and instructions are required.' };
      const now = Date.now();
      const at = timestamp ?? now;
      const recurrence = String(input.recurrence || 'none').trim().toLowerCase();
      if (!isValidScheduledRecurrence(recurrence, at)) return { success: false, message: 'Invalid recurrence rule.' };
      const modelSettings = scheduledModelSettings(input.modelSelection, input.thinkingLevel, context);
      if ('error' in modelSettings) return { success: false, message: modelSettings.error };
      const agent = await scheduledAgent(input, context);
      if ('error' in agent) return { success: false, message: agent.error };
      const task = rescheduleTask(normalizeScheduledTask({
        id: `task_${randomUUID()}`,
        title,
        description: instructions,
        recurrence,
        priority: input.priority || 'medium',
        ...modelSettings,
        ...agent,
        originChatId,
        chatId,
        executionMode: input.executionMode,
        subagentName: input.subagentName,
        workspacePath: typeof context?.workspacePath === 'string' ? context.workspacePath : null,
        importFolder: typeof context?.importFolder === 'string' ? context.importFolder : undefined,
        runLocation: context?.runLocation === 'worktree' ? 'worktree' : context?.runLocation === 'sandbox' ? 'sandbox' : context?.runLocation === 'local' ? 'local' : undefined,
        ...destination,
        sources: Array.isArray(input.sources) ? input.sources.map((source: any) => ({
          id: randomUUID(),
          path: String(source.path),
          name: String(source.name || String(source.path).split(/[/\\]/).pop() || 'Source'),
          type: String(source.type || 'file'),
        })) : [],
        createdAt: now,
      }), at, Date.now());
      const snapshot = await mutateScheduledTasks(tasks => tasks.length < MAX_SCHEDULED_TASKS ? [task, ...tasks] : null);
      if (!snapshot.tasks.some(item => item.id === task.id)) return { success: false, message: 'The scheduled task limit has been reached.' };
      return { success: true, task, message: task.status === 'queued' ? `Queued "${title}" to run now.` : `Scheduled "${title}".` };
    }

    const agent = input.operation === 'update' && input.agentId !== undefined ? await scheduledAgent(input) : undefined;
    if (agent && 'error' in agent) return { success: false, message: agent.error };
    let changed: ScheduledTaskRecord | undefined;
    let message = '';
    let missing = false;
    let deleted = false;
    await mutateScheduledTasks(tasks => {
      const index = tasks.findIndex(task => task.id === input.taskId);
      if (index < 0) { missing = true; return null; }
      const now = Date.now();
      // Validate on a copy so a rejected update cannot persist earlier fields.
      let task = { ...tasks[index] };
      if (task.status === 'running') {
        message = 'A running scheduled task cannot be changed. Stop its chat run first or wait for completion.';
        return null;
      }
      if (input.operation === 'delete') {
        message = `Deleted "${task.title}".`;
        deleted = true;
        return tasks.filter(item => item.id !== task.id);
      }
      if (input.operation === 'rename') {
        const title = String(input.title || '').trim();
        if (!title) { message = 'title is required for rename.'; return null; }
        task.title = title;
        message = `Renamed task to "${title}".`;
      } else if (input.operation === 'run_now') {
        queueScheduledTaskRunNow(task, now);
        message = `Queued "${task.title}" to run now.`;
      } else if (input.operation === 'pause') {
        pauseScheduledTask(task, now);
        message = `Paused "${task.title}".`;
      } else if (input.operation === 'resume') {
        resumeScheduledTask(task, now);
        message = `Resumed "${task.title}".`;
      } else if (input.operation === 'cancel') {
        cancelScheduledTask(task, now);
        message = `Cancelled "${task.title}".`;
      } else if (input.operation === 'update') {
        if (input.title !== undefined) {
          const title = String(input.title).trim();
          if (!title) { message = 'title cannot be empty.'; return null; }
          task.title = title;
        }
        if (input.instructions !== undefined) {
          const instructions = String(input.instructions).trim();
          if (!instructions) { message = 'instructions cannot be empty.'; return null; }
          task.description = instructions;
        }
        if (timestamp !== undefined) {
          const paused = task.status === 'paused';
          task = rescheduleTask(task, timestamp, now);
          if (paused) task.status = 'paused';
        }
        if (input.recurrence !== undefined) {
          const recurrence = String(input.recurrence).trim().toLowerCase();
          task.recurrence = recurrence;
        }
        if ((timestamp !== undefined || input.recurrence !== undefined) && !isValidScheduledRecurrence(task.recurrence, task.scheduledTimestamp)) {
          message = 'Invalid recurrence rule.';
          return null;
        }
        if (input.priority) task.priority = input.priority;
        if (chatId !== undefined) task.chatId = chatId;
        if (destination) Object.assign(task, destination);
        if (input.executionMode !== undefined) task.executionMode = input.executionMode;
        if (input.subagentName !== undefined) task.subagentName = input.subagentName;
        if (input.modelSelection !== undefined || input.thinkingLevel !== undefined) {
          const modelSettings = scheduledModelSettings(input.modelSelection ?? task.model, input.thinkingLevel, { selectedThinkingLevel: task.thinkingLevel });
          if ('error' in modelSettings) { message = modelSettings.error || 'Invalid model settings.'; return null; }
          task.model = modelSettings.model;
          task.thinkingLevel = modelSettings.thinkingLevel;
        }
        if (agent) Object.assign(task, agent);
        if (Array.isArray(input.sources)) task.sources = input.sources.map((source: any) => ({
          id: randomUUID(), path: String(source.path), name: String(source.name || String(source.path).split(/[/\\]/).pop() || 'Source'), type: String(source.type || 'file'),
        }));
        message = `Updated "${task.title}".`;
      }
      task.updatedAt = Math.max(now, (tasks[index].updatedAt || 0) + 1);
      changed = normalizeScheduledTask(task);
      tasks[index] = changed;
    });
    if (missing) return { success: false, message: `Scheduled task not found: ${input.taskId || '(missing ID)'}` };
    if (deleted) return { success: true, taskId: input.taskId, message };
    if (!changed && message) return { success: false, message };
    return { success: true, task: changed, message };
  },
};
