import {
  normalizeSubscriptionProvider,
  SUBSCRIPTION_PROVIDER_NAMES,
  type NativeProvider,
  type NativeProviderAccount,
  type NativeProviderSnapshot,
  type SubscriptionProvider,
} from '../native-provider-contract';
import type { AntigravityAccount, AntigravityState } from '../antigravity-contract';
import type { ChatGptAccount, ChatGptObservedUsage } from '../chatgpt-subscription-client';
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

const USAGE_LIMIT_PATTERN =
  /\b(?:subscription_sharing_usage_limit_exceeded|QUOTA_EXHAUSTED|usage[_\s-]?limit)\b|reached (?:its|your) .*?\bquota\b|weekly limit|session limit|plan limit/i;

const RATE_LIMIT_PATTERN =
  /\b(?:RESOURCE_EXHAUSTED|rate[_\s-]?limit(?:_exceeded|_reached)?|429|too many requests)\b|limited this request|rate limiting requests/i;

const NON_LIMIT_AUTH_PATTERN =
  /\b(?:cancelled_by_user|stopped by user|authentication_failed|invalid_api_key|api key|billing|insufficient credits|sign in again|reconnect)\b/i;

export function inferProviderFromLimitText(text: string, fallbackProvider?: string | null): string {
  const normalizedFallback = normalizeSubscriptionProvider(fallbackProvider);
  if (/chatgpt|openai/i.test(text) && /subscription_sharing|chatgpt/i.test(text)) return 'codex';
  if (/antigravity|\bQUOTA_EXHAUSTED\b|\bRESOURCE_EXHAUSTED\b/i.test(text)) return 'antigravity';
  if (/claude code/i.test(text)) return 'claude-code';
  if (/\bcursor\b/i.test(text)) return 'cursor';
  if (/grok build/i.test(text)) return 'grok-build';
  return normalizedFallback ?? 'provider';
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

  const delayMatch = text.match(/resets?\s+in\s+([^.)\n]+)/i) ?? text.match(/try again in\s+([^.)\n]+)/i);
  if (delayMatch?.[1]) {
    let totalMs = 0;
    let matched = false;
    for (const part of delayMatch[1].matchAll(/(\d+(?:\.\d+)?)\s*(d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/gi)) {
      const value = Number(part[1]);
      if (!Number.isFinite(value) || value < 0) continue;
      matched = true;
      const unit = part[2]!.toLowerCase();
      if (unit.startsWith('d')) totalMs += value * 86_400_000;
      else if (unit.startsWith('h')) totalMs += value * 3_600_000;
      else if (unit.startsWith('m')) totalMs += value * 60_000;
      else if (unit.startsWith('s')) totalMs += value * 1_000;
    }
    if (matched && totalMs > 0) return Math.round(referenceMs + totalMs);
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
      normalizeSubscriptionProvider(structured.provider) ??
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
      message: message || 'Usage limit reached for the active subscription session.',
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
  const name =
    failure.provider in SUBSCRIPTION_PROVIDER_NAMES
      ? SUBSCRIPTION_PROVIDER_NAMES[failure.provider as SubscriptionProvider]
      : '';
  if (failure.limitClass === 'usage_limit') {
    return name ? `${name} usage limit reached` : 'Usage limit reached';
  }
  return name ? `${name} rate limit reached` : 'Rate limit reached';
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
    const usage = acct.usage ?? (acct.id === sources.chatgpt?.activeAccountId ? sources.chatgpt?.usage : null);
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
