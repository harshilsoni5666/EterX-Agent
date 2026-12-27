import path from 'node:path';
import { AsyncResource } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import type { SDKCustomTool, SDKImage, ModelListItem, TokenUsage, Run } from '@cursor/sdk';
import { isConcreteModelId } from '../model-selector-store';
import type { NativeLimitSignal, NativeProviderModel } from '../../native-provider-contract';
import { normalizeAccountEmail } from '../../subscription-account-label';
import { CONTINUE_NATIVE_TASK, effortOptions, isInlineImage, isInlineText, readNativeAttachment, resolveNativeThinkingValue, sanitizedCounts, trustedLoginUrl, waitForNative } from './shared';
import { mergeNativeTotals, sumNativeCalls, type NativeCounts } from './usage';
import { NativeProviderAuthError, NativeProviderTurnFailure, type NativeAdapter, type NativeProfile } from './types';

function sdk() {
  const modules = process.env.ETERX_RUNTIME_MODULES;
  if (modules?.includes('.asar' + path.sep)) {
    const native = path.join(modules.replace('.asar' + path.sep, '.asar.unpacked' + path.sep),
      '@cursor', 'sdk-' + process.platform + '-' + process.arch, 'bin');
    const suffix = process.platform === 'win32' ? '.exe' : '';
    if (existsSync(path.join(native, 'rg' + suffix))) process.env.CURSOR_RIPGREP_PATH = path.join(native, 'rg' + suffix);
    if (existsSync(path.join(native, 'cursorsandbox' + suffix))) process.env.CURSOR_SDK_SANDBOX_BINARY = path.join(native, 'cursorsandbox' + suffix);
  }
  return require('@cursor/sdk') as typeof import('@cursor/sdk');
}
const API = 'https://api2.cursor.sh';
const WEBSITE = 'https://cursor.com';
const credentialStore = (profile: NativeProfile) => new (sdk().FileCredentialStore)(path.join(profile.directory, 'authorization.json'));

function cursorModel(model: ModelListItem): NativeProviderModel {
  const effort = model.parameters?.find(parameter =>
    /^(?:reasoning|thinking|thought)[_-]?(?:effort|level)?$|^effort$/i.test(parameter.id));
  const defaultValue = effort && model.variants?.find(variant => variant.isDefault)?.params?.find(param => param.id === effort.id)?.value;
  return {
    id: model.id, label: model.displayName || model.id,
    ...(effort && {
      effortId: effort.id,
      thinking: effortOptions(
        'cursor',
        model.id,
        effort.values.map(option => ({ value: option.value, label: option.displayName })),
        defaultValue,
      ),
    }),
    capabilities: ['image-input:true'],
  };
}

async function readCursorEmail(apiKey: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const timeout = AbortSignal.timeout(6_000);
    const me = await waitForNative(sdk().Cursor.me({ apiKey }), AbortSignal.any([signal, timeout]));
    return normalizeAccountEmail(me?.userEmail);
  } catch {
    return undefined;
  }
}

async function discover(apiKey: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const [models, email] = await Promise.all([
    waitForNative(sdk().Cursor.models.list({ apiKey }), signal),
    readCursorEmail(apiKey, signal),
  ]);
  signal.throwIfAborted();
  return { models: models.filter(model => isConcreteModelId(model.id)).map(cursorModel), email };
}

async function credential(profile: NativeProfile) {
  let saved;
  try {
    saved = await credentialStore(profile).load();
  } catch {
    throw new NativeProviderAuthError('Sign in to Cursor again in Settings → Subscription.');
  }
  if (!saved?.apiKey || saved.backendUrl !== API || (saved.apiKeyExpiresAtMs && saved.apiKeyExpiresAtMs <= Date.now())) {
    throw new NativeProviderAuthError('Sign in to Cursor again in Settings → Subscription.');
  }
  return saved;
}

function tokens(usage?: Omit<TokenUsage, 'totalTokens'>) {
  if (!usage) return undefined;
  return sanitizedCounts({
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens, cached_tokens: usage.cacheReadTokens,
    cache_write_tokens: usage.cacheWriteTokens, reasoning_tokens: usage.reasoningTokens,
  });
}

function isAuthError(error: unknown) {
  if (error instanceof NativeProviderAuthError) return true;
  const details = error as { code?: string; status?: number } | null;
  const code = typeof details?.code === 'string' ? details.code.toLowerCase() : '';
  return code === 'unauthenticated' || code === 'authentication_error' || details?.status === 401;
}

function cursorLimit(error: unknown): NativeLimitSignal | undefined {
  if (!error || typeof error !== 'object') return;
  const { code, status, retryAfterMs } = error as { code?: string; status?: number; retryAfterMs?: number };
  const normalized = typeof code === 'string' ? code.toLowerCase() : '';
  const isPlan = normalized === 'usage_limit_exceeded' || normalized === 'quota_exceeded' || normalized === 'plan_limit_exceeded';
  const isRate = status === 429 || normalized === 'rate_limit_exceeded' || normalized === 'resource_exhausted' || normalized === 'rate_limited';
  if (!isPlan && !isRate) return;
  return {
    kind: isPlan ? 'plan' : 'request',
    ...(code ? { code } : {}),
    retryAt: typeof retryAfterMs === 'number' && retryAfterMs > 0 ? Date.now() + retryAfterMs : undefined,
  };
}

export const cursorAdapter: NativeAdapter = {
  async signIn(profile, { signal, apiKey, authorize }) {
    const { Cursor } = sdk();
    const result = apiKey ? { apiKey, email: undefined, apiKeyExpiresAtMs: undefined } : await Cursor.auth.login({
      backendUrl: API, websiteUrl: WEBSITE, openBrowser: false, store: null, signal, apiKeyName: 'EterX',
      onLoginUrl(raw) {
        const url = trustedLoginUrl(raw, ['cursor.com', 'www.cursor.com']);
        if (url) authorize(url);
      },
    });
    const inspection = await discover(result.apiKey, signal);
    signal.throwIfAborted();
    await credentialStore(profile).save({
      version: 1, backendUrl: API, apiKey: result.apiKey, createdAtMs: Date.now(),
      ...(result.apiKeyExpiresAtMs !== undefined ? { apiKeyExpiresAtMs: result.apiKeyExpiresAtMs } : {}),
    });
    return { ...inspection, email: normalizeAccountEmail(result.email) ?? inspection.email };
  },
  async inspect(profile, signal) { return discover((await credential(profile)).apiKey, signal); },
  async readIdentity(profile, signal) {
    const email = await readCursorEmail((await credential(profile)).apiKey, signal);
    return { email };
  },
  async signOut(profile) {
    try {
      await sdk().Cursor.auth.logout({ store: credentialStore(profile) });
    } finally {
      await unlink(path.join(profile.directory, 'authorization.json')).catch(() => undefined);
    }
  },
  isAuthError,
  limitFromError: cursorLimit,
  async run(profile, turn) {
    const { Agent, JsonlLocalAgentStore } = sdk();
    const { apiKey } = await credential(profile);
    const images: SDKImage[] = [];
    const texts: string[] = [turn.prompt];
    for (const file of turn.files) {
      const { name, mimeType, bytes } = await readNativeAttachment(file);
      if (isInlineImage(mimeType)) images.push({ data: bytes.toString('base64'), mimeType });
      else if (isInlineText(mimeType)) texts.push('Attachment ' + name + '\n' + bytes.toString('utf8'));
      else if (turn.context && file.path) texts.push('Attached file: ' + JSON.stringify(file.path));
      else throw new Error('Cursor cannot open ' + name + ' in this chat.');
    }
    const effort = resolveNativeThinkingValue('cursor', turn.model, turn.thinking);
    // Cursor gates systemPrompt by account. Load EterX's instructions as an
    // always applied rule in the isolated turn directory.
    const conversation = turn.conversation;
    const previous = conversation?.session.connection?.value;
    if (!conversation?.reused) {
      const rules = path.join(turn.cwd, '.cursor', 'rules');
      await mkdir(rules, { recursive: true, mode: 0o700 });
      await writeFile(path.join(rules, 'eterx.mdc'), '---\nalwaysApply: true\n---\n\n' + turn.systemPrompt,
        { flag: 'wx', mode: 0o600 });
    }
    // SDK callbacks keep the EterX approval and account scope that created them.
    let answer = '';
    const customTools: Record<string, SDKCustomTool> = Object.fromEntries(turn.tools.map(({ name, execute, ...tool }) => [
      name,
      {
        ...tool,
        execute: AsyncResource.bind(async (...args: Parameters<typeof execute>) => {
          answer = '';
          return execute(...args);
        }),
      },
    ]));
    turn.signal.throwIfAborted();
    const options: Parameters<typeof Agent.create>[0] = {
      apiKey, mode: 'agent', tools: turn.tools.length ? ['mcp'] : [],
      model: { id: turn.model.id, ...(effort && turn.model.effortId && { params: [{ id: turn.model.effortId, value: effort }] }) },
      local: { cwd: turn.cwd, store: new JsonlLocalAgentStore(path.join(profile.directory, 'sessions')),
        settingSources: ['project'], customTools, enableAgentRetries: false },
    };
    const openAgent = async () => {
      // Recreate all callbacks with this turn's tool and approval scope.
      if (typeof previous === 'string' && conversation) {
        try {
          const resumed = await Agent.resume(previous, options);
          if (resumed.agentId === previous) return resumed;
          resumed.close();
        } catch (error) {
          turn.signal.throwIfAborted();
          if (isAuthError(error) || cursorLimit(error)) throw error;
        }
        // The local SDK store can be pruned between turns. No input has
        // been sent yet, so a new agent can take the complete transcript.
        conversation.reused = false;
        texts[0] = turn.fullPrompt ?? turn.prompt;
      }
      turn.signal.throwIfAborted();
      return Agent.create(options);
    };
    const agent = await waitForNative(openAgent().then(open => {
      if (turn.signal.aborted) open.close();
      turn.signal.throwIfAborted();
      return open;
    }), turn.signal);
    if (conversation && agent.agentId) {
      // The SDK's existing local store owns the session. Only its ID survives
      // the turn, and the live agent is still closed in finally.
      conversation.session.connection = { value: agent.agentId, dispose() {} };
    }
    let run: Run | undefined;
    const abort = () => { void run?.cancel().catch(() => undefined); };
    turn.signal.addEventListener('abort', abort, { once: true });
    const unregisterInterrupt = turn.registerInterruptHandler?.(() => {
      void run?.cancel().catch(() => undefined);
    });
    const unregisterSteer = turn.registerSteerHandler?.(async steer => {
      if (turn.signal.aborted || !run || typeof run.steer !== 'function' || steer.attachments?.length) {
        return 'declined';
      }
      try {
        const outcome = await run.steer(steer.text);
        if (outcome === 'complete_delivered' || (outcome && typeof outcome === 'object' && outcome.outcome === 'queued')) {
          turn.onSteerStatus?.(steer.id, 'completed');
          return 'accepted';
        }
        return 'declined';
      } catch {
        return 'declined';
      }
    });
    try {
      let usage: ReturnType<typeof tokens>;
      let message: string | { text: string; images: SDKImage[] } = { text: texts.join('\n\n'), images };
      const appendText = (text: string) => {
        answer += text;
        turn.onText(text);
      };
      for (;;) {
        turn.signal.throwIfAborted();
        let sawTextDelta = false;
        let sawThoughtDelta = false;
        const calls = new Map<string, NativeCounts>();
        let turnTotal: NativeCounts | undefined;
        const startedRun = await waitForNative<Run>(agent.send(message, {
          onDelta({ update }) {
            if (turn.signal.aborted) return;
            if (update.type === 'model-call-completed') {
              const measured = tokens(update.usage);
              if (!measured) return;
              calls.set(update.modelCallId, measured);
              if (measured.prompt_tokens !== undefined) {
                turn.onContext?.(measured.prompt_tokens + (measured.completion_tokens ?? 0), undefined, measured);
              }
            } else if (update.type === 'turn-ended') {
              turnTotal = tokens(update.usage);
            } else if (update.type === 'text-delta' && update.text) {
              sawTextDelta = true;
              appendText(update.text);
            } else if (update.type === 'thinking-delta' && update.text) {
              sawThoughtDelta = true;
              turn.onThought?.(update.text);
            } else if (update.type === 'tool-call-started') {
              answer = '';
              turn.onToolActivity();
            }
          },
          onStep({ step }) {
            if (turn.signal.aborted) return;
            if (step.type === 'assistantMessage') {
              if (!sawTextDelta) appendText(step.message.text);
              sawTextDelta = false;
            } else if (step.type === 'thinkingMessage') {
              if (!sawThoughtDelta) turn.onThought?.(step.message.text);
              sawThoughtDelta = false;
            }
          },
        }).then(started => {
          if (turn.signal.aborted) void started.cancel().catch(() => undefined);
          return started;
        }), turn.signal);
        run = startedRun;
        let result;
        try {
          result = await waitForNative(startedRun.wait(), turn.signal);
        } finally {
          if (run === startedRun) run = undefined;
        }
        if (result.status !== 'finished') {
          const limit = cursorLimit(result.error);
          if (limit) {
            turn.onLimit?.(limit);
            throw new NativeProviderTurnFailure('Cursor limited this request. See Usage → Limits for this account.', {
              class: limit.kind === 'plan' ? 'usage_limit' : 'rate_limit',
              code: limit.code ?? (limit.kind === 'plan' ? 'usage_limit' : 'rate_limit'),
              provider: 'cursor',
              accountId: profile.id,
              resetAt: limit.retryAt ?? null,
            });
          }
          if (isAuthError(result.error)) {
            throw new NativeProviderAuthError('Sign in to Cursor again in Settings → Subscription.');
          }
          throw new NativeProviderTurnFailure('Cursor ended the turn before completing it.');
        }
        let callTotal: NativeCounts | undefined;
        for (const counts of calls.values()) callTotal = sumNativeCalls(callTotal, counts);
        const reported = mergeNativeTotals(tokens(result.usage ?? startedRun.usage), turnTotal);
        usage = sumNativeCalls(usage, mergeNativeTotals(reported, callTotal));
        if (!await turn.continueIfIncomplete()) return { text: answer, usage };
        message = CONTINUE_NATIVE_TASK;
      }
    } finally {
      run = undefined;
      unregisterSteer?.();
      unregisterInterrupt?.();
      turn.signal.removeEventListener('abort', abort);
      agent.close();
    }
  },
};
