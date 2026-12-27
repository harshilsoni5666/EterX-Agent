import { NextRequest, NextResponse } from 'next/server';
import { rejectCrossOrigin } from '../../agent/_shared';
import { createLiveCatalogRequest, isAvailableCatalogItem } from '../../../../lib/live/catalog-request';
import { readModelThinkingCapabilities } from '../../../../lib/agent/model-thinking-catalog';
import { listGeminiLiveModels, listOpenAIRealtimeModels } from '../../../../lib/live/realtime-catalog';
import type { ModelThinkingCapabilities } from '../../../../lib/agent/model-routing';
import {
  isDeepgramLiveModel,
  normalizeLiveProvider,
} from '../../../../lib/live/live-provider';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type CatalogModel = { id: string; name: string; description?: string; created?: number; tag?: string; thinking?: ModelThinkingCapabilities };

export async function POST(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  const body = await req.json().catch(() => ({}));
  const provider = normalizeLiveProvider(body?.provider);
  const client = createLiveCatalogRequest(provider.value, body?.key, req.signal, body?.modelId);
  const reply = (models: CatalogModel[], source: string, error?: string, status = 200) => NextResponse.json({
    ok: !error, provider: provider.value, connected: !error && client.hasKey,
    source, models, updatedAt: Date.now(), ...(error ? { error } : {}),
    connectionStatus: error ? 'unavailable' : 'catalog-loaded',
  }, { status });
  if (provider.transport === 'model-voice') return reply([], 'configured-models', 'Choose a model from a connected provider in the chat picker.', 400);
  if (!client.hasKey) return reply([], 'unavailable', `Connect ${provider.label} in Models or add a key in Live settings.`, 400);

  try {
    let models: CatalogModel[] = [];
    let source = 'live';
    if (provider.provider === 'gemini') {
      models = await listGeminiLiveModels(client);
    } else if (provider.provider === 'openai') {
      models = await listOpenAIRealtimeModels(client);
    } else if (provider.provider === 'grok') {
      const payload = await client.request('https://api.x.ai/v1/models');
      if (!Array.isArray(payload?.data)) throw new Error(`${provider.label} returned an invalid model catalog.`);
      models = payload.data.filter((model: any) => isAvailableCatalogItem(model)
        && /^grok-voice(?:-|$)/i.test(String(model.id)))
        .map((model: any) => ({ id: String(model.id).trim(), name: String(model.display_name || model.name || model.id), created: Number(model.created) || 0,
          thinking: readModelThinkingCapabilities(model, 'grok') }));
      models.sort((a, b) => (b.created || 0) - (a.created || 0) || b.id.localeCompare(a.id, undefined, { numeric: true }));
    } else if (provider.provider === 'deepgram') {
      const payload = await client.request('https://api.deepgram.com/v1/models');
      if (!Array.isArray(payload?.stt)) throw new Error('Deepgram returned an invalid listening model catalog.');
      models = payload.stt.filter((model: any) => isAvailableCatalogItem(model) && model.streaming !== false)
        .map((model: any) => ({ id: String(model.canonical_name || model.name || ''), name: String(model.name || model.canonical_name || '') }))
        .filter((model: CatalogModel) => isDeepgramLiveModel(model.id));
    } else if (provider.provider === 'elevenlabs') {
      const agentId = String(body?.agentId || '').trim();
      if (!agentId) {
        // A restricted key need only have agent access, not account-profile access.
        await client.request('https://api.elevenlabs.io/v1/convai/agents?page_size=1');
        if (body?.testOnly === true) return reply([], 'credential-check');
        return reply([], 'agent-configuration', 'Enter an ElevenLabs Agent ID to load its configuration.', 400);
      }
      const agent = await client.request('https://api.elevenlabs.io/v1/convai/agents/' + encodeURIComponent(agentId));
      source = 'agent-configuration';
      models = [{ id: 'agent-default', name: String(agent.name || 'Agent configuration'),
        description: String(agent.conversation_config?.agent?.prompt?.llm || 'Uses the model configured on this agent') }];
    }
    models = Array.from(new Map(models.filter(model => model.id && model.id !== 'auto').map(model => [model.id, model])).values());
    if (!models.length) return reply([], source, `No compatible realtime models were returned by ${provider.label}.`);
    return reply([{ id: 'auto', name: 'Auto (Available provider model)', tag: 'AUTO' }, ...models], source);
  } catch (error) {
    return reply([], 'unavailable', error instanceof Error ? error.message : 'Live model discovery failed.', 502);
  }
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  return POST(new NextRequest(req.url, {
    method: 'POST', headers: req.headers,
    body: JSON.stringify({ provider: url.searchParams.get('provider'), agentId: url.searchParams.get('agentId') }),
  }));
}
