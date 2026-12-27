'use client';

import { useSyncExternalStore } from 'react';
import { appStorage, appStorageReady, isAppStorageLoaded, subscribeAppStorageKeys } from './client-storage';
import { isAppVisible, subscribeVisibleInterval } from './app-visibility';
import { requestJson } from './request-json';
import { PollingConcurrencyGate } from './agent/polling-coordinator';
import type { ProviderModelResult } from './provider-model-discovery';
import {
  PROVIDER_BASE_URLS_STORAGE_KEY, DISCOVERED_MODELS_PREFIX, catalogKey,
  discoveredModelEntries, parseCatalogRecord, readCatalog,
} from './agent/discovered-models';
import { isLocalModelProvider, normalizeProviderBaseURL } from './agent/provider-runtime';
import { normalizeModelThinkingCapabilities, type MainAgentProvider } from './agent/model-routing';
import {
  API_KEY_PRESENCE_STORAGE_KEY,
  CHAT_MODEL_SELECTION_STORAGE_KEY,
  MODEL_API_KEY_PRESENCE_STORAGE_KEY,
  MODEL_THINKING_CAPABILITIES_STORAGE_KEY,
  MODEL_WIRE_CAPABILITIES_STORAGE_KEY,
  MODEL_CONTEXT_WINDOWS_STORAGE_KEY,
  MODEL_PROVIDER_ORDER,
  isAccountModelProvider,
  isModelProvider,
  modelEntryKey,
  normalizeModelSelectorEntries,
  parseModelEntryKey,
  type ModelSelectorEntry,
} from './agent/model-selector-store';

export { PROVIDER_BASE_URLS_STORAGE_KEY };
const PICKER_REFRESH_MS = 30_000;
const BACKGROUND_REFRESH_MS = 5 * 60_000;
const LOCAL_REFRESH_MS = 60_000;
type RefreshReason = 'picker' | 'background' | 'resume' | 'online';
type Attempt = { baseURL: string; finished: number; failures: number; empty: boolean };
const attempts = new Map<MainAgentProvider, Attempt>();
const pending = new Map<MainAgentProvider, { baseURL: string; controller: AbortController; task: Promise<void> }>();
const savingKeys = new Map<MainAgentProvider, Promise<unknown>>();
// Leave connections available for chat, preferences and other startup work.
const slots = new PollingConcurrencyGate(3);
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const notify = () => { for (const listener of listeners) listener(); };

export function useModelCatalogPending(provider: MainAgentProvider | null) {
  return useSyncExternalStore(subscribe, () => Boolean(provider && pending.has(provider)), () => false);
}

const modelSources = [
  API_KEY_PRESENCE_STORAGE_KEY, MODEL_API_KEY_PRESENCE_STORAGE_KEY, PROVIDER_BASE_URLS_STORAGE_KEY,
  ...MODEL_PROVIDER_ORDER.map(catalogKey),
];
let previousSources: Array<string | null> | undefined;
let availableModels: ModelSelectorEntry[] = [];

function readRecord(key: string): Record<string, unknown> {
  return parseCatalogRecord(appStorage.getItem(key));
}

export function subscribeModelEntries(onChange: () => void) {
  return subscribeAppStorageKeys(modelSources, onChange);
}

export function isModelCatalogStorageKey(key: unknown): boolean {
  return typeof key === 'string' && key.startsWith(DISCOVERED_MODELS_PREFIX);
}

const configuredBaseURL = (provider: MainAgentProvider) =>
  normalizeProviderBaseURL(provider, readRecord(PROVIDER_BASE_URLS_STORAGE_KEY)[provider]);

export function readAvailableModelEntries(): ModelSelectorEntry[] {
  const sources = modelSources.map(key => appStorage.getItem(key));
  if (previousSources && sources.every((value, index) => value === previousSources?.[index])) return availableModels;
  previousSources = sources;
  availableModels = discoveredModelEntries(appStorage.getItem);
  return availableModels;
}

export function invalidateProviderModelCatalog(provider: string, saving?: Promise<unknown>, scopedModelId?: string): void {
  if (!isModelProvider(provider) || isAccountModelProvider(provider)) return;
  pending.get(provider)?.controller.abort();
  if (pending.delete(provider)) notify();
  attempts.delete(provider);
  savingKeys.delete(provider);
  if (saving) {
    // Key presence can stay "configured" across a rotation. Never rediscover
    // with the old pool while its replacement is still being committed.
    savingKeys.set(provider, saving);
    const settled = () => {
      if (savingKeys.get(provider) === saving) savingKeys.delete(provider);
    };
    void saving.then(settled, settled);
  }
  const key = catalogKey(provider);
  const raw = appStorage.getItem(key);
  if (raw === null) return;
  if (scopedModelId) {
    // Rotating a model-specific key does not invalidate the provider pool.
    const baseURL = configuredBaseURL(provider);
    const catalog = readCatalog(raw, baseURL);
    if (!catalog?.scoped.has(scopedModelId)) return;
    catalog.scoped.delete(scopedModelId);
    appStorage.setItem(key, JSON.stringify({
      baseURL, models: catalog.models.filter(id => id !== scopedModelId), scoped: [...catalog.scoped],
    }));
    return;
  }
  appStorage.removeItem(key);
}

function providerMetadata(key: string, provider: MainAgentProvider, updates: Record<string, unknown>, keep: Set<string>) {
  const current = readRecord(key);
  // Preserve insertion order on identical refreshes. Moving a provider to the
  // end on every pass would rewrite preferences and wake all other windows.
  for (const id of Object.keys(current)) {
    if (id.startsWith(provider + ':') && !keep.has(id) && !Object.hasOwn(updates, id)) delete current[id];
  }
  if (key === MODEL_THINKING_CAPABILITIES_STORAGE_KEY) {
    // The provider timestamps every observation. Only persist a new timestamp
    // when its actual thinking contract changes.
    for (const id of Object.keys(updates)) {
      const previous = normalizeModelThinkingCapabilities(current[id]);
      const next = normalizeModelThinkingCapabilities(updates[id]);
      if (previous && next && JSON.stringify({ ...previous, updatedAt: undefined }) === JSON.stringify({ ...next, updatedAt: undefined })) {
        updates[id] = current[id];
      }
    }
  }
  return JSON.stringify(Object.assign(current, updates));
}

function commitCatalog(provider: MainAgentProvider, baseURL: string, result: ProviderModelResult) {
  const entries = normalizeModelSelectorEntries(result.models.map(model => ({ provider, modelId: model?.id })));
  const available = new Set(entries.map(entry => entry.modelId));
  const scoped = new Set(result.scoped ?? []);
  const keep = new Set<string>();
  if (result.unavailableScopes?.length) {
    const previous = readCatalog(appStorage.getItem(catalogKey(provider)), baseURL);
    for (const id of result.unavailableScopes) {
      if (!previous?.scoped.has(id) || !previous.models.includes(id) || available.has(id)) continue;
      scoped.add(id);
      keep.add(modelEntryKey(provider, id));
      entries.push({ provider, modelId: id });
    }
  }
  const thinking: Record<string, unknown> = {};
  const wire: Record<string, unknown> = {};
  const windows: Record<string, number> = {};
  for (const model of result.models) {
    if (!available.has(model?.id)) continue;
    const key = modelEntryKey(provider, model.id);
    const capability = normalizeModelThinkingCapabilities(model.thinking);
    if (capability) thinking[key] = capability;
    if (Array.isArray(model.capabilities)) wire[key] = model.capabilities.map(String);
    const limit = Number(model.inputTokenLimit || model.contextLength || 0);
    if (Number.isFinite(limit) && limit > 0) windows[key] = Math.floor(limit);
  }
  appStorage.setItems({
    [catalogKey(provider)]: JSON.stringify({ baseURL, models: entries.map(entry => entry.modelId), ...(scoped.size ? { scoped: [...scoped] } : {}) }),
    [MODEL_THINKING_CAPABILITIES_STORAGE_KEY]: providerMetadata(MODEL_THINKING_CAPABILITIES_STORAGE_KEY, provider, thinking, keep),
    [MODEL_WIRE_CAPABILITIES_STORAGE_KEY]: providerMetadata(MODEL_WIRE_CAPABILITIES_STORAGE_KEY, provider, wire, keep),
    [MODEL_CONTEXT_WINDOWS_STORAGE_KEY]: providerMetadata(MODEL_CONTEXT_WINDOWS_STORAGE_KEY, provider, windows, keep),
  });
}

function refreshDelay(last: Attempt, reason: RefreshReason, local: boolean, configured: boolean) {
  if (last.empty) return PICKER_REFRESH_MS; // Outlive the server's short response cache.
  if (last.failures) {
    if (reason === 'online') return 0;
    const retry = Math.min(BACKGROUND_REFRESH_MS, (configured ? 10_000 : LOCAL_REFRESH_MS) * 2 ** (last.failures - 1));
    // Opening the picker can discover a local server that has just started.
    return local && reason === 'picker' ? Math.min(PICKER_REFRESH_MS, retry) : retry;
  }
  if (reason === 'picker') return PICKER_REFRESH_MS;
  return local || reason !== 'background' ? LOCAL_REFRESH_MS : BACKGROUND_REFRESH_MS;
}

function refreshProvider(provider: MainAgentProvider, baseURL: string, reason: RefreshReason, configured: boolean, scoped: boolean) {
  if (savingKeys.has(provider)) return;
  const active = pending.get(provider);
  if (active?.baseURL === baseURL) return active.task;
  active?.controller.abort();
  const local = isLocalModelProvider(provider);
  const previous = attempts.get(provider);
  const last = previous?.baseURL === baseURL ? previous : undefined;
  if (last && Date.now() - last.finished < refreshDelay(last, reason, local, configured)) return;
  const controller = new AbortController();
  const { signal } = controller;
  let success = false;
  let empty = false;
  const current = () => !signal.aborted && configuredBaseURL(provider) === baseURL
    && (local || Boolean(readRecord(API_KEY_PRESENCE_STORAGE_KEY)[provider])
      || (scoped && Object.keys(readRecord(MODEL_API_KEY_PRESENCE_STORAGE_KEY)).some(key => key.startsWith(provider + ':'))));
  const task = slots.acquire(signal).then(async release => {
    try {
      if (!current()) return;
      const response = await requestJson('/api/settings/models', {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providers: [provider], providerKeysOnly: true, verifyScopedModels: scoped, expectedBaseURL: baseURL }),
      }, 45_000);
      if (!response.ok) return;
      const result: ProviderModelResult | undefined = (await response.json())?.providers?.[provider];
      if (!current() || result?.provider !== provider || result.connected !== true || result.source !== 'live' || !Array.isArray(result.models)) return;
      if (result.models.some(model => typeof model?.id !== 'string' || !model.id.trim())) return;
      // A transient empty page shouldn't erase a working remote catalog. A
      // second independent empty listing confirms removal. Local lists are exact.
      if (!local && !result.models.length && !last?.empty && readCatalog(appStorage.getItem(catalogKey(provider)), baseURL)?.models.length) {
        empty = true;
        return;
      }
      commitCatalog(provider, baseURL, result);
      success = !result.unavailableScopes?.length;
    } finally {
      release();
    }
  }).catch(() => undefined).finally(() => {
    if (pending.get(provider)?.controller !== controller) return;
    pending.delete(provider);
    if (current()) {
      attempts.set(provider, {
        baseURL, finished: Date.now(), failures: success ? 0 : Math.min(6, (last?.failures ?? 0) + 1), empty,
      });
    }
    notify();
  });
  pending.set(provider, { baseURL, controller, task });
  notify();
  return task;
}

/** Each provider publishes as soon as it is ready, independent of the slowest one. */
export async function refreshSavedModelCatalog(
  providers: readonly MainAgentProvider[] = MODEL_PROVIDER_ORDER,
  reason: RefreshReason = 'picker',
): Promise<void> {
  await appStorageReady;
  if (!isAppStorageLoaded()) return;
  const providerKeys = readRecord(API_KEY_PRESENCE_STORAGE_KEY);
  const scopedProviders = new Set(Object.entries(readRecord(MODEL_API_KEY_PRESENCE_STORAGE_KEY))
    .flatMap(([key, present]) => present ? [parseModelEntryKey(key)?.provider] : []));
  const baseURLs = readRecord(PROVIDER_BASE_URLS_STORAGE_KEY);
  const selected = parseModelEntryKey(appStorage.getItem(CHAT_MODEL_SELECTION_STORAGE_KEY))?.provider;
  const jobs = providers.flatMap(provider => {
    const scoped = scopedProviders.has(provider);
    if (isAccountModelProvider(provider) || (!providerKeys[provider] && !scoped && !isLocalModelProvider(provider))) return [];
    if (reason !== 'picker' && navigator.onLine === false && !isLocalModelProvider(provider)) return [];
    const baseURL = normalizeProviderBaseURL(provider, baseURLs[provider]);
    const cached = appStorage.getItem(catalogKey(provider)) !== null;
    const configured = Boolean(providerKeys[provider] || scoped || baseURL || cached);
    const priority = provider === selected ? 0 : !configured ? 3 : cached ? 2 : 1;
    return [{ provider, baseURL, configured, priority, scoped }];
  });
  jobs.sort((a, b) => a.priority - b.priority);
  await Promise.all(jobs.map(job => refreshProvider(job.provider, job.baseURL, reason, job.configured, job.scoped)));
}

/** Start before the lazy settings panel, and stay current even with all pickers closed. */
export function watchSavedModelCatalog() {
  const refresh = (reason: RefreshReason) => {
    if (isAppVisible() && isAppStorageLoaded()) void refreshSavedModelCatalog(MODEL_PROVIDER_ORDER, reason);
  };
  const background = () => refresh('background');
  const resume = () => refresh('resume');
  const online = () => refresh('online');
  // The settings editor queues endpoint writes while typing. Its post-save
  // refresh owns those changes. Storage-ready also covers other windows.
  const unsubscribe = subscribeAppStorageKeys([API_KEY_PRESENCE_STORAGE_KEY, MODEL_API_KEY_PRESENCE_STORAGE_KEY], background);
  const unsubscribeVisibility = subscribeVisibleInterval(background, 15_000, resume);
  const desktop = (window as Window & { electronAPI?: { onDesktopResume?: (fn: () => void) => () => void } }).electronAPI;
  const unsubscribeResume = desktop?.onDesktopResume?.(resume);
  window.addEventListener('focus', resume);
  window.addEventListener('pageshow', resume);
  window.addEventListener('online', online);
  background();
  return () => {
    unsubscribe();
    unsubscribeVisibility();
    unsubscribeResume?.();
    window.removeEventListener('focus', resume);
    window.removeEventListener('pageshow', resume);
    window.removeEventListener('online', online);
  };
}
