import {
  getModelThinkingOptions,
  normalizeAdvertisedThinkingLevel,
  normalizeMainAgentThinkingLevel,
  normalizeThinkingLevelForModel,
  type MainAgentMode,
  type MainAgentProvider,
  type MainAgentThinkingLevel,
  type ModelThinkingCapabilities,
} from '../agent/model-routing';
import { MODEL_PROVIDER_MODE, modelEntryKey, parseModelEntryKey } from '../agent/model-selector-store';
import { resolveCodexSubscriptionModel, type CodexSubscriptionModelResolution } from '../chatgpt-subscription-client';
import type { ImportOrigin } from './types';

export type ImportedComposerModelSource = 'user' | 'import' | 'default' | 'pending-import';

export type ImportedComposerChatLike = {
  modelSelection?: string;
  importOrigin?: ImportOrigin;
  traceLogs?: any[];
};

export type ResolvedImportedComposerDefaults = {
  status: 'not-applicable' | 'pending' | 'resolved' | 'fallback';
  modelSelection?: string;
  agentMode?: MainAgentMode;
  thinkingLevel?: MainAgentThinkingLevel;
  fastMode?: boolean;
  modelSource?: ImportedComposerModelSource;
  importedSignature?: string;
};

export type CodexModelResolver = (requestedModel: string) => CodexSubscriptionModelResolution;

export function importedSourceSignature(origin: ImportOrigin): string {
  return JSON.stringify([
    origin.provider,
    origin.sourceModel || '',
    origin.sourceThinkingLevel || '',
    origin.sourceFast ?? null,
  ]);
}

export function importedChatHasLocalContinuation(chat?: ImportedComposerChatLike | null): boolean {
  if (!chat) return false;
  if (parseModelEntryKey(chat.modelSelection)) return true;
  const logs = Array.isArray(chat.traceLogs) ? chat.traceLogs : [];
  const latestUserBoundary = logs.findLast((log: any) => log?.type === 'user_action');
  if (latestUserBoundary) {
    const provider = String(latestUserBoundary.selectedModelProvider || '').trim();
    const modelName = String(latestUserBoundary.selectedModelName || latestUserBoundary.selectedModelId || '').trim();
    if (parseModelEntryKey(latestUserBoundary.modelSelection) || (provider && modelName)) return true;
    if (!latestUserBoundary.importedFrom) return true;
  }
  const latestMainModelTrace = logs.findLast((log: any) =>
    log?.type === 'model_selection'
    && !log?.subAgentId
    && !log?.subAgentChatId
    && !log?.auxiliaryRuntime
    && String(log?.provider || '').trim()
    && String(log?.model || '').trim(),
  );
  if (latestMainModelTrace && !latestMainModelTrace.importedFrom) return true;
  return false;
}

const ORDERED_THINKING_FALLBACKS: Partial<Record<MainAgentThinkingLevel, MainAgentThinkingLevel[]>> = {
  max: ['xhigh', 'high'],
  xhigh: ['max', 'high'],
  high: ['xhigh', 'max', 'medium'],
  minimal: ['low', 'off'],
  off: ['minimal', 'low'],
};

export function normalizeImportedThinkingLevel(
  rawLevel: unknown,
  provider: MainAgentProvider,
  modelId: string,
  capabilities: ModelThinkingCapabilities | null | undefined,
  fallbackThinkingLevel: MainAgentThinkingLevel,
): MainAgentThinkingLevel {
  const raw = typeof rawLevel === 'string' ? rawLevel.trim() : '';
  const lower = raw.toLowerCase().replace(/[\s_-]+/g, '-');
  const parsed = normalizeAdvertisedThinkingLevel(raw)
    ?? (lower === 'full' ? 'max' : lower === 'extended' || lower === 'enterprise' ? 'high' : null);
  const options = getModelThinkingOptions(provider, modelId, capabilities);
  if (!parsed) {
    return options.length > 0
      ? normalizeThinkingLevelForModel(capabilities?.defaultLevel ?? fallbackThinkingLevel, provider, modelId, capabilities)
      : normalizeMainAgentThinkingLevel(fallbackThinkingLevel);
  }
  if (options.length === 0) return parsed;
  if (options.some(option => option.id === parsed)) return parsed;
  for (const candidate of ORDERED_THINKING_FALLBACKS[parsed] || []) {
    if (options.some(option => option.id === candidate)) return candidate;
  }
  return normalizeThinkingLevelForModel(parsed, provider, modelId, capabilities);
}

export function resolveImportedComposerDefaults(
  chat: ImportedComposerChatLike | null | undefined,
  fallbackThinkingLevel: MainAgentThinkingLevel,
  resolveSubscription: CodexModelResolver = requested => resolveCodexSubscriptionModel(requested),
): ResolvedImportedComposerDefaults {
  const origin = chat?.importOrigin;
  if (!origin || origin.provider !== 'codex' || !origin.sourceModel) {
    return { status: 'not-applicable' };
  }
  if (importedChatHasLocalContinuation(chat)) {
    return { status: 'not-applicable' };
  }
  const subscription = resolveSubscription(origin.sourceModel);
  if (subscription.status === 'pending') {
    return { status: 'pending', modelSource: 'pending-import' };
  }
  if (subscription.status !== 'available' || !subscription.modelId) {
    return { status: 'fallback', modelSource: 'default' };
  }
  const modelId = subscription.modelId;
  return {
    status: 'resolved',
    modelSelection: modelEntryKey('codex', modelId),
    agentMode: MODEL_PROVIDER_MODE.codex,
    thinkingLevel: normalizeImportedThinkingLevel(
      origin.sourceThinkingLevel,
      'codex',
      modelId,
      subscription.thinking ?? null,
      fallbackThinkingLevel,
    ),
    fastMode: subscription.fastSupported ? origin.sourceFast === true : undefined,
    modelSource: 'import',
    importedSignature: importedSourceSignature(origin),
  };
}

export function shouldApplyImportedComposerDefaults(
  existing: { modelSource?: ImportedComposerModelSource; importedSignature?: string } | undefined,
  resolved: ResolvedImportedComposerDefaults,
): boolean {
  if (resolved.status === 'not-applicable') return false;
  if (!existing) return true;
  if (existing.modelSource === 'user') return false;
  if (resolved.status === 'resolved') {
    if (existing.modelSource !== 'import') return true;
    return existing.importedSignature !== resolved.importedSignature;
  }
  if (resolved.status === 'fallback') {
    return existing.modelSource === 'pending-import' || existing.modelSource === 'import';
  }
  return false;
}
