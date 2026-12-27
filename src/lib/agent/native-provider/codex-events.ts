import { acpTokenCounts, nativeTurnDelta, type NativeCounts } from './usage';
import type { NativeTurn } from './types';

type Wire = Record<string, any>;

/** Thread totals include all tool rounds and continuations across turns.
 * The last sample measures the most recent model call. */
export function codexOutput(turn: NativeTurn) {
  let usage: NativeCounts | undefined;
  const conversation = turn.conversation;
  const baseline = conversation?.session.totals;
  let text = '';
  let lastItem = '';
  const streamed = new Map<string, string>();
  const summarized = new Set<string>();
  const completed = new Set<string>();
  const boundary = () => {
    text = '';
    lastItem = '';
    turn.onToolActivity();
  };
  function append(id: string, delta: string) {
    if (!delta || completed.has(id)) return;
    if (lastItem && lastItem !== id) boundary();
    lastItem = id;
    streamed.set(id, (streamed.get(id) ?? '') + delta);
    text += delta;
    turn.onText(delta);
  }
  function itemEvent(item: Wire, done: boolean) {
    if (!item || typeof item.id !== 'string' || completed.has(item.id)) return;
    if (item.type === 'agentMessage' || item.type === 'plan') {
      if (!done) return;
      const previous = streamed.get(item.id) ?? '';
      if (typeof item.text === 'string' && item.text.startsWith(previous)) append(item.id, item.text.slice(previous.length));
      if (item.phase === 'commentary' && lastItem === item.id) boundary();
    } else if (item.type === 'reasoning' && done && !summarized.has(item.id) && Array.isArray(item.summary)) {
      // Only user-visible summaries belong in EterX's thought stream.
      const summary = item.summary.filter((part: unknown) => typeof part === 'string').join('\n');
      if (summary) turn.onThought?.(summary);
    } else if (!done && ['mcpToolCall', 'commandExecution', 'fileChange', 'webSearch', 'dynamicToolCall'].includes(item.type)) {
      boundary();
    }
    if (done) {
      completed.add(item.id);
      streamed.delete(item.id);
    }
  }
  function event(method: string, params: Wire) {
    switch (method) {
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
        if (typeof params.itemId === 'string' && typeof params.delta === 'string') append(params.itemId, params.delta);
        break;
      case 'item/reasoning/summaryTextDelta':
        if (typeof params.delta === 'string' && !completed.has(params.itemId)) {
          summarized.add(params.itemId);
          turn.onThought?.(params.delta);
        }
        break;
      case 'item/started':
      case 'item/completed':
        itemEvent(params.item, method === 'item/completed');
        break;
      case 'thread/tokenUsage/updated': {
        const sample = params.tokenUsage;
        const counts = (row?: Wire) => row && acpTokenCounts({ ...row,
          reasoningTokens: row.reasoningOutputTokens, cachedWriteTokens: row.cacheWriteInputTokens });
        usage = counts(sample?.total) ?? usage;
        const latest = counts(sample?.last);
        turn.onContext?.(latest?.total_tokens ?? latest?.prompt_tokens, sample?.modelContextWindow, latest);
        break;
      }
      case 'turn/plan/updated': {
        if (!Array.isArray(params.plan) || !params.plan.length) break;
        const steps = params.plan.map((row: Wire, index: number) => ({
          id: 'step-' + (index + 1), name: String(row.step ?? ''),
          status: row.status === 'completed' ? 'done' : row.status === 'inProgress' ? 'in_progress' : 'pending',
        }));
        const doneSteps = steps.filter((step: Wire) => step.status === 'done').length;
        const active = steps.find((step: Wire) => step.status === 'in_progress');
        const complete = doneSteps === steps.length;
        if (text) boundary();
        turn.onTrace?.({
          type: 'task_plan', iconCategory: 'plan', planId: 'codex-' + params.turnId, steps,
          text: complete ? 'Task plan complete' : 'Task plan updated', title: 'Task plan',
          phase: complete ? 'complete' : 'progress', status: complete ? 'completed' : 'in_progress',
          completedSteps: doneSteps, doneSteps, totalSteps: steps.length, activeStepId: active?.id ?? null,
          activeStepName: active?.name ?? null, timestamp: Date.now(),
        });
        break;
      }
    }
  }
  return { event, boundary, result() {
    const current = conversation?.reused ? nativeTurnDelta(usage, baseline) : usage;
    if (conversation) conversation.session.totals = usage;
    return { text, usage: current };
  } };
}

/** Native actions cannot acquire broader access than EterX's tool layer.
 * Its per-turn MCP endpoint already enforces permissions, plan mode and scope. */
export async function answerCodexRequest(turn: NativeTurn, method: string, params: Wire, active: boolean) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'decline' };
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: 'denied' };
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' };
    case 'mcpServer/elicitation/request': {
      // Only admit the CLI's own one-call routing prompt. The tool still has
      // to pass the same EterX approval, workspace and mode checks as Direct.
      const meta = params._meta;
      if (active && !turn.signal.aborted && params.serverName === 'eterx' && params.mode === 'form' &&
          meta?.codex_approval_kind === 'mcp_tool_call' && typeof meta.tool_name === 'string' &&
          turn.mcp?.toolNames.includes(meta.tool_name) && params.requestedSchema?.type === 'object' &&
          !params.requestedSchema.required?.length) {
        return { action: 'accept', content: {}, _meta: null };
      }
      return { action: 'decline', content: null, _meta: null };
    }
    case 'item/tool/requestUserInput': {
      const ask = turn.tools.find(tool => tool.name === 'ask_user');
      const empty = { answers: {} };
      if (!active || !ask || !Array.isArray(params.questions) || turn.signal.aborted) return empty;
      const questions = params.questions.filter((q: Wire) => q && !q.isSecret && typeof q.id === 'string' &&
        typeof q.question === 'string').map((q: Wire) => ({
          id: q.id, question: q.question, context: typeof q.header === 'string' ? q.header : undefined,
          options: Array.isArray(q.options) ? q.options.flatMap((option: Wire) =>
            typeof option?.label === 'string' && option.label.trim() ? [{
              label: option.label, value: option.label,
              description: typeof option.description === 'string' ? option.description : undefined,
            }] : []) : [],
        }));
      if (!questions.length) return empty;
      const response = await ask.execute({ mode: 'questions', behavior: 'wait', questions });
      const content = typeof response === 'string' ? response : response.content.find(part => part.type === 'text')?.text;
      if (!content) return empty;
      let result: Wire;
      try { result = JSON.parse(content); }
      catch { return empty; }
      if (!result?.success) return empty;
      const answers = Array.isArray(result.answers) ? result.answers
        : questions.length === 1 ? [{ id: questions[0].id, answer: result.answer }] : [];
      return { answers: Object.fromEntries(answers.filter((row: Wire) => typeof row.answer === 'string' &&
        questions.some((q: Wire) => q.id === row.id)).map((row: Wire) => [row.id, { answers: [row.answer] }])) };
    }
  }
}
