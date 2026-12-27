import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { discoverProviderModels } from '../../../../lib/provider-model-discovery';
import {
  getRuntimeApiKeyStatus, getRuntimeApiKeyValues as savedApiKeyValues, type RuntimeApiKeyProvider,
} from '../../../../lib/agent/runtime-api-keys';
import type { MainAgentProvider } from '../../../../lib/agent/model-routing';
import { isModelProvider } from '../../../../lib/agent/model-selector-store';
import { getRuntimeProviderBaseURLs, normalizeProviderBaseURL } from '../../../../lib/agent/provider-runtime';
import { hydrateServerRuntimeSettings } from '../../../../lib/agent/server-runtime-hydration';
import { getStoredRuntimeSettingsRevision, readStoredRuntimeSettings } from '../../../../lib/agent/runtime-settings-store';
import { rejectCrossOrigin } from '../../agent/_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type ModelCacheEntry = {
  payload: { ok: true; updatedAt: number; providers: Awaited<ReturnType<typeof discoverProviderModels>> };
  json: string;
  etag: string;
  freshUntil: number;
  staleUntil: number;
};

const MODEL_CACHE_FRESH_MS = 30_000;
const MODEL_CACHE_STALE_MS = 5 * 60_000;
const modelRouteGlobals = globalThis as typeof globalThis & {
  __eterxModelsRouteCache?: Map<string, ModelCacheEntry>;
  __eterxModelsRouteInFlight?: Map<string, { generation: number; force: boolean; promise: Promise<ModelCacheEntry> }>;
  __eterxModelsRouteGeneration?: Map<string, number>;
  __eterxModelsRoutePostInFlight?: Map<string, Promise<Awaited<ReturnType<typeof discoverProviderModels>>>>;
};
const modelsCache = modelRouteGlobals.__eterxModelsRouteCache ||= new Map<string, ModelCacheEntry>();
const modelsInFlight = modelRouteGlobals.__eterxModelsRouteInFlight ||= new Map();
const modelsGeneration = modelRouteGlobals.__eterxModelsRouteGeneration ||= new Map();
const modelsPostInFlight = modelRouteGlobals.__eterxModelsRoutePostInFlight ||= new Map<string, Promise<Awaited<ReturnType<typeof discoverProviderModels>>>>();

function buildModelCacheEntry(payload: ModelCacheEntry['payload'], now: number): ModelCacheEntry {
  const json = JSON.stringify(payload);
  const etag = `W/"${createHash('sha256').update(json).digest('hex').slice(0, 20)}"`;
  return { payload, json, etag, freshUntil: now + MODEL_CACHE_FRESH_MS, staleUntil: now + MODEL_CACHE_STALE_MS };
}

function modelEtagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const bare = etag.replace(/^W\//, '');
  return header.split(',').some(tag => tag.trim().replace(/^W\//, '') === bare);
}

function respondModelEntry(req: NextRequest, entry: ModelCacheEntry) {
  if (modelEtagMatches(req.headers.get('if-none-match'), entry.etag)) {
    return new NextResponse(null, { status: 304, headers: { 'Cache-Control': 'private, no-cache', ETag: entry.etag } });
  }
  return new NextResponse(entry.json, {
    status: 200,
    headers: { 'Cache-Control': 'private, no-cache', ETag: entry.etag, 'Content-Type': 'application/json' },
  });
}

function hasUsableDiscovery(providers: Awaited<ReturnType<typeof discoverProviderModels>>) {
  return Object.values(providers).some(entry => entry && (!entry.connected || entry.models.length > 0 || entry.source === 'live'));
}

function loadDefaultSavedModels(requested?: string[], force = false) {
  const revision = getStoredRuntimeSettingsRevision();
  const scopeKey = requested?.length ? [...new Set(requested)].sort().join(',') : '*';
  const cacheKey = `${revision}|${scopeKey}`;
  const existing = modelsInFlight.get(cacheKey);
  if (existing && (!force || existing.force)) return { cacheKey, inflight: existing.promise };
  const generation = (modelsGeneration.get(cacheKey) ?? 0) + 1;
  modelsGeneration.set(cacheKey, generation);
  const inflight = (async (): Promise<ModelCacheEntry> => {
    const keys: Record<string, string[]> = Object.fromEntries(
      Object.keys(getRuntimeApiKeyStatus()).map(provider => [provider, savedApiKeyValues(provider as RuntimeApiKeyProvider)]),
    );
    const baseURLs: Partial<Record<MainAgentProvider, string>> = getRuntimeProviderBaseURLs();
    const providers = await discoverProviderModels({ keys, baseURLs, providers: requested });
    const now = Date.now();
    const payload = { ok: true as const, updatedAt: now, providers };
    const entry = buildModelCacheEntry(payload, now);
    if (getStoredRuntimeSettingsRevision() === revision && (modelsGeneration.get(cacheKey) ?? 0) === generation && hasUsableDiscovery(providers)) {
      if (modelsCache.size >= 32) {
        const oldest = modelsCache.keys().next().value;
        if (oldest !== undefined) modelsCache.delete(oldest);
      }
      modelsCache.set(cacheKey, entry);
    }
    return entry;
  })().finally(() => {
    if (modelsInFlight.get(cacheKey)?.promise === inflight) modelsInFlight.delete(cacheKey);
  });
  modelsInFlight.set(cacheKey, { generation, force, promise: inflight });
  return { cacheKey, inflight };
}

export async function POST(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  hydrateServerRuntimeSettings();
  const body = await req.json().catch(() => ({}));
  const requested = Array.isArray(body?.providers) ? body.providers.map(String) : undefined;
  // Read the provider pool separately from keys that can only verify one ID.
  const saved = body?.providerKeysOnly === true ? readStoredRuntimeSettings() : null;
  const revision = saved && getStoredRuntimeSettingsRevision();
  const keys: Record<string, string[]> = saved || body?.replaceRuntimeKeys === true ? {} : Object.fromEntries(
    Object.keys(getRuntimeApiKeyStatus()).map(provider => [provider, savedApiKeyValues(provider as RuntimeApiKeyProvider)]),
  );
  const keyInput = saved ? saved.apiKeys : body?.apiKeys;
  for (const [provider, value] of Object.entries(keyInput && typeof keyInput === 'object' ? keyInput : {})) {
    keys[provider] = (Array.isArray(value) ? value : [value]).flatMap(item => String(item || '').split(/[\n,;]+/))
      .map(key => key.trim()).filter(Boolean);
  }
  const baseURLs: Partial<Record<MainAgentProvider, string>> = saved ? {} : getRuntimeProviderBaseURLs();
  const endpoints = saved ? saved.baseURLs : body?.baseURLs;
  for (const [provider, value] of Object.entries(endpoints ?? {})) {
    if (!isModelProvider(provider)) continue;
    const normalized = normalizeProviderBaseURL(provider, value);
    // An incomplete edit must not cause a gateway key to be tried against
    // the provider's default host.
    if (saved && value && !normalized && (!requested?.length || requested.includes(provider))) {
      return NextResponse.json({ ok: false, providers: {} }, { status: 400 });
    }
    baseURLs[provider] = normalized;
  }

  const verifyScopedModels = Boolean(saved && body.verifyScopedModels === true);
  const expectedBaseURL = typeof body?.expectedBaseURL === 'string'
    ? body.expectedBaseURL.trim().replace(/\/+$/, '').toLowerCase()
    : '';
  const discover = () => discoverProviderModels({
    keys, baseURLs,
    modelKeys: verifyScopedModels ? saved?.modelApiKeys : undefined,
    providers: requested,
    verifySavedEndpoint: Boolean(saved),
    expectedBaseURL: body?.expectedBaseURL,
  });
  let providers: Awaited<ReturnType<typeof discoverProviderModels>>;
  if (saved) {
    // Coalesce concurrent saved-catalog POSTs with the same settings revision
    // so picker opens and background refreshes do not hammer upstream APIs twice.
    const scopeKey = requested?.length ? [...new Set(requested)].sort().join(',') : '*';
    const inflightKey = `${revision}|${scopeKey}|${verifyScopedModels ? 1 : 0}|${expectedBaseURL}`;
    let inflight = modelsPostInFlight.get(inflightKey);
    if (!inflight) {
      inflight = discover().finally(() => {
        if (modelsPostInFlight.get(inflightKey) === inflight) modelsPostInFlight.delete(inflightKey);
      });
      modelsPostInFlight.set(inflightKey, inflight);
    }
    providers = { ...(await inflight) };
  } else {
    providers = await discover();
  }
  // A different window may have changed a key while discovery was in flight.
  // A stale response must never repopulate a disconnected provider's cache.
  if (saved && revision !== getStoredRuntimeSettingsRevision()) {
    const current = readStoredRuntimeSettings();
    for (const provider of Object.keys(providers)) {
      if (!isModelProvider(provider)) continue;
      const scopes = (keys?: Record<string, string>) => Object.entries(keys ?? {}).filter(([id]) => id.startsWith(provider + ':'));
      if (JSON.stringify(saved.apiKeys?.[provider]) !== JSON.stringify(current.apiKeys?.[provider]) ||
          JSON.stringify(scopes(saved.modelApiKeys)) !== JSON.stringify(scopes(current.modelApiKeys)) ||
          normalizeProviderBaseURL(provider, saved.baseURLs?.[provider]) !== normalizeProviderBaseURL(provider, current.baseURLs?.[provider])) {
        delete providers[provider];
      }
    }
  }
  return NextResponse.json({ ok: true, updatedAt: Date.now(), providers });
}

export async function GET(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  hydrateServerRuntimeSettings();
  const url = new URL(req.url);
  const requested = url.searchParams.get('providers')?.split(',').map(value => value.trim()).filter(Boolean);
  const force = url.searchParams.get('refresh') === '1';
  const revision = getStoredRuntimeSettingsRevision();
  const scopeKey = requested?.length ? [...new Set(requested)].sort().join(',') : '*';
  const cacheKey = `${revision}|${scopeKey}`;
  const cached = modelsCache.get(cacheKey);
  const now = Date.now();
  if (!force && cached && now < cached.freshUntil) {
    return respondModelEntry(req, cached);
  }
  if (!force && cached && now < cached.staleUntil) {
    void loadDefaultSavedModels(requested, false).inflight.catch(() => {});
    return respondModelEntry(req, cached);
  }
  const { inflight } = loadDefaultSavedModels(requested, force);
  return respondModelEntry(req, await inflight);
}
