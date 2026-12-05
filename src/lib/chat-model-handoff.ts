import { modelEntryKey, parseModelEntryKey, type ModelSelectorEntry } from './agent/model-selector-store';
import { getAnswerFailureStatus, isFeedTurnBoundary } from './chat-feed-lifecycle';
import { selectMainContextLogs, traceBelongsToUsageChat } from './chat-usage-scope';

export type ChatModelHandoff = {
  fromModel: ModelSelectorEntry;
  toModel: ModelSelectorEntry;
};

function readModel(provider: unknown, model: unknown): ModelSelectorEntry | null {
  if (typeof provider !== 'string' || typeof model !== 'string') return null;
  return parseModelEntryKey(modelEntryKey(provider.trim().toLowerCase(), model));
}

function modelThatRan(boundary: any, activity: any[]): ModelSelectorEntry | null {
  let selectedModel: ModelSelectorEntry | null = null;
  let hasProviderOutput = false;
  for (const log of activity) {
    if (log.auxiliaryRuntime === true || log.phase === 'chat_title') continue;
    if (log.type === 'model_usage') {
      const usedModel = readModel(log.provider, log.model || log.modelId);
      if (usedModel) return usedModel;
    }
    // The worker's live selection trace can precede its new query boundary.
    // That query carries its own applied model on the user action.
    if (log.type === 'model_selection' && log.source !== 'direct-user') {
      selectedModel ??= readModel(log.provider, log.model || log.modelId);
    }
    if (((log.type === 'answer' && !getAnswerFailureStatus(log) && !log.internalGuidanceEnvelope) ||
      (log.type === 'thought_stream' && log.uiOnly === true)) && String(log.text || '').trim()) {
      hasProviderOutput = true;
    }
  }
  if (!hasProviderOutput) return null;
  return selectedModel
    || parseModelEntryKey(boundary.modelSelection)
    || readModel(boundary.selectedModelProvider, boundary.selectedModelName || boundary.selectedModelId);
}

/** Project one divider per executed turn from the same ordered groups the feed renders. */
export function projectChatModelHandoffs(
  groups: any[][],
  chatId: string | null,
  isSubAgentTab: boolean,
): Map<number, ChatModelHandoff> {
  const handoffs = new Map<number, ChatModelHandoff>();
  if (!chatId) return handoffs;
  let previousModel: ModelSelectorEntry | null = null;
  groups.forEach(([boundary], index) => {
    if (!isFeedTurnBoundary(boundary) || boundary._queuedFollowUp === true ||
      !traceBelongsToUsageChat(boundary, chatId)) return;
    const work = groups[index + 1];
    if (!work?.length || isFeedTurnBoundary(work[0])) return;
    const activity = isSubAgentTab
      ? work.filter(log => traceBelongsToUsageChat(log, chatId))
      : selectMainContextLogs(work, chatId);
    const model = modelThatRan(boundary, activity);
    if (!model) return;
    if (previousModel && (previousModel.provider !== model.provider || previousModel.modelId !== model.modelId)) {
      handoffs.set(index, { fromModel: previousModel, toModel: model });
    }
    previousModel = model;
  });
  return handoffs;
}
