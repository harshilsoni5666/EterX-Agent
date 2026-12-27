'use client';

import { useSyncExternalStore } from 'react';
import { isConcreteModelId, modelEntryKey, type ModelSelectorEntry } from './agent/model-selector-store';
import { normalizeAdvertisedThinkingLevel, type MainAgentThinkingLevel, type ModelThinkingCapabilities } from './agent/model-routing';

type ChatGptModel = {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort: string | null;
  imageInput: boolean | null;
  fast: boolean;
};

type ConnectionStatus = 'disconnected' | 'consent-required' | 'connected';

export type ChatGptAccount = {
  id: string;
  label: string;
  email: string | null;
  planLabel?: string | null;
  status: ConnectionStatus | 'pending';
  usage?: ChatGptObservedUsage | null;
};

import type { ProviderUsageWindow } from './usage/provider-limits';

export type ChatGptObservedUsage = {
  status: 'completed' | 'plan-limit' | 'rate-limited' | 'unavailable' | 'ineligible';
  observedAt: number;
  retryAt?: number;
  pauseCode?: string;
  planLabel?: string;
  windows?: ProviderUsageWindow[];
};
export type ChatGptSwitchMode = 'idle' | 'stop' | 'resume';

export type ChatGptStorageIssue = {
  kind: 'unavailable' | 'read-failed' | 'decrypt-failed' | 'corrupt' | 'bridge-unavailable';
  message: string;
  canRetry: boolean;
  canReset: boolean;
  hasBackup?: boolean;
  backend?: string;
};

type ChatGptSubscriptionState = {
  available: boolean;
  status: ConnectionStatus;
  accounts: ChatGptAccount[];
  activeAccountId: string | null;
  authorizing: boolean;
  authorizingAccountId: string | null;
  canCancel: boolean;
  accountAction: 'switching' | 'disconnecting' | 'removing' | 'resetting' | null;
  models: ChatGptModel[];
  catalogReady: boolean;
  catalogRevision: number;
  refreshing: boolean;
  catalogError: string | null;
  usage: ChatGptObservedUsage | null;
  planWelcomePending: boolean;
  storageIssue?: ChatGptStorageIssue | null;
  error: string | null;
};

type DesktopSubscription = {
  getState: () => Promise<ChatGptSubscriptionState | null>;
  signIn: (profileId?: string) => Promise<ChatGptSubscriptionState | null>;
  cancel: () => Promise<ChatGptSubscriptionState | null>;
  refreshModels: () => Promise<ChatGptSubscriptionState | null>;
  switchAccount: (profileId: string, mode?: ChatGptSwitchMode) => Promise<{ state: ChatGptSubscriptionState; activeWork: number } | null>;
  removeAccount: (profileId: string) => Promise<ChatGptSubscriptionState | null>;
  disconnect: (profileId: string) => Promise<ChatGptSubscriptionState | null>;
  disconnectAll: () => Promise<ChatGptSubscriptionState | null>;
  dismissPlanWelcome: () => Promise<ChatGptSubscriptionState | null>;
  retry?: () => Promise<ChatGptSubscriptionState | null>;
  resetStore?: () => Promise<ChatGptSubscriptionState | null>;
  onChange: (listener: (value: ChatGptSubscriptionState) => void) => () => void;
};

const listeners = new Set<() => void>();
let snapshot: ChatGptSubscriptionState | null = null;
const unavailable: ChatGptSubscriptionState = {
  available: false, status: 'disconnected', accounts: [], activeAccountId: null, authorizing: false,
  authorizingAccountId: null, canCancel: false, accountAction: null, models: [], catalogReady: false,
  catalogRevision: 0, refreshing: false, catalogError: null, usage: null, planWelcomePending: false,
  storageIssue: {
    kind: 'bridge-unavailable',
    message: 'Could not reach the EterX desktop service for ChatGPT accounts. Click Retry to reconnect.',
    canRetry: true,
    canReset: false,
  },
  error: null,
};

export function getDesktopSubscription(): DesktopSubscription | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as Window & { electronAPI?: { chatGptSubscription?: DesktopSubscription } }).electronAPI?.chatGptSubscription;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useChatGptSubscription() {
  return useSyncExternalStore(subscribe, () => snapshot, () => null);
}

export function watchChatGptSubscription() {
  const api = getDesktopSubscription();
  if (!api) return;
  let active = true;
  let heardUpdate = false;
  let retry: number | undefined;
  let retryDelay = 2_000;
  const update = (state: ChatGptSubscriptionState | null) => {
    if (!active) return;
    const previous = snapshot;
    snapshot = state || unavailable;
    for (const listener of listeners) listener();
    if (!previous || previous.available !== snapshot.available || previous.status !== snapshot.status
      || previous.activeAccountId !== snapshot.activeAccountId || previous.catalogRevision !== snapshot.catalogRevision
      || previous.authorizing !== snapshot.authorizing || previous.refreshing !== snapshot.refreshing
      || previous.catalogError !== snapshot.catalogError
      || previous.storageIssue?.kind !== snapshot.storageIssue?.kind) {
      window.dispatchEvent(new CustomEvent('eterx-settings-updated', { detail: { type: 'chatgpt-subscription-updated' } }));
    }
  };
  const unsubscribe = api.onChange(state => {
    heardUpdate = true;
    window.clearTimeout(retry);
    update(state);
  });
  const load = async () => {
    const state = await api.getState().catch(() => null);
    if (!active || heardUpdate) return;
    if (state) {
      update(state);
      return;
    }
    // Give the desktop process time to initialize. If it stays unavailable,
    // leave the loading state and keep trying quietly until IPC recovers.
    if (!snapshot && retryDelay >= 8_000) update(null);
    retry = window.setTimeout(load, retryDelay);
    retryDelay = Math.min(60_000, retryDelay * 2);
  };
  void load();
  return () => { active = false; window.clearTimeout(retry); unsubscribe(); };
}

const currentModels = () => snapshot?.available && snapshot.status === 'connected' ? snapshot.models : [];

export function withCodexSubscriptionModels(entries: ModelSelectorEntry[]): ModelSelectorEntry[] {
  return [
    ...entries.filter(entry => entry.provider !== 'codex'),
    ...currentModels().filter(model => isConcreteModelId(model.id)).map(model => ({ provider: 'codex' as const, modelId: model.id })),
  ];
}

export function codexModelIsAvailable(modelId: string): boolean {
  return currentModels().some(model => model.id === modelId);
}

export function codexCatalogPending(): boolean {
  if (!getDesktopSubscription()) return false;
  if (!snapshot) return true;
  if (!snapshot.available) return false;
  if (snapshot.status !== 'connected') return snapshot.authorizing;
  return !snapshot.models.length && (!snapshot.catalogReady || snapshot.refreshing) && !snapshot.catalogError;
}

export function codexModelLabel(modelId: string): string | undefined {
  return currentModels().find(model => model.id === modelId)?.label;
}

export function codexModelFastAccount(modelId: string): string | null {
  return currentModels().some(model => model.id === modelId && model.fast) ? snapshot?.activeAccountId ?? null : null;
}

export type CodexSubscriptionModelResolution = {
  status: 'pending' | 'inactive' | 'available' | 'unavailable';
  modelId?: string;
  thinking?: ModelThinkingCapabilities | null;
  fastSupported?: boolean;
};

function buildCodexModelThinking(model: ChatGptModel): ModelThinkingCapabilities {
  const wireValues: ModelThinkingCapabilities['wireValues'] = {};
  for (const effort of model.efforts) {
    const level = normalizeAdvertisedThinkingLevel(effort);
    if (level) wireValues[level] = effort;
  }
  const defaultLevel = normalizeAdvertisedThinkingLevel(model.defaultEffort) ?? undefined;
  return {
    provider: 'codex', modelId: model.id, source: 'provider', kind: 'effort',
    parameter: 'reasoning_effort', wireValues,
    levels: Object.keys(wireValues) as MainAgentThinkingLevel[],
    ...(defaultLevel ? { defaultLevel } : {}),
  };
}

export function resolveCodexSubscriptionModel(
  requestedModel: string,
  stateSnapshot: ChatGptSubscriptionState | null = snapshot,
  hasBridge = Boolean(getDesktopSubscription()),
): CodexSubscriptionModelResolution {
  const target = String(requestedModel || '').trim();
  if (!target || !hasBridge) return { status: 'inactive' };
  if (!stateSnapshot) return { status: 'pending' };
  if (!stateSnapshot.available || stateSnapshot.status !== 'connected') {
    return { status: 'inactive' };
  }
  const models = stateSnapshot.models;
  if (!models.length) {
    if ((!stateSnapshot.catalogReady || stateSnapshot.refreshing) && !stateSnapshot.catalogError) {
      return { status: 'pending' };
    }
    return { status: 'unavailable' };
  }
  const matched = models.find(model => model.id === target)
    ?? models.find(model => model.id.toLowerCase() === target.toLowerCase());
  if (matched) {
    return {
      status: 'available',
      modelId: matched.id,
      thinking: buildCodexModelThinking(matched),
      fastSupported: matched.fast,
    };
  }
  if (stateSnapshot.refreshing) return { status: 'pending' };
  return { status: 'unavailable' };
}

export function codexModelThinking(modelId: string): ModelThinkingCapabilities | null {
  const model = currentModels().find(candidate => candidate.id === modelId);
  return model ? buildCodexModelThinking(model) : null;
}

export function codexThinkingCatalog(): Record<string, ModelThinkingCapabilities> {
  const capabilities: Record<string, ModelThinkingCapabilities> = {};
  for (const model of currentModels()) {
    capabilities[modelEntryKey('codex', model.id)] = buildCodexModelThinking(model);
  }
  return capabilities;
}

export function codexModelWireCapabilities(modelId: string): string[] {
  const imageInput = currentModels().find(model => model.id === modelId)?.imageInput;
  return typeof imageInput === 'boolean' ? ['api:responses', `image-input:${imageInput}`] : ['api:responses'];
}
