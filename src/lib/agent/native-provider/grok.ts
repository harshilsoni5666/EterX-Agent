import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { AntigravityAcpClient, AntigravityRpcError, type AcpPromptResult } from '../antigravity/acp';
import { configOptions, selectOptions, sessionModels, thinkingOption } from '../antigravity/session-config';
import { humanizeTierName, normalizeAccountEmail } from '../../subscription-account-label';
import { providerEnvironment, requireProviderCli, runProviderCli } from './cli';
import { CONTINUE_NATIVE_TASK, effortOptions, isInlineImage, isInlineText, readNativeAttachment, resolveNativeThinkingValue, trustedLoginUrl, type RawEffortValue } from './shared';
import { acpTokenCounts, createAcpUsageTracker, mergeNativeTotals } from './usage';
import { NativeProviderAuthError, NativeProviderSetupError, NativeProviderTurnFailure, type NativeAdapter, type NativeProfile, type NativeTurn } from './types';
import { acpNativeMcp } from './tools';

const isAuthError = (error: unknown) => error instanceof AntigravityRpcError &&
  (error.code === -32000 || error.code === 401 || /not authenticated|unauthoriz|auth.*requir|token.*expired|invalid.*token|sign in|log in/i.test(error.message));
const CANCELLED = { outcome: { outcome: 'cancelled' } };
const SESSION_UPDATES = new Set(['session/update', 'x.ai/session_notification', '_x.ai/session_notification', '_x.ai/session/update']);
const PROMPT_COMPLETIONS = new Set(['x.ai/session/prompt_complete', '_x.ai/session/prompt_complete']);
const STOP_REASONS = new Set(['end_turn', 'cancelled', 'max_tokens', 'max_turn_requests', 'refusal', 'rate_limit', 'usage_limit', 'error']);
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

type GrokHandlers = Pick<ConstructorParameters<typeof AntigravityAcpClient>[0], 'onUpdate' | 'onPromptComplete'>;

function grokPermissions(allowedTools: Set<string>, signal: AbortSignal) {
  return async (params: any) => {
    const call = params?.toolCall;
    const input = call?.rawInput;
    const wrapped = input?.variant === 'MCPTool' || input?.variant === 'UseTool';
    // Only forward inline calls to this turn's EterX tools. The executor
    // applies the user's approval and workspace policies.
    if (wrapped && (!Object.hasOwn(input, 'tool_input') || Object.hasOwn(input, 'tool_input_file') ||
      Object.hasOwn(input, 'file'))) return CANCELLED;
    const name = wrapped ? input.tool_name : call?._meta?.['x.ai/tool']?.name;
    if (signal.aborted || typeof name !== 'string' || !allowedTools.has(name)) return CANCELLED;
    const once = Array.isArray(params?.options) && params.options.find((option: any) => option?.kind === 'allow_once');
    return typeof once?.optionId === 'string'
      ? { outcome: { outcome: 'selected', optionId: once.optionId } }
      : CANCELLED;
  };
}

type GrokSession = { client: AntigravityAcpClient; info: any; session: any };
function retainGrok(value: GrokSession) {
  return { value, alive: () => value.client.available, dispose: () => value.client.dispose() };
}

async function openGrok(profile: NativeProfile, signal: AbortSignal, turn?: NativeTurn, handlers?: GrokHandlers) {
  const command = requireProviderCli('grok', profile.binaryPath);
  const mcp = turn?.mcp;
  const allowedTools = new Set(mcp?.toolNames.map(name => 'eterx__' + name));
  const onPermission = grokPermissions(allowedTools, signal);
  const conversation = turn?.conversation;
  const previous = conversation?.session.connection?.value as GrokSession | undefined;
  if (previous) {
    previous.client.setTurnHandlers({ ...handlers, onPermission });
    return previous;
  }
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
    signal: conversation?.signal ?? signal, name: 'Grok Build', initializeMeta: { clientType: 'extension' },
    cancelMeta: { cancelTrigger: 'ctrl_c' }, ...handlers, onPermission,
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
    const opened = { client, info, session };
    if (conversation) conversation.session.connection = retainGrok(opened);
    return opened;
  } catch (error) {
    await client.dispose();
    if (isAuthError(error)) throw new NativeProviderAuthError('Sign in to this Grok Build account again.');
    throw error;
  }
}

function grokModels(info: any, session: any) {
  const models = sessionModels(session);
  const state = session?.models ?? info?._meta?.modelState;
  const sessionThinking = thinkingOption(session);
  const sessionEfforts: RawEffortValue[] = sessionThinking
    ? selectOptions(sessionThinking).map(option => ({ value: option.value, label: option.name }))
    : [];
  const catalog = models.length ? models : sessionModels({ models: state });
  return catalog.map(({ id, label }) => {
    const meta = state?.availableModels?.find?.((item: any) => item?.modelId === id)?._meta;
    const values: RawEffortValue[] = Array.isArray(meta?.reasoningEfforts)
      ? meta.reasoningEfforts
          .map((option: any) => typeof option === 'string'
            ? option
            : { value: option?.value ?? option?.id, label: option?.name ?? option?.label ?? option?.displayName })
          .filter((entry: any) => typeof entry === 'string' || typeof entry?.value === 'string')
      : [];
    const effectiveValues = values.length > 0 ? values : sessionEfforts;
    const fallback = typeof meta?.reasoningEffort === 'string'
      ? meta.reasoningEffort
      : typeof sessionThinking?.currentValue === 'string'
        ? sessionThinking.currentValue
        : undefined;
    return { id, label, thinking: effortOptions('grok-build', id, effectiveValues, fallback),
      capabilities: ['image-input:' + String(info?.agentCapabilities?.promptCapabilities?.image === true)] };
  });
}

function grokPromptCompletion(method: string, params: any, promptId: string): AcpPromptResult | undefined {
  const update = SESSION_UPDATES.has(method) ? params?.update : undefined;
  const notice = PROMPT_COMPLETIONS.has(method) ? params : update?.sessionUpdate === 'turn_completed' ? update : undefined;
  if (!notice || (notice.prompt_id ?? notice.promptId) !== promptId) return;
  const stopReason = notice.stop_reason ?? notice.stopReason ?? 'end_turn';
  if (!STOP_REASONS.has(stopReason)) return;
  return {
    stopReason, usage: notice.usage, error: notice.error,
    _meta: { agentResult: notice.agent_result ?? notice.agentResult },
  };
}

const GROK_AUTH_MAX_BYTES = 64 * 1024;
const GROK_USERINFO_URL = 'https://auth.x.ai/oauth2/userinfo';

function formatGrokTierLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  if (!clean) return undefined;
  switch (clean.toLowerCase()) {
    case 'free':
    case 'hobby':
      return 'Free';
    case 'plus':
      return 'Plus';
    case 'premium':
      return 'Premium';
    case 'super':
    case 'supergrok':
    case 'super_grok':
    case 'super-grok':
      return 'SuperGrok';
    case 'ultra':
      return 'Ultra';
    case 'team':
    case 'teams':
      return 'Teams';
    case 'enterprise':
      return 'Enterprise';
    default:
      return humanizeTierName(clean);
  }
}

async function readGrokLocalIdentity(directory: string): Promise<{
  email?: string;
  accessToken?: string;
  issuer?: string;
}> {
  const authPath = path.join(directory, 'auth.json');
  try {
    const info = await lstat(authPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > GROK_AUTH_MAX_BYTES) {
      return {};
    }
    const parsed = JSON.parse(await readFile(authPath, 'utf8')) as Record<string, any>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const candidates: Record<string, any>[] = [
      parsed,
      ...Object.values(parsed).filter((entry): entry is Record<string, any> => Boolean(entry && typeof entry === 'object' && !Array.isArray(entry))),
    ];
    let email: string | undefined;
    let accessToken: string | undefined;
    let issuer: string | undefined;
    for (const entry of candidates) {
      email ??= normalizeAccountEmail(entry.email);
      if (!accessToken) {
        const key = (typeof entry.key === 'string' && entry.key.trim())
          || (typeof entry.access_token === 'string' && entry.access_token.trim())
          || undefined;
        if (key) {
          accessToken = key;
          issuer = typeof entry.oidc_issuer === 'string' ? entry.oidc_issuer.trim() : undefined;
        }
      }
      if (email && accessToken) break;
    }
    return { email, accessToken, issuer };
  } catch {
    return {};
  }
}

async function fetchGrokRemoteIdentity(
  accessToken: string,
  issuer: string | undefined,
  callerSignal: AbortSignal,
): Promise<{ email?: string; planLabel?: string }> {
  if (issuer && !issuer.startsWith('https://auth.x.ai')) return {};
  try {
    const timeout = AbortSignal.timeout(5_000);
    const response = await fetch(GROK_USERINFO_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([callerSignal, timeout]),
    });
    if (!response.ok) return {};
    const payload = (await response.json()) as Record<string, unknown>;
    const rawTier =
      payload?.subscription_tier ??
      payload?.subscriptionTier ??
      payload?.x_subscription_tier ??
      payload?.grok_tier ??
      payload?.plan_tier ??
      payload?.plan ??
      payload?.tier ??
      (typeof payload?.subscription === 'string' ? payload.subscription : undefined);
    return {
      email: normalizeAccountEmail(payload?.email),
      planLabel: formatGrokTierLabel(rawTier),
    };
  } catch {
    return {};
  }
}

async function readGrokIdentity(
  profile: NativeProfile,
  signal: AbortSignal,
  fetchRemote = true,
): Promise<{ email?: string; planLabel?: string }> {
  const local = await readGrokLocalIdentity(profile.directory);
  if (!fetchRemote || !local.accessToken) return { email: local.email };
  const remote = await fetchGrokRemoteIdentity(local.accessToken, local.issuer, signal);
  return {
    email: local.email ?? remote.email,
    planLabel: remote.planLabel,
  };
}

async function inspect(profile: NativeProfile, signal: AbortSignal, options?: { modelsOnly?: boolean }) {
  const [{ client, info, session }, identity] = await Promise.all([
    openGrok(profile, signal),
    readGrokIdentity(profile, signal, !options?.modelsOnly),
  ]);
  try { return { models: grokModels(info, session), ...identity }; }
  finally { await client.dispose(); }
}

export const grokBuildAdapter: NativeAdapter = {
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
  readIdentity: (profile, signal) => readGrokIdentity(profile, signal, true),
  async signOut(profile, signal) {
    const { code } = await runProviderCli(requireProviderCli('grok', profile.binaryPath), ['logout'], {
      cwd: profile.directory, signal, env: providerEnvironment('grok', profile),
    });
    if (code !== 0) throw new Error('Grok Build could not sign out of this account.');
  },
  isAuthError: error => isAuthError(error) || error instanceof NativeProviderAuthError,
  async run(profile, turn) {
    let activePromptId: string | undefined;
    let answer = '';
    let totalTextChars = 0;
    let contextSize = 0;
    const tokenUsage = createAcpUsageTracker((used, size, usage, scope) =>
      turn.onContext?.(used, size || contextSize || undefined, usage, scope));
    if (turn.conversation?.reused) tokenUsage.resume(turn.conversation.session.totals);
    const { client, info, session } = await openGrok(profile, turn.signal, turn, {
      onUpdate(update, meta) {
        if (!activePromptId || turn.signal.aborted || (typeof meta?.promptId === 'string' && meta.promptId !== activePromptId)) return;
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
          totalTextChars += update.content.text.length;
          answer += update.content.text;
          turn.onText(update.content.text);
        } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
          turn.onThought?.(update.content.text);
        } else if (update.sessionUpdate === 'tool_call') {
          answer = '';
          turn.onToolActivity();
        } else if (update.sessionUpdate === 'usage_update' || update.sessionUpdate === 'token_usage') {
          tokenUsage.update(update);
        }
      },
      onPromptComplete(method, params) {
        if (!activePromptId || turn.signal.aborted) return;
        // Grok's older extension transports can carry usage updates alongside
        // their completion notification. Standard session/update was handled above.
        if (method !== 'session/update' && SESSION_UPDATES.has(method)) {
          const id = params?.promptId ?? params?.prompt_id ?? params?._meta?.promptId;
          if (!id || id === activePromptId) tokenUsage.update(params?.update);
        }
        return grokPromptCompletion(method, params, activePromptId);
      },
    });
    const unregisterInterrupt = turn.registerInterruptHandler?.(() => {
      client.cancelPrompt();
    });
    try {
      const modelState = session.models ?? info._meta?.modelState;
      const modelInfo = modelState?.availableModels?.find?.((entry: any) => entry?.modelId === turn.model.id);
      contextSize = modelInfo?._meta?.contextWindow || modelInfo?._meta?.contextWindowTokens || 0;
      if (!grokModels(info, session).some(model => model.id === turn.model.id)) {
        throw new Error('Refresh Grok Build models and select a model available to this account.');
      }
      const effort = resolveNativeThinkingValue('grok-build', turn.model, turn.thinking);
      const modelConfig = configOptions(session).find(option => option.category === 'model');
      if (!turn.conversation?.reused && modelConfig && !modelState) {
        const response = await client.request('session/set_config_option', {
          sessionId: client.sessionId, configId: modelConfig.id, value: turn.model.id,
        });
        const reasoning = thinkingOption(response);
        if (reasoning && effort) await client.request('session/set_config_option', {
          sessionId: client.sessionId, configId: reasoning.id, value: effort,
        });
      } else if (!turn.conversation?.reused && (effort || modelState?.currentModelId !== turn.model.id)) {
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
      let nextPrompt = prompt;
      for (;;) {
        turn.signal.throwIfAborted();
        const promptId = randomUUID();
        const textBeforePrompt = totalTextChars;
        activePromptId = promptId;
        let result: AcpPromptResult;
        let limitMessage: string | undefined;
        try {
          result = await client.prompt(nextPrompt, 15 * 60_000, {
            meta: { promptId, requestId: promptId }, onAccepted: turn.onPromptAccepted,
          });
        } catch (error) {
          if (!(error instanceof AntigravityRpcError) || error.code !== -32003) throw error;
          limitMessage = error.message || undefined;
          result = { stopReason: 'rate_limit' };
        } finally {
          activePromptId = undefined;
        }
        turn.signal.throwIfAborted();
        const reason = result.stopReason;
        if (reason === 'cancelled') throw new Error('CANCELLED_BY_USER');
        if (reason === 'rate_limit' || reason === 'usage_limit') {
          turn.onLimit?.({ kind: reason === 'usage_limit' ? 'plan' : 'request', ...(limitMessage ? { message: limitMessage } : {}) });
          throw new NativeProviderTurnFailure(
            limitMessage ? `Grok Build reported a usage limit: ${limitMessage}` : 'Grok Build reported a usage limit. See Usage → Limits for this account.',
            {
              class: reason === 'usage_limit' ? 'usage_limit' : 'rate_limit',
              code: reason,
              provider: 'grok-build',
              accountId: profile.id,
            },
          );
        }
        const stoppedEarly = reason === 'max_tokens' || reason === 'max_turn_requests';
        if (result.error != null || (!stoppedEarly && reason !== 'end_turn')) {
          throw new NativeProviderTurnFailure('Grok Build could not complete the turn. Check your Grok usage and try again.');
        }
        const finalText = result._meta?.agentResult;
        if (!stoppedEarly && totalTextChars === textBeforePrompt && typeof finalText === 'string' && finalText.trim()) {
          totalTextChars += finalText.length;
          answer += finalText;
          turn.onText(finalText);
        }
        tokenUsage.finishPrompt(mergeNativeTotals(acpTokenCounts(result.usage), acpTokenCounts(result._meta?.usage)));
        if (!await turn.continueIfIncomplete(stoppedEarly)) {
          if (turn.conversation) turn.conversation.session.totals = tokenUsage.snapshot();
          return { text: answer, usage: tokenUsage.totals() };
        }
        nextPrompt = [{ type: 'text', text: CONTINUE_NATIVE_TASK }];
      }
    } finally {
      unregisterInterrupt?.();
      if (turn.conversation) client.setTurnHandlers();
      else await client.dispose();
    }
  },
};
