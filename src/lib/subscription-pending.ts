import {
  isAccountModelProvider,
  isModelProvider,
  parseModelEntryKey,
  type SubscriptionProvider,
} from './agent/model-selector-store';
import type { MainAgentProvider } from './agent/model-routing';
import { visibleUserRequest } from './chat-user-payload';
import { SUBSCRIPTION_PROVIDER_NAMES } from './native-provider-contract';

function readProvider(value: unknown): MainAgentProvider | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.toLowerCase();
  if (isModelProvider(normalized)) return normalized;
  return parseModelEntryKey(trimmed)?.provider;
}

function toSubscriptionProvider(provider: unknown): SubscriptionProvider | undefined {
  if (typeof provider !== 'string') return undefined;
  const normalized = provider.trim().toLowerCase();
  return isAccountModelProvider(normalized) ? normalized : undefined;
}

function readBoundaryProvider(boundary: any): MainAgentProvider | undefined {
  if (!boundary || typeof boundary !== 'object') return undefined;
  return parseModelEntryKey(boundary.modelSelection)?.provider
    || readProvider(boundary.selectedModelProvider)
    || parseModelEntryKey(boundary.requestedModelSelection)?.provider
    || readProvider(boundary.requestedModelProvider)
    || readProvider(boundary.provider);
}

function readRuntimeTraceProvider(log: any): MainAgentProvider | undefined {
  if (!log || typeof log !== 'object') return undefined;
  if (log.auxiliaryRuntime === true || log.phase === 'chat_title') return undefined;
  if (log.type === 'model_selection' && log.source !== 'direct-user') {
    return readProvider(log.provider) || readProvider(log.modelProvider);
  }
  if (log.type === 'model_usage' || log.type === 'context_usage') {
    return readProvider(log.provider) || readProvider(log.modelProvider);
  }
  return undefined;
}

function isVisibleStartupPromptBoundary(log: any): boolean {
  if (log?.type !== 'user_action') return false;
  if (log._recoveredBoundary === true && log._hiddenRecoveredBoundary === true && !log.attachments?.length) {
    return false;
  }
  const rawText = [log?.text, log?.prompt, log?.task, log?.message]
    .map(value => String(value || '').trim())
    .find(Boolean);
  const text = rawText ? visibleUserRequest(rawText) : '';
  return Boolean(text || log?.attachments?.length);
}

/**
 * Only the first visible prompt in a conversation owns the subscription startup
 * indicator; later turns and follow-ups fall back to the generic working state.
 */
export function resolveStartupPromptGroupIndex(groups: any[][]): number {
  const firstPromptIndex = groups.findIndex(group => isVisibleStartupPromptBoundary(group?.[0]));
  return firstPromptIndex >= 0 ? firstPromptIndex + 1 : -1;
}

/**
 * Resolve the subscription provider starting a pending turn so the feed can
 * display a provider-specific startup status until live traces arrive.
 */
export function resolveTurnSubscriptionProvider({
  isStartupGroup = true,
  boundary,
  group = [],
  orderedTraceLogs = [],
  fallbackModelSelection,
}: {
  isStartupGroup?: boolean;
  boundary?: any;
  group?: any[];
  orderedTraceLogs?: any[];
  fallbackModelSelection?: string;
}): SubscriptionProvider | undefined {
  if (!isStartupGroup || boundary?.isLive === true) return undefined;

  const boundaryProvider = readBoundaryProvider(boundary);
  if (boundaryProvider) return toSubscriptionProvider(boundaryProvider);

  for (const log of group) {
    const traceProvider = readRuntimeTraceProvider(log);
    if (traceProvider) return toSubscriptionProvider(traceProvider);
  }

  const runId = typeof boundary?.runId === 'string' ? boundary.runId.trim() : '';
  if (runId) {
    for (let index = orderedTraceLogs.length - 1; index >= 0; index -= 1) {
      const candidate = orderedTraceLogs[index];
      if (!candidate || String(candidate.runId || '').trim() !== runId) continue;
      const runProvider = candidate.type === 'user_action'
        ? readBoundaryProvider(candidate)
        : readRuntimeTraceProvider(candidate);
      if (runProvider) return toSubscriptionProvider(runProvider);
    }
  }

  return toSubscriptionProvider(parseModelEntryKey(fallbackModelSelection)?.provider);
}

export function getSubscriptionStartingLabel(provider: SubscriptionProvider): string {
  return `Starting ${SUBSCRIPTION_PROVIDER_NAMES[provider]}`;
}
