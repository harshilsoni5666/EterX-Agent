import { isLocalModelProvider, normalizeProviderBaseURL } from './provider-runtime';
import {
  API_KEY_PRESENCE_STORAGE_KEY, MODEL_API_KEY_PRESENCE_STORAGE_KEY, MODEL_PROVIDER_ORDER,
  isConcreteModelId, modelEntryKey, type ModelSelectorEntry,
} from './model-selector-store';
import type { MainAgentProvider } from './model-routing';

export const PROVIDER_BASE_URLS_STORAGE_KEY = 'eterx_provider_base_urls';
export const DISCOVERED_MODELS_PREFIX = 'eterx_discovered_models:';
export const catalogKey = (provider: MainAgentProvider) => DISCOVERED_MODELS_PREFIX + provider;

export function parseCatalogRecord(raw: string | null | undefined): Record<string, unknown> {
  try {
    const value = JSON.parse(raw || 'null');
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* A damaged cache entry only affects its own provider. */ }
  return {};
}

export function readCatalog(raw: string | null | undefined, baseURL: string) {
  const value = parseCatalogRecord(raw);
  if (value.baseURL !== baseURL || !Array.isArray(value.models)) return null;
  const models = value.models.filter((id): id is string => isConcreteModelId(id));
  const scoped = new Set<string>(Array.isArray(value.scoped) ? value.scoped : []);
  return { models, scoped };
}

// Both the renderer and background workers use only provider-discovered IDs.
// A saved selection, override, or per-model credential cannot create a model.
export function discoveredModelEntries(read: (key: string) => string | null | undefined): ModelSelectorEntry[] {
  const keys = parseCatalogRecord(read(API_KEY_PRESENCE_STORAGE_KEY));
  const modelKeys = parseCatalogRecord(read(MODEL_API_KEY_PRESENCE_STORAGE_KEY));
  const baseURLs = parseCatalogRecord(read(PROVIDER_BASE_URLS_STORAGE_KEY));
  return MODEL_PROVIDER_ORDER.flatMap(provider => {
    const catalog = readCatalog(read(catalogKey(provider)), normalizeProviderBaseURL(provider, baseURLs[provider]));
    if (!catalog) return [];
    const providerAccess = keys[provider] || isLocalModelProvider(provider);
    return catalog.models.filter(id => (providerAccess && !catalog.scoped.has(id)) || modelKeys[modelEntryKey(provider, id)])
      .map(modelId => ({ provider, modelId }));
  });
}
