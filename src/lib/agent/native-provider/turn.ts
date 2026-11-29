import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { SUBSCRIPTION_PROVIDER_NAMES, type NativeSessionProvider } from '../../native-provider-contract';
import { meterModelResponse } from '../../usage/ledger';
import { observeSubscriptionAccountUse } from '../../telemetry/runtime';
import { withPinnedChatInstructions, type PinnedChatInstructions } from '../../chat-instructions.server';
import { assertProviderAvailable, providerAvailabilitySignal } from '../../app-presentation/posthog';
import { runAntigravityTurn } from '../antigravity/turn';
import { runWithAntigravityAccount } from '../antigravity/provider';
import type { MainAgentThinkingLevel } from '../model-routing';
import { normalizeProviderCacheUsage } from '../provider-prompt-cache';
import type { ProjectContext } from '../schemas';
import { getEterxDataDir } from '../storage-paths';
import { getRuntimeScratchRoot } from '../workspace/path_resolver';
import { recordNativeLimit, recordNativeUsage, runWithNativeAccount, withNativeProfile } from './accounts';
import { waitForNative } from './shared';
import { openNativeMcp, type NativeMcpTool } from './tools';
import { NativeProviderSetupError, NativeProviderTurnFailure, type NativeAttachment } from './types';

type Trace = (event: Record<string, unknown>) => void;
type Turn = Parameters<typeof runAntigravityTurn>[0];
type AgentContinuation = {
  prompt: string;
  attachments?: NativeAttachment[];
  onAccepted?: () => void;
};
type NativeAgentHooks = {
  hasPendingInput?: (context: ProjectContext) => boolean;
  prepareTurn: (context: ProjectContext, trace: Trace) => {
    instruction: string;
    pinnedInstructions: PinnedChatInstructions;
    runtimeContext: string;
    tools: (signal: AbortSignal) => NativeMcpTool[];
  };
  nextTurn: (context: ProjectContext, trace: Trace, pass: number) => Promise<AgentContinuation | undefined>;
};
const TOOL_DIRECTIONS = {
  cursor: 'Call EterX tools from the custom-user-tools group.',
  'grok-build': 'EterX tools have names like eterx__example. Find them with search_tool and call them with use_tool using the qualified tool_name and inline tool_input.',
  'claude-code': 'A tool named example in these instructions appears as mcp__eterx__example.',
};

export async function runWithSubscriptionAccount<T>(provider: NativeSessionProvider, model: string | undefined, run: () => Promise<T>): Promise<T> {
  await assertProviderAvailable(provider);
  return provider === 'antigravity' ? runWithAntigravityAccount(run, model) : runWithNativeAccount(provider, model, run);
}

export async function runSubscriptionTurn(provider: NativeSessionProvider, turn: Turn) {
  const sourceSignal = AbortSignal.any([...(turn.signal ? [turn.signal] : []), AbortSignal.timeout(15 * 60_000)]);
  const signal = await providerAvailabilitySignal(provider, sourceSignal) ?? sourceSignal;
  if (provider === 'antigravity') {
    return runWithAntigravityAccount(() => runAntigravityTurn({ ...turn, signal }), turn.model);
  }
  return runNativeTurn(provider, turn, signal);
}

async function runNativeTurn(provider: Exclude<NativeSessionProvider, 'antigravity'>, turn: Turn, sourceSignal: AbortSignal) {
  const context = turn.agent?.context;
  const claudeCode = provider === 'claude-code';
  const controller = new AbortController();
  const signal = AbortSignal.any([sourceSignal, controller.signal]);
  let onPromptAccepted = turn.onPromptAccepted;
  const acceptPrompt = () => {
    if (signal.aborted) return;
    const callback = onPromptAccepted;
    onPromptAccepted = undefined;
    callback?.();
  };
  return withNativeProfile(provider, turn.model, async (adapter, account, models) => {
    const model = models.find(item => item.id === turn.model);
    if (!model) throw new Error('Select a model available to the active provider account.');
    signal.throwIfAborted();
    // EterX's tools retain the real workspace. Cursor and Grok get private turn directories.
    const directory = claudeCode ? path.join(getRuntimeScratchRoot({ chatId: turn.chatId }), provider)
      : path.join(getEterxDataDir(), 'native-providers', provider, 'turns');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const cwd = claudeCode ? directory : await mkdtemp(path.join(directory, 'turn-'));
    try {
      signal.throwIfAborted();
      let toolActivity = 0;
      let lastTextActivity: number | undefined;
      let previousToolCount = 0;
      let continuedWithoutProgress = false;
      const completedTools = new Set<string>();
      const pendingTools = new Set<ReturnType<NativeMcpTool['execute']>>();
      const hasPendingInput = () => Boolean(context?.askUserInbox?.hasWork || turn.agent?.hasPendingInput?.());
      const tools = (turn.agent?.tools?.(signal) ?? []).map(({ execute, ...tool }) => ({
        ...tool,
        async execute(args: unknown) {
          signal.throwIfAborted();
          acceptPrompt();
          toolActivity++;
          const key = createHash('sha256').update(tool.name).update('\0').update(JSON.stringify(args) ?? '').digest('hex');
          const pending = execute(args);
          pendingTools.add(pending);
          try {
            const result = await pending;
            if (typeof result === 'string' || !result.isError) completedTools.add(key);
            return result;
          } finally {
            toolActivity++;
            pendingTools.delete(pending);
          }
        },
      }));
      const mcp = provider === 'cursor' ? undefined : await openNativeMcp(tools, signal);
      const systemPrompt = [turn.instruction, tools.length
        ? 'Use the EterX tools to work in the selected workspace. The provider working directory is internal. ' + TOOL_DIRECTIONS[provider]
        : 'Use the conversation and supplied attachments to answer.',
      ].filter(Boolean).join('\n\n');
      const prompt = [turn.runtimeContext,
        turn.history?.length ? 'Earlier messages for context\n' + JSON.stringify(turn.history) : '',
        'Current request\n' + turn.prompt,
      ].filter(Boolean).join('\n\n');
      const { response, usageId } = await meterModelResponse(provider, model.id, () => adapter.run(account, {
        model, cwd, signal, context, tools, mcp, files: turn.attachments ?? [], prompt, systemPrompt, thinking: turn.thinking,
        onPromptAccepted: turn.onPromptAccepted && acceptPrompt,
        async continueIfIncomplete(stoppedEarly = false) {
          if (pendingTools.size) await waitForNative(Promise.allSettled(pendingTools), signal);
          signal.throwIfAborted();
          if (hasPendingInput() || (!stoppedEarly && lastTextActivity === toolActivity)) return false;
          // Give an idle prompt one chance to recover. Further prompts need new tool work.
          const progressed = completedTools.size > previousToolCount;
          if (!progressed && continuedWithoutProgress) {
            throw new NativeProviderTurnFailure(SUBSCRIPTION_PROVIDER_NAMES[provider] + ' stopped before finishing the response.');
          }
          previousToolCount = completedTools.size;
          continuedWithoutProgress = !progressed;
          lastTextActivity = undefined;
          return true;
        },
        onToolActivity() { toolActivity++; },
        onText(text) {
          if (!text || signal.aborted) return;
          acceptPrompt();
          if (text.trim()) lastTextActivity = toolActivity;
          turn.onText?.(text);
        },
        onThought(text) {
          if (!text || signal.aborted) return;
          acceptPrompt();
          turn.onThought?.(text);
        },
        onLimit: limit => { if (!signal.aborted) recordNativeLimit(provider, account.id, limit); },
        onContext(usedTokens, contextWindow) {
          if (!Number.isSafeInteger(usedTokens) || usedTokens < 0 || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return;
          turn.onContextUsage?.({ type: 'context_usage', provider, model: model.id, usedTokens, contextWindow,
            modelContextWindow: contextWindow, providerCalibrationApplied: true, timestamp: Date.now() });
        },
      }), result => ({ usage: result.usage }), signal);
      if (account.method === 'browser') observeSubscriptionAccountUse(provider, account.id);
      signal.throwIfAborted();
      recordNativeUsage(provider, account.id, model.id, response.usage, response.limits, !turn.auxiliary);
      const text = response.text.trim();
      if (!text && !hasPendingInput()) {
        throw new NativeProviderTurnFailure('The provider completed the turn without a text response.');
      }
      acceptPrompt();
      return { text, usage: response.usage ? { ...response.usage, eterxUsageId: usageId } : undefined };
    } finally {
      // Closes the turn's private tool server and cancels any outstanding tool work.
      controller.abort();
      if (!claudeCode) await rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
    }
  });
}

export async function runNativeProviderAgent(
  provider: NativeSessionProvider,
  context: ProjectContext & { abortSignal?: AbortSignal; selectedThinkingLevel?: MainAgentThinkingLevel },
  model: string, prompt: string, history: any[], files: NativeAttachment[], onTrace: Trace | undefined,
  hooks: NativeAgentHooks,
) {
  const trace: Record<string, unknown>[] = [];
  const emit: Trace = event => { trace.push(event); onTrace?.(event); };
  const baseId = [provider, context.subAgentTurnId || context.turnId || context.projectId, Date.now()].join(':');
  let id = baseId;
  const messages = history.flatMap(message => {
    const text = typeof message?.content === 'string' ? message.content
      : (Array.isArray(message?.parts) ? message.parts : []).map((part: any) => part?.text || '').join('\n');
    return text ? [{ role: message.role === 'user' ? 'user' : 'assistant', text }] : [];
  });
  let thought = '', partial = '';
  let thoughtStart = 0, answerStart = 0, sequence = 0;
  const thoughtEvent = (closed: boolean) => {
    if (!thought) return;
    emit({ type: 'thought_stream', thoughtId: id + ':thought:' + sequence, text: thought, uiOnly: true, isDelta: false,
      streamState: closed ? 'closed' : 'open', isStreaming: !closed, isLiveTyping: !closed,
      startTime: thoughtStart, timestamp: Date.now(), ...(closed && { final: true, endTime: Date.now() }) });
    if (closed) { thought = ''; thoughtStart = 0; sequence++; }
  };
  try {
    const runtime = context as typeof context & { _onTrace?: Trace };
    const agentContext = { ...runtime, _onTrace: runtime._onTrace ?? emit };
    let request: AgentContinuation = { prompt, attachments: files };
    for (let pass = 0; ; pass++) {
      id = pass ? baseId + ':' + pass : baseId;
      const agentTrace: Trace = event => { thoughtEvent(true); emit(event); };
      const prepared = hooks.prepareTurn(agentContext, agentTrace);
      const result = await runSubscriptionTurn(provider, {
        chatId: context.ownerChatId || context.projectId, model, prompt: request.prompt,
        instruction: withPinnedChatInstructions(prepared.instruction, prepared.pinnedInstructions),
        runtimeContext: prepared.runtimeContext, onPromptAccepted: request.onAccepted,
        history: messages, attachments: request.attachments, thinking: context.selectedThinkingLevel, signal: context.abortSignal,
        agent: {
          context: agentContext, trace: agentTrace, tools: prepared.tools,
          hasPendingInput: () => hooks.hasPendingInput?.(agentContext) ?? false,
        },
        onContextUsage: sample => emit({
          ...sample, instructionTokens: prepared.pinnedInstructions.tokens,
          instructionRevision: prepared.pinnedInstructions.revision,
        }),
        onText(delta) {
          thoughtEvent(true);
          if (!answerStart) answerStart = Date.now();
          partial += delta;
          emit({ type: 'answer', answerId: id, text: delta, isDelta: true, isStreaming: true, isLiveTyping: true,
            streamState: 'open', startTime: answerStart, timestamp: Date.now() });
        },
        onThought(delta) {
          if (!thoughtStart) thoughtStart = Date.now();
          thought += delta;
          thoughtEvent(false);
        },
      });
      thoughtEvent(true);
      if (result.usage) emit({ type: 'model_usage', usageId: result.usage.eterxUsageId, source: 'provider', provider,
        model, usageScope: 'turn', ...normalizeProviderCacheUsage(provider, result.usage), timestamp: Date.now() });
      let next: AgentContinuation | undefined;
      if (context.askUserInbox?.hasWork) {
        if (answerStart) {
          emit({ type: 'answer_cancel', answerId: id });
          partial = '';
          answerStart = 0;
        }
        const replies = await context.askUserInbox.waitForReply();
        context.abortSignal?.throwIfAborted();
        if (replies) next = { prompt: replies };
      }
      next ??= await hooks.nextTurn(agentContext, agentTrace, pass);
      if (next) {
        if (answerStart) emit({ type: 'answer_cancel', answerId: id });
        partial = '';
        answerStart = 0;
        messages.push({ role: 'user', text: request.prompt });
        if (result.text) messages.push({ role: 'assistant', text: result.text });
        request = { ...next, attachments: next.attachments?.length ? next.attachments : request.attachments };
        continue;
      }
      emit({ type: 'answer', answerId: id, text: result.text, isDelta: false, isStreaming: false,
        streamState: 'closed', final: true, startTime: answerStart || Date.now(), endTime: Date.now() });
      return { text: result.text, trace };
    }
  } catch (error) {
    thoughtEvent(true);
    if ((error instanceof NativeProviderTurnFailure || error instanceof NativeProviderSetupError) && answerStart) {
      emit({ type: 'answer_cancel', answerId: id });
    } else if (partial) emit({ type: 'answer', answerId: id, text: partial, isDelta: false, isStreaming: false,
      streamState: 'closed', startTime: answerStart, endTime: Date.now() });
    if (context.abortSignal?.aborted) throw new Error('CANCELLED_BY_USER');
    throw error;
  }
}
