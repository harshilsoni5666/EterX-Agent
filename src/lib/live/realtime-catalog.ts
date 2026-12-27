import { readModelThinkingCapabilities } from '../agent/model-thinking-catalog';
import { isAvailableCatalogItem, type createLiveCatalogRequest } from './catalog-request';
import { isOpenAIRealtimeModel } from './live-provider';

export async function listOpenAIRealtimeModels(client: ReturnType<typeof createLiveCatalogRequest>) {
  const payload = await client.request('https://api.openai.com/v1/models');
  if (!Array.isArray(payload?.data)) throw new Error('OpenAI returned an invalid model catalog.');
  return (payload.data as any[]).filter(model => isAvailableCatalogItem(model) && isOpenAIRealtimeModel(model.id))
    .map(model => ({ id: String(model.id).trim(), name: String(model.display_name || model.name || model.id),
      created: Number(model.created) || 0, thinking: readModelThinkingCapabilities(model, 'openai') }))
    .sort((a, b) => b.created - a.created || b.id.localeCompare(a.id, undefined, { numeric: true }));
}

/** Only the provider can say which bidirectional models this connection has. */
export async function listGeminiLiveModels(client: ReturnType<typeof createLiveCatalogRequest>) {
  const tokens = new Set<string>();
  const models = [];
  let token = '';
  do {
    const payload = await client.request('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000'
      + (token ? '&pageToken=' + encodeURIComponent(token) : ''));
    if (!Array.isArray(payload?.models)) throw new Error('Gemini returned an invalid model catalog.');
    for (const model of payload.models) {
      if (!isAvailableCatalogItem(model) || !Array.isArray(model.supportedGenerationMethods)
        || !model.supportedGenerationMethods.includes('bidiGenerateContent')) continue;
      models.push({
        id: String(model.name || model.baseModelId || '').replace(/^models\//, ''),
        name: String(model.displayName || model.name || '').replace(/^models\//, ''),
        description: model.description,
        thinking: readModelThinkingCapabilities(model, 'gemini'),
      });
    }
    token = String(payload.nextPageToken || '');
    if (token && (tokens.has(token) || tokens.size >= 99)) throw new Error('Gemini returned an incomplete model catalog. Please retry.');
    tokens.add(token);
  } while (token);
  return models.sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
}
