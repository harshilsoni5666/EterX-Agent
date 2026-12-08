import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveCodexSubscriptionModel } from '../src/lib/chatgpt-subscription-client';
import {
  importedChatHasLocalContinuation,
  normalizeImportedThinkingLevel,
  resolveImportedComposerDefaults,
  shouldApplyImportedComposerDefaults,
} from '../src/lib/imports/composer-defaults';
import {
  getModelFastMode,
  MODEL_FAST_PREFERENCES_KEY,
  readModelFastRequest,
  setModelFastMode,
} from '../src/lib/model-fast-preferences';
import { appStorage } from '../src/lib/client-storage';

function makeSnapshot(overrides: Record<string, any> = {}) {
  return {
    available: true,
    status: 'connected' as const,
    accounts: [{ id: 'acc-1', label: 'Connection 1', email: 'user@example.com', status: 'connected' as const }],
    activeAccountId: 'acc-1',
    authorizing: false,
    authorizingAccountId: null,
    canCancel: false,
    accountAction: null,
    models: [
      {
        id: 'gpt-6.2-sol',
        label: 'GPT-6.2 Sol',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
        imageInput: true,
        fast: true,
      },
      {
        id: 'gpt-6-luna',
        label: 'GPT-6 Luna',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        imageInput: true,
        fast: false,
      },
      {
        id: 'gpt-5.4-mini',
        label: 'GPT-5.4 Mini',
        efforts: ['none', 'low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'off',
        imageInput: true,
        fast: true,
      },
    ],
    catalogReady: true,
    catalogRevision: 1,
    refreshing: false,
    catalogError: null,
    usage: null,
    planWelcomePending: false,
    error: null,
    ...overrides,
  };
}

// 1. Subscription resolution handles pending, inactive, unavailable, and active states strictly.
{
  assert.equal(resolveCodexSubscriptionModel('gpt-6.2-sol', null, false).status, 'inactive');
  assert.equal(resolveCodexSubscriptionModel('gpt-6.2-sol', null, true).status, 'pending');
  assert.equal(resolveCodexSubscriptionModel('gpt-6.2-sol', makeSnapshot({ available: false }), true).status, 'inactive');
  assert.equal(resolveCodexSubscriptionModel('gpt-6.2-sol', makeSnapshot({ status: 'disconnected' }), true).status, 'inactive');
  assert.equal(resolveCodexSubscriptionModel('gpt-6.2-sol', makeSnapshot({ status: 'consent-required' }), true).status, 'inactive');
  assert.equal(
    resolveCodexSubscriptionModel('gpt-6.2-sol', makeSnapshot({ models: [], catalogReady: false, refreshing: true }), true).status,
    'pending',
  );
  assert.equal(
    resolveCodexSubscriptionModel('gpt-6.2-sol', makeSnapshot({ models: [], catalogReady: false, catalogError: 'Failed' }), true).status,
    'unavailable',
  );
  assert.equal(
    resolveCodexSubscriptionModel('unknown-model', makeSnapshot(), true).status,
    'unavailable',
  );
  const active = resolveCodexSubscriptionModel('GPT-6.2-SOL', makeSnapshot(), true);
  assert.equal(active.status, 'available');
  assert.equal(active.modelId, 'gpt-6.2-sol');
  assert.equal(active.fastSupported, true);
}

// 2. Active subscription selects exact model, all thinking levels, and fast mode from imported origin.
{
  const snapshot = makeSnapshot();
  const resolver = (model: string) => resolveCodexSubscriptionModel(model, snapshot, true);
  const baseOrigin = {
    provider: 'codex' as const,
    sourceId: 'sess-1',
    importedAt: 1,
    syncedAt: 1,
    sourceUpdatedAt: 1,
    sourceTitle: 'Test session',
  };

  for (const level of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
    const resolved = resolveImportedComposerDefaults(
      {
        importOrigin: { ...baseOrigin, sourceModel: 'gpt-6.2-sol', sourceThinkingLevel: level, sourceFast: true },
        traceLogs: [{ id: 'u1', type: 'user_action', importedFrom: 'codex', text: 'Hi' }],
      },
      'low',
      resolver,
    );
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.modelSelection, 'codex:gpt-6.2-sol');
    assert.equal(resolved.agentMode, 'codex');
    assert.equal(resolved.thinkingLevel, level);
    assert.equal(resolved.fastMode, true);
    assert.equal(resolved.modelSource, 'import');
  }

  // Off thinking level + explicit standard speed (fastMode === false)
  const offStandard = resolveImportedComposerDefaults(
    {
      importOrigin: { ...baseOrigin, sourceModel: 'gpt-5.4-mini', sourceThinkingLevel: 'off', sourceFast: false },
      traceLogs: [{ id: 'u1', type: 'user_action', importedFrom: 'codex', text: 'Hi' }],
    },
    'medium',
    resolver,
  );
  assert.equal(offStandard.status, 'resolved');
  assert.equal(offStandard.modelSelection, 'codex:gpt-5.4-mini');
  assert.equal(offStandard.thinkingLevel, 'off');
  assert.equal(offStandard.fastMode, false);

  // Model without fast support leaves fastMode undefined; max effort steps cleanly to xhigh when max isn't listed.
  const noFast = resolveImportedComposerDefaults(
    {
      importOrigin: { ...baseOrigin, sourceModel: 'gpt-6-luna', sourceThinkingLevel: 'max', sourceFast: true },
      traceLogs: [{ id: 'u1', type: 'user_action', importedFrom: 'codex', text: 'Hi' }],
    },
    'low',
    resolver,
  );
  assert.equal(noFast.status, 'resolved');
  assert.equal(noFast.modelSelection, 'codex:gpt-6-luna');
  assert.equal(noFast.thinkingLevel, 'xhigh');
  assert.equal(noFast.fastMode, undefined);
}

// 3. If and only if subscription is inactive or model unavailable, falls back to current behavior.
{
  const disconnectedResolver = (model: string) =>
    resolveCodexSubscriptionModel(model, makeSnapshot({ status: 'disconnected' }), true);
  const chat = {
    importOrigin: {
      provider: 'codex' as const,
      sourceId: 'sess-2',
      importedAt: 1,
      syncedAt: 1,
      sourceUpdatedAt: 1,
      sourceTitle: 'Disconnected check',
      sourceModel: 'gpt-6.2-sol',
      sourceThinkingLevel: 'max',
      sourceFast: true,
    },
    traceLogs: [{ id: 'u1', type: 'user_action', importedFrom: 'codex', text: 'Hi' }],
  };
  const fallback = resolveImportedComposerDefaults(chat, 'low', disconnectedResolver);
  assert.equal(fallback.status, 'fallback');
  assert.equal(fallback.modelSource, 'default');
  assert.equal(fallback.modelSelection, undefined);
  assert.equal(fallback.fastMode, undefined);
}

// 4. Local continuations, non-matching providers, and user-owned state are never overwritten.
{
  const snapshot = makeSnapshot();
  const resolver = (model: string) => resolveCodexSubscriptionModel(model, snapshot, true);
  const chatWithContinuation = {
    modelSelection: 'anthropic:claude-sonnet-4-5',
    importOrigin: {
      provider: 'codex' as const,
      sourceId: 'sess-3',
      importedAt: 1,
      syncedAt: 1,
      sourceUpdatedAt: 1,
      sourceTitle: 'Continued',
      sourceModel: 'gpt-6.2-sol',
      sourceThinkingLevel: 'high',
      sourceFast: true,
    },
    traceLogs: [{ id: 'u1', type: 'user_action', importedFrom: 'codex', text: 'Hi' }],
  };
  assert.equal(importedChatHasLocalContinuation(chatWithContinuation), true);
  assert.equal(resolveImportedComposerDefaults(chatWithContinuation, 'low', resolver).status, 'not-applicable');

  const chatWithLocalBoundary = {
    importOrigin: chatWithContinuation.importOrigin,
    traceLogs: [
      { id: 'u1', type: 'user_action', importedFrom: 'codex', text: 'Hi' },
      { id: 'u2', type: 'user_action', text: 'Local follow-up' },
    ],
  };
  assert.equal(importedChatHasLocalContinuation(chatWithLocalBoundary), true);

  const claudeImport = {
    importOrigin: {
      provider: 'claude' as const,
      sourceId: 'claude-1',
      importedAt: 1,
      syncedAt: 1,
      sourceUpdatedAt: 1,
      sourceTitle: 'Claude chat',
    },
  };
  assert.equal(resolveImportedComposerDefaults(claudeImport, 'low', resolver).status, 'not-applicable');

  const resolved = resolveImportedComposerDefaults(
    {
      importOrigin: chatWithContinuation.importOrigin,
      traceLogs: [{ id: 'u1', type: 'user_action', importedFrom: 'codex', text: 'Hi' }],
    },
    'low',
    resolver,
  );
  assert.equal(shouldApplyImportedComposerDefaults(undefined, resolved), true);
  assert.equal(shouldApplyImportedComposerDefaults({ modelSource: 'user' }, resolved), false);
  assert.equal(shouldApplyImportedComposerDefaults({ modelSource: 'pending-import' }, resolved), true);
  assert.equal(shouldApplyImportedComposerDefaults({ modelSource: 'default' }, resolved), true);
  assert.equal(
    shouldApplyImportedComposerDefaults({ modelSource: 'import', importedSignature: resolved.importedSignature }, resolved),
    false,
  );
  assert.equal(
    shouldApplyImportedComposerDefaults({ modelSource: 'import', importedSignature: 'old-sig' }, resolved),
    true,
  );
  // Disconnecting subscription reverts unedited 'import' state back to fallback.
  assert.equal(
    shouldApplyImportedComposerDefaults({ modelSource: 'import' }, { status: 'fallback', modelSource: 'default' }),
    true,
  );
  assert.equal(
    shouldApplyImportedComposerDefaults({ modelSource: 'user' }, { status: 'fallback', modelSource: 'default' }),
    false,
  );
}

// 5. Minimal thinking normalization handles unsupported endpoints gracefully.
{
  const caps = {
    provider: 'codex' as const,
    modelId: 'gpt-5',
    levels: ['minimal', 'low', 'medium', 'high'] as const,
    defaultLevel: 'medium' as const,
    parameter: 'reasoning_effort' as const,
    kind: 'effort' as const,
  };
  assert.equal(normalizeImportedThinkingLevel('off', 'codex', 'gpt-5', { ...caps, levels: [...caps.levels] }, 'medium'), 'minimal');
  assert.equal(normalizeImportedThinkingLevel('minimal', 'codex', 'gpt-5', { ...caps, levels: [...caps.levels] }, 'medium'), 'minimal');
}

// 6. Per-chat fastOverride in model-fast-preferences overrides global preference only for supported models.
{
  appStorage.removeItem(MODEL_FAST_PREFERENCES_KEY);
  assert.equal(setModelFastMode('openai:gpt-5.4', true), true);
  assert.equal(getModelFastMode('openai:gpt-5.4'), true);
  assert.equal(getModelFastMode('openai:gpt-5.4', false), false);
  assert.equal(readModelFastRequest('openai:gpt-5.4', false), null);
  assert.equal(setModelFastMode('openai:gpt-5.4', false), true);
  assert.equal(getModelFastMode('openai:gpt-5.4', true), true);
  assert.equal(readModelFastRequest('openai:gpt-5.4', true), 'request-speed:fast:openai:gpt-5.4');
  // Unsupported model never exposes fast mode even when override is true.
  assert.equal(getModelFastMode('anthropic:claude-sonnet-4-5', true), null);
  assert.equal(readModelFastRequest('anthropic:claude-sonnet-4-5', true), null);
}

// 7. Page and side-chat components keep the imported composer resolution and fast-mode wiring.
{
  const repoRoot = process.cwd();
  const pageSource = fs.readFileSync(path.join(repoRoot, 'src/app/page.tsx'), 'utf8');
  for (const symbol of [
    'resolveImportedComposerDefaults',
    'reconcileImportedChatComposer',
    'readSideChatSettings',
    'fastMode',
    'readRuntimeModelWireCapabilities',
    'onFastModeChange',
    "modelSource: 'user'",
  ]) {
    assert.ok(pageSource.includes(symbol), `src/app/page.tsx must keep ${symbol}`);
  }

  const sideChatSource = fs.readFileSync(path.join(repoRoot, 'src/components/chat/workspace-side-chat.tsx'), 'utf8');
  for (const symbol of [
    'fastMode',
    'onFastModeChange',
    "modelSource: 'user'",
    'importedSignature',
  ]) {
    assert.ok(sideChatSource.includes(symbol), `src/components/chat/workspace-side-chat.tsx must keep ${symbol}`);
  }
}

console.log('Import composer defaults integration checks passed.');
