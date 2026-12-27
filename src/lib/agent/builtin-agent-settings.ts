import { CODING_MODES } from '../code/coding-modes';

export const BUILTIN_AGENT_MODES = [
  ...CODING_MODES.map(mode => ({ id: mode.id, label: mode.label, description: mode.description })),
  { id: 'general', label: 'General', description: 'Everyday tasks with the shared agent tool library.' },
  { id: 'chat', label: 'Chat', description: 'Direct conversation with optional web search.' },
] as const;

export type BuiltinAgentId = 'coding-lite' | 'coding-heavy' | 'general' | 'chat';
export type AgentToolSettings = Partial<Record<BuiltinAgentId, Record<string, boolean>>>;
export type AgentToolCatalogEntry = { name: string; label: string; description: string; category: string };
export type AgentToolSettingsResponse = {
  settings: AgentToolSettings;
  tools: AgentToolCatalogEntry[];
  defaults: Record<BuiltinAgentId, string[]>;
};

export function isBuiltinAgentId(value: unknown): value is BuiltinAgentId {
  return BUILTIN_AGENT_MODES.some(mode => mode.id === value);
}

export const AGENT_TOOL_DISPLAY_COPY: Readonly<Record<string, { label: string; description: string }>> = {
  device: { label: 'Device', description: 'Connect, view and control Android phones, emulators and iOS Simulators. Share a phone from the Device tab.' },
  workspace_run_command: { label: 'Terminal', description: 'Run shell commands, inspect files and manage processes.' },
  workspace_edit_file: { label: 'File editing', description: 'Create, update or delete project files.' },
  web_search: { label: 'Web search', description: 'Search the web for current information and sources.' },
  ask_user: { label: 'Ask questions', description: 'Ask you a quick question when details are missing.' },
  task_decomposer: { label: 'Task planning', description: 'Break complex work into clear steps or a reviewable plan.' },
  task_checkpoint: { label: 'Plan updates', description: 'Track step progress and revise active plans.' },
  context_memory: { label: 'Chat memory', description: 'Recall earlier details and decisions from this chat.' },
  wait_timer: { label: 'Wait timer', description: 'Pause briefly while waiting for running work.' },
  scheduled_tasks: { label: 'Scheduled tasks', description: 'Create and manage one-time or recurring tasks.' },
  get_skill_guidelines: { label: 'Skill guides', description: 'Load specialized instructions for complex workflows.' },
  image_generator: { label: 'Image creation', description: 'Generate or edit images from text prompts.' },
  image_asset_search: { label: 'Image search', description: 'Find reference images and visual assets online.' },
  video_generator: { label: 'Video creation', description: 'Generate short video clips using a connected provider.' },
  computer: { label: 'Desktop apps', description: 'Inspect native app windows and controls. Requires Computer Use.' },
  screen_agent: { label: 'Computer actions', description: 'Control screen clicks, typing and mouse actions. Requires Computer Use.' },
  screenshot_capture: { label: 'Screenshots', description: 'Capture a screenshot of the current screen.' },
  desktop_notification: { label: 'Notifications', description: 'Show desktop notifications when needed.' },
  agent_communicate: { label: 'Agent messaging', description: 'Send updates and coordinate with other agents.' },
  spawn_sub_agent: { label: 'Sub-agents', description: 'Delegate focused parts of a task to helper agents.' },
  channel_agent: { label: 'Channels', description: 'Read and respond through connected messaging channels.' },
  gateway_bridge: { label: 'Gateway bridge', description: 'Connect with enabled external gateway services.' },
  connector_mcp: { label: 'Connected apps', description: 'Use tools from your connected external apps.' },
  preview_status: { label: 'Browser tabs', description: 'List open preview tabs and running local servers.' },
  preview_open: { label: 'Open browser', description: 'Open a website or local app in the shared browser.' },
  preview_navigate: { label: 'Page navigation', description: 'Open links, go back or forward, and reload pages.' },
  preview_snapshot: { label: 'Read webpage', description: 'Inspect page content, layout and console errors.' },
  preview_act: { label: 'Page controls', description: 'Click, type, scroll and interact with webpages.' },
  preview_evaluate: { label: 'Page scripts', description: 'Run JavaScript inside the active browser page.' },
  preview_wait_for: { label: 'Page wait', description: 'Wait for page text, elements or links to load.' },
  preview_resize: { label: 'Viewport size', description: 'Switch between desktop, tablet and mobile sizes.' },
  preview_set_appearance: { label: 'Page theme & zoom', description: 'Switch light or dark mode and adjust page zoom.' },
  preview_dialog: { label: 'Browser popups', description: 'Accept or dismiss browser alerts and prompts.' },
  preview_recording: { label: 'Screen recording', description: 'Record a short video of the browser preview.' },
  preview_close: { label: 'Close browser tab', description: 'Close a browser tab opened by the agent.' },
};

const LABEL_ACRONYMS: Readonly<Record<string, string>> = {
  api: 'API',
  cli: 'CLI',
  css: 'CSS',
  html: 'HTML',
  http: 'HTTP',
  id: 'ID',
  json: 'JSON',
  mcp: 'MCP',
  pdf: 'PDF',
  sql: 'SQL',
  ui: 'UI',
  url: 'URL',
};

function humanizeToolName(raw: string): string {
  const words = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._:/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  if (!words.length) return 'Tool';
  return words
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (LABEL_ACRONYMS[lower]) return LABEL_ACRONYMS[lower];
      return index === 0 ? lower[0].toUpperCase() + lower.slice(1) : lower;
    })
    .join(' ');
}

export function formatToolDisplayLabel(name: string, label?: string): string {
  const curated = AGENT_TOOL_DISPLAY_COPY[name]?.label;
  if (curated) return curated;
  const trimmed = label?.trim() || '';
  if (trimmed && !/[_]/.test(trimmed) && trimmed.toLowerCase() !== name.trim().toLowerCase()) {
    return trimmed;
  }
  return humanizeToolName(trimmed || name);
}

export function getToolDisplayCopy(name: string, category?: string): { label: string; description: string } {
  const curated = AGENT_TOOL_DISPLAY_COPY[name];
  if (curated) return curated;
  const cleanCategory = category ? humanizeToolName(category) : 'Built-in';
  return {
    label: humanizeToolName(name),
    description: `${cleanCategory} capability for your agent.`,
  };
}

export function normalizeAgentToolSettings(value: unknown): AgentToolSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: AgentToolSettings = {};
  for (const { id } of BUILTIN_AGENT_MODES) {
    const entry = (value as Record<string, unknown>)[id];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    result[id] = Object.fromEntries(Object.entries(entry).filter(([name, enabled]) =>
      /^[a-zA-Z0-9_-]{1,128}$/.test(name) && typeof enabled === 'boolean',
    )) as Record<string, boolean>;
  }
  return result;
}
