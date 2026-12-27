import {
  isSubscriptionProvider,
  SUBSCRIPTION_PROVIDER_NAMES,
  type NativeProvider,
  type NativeProviderAccount,
  type NativeProviderSnapshot,
  type SubscriptionProvider,
} from '../native-provider-contract';
import { isModelProvider } from '../agent/model-selector-store';
import type { AntigravityAccount, AntigravityState } from '../antigravity-contract';
import type { ChatGptAccount, ChatGptObservedUsage } from '../chatgpt-subscription-client';
import { codexObservedUsage } from './codex-account';
import { formatResetClock, formatResetsIn, remainingPercent } from './provider-limits';

export const DEFAULT_LIMIT_RESUME_PROMPT = 'Continue where you left off.';

export type UsageLimitClass = 'usage_limit' | 'rate_limit';

export interface StructuredLimitDetails {
  class: UsageLimitClass;
  code?: string;
  provider?: string;
  accountId?: string;
  resetAt?: number | null;
}

export interface DetectedChatLimitFailure {
  failedRunId: string;
  failedAt: number;
  provider: string;
  accountId?: string;
  limitClass: UsageLimitClass;
  limitCode: string;
  message: string;
  resetAt: number | null;
  isWorkspaceSharingLimit: boolean;
  resumable: boolean;
}

export interface ChatLimitRecoveryRecord {
  chatId: string;
  failedRunId: string;
  provider: string;
  accountId?: string;
  limitClass: UsageLimitClass;
  limitCode: string;
  message: string;
  failedAt: number;
  resetAt: number | null;
  autoResume: boolean;
  snoozedUntil: number | null;
  armedAt?: number;
  armedSessionSignature?: string;
  dispatchedForRunId?: string | null;
  lastResumeReason?: 'manual' | 'reset_timer' | 'account_switch' | 'wake';
  lastAttemptAt?: number;
}

export interface ProviderAccountOption {
  provider: SubscriptionProvider;
  accountId: string;
  label: string;
  email?: string | null;
  active: boolean;
  healthy: boolean;
  retryAt?: number | null;
  reason?: string;
}

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  ...SUBSCRIPTION_PROVIDER_NAMES,
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  mistral: 'Mistral',
  groq: 'Groq',
  openrouter: 'OpenRouter',
  deepseek: 'DeepSeek',
  grok: 'Grok',
  cerebras: 'Cerebras',
  together: 'Together',
  fireworks: 'Fireworks',
  sambanova: 'SambaNova',
  perplexity: 'Perplexity',
  deepinfra: 'DeepInfra',
  huggingface: 'Hugging Face',
  nvidia: 'NVIDIA',
  cloudflare: 'Cloudflare',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  vllm: 'vLLM',
  llamacpp: 'llama.cpp',
  novita: 'Novita',
  qwen: 'Qwen',
  mimo: 'MiMo',
  tokenhub: 'TokenHub',
  zai: 'Z.AI',
  kimi: 'Kimi',
  stepfun: 'StepFun',
  minimax: 'MiniMax',
  ollamacloud: 'Ollama Cloud',
  arcee: 'Arcee',
  gmi: 'GMI',
  kilo: 'Kilo',
  opencode: 'OpenCode',
  upstage: 'Upstage',
  custom: 'Custom',
};

const USAGE_LIMIT_PATTERN =
  /\b(?:subscription_sharing_usage_limit_exceeded|insufficient_quota|billing_hard_limit_reached|QUOTA_EXHAUSTED|usage[_\s-]?limit)\b|exceeded your current quota|quota exceeded|reached (?:its|your) .*?\bquota\b|weekly limit|session limit|plan limit/i;

const RATE_LIMIT_PATTERN =
  /\b(?:RESOURCE_EXHAUSTED|rate[_\s-]?limit(?:_exceeded|_reached)?|429|too many requests)\b|limited this request|rate limiting requests|rate-limited/i;

const NON_LIMIT_AUTH_PATTERN =
  /\b(?:cancelled_by_user|stopped by user|authentication_failed|invalid_api_key|api key not valid|sign in again)\b/i;

export function normalizeLimitProvider(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  if (!clean || clean === 'provider') return null;
  if (isSubscriptionProvider(clean)) return clean;
  if (isModelProvider(clean)) return clean;
  return /^[a-z0-9][a-z0-9_-]{0,48}$/.test(clean) ? clean : null;
}

export function formatLimitProviderName(provider: string | null | undefined): string {
  const normalized = normalizeLimitProvider(provider);
  if (!normalized) return '';
  if (normalized in PROVIDER_DISPLAY_NAMES) return PROVIDER_DISPLAY_NAMES[normalized]!;
  return normalized
    .split(/[-_]/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function inferProviderFromLimitText(text: string, fallbackProvider?: string | null): string {
  const normalizedFallback = normalizeLimitProvider(fallbackProvider);
  if (/chatgpt|openai/i.test(text) && /subscription_sharing|chatgpt/i.test(text)) return 'codex';
  if (/antigravity|\bQUOTA_EXHAUSTED\b/i.test(text)) return 'antigravity';
  if (/\bRESOURCE_EXHAUSTED\b/i.test(text)) {
    return normalizedFallback ?? 'antigravity';
  }
  if (/claude code/i.test(text)) return 'claude-code';
  if (/\bcursor\b/i.test(text)) return 'cursor';
  if (/grok build/i.test(text)) return 'grok-build';
  if (normalizedFallback) return normalizedFallback;
  if (/anthropic|\bclaude\b/i.test(text)) return 'anthropic';
  if (/generativelanguage|\bgemini\b/i.test(text)) return 'gemini';
  if (/\bopenai\b/i.test(text)) return 'openai';
  if (/\bgroq\b/i.test(text)) return 'groq';
  if (/\bopenrouter\b/i.test(text)) return 'openrouter';
  if (/\bdeepseek\b/i.test(text)) return 'deepseek';
  if (/\bmistral\b/i.test(text)) return 'mistral';
  if (/\bgrok\b|x\.ai/i.test(text)) return 'grok';
  return 'provider';
}

export function parseResetTimestampFromMessage(
  text: string,
  referenceMs = Date.now(),
): number | null {
  if (!text) return null;

  const isoMatch = text.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)\b/);
  if (isoMatch?.[1]) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed) && parsed > referenceMs - 60_000) return parsed;
  }

  const delayMatch =
    text.match(/(?:resets?|try again|please retry|retry)\s+(?:in|after)\s+([^.)\n]+)/i) ??
    text.match(/retryDelay[^0-9]*([0-9]+(?:\.[0-9]+)?\s*(?:ms|s))/i);
  if (delayMatch?.[1]) {
    let totalMs = 0;
    let matched = false;
    for (const part of delayMatch[1].matchAll(/(\d+(?:\.\d+)?)\s*(d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds|ms|milliseconds?)\b/gi)) {
      const value = Number(part[1]);
      if (!Number.isFinite(value) || value < 0) continue;
      matched = true;
      const unit = part[2]!.toLowerCase();
      if (unit.startsWith('ms') || unit.startsWith('milli')) totalMs += value;
      else if (unit.startsWith('d')) totalMs += value * 86_400_000;
      else if (unit.startsWith('h')) totalMs += value * 3_600_000;
      else if (unit.startsWith('m')) totalMs += value * 60_000;
      else if (unit.startsWith('s')) totalMs += value * 1_000;
    }
    if (matched && totalMs > 0) return Math.round(referenceMs + totalMs);
  }

  const clockMatch = text.match(/\bresets?\s+(?:at\s+)?(\d{1,2}):(\d{2})(?:\s*(am|pm))?\b/i);
  if (clockMatch) {
    let hours = Number(clockMatch[1]);
    const minutes = Number(clockMatch[2]);
    const meridiem = clockMatch[3]?.toLowerCase();
    if (Number.isInteger(hours) && Number.isInteger(minutes) && minutes >= 0 && minutes < 60) {
      if (meridiem === 'pm' && hours >= 1 && hours <= 11) hours += 12;
      else if (meridiem === 'am' && hours === 12) hours = 0;
      if (hours >= 0 && hours <= 23) {
        const candidate = new Date(referenceMs);
        candidate.setHours(hours, minutes, 0, 0);
        if (candidate.getTime() <= referenceMs - 60_000) {
          candidate.setDate(candidate.getDate() + 1);
        }
        return candidate.getTime();
      }
    }
  }

  return null;
}

export function classifyLimitFailureTrace(
  trace: any,
  context?: { defaultProvider?: string | null; failedAt?: number },
): DetectedChatLimitFailure | null {
  if (!trace || typeof trace !== 'object') return null;
  const rawMessage = String(trace.text || trace.detail || trace.data?.error || trace.data?.finalAnswer || trace.data || '').trim();
  const message = rawMessage.replace(/^Agent (?:Execution Failed|Error)\s*:\s*/i, '').trim();
  const structured = trace.limitDetails as Partial<StructuredLimitDetails> | undefined;
  const failedAt =
    typeof trace.endTime === 'number' && Number.isFinite(trace.endTime)
      ? trace.endTime
      : typeof trace.timestamp === 'number' && Number.isFinite(trace.timestamp)
        ? trace.timestamp
        : context?.failedAt ?? Date.now();
  const failedRunId = String(trace.runId || trace.turnId || trace.id || `limit:${failedAt}`).trim();

  if (structured && (structured.class === 'usage_limit' || structured.class === 'rate_limit')) {
    const code = String(structured.code || structured.class).trim();
    const provider =
      normalizeLimitProvider(structured.provider) ??
      inferProviderFromLimitText(message, context?.defaultProvider);
    const resetAt =
      typeof structured.resetAt === 'number' && Number.isFinite(structured.resetAt) && structured.resetAt > 0
        ? structured.resetAt
        : parseResetTimestampFromMessage(message, failedAt);
    return {
      failedRunId,
      failedAt,
      provider,
      ...(structured.accountId ? { accountId: String(structured.accountId) } : {}),
      limitClass: structured.class,
      limitCode: code,
      message: message || 'Usage limit reached for the active session.',
      resetAt,
      isWorkspaceSharingLimit: code === 'subscription_sharing_usage_limit_exceeded',
      resumable: true,
    };
  }

  if (!message || NON_LIMIT_AUTH_PATTERN.test(message)) return null;
  const isUsage = USAGE_LIMIT_PATTERN.test(message);
  const isRate = !isUsage && RATE_LIMIT_PATTERN.test(message);
  if (!isUsage && !isRate) return null;

  const provider = inferProviderFromLimitText(message, context?.defaultProvider);
  const resetAt = parseResetTimestampFromMessage(message, failedAt);
  const isWorkspaceSharingLimit =
    /subscription_sharing_usage_limit_exceeded|EterX.?s app limit/i.test(message);
  const limitCode = isWorkspaceSharingLimit
    ? 'subscription_sharing_usage_limit_exceeded'
    : /\bQUOTA_EXHAUSTED\b|reached its Antigravity quota/i.test(message)
      ? 'QUOTA_EXHAUSTED'
      : /\bRESOURCE_EXHAUSTED\b/.test(message)
        ? 'RESOURCE_EXHAUSTED'
        : isUsage
          ? 'usage_limit'
          : 'rate_limit_exceeded';

  return {
    failedRunId,
    failedAt,
    provider,
    limitClass: isUsage ? 'usage_limit' : 'rate_limit',
    limitCode,
    message,
    resetAt,
    isWorkspaceSharingLimit,
    resumable: true,
  };
}

function isMainChatBoundaryOrTerminal(log: any): boolean {
  if (!log || typeof log !== 'object') return false;
  if (log.subAgentId || log.subAgentChatId) return false;
  if (log.subAgent && log.subAgent !== 'Main') return false;
  return true;
}

export function extractLatestLimitFailureFromLogs(
  logs: readonly any[],
  defaultProvider?: string | null,
): DetectedChatLimitFailure | null {
  if (!Array.isArray(logs) || logs.length === 0) return null;

  for (let i = logs.length - 1; i >= 0; i--) {
    const log = logs[i];
    if (!isMainChatBoundaryOrTerminal(log)) continue;

    if (log.type === 'user_action') {
      if (log._hiddenRecoveredBoundary || log._recoveredBoundary) continue;
      // User already sent a newer message cleanly without any terminal failure after it.
      return null;
    }

    if (
      (log.type === 'done' || (log.type === 'answer' && log.final === true)) &&
      log.status !== 'failed' &&
      log.mainTurnTerminal === true
    ) {
      return null;
    }

    if (
      log.type === 'error' ||
      (log.type === 'agent_status' && (log.status === 'failed' || log.mainTurnTerminal === true))
    ) {
      if (log.status === 'stopped' || log.status === 'completed') return null;
      return classifyLimitFailureTrace(log, { defaultProvider });
    }
  }

  return null;
}

export function formatLimitFailureHeadline(
  failure: Pick<DetectedChatLimitFailure, 'provider' | 'limitClass'> & {
    limitCode?: string;
    isWorkspaceSharingLimit?: boolean;
  },
): string {
  const isWorkspaceSharing =
    failure.isWorkspaceSharingLimit ??
    failure.limitCode === 'subscription_sharing_usage_limit_exceeded';
  if (isWorkspaceSharing) return 'ChatGPT sharing limit reached';
  const name = formatLimitProviderName(failure.provider);
  if (failure.limitClass === 'usage_limit') {
    return name ? `${name} usage limit reached` : 'Usage limit reached';
  }
  return name ? `${name} rate limit reached` : 'Rate limit reached';
}

export function formatLimitCompactTitle(
  failure: Pick<DetectedChatLimitFailure, 'limitClass'> & {
    limitCode?: string;
    isWorkspaceSharingLimit?: boolean;
  },
): string {
  if (failure.limitClass === 'usage_limit') return 'Usage limit reached';
  return 'Rate limit reached';
}

export function formatResetClockLabel(
  resetAt: number | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (!resetAt || !Number.isFinite(resetAt) || resetAt <= 0) return null;
  const clock = formatResetClock(resetAt, nowMs);
  return clock ? `Resets ${clock}` : formatResetsIn(resetAt, nowMs);
}

export function formatResetSummary(
  resetAt: number | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (!resetAt || !Number.isFinite(resetAt) || resetAt <= 0) return null;
  const inLabel = formatResetsIn(resetAt, nowMs);
  const atLabel = formatResetClock(resetAt, nowMs);
  if (inLabel && atLabel && resetAt > nowMs) return `${inLabel} (${atLabel})`;
  return inLabel ?? atLabel;
}

export function resolveProviderResetAt(
  provider: string,
  accountId: string | undefined,
  sources: {
    chatgpt?: { accounts?: ChatGptAccount[]; usage?: ChatGptObservedUsage | null; activeAccountId?: string | null } | null;
    antigravity?: AntigravityState | null;
    native?: NativeProviderSnapshot | null;
  },
  nowMs = Date.now(),
): number | null {
  if (provider === 'codex') {
    const targetId = accountId || sources.chatgpt?.activeAccountId;
    const acct = targetId ? sources.chatgpt?.accounts?.find(item => item.id === targetId) : undefined;
    const usage = acct ? codexObservedUsage(acct, sources.chatgpt?.activeAccountId, sources.chatgpt?.usage)
      : targetId === sources.chatgpt?.activeAccountId ? sources.chatgpt?.usage : null;
    if (!usage) return null;
    const exhaustedWindowResets = (usage.windows ?? [])
      .filter(w => remainingPercent(w.usedPercent) <= 0 && w.resetsAt && w.resetsAt > nowMs)
      .map(w => w.resetsAt!);
    if (exhaustedWindowResets.length > 0) return Math.min(...exhaustedWindowResets);
    if (usage.retryAt && usage.retryAt > nowMs) return usage.retryAt;
    return null;
  }

  if (provider === 'antigravity') {
    const targetId = accountId || sources.antigravity?.activeAccountId;
    const acct = targetId ? sources.antigravity?.accounts.find(item => item.id === targetId) : undefined;
    if (!acct) return null;
    if (acct.limit?.retryAt && acct.limit.retryAt > nowMs) return acct.limit.retryAt;
    if (acct.limits?.status === 'ready') {
      const exhausted = acct.limits.windows
        .filter(w => remainingPercent(w.usedPercent) <= 0 && w.resetsAt && w.resetsAt > nowMs)
        .map(w => w.resetsAt!);
      if (exhausted.length > 0) return Math.min(...exhausted);
    }
    return null;
  }

  if (provider === 'claude-code' || provider === 'cursor' || provider === 'grok-build') {
    const status = sources.native?.providers[provider as NativeProvider];
    const targetId = accountId || status?.activeAccountId;
    const acct = targetId ? status?.accounts.find(item => item.id === targetId) : undefined;
    if (!acct) return null;
    if (acct.limit?.retryAt && acct.limit.retryAt > nowMs) return acct.limit.retryAt;
    const exhaustedAll = (acct.limits ?? [])
      .filter(w => remainingPercent(w.usedPercent) <= 0 && w.resetsAt && w.resetsAt > nowMs);
    const exhaustedGlobal = exhaustedAll.filter(w => !w.id?.startsWith('scoped:'));
    const exhausted = (exhaustedGlobal.length ? exhaustedGlobal : exhaustedAll).map(w => w.resetsAt!);
    if (exhausted.length > 0) return Math.min(...exhausted);
    return null;
  }

  return null;
}

export function isSubscriptionAccountHealthy(
  provider: string,
  accountId: string,
  sources: {
    chatgpt?: { accounts?: ChatGptAccount[]; usage?: ChatGptObservedUsage | null; activeAccountId?: string | null } | null;
    antigravity?: AntigravityState | null;
    native?: NativeProviderSnapshot | null;
  },
  nowMs = Date.now(),
): { healthy: boolean; retryAt?: number | null; reason?: string } {
  if (provider === 'codex') {
    const acct = sources.chatgpt?.accounts?.find(item => item.id === accountId);
    if (!acct || acct.status !== 'connected') {
      return { healthy: false, reason: 'Account is not connected' };
    }
    const usage = codexObservedUsage(acct, sources.chatgpt?.activeAccountId, sources.chatgpt?.usage);
    if (usage?.retryAt && usage.retryAt > nowMs) {
      return { healthy: false, retryAt: usage.retryAt, reason: 'Account is temporarily limited' };
    }
    if (usage && (usage.status === 'plan-limit' || usage.status === 'ineligible' || usage.status === 'unavailable') && !usage.retryAt) {
      if (nowMs - usage.observedAt < 5 * 60_000) {
        return { healthy: false, reason: 'Account reported a plan restriction' };
      }
    }
    if (usage?.windows?.length && usage.windows.some(w => remainingPercent(w.usedPercent) <= 0 && (!w.resetsAt || w.resetsAt > nowMs))) {
      const nextReset = Math.min(...usage.windows.filter(w => w.resetsAt && w.resetsAt > nowMs).map(w => w.resetsAt!));
      return { healthy: false, retryAt: Number.isFinite(nextReset) ? nextReset : null, reason: 'Quota window is full' };
    }
    return { healthy: true };
  }

  if (provider === 'antigravity') {
    const acct = sources.antigravity?.accounts.find(item => item.id === accountId);
    if (!acct || !acct.connected) {
      return { healthy: false, reason: 'Account is not connected' };
    }
    if (acct.limit?.retryAt && acct.limit.retryAt > nowMs) {
      return { healthy: false, retryAt: acct.limit.retryAt, reason: 'Quota cooldown active' };
    }
    if (acct.limits?.status === 'ready' && acct.limits.windows.length > 0) {
      const allEmpty = acct.limits.windows.every(w => remainingPercent(w.usedPercent) <= 0);
      if (allEmpty) {
        return { healthy: false, reason: 'All Antigravity quota windows are exhausted' };
      }
    }
    return { healthy: true };
  }

  if (provider === 'claude-code' || provider === 'cursor' || provider === 'grok-build') {
    const status = sources.native?.providers[provider as NativeProvider];
    const acct = status?.accounts.find(item => item.id === accountId);
    if (!acct || !acct.connected) {
      return { healthy: false, reason: 'Account is not connected' };
    }
    if (acct.limit?.retryAt && acct.limit.retryAt > nowMs) {
      return { healthy: false, retryAt: acct.limit.retryAt, reason: 'Account cooldown active' };
    }
    if (acct.limit && acct.limit.kind === 'plan' && !acct.limit.retryAt && nowMs - acct.limit.observedAt < 5 * 60_000) {
      return { healthy: false, reason: 'Account reported a plan limit' };
    }
    if (acct.limits?.length) {
      const globalWindows = acct.limits.filter(w => !w.id?.startsWith('scoped:'));
      const checkWindows = globalWindows.length ? globalWindows : acct.limits;
      const exhausted = checkWindows.filter(w => remainingPercent(w.usedPercent) <= 0 && (!w.resetsAt || w.resetsAt > nowMs));
      if (exhausted.length > 0) {
        const resets = exhausted.filter(w => w.resetsAt && w.resetsAt > nowMs).map(w => w.resetsAt!);
        return { healthy: false, retryAt: resets.length ? Math.min(...resets) : null, reason: 'Quota window is full' };
      }
    }
    return { healthy: true };
  }

  return { healthy: false, reason: 'Provider does not expose session status' };
}

export function listProviderSwitchCandidates(
  provider: string,
  sources: {
    chatgpt?: { accounts?: ChatGptAccount[]; usage?: ChatGptObservedUsage | null; activeAccountId?: string | null } | null;
    antigravity?: AntigravityState | null;
    native?: NativeProviderSnapshot | null;
  },
  nowMs = Date.now(),
): ProviderAccountOption[] {
  if (provider === 'codex') {
    return (sources.chatgpt?.accounts ?? [])
      .filter(acct => acct.status === 'connected')
      .map(acct => {
        const health = isSubscriptionAccountHealthy('codex', acct.id, sources, nowMs);
        return {
          provider: 'codex' as const,
          accountId: acct.id,
          label: acct.label,
          email: acct.email,
          active: acct.id === sources.chatgpt?.activeAccountId,
          healthy: health.healthy,
          retryAt: health.retryAt,
          reason: health.reason,
        };
      });
  }

  if (provider === 'antigravity') {
    return (sources.antigravity?.accounts ?? [])
      .filter(acct => acct.connected)
      .map((acct: AntigravityAccount) => {
        const health = isSubscriptionAccountHealthy('antigravity', acct.id, sources, nowMs);
        return {
          provider: 'antigravity' as const,
          accountId: acct.id,
          label: acct.label,
          active: acct.id === sources.antigravity?.activeAccountId,
          healthy: health.healthy,
          retryAt: health.retryAt,
          reason: health.reason,
        };
      });
  }

  if (provider === 'claude-code' || provider === 'cursor' || provider === 'grok-build') {
    const status = sources.native?.providers[provider as NativeProvider];
    return (status?.accounts ?? [])
      .filter((acct: NativeProviderAccount) => acct.connected)
      .map((acct: NativeProviderAccount) => {
        const health = isSubscriptionAccountHealthy(provider, acct.id, sources, nowMs);
        return {
          provider: provider as SubscriptionProvider,
          accountId: acct.id,
          label: acct.label,
          active: acct.id === status?.activeAccountId,
          healthy: health.healthy,
          retryAt: health.retryAt,
          reason: health.reason,
        };
      });
  }

  return [];
}

export function buildProviderSessionSignature(
  provider: string,
  sources: {
    chatgpt?: { accounts?: ChatGptAccount[]; usage?: ChatGptObservedUsage | null; activeAccountId?: string | null } | null;
    antigravity?: AntigravityState | null;
    native?: NativeProviderSnapshot | null;
  },
  nowMs = Date.now(),
): string {
  if (provider === 'codex') {
    const activeId = sources.chatgpt?.activeAccountId || '';
    if (!activeId) return 'codex:none';
    const health = isSubscriptionAccountHealthy('codex', activeId, sources, nowMs);
    const acct = sources.chatgpt?.accounts?.find(a => a.id === activeId);
    const connected = acct?.status === 'connected';
    return `codex:${activeId}:${connected ? 'connected' : 'disconnected'}:${health.healthy ? 'healthy' : 'limited'}`;
  }

  if (provider === 'antigravity') {
    const activeId = sources.antigravity?.activeAccountId || '';
    if (!activeId) return 'antigravity:none';
    const health = isSubscriptionAccountHealthy('antigravity', activeId, sources, nowMs);
    const acct = sources.antigravity?.accounts.find(a => a.id === activeId);
    return `antigravity:${activeId}:${acct?.connected ? 'connected' : 'disconnected'}:${health.healthy ? 'healthy' : 'limited'}`;
  }

  if (provider === 'claude-code' || provider === 'cursor' || provider === 'grok-build') {
    const status = sources.native?.providers[provider as NativeProvider];
    const activeId = status?.activeAccountId || '';
    if (!activeId) return `${provider}:none`;
    const health = isSubscriptionAccountHealthy(provider, activeId, sources, nowMs);
    const acct = status?.accounts.find(a => a.id === activeId);
    return `${provider}:${activeId}:${acct?.connected ? 'connected' : 'disconnected'}:${health.healthy ? 'healthy' : 'limited'}`;
  }

  return `${provider}:static`;
}

export function shouldAutoResumeOnReset(
  recovery: ChatLimitRecoveryRecord | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!recovery || !recovery.autoResume) return false;
  if (recovery.dispatchedForRunId === recovery.failedRunId) return false;
  if (recovery.snoozedUntil && recovery.snoozedUntil > nowMs) return false;
  if (!recovery.resetAt || recovery.resetAt > nowMs) return false;
  return true;
}

export function evaluateAccountChangeAutoResume(input: {
  recovery: ChatLimitRecoveryRecord;
  sources: {
    chatgpt?: { accounts?: ChatGptAccount[]; usage?: ChatGptObservedUsage | null; activeAccountId?: string | null } | null;
    antigravity?: AntigravityState | null;
    native?: NativeProviderSnapshot | null;
  };
  nowMs?: number;
}): { shouldResume: boolean; nextSessionSignature: string; newAccountId?: string } {
  const nowMs = input.nowMs ?? Date.now();
  const { recovery, sources } = input;
  const nextSignature = buildProviderSessionSignature(recovery.provider, sources, nowMs);
  if (!recovery.autoResume || recovery.dispatchedForRunId === recovery.failedRunId) {
    return { shouldResume: false, nextSessionSignature: nextSignature };
  }

  const parts = nextSignature.split(':');
  const activeId = parts[1];
  const connected = parts[2] === 'connected';
  const healthy = parts[3] === 'healthy';
  if (!activeId || activeId === 'none' || !connected || !healthy) {
    return { shouldResume: false, nextSessionSignature: nextSignature };
  }

  // Respect an explicit user snooze only when it was NOT just "Snooze until reset" on the old session.
  const isCustomSnooze =
    Boolean(recovery.snoozedUntil && recovery.snoozedUntil > nowMs) &&
    recovery.snoozedUntil !== recovery.resetAt;
  if (isCustomSnooze) {
    return { shouldResume: false, nextSessionSignature: nextSignature };
  }

  const prevSignature = recovery.armedSessionSignature;
  const switchedToDifferentAccount = Boolean(recovery.accountId && activeId !== recovery.accountId);
  const signatureChangedToHealthy = Boolean(
    prevSignature &&
      prevSignature !== nextSignature &&
      nextSignature.endsWith(':connected:healthy'),
  );

  // If the account just switched away from the limited one OR transitioned from limited/disconnected -> healthy:
  if (switchedToDifferentAccount || signatureChangedToHealthy) {
    return {
      shouldResume: true,
      nextSessionSignature: nextSignature,
      newAccountId: activeId,
    };
  }

  return { shouldResume: false, nextSessionSignature: nextSignature };
}
