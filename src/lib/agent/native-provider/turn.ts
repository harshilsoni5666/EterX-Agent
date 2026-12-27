import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { createNativeTurnWorkspace } from './turn-workspace';
import { beginNativeConversation, type NativeConversation } from './conversation';
import { planModeForContext } from '../plan-mode';
import { interruptWaitingQuestion } from '../tools/core/ask_user';
import { buildContextUsageBreakdown, sumContextUsageBreakdown } from '../../context-usage-breakdown';
import { rebaseContextCompactionWindow } from '../model-context-window';
import { beginPromptCacheDiagnostics } from '../prompt-cache-diagnostics';
import { getAgentConversationScope } from '../context-scope';
import path from 'node:path';
import { SUBSCRIPTION_PROVIDER_NAMES, type NativeSessionProvider } from '../../native-provider-contract';
import { meterModelResponse } from '../../usage/ledger';
import { observeSubscriptionAccountUse } from '../../telemetry/runtime';
import { withPinnedChatInstructions, type PinnedChatInstructions } from '../../chat-instructions.server';
import { assertProviderAvailable, providerAvailabilitySignal } from '../../app-presentation/posthog';
import { runAntigravityTurn } from '../antigravity/turn';
import { runWithAntigravityAccount } from '../antigravity/provider';
import type { MainAgentThinkingLevel } from '../model-routing';
import { canonicalizeToolDeclarations, normalizeProviderCacheUsage, resolveProviderPromptCacheMode } from '../provider-prompt-cache';
import type { ProjectContext } from '../schemas';
import { getEterxDataDir } from '../storage-paths';
import { getRuntimeScratchRoot } from '../workspace/path_resolver';
import { recordNativeLimit, recordNativeLimits, recordNativeUsage, refreshNativeUsageLimits, runWithNativeAccount, withNativeProfile } from './accounts';
import { formatVisibleWorkNote } from '../work-note';
import { nativeConversationPrompts, waitForNative } from './shared';
import { openNativeMcp, type NativeMcpTool } from './tools';
import { NativeProviderSetupError, NativeProviderTurnFailure, type NativeAttachment, type NativeAdapter, type NativeProfile, type NativeSteerPayload } from './types';
import { withCodexProfile, type CodexSession } from './codex';
import type { NativeProviderModel } from '../../native-provider-contract';

type Trace = (event: Record<string, unknown>) => void;
type Turn = Parameters<typeof runAntigravityTurn>[0];
type AgentContinuation = {
  prompt: string;
  attachments?: NativeAttachment[];
  onAccepted?: () => void;
};
type AgentSteer = NativeSteerPayload & { onApplied?: () => void };
type NativeAgentHooks = {
  codex?: CodexSession;
  hasPendingInput?: (context: ProjectContext) => boolean;
  registerWaitWake?: (context: ProjectContext, wake: () => void) => (() => void) | void;
  consumeStartupSteering?: (context: ProjectContext) => { prompt: string; attachments?: NativeAttachment[] } | undefined;
  registerSteerHandler?: (
    context: ProjectContext,
    emit: Trace,
    handler: (steer: AgentSteer) => Promise<'accepted' | 'declined'> | 'accepted' | 'declined',
  ) => (() => void) | void;
  registerInterruptHandler?: (
    context: ProjectContext,
    handler: () => Promise<void> | void,
  ) => (() => void) | void;
  onSteerStatus?: (context: ProjectContext, emit: Trace, id: string, status: 'completed' | 'declined' | 'cancelled') => void;
  onPhaseChange?: (context: ProjectContext, phase: 'running' | 'waiting_input', waitingReason?: string) => void;
  prepareTurn: (context: ProjectContext, trace: Trace) => {
    instruction: string;
    staticInstruction?: string;
    pinnedInstructions: PinnedChatInstructions;
    runtimeContext?: string;
    runtimeSections?: Record<string, string>;
    tools: (signal: AbortSignal) => NativeMcpTool[];
  };
  nextTurn: (context: ProjectContext, trace: Trace, pass: number, wake?: AbortSignal) => Promise<AgentContinuation | undefined>;
};
const TOOL_DIRECTIONS = {
  codex: 'Use the eterx MCP server for all actions, including questions, shell commands, file access, and delegation. Use tool search to find its tools by name. The private Codex directory is empty. Do not use built-in shell, patch or subagent tools.',
  cursor: 'Call EterX tools from the custom-user-tools group.',
  'grok-build': 'EterX tools have names like eterx__example. Find them with search_tool and call them with use_tool using the qualified tool_name and inline tool_input.',
  'claude-code': 'A tool named example in these instructions appears as mcp__eterx__example.',
};

export async function runWithSubscriptionAccount<T>(provider: NativeSessionProvider, model: string | undefined, run: () => Promise<T>): Promise<T> {
  await assertProviderAvailable(provider);
  return provider === 'antigravity' ? runWithAntigravityAccount(run, model) : runWithNativeAccount(provider, model, run);
}

export async function runSubscriptionTurn(provider: NativeSessionProvider | 'codex', turn: Turn, codex?: CodexSession) {
  const sourceSignal = codex
    ? AbortSignal.any([codex.signal, ...(turn.signal ? [turn.signal] : [])])
    : AbortSignal.any([...(turn.signal ? [turn.signal] : []), AbortSignal.timeout(15 * 60_000)]);
  const signal = await providerAvailabilitySignal(provider, sourceSignal) ?? sourceSignal;
  let observation: ReturnType<typeof beginPromptCacheDiagnostics>;
  const preparedTurn: Turn = { ...turn, signal, onPrepared(system, prompt, tools, accountId) {
    turn.onPrepared?.(system, prompt, tools, accountId);
    if (turn.auxiliary || !turn.chatId) return;
    // Native clients can insert additional prompts. Compare only the text and
    // tool definitions we supplied, without retaining text, credentials or files.
    observation = beginPromptCacheDiagnostics({
      provider, model: turn.model, endpoint: 'native', apiKey: accountId,
      scope: turn.agent ? getAgentConversationScope(turn.agent.context) : turn.chatId,
      request: { system, tools, thinking: turn.thinking,
        messages: [{ role: 'user', content: prompt.split('\n').map(text => ({ type: 'text', text })) }] },
    });
  } };
  const result = provider === 'antigravity'
    ? await runWithAntigravityAccount(() => runAntigravityTurn(preparedTurn), turn.model)
    : await runNativeTurn(provider, preparedTurn, signal, codex);
  if (observation?.report) observation.report.nativeSessionReused = result.nativeSessionReused;
  observation?.complete(result.usage);
  return { ...result, cacheDiagnostics: observation?.report };
}

async function isolatedWorkspace(directory: string, chatId?: string) {
  const cwd = await createNativeTurnWorkspace(directory, chatId);
  return { cwd, isolated: true, dispose: () => rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined) };
}

async function runNativeTurn(provider: Exclude<NativeSessionProvider, 'antigravity'> | 'codex', turn: Turn, sourceSignal: AbortSignal, codex?: CodexSession) {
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
  const run = async (adapter: Pick<NativeAdapter, 'run'>, account: NativeProfile, models: NativeProviderModel[]) => {
    const model = models.find(item => item.id === turn.model);
    if (!model) throw new Error('Select a model available to the active provider account.');
    if (turn.requireImageInput && !model.capabilities?.includes('image-input:true')) {
      throw new Error('The active subscription model cannot receive screenshots.');
    }
    signal.throwIfAborted();
    // EterX's tools retain the real workspace. Each live CLI owns a private directory.
    const directory = claudeCode ? path.join(getRuntimeScratchRoot({ chatId: turn.chatId }), provider)
      : path.join(getEterxDataDir(), 'native-providers', provider, 'turns');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let active: NativeConversation | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let closing = false;
    try {
      signal.throwIfAborted();
      let toolActivity = 0;
      let lastTextActivity: number | undefined;
      let previousToolCount = 0;
      let continuedWithoutProgress = false;
      let finalSegmentText = '';
      const completedTools = new Set<string>();
      const pendingTools = new Set<ReturnType<NativeMcpTool['execute']>>();
      let waitingForControls = 0;
      // A Codex session can span many model calls. Only time out an idle
      // model, never an active tool, approval or EterX question.
      const touchModel = () => {
        if (!codex || closing) return;
        if (waitingForControls || pendingTools.size || signal.aborted) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
          return;
        }
        if (idleTimer) {
          idleTimer.refresh();
          return;
        }
        idleTimer = setTimeout(() => controller.abort(new NativeProviderTurnFailure(
          'Codex stopped responding. Check your connection and try again.',
        )), 15 * 60_000);
        idleTimer.unref();
      };
      touchModel();
      const hasPendingInput = () => Boolean(context?.askUserInbox?.hasWork || turn.agent?.hasPendingInput?.());
      const tools = (turn.agent?.tools?.(signal) ?? []).map(({ execute, ...tool }) => ({
        ...tool,
        async execute(args: unknown) {
          signal.throwIfAborted();
          if (codex && !codex.toolsActive) throw new NativeProviderSetupError('There is no active Codex turn.');
          acceptPrompt();
          finalSegmentText = '';
          toolActivity++;
          turn.onToolActivity?.();
          const key = createHash('sha256').update(tool.name).update('\0').update(JSON.stringify(args) ?? '').digest('hex');
          const pending = execute(args);
          pendingTools.add(pending);
          touchModel();
          try {
            const result = await pending;
            if (typeof result === 'string' || !result.isError) completedTools.add(key);
            return result;
          } finally {
            toolActivity++;
            pendingTools.delete(pending);
            touchModel();
          }
        },
      }));
      const systemPrompt = [turn.instruction, tools.length
        ? 'Use the EterX tools to work in the selected workspace. The provider working directory is internal. ' + TOOL_DIRECTIONS[provider]
        : 'Use the conversation and supplied attachments to answer.',
      ].filter(Boolean).join('\n\n');
      const conversation = active = beginNativeConversation(provider, account.id, turn, signal, tools, {
        systemPrompt, directory, profile: account.directory, config: account.claudeConfigDir, binary: account.binaryPath,
        method: account.method, model, planMode: context && planModeForContext(context),
        connection: codex?.plan.connectionId, codexModel: codex?.plan.model,
      });
      const { session } = conversation;
      const cwd = claudeCode ? directory : (session.workspace ??= await isolatedWorkspace(directory, turn.chatId)).cwd;
      const mcp = provider === 'cursor' ? undefined : await openNativeMcp(tools, signal, undefined, conversation);
      const { fullPrompt, prompt } = nativeConversationPrompts(turn, conversation);
      turn.onPrepared?.(systemPrompt, fullPrompt, mcp?.declarations ?? tools.map(({ name, description, inputSchema }) =>
        ({ name, description, inputSchema })), account.id);
      const { response, usageId } = await meterModelResponse(provider, model.id, () => adapter.run(account, {
        model, cwd, signal, context, tools, mcp, files: turn.attachments ?? [], prompt, systemPrompt, thinking: turn.thinking,
        staticInstruction: turn.staticInstruction, conversation, fullPrompt,
        beforeModelRequest: codex && (async requestSignal => {
          waitingForControls++;
          touchModel();
          try {
            await codex.beforeModelRequest?.(requestSignal);
            requestSignal.throwIfAborted();
            if (!codex.toolsActive) throw new NativeProviderSetupError('There is no active Codex turn.');
          } finally {
            waitingForControls--;
            touchModel();
          }
        }),
        onPromptAccepted: turn.onPromptAccepted && acceptPrompt,
        registerSteerHandler: handler => turn.registerSteerHandler?.(payload => {
          conversation.invalidate();
          return handler(payload);
        }),
        registerInterruptHandler: handler => turn.registerInterruptHandler?.(() => {
          conversation.invalidate();
          return handler();
        }),
        onSteerStatus: turn.onSteerStatus,
        onTrace: turn.agent?.trace,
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
        onToolActivity() {
          touchModel();
          finalSegmentText = '';
          toolActivity++;
          turn.onToolActivity?.();
        },
        onText(text) {
          if (!text || signal.aborted) return;
          touchModel();
          acceptPrompt();
          finalSegmentText += text;
          if (text.trim()) lastTextActivity = toolActivity;
          turn.onText?.(text);
        },
        onThought(text) {
          if (!text || signal.aborted) return;
          touchModel();
          acceptPrompt();
          turn.onThought?.(text);
        },
        onLimit: limit => { if (provider !== 'codex' && !signal.aborted) recordNativeLimit(provider, account.id, limit); },
        onLimits: limits => { if (provider !== 'codex' && !signal.aborted) recordNativeLimits(provider, account.id, limits); },
        onContext(usedTokens, contextWindow, nativeCacheUsage, nativeCacheScope = 'request') {
          touchModel();
          if (usedTokens === undefined || !Number.isSafeInteger(usedTokens) || usedTokens < 0 || signal.aborted) return;
          turn.onContextUsage?.({ type: 'context_usage', provider, model: model.id, usedTokens,
            ...(contextWindow && Number.isSafeInteger(contextWindow) && contextWindow > 0
              ? { contextWindow, modelContextWindow: contextWindow } : {}),
            nativeContextMeasured: true, nativeCacheUsage, nativeCacheScope, nativeSessionReused: conversation.reused,
            providerCalibrationApplied: true, timestamp: Date.now() });
        },
      }), result => ({ usage: result.usage }), signal);
      // Electron already attributes each Codex response to the actual account,
      // including when an approved handoff happened after this turn began.
      if (provider !== 'codex' && account.method === 'browser') observeSubscriptionAccountUse(provider, account.id);
      signal.throwIfAborted();
      if (provider !== 'codex') recordNativeUsage(provider, account.id, model.id, response.usage, response.limits, !turn.auxiliary);
      const text = (toolActivity > 0 ? finalSegmentText : (response.text || finalSegmentText)).trim();
      if (!text && !hasPendingInput()) {
        throw new NativeProviderTurnFailure('The provider completed the turn without a text response.');
      }
      acceptPrompt();
      if (!hasPendingInput() && !pendingTools.size) conversation.complete(text);
      return { text, usage: response.usage ? { ...response.usage, eterxUsageId: usageId } : undefined,
        nativeSessionReused: conversation.reused };
    } finally {
      closing = true;
      clearTimeout(idleTimer);
      try { await active?.release(); }
      finally { controller.abort(); }
    }
  };
  if (provider === 'codex') {
    if (!codex) throw new NativeProviderSetupError('Codex requires an active ChatGPT connection.');
    return withCodexProfile(codex, run);
  }
  return withNativeProfile(provider, turn.model, run);
}

const WORK_BOUNDARY_TRACE_TYPES = new Set([
  'tool_call',
  'command',
  'exploration',
  'file_edit',
  'browser',
  'communication',
  'task_plan',
  'ask_user',
  'context_compaction',
  'sub_agent_spawn',
  'progress',
]);

const TERMINAL_TRACE_STATUSES = new Set([
  'completed',
  'complete',
  'done',
  'success',
  'failed',
  'error',
  'stopped',
  'cancelled',
  'canceled',
]);

function shouldPromoteProvisionalAnswerForTraceEvent(event: Record<string, unknown>): boolean {
  const type = typeof event.type === 'string' ? event.type.trim().toLowerCase() : '';
  if (!WORK_BOUNDARY_TRACE_TYPES.has(type)) return false;
  if (type !== 'sub_agent_spawn' && (event.subAgent || event.subAgentId || event.subAgentChatId)) {
    return false;
  }
  const status = typeof event.status === 'string' ? event.status.trim().toLowerCase() : '';
  return !status || !TERMINAL_TRACE_STATUSES.has(status);
}

/**
 * Tracks provisional narration across provider tool phases so pre-tool commentary
 * transitions into work notes while only the post-tool answer remains final.
 */
export function createNativeTraceSession(baseId: string, emit: Trace) {
  let id = baseId;
  let thought = '';
  let partial = '';
  let thoughtStart = 0;
  let answerStart = 0;
  let sequence = 0;
  let answerSegment = 0;
  let noteSequence = 0;

  const currentAnswerId = () => (answerSegment ? `${id}:s${answerSegment}` : id);

  const closeThought = (closed: boolean) => {
    if (!thought) return;
    const now = Date.now();
    emit({
      type: 'thought_stream',
      thoughtId: `${id}:thought:${sequence}`,
      text: thought,
      uiOnly: true,
      isDelta: false,
      streamState: closed ? 'closed' : 'open',
      isStreaming: !closed,
      isLiveTyping: !closed,
      startTime: thoughtStart,
      timestamp: now,
      ...(closed && { final: true, endTime: now }),
    });
    if (closed) {
      thought = '';
      thoughtStart = 0;
      sequence++;
    }
  };

  const promoteAnswerToWorkNote = () => {
    closeThought(true);
    if (!answerStart && !partial) return;
    const now = Date.now();
    const activeAnswerId = currentAnswerId();
    const noteText = partial ? formatVisibleWorkNote(partial) : '';
    if (noteText) {
      const noteId = `${baseId}:work:${noteSequence++}`;
      emit({
        type: 'answer_cancel',
        answerId: activeAnswerId,
        replacementNoteId: noteId,
        replacementText: noteText,
        timestamp: now,
      });
      emit({
        type: 'work_note',
        noteId,
        text: noteText,
        isDelta: false,
        isStreaming: false,
        isLiveTyping: false,
        streamState: 'closed',
        status: 'completed',
        startTime: answerStart || now,
        endTime: now,
        timestamp: now,
      });
    } else {
      emit({ type: 'answer_cancel', answerId: activeAnswerId, timestamp: now });
    }
    partial = '';
    answerStart = 0;
    answerSegment++;
  };

  const cancelActiveAnswer = () => {
    closeThought(true);
    if (!answerStart && !partial) return;
    emit({ type: 'answer_cancel', answerId: currentAnswerId(), timestamp: Date.now() });
    partial = '';
    answerStart = 0;
    answerSegment++;
  };

  return {
    beginPass(pass: number) {
      id = pass ? `${baseId}:${pass}` : baseId;
      answerSegment = 0;
      partial = '';
      answerStart = 0;
      thought = '';
      thoughtStart = 0;
      sequence = 0;
    },
    onText(delta: string) {
      closeThought(true);
      if (!answerStart) answerStart = Date.now();
      partial += delta;
      emit({
        type: 'answer',
        answerId: currentAnswerId(),
        text: delta,
        isDelta: true,
        isStreaming: true,
        isLiveTyping: true,
        streamState: 'open',
        startTime: answerStart,
        timestamp: Date.now(),
      });
    },
    onThought(delta: string) {
      if (!thoughtStart) thoughtStart = Date.now();
      thought += delta;
      closeThought(false);
    },
    onToolActivity: promoteAnswerToWorkNote,
    promoteAnswerToWorkNote,
    cancelActiveAnswer,
    traceEvent(event: Record<string, unknown>) {
      closeThought(true);
      if (shouldPromoteProvisionalAnswerForTraceEvent(event)) {
        promoteAnswerToWorkNote();
      }
      emit(event);
    },
    flushThought() {
      closeThought(true);
    },
    finalizeAnswer(finalText: string) {
      closeThought(true);
      const now = Date.now();
      const text = partial ? (finalText || partial.trim()) : finalText;
      emit({
        type: 'answer',
        answerId: currentAnswerId(),
        text,
        isDelta: false,
        isStreaming: false,
        streamState: 'closed',
        final: true,
        startTime: answerStart || now,
        endTime: now,
      });
      return text;
    },
    handleFailure(error: unknown) {
      closeThought(true);
      if ((error instanceof NativeProviderTurnFailure || error instanceof NativeProviderSetupError) && (answerStart || partial)) {
        emit({ type: 'answer_cancel', answerId: currentAnswerId(), timestamp: Date.now() });
      } else if (partial) {
        const now = Date.now();
        emit({
          type: 'answer',
          answerId: currentAnswerId(),
          text: partial,
          isDelta: false,
          isStreaming: false,
          streamState: 'closed',
          startTime: answerStart || now,
          endTime: now,
        });
      }
    },
  };
}

export async function runNativeProviderAgent(
  provider: NativeSessionProvider | 'codex',
  context: ProjectContext & { abortSignal?: AbortSignal; selectedThinkingLevel?: MainAgentThinkingLevel },
  model: string, prompt: string, history: any[], files: NativeAttachment[], onTrace: Trace | undefined,
  hooks: NativeAgentHooks,
) {
  const trace: Record<string, unknown>[] = [];
  const emit: Trace = event => { trace.push(event); onTrace?.(event); };
  const baseId = [provider, context.subAgentTurnId || context.turnId || context.projectId, Date.now()].join(':');
  const messages = history.flatMap(message => {
    const text = typeof message?.content === 'string' ? message.content
      : (Array.isArray(message?.parts) ? message.parts : []).map((part: any) => part?.text || '').join('\n');
    return text ? [{ role: message.role === 'user' ? 'user' : 'assistant', text }] : [];
  });
  const session = createNativeTraceSession(baseId, emit);
  try {
    const runtime = context as typeof context & { _onTrace?: Trace };
    const agentContext = { ...runtime, _onTrace: runtime._onTrace ?? emit };
    let request: AgentContinuation = { prompt, attachments: files };
    // Fold steers parked before session start straight into the opening prompt (T3 joinWaitingSteers).
    // Codex acknowledges each startup correction through its userMessage
    // event. Keep it in the registry while the CLI and tools initialize.
    const startupSteer = hooks.codex ? undefined : hooks.consumeStartupSteering?.(agentContext);
    if (startupSteer?.prompt) {
      request = {
        prompt: [request.prompt, startupSteer.prompt].filter(Boolean).join('\n\n'),
        attachments: startupSteer.attachments?.length
          ? [...request.attachments ?? [], ...startupSteer.attachments]
          : request.attachments,
      };
    }
    let hasEterxPlan = false;
    for (let pass = 0; ; pass++) {
      session.beginPass(pass);
      const awaitingReply = new Set<string>();
      const interruptQuestions = () => {
        for (const key of awaitingReply) interruptWaitingQuestion(key, agentContext.ownerChatId || agentContext.projectId);
      };
      const agentTrace: Trace = event => {
        // Once the EterX tracker owns a plan, keep its step IDs and lifecycle.
        if (hooks.codex && event.type === 'task_plan' && !event.subAgent && !event.subAgentId) {
          if (String(event.planId ?? '').startsWith('codex-')) {
            if (hasEterxPlan) return;
          } else hasEterxPlan = true;
        }
        if (hooks.codex && event.type === 'ask_user' && event.behavior === 'wait' &&
            typeof event.responseKey === 'string' && !event.subAgent && !event.subAgentId) {
          if (event.questionStatus === 'pending') {
            awaitingReply.add(event.responseKey);
            hooks.onPhaseChange?.(agentContext, 'waiting_input', 'Waiting for your answer');
          } else if (awaitingReply.delete(event.responseKey) && !awaitingReply.size) {
            hooks.onPhaseChange?.(agentContext, 'running');
          }
        }
        session.traceEvent(event);
      };
      const sent = new Map<string, AgentSteer>();
      const applied: NativeSteerPayload[] = [];
      const prepared = hooks.prepareTurn(agentContext, agentTrace);
      const contextRequestId = `context-request-${Date.now()}-${randomUUID()}`;
      const cacheMode = resolveProviderPromptCacheMode(provider, process.env.ETERX_DISABLE_CONTEXT_CACHE !== '1');
      const window = rebaseContextCompactionWindow((agentContext as any).contextCompaction, provider, model);
      const common = {
        provider, model, contextRequestId, cacheMode,
        instructionTokens: prepared.pinnedInstructions.tokens,
        instructionRevision: prepared.pinnedInstructions.revision,
      };
      let breakdown: ReturnType<typeof buildContextUsageBreakdown> | undefined;
      const result = await runSubscriptionTurn(provider, {
        chatId: context.ownerChatId || context.projectId, model, prompt: request.prompt,
        instruction: withPinnedChatInstructions(prepared.instruction, prepared.pinnedInstructions),
        staticInstruction: prepared.staticInstruction,
        registerSteerHandler: handler => hooks.registerSteerHandler?.(agentContext, agentTrace, async steer => {
          if (hooks.codex) sent.set(steer.id, steer);
          const outcome = await handler(steer);
          if (hooks.codex && outcome === 'accepted' && sent.has(steer.id) && steer.direct !== false) interruptQuestions();
          return outcome;
        }),
        registerInterruptHandler: handler => hooks.registerInterruptHandler?.(agentContext, handler),
        onSteerStatus: (id, status) => {
          const steer = sent.get(id);
          sent.delete(id);
          hooks.onSteerStatus?.(agentContext, agentTrace, id, status);
          if (steer && status === 'completed') {
            applied.push(steer);
            steer.onApplied?.();
            if (steer.direct !== false) interruptQuestions();
          }
        },
        runtimeContext: prepared.runtimeContext, runtimeSections: prepared.runtimeSections, onPromptAccepted: request.onAccepted,
        history: messages, attachments: request.attachments, thinking: context.selectedThinkingLevel, signal: context.abortSignal,
        agent: {
          context: agentContext, trace: agentTrace,
          tools: signal => canonicalizeToolDeclarations(prepared.tools(signal)),
          hasPendingInput: () => hooks.hasPendingInput?.(agentContext) ?? false,
        },
        onPrepared(systemInstruction, prompt, tools) {
          // Estimate only the declarations actually exposed to this session.
          // A provider can add its own rules, tools and attachment tokens.
          breakdown = buildContextUsageBreakdown({ systemInstruction, tools, contents: [{ role: 'user', content: prompt }] });
          const pinSource = systemInstruction ? 'systemPrompt' : 'conversation';
          breakdown[pinSource] = Math.max(0, breakdown[pinSource] - common.instructionTokens);
          breakdown.instructions = common.instructionTokens;
          const usedTokens = sumContextUsageBreakdown(breakdown);
          emit({ type: 'context_usage', ...common, usedTokens, localEstimatedTokens: usedTokens,
            modelContextWindow: window.activeModelContextWindow, contextWindow: window.activeContextWindow,
            breakdown, breakdownVersion: 3, nativeContextEstimate: true, providerCalibrationApplied: false, timestamp: Date.now() });
        },
        onContextUsage: sample => {
          const maximum = Number(sample.modelContextWindow) || window.activeModelContextWindow;
          emit({ ...sample, ...common, breakdown, breakdownVersion: 3, modelContextWindow: maximum,
            nativeWindowMeasured: !!sample.modelContextWindow,
            contextWindow: window.activeContextWindowUsesModelMaximum ? maximum : Math.min(maximum, window.activeContextWindow) });
        },
        onToolActivity: session.onToolActivity,
        onText: session.onText,
        onThought: session.onThought,
      }, hooks.codex);
      session.flushThought();
      if (result.usage) emit({ type: 'model_usage', usageId: result.usage.eterxUsageId, source: 'provider', ...common,
        usageScope: 'turn', cacheDiagnostics: result.cacheDiagnostics,
        ...normalizeProviderCacheUsage(provider, result.usage), timestamp: Date.now() });
      let next: AgentContinuation | undefined;
      for (;;) {
        const wake = hooks.codex ? new AbortController() : undefined;
        const unregister = wake && hooks.registerWaitWake?.(agentContext, () => wake.abort());
        const queuedOnEntry = wake?.signal.aborted;
        const waitSignal = wake && hooks.codex && AbortSignal.any([wake.signal, hooks.codex.signal]);
        try {
          if (context.askUserInbox?.hasWork && !waitSignal?.aborted) {
            session.promoteAnswerToWorkNote();
            hooks.onPhaseChange?.(agentContext, 'waiting_input', 'Waiting for your answer');
            const replies = await context.askUserInbox.waitForReply(waitSignal);
            hooks.onPhaseChange?.(agentContext, 'running');
            context.abortSignal?.throwIfAborted();
            if (replies) next = { prompt: replies };
          }
          next ??= await hooks.nextTurn(agentContext, agentTrace, pass, waitSignal);
          context.abortSignal?.throwIfAborted();
          // A removed steer can wake the wait without leaving a prompt.
          // Rejoin any outstanding work before finalizing in that case.
          if (next || queuedOnEntry || !wake?.signal.aborted) break;
        } finally { unregister?.(); }
      }
      if (next) {
        session.cancelActiveAnswer();
        messages.push({ role: 'user', text: request.prompt });
        // A steer invalidates session reuse. Carry only confirmed corrections
        // into the next transcript. Unread input belongs to the next prompt.
        for (const steer of applied) messages.push({ role: 'user', text: steer.text });
        if (result.text) messages.push({ role: 'assistant', text: result.text });
        const attachments = hooks.codex
          ? [...new Map([...(request.attachments ?? []), ...applied.flatMap(steer => steer.attachments ?? []),
              ...(next.attachments ?? [])].map(file => [file.path || file, file] as const)).values()]
          : next.attachments?.length ? next.attachments : request.attachments;
        request = { ...next, attachments };
        continue;
      }
      const finalizedText = session.finalizeAnswer(result.text);
      return { text: finalizedText, trace };
    }
  } catch (error) {
    session.handleFailure(error);
    if (context.abortSignal?.aborted) throw new Error('CANCELLED_BY_USER');
    throw error;
  }
}
