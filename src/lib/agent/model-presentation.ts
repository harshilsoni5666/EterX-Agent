const MODEL_ROUTE_TAG = /:(free|online|nitro|extended|exacto)(?=:|$)/gi;

const modelIdBasename = (modelId: string) => modelId.trim().split('/').filter(Boolean).pop() || modelId.trim();

/** Display-only names. Always retain the original ID for routing and storage. */
export function formatModelName(modelId: string): string {
  const name = modelIdBasename(modelId).replace(MODEL_ROUTE_TAG, '');
  const tagStart = name.indexOf(':');
  const tag = tagStart < 0 ? '' : name.slice(tagStart);
  const base = tagStart < 0 ? name : name.slice(0, tagStart);
  return base
    .replace(/[-_]+/g, ' ')
    .split(/\s+/)
    .map(word => {
      const brands: Record<string, string> = {
        gpt: 'GPT', oss: 'OSS', glm: 'GLM', ox: 'OX', ai: 'AI', it: 'IT',
        minimax: 'MiniMax', deepseek: 'DeepSeek', chatgpt: 'ChatGPT',
        qwen: 'Qwen', llama: 'Llama', gemma: 'Gemma', gemini: 'Gemini',
      };
      return brands[word.toLowerCase()]
        || (/^\d+(?:\.\d+)?b$/i.test(word) ? word.toUpperCase()
          : /^o\d/i.test(word) ? word.toLowerCase()
          : word.charAt(0).toUpperCase() + word.slice(1));
    }).join(' ') + tag;
}

type ModelPickerChoice = { optionKey: string; provider: string; label: string; modelName: string };

/** Qualify matching names in the picker while keeping each option on a single line. */
export function getModelPickerNames(models: readonly ModelPickerChoice[]): Map<string, string> {
  const groups = new Map<string, ModelPickerChoice[]>();
  for (const model of models) {
    const key = `${model.provider}:${model.label.toLowerCase()}`;
    const group = groups.get(key);
    if (group) group.push(model);
    else groups.set(key, [model]);
  }

  const names = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const candidates = group.map(model => {
      const tags = Array.from(modelIdBasename(model.modelName).matchAll(MODEL_ROUTE_TAG), ([, tag]) => formatModelName(tag));
      const name = tags.length ? `${model.label} (${tags.join(', ')})` : model.label;
      return { model, name, key: name.toLowerCase() };
    });
    const counts = new Map<string, number>();
    for (const { key } of candidates) counts.set(key, (counts.get(key) ?? 0) + 1);
    for (const { model, name, key } of candidates) {
      // The full ID distinguishes models whose display names and route tags still match.
      names.set(model.optionKey, counts.get(key) === 1 ? name : model.modelName);
    }
  }
  return names;
}

/** Group by the serving provider, preserving saved order inside each group. */
export function groupModelsByProvider<T extends { provider: string }>(models: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const model of models) {
    const group = groups.get(model.provider);
    if (group) group.push(model);
    else groups.set(model.provider, [model]);
  }
  return Array.from(groups, ([provider, models]) => ({ provider: models[0].provider as T['provider'], models }));
}

const SEARCH_TEXT_CACHE_LIMIT = 1500;
const searchTextCache = new Map<string, string>();
const modelSearchText = (value: string) => {
  const cached = searchTextCache.get(value);
  if (cached !== undefined) return cached;
  const normalized = value.normalize('NFKC').toLowerCase().replace(/[\s:/_-]+/g, ' ').trim();
  if (searchTextCache.size >= SEARCH_TEXT_CACHE_LIMIT) {
    const oldest = searchTextCache.keys().next().value;
    if (oldest !== undefined) searchTextCache.delete(oldest);
  }
  searchTextCache.set(value, normalized);
  return normalized;
};

/** Match every search term across the model name, raw ID, and serving provider. */
export function filterModelGroups<Provider extends string, Model extends { label: string; modelName: string }>(
  groups: { provider: Provider; models: Model[] }[],
  query: string,
  providerLabels: Readonly<Record<Provider, string>>,
) {
  if (!query.trim()) return groups;
  const terms = modelSearchText(query).split(' ').filter(Boolean);
  if (terms.length === 0) return [];

  return groups.flatMap(({ provider, models }) => {
    const providerText = modelSearchText(`${provider} ${providerLabels[provider]}`);
    const matches = models.filter(model => {
      const text = `${providerText} ${modelSearchText(`${model.label} ${model.modelName}`)}`;
      return terms.every(term => text.includes(term));
    });
    return matches.length ? [{ provider, models: matches }] : [];
  });
}
