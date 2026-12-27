import { NextRequest, NextResponse } from 'next/server';
import { apiKeyPool } from '../../../../lib/agent/api-key-pool';
import type { MainAgentProvider } from '../../../../lib/agent/model-routing';
import {
  getProviderBaseURL,
  getRuntimeProviderBaseURLs,
  normalizeProviderBaseURL,
  OPENAI_COMPATIBLE_PROVIDERS,
} from '../../../../lib/agent/provider-runtime';
import {
  getRuntimeApiKeyStatus,
  getRuntimeApiKeyValues,
  getRuntimeApiRetries,
  getRuntimeModelOverrides,
  isValidProviderKey,
  type RuntimeApiKeyProvider,
} from '../../../../lib/agent/runtime-api-keys';
import {
  readStoredRuntimeSettings,
  updateStoredRuntimeSettings,
} from '../../../../lib/agent/runtime-settings-store';
import { hydrateServerRuntimeSettings } from '../../../../lib/agent/server-runtime-hydration';
import { discoverProviderModels } from '../../../../lib/provider-model-discovery';
import { rejectCrossOrigin } from '../../agent/_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type ApiProviderCategory = 'core' | 'gateways' | 'cloud' | 'local' | 'tools';

type ApiProviderMeta = {
  id: RuntimeApiKeyProvider;
  label: string;
  compactLabel: string;
  category: ApiProviderCategory;
  local: boolean;
  keyHint: string;
  defaultBaseURL: string;
};

const CORE_IDS = new Set<RuntimeApiKeyProvider>(['gemini', 'openai', 'anthropic', 'grok', 'deepseek', 'mistral']);
const GATEWAY_IDS = new Set<RuntimeApiKeyProvider>(['openrouter', 'groq', 'cerebras', 'together', 'fireworks', 'sambanova', 'deepinfra', 'novita', 'kilo', 'opencode', 'custom']);
const LOCAL_IDS = new Set<RuntimeApiKeyProvider>(['ollama', 'lmstudio', 'vllm', 'llamacpp']);
const TOOL_IDS = new Set<RuntimeApiKeyProvider>(['tavily', 'github']);

const KEY_HINTS: Partial<Record<RuntimeApiKeyProvider, string>> = {
  gemini: 'AIza…',
  openai: 'sk-…',
  anthropic: 'sk-ant-…',
  openrouter: 'sk-or-…',
  groq: 'gsk_…',
  deepseek: 'sk-…',
  grok: 'xai-…',
  huggingface: 'hf_…',
  nvidia: 'nvapi-…',
  tavily: 'tvly-…',
  github: 'ghp_…',
  ollama: 'Any token or ollama',
  lmstudio: 'lm-studio',
  vllm: 'token',
  llamacpp: 'local',
};

const ALL_PROVIDER_IDS: readonly RuntimeApiKeyProvider[] = [
  'openai',
  'anthropic',
  'gemini',
  'grok',
  'deepseek',
  'mistral',
  'openrouter',
  'groq',
  'cerebras',
  'together',
  'fireworks',
  'sambanova',
  'perplexity',
  'deepinfra',
  'huggingface',
  'nvidia',
  'cloudflare',
  'novita',
  'qwen',
  'mimo',
  'tokenhub',
  'zai',
  'kimi',
  'stepfun',
  'minimax',
  'ollamacloud',
  'arcee',
  'gmi',
  'kilo',
  'opencode',
  'upstage',
  'ollama',
  'lmstudio',
  'vllm',
  'llamacpp',
  'custom',
  'tavily',
  'github',
];

function providerCategory(id: RuntimeApiKeyProvider): ApiProviderCategory {
  if (CORE_IDS.has(id)) return 'core';
  if (GATEWAY_IDS.has(id)) return 'gateways';
  if (LOCAL_IDS.has(id)) return 'local';
  if (TOOL_IDS.has(id)) return 'tools';
  return 'cloud';
}

function providerMeta(id: RuntimeApiKeyProvider): ApiProviderMeta {
  if (id === 'gemini') {
    return {
      id,
      label: 'Google Gemini',
      compactLabel: 'Gemini',
      category: 'core',
      local: false,
      keyHint: KEY_HINTS.gemini || 'AIza…',
      defaultBaseURL: 'https://generativelanguage.googleapis.com',
    };
  }
  if (id === 'anthropic') {
    return {
      id,
      label: 'Anthropic',
      compactLabel: 'Anthropic',
      category: 'core',
      local: false,
      keyHint: KEY_HINTS.anthropic || 'sk-ant-…',
      defaultBaseURL: getProviderBaseURL('anthropic', {}) || 'https://api.anthropic.com',
    };
  }
  if (id === 'tavily') {
    return {
      id,
      label: 'Tavily Search',
      compactLabel: 'Tavily',
      category: 'tools',
      local: false,
      keyHint: KEY_HINTS.tavily || 'tvly-…',
      defaultBaseURL: 'https://api.tavily.com',
    };
  }
  if (id === 'github') {
    return {
      id,
      label: 'GitHub Token',
      compactLabel: 'GitHub',
      category: 'tools',
      local: false,
      keyHint: KEY_HINTS.github || 'ghp_…',
      defaultBaseURL: 'https://api.github.com',
    };
  }
  const runtimeDef = OPENAI_COMPATIBLE_PROVIDERS[id as keyof typeof OPENAI_COMPATIBLE_PROVIDERS];
  const resolvedDefault = typeof runtimeDef?.baseURL === 'function'
    ? runtimeDef.baseURL()
    : runtimeDef?.baseURL || '';
  return {
    id,
    label: runtimeDef?.label || id,
    compactLabel: runtimeDef?.compactLabel || id,
    category: providerCategory(id),
    local: Boolean(runtimeDef?.local),
    keyHint: KEY_HINTS[id] || 'API key…',
    defaultBaseURL: resolvedDefault,
  };
}

function maskKey(value: string): string {
  const clean = value.trim();
  if (clean.length <= 6) return '••••••';
  if (clean.length <= 12) return `${clean.slice(0, 2)}••••${clean.slice(-2)}`;
  const prefixLen = clean.startsWith('sk-ant-') ? 7 : clean.startsWith('sk-or-') ? 6 : clean.startsWith('AIza') ? 4 : 3;
  return `${clean.slice(0, prefixLen)}••••${clean.slice(-4)}`;
}

function normalizeStoredList(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  return Array.from(
    new Set(
      items
        .flatMap(entry => String(entry || '').split(/[\n,]+/))
        .map(entry => entry.trim())
        .filter(Boolean),
    ),
  );
}

function buildSnapshot() {
  hydrateServerRuntimeSettings();
  const stored = readStoredRuntimeSettings();
  const statuses = getRuntimeApiKeyStatus();
  const baseURLs = getRuntimeProviderBaseURLs();
  const modelOverrides = getRuntimeModelOverrides();
  const pool = apiKeyPool.getPoolStatus();

  const providers = ALL_PROVIDER_IDS.map(id => {
    const meta = providerMeta(id);
    const liveKeys = getRuntimeApiKeyValues(id);
    const storedKeys = normalizeStoredList(stored.apiKeys?.[id]);
    const effectiveKeys = liveKeys.length > 0 ? liveKeys : storedKeys;
    const isModelProviderId = id !== 'tavily' && id !== 'github';
    const overrideBase = isModelProviderId ? (baseURLs[id as MainAgentProvider] ?? stored.baseURLs?.[id] ?? '') : '';
    const overrideModel = isModelProviderId ? (modelOverrides[id as keyof typeof modelOverrides] ?? stored.modelOverrides?.[id] ?? '') : '';

    return {
      id: meta.id,
      label: meta.label,
      compactLabel: meta.compactLabel,
      category: meta.category,
      local: meta.local,
      keyHint: meta.keyHint,
      defaultBaseURL: meta.defaultBaseURL,
      baseURL: overrideBase || '',
      modelOverride: overrideModel || '',
      accepted: Boolean(statuses[id]) || storedKeys.length > 0,
      keyCount: effectiveKeys.length,
      maskedKeys: effectiveKeys.map(maskKey),
    };
  });

  return {
    ok: true,
    updatedAt: Date.now(),
    apiRetries: getRuntimeApiRetries(),
    pool: {
      totalKeys: pool.totalKeys,
      availableKeys: pool.availableKeys,
      activeLeases: pool.activeLeases,
      healthySummary: pool.healthySummary,
    },
    providers,
  };
}

function isAllowedClient(req: NextRequest): NextResponse | null {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  if (req.headers.get('x-eterx-client') !== 'mobile') {
    return NextResponse.json({ ok: false, error: 'Use a paired phone to manage API keys.' }, { status: 403 });
  }
  return null;
}

function isKnownApiProvider(value: unknown): value is RuntimeApiKeyProvider {
  return typeof value === 'string' && (ALL_PROVIDER_IDS as readonly string[]).includes(value);
}

export async function GET(req: NextRequest) {
  const denied = isAllowedClient(req);
  if (denied) return denied;
  try {
    return NextResponse.json(buildSnapshot(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : 'Failed to load API providers.' },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  const denied = isAllowedClient(req);
  if (denied) return denied;
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ ok: false, error: 'Invalid request body.' }, { status: 400 });
    }
    const action = typeof body.action === 'string' ? body.action : '';
    const provider = body.provider;
    if (!isKnownApiProvider(provider)) {
      return NextResponse.json({ ok: false, error: 'Unknown API provider.' }, { status: 400 });
    }

    hydrateServerRuntimeSettings();
    const isToolOnly = provider === 'tavily' || provider === 'github';

    if (action === 'add' || action === 'save') {
      const rawKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      if (!rawKey || rawKey.length > 4096 || /[\x00-\x1f\x7f]/.test(rawKey)) {
        return NextResponse.json({ ok: false, error: 'Enter a valid API key.' }, { status: 400 });
      }
      const incoming: string[] = Array.from(
        new Set<string>(rawKey.split(/[\n,]+/).map((item: string) => item.trim()).filter(Boolean)),
      );
      if (incoming.length === 0) {
        return NextResponse.json({ ok: false, error: 'Enter a valid API key.' }, { status: 400 });
      }
      const invalidCount = incoming.filter(key => !isValidProviderKey(provider, key)).length;
      if (invalidCount > 0) {
        const label = providerMeta(provider).label;
        const message = incoming.length === 1
          ? `That key does not match the expected format for ${label}.`
          : `${invalidCount} key(s) do not match the expected format for ${label}. Existing keys were kept unchanged.`;
        return NextResponse.json({ ok: false, error: message }, { status: 400 });
      }
      await updateStoredRuntimeSettings(current => {
        const nextKeys = { ...(current.apiKeys || {}) };
        const existing = action === 'add' ? normalizeStoredList(nextKeys[provider]) : [];
        const merged = Array.from(new Set([...existing, ...incoming]));
        nextKeys[provider] = merged.length === 1 ? merged[0] : merged;
        return { apiKeys: nextKeys };
      });
      hydrateServerRuntimeSettings(true);
      const snapshot = buildSnapshot();
      return NextResponse.json(snapshot, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'remove-key') {
      const index = Number(body.keyIndex);
      if (!Number.isInteger(index) || index < 0) {
        return NextResponse.json({ ok: false, error: 'Invalid key index.' }, { status: 400 });
      }
      await updateStoredRuntimeSettings(current => {
        const nextKeys = { ...(current.apiKeys || {}) };
        const existing = normalizeStoredList(nextKeys[provider]);
        if (index >= existing.length) return { apiKeys: nextKeys };
        existing.splice(index, 1);
        if (existing.length === 0) delete nextKeys[provider];
        else nextKeys[provider] = existing.length === 1 ? existing[0] : existing;
        return { apiKeys: nextKeys };
      });
      hydrateServerRuntimeSettings(true);
      return NextResponse.json(buildSnapshot(), { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'clear') {
      await updateStoredRuntimeSettings(current => {
        const nextKeys = { ...(current.apiKeys || {}) };
        delete nextKeys[provider];
        return { apiKeys: nextKeys };
      });
      hydrateServerRuntimeSettings(true);
      return NextResponse.json(buildSnapshot(), { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'base-url') {
      if (isToolOnly) {
        return NextResponse.json({ ok: false, error: 'Custom base URLs are only supported for model providers.' }, { status: 400 });
      }
      const rawUrl = typeof body.baseURL === 'string' ? body.baseURL.trim() : '';
      const normalized = rawUrl ? normalizeProviderBaseURL(provider as MainAgentProvider, rawUrl) : '';
      if (rawUrl && !normalized) {
        return NextResponse.json({ ok: false, error: 'Enter a valid http:// or https:// base URL.' }, { status: 400 });
      }
      await updateStoredRuntimeSettings(current => {
        const nextURLs = { ...(current.baseURLs || {}) };
        if (normalized) nextURLs[provider] = normalized;
        else delete nextURLs[provider];
        return { baseURLs: nextURLs };
      });
      hydrateServerRuntimeSettings(true);
      return NextResponse.json(buildSnapshot(), { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'model-override') {
      if (isToolOnly) {
        return NextResponse.json({ ok: false, error: 'Model overrides are only supported for model providers.' }, { status: 400 });
      }
      const rawModel = typeof body.model === 'string' ? body.model.trim().slice(0, 220) : '';
      if (/[\r\n\t]/.test(rawModel)) {
        return NextResponse.json({ ok: false, error: 'Invalid model ID.' }, { status: 400 });
      }
      await updateStoredRuntimeSettings(current => {
        const nextOverrides = { ...(current.modelOverrides || {}) };
        if (rawModel) nextOverrides[provider] = rawModel;
        else delete nextOverrides[provider];
        return { modelOverrides: nextOverrides };
      });
      hydrateServerRuntimeSettings(true);
      return NextResponse.json(buildSnapshot(), { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'test') {
      const stored = readStoredRuntimeSettings();
      const keysForProvider = getRuntimeApiKeyValues(provider);
      const effectiveKeys = keysForProvider.length > 0 ? keysForProvider : normalizeStoredList(stored.apiKeys?.[provider]);
      if (effectiveKeys.length === 0) {
        return NextResponse.json({
          ...buildSnapshot(),
          testResult: { ok: false, connected: false, modelCount: 0, models: [], error: 'Add an API key first.' },
        }, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (isToolOnly) {
        return NextResponse.json({
          ...buildSnapshot(),
          testResult: { ok: true, connected: true, modelCount: 0, models: [], note: `Saved ${effectiveKeys.length} key(s) on desktop.` },
        }, { headers: { 'Cache-Control': 'no-store' } });
      }
      const baseURLs = getRuntimeProviderBaseURLs();
      const discovered = await discoverProviderModels({
        keys: { [provider]: effectiveKeys },
        baseURLs: baseURLs[provider as MainAgentProvider] ? { [provider]: baseURLs[provider as MainAgentProvider] } : {},
        providers: [provider],
      });
      const entry = discovered[provider as keyof typeof discovered];
      const models = Array.isArray(entry?.models) ? entry!.models.slice(0, 20).map(m => m.name || m.id) : [];
      const connected = Boolean(entry?.connected);
      const modelCount = Array.isArray(entry?.models) ? entry!.models.length : 0;
      return NextResponse.json({
        ...buildSnapshot(),
        testResult: {
          ok: connected && modelCount > 0,
          connected,
          modelCount,
          models,
          error: connected ? undefined : (entry?.error || 'Could not reach provider or verify key.'),
        },
      }, { headers: { 'Cache-Control': 'no-store' } });
    }

    return NextResponse.json({ ok: false, error: 'Unsupported action.' }, { status: 400 });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : 'Failed to update API provider.' },
      { status: 500 },
    );
  }
}
