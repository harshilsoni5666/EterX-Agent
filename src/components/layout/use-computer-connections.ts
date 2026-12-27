'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { isDesktopLiveModel, isRealtimeDesktopModel, parseDesktopModel, preferredDesktopModel, type ComputerTaskStatus } from '../../lib/computer-control';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import { CHAT_MODEL_SELECTION_STORAGE_KEY, MODEL_WIRE_CAPABILITIES_STORAGE_KEY, isAccountModelProvider, modelEntryKey, type ModelSelectorEntry } from '../../lib/agent/model-selector-store';
import { getProviderRuntime, isLocalModelProvider, providerModelSupportsVision } from '../../lib/agent/provider-runtime';
import { readAvailableModelEntries, refreshSavedModelCatalog, subscribeModelEntries } from '../../lib/model-catalog-client';
import { SUBSCRIPTION_PROVIDER_NAMES } from '../../lib/native-provider-contract';
import { useAntigravity } from '../../lib/antigravity-client';
import { useChatGptSubscription } from '../../lib/chatgpt-subscription-client';
import { useNativeProviders } from '../../lib/native-provider-client';
import { subscriptionModelLabel, subscriptionModelWireCapabilities, withSubscriptionModels } from '../../lib/subscription-models-client';

type NativePanel = 'screen' | 'accessibility';
type DesktopApi = { computerTaskStatus?: (panel?: NativePanel) => Promise<ComputerTaskStatus> };
type Model = { id: string; name: string };
const unavailable: ComputerTaskStatus = { ready: false, message: 'Open the updated EterX desktop app on Windows, macOS or Linux.' };
const empty: ModelSelectorEntry[] = [];
const subscribeModels = (notify: () => void) => subscribeAppStorageKeys([MODEL_WIRE_CAPABILITIES_STORAGE_KEY, CHAT_MODEL_SELECTION_STORAGE_KEY], notify);
const readWire = () => appStorage.getItem(MODEL_WIRE_CAPABILITIES_STORAGE_KEY);
const readChat = () => appStorage.getItem(CHAT_MODEL_SELECTION_STORAGE_KEY);
export type DesktopChoice = {
  key: string; name: string; provider: string; group: string;
  input: 'video' | 'realtime' | 'images' | 'text';
  textOnly?: boolean;
};

function useConfiguredModels() {
  const entries = useSyncExternalStore(subscribeModelEntries, readAvailableModelEntries, () => empty);
  const wire = useSyncExternalStore(subscribeModels, readWire, () => null);
  const codex = useChatGptSubscription();
  const native = useNativeProviders();
  const google = useAntigravity();
  return useMemo(() => {
    let metadata: Record<string, string[]> = {};
    try { metadata = JSON.parse(wire || '{}') || {}; } catch { /* Use the provider hints. */ }
    const choices: DesktopChoice[] = [];
    for (const { provider, modelId } of withSubscriptionModels(entries)) {
      const key = modelEntryKey(provider, modelId);
      if (!parseDesktopModel(key)) continue;
      const account = isAccountModelProvider(provider);
      const caps = account ? subscriptionModelWireCapabilities(provider, modelId) : metadata[key];
      const flags = Array.isArray(caps) ? caps : [];
      const textOnly = flags.includes('image-input:false');
      const images = !textOnly && (flags.some(flag => /(?:^|[_.:-])(?:image|vision)(?:$|[_.:-])/i.test(flag))
        || provider === 'gemini' || provider === 'anthropic' || providerModelSupportsVision(provider, modelId));
      choices.push({
        key, name: subscriptionModelLabel(provider, modelId) || modelId,
        provider: account ? SUBSCRIPTION_PROVIDER_NAMES[provider] : getProviderRuntime(provider)?.compactLabel
          || (provider === 'anthropic' ? 'Anthropic' : 'Google Gemini'),
        group: account ? 'Subscriptions' : isLocalModelProvider(provider) ? 'Local models' : 'API models',
        input: images ? 'images' : 'text', textOnly,
      });
    }
    return choices;
  }, [entries, wire, codex, native, google]);
}

function useRealtimeModels(provider: 'agent-live-convo' | 'openai-realtime', enabled: boolean, modelId: string, revision: number) {
  const [catalog, setCatalog] = useState<{ models: Model[]; error?: string }>();
  const requestModelRef = useRef<string | null>(null);
  const loadedModelsRef = useRef<Model[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    // Do not wipe and refetch the catalog just because the user selected another already-listed model.
    if (requestModelRef.current !== null && loadedModelsRef.current
        && (modelId === 'auto' || loadedModelsRef.current.some(item => item.id === modelId))
        && requestModelRef.current.startsWith(`${revision}:`)) {
      return;
    }
    requestModelRef.current = `${revision}:${modelId}`;
    const controller = new AbortController();
    setCatalog(undefined);
    loadedModelsRef.current = null;
    void (async () => {
      try {
        const response = await fetch('/api/live/models', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider, modelId }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(38_000)]),
        });
        const payload = await response.json();
        if (!response.ok || !payload.ok) throw Error(payload.error || 'Could not load realtime models.');
        const models = (payload.models as Model[]).filter(entry => provider === 'agent-live-convo'
          ? isDesktopLiveModel(entry.id) : isRealtimeDesktopModel(entry.id));
        if (!models.length) throw Error('This connection did not return any compatible realtime models.');
        if (!controller.signal.aborted) {
          loadedModelsRef.current = models;
          setCatalog({ models });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          loadedModelsRef.current = null;
          setCatalog({ models: [], error: error instanceof Error ? error.message : 'Could not load realtime models.' });
        }
      }
    })();
    return () => controller.abort();
  }, [enabled, revision, modelId, provider]);
  return catalog;
}

export function useComputerConnections(enabled: boolean, model: string, needNative = enabled) {
  const [native, setNative] = useState<ComputerTaskStatus>();
  const [revision, setRevision] = useState(0);
  const configured = useConfiguredModels();
  const chat = useSyncExternalStore(subscribeModels, readChat, () => null);
  const chosen = parseDesktopModel(model);
  const gemini = useRealtimeModels('agent-live-convo', enabled, isDesktopLiveModel(model) ? model : 'auto', revision);
  const openai = useRealtimeModels('openai-realtime', enabled, isRealtimeDesktopModel(model) ? model : 'auto', revision);
  const refresh = useCallback(() => {
    setRevision(value => value + 1);
    if (enabled) void refreshSavedModelCatalog().catch(() => {});
  }, [enabled]);
  const permissions = useCallback(async (panel?: NativePanel) => {
    const api = (window as Window & { electronAPI?: DesktopApi }).electronAPI;
    try { setNative(await api?.computerTaskStatus?.(panel) || unavailable); }
    catch { setNative(unavailable); }
  }, []);
  useEffect(() => {
    if (!needNative) return;
    const update = () => { void permissions(); };
    update();
    window.addEventListener('focus', update);
    return () => window.removeEventListener('focus', update);
  }, [needNative, revision, permissions]);

  const choices = useMemo(() => {
    const choices: DesktopChoice[] = [];
    const preferred = preferredDesktopModel(gemini?.models.map(item => item.id) || []);
    if (preferred) choices.push({ key: 'auto', name: 'Auto · ' + preferred, group: 'Live video', provider: 'Gemini Live', input: 'video' });
    for (const item of gemini?.models || []) choices.push({ key: item.id, name: item.name, group: 'Live video', provider: 'Gemini Live', input: 'video' });
    for (const item of openai?.models || []) choices.push({ key: item.id, name: item.name, group: 'Realtime', provider: 'OpenAI', input: 'realtime' });
    return choices.concat(configured);
  }, [configured, gemini, openai]);
  const key = chosen?.kind === 'text' ? model.slice(5) : model;
  const current = choices.find(choice => choice.key === key);
  const live = chosen?.kind === 'video' || chosen?.kind === 'realtime';
  const catalog = chosen?.kind === 'video' ? gemini : openai;
  const loading = enabled && live && !catalog;
  const error = !enabled || loading ? '' : !current
    ? model === 'auto' && configured.length ? 'Choose a connected model for desktop tasks.'
    : (live && catalog?.error) || 'The saved model is unavailable. Choose another desktop model.'
    : current.textOnly && chosen?.kind === 'images' ? 'This model requires Screen text input.' : '';
  const savedName = chosen && model !== 'auto'
    ? 'entry' in chosen ? chosen.entry.provider + ' · ' + chosen.entry.modelId : chosen.id : undefined;
  return { native, permissions, refresh, choices, current, savedName, loading, error, input: chosen?.kind,
    chat: configured.find(option => option.key === chat), discovering: enabled && (!gemini || !openai) };
}
