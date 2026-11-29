import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { AntigravityAcpClient, AntigravityRpcError } from '../antigravity/acp';
import { configOptions, sessionModels } from '../antigravity/session-config';
import { cliVersion, providerEnvironment, requireProviderCli, runProviderCli } from './cli';
import { effortOptions, isInlineImage, isInlineText, readNativeAttachment, sanitizedCounts, trustedLoginUrl } from './shared';
import { NativeProviderAuthError, NativeProviderSetupError, NativeProviderTurnFailure, type NativeAdapter, type NativeProfile, type NativeTurn } from './types';
import { acpNativeMcp } from './tools';

const isAuthError = (error: unknown) => error instanceof AntigravityRpcError &&
  (error.code === -32000 || /not authenticated|auth.*requir|sign in|log in/i.test(error.message));
const CANCELLED = { outcome: { outcome: 'cancelled' } };
const ETERX_PROFILE = {
  name: 'eterx',
  description: 'EterX conversation runtime',
  // Keep Grok's tool lookup and dispatch helpers for the supplied session tools.
  tools: ['search_tool', 'use_tool'],
  injectDefaultTools: false,
  agentsMd: false,
  discoverSkills: false,
  inheritSkills: false,
};

async function openGrok(profile: NativeProfile, signal: AbortSignal, turn?: NativeTurn,
  onUpdate?: (update: any, meta: any) => void) {
  const command = requireProviderCli('grok', profile.binaryPath);
  const mcp = turn?.mcp;
  const allowedTools = new Set(mcp?.toolNames.map(name => 'eterx__' + name));
  const client = new AntigravityAcpClient({
    command,
    args: ['--no-auto-update', '--disable-web-search', 'agent', '--no-leader',
      ...(turn ? ['--model', turn.model.id] : []), 'stdio'],
    cwd: turn?.cwd || profile.directory,
    env: {
      ...providerEnvironment('grok', profile),
      GROK_MEMORY: '0',
      GROK_CLAUDE_AGENTS_ENABLED: 'false',
      GROK_CLAUDE_HOOKS_ENABLED: 'false',
      GROK_CLAUDE_MCPS_ENABLED: 'false',
      GROK_CLAUDE_RULES_ENABLED: 'false',
      GROK_CLAUDE_SKILLS_ENABLED: 'false',
      GROK_CURSOR_AGENTS_ENABLED: 'false',
      GROK_CURSOR_HOOKS_ENABLED: 'false',
      GROK_CURSOR_MCPS_ENABLED: 'false',
      GROK_CURSOR_RULES_ENABLED: 'false',
      GROK_CURSOR_SKILLS_ENABLED: 'false',
    },
    signal, name: 'Grok Build', initializeMeta: { clientType: 'extension' },
    cancelMeta: { cancelTrigger: 'ctrl_c' }, onUpdate,
    async onPermission(params) {
      const call = params?.toolCall;
      const input = call?.rawInput;
      const wrapped = input?.variant === 'MCPTool' || input?.variant === 'UseTool';
      // Only forward inline calls to this turn's EterX tools. The EterX tool
      // executor applies the user's actual approval and workspace policies.
      if (wrapped && (!Object.hasOwn(input, 'tool_input') || Object.hasOwn(input, 'tool_input_file') ||
        Object.hasOwn(input, 'file'))) return CANCELLED;
      const name = wrapped ? input.tool_name : call?._meta?.['x.ai/tool']?.name;
      if (signal.aborted || typeof name !== 'string' || !allowedTools.has(name)) return CANCELLED;
      const once = Array.isArray(params?.options) && params.options.find((option: any) => option?.kind === 'allow_once');
      return typeof once?.optionId === 'string'
        ? { outcome: { outcome: 'selected', optionId: once.optionId } }
        : CANCELLED;
    },
  });
  try {
    const info = await client.initialize();
    if (!info.authMethods?.some?.((method: any) => method?.id === 'cached_token')) {
      throw new Error('Update Grok Build to a release with support for local subscription sign-in.');
    }
    await client.request('authenticate', { methodId: 'cached_token', _meta: { headless: true } });
    if (mcp && info.agentCapabilities?.mcpCapabilities?.http !== true) {
      throw new NativeProviderSetupError('Update Grok Build to a version that can run EterX tools.');
    }
    const session = await client.newSession({
      mcpServers: mcp ? [acpNativeMcp(mcp)] : [],
      meta: {
        agentProfile: ETERX_PROFILE,
        autoMode: false,
        yoloMode: false,
        ...(turn && { systemPromptOverride: turn.systemPrompt }),
      },
    });
    return { client, info, session };
  } catch (error) {
    await client.dispose();
    if (isAuthError(error)) throw new NativeProviderAuthError('Sign in to this Grok Build account again.');
    throw error;
  }
}

function grokModels(info: any, session: any) {
  const models = sessionModels(session);
  const state = session?.models ?? info?._meta?.modelState;
  const catalog = models.length ? models : sessionModels({ models: state });
  return catalog.map(({ id, label }) => {
    const meta = state?.availableModels?.find?.((item: any) => item?.modelId === id)?._meta;
    const values: string[] = Array.isArray(meta?.reasoningEfforts)
      ? meta.reasoningEfforts.map((option: any) => option?.value ?? option?.id).filter((value: any) => typeof value === 'string') : [];
    return { id, label, thinking: effortOptions('grok-build', id, values, meta?.reasoningEffort),
      capabilities: ['image-input:' + String(info?.agentCapabilities?.promptCapabilities?.image === true)] };
  });
}

function grokUsage(raw: any) {
  return sanitizedCounts({
    prompt_tokens: raw?.inputTokens ?? raw?.input_tokens, completion_tokens: raw?.outputTokens ?? raw?.output_tokens,
    cached_tokens: raw?.cachedReadTokens, cache_write_tokens: raw?.cacheCreationTokens, reasoning_tokens: raw?.reasoningTokens,
  });
}

async function inspect(profile: NativeProfile, signal: AbortSignal) {
  const { client, info, session } = await openGrok(profile, signal);
  try { return { models: grokModels(info, session) }; }
  finally { await client.dispose(); }
}

export const grokBuildAdapter: NativeAdapter = {
  version: (configured, signal) => cliVersion('grok', configured, signal),
  async signIn(profile, { signal, authorize }) {
    const { code } = await runProviderCli(requireProviderCli('grok', profile.binaryPath), ['login', '--device-auth'], {
      cwd: profile.directory, signal, env: providerEnvironment('grok', profile),
      onOutput(output) {
        const urls = [...output.matchAll(/https:\/\/[^\s<>"]+/g)].map(match =>
          trustedLoginUrl(match[0].replace(/[),.;]+$/, ''), ['grok.com', 'grok.x.ai', 'auth.x.ai', 'accounts.x.ai', 'x.ai']));
        const url = urls.find(candidate => candidate && /(?:device|oauth|activate|verify|login|code)/i.test(candidate)) ?? urls.find(Boolean);
        const deviceCode = output.match(/\b[A-Z\d]{3,8}-[A-Z\d]{3,8}\b/)?.[0] ??
          output.match(/\b(?:[Uu]ser code|[Dd]evice code|[Cc]ode)\s*[:=]\s*([A-Z\d]{5,12})\b/)?.[1];
        if (url) authorize(url, deviceCode);
      },
    });
    signal.throwIfAborted();
    if (code !== 0) throw new Error('Grok Build sign-in did not complete. Try again.');
    return inspect(profile, signal);
  },
  inspect,
  async signOut(profile, signal) {
    const { code } = await runProviderCli(requireProviderCli('grok', profile.binaryPath), ['logout'], {
      cwd: profile.directory, signal, env: providerEnvironment('grok', profile),
    });
    if (code !== 0) throw new Error('Grok Build could not sign out of this account.');
  },
  isAuthError: error => isAuthError(error) || error instanceof NativeProviderAuthError,
  async run(profile, turn) {
    const promptId = randomUUID();
    let answer = '';
    let usage: ReturnType<typeof grokUsage>;
    let contextSize = 0;
    let settle!: (update: any) => void;
    const complete = new Promise<any>(resolve => { settle = resolve; });
    const { client, info, session } = await openGrok(profile, turn.signal, turn, (update, meta) => {
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        answer += update.content.text;
        turn.onText(update.content.text);
      } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
        turn.onThought?.(update.content.text);
      } else if (update.sessionUpdate === 'usage_update') {
        turn.onContext?.(update.used, update.size);
      } else if (update.sessionUpdate === 'turn_completed') {
        const id = update.prompt_id ?? update.promptId;
        if (id === promptId || id == null) {
          usage = grokUsage(update.usage) ?? usage;
          settle(update);
        }
      }
      if (contextSize && Number.isSafeInteger(meta?.totalTokens)) turn.onContext?.(meta.totalTokens, contextSize);
    });
    try {
      const modelState = session.models ?? info._meta?.modelState;
      const modelInfo = modelState?.availableModels?.find?.((entry: any) => entry?.modelId === turn.model.id);
      contextSize = modelInfo?._meta?.contextWindow || modelInfo?._meta?.contextWindowTokens || 0;
      if (!grokModels(info, session).some(model => model.id === turn.model.id)) {
        throw new Error('Refresh Grok Build models and select a model available to this account.');
      }
      const effort = turn.thinking && turn.model.thinking?.wireValues?.[turn.thinking];
      const modelConfig = configOptions(session).find(option => option.category === 'model');
      if (modelConfig && !modelState) {
        const response = await client.request('session/set_config_option', {
          sessionId: client.sessionId, configId: modelConfig.id, value: turn.model.id,
        });
        const reasoning = configOptions(response).find(option => option.category === 'thought_level' || option.id === 'thought_level');
        if (reasoning && effort) await client.request('session/set_config_option', {
          sessionId: client.sessionId, configId: reasoning.id, value: effort,
        });
      } else if (effort || modelState?.currentModelId !== turn.model.id) {
        await client.request('session/set_model', { sessionId: client.sessionId, modelId: turn.model.id,
          ...(effort && { _meta: { reasoningEffort: effort } }) });
      }
      const prompt: Record<string, unknown>[] = [{ type: 'text', text: turn.prompt }];
      for (const file of turn.files) {
        const { name, mimeType, bytes } = await readNativeAttachment(file);
        if (isInlineImage(mimeType) && info.agentCapabilities?.promptCapabilities?.image) {
          prompt.push({ type: 'image', mimeType, data: bytes.toString('base64') });
        } else if (isInlineText(mimeType)) {
          prompt.push({ type: 'text', text: 'Attachment ' + name + '\n' + bytes.toString('utf8') });
        } else if (turn.context && file.path) {
          prompt.push({ type: 'text', text: 'Attached file: ' + JSON.stringify(file.path) });
        } else throw new Error('Grok Build cannot open ' + name + ' in this chat.');
      }
      const rpc = client.request('session/prompt', { sessionId: client.sessionId, prompt, _meta: { promptId, requestId: promptId } }, 15 * 60_000);
      let result;
      try {
        result = await Promise.race([rpc, complete]);
      } catch (error) {
        const update = await Promise.race([complete, delay(350, undefined, { signal: turn.signal })]);
        if (!['rate_limit', 'usage_limit'].includes(update?.stopReason ?? update?.stop_reason)) throw error;
        result = update;
      }
      // Older clients can send the reply just before their final update.
      if (!usage) await Promise.race([complete, delay(350, undefined, { signal: turn.signal })]);
      const reason = result?.stopReason ?? result?.stop_reason;
      if (reason === 'cancelled') throw new Error('CANCELLED_BY_USER');
      if (reason === 'rate_limit' || reason === 'usage_limit') {
        turn.onLimit?.({ kind: reason === 'usage_limit' ? 'plan' : 'request' });
        throw new NativeProviderTurnFailure('Grok Build reported a usage limit. See Usage → Limits for this account.');
      }
      if (reason === 'error') {
        throw new NativeProviderTurnFailure('Grok Build could not complete the turn. Check your Grok usage and try again.');
      }
      return { text: answer, usage: usage ?? grokUsage(result?.usage ?? result?._meta?.usage) };
    } finally {
      await client.dispose();
    }
  },
};
