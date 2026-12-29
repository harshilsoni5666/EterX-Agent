import { PREVIEW_TOOL_NAMES } from '../preview/tool-names';

export const WORKER_SCHEMA_TOOL = 'load_worker_tools';

// Keep workspace, web search, questions, memory, planning and coordination
// directly callable. Only large, specialized families are candidates.
const families = {
  browser: [...PREVIEW_TOOL_NAMES],
  desktop: ['computer', 'screen_agent', 'screenshot_capture', 'device'],
  media: ['image_generator', 'image_asset_search', 'video_generator'],
  connectors: ['connector_mcp', 'connector_rest', 'channel_agent', 'gateway_bridge'],
};
const familyByTool = new Map<string, string>();
for (const [family, names] of Object.entries(families)) {
  for (const name of names) familyByTool.set(name, family);
}

// Preload likely tools for explicit assignments, including common requests
// which use everyday language rather than a registry name.
const intent = new Map<string, string>();
for (const [group, words] of Object.entries({
  desktop: ['screenshot', 'screenshots', 'emulator', 'simulator', 'screen_agent', 'ios', 'android'],
  browser: ['browser', 'webpage', 'website', 'playwright', 'preview'],
  media: ['image', 'images', 'illustration', 'logo', 'video', 'videos', 'thumbnail'],
  connectors: ['connector', 'mcp', 'gmail', 'slack', 'telegram', 'email', 'calendar', 'notion'],
})) for (const word of words) intent.set(word, group);

type WorkerTools = { loaded: Set<string>; offered: Map<string, string[]>; primed: boolean };
const workers = new WeakMap<object, WorkerTools>();

export function hasWorkerSchemaLoader(context: object) {
  return Boolean(workers.get(context)?.offered.size);
}

/** Choose from tools which already passed the live capability policy.
 * Each child has an independent context, including parallel siblings. */
export function workerToolSchemas<T extends { name: string }>(
  context: object, eligible: T[], brief: string, coding: boolean, channel: boolean,
) {
  const previous = workers.get(context);
  if (eligible.length < 12 || eligible.some(tool => tool.name === WORKER_SCHEMA_TOOL)) {
    previous?.offered.clear();
    return;
  }
  const state = previous ?? { loaded: new Set<string>(), offered: new Map<string, string[]>(), primed: false };
  // Inspect a worker's initial brief once. Keep only recognized family
  // names, even for a large delegated transcript or pasted file.
  if (!state.primed && brief) {
    for (const [word] of brief.toLowerCase().matchAll(/[a-z][a-z0-9_]*/g)) {
      const family = familyByTool.get(word) ?? intent.get(word);
      if (family) state.loaded.add(family);
      if (Object.hasOwn(families, word)) state.loaded.add(word);
    }
    state.primed = true;
  }
  if (!previous) workers.set(context, state);
  const offered = new Map<string, string[]>();
  for (const { name } of eligible) {
    const family = familyByTool.get(name);
    if (!family) continue;
    if ((family === 'browser' && coding) ||
      (family === 'connectors' && channel)) state.loaded.add(family);
    const names = offered.get(family) ?? [];
    names.push(name);
    offered.set(family, names);
  }
  const deferred = [...offered].filter(([family]) => !state.loaded.has(family));
  const names = new Set(deferred.flatMap(([, group]) => group));
  if (names.size < 3) {
    state.offered.clear();
    return;
  }
  state.offered = new Map(deferred);
  const catalog = deferred.map(([family, group]) => `${family} (${group.join(', ')})`).join('. ');
  return {
    direct: eligible.filter(tool => !names.has(tool.name)),
    declaration: {
      name: WORKER_SCHEMA_TOOL,
      description: `Load additional tool definitions for the next model request. Request all needed groups together. ${catalog}.`,
      parameters: {
        type: 'object', required: ['groups'],
        properties: { groups: { type: 'array', items: { type: 'string', enum: deferred.map(([family]) => family) } } },
      },
    },
  };
}

// The loader only requests schemas. It cannot invoke a tool, change access
// settings or bypass the policy check at the next model and execution boundary.
export function loadWorkerToolSchemas(context: object, args: unknown) {
  const state = workers.get(context);
  const groups = (args as { groups?: unknown } | null)?.groups;
  if (!state || !Array.isArray(groups) || !groups.length ||
      groups.some(group => typeof group !== 'string' || !state.offered.has(group))) {
    return { success: false, error: 'Select groups listed in the current load_worker_tools declaration.' };
  }
  for (const group of groups) state.loaded.add(group);
  return { success: true, requested: [...new Set(groups)], message: 'Use the available tool definitions on your next turn.' };
}
