import { appStorage } from './client-storage';
import { resolveModelContextWindow } from './agent/model-context-window';
import { modelEntryKey } from './agent/model-selector-store';
import { measureContextHistory, readContextUsageMeter } from './context-usage-meter';
import { contextMeasurementModel, isPendingContextCompaction } from './context-usage-snapshot';
import { contextTraceMatchesBoundary, isContextCompactionLive, isContextTurnBoundary } from './chat-feed-lifecycle';
import { buildChatInstructionPrompt, chatInstructionRevision, type ChatInstruction } from './chat-instructions';
import { estimateContextValueTokens, normalizeContextUsageBreakdown } from './context-usage-breakdown';
import { CONTEXT_BUDGET_REVISIONS_KEY, contextWindowLimitNote, normalizeContextWindow,
  resolveContextWindowBudget, resolveSavedContextBudget } from './context-window-policy';

type Model = { provider: string; modelId: string };
const readPreference = (key: string): any => {
  try { return JSON.parse(appStorage.getItem(key) || '{}') || {}; } catch { return {}; }
};

/** Shared presentation policy for main, worker, and side-chat context meters. */
export function readChatContextUsage({ logs, chatId, draft = '', selectedModel, fallbackModel, running = false, activeRunId, history, chatInstructions }: {
  logs: any[];
  chatId?: string | null;
  draft?: string;
  selectedModel?: Model | null;
  fallbackModel?: Model;
  running?: boolean;
  activeRunId?: string;
  history?: ReturnType<typeof measureContextHistory>;
  chatInstructions?: readonly ChatInstruction[];
}) {
  const measuredHistory = history ?? measureContextHistory(logs);
  const latestModelLog = measuredHistory.latestModelLog;
  const latestModel = latestModelLog?.type === 'context_compaction' && latestModelLog.usage
    ? latestModelLog.usage : latestModelLog;
  const model = selectedModel || (latestModel ? {
    provider: String(latestModel.provider), modelId: String(latestModel.model || latestModel.modelId),
  } : fallbackModel);
  if (!model) return null;
  const meter = readContextUsageMeter(logs, draft, model, measuredHistory, running);
  let { usedTokens, breakdown } = meter;
  const { provider, modelId } = model;
  const latestUsage = meter.latestContextUsage;
  if (chatInstructions) {
    const revision = chatInstructionRevision(chatInstructions);
    const measuredInstructions = breakdown?.instructions ?? Math.max(0, Number(latestUsage?.instructionTokens || 0));
    const matchesSelection = latestUsage?.instructionRevision === revision;
    const activeInstructions = !chatInstructions.length ? 0
      : matchesSelection && measuredInstructions > 0 ? measuredInstructions
        : estimateContextValueTokens(buildChatInstructionPrompt(chatInstructions));
    // While a chat is idle, the provider's last sample may still include a
    // cancelled preset. Reconcile the fixed portion without losing dialogue.
    // Legacy samples counted the instruction block inside the system prompt.
    const legacyInstructions = latestUsage && latestUsage.instructionRevision === undefined
      ? Math.min(activeInstructions, breakdown?.systemPrompt ?? 0) : 0;
    const remainingTokens = Math.max(0, usedTokens - measuredInstructions - legacyInstructions);
    usedTokens = remainingTokens + activeInstructions;
    if (activeInstructions || breakdown?.instructions) {
      const remaining = normalizeContextUsageBreakdown(breakdown ? {
        ...breakdown,
        systemPrompt: Math.max(0, breakdown.systemPrompt - legacyInstructions),
        instructions: 0,
      } : undefined, remainingTokens);
      breakdown = { ...remaining, instructions: activeInstructions };
    }
  }
  const modelMatches = contextMeasurementModel(latestUsage) === contextMeasurementModel(model);
  const discoveredMaximum = normalizeContextWindow(readPreference('eterx_model_context_windows')[modelEntryKey(provider, modelId)]);
  const measuredMaximum = modelMatches ? normalizeContextWindow(latestUsage?.modelContextWindow) : 0;
  const currentTurn = running && contextTraceMatchesBoundary(latestUsage, logs.findLast(isContextTurnBoundary), activeRunId);
  const modelMaximum = (currentTurn || latestUsage?.nativeWindowMeasured ? measuredMaximum || discoveredMaximum : discoveredMaximum || measuredMaximum)
    || resolveModelContextWindow(provider, modelId);
  const savedSettings = readPreference('eterx_settings');
  const override = readPreference('eterx_chat_context_window_overrides')[chatId || ''];
  const revisions = readPreference(CONTEXT_BUDGET_REVISIONS_KEY);
  const savedRevision = Math.max(Number(revisions.global || 0), Number(revisions.chats?.[chatId || ''] || 0));
  const budget = resolveContextWindowBudget(resolveSavedContextBudget(savedSettings, override), modelMaximum);
  const runtimeWindow = normalizeContextWindow(meter.contextWindow);
  const sameBudget = modelMatches && savedRevision <= Number(latestUsage?.contextBudgetRevision || 0);
  const pinned = currentTurn && sameBudget && runtimeWindow > 0;
  let contextWindow = pinned ? Math.min(modelMaximum, runtimeWindow) : budget.configuredContextWindow;
  const candidate = meter.latestCompactionEvent;
  const candidateModel = contextMeasurementModel(candidate);
  const compatible = !candidateModel || candidateModel === contextMeasurementModel(model);
  const recoveryEnded = candidate?.phase === 'failed' && (savedRevision > Number(candidate.contextBudgetRevision || 0)
    || (latestUsage?.contextRequestId && latestUsage.contextRequestId !== candidate.contextRequestId
      && (latestUsage.contextReplaced === true || (latestUsage.configuredContextWindow && runtimeWindow <= latestUsage.configuredContextWindow))));
  const compaction = compatible && !recoveryEnded
    && (!isPendingContextCompaction(candidate) || isContextCompactionLive(candidate, logs, running, activeRunId)) ? candidate : null;
  const recoveryWindow = Math.min(modelMaximum, normalizeContextWindow(compaction?.nextContextWindow));
  const previousWindow = normalizeContextWindow(compaction?.contextWindow);
  // A later payload carries the actual recovery window, including a return to
  // the configured budget after a successful manual compaction.
  if (sameBudget && latestUsage?.configuredContextWindow === budget.configuredContextWindow && runtimeWindow > contextWindow) {
    contextWindow = Math.min(modelMaximum, runtimeWindow);
  } else if (sameBudget && compaction?.phase === 'failed' && (!compaction.contextRequestId
    || compaction.contextRequestId === latestUsage?.contextRequestId)) {
    contextWindow = Math.max(contextWindow, recoveryWindow);
  }
  return {
    ...meter,
    usedTokens,
    breakdown,
    contextWindow,
    contextLimitNote: contextWindowLimitNote(
      pinned && normalizeContextWindow(latestUsage?.configuredContextWindow) ? latestUsage.requestedContextWindow : budget.requestedContextWindow,
      modelMaximum,
    ),
    utilizationPct: contextWindow > 0 ? Math.max(0, Math.min(100, usedTokens / contextWindow * 100)) : 0,
    providerName: provider,
    modelName: modelId,
    compactionInProgress: isPendingContextCompaction(compaction),
    compaction: compaction ? {
      phase: compaction.phase,
      beforeTokens: Number(compaction.beforeTokens || 0),
      beforeTokensEstimated: compaction.beforeTokensEstimated !== false,
      afterTokens: compaction.afterTokens != null && Number.isFinite(Number(compaction.afterTokens))
        ? Number(compaction.afterTokens) : undefined,
      modelProvider: String(compaction.modelProvider || '').trim() || undefined,
      modelName: String(compaction.modelName || '').trim() || undefined,
      failureTier: Number(compaction.failureTier || 0) || undefined,
      nextAttemptTokens: Number(compaction.nextAttemptTokens || 0)
        ? Math.min(Number(compaction.nextAttemptTokens), Math.floor(modelMaximum * 0.96)) : undefined,
      nextContextWindow: previousWindow > 0 && recoveryWindow > previousWindow ? recoveryWindow : undefined,
      summary: String(compaction.summary || '').trim() || undefined,
      timestamp: Number(compaction.timestamp || 0) || undefined,
    } : undefined,
  };
}
