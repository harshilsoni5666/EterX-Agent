import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ModelInfo, Options, Query, SDKAssistantMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { normalizeClaudeRateWindows, probeClaudeOAuthUsageLimits } from '../../usage/claude-limits';
import { humanizeTierName, normalizeAccountEmail } from '../../subscription-account-label';
import { providerEnvironment, requireProviderCli, runProviderCli } from './cli';
import { CONTINUE_NATIVE_TASK, effortOptions, isInlineImage, isInlineText, readNativeAttachment, resolveNativeThinkingValue, waitForNative } from './shared';
import { acpTokenCounts, mergeNativeTotals, nativeTurnDelta, sumNativeCalls, type NativeCounts } from './usage';
import { NativeProviderAuthError, NativeProviderTurnFailure, type NativeAdapter, type NativeProfile, type NativeTurn } from './types';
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

function opts(profile: NativeProfile, cwd: string, abortController: AbortController, probeOnly = false): Options {
  const env: NodeJS.ProcessEnv = {
    ...providerEnvironment('claude', profile),
    CLAUDE_AGENT_SDK_CLIENT_APP: 'eterx',
    ...(probeOnly ? {
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
      CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1',
      MISE_OFFLINE: '1',
    } : {}),
  };
  if (probeOnly) delete env.FORCE_CODE_TERMINAL;
  return {
    cwd, abortController, env,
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

const CLAUDE_CRED_MAX_BYTES = 64 * 1024;

function formatClaudePlanLabel(subscriptionType: unknown, rateLimitTier?: unknown): string | undefined {
  if (typeof rateLimitTier === 'string') {
    if (/max[_-]?20x/i.test(rateLimitTier)) return 'Max 20x';
    if (/max[_-]?5x/i.test(rateLimitTier)) return 'Max 5x';
  }
  if (typeof subscriptionType !== 'string') return undefined;
  const clean = subscriptionType.trim();
  if (!clean) return undefined;
  switch (clean.toLowerCase()) {
    case 'free': return 'Free';
    case 'pro': return 'Pro';
    case 'max': return 'Max';
    case 'team': return 'Team';
    case 'enterprise': return 'Enterprise';
    case 'ultra': return 'Ultra';
    default: return humanizeTierName(clean);
  }
}

function parseClaudeAuthStatus(stdout: string): { email?: string; planLabel?: string } {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  let parsed: Record<string, any> | null = null;
  try {
    parsed = JSON.parse(trimmed) as Record<string, any>;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { parsed = JSON.parse(trimmed.slice(start, end + 1)) as Record<string, any>; } catch { parsed = null; }
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return {
    email: normalizeAccountEmail(parsed.email ?? parsed.user?.email),
    planLabel: formatClaudePlanLabel(
      parsed.subscriptionType ?? parsed.subscription_type,
      parsed.rateLimitTier ?? parsed.rate_limit_tier,
    ),
  };
}

async function readClaudeCredentialsIdentity(configDir: string | null | undefined): Promise<{ email?: string; planLabel?: string }> {
  const baseDir = configDir ? path.resolve(configDir) : path.join(homedir(), '.claude');
  for (const name of ['.credentials.json', 'credentials.json']) {
    const filePath = path.join(baseDir, name);
    try {
      const info = await lstat(filePath);
      if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > CLAUDE_CRED_MAX_BYTES) continue;
      const data = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, any>;
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      const oauth = data.claudeAiOauth && typeof data.claudeAiOauth === 'object' ? data.claudeAiOauth : undefined;
      const email = normalizeAccountEmail(oauth?.email ?? data.email);
      const planLabel = formatClaudePlanLabel(
        oauth?.subscriptionType ?? data.subscriptionType,
        oauth?.rateLimitTier ?? data.rateLimitTier,
      );
      if (email || planLabel) return { email, planLabel };
    } catch {
      // Try next candidate.
    }
  }
  return {};
}

async function readIdentity(profile: NativeProfile, signal: AbortSignal): Promise<{ email?: string; planLabel?: string }> {
  const configDir = profile.claudeConfigDir === undefined ? profile.directory : profile.claudeConfigDir;
  const statusPromise = Promise.resolve()
    .then(() => cli(profile, ['auth', 'status'], AbortSignal.any([signal, AbortSignal.timeout(10_000)])))
    .catch(() => null);
  const [fromCreds, status] = await Promise.all([
    readClaudeCredentialsIdentity(configDir),
    statusPromise,
  ]);
  const fromStatus = status?.code === 0 ? parseClaudeAuthStatus(status.stdout) : {};
  return {
    email: fromStatus.email ?? fromCreds.email,
    planLabel: fromStatus.planLabel ?? fromCreds.planLabel,
  };
}

async function inspect(profile: NativeProfile, signal: AbortSignal, options?: { modelsOnly?: boolean }) {
  const configDir = profile.claudeConfigDir === undefined ? profile.directory : profile.claudeConfigDir;
  const [status, fromCreds] = await Promise.all([
    cli(profile, ['auth', 'status'], signal),
    readClaudeCredentialsIdentity(configDir),
  ]);
  signal.throwIfAborted();
  if (status.code !== 0) throw new NativeProviderAuthError(profile.claudeConfigDir !== undefined
    ? 'Run claude auth login in your terminal, then connect that sign-in in EterX.'
    : 'Sign in using Claude Code in Subscription settings.');
  const fromStatus = parseClaudeAuthStatus(status.stdout);
  let email = fromStatus.email ?? fromCreds.email;
  let planLabel = fromStatus.planLabel ?? fromCreds.planLabel;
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
    options: opts(profile, profile.directory, controller, true),
  });
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    const models = (await q.supportedModels()).filter(model => model.value !== 'default').map(claudeModel);
    if (options?.modelsOnly) return { models, email, planLabel };
    if ((!email || !planLabel) && typeof q.accountInfo === 'function') {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const account = await Promise.race([
          q.accountInfo().catch(() => undefined),
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 3_500); }),
        ]);
        if (account) {
          email ??= normalizeAccountEmail(account.email);
          planLabel ??= formatClaudePlanLabel(account.subscriptionType);
        }
      } finally { clearTimeout(timer); }
    }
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
      limits = await probeClaudeOAuthUsageLimits(configDir, signal);
    }
    return { models, limits, email, planLabel };
  } finally {
    signal.removeEventListener('abort', abort);
    controller.abort();
    q.close();
  }
}

// Streaming input keeps the in-memory transcript and cache boundaries intact.
// Never enable SDK transcript persistence to resume an EterX conversation.
function openClaudeStream(options: Options, controller: AbortController, allowedTools: string[]) {
  const queue: SDKUserMessage[] = [];
  let waiter: ((message?: SDKUserMessage) => void) | undefined;
  let closed = false;
  const gate: { signal?: AbortSignal } = {};
  const query: Query = sdk().query({
    prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
      while (!closed) {
        const message = queue.shift() ?? await new Promise<SDKUserMessage | undefined>(resolve => { waiter = resolve; });
        if (!message) return;
        yield message;
      }
    })(),
    options: {
      ...options, allowedTools,
      async canUseTool(name, args, { signal }) {
        return gate.signal && !gate.signal.aborted && !signal.aborted && allowedTools.includes(name)
          ? { behavior: 'allow', updatedInput: args }
          : { behavior: 'deny', message: 'This tool is not available in EterX.' };
      },
    },
  });
  return {
    query, controller, gate, sessionId: '',
    get closed() { return closed; },
    push(message: SDKUserMessage) {
      if (closed) return;
      const next = waiter;
      waiter = undefined;
      if (next) next(message);
      else queue.push(message);
    },
    dispose() {
      if (closed) return;
      closed = true;
      gate.signal = undefined;
      queue.length = 0;
      waiter?.();
      waiter = undefined;
      controller.abort();
      query.close();
    },
  };
}

function startClaudeStream(profile: NativeProfile, turn: NativeTurn) {
  const { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } = sdk();
  const prefix = turn.staticInstruction;
  const effort = resolveNativeThinkingValue('claude-code', turn.model, turn.thinking);
  const controller = new AbortController();
  // Only split at a trusted instruction boundary. Keep the workspace and
  // pinned instructions at system authority on both cold and warm turns.
  const systemPrompt = process.env.ETERX_DISABLE_CONTEXT_CACHE !== '1'
    && SYSTEM_PROMPT_DYNAMIC_BOUNDARY && prefix && turn.systemPrompt.startsWith(prefix + '\n\n')
    ? [prefix, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, turn.systemPrompt.slice(prefix.length + 2)]
    : turn.systemPrompt;
  return openClaudeStream({
    ...opts(profile, turn.cwd, controller), model: turn.model.id, includePartialMessages: true,
    systemPrompt, verbatimPrompts: true,
    ...(['low', 'medium', 'high', 'xhigh', 'max'].includes(effort || '') && { effort: effort as Options['effort'] }),
  }, controller, turn.mcp?.toolNames.map(name => 'mcp__eterx__' + name) ?? []);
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
  readIdentity,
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
    turn.signal.throwIfAborted();
    const conversation = turn.conversation;
    let previous = conversation?.session.connection?.value as ReturnType<typeof openClaudeStream> | undefined;
    if (previous && conversation) {
      // This control RPC is local. A dead SDK process can be replaced only
      // before sending the user message or executing any workspace tool.
      try {
        const servers = await waitForNative(previous.query.mcpServerStatus(),
          AbortSignal.any([turn.signal, AbortSignal.timeout(3_000)]));
        if (turn.mcp && !servers.some(server => server.name === 'eterx' && server.status === 'connected')) {
          throw new Error('The previous Claude tool connection is unavailable.');
        }
      } catch {
        turn.signal.throwIfAborted();
        previous.dispose();
        previous = undefined;
        conversation.reused = false;
        conversation.session.totals = undefined;
        blocks[0] = { type: 'text', text: turn.fullPrompt ?? turn.prompt };
      }
    }
    const stream = previous ?? startClaudeStream(profile, turn);
    if (conversation) conversation.session.connection = { value: stream, dispose: stream.dispose };
    const baseline = conversation?.session.totals;
    const { query, controller } = stream;
    stream.gate.signal = turn.signal;
    const abort = () => controller.abort(turn.signal.reason);
    const mcp = turn.mcp;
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
    let latestUsage: NativeCounts | undefined;
    let promptTotals: NativeCounts | undefined;
    const calls = new Map<string, NativeCounts>();
    let sessionId = stream.sessionId;
    let textBeforePrompt = 0;
    const STEER_TOOL_GRACE_MS = 3_000;
    const STEER_MOVE_RETRY_WINDOW_MS = 15_000;
    const STEER_MOVE_RETRY_INTERVAL_MS = 1_000;
    const MAX_HELD_RESULTS = 8;

    // Track active foreground Bash/PowerShell/Task calls so human steers can
    // immediately background them (matching T3 Code's ClaudeAdapter).
    const activeForegroundTools = new Map<string, { name: string; startedAt: number; backgrounded: boolean; moving: boolean }>();
    const pendingSteers = new Map<string, { id: string; direct: boolean; queuedAt: number }>();
    let steersClosed = false;
    let heldResultCount = 0;
    let unregisterSteer: (() => void) | undefined;
    let unregisterInterrupt: (() => void) | undefined;

    const abortableSleep = (ms: number, signal: AbortSignal) => {
      if (ms <= 0 || signal.aborted) return Promise.resolve();
      return new Promise<void>(resolve => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        timer.unref?.();
        signal.addEventListener('abort', onAbort, { once: true });
      });
    };

    const scheduleSteerBackgroundMoves = (direct: boolean) => {
      if (!query || steersClosed || turn.signal.aborted || pendingSteers.size === 0) return;
      const activeQuery = query;
      for (const [toolUseId, tool] of activeForegroundTools.entries()) {
        if (tool.backgrounded || tool.moving) continue;
        if (tool.name !== 'Bash' && tool.name !== 'PowerShell' && tool.name !== 'Task' && tool.name !== 'Agent') continue;
        tool.moving = true;
        void (async () => {
          const delay = direct ? 0 : Math.max(0, tool.startedAt + STEER_TOOL_GRACE_MS - Date.now());
          if (delay > 0) await abortableSleep(delay, turn.signal);
          const deadline = Date.now() + STEER_MOVE_RETRY_WINDOW_MS;
          while (!steersClosed && !turn.signal.aborted && pendingSteers.size > 0 && !tool.backgrounded && Date.now() < deadline) {
            const moved = await activeQuery.backgroundTasks(toolUseId).catch(() => false);
            if (moved) {
              tool.backgrounded = true;
              return;
            }
            if (steersClosed || turn.signal.aborted || pendingSteers.size === 0) return;
            await abortableSleep(STEER_MOVE_RETRY_INTERVAL_MS, turn.signal);
          }
        })().finally(() => { tool.moving = false; });
      }
    };

    const reconcileSteerEvent = (event: any) => {
      const echoedIds: string[] = [];
      for (const candidate of [event?.user_message_uuid, event?.uuid]) {
        if (typeof candidate === 'string' && candidate && pendingSteers.has(candidate)) {
          echoedIds.push(candidate);
        }
      }
      if (event?.type === 'user' && typeof event?.uuid === 'string' && pendingSteers.has(event.uuid)) {
        if (!echoedIds.includes(event.uuid)) echoedIds.push(event.uuid);
      }
      for (const uuid of echoedIds) {
        const steer = pendingSteers.get(uuid);
        if (!steer) continue;
        pendingSteers.delete(uuid);
        if (heldResultCount > 0 && event?.type === 'user') {
          textBeforePrompt = totalTextChars;
        }
        turn.onSteerStatus?.(steer.id, 'completed');
      }
      const refusedUuid = typeof event?.refused_user_message_uuid === 'string' ? event.refused_user_message_uuid : '';
      if (refusedUuid && pendingSteers.has(refusedUuid)) {
        const steer = pendingSteers.get(refusedUuid)!;
        pendingSteers.delete(refusedUuid);
        turn.onSteerStatus?.(steer.id, 'declined');
      }
    };

    const sendPrompt = (content: UserMessage['content'], options?: { priority?: 'now' | 'next' | 'later'; uuid?: `${string}-${string}-${string}-${string}-${string}` }) => {
      textBeforePrompt = totalTextChars;
      stream.push({
        type: 'user',
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: 'user', content },
        ...(options?.priority ? { priority: options.priority } : {}),
        ...(options?.uuid ? { uuid: options.uuid } : {}),
      });
    };
    const appendText = (text: string) => {
      totalTextChars += text.length;
      answer += text;
      turn.onText(text);
    };
    try {
      turn.signal.throwIfAborted();
      if (mcp && !previous) {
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
      const activeQuery = query;
      unregisterInterrupt = turn.registerInterruptHandler?.(async () => {
        steersClosed = true;
        await activeQuery.interrupt().catch(() => undefined);
      }) || undefined;
      unregisterSteer = turn.registerSteerHandler?.(async steer => {
        if (steersClosed || stream.closed || turn.signal.aborted) return 'declined';
        const trimmed = steer.text.trim();
        // Slash commands expand only on their own turn in Claude Code.
        if (trimmed.startsWith('/') && !/^\/[^\s/]*\//u.test(trimmed)) return 'declined';
        const contentBlocks: Exclude<UserMessage['content'], string> = [{ type: 'text', text: steer.text }];
        if (steer.attachments?.length) {
          for (const file of steer.attachments) {
            try {
              const { name, mimeType, bytes } = await readNativeAttachment(file);
              if (isInlineImage(mimeType)) {
                contentBlocks.push({
                  type: 'image',
                  source: { type: 'base64', media_type: mimeType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp', data: bytes.toString('base64') },
                });
              } else if (mimeType === 'application/pdf') {
                contentBlocks.push({ type: 'document', source: { type: 'base64', media_type: mimeType, data: bytes.toString('base64') }, title: name });
              } else if (isInlineText(mimeType)) {
                contentBlocks.push({ type: 'text', text: 'Attachment ' + name + '\n' + bytes.toString('utf8') });
              } else if (turn.context && file.path) {
                contentBlocks.push({ type: 'text', text: 'Attached file: ' + JSON.stringify(file.path) });
              }
            } catch {
              return 'declined';
            }
          }
        }
        if (steersClosed || stream.closed || turn.signal.aborted) return 'declined';
        const steerUuid = randomUUID();
        pendingSteers.set(steerUuid, { id: steer.id, direct: steer.direct !== false, queuedAt: Date.now() });
        sendPrompt(contentBlocks, { priority: 'next', uuid: steerUuid });
        scheduleSteerBackgroundMoves(steer.direct !== false);
        return 'accepted';
      }) || undefined;

      let lastRejectedLimit: { rateLimitType: string; resetAt?: number } | undefined;
      // Returning from a for-await loop would call query.return() and close
      // the SDK stream as soon as the first EterX turn finished.
      for (;;) {
        const next = await query.next();
        if (next.done) break;
        const event = next.value;
        turn.signal.throwIfAborted();
        reconcileSteerEvent(event);
        if (event.type === 'user' && event.parent_tool_use_id == null && Array.isArray(event.message?.content)) {
          for (const block of event.message.content as any[]) {
            if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
              activeForegroundTools.delete(block.tool_use_id);
            }
          }
        }
        if (event.type === 'system' && event.subtype === 'init' && mcp) {
          const status = event.mcp_servers?.find(server => server.name === 'eterx')?.status;
          if (status && ['failed', 'disabled', 'needs-auth'].includes(status)) {
            throw new NativeProviderTurnFailure('Claude Code could not connect to the EterX tools for this turn.');
          }
        } else if (event.type === 'stream_event' && event.parent_tool_use_id == null && event.event.type === 'content_block_start') {
          const startedBlock = (event.event as any).content_block;
          if (startedBlock?.type === 'tool_use' && startedBlock.id && startedBlock.name) {
            if (!activeForegroundTools.has(startedBlock.id)) {
              activeForegroundTools.set(startedBlock.id, { name: startedBlock.name, startedAt: Date.now(), backgrounded: false, moving: false });
              if (pendingSteers.size > 0) scheduleSteerBackgroundMoves(Array.from(pendingSteers.values()).some(s => s.direct));
            }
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
            hasDeltas = false;
            continue;
          }
          acceptPrompt();
          const msgUsage = event.message.usage as any;
          if (msgUsage) {
            const iterations: any[] | undefined = Array.isArray(msgUsage.iterations) ? msgUsage.iterations : undefined;
            const latestIter = iterations?.findLast((i: any) => i?.type === 'message') ?? msgUsage;
            const counts = acpTokenCounts(msgUsage);
            if (counts && event.message.id) calls.set(event.message.id, counts);
            const latest = acpTokenCounts(latestIter);
            if (latest?.prompt_tokens !== undefined) {
              latestUsage = latest;
              latestContext = latest.prompt_tokens + (latest.completion_tokens ?? 0);
              turn.onContext?.(latestContext, undefined, latest);
            }
          }
          for (const block of event.message.content) {
            if (block.type === 'tool_use') {
              answer = '';
              if (block.id && block.name) {
                if (!activeForegroundTools.has(block.id)) {
                  activeForegroundTools.set(block.id, { name: block.name, startedAt: Date.now(), backgrounded: false, moving: false });
                }
                if (pendingSteers.size > 0) scheduleSteerBackgroundMoves(Array.from(pendingSteers.values()).some(s => s.direct));
              }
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
            turn.onLimits?.([...limits.values()]);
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
          const baseModelId = turn.model.id.replace(/\[1m\]$/i, '');
          const contextWindow = modelUsage[turn.model.id]?.contextWindow || modelUsage[baseModelId]?.contextWindow || totals.at(-1)?.contextWindow;
          if (contextWindow && latestContext) turn.onContext?.(latestContext, contextWindow, latestUsage);
          // SDK model totals cover the entire query, even after a continuation.
          // Some versions supply only prompt totals or repeated assistant snapshots.
          let perPrompt: NativeCounts | undefined;
          for (const counts of calls.values()) perPrompt = sumNativeCalls(perPrompt, counts);
          calls.clear();
          promptTotals = sumNativeCalls(promptTotals, mergeNativeTotals(acpTokenCounts(event.usage), perPrompt));
          let queryTotals: NativeCounts | undefined;
          for (const row of totals) queryTotals = sumNativeCalls(queryTotals, acpTokenCounts(row));
          const turnTotals = previous ? nativeTurnDelta(queryTotals, baseline) : queryTotals;
          // Some versions reset modelUsage on each input. If the assistant
          // snapshots independently cover more input than the difference,
          // use this turn's receipts instead of undercounting the new prompt.
          const reset = previous && perPrompt && turnTotals && perPrompt.prompt_tokens > turnTotals.prompt_tokens
            && promptTotals?.prompt_tokens === queryTotals?.prompt_tokens;
          const usage = reset ? mergeNativeTotals(promptTotals, queryTotals) : mergeNativeTotals(turnTotals, promptTotals);
          // If a live human steer was pushed into this open query and Claude
          // hasn't started answering it yet, hold this result so it finishes
          // in the same live process/MCP session (just like T3's heldResult).
          if (!stoppedEarly && event.subtype === 'success' && pendingSteers.size > 0 && heldResultCount < MAX_HELD_RESULTS && !turn.signal.aborted) {
            heldResultCount += 1;
            hasDeltas = false;
            assistantError = undefined;
            sessionId = event.session_id;
            continue;
          }
          if (!await turn.continueIfIncomplete(stoppedEarly)) {
            steersClosed = true;
            for (const steer of pendingSteers.values()) {
              turn.onSteerStatus?.(steer.id, 'completed');
            }
            pendingSteers.clear();
            stream.sessionId = event.session_id;
            if (conversation) conversation.session.totals = queryTotals;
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
      steersClosed = true;
      unregisterSteer?.();
      unregisterInterrupt?.();
      for (const steer of pendingSteers.values()) {
        turn.onSteerStatus?.(steer.id, turn.signal.aborted ? 'cancelled' : 'declined');
      }
      pendingSteers.clear();
      turn.signal.removeEventListener('abort', abort);
      stream.gate.signal = undefined;
      if (!conversation) stream.dispose();
    }
  },
};
