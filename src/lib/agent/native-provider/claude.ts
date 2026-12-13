import type { ModelInfo, Options, Query, SDKAssistantMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { normalizeClaudeRateWindows, probeClaudeOAuthUsageLimits } from '../../usage/claude-limits';
import { providerEnvironment, requireProviderCli, runProviderCli } from './cli';
import { addNativeTokenCounts, CONTINUE_NATIVE_TASK, effortOptions, isInlineImage, isInlineText, readNativeAttachment, resolveNativeThinkingValue, sanitizedCounts, waitForNative } from './shared';
import { NativeProviderAuthError, NativeProviderTurnFailure, type NativeAdapter, type NativeProfile } from './types';
import type { NativeUsageWindow } from '../../native-provider-contract';

const sdk = () => require('@anthropic-ai/claude-agent-sdk') as typeof import('@anthropic-ai/claude-agent-sdk');
const LABELS: Record<string, string> = {
  five_hour: 'Five hours', seven_day: 'Weekly', seven_day_opus: 'Weekly Opus',
  seven_day_sonnet: 'Weekly Sonnet', seven_day_oauth_apps: 'Weekly connected apps',
  seven_day_overage_included: 'Included overage', overage: 'Extra usage',
};

function cli(profile: NativeProfile, args: string[], signal: AbortSignal) {
  return runProviderCli(requireProviderCli('claude', profile.binaryPath), args, {
    cwd: profile.directory, env: providerEnvironment('claude', profile), signal,
  });
}

function opts(profile: NativeProfile, cwd: string, abortController: AbortController): Options {
  return {
    cwd, abortController, env: { ...providerEnvironment('claude', profile), CLAUDE_AGENT_SDK_CLIENT_APP: 'eterx' },
    pathToClaudeCodeExecutable: requireProviderCli('claude', profile.binaryPath),
    settingSources: [], skills: [], strictMcpConfig: true, persistSession: false, permissionMode: 'default', tools: [],
  };
}

function claudeModel(model: ModelInfo) {
  const id = model.resolvedModel || model.value;
  return { id, label: model.displayName, capabilities: ['image-input:true', 'embedded-context:true'],
    thinking: effortOptions('claude-code', id, model.supportedEffortLevels || []) };
}

function rateWindows(windows: Record<string, any>): NativeUsageWindow[] {
  const normalized = normalizeClaudeRateWindows(windows);
  if (normalized.length > 0) return normalized;
  return Object.entries(windows).flatMap(([key, row]) => {
    if (typeof row?.utilization !== 'number' || !Number.isFinite(row.utilization) || !Object.hasOwn(LABELS, key)) return [];
    const reset = typeof row.resets_at === 'string' ? Date.parse(row.resets_at) : NaN;
    return [{
      id: key,
      kind: key === 'five_hour' ? 'session' as const : key.startsWith('seven_day') ? 'weekly' as const : 'monthly' as const,
      label: LABELS[key],
      usedPercent: Math.max(0, Math.min(100, row.utilization)),
      resetsAt: Number.isFinite(reset) ? reset : null,
      windowDurationMins: key === 'five_hour' ? 5 * 60 : key.startsWith('seven_day') ? 7 * 24 * 60 : null,
    }];
  });
}

async function inspect(profile: NativeProfile, signal: AbortSignal) {
  const status = await cli(profile, ['auth', 'status'], signal);
  signal.throwIfAborted();
  if (status.code !== 0) throw new NativeProviderAuthError(profile.claudeConfigDir !== undefined
    ? 'Run claude auth login in your terminal, then connect that sign-in in EterX.'
    : 'Sign in using Claude Code in Subscription settings.');
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  const q = sdk().query({
    prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
      // Initializing the CLI can discover models without sending a model request.
      await new Promise<void>(resolve => {
        if (controller.signal.aborted) resolve();
        else controller.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    })(),
    options: opts(profile, profile.directory, controller),
  });
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    const models = (await q.supportedModels()).filter(model => model.value !== 'default').map(claudeModel);
    const readLimits = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?.({ skipBehaviors: true });
    let limits: NativeUsageWindow[] | undefined;
    if (readLimits) {
      // Plan limits are optional and must not block model discovery on an older CLI.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([readLimits.catch(() => undefined),
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 3500); })]);
        if (result?.rate_limits_available && result.rate_limits) limits = rateWindows(result.rate_limits);
      } finally { clearTimeout(timer); }
    }
    if (!limits?.length) {
      const configDir = profile.claudeConfigDir === undefined ? profile.directory : profile.claudeConfigDir;
      limits = await probeClaudeOAuthUsageLimits(configDir, signal);
    }
    return { models, limits };
  } finally {
    signal.removeEventListener('abort', abort);
    controller.abort();
    q.close();
  }
}

export const claudeCodeAdapter: NativeAdapter = {
  async signIn(profile, { signal }) {
    // Let the installed, unmodified Claude Code CLI handle the browser, callbacks,
    // native credential storage, and any enterprise authentication policy.
    const { code } = await cli(profile, ['auth', 'login'], signal);
    signal.throwIfAborted();
    if (code !== 0) throw new Error('Claude Code sign-in did not complete.');
    return inspect(profile, signal);
  },
  inspect,
  async signOut(profile, signal) {
    const { code } = await cli(profile, ['auth', 'logout'], signal);
    if (code !== 0) throw new Error('Claude Code could not sign out of this account.');
  },
  isAuthError: error => error instanceof NativeProviderAuthError,
  async run(profile, turn) {
    type UserMessage = Extract<SDKUserMessage['message'], { role: 'user' }>;
    const blocks: Exclude<UserMessage['content'], string> = [{ type: 'text', text: turn.prompt }];
    for (const file of turn.files) {
      const { name, mimeType, bytes } = await readNativeAttachment(file);
      if (isInlineImage(mimeType)) {
        blocks.push({ type: 'image', source: { type: 'base64',
          media_type: mimeType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp', data: bytes.toString('base64') } });
      } else if (mimeType === 'application/pdf') {
        blocks.push({ type: 'document', source: { type: 'base64', media_type: mimeType, data: bytes.toString('base64') }, title: name });
      } else if (isInlineText(mimeType)) {
        blocks.push({ type: 'text', text: 'Attachment ' + name + '\n' + bytes.toString('utf8') });
      } else if (turn.context && file.path) {
        blocks.push({ type: 'text', text: 'Attached file: ' + JSON.stringify(file.path) });
      } else throw new Error('Claude Code cannot open ' + name + ' in this chat.');
    }
    const controller = new AbortController();
    const abort = () => controller.abort(turn.signal.reason);
    const mcp = turn.mcp;
    const allowedTools = mcp?.toolNames.map(name => 'mcp__eterx__' + name) ?? [];
    const effort = resolveNativeThinkingValue('claude-code', turn.model, turn.thinking);
    turn.signal.addEventListener('abort', abort, { once: true });
    if (turn.signal.aborted) abort();
    const limits = new Map<string, NativeUsageWindow>();
    let onPromptAccepted = turn.onPromptAccepted;
    const acceptPrompt = () => { onPromptAccepted?.(); onPromptAccepted = undefined; };
    let answer = '';
    let totalTextChars = 0;
    let hasDeltas = false;
    let latestContext = 0;
    let assistantError: SDKAssistantMessage['error'];
    let usage: ReturnType<typeof sanitizedCounts>;
    let sessionId = '';
    let textBeforePrompt = 0;
    let query: Query | undefined;
    let deliver!: (message: SDKUserMessage | undefined) => void;
    const waitForInput = () => new Promise<SDKUserMessage | undefined>(resolve => { deliver = resolve; });
    let input = waitForInput();
    const sendPrompt = (content: UserMessage['content']) => {
      textBeforePrompt = totalTextChars;
      deliver({ type: 'user', session_id: sessionId, parent_tool_use_id: null, message: { role: 'user', content } });
    };
    const appendText = (text: string) => {
      totalTextChars += text.length;
      answer += text;
      turn.onText(text);
    };
    try {
      turn.signal.throwIfAborted();
      query = sdk().query({
        prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
          // Keep stdin open between prompts so continuations retain tool results.
          for (;;) {
            const message = await input;
            if (!message) return;
            input = waitForInput();
            yield message;
          }
        })(),
        options: {
          ...opts(profile, turn.cwd, controller), model: turn.model.id, includePartialMessages: true,
          systemPrompt: turn.systemPrompt, verbatimPrompts: true, allowedTools,
          ...(['low', 'medium', 'high', 'xhigh', 'max'].includes(effort || '') && { effort: effort as Options['effort'] }),
          async canUseTool(name, args, { signal }) {
            return !signal.aborted && !turn.signal.aborted && allowedTools.includes(name)
              ? { behavior: 'allow', updatedInput: args }
              : { behavior: 'deny', message: 'This tool is not available in EterX.' };
          },
        },
      });
      if (mcp) {
        const setupSignal = AbortSignal.any([turn.signal, AbortSignal.timeout(90_000)]);
        await waitForNative(query.initializationResult(), setupSignal);
        // Register over the SDK control stream before sending the first prompt.
        const registered = await waitForNative(query.setMcpServers({
          eterx: {
            type: 'http', url: mcp.url, headers: { Authorization: mcp.authorization },
            timeout: 15 * 60_000, alwaysLoad: true,
          },
        }), setupSignal).catch(() => {
          turn.signal.throwIfAborted();
          throw new NativeProviderTurnFailure('Claude Code could not connect to the EterX tools for this turn.');
        });
        if (registered.errors?.eterx) {
          throw new NativeProviderTurnFailure('Claude Code could not connect to the EterX tools for this turn.');
        }
      }
      sendPrompt(blocks);
      let lastRejectedLimit: { rateLimitType: string; resetAt?: number } | undefined;
      for await (const event of query) {
        turn.signal.throwIfAborted();
        if (event.type === 'system' && event.subtype === 'init' && mcp) {
          const status = event.mcp_servers?.find(server => server.name === 'eterx')?.status;
          if (status && ['failed', 'disabled', 'needs-auth'].includes(status)) {
            throw new NativeProviderTurnFailure('Claude Code could not connect to the EterX tools for this turn.');
          }
        } else if (event.type === 'stream_event' && event.parent_tool_use_id == null && event.event.type === 'content_block_delta') {
          acceptPrompt();
          const delta = event.event.delta;
          if (delta.type === 'text_delta') {
            hasDeltas = true;
            appendText(delta.text);
          } else if (delta.type === 'thinking_delta') turn.onThought?.(delta.thinking);
        } else if (event.type === 'assistant' && event.parent_tool_use_id == null) {
          if (event.error) {
            assistantError = event.error;
            continue;
          }
          acceptPrompt();
          const usage = event.message.usage;
          if (usage) {
            latestContext = (usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) +
              (usage.cache_read_input_tokens ?? 0) + usage.output_tokens) || latestContext;
          }
          for (const block of event.message.content) {
            if (block.type === 'tool_use') {
              answer = '';
              turn.onToolActivity();
            }
            if (block.type !== 'text') continue;
            if (!hasDeltas) appendText(block.text);
            hasDeltas = false;
          }
        } else if (event.type === 'rate_limit_event') {
          const rate = event.rate_limit_info;
          const resetAt = typeof rate.resetsAt === 'number' && Number.isFinite(rate.resetsAt) && rate.resetsAt > 0
            ? (rate.resetsAt < 1e12 ? rate.resetsAt * 1000 : rate.resetsAt) : undefined;
          if (rate.status === 'rejected') {
            const limitCode = rate.rateLimitType || 'rate_limit';
            lastRejectedLimit = { rateLimitType: limitCode, resetAt };
            turn.onLimit?.({ kind: Object.hasOwn(LABELS, limitCode) ? 'plan' : 'request', code: limitCode, retryAt: resetAt });
          }
          if (rate.rateLimitType && Object.hasOwn(LABELS, rate.rateLimitType) && typeof rate.utilization === 'number' && Number.isFinite(rate.utilization)) {
            limits.set(rate.rateLimitType, {
              id: rate.rateLimitType,
              kind: rate.rateLimitType === 'five_hour' ? 'session' : rate.rateLimitType.startsWith('seven_day') ? 'weekly' : 'monthly',
              label: LABELS[rate.rateLimitType],
              usedPercent: Math.min(100, Math.max(0, rate.utilization * 100)),
              resetsAt: resetAt ?? null,
              windowDurationMins: rate.rateLimitType === 'five_hour' ? 5 * 60 : rate.rateLimitType.startsWith('seven_day') ? 7 * 24 * 60 : null,
            });
          }
        } else if (event.type === 'result') {
          if (assistantError === 'authentication_failed' || ('api_error_status' in event && event.api_error_status === 401)) {
            throw new NativeProviderAuthError('Sign in to Claude Code again.');
          }
          const stoppedEarly = event.subtype === 'error_max_turns' ||
            (event.stop_reason === 'max_tokens' && (!event.is_error || assistantError === 'max_output_tokens')) ||
            (event.subtype === 'success' && !event.is_error && event.stop_reason === 'tool_use');
          if (!stoppedEarly && (event.is_error || event.subtype !== 'success' || event.stop_reason === 'refusal')) {
            const isApiRateLimit = assistantError === 'rate_limit' || ('api_error_status' in event && event.api_error_status === 429);
            if (lastRejectedLimit || isApiRateLimit) {
              const limitCode = lastRejectedLimit?.rateLimitType || 'rate_limit';
              const isPlanLimit = Boolean(lastRejectedLimit && Object.hasOwn(LABELS, limitCode));
              if (!lastRejectedLimit && isApiRateLimit) {
                turn.onLimit?.({ kind: 'request', code: 'rate_limit' });
              }
              throw new NativeProviderTurnFailure(
                'Claude Code could not complete the turn. Check the account or its plan limits and try again.',
                {
                  class: isPlanLimit ? 'usage_limit' : 'rate_limit',
                  code: limitCode,
                  provider: 'claude-code',
                  accountId: profile.id,
                  resetAt: lastRejectedLimit?.resetAt ?? null,
                },
              );
            }
            throw new NativeProviderTurnFailure('Claude Code could not complete the turn. Check the account or its plan limits and try again.');
          }
          acceptPrompt();
          if (!stoppedEarly && event.subtype === 'success' && totalTextChars === textBeforePrompt && event.result) {
            appendText(event.result);
          }
          const modelUsage = event.modelUsage ?? {};
          const totals = Object.values(modelUsage);
          const input = totals.reduce((sum, row) => sum + row.inputTokens + row.cacheReadInputTokens + row.cacheCreationInputTokens, 0);
          const contextWindow = modelUsage[turn.model.id]?.contextWindow || totals.at(-1)?.contextWindow;
          if (contextWindow && latestContext) turn.onContext?.(latestContext, contextWindow);
          // modelUsage is cumulative for a streaming query. The older fallback is per prompt.
          usage = totals.length ? sanitizedCounts({
            prompt_tokens: input, completion_tokens: totals.reduce((sum, row) => sum + row.outputTokens, 0),
            cached_tokens: totals.reduce((sum, row) => sum + row.cacheReadInputTokens, 0),
            cache_write_tokens: totals.reduce((sum, row) => sum + row.cacheCreationInputTokens, 0),
            ...(totals.some(row => row.thinkingTokens !== undefined) && { reasoning_tokens: totals.reduce((sum, row) => sum + (row.thinkingTokens || 0), 0) }),
          }) : addNativeTokenCounts(usage, sanitizedCounts({
            prompt_tokens: event.usage.input_tokens + (event.usage.cache_creation_input_tokens || 0) + (event.usage.cache_read_input_tokens || 0),
            completion_tokens: event.usage.output_tokens,
            cached_tokens: event.usage.cache_read_input_tokens, cache_write_tokens: event.usage.cache_creation_input_tokens,
          }));
          if (!await turn.continueIfIncomplete(stoppedEarly)) {
            return { text: answer, usage, limits: limits.size ? [...limits.values()] : undefined };
          }
          hasDeltas = false;
          assistantError = undefined;
          sessionId = event.session_id;
          sendPrompt(CONTINUE_NATIVE_TASK);
        }
      }
      turn.signal.throwIfAborted();
      throw new NativeProviderTurnFailure('Claude Code stopped before producing a result.');
    } finally {
      turn.signal.removeEventListener('abort', abort);
      deliver(undefined);
      controller.abort();
      query?.close();
    }
  },
};
