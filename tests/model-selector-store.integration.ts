import assert from 'node:assert/strict';
import { filterModelGroups, formatModelName, groupModelsByProvider } from '../src/lib/agent/model-presentation';
import {
  AUTO_MODEL_SELECTION,
  composeApiKeysForSelection,
  ensureModelSelectorEntry,
  isConcreteModelId,
  modelEntryKey,
  normalizeModelSelectorEntries,
  removeModelSelectorEntry,
} from '../src/lib/agent/model-selector-store';
import {
  getGeminiThinkingConfig,
  getModelThinkingOptions,
  inferModelThinkingCapabilities,
  normalizeAdvertisedThinkingLevel,
  normalizeMainAgentThinkingLevel,
  normalizeThinkingLevelForModel,
  resolveModelThinkingCapabilities,
  type ModelThinkingCapabilities,
} from '../src/lib/agent/model-routing';
import { applyCompatibleThinkingParameters } from '../src/lib/agent/provider-capabilities';
import { effortOptions, resolveNativeThinkingValue } from '../src/lib/agent/native-provider/shared';
import { withNativeThinkingParameter } from '../src/lib/native-provider-contract';

assert.equal(formatModelName('google/gemma-4-31b-it:free'), 'Gemma 4 31B IT');
assert.equal(formatModelName('z-ai/glm-5.2:free'), 'GLM 5.2');
assert.equal(formatModelName('minimax/minimax-m2.7:free'), 'MiniMax M2.7');
assert.equal(formatModelName('gemini-3.5-flash-lite'), 'Gemini 3.5 Flash Lite');
assert.equal(formatModelName('openai/o3-mini'), 'o3 Mini');
assert.equal(formatModelName('future-vendor/brand-new-model-9.2-preview'), 'Brand New Model 9.2 Preview');
assert.equal(formatModelName('accounts/vendor/models/NewModel-8b:q4_K_M'), 'NewModel 8B:q4_K_M');
assert.equal(formatModelName(''), '');
const crossProviderModels = [
  { provider: 'future-gateway', modelId: 'vendor/new-model:free' },
  { provider: 'direct-vendor', modelId: 'new-model' },
  { provider: 'future-gateway', modelId: 'vendor/another-model' },
];
assert.deepEqual(groupModelsByProvider(crossProviderModels), [
  { provider: 'future-gateway', models: [crossProviderModels[0], crossProviderModels[2]] },
  { provider: 'direct-vendor', models: [crossProviderModels[1]] },
]);
assert.equal(crossProviderModels[0].modelId, 'vendor/new-model:free');
assert.notEqual(modelEntryKey('openrouter', 'vendor/new-model'), modelEntryKey('groq', 'vendor/new-model'));
assert.deepEqual(groupModelsByProvider([]), []);

const searchableModels = crossProviderModels.map(({ provider, modelId }) => ({
  provider,
  label: formatModelName(modelId),
  modelName: modelId,
}));
const searchableGroups = groupModelsByProvider(searchableModels);
const providerLabels = { 'future-gateway': 'Future Gateway', 'direct-vendor': 'Direct Vendor' };
assert.deepEqual(filterModelGroups(searchableGroups, 'NEW model', providerLabels), [
  { provider: 'future-gateway', models: [searchableModels[0]] },
  { provider: 'direct-vendor', models: [searchableModels[1]] },
]);
assert.deepEqual(filterModelGroups(searchableGroups, 'model:free Future', providerLabels), [
  { provider: 'future-gateway', models: [searchableModels[0]] },
]);
assert.deepEqual(filterModelGroups(searchableGroups, 'future-gateway', providerLabels), [searchableGroups[0]]);
assert.deepEqual(filterModelGroups(searchableGroups, 'direct vendor another', providerLabels), []);
assert.deepEqual(filterModelGroups(searchableGroups, ' / ', providerLabels), []);
assert.equal(filterModelGroups(searchableGroups, '  ', providerLabels), searchableGroups);

const first = ensureModelSelectorEntry([], 'openrouter', 'openai/gpt-test-a');
const multiple = ensureModelSelectorEntry(first, 'openrouter', 'anthropic/claude-test-b');
assert.deepEqual(multiple, [
  { provider: 'openrouter', modelId: 'openai/gpt-test-a' },
  { provider: 'openrouter', modelId: 'anthropic/claude-test-b' },
]);

assert.deepEqual(
  removeModelSelectorEntry(multiple, 'openrouter', 'openai/gpt-test-a'),
  [{ provider: 'openrouter', modelId: 'anthropic/claude-test-b' }],
);

assert.equal(isConcreteModelId('auto'), false);
assert.equal(isConcreteModelId('openrouter/auto'), false);
assert.equal(isConcreteModelId('default-model'), false);
assert.equal(isConcreteModelId('openai/gpt-test-a'), true);

assert.deepEqual(
  normalizeModelSelectorEntries([
    ...multiple,
    { provider: 'openrouter', modelId: 'openai/gpt-test-a' },
    { provider: 'gemini', modelId: AUTO_MODEL_SELECTION },
  ]),
  multiple,
);

const selectedKey = modelEntryKey('openrouter', 'anthropic/claude-test-b');
assert.deepEqual(
  composeApiKeysForSelection(
    { openrouter: 'provider-key' },
    { [selectedKey]: 'model-specific-key' },
    multiple,
    selectedKey,
  ),
  { openrouter: 'model-specific-key' },
);

assert.deepEqual(
  getModelThinkingOptions('gemini', 'gemini-3.6-flash').map(option => option.id),
  ['minimal', 'low', 'medium', 'high'],
);
assert.deepEqual(
  getModelThinkingOptions('gemini', 'gemini-3.8-flash').map(option => option.id),
  ['low', 'medium', 'high'],
);
assert.deepEqual(
  getModelThinkingOptions('gemini', 'gemini-3-pro-preview').map(option => option.id),
  ['low', 'high'],
);
assert.deepEqual(
  getModelThinkingOptions('gemini', 'gemini-3.1-flash-lite-image-preview').map(option => option.id),
  ['minimal', 'high'],
);
assert.deepEqual(
  getModelThinkingOptions('gemini', 'gemini-2.5-flash-lite').map(option => option.id),
  ['off', 'low', 'medium', 'high'],
);
assert.deepEqual(
  getGeminiThinkingConfig('high', 'gemini-3.8-flash', true),
  { thinkingLevel: 'high', includeThoughts: true },
);
assert.deepEqual(
  getGeminiThinkingConfig('medium', 'gemini-2.5-pro', true),
  { thinkingBudget: 8192, includeThoughts: true },
);
assert.deepEqual(
  getModelThinkingOptions('deepseek', 'deepseek-v4-flash').map(option => option.id),
  ['off', 'low', 'high', 'max'],
);
assert.deepEqual(
  getModelThinkingOptions('deepseek', 'deepseek-reasoner').map(option => option.id),
  [],
);
assert.equal(
  inferModelThinkingCapabilities('deepseek', 'deepseek-v4-pro')?.parameter,
  'reasoning_effort',
);

const advertisedThinking: ModelThinkingCapabilities = {
  levels: ['minimal', 'high'],
  defaultLevel: 'high',
  parameter: 'reasoning_effort',
  source: 'provider',
};
assert.deepEqual(
  getModelThinkingOptions('mimo', 'mimo-v2.5-pro', advertisedThinking).map(option => option.id),
  ['minimal', 'high'],
);
assert.equal(
  normalizeThinkingLevelForModel('medium', 'mimo', 'mimo-v2.5-pro', advertisedThinking),
  'high',
);

const deepSeekOff: Record<string, unknown> = {};
applyCompatibleThinkingParameters(deepSeekOff, 'deepseek', 'deepseek-v4-flash', {
  level: 'off',
  capabilities: inferModelThinkingCapabilities('deepseek', 'deepseek-v4-flash'),
});
assert.deepEqual(deepSeekOff, { reasoning_effort: 'none' });

const deepSeekMax: Record<string, unknown> = {};
applyCompatibleThinkingParameters(deepSeekMax, 'deepseek', 'deepseek-v4-pro', {
  level: 'max',
  capabilities: inferModelThinkingCapabilities('deepseek', 'deepseek-v4-pro'),
});
assert.deepEqual(deepSeekMax, {
  reasoning_effort: 'max',
});

assert.equal(normalizeAdvertisedThinkingLevel('Extra High'), 'xhigh');
assert.equal(normalizeAdvertisedThinkingLevel('extra_high'), 'xhigh');
assert.equal(normalizeAdvertisedThinkingLevel('x-high'), 'xhigh');
assert.equal(normalizeAdvertisedThinkingLevel('extra_low'), 'minimal');
assert.equal(normalizeAdvertisedThinkingLevel('min'), 'minimal');
assert.equal(normalizeAdvertisedThinkingLevel('med'), 'medium');
assert.equal(normalizeAdvertisedThinkingLevel('maximum'), 'max');
assert.equal(normalizeAdvertisedThinkingLevel('disabled'), 'off');
assert.equal(normalizeAdvertisedThinkingLevel('no_thinking'), 'off');
assert.equal(normalizeAdvertisedThinkingLevel('adaptive'), 'high');
assert.equal(normalizeMainAgentThinkingLevel('HIGH'), 'high');
assert.equal(normalizeMainAgentThinkingLevel('Extra High'), 'xhigh');
assert.equal(normalizeMainAgentThinkingLevel('DISABLED'), 'off');

const claudeCodeThinking = effortOptions('claude-code', 'claude-opus-4-6', ['low', 'medium', 'high', 'max'], 'high');
assert.ok(claudeCodeThinking?.parameter === 'output_config.effort');
assert.deepEqual(getModelThinkingOptions('claude-code', 'claude-opus-4-6', claudeCodeThinking).map(o => o.id), ['low', 'medium', 'high', 'max']);
assert.equal(
  resolveNativeThinkingValue('claude-code', { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', thinking: claudeCodeThinking }, 'LOW'),
  'low',
);
assert.equal(
  resolveNativeThinkingValue('claude-code', { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', thinking: claudeCodeThinking }, 'minimal'),
  'high',
);
assert.equal(
  resolveNativeThinkingValue('claude-code', { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', thinking: claudeCodeThinking }, 'extra_high'),
  'high',
);

const cursorThinking = effortOptions(
  'cursor',
  'composer-reasoning',
  [{ value: 'none' }, { value: 'extra_high', label: 'Extra High' }],
  'Extra High',
);
assert.equal(cursorThinking?.parameter, 'reasoning_effort');
assert.equal(cursorThinking?.defaultLevel, 'xhigh');
assert.deepEqual(getModelThinkingOptions('cursor', 'composer-reasoning', cursorThinking).map(o => o.id), ['off', 'xhigh']);
assert.equal(
  resolveNativeThinkingValue('cursor', { id: 'composer-reasoning', label: 'Composer', thinking: cursorThinking }, 'Extra High'),
  'extra_high',
);

const legacyCachedNative = withNativeThinkingParameter('grok-build', {
  levels: ['off', 'high'],
  wireValues: { off: 'disabled', high: 'enabled' },
  source: 'provider',
});
assert.equal(legacyCachedNative?.parameter, 'thought_level');
assert.deepEqual(getModelThinkingOptions('grok-build', 'grok-code', legacyCachedNative).map(o => o.id), ['off', 'high']);

const anthropicOffParams: Record<string, any> = {};
applyCompatibleThinkingParameters(anthropicOffParams, 'anthropic', 'claude-opus-4-6', {
  level: 'off',
  capabilities: { levels: ['off', 'low', 'medium', 'high', 'max'], parameter: 'output_config.effort', source: 'provider' },
});
assert.deepEqual(anthropicOffParams.thinking, { type: 'disabled' });
assert.equal(anthropicOffParams.output_config, undefined);

const anthropicCustomParams: Record<string, any> = {};
applyCompatibleThinkingParameters(anthropicCustomParams, 'anthropic', 'claude-opus-4-6', {
  level: 'max',
  capabilities: {
    levels: ['low', 'medium', 'high', 'max'],
    wireValues: { max: 'max' },
    parameter: 'output_config.effort',
    source: 'provider',
  },
});
assert.deepEqual(anthropicCustomParams.output_config, { effort: 'max' });

assert.equal(resolveModelThinkingCapabilities('openai', 'gpt-5.4-mini')?.defaultLevel, 'off');
assert.equal(resolveModelThinkingCapabilities('gemini', 'gemini-3-flash-preview-09-2026')?.defaultLevel, 'high');

console.log('model selector store integration tests passed');
