import type { AntigravityModel } from '../../antigravity-contract';
import { normalizeAdvertisedThinkingLevel, normalizeModelThinkingCapabilities, type MainAgentThinkingLevel } from '../model-routing';
import { isConcreteModelId } from '../model-selector-store';
import type { AntigravityAcpClient } from './acp';

export function configOptions(result: any): any[] {
  return Array.isArray(result?.configOptions) ? result.configOptions : [];
}

export const selectOptions = (option: any): Array<{ value: string; name?: string }> =>
  (Array.isArray(option?.options) ? option.options : [])
    .flatMap((entry: any) => Array.isArray(entry?.options) ? entry.options : [entry])
    .filter((entry: any) => typeof entry?.value === 'string');

export const modelOption = (result: any) => configOptions(result).find(option =>
  (option?.category === 'model' || option?.id === 'model') && (option?.type === undefined || option?.type === 'select'));
const THINKING_OPTION_PATTERN = /^(?:thought|thinking|reasoning)[_-]?(?:level|effort)$|^effort$/i;

export const thinkingOption = (result: any) => configOptions(result).find(option =>
  (option?.type === undefined || option?.type === 'select')
  && (THINKING_OPTION_PATTERN.test(String(option?.category ?? '').trim())
    || THINKING_OPTION_PATTERN.test(String(option?.id ?? '').trim())));

export function sessionModels(result: any): AntigravityModel[] {
  const config = modelOption(result);
  const offered = config ? selectOptions(config).map(option => ({ id: option.value, label: option.name }))
    : (Array.isArray(result?.models?.availableModels) ? result.models.availableModels : []).map((model: any) => ({ id: model?.modelId, label: model?.name }));
  const models = new Map<string, AntigravityModel>();
  for (const model of offered) {
    if (typeof model.id !== 'string' || !isConcreteModelId(model.id) || model.id.length > 220) continue;
    models.set(model.id, { id: model.id, label: typeof model.label === 'string' && model.label.trim() ? model.label.slice(0, 200) : model.id, thinking: null });
  }
  const list = [...models.values()];
  const labelCounts = new Map<string, number>();
  for (const item of list) labelCounts.set(item.label, (labelCounts.get(item.label) ?? 0) + 1);
  return list.map(item => (labelCounts.get(item.label) ?? 0) > 1
    ? { ...item, label: `${item.label} (${item.id})`.slice(0, 200) }
    : item);
}

function thinkingLevel(value: string, label?: string): MainAgentThinkingLevel | undefined {
  return normalizeAdvertisedThinkingLevel(value) ?? normalizeAdvertisedThinkingLevel(label) ?? undefined;
}

const THINKING_FALLBACKS: Record<MainAgentThinkingLevel, readonly MainAgentThinkingLevel[]> = {
  off: ['off', 'minimal', 'low'],
  minimal: ['minimal', 'low', 'off', 'medium', 'high'],
  low: ['low', 'minimal', 'medium', 'high'],
  medium: ['medium', 'high', 'low', 'minimal'],
  high: ['high', 'xhigh', 'max', 'medium', 'low'],
  xhigh: ['xhigh', 'max', 'high', 'medium', 'low'],
  max: ['max', 'xhigh', 'high', 'medium', 'low'],
};

const LEGACY_SUFFIX_PATTERN = /^(.+?)-(off|minimal|extra-low|low|medium|high|xhigh|max|tiered)$/i;

export function resolveAntigravityWireThinking(
  result: any,
  modelId: string,
  requested: MainAgentThinkingLevel | undefined,
): { configId: string; currentValue?: string; value: string } | null {
  if (!requested) return null;
  const config = thinkingOption(result);
  const wireValues = modelThinking(result, modelId)?.wireValues;
  if (!config || !wireValues) return null;
  for (const candidate of THINKING_FALLBACKS[requested] ?? [requested]) {
    const wire = wireValues[candidate];
    if (wire) return { configId: config.id, currentValue: config.currentValue, value: wire };
  }
  return null;
}

export function modelThinking(result: any, modelId: string) {
  const config = thinkingOption(result);
  if (!config) return null;
  const wireValues: Partial<Record<MainAgentThinkingLevel, string>> = {};
  for (const { value, name } of selectOptions(config)) {
    const level = thinkingLevel(value, name);
    if (level) wireValues[level] = value;
  }
  return normalizeModelThinkingCapabilities({
    provider: 'antigravity', modelId, source: 'provider', kind: 'effort', parameter: 'thought_level',
    levels: Object.keys(wireValues), wireValues, defaultLevel: thinkingLevel(String(config.currentValue || '')),
  });
}

export function resolveOfferedAntigravityModel(models: readonly { id: string }[], model: string): string | null {
  if (!model) return null;
  if (models.some(option => option.id === model)) return model;
  const legacyMatch = LEGACY_SUFFIX_PATTERN.exec(model);
  return legacyMatch && models.some(option => option.id === legacyMatch[1]) ? legacyMatch[1] : null;
}

export async function selectSessionModel(client: AntigravityAcpClient, session: any, model: string, skipIfCurrent = true) {
  const available = sessionModels(session);
  const resolvedModel = resolveOfferedAntigravityModel(available, model);
  if (!resolvedModel) {
    throw new Error('This model is unavailable for the connected Google account. Refresh Antigravity models in Subscription settings and select an available model.');
  }
  const config = modelOption(session);
  const current = config?.currentValue ?? session?.models?.currentModelId;
  if (skipIfCurrent && resolvedModel === current) return session;
  if (config) {
    const response = await client.request('session/set_config_option', { sessionId: client.sessionId, configId: config.id, value: resolvedModel });
    if (Array.isArray(response?.configOptions)) {
      client.configOptions = response.configOptions;
      return { ...session, configOptions: response.configOptions };
    }
    return client.configOptions ? { ...session, configOptions: client.configOptions } : session;
  }
  await client.request('session/set_model', { sessionId: client.sessionId, modelId: resolvedModel });
  return client.configOptions ? { ...session, configOptions: client.configOptions } : session;
}

export async function selectSessionThinking(
  client: AntigravityAcpClient,
  session: any,
  modelId: string,
  requested: MainAgentThinkingLevel | undefined,
) {
  const rawSuffix = !requested ? LEGACY_SUFFIX_PATTERN.exec(modelId)?.[2]?.toLowerCase() : undefined;
  const suffix = rawSuffix ? (normalizeAdvertisedThinkingLevel(rawSuffix) ?? undefined) : undefined;
  const desired = requested ?? suffix;
  const resolved = resolveAntigravityWireThinking(session, modelId, desired);
  if (resolved && resolved.value !== resolved.currentValue) {
    try {
      const response = await client.request('session/set_config_option', {
        sessionId: client.sessionId,
        configId: resolved.configId,
        value: resolved.value,
      });
      if (Array.isArray(response?.configOptions)) client.configOptions = response.configOptions;
    } catch (error: any) {
      // Some Antigravity models advertise a thinking option that rejects non-default values with -32602.
      if (error?.code !== -32602) throw error;
    }
  }
}

export async function setSessionMode(client: AntigravityAcpClient, session: any, mode: 'default' | 'plan') {
  const config = configOptions(session).find(option => option?.category === 'mode' || option?.id === 'mode');
  if (selectOptions(config).some(option => option.value === mode)) {
    if (config.currentValue !== mode) await client.request('session/set_config_option', { sessionId: client.sessionId, configId: config.id, value: mode });
  } else if (session?.modes?.availableModes?.some((option: any) => option.id === mode) && session.modes.currentModeId !== mode) {
    await client.request('session/set_mode', { sessionId: client.sessionId, modeId: mode });
  }
}
