/** Display-only names. Always retain the original ID for routing and storage. */
export function formatModelName(modelId: string): string {
  const name = (modelId.trim().split('/').filter(Boolean).pop() || modelId.trim())
    .replace(/:(?:free|online|nitro|extended|exacto)(?=:|$)/gi, '');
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

const modelSearchText = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s:/_-]+/g, ' ').trim();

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
