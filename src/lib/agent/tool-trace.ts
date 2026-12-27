import path from 'path';
import { formatTerminalProgram } from './terminal-invocation';

export type ToolTraceLabel = {
  text: string;
  type: string;
  iconCategory: string;
  argKey?: string;
};

export type ToolTraceFields = {
  secondary: string;
  filename?: string;
  files?: string[];
  fileCount?: number;
};

export { buildLineDiffPreview, type DiffLine } from '../line-diff';

const TOOL_NAME_ALIASES: Record<string, string> = {
  // Normalize provider casing without preserving retired workspace tools.
  workspace_edit_file: 'workspace_edit_file',
  workspace_run_command: 'workspace_run_command',
};

/** Strip common provider/namespace wrappers when resolving human display labels. */
function stripToolNamespaces(value: string): string {
  return value.replace(/^(?:functions\.|default_api:|tools\.)/i, '').trim();
}

/** Humanize an identifier segment into space-separated words without snake/camel leakage. */
function humanizeIdentifierSegment(value: string, sentenceCase = false): string {
  const words = value
    .replace(/^workspace_/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .trim();
  if (!words) return '';
  if (sentenceCase) {
    const lower = words.toLowerCase();
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  }
  return words.replace(/\b\w/g, char => char.toUpperCase());
}

/** Keep provider aliases and legacy short names from leaking into UI traces. */
export function normalizeToolTraceName(name: unknown): string {
  const value = String(name || '').trim();
  if (!value) return '';
  const alias = value.toLowerCase().replace(/[\s-]+/g, '_');
  return TOOL_NAME_ALIASES[alias] || value;
}

const TOOL_DISPLAY_LABELS: Record<string, string> = {
  task_decomposer: 'Preparing plan',
  task_checkpoint: 'Updating plan',
  workspace_edit_file: 'Editing file',
  write_workspace_file: 'Writing file',
  write_file: 'Writing file',
  create_file: 'Creating file',
  delete_file: 'Deleting file',
  apply_patch: 'Applying patch',
  edit_file: 'Editing file',
  replace_file_content: 'Editing file',
  multi_replace_file_content: 'Editing file',
  str_replace_editor: 'Editing file',
  workspace_read_file: 'Reading file',
  read_workspace_file: 'Reading file',
  read_file: 'Reading file',
  read_many_files: 'Reading files',
  view_file: 'Reading file',
  open_file: 'Reading file',
  list_dir: 'Exploring project',
  list_files: 'Exploring project',
  find_by_name: 'Searching files',
  glob: 'Searching files',
  glob_files: 'Searching files',
  search_codebase: 'Searching codebase',
  grep_search: 'Searching codebase',
  grep: 'Searching codebase',
  ripgrep: 'Searching codebase',
  code_intelligence: 'Analyzing code',
  workspace_run_command: 'Running command',
  run_terminal_command: 'Running command',
  terminal_access: 'Running command',
  exec_command: 'Running command',
  run_command: 'Running command',
  bash: 'Running command',
  powershell: 'Running command',
  shell: 'Running command',
  code_execution: 'Running code',
  write_stdin: 'Sending input',
  manage_terminal_task: 'Managing process',
  git_operations: 'Running Git operation',
  db_query: 'Querying database',
  database: 'Querying database',
  spawn_sub_agent: 'Managing agent work',
  agent: 'Managing sub-agent',
  subagent: 'Managing sub-agent',
  agent_communicate: 'Messaging agent',
  send_message: 'Messaging agent',
  ask_user: 'Waiting for input',
  wait_timer: 'Waiting',
  scheduled_tasks: 'Managing schedule',
  context_memory: 'Checking memory',
  context_compaction: 'Compacting context',
  get_skill_guidelines: 'Reading skill guide',
  todo_write: 'Updating plan',
  create_task: 'Preparing plan',
  update_task: 'Updating plan',
  web_search: 'Searching the web',
  google_search: 'Searching the web',
  search_web: 'Searching the web',
  browser_search: 'Searching the web',
  web_fetch: 'Reading web sources',
  fetch_url: 'Reading web sources',
  read_url: 'Reading web sources',
  read_url_content: 'Reading web sources',
  read_web_page: 'Reading web sources',
  web_research: 'Researching the web',
  deep_research: 'Researching the web',
  crawl_website: 'Exploring website',
  map_website: 'Mapping website',
  web_run: 'Searching the web',
  browser_control: 'Using browser',
  device: 'Using mobile device',
  preview_status: 'Checking browser previews',
  preview_open: 'Opening browser preview',
  preview_navigate: 'Navigating preview',
  preview_snapshot: 'Inspecting preview page',
  preview_act: 'Interacting with preview',
  preview_evaluate: 'Evaluating in preview',
  preview_wait_for: 'Waiting for preview',
  preview_resize: 'Resizing preview viewport',
  preview_set_appearance: 'Updating preview appearance',
  preview_dialog: 'Handling browser dialog',
  preview_recording: 'Recording browser preview',
  preview_close: 'Closing browser preview',
  browser_subagent: 'Using browser',
  web_browser: 'Using browser',
  computer: 'Using computer',
  computer_use: 'Using computer',
  screen_agent: 'Using computer',
  screenshot_capture: 'Taking screenshot',
  desktop_notification: 'Sending notification',
  image_generator: 'Generating image',
  generate_image: 'Generating image',
  video_generator: 'Generating video',
  image_asset_search: 'Searching images',
  channel_agent: 'Managing channel',
  gateway_bridge: 'Using Gateway service',
  connector_mcp: 'Using connected service',
  imported_action_results: 'Reviewing results',
  agent_builder_get_profile: 'Reading agent profile',
  agent_builder_list_capabilities: 'Exploring capabilities',
  agent_builder_save_profile: 'Updating agent profile',
  agent_builder_attach_main_tool: 'Adding capability',
  agent_builder_remove_tool: 'Removing capability',
  agent_builder_attach_all_main_tools: 'Configuring tool access',
  agent_builder_attach_connector_tools: 'Connecting services',
  agent_builder_define_tool: 'Creating custom capability',
  agent_builder_run_quality_check: 'Checking agent quality',
  agent_builder_finalize: 'Finalizing agent profile',
  agent_builder_save_flow: 'Updating workflow',
  agent_builder_list_flows: 'Reviewing workflows',
  agent_builder_delete_flow: 'Removing workflow',
  agent_builder_run_flow: 'Running workflow',
  agent_flow_blackboard_set: 'Updating workflow state',
  agent_flow_blackboard_get: 'Reading workflow state',
  agent_flow_blackboard_list: 'Reading workflow state',
  agent_tool_load: 'Loading temporary capability',
  agent_tool_unload: 'Unloading temporary capability',
};

const MCP_BUILTIN_SERVERS = new Set(['eterx', 'search', 'workspace', 'filesystem', 'web']);

/** Human label for traces, including provider aliases, MCP tools, and unknown custom names. */
export function getToolDisplayLabel(name: unknown): string {
  const normalized = normalizeToolTraceName(name);
  const raw = stripToolNamespaces(normalized);
  if (!raw) return 'Tool action';

  const lookupKey = normalizeToolTraceName(raw).toLowerCase().replace(/[\s-]+/g, '_');
  if (TOOL_DISPLAY_LABELS[raw]) return TOOL_DISPLAY_LABELS[raw];
  if (TOOL_DISPLAY_LABELS[normalized]) return TOOL_DISPLAY_LABELS[normalized];
  if (TOOL_DISPLAY_LABELS[lookupKey]) return TOOL_DISPLAY_LABELS[lookupKey];

  const mcpMatch = raw.match(/^mcp__(.+?)__(.+)$/i);
  if (mcpMatch) {
    const server = String(mcpMatch[1] || '').trim();
    const tool = stripToolNamespaces(String(mcpMatch[2] || '').trim());
    const toolKey = normalizeToolTraceName(tool).toLowerCase().replace(/[\s-]+/g, '_');
    if (server.toLowerCase().includes('playwright') || /^browser/i.test(toolKey)) {
      return 'Using browser';
    }
    if ((MCP_BUILTIN_SERVERS.has(server.toLowerCase()) || TOOL_DISPLAY_LABELS[toolKey]) && TOOL_DISPLAY_LABELS[toolKey]) {
      return TOOL_DISPLAY_LABELS[toolKey];
    }
    const serverLabel = humanizeIdentifierSegment(server);
    const toolLabel = humanizeIdentifierSegment(tool, true);
    if (serverLabel && toolLabel) return `${serverLabel}: ${toolLabel}`;
    return serverLabel ? `Using ${serverLabel}` : 'Using connected service';
  }

  return humanizeIdentifierSegment(raw) || 'Tool action';
}

/** Replace a raw tool identifier leaking into a short trace subtitle. */
export function normalizeToolTraceText(value: unknown): string {
  const text = String(value || '').trim();
  if (!text) return '';

  const namespaced = text.match(/^(?:functions\.|default_api:|tools\.)(.+)$/i);
  if (namespaced && !/\s/.test(namespaced[1])) {
    return getToolDisplayLabel(namespaced[1]);
  }
  if (/^mcp__.+?__.+$/i.test(text) && !/\s/.test(text)) {
    return getToolDisplayLabel(text);
  }

  // Exact single-token tool identifier (including single-word tools like "computer" or "bash").
  if (!/\s/.test(text)) {
    const exactCandidate = normalizeToolTraceName(text);
    const exactKey = exactCandidate.toLowerCase().replace(/[\s-]+/g, '_');
    if (TOOL_DISPLAY_LABELS[exactCandidate] || TOOL_DISPLAY_LABELS[exactKey] || /^workspace_/.test(exactCandidate)) {
      return getToolDisplayLabel(exactCandidate);
    }
    return text;
  }

  const singleWordCommandMatch = text.match(/^(preparing|calling|executing|running|using|invoking|loading)[:\s]+([a-z][a-z0-9_.-]*)\s*$/i);
  if (singleWordCommandMatch) {
    const candidate = normalizeToolTraceName(singleWordCommandMatch[2]);
    const normalizedKey = candidate.toLowerCase().replace(/[\s-]+/g, '_');
    if (TOOL_DISPLAY_LABELS[candidate] || TOOL_DISPLAY_LABELS[normalizedKey] || /^workspace_/.test(candidate)) {
      return getToolDisplayLabel(candidate);
    }
  }

  const match = text.match(/^(.*?\b)([a-z][a-z0-9]*(?:[_-][a-z0-9]+)+)\s*$/i);
  if (!match) return text;
  const candidate = normalizeToolTraceName(match[2]);
  const normalizedKey = candidate.toLowerCase().replace(/[\s-]+/g, '_');
  if (!TOOL_DISPLAY_LABELS[candidate] && !TOOL_DISPLAY_LABELS[normalizedKey] && !/^workspace_/.test(candidate)) {
    return text;
  }
  const prefix = match[1].trim();
  // Do not rewrite a real path that merely ends in a tool-shaped filename.
  if (/[\\/:]/.test(prefix)) return text;
  if (/^(?:preparing|calling|executing|running|using|invoking|loading)[:\s]*$/i.test(prefix)) {
    return getToolDisplayLabel(candidate);
  }
  return prefix ? `${prefix} ${getToolDisplayLabel(candidate)}` : getToolDisplayLabel(candidate);
}

const PATH_KEYS = [
  'filename',
  'filepath',
  'filePath',
  'file_path',
  'path',
  'file',
  'target',
  'targetPath',
  'target_path',
  'source',
  'sourcePath',
  'source_path',
  'outputFile',
  'output_file',
];

const HEAVY_KEYS = new Set([
  'content',
  'old_string',
  'new_string',
  'search',
  'replace',
  'patch',
  'diff',
  'stdout',
  'stderr',
  'output',
  'result',
  'toolResult',
]);

const COMMON_EXTENSIONLESS_FILES = new Set([
  'dockerfile',
  'makefile',
  'license',
  'rakefile',
  'gemfile',
  'procfile',
  'readme',
  'authors',
  'copying',
  'install',
  'todo',
  'changelog',
]);

export function languageFromFilename(filename: string): string {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const map: Record<string, string> = {
    '.ts': 'typescript',
    '.tsx': 'tsx',
    '.js': 'javascript',
    '.jsx': 'jsx',
    '.py': 'python',
    '.css': 'css',
    '.scss': 'scss',
    '.html': 'html',
    '.htm': 'html',
    '.json': 'json',
    '.md': 'markdown',
    '.yaml': 'yaml',
    '.yml': 'yaml',
    '.sh': 'bash',
    '.ps1': 'powershell',
    '.sql': 'sql',
    '.rs': 'rust',
    '.go': 'go',
    '.java': 'java',
    '.cpp': 'cpp',
    '.c': 'c',
    '.cs': 'csharp',
    '.rb': 'ruby',
    '.php': 'php',
    '.swift': 'swift',
    '.kt': 'kotlin',
    '.xml': 'xml',
    '.toml': 'toml',
    '.env': 'bash',
    '.gitignore': 'bash',
    '.txt': 'text',
    '.vue': 'vue',
    '.svelte': 'svelte',
  };
  return map[ext] || 'text';
}

export function basenameForTrace(value: unknown): string {
  const text = cleanTraceString(value);
  if (!text) return '';
  return text.replace(/\\/g, '/').split('/').filter(Boolean).pop() || text;
}

export function normalizeTracePath(value: unknown): string {
  return cleanTraceString(value).replace(/\\/g, '/').toLowerCase();
}

/**
 * One file in one tool call owns one preview identity for its entire lifecycle.
 * The content may arrive through many live snapshots and a final read-back, but
 * renderers and persisted task state must keep updating the same expandable row.
 */
export function buildFilePreviewTraceId(ownerTraceId: unknown, filePath: unknown): string {
  const owner = cleanTraceString(ownerTraceId) || 'file-operation';
  const normalizedPath = normalizeTracePath(filePath) || 'file';
  let hash = 2166136261;
  const source = `${owner}\u0000${normalizedPath}`;
  for (let index = 0; index < source.length; index++) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const ownerSegment = owner.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 72) || 'file-operation';
  return `file_preview_${ownerSegment}_${(hash >>> 0).toString(36)}`;
}

function cleanTraceString(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/^["'`]+|["'`,;]+$/g, '')
    .trim();
}

function looksLikePath(value: string): boolean {
  const cleaned = cleanTraceString(value);
  if (!cleaned || cleaned.length > 280 || cleaned.includes('\n')) return false;
  if (/^(?:system|true|false|null|undefined)$/i.test(cleaned)) return false;
  if (/^(?:https?:|data:|blob:)/i.test(cleaned)) return false;

  const normalized = cleaned.replace(/^\.?[\\/]+/, '');
  const filename = normalized.split(/[\\/]/).filter(Boolean).pop() || normalized;
  if (!filename || filename.length > 160) return false;

  const lowerFilename = filename.toLowerCase();
  return /[\\/]/.test(normalized) ||
    /\.[A-Za-z0-9]{1,16}$/.test(filename) ||
    filename.startsWith('.') ||
    COMMON_EXTENSIONLESS_FILES.has(lowerFilename);
}

function pushUniquePath(paths: string[], seen: Set<string>, candidate: unknown): void {
  const cleaned = cleanTraceString(candidate);
  if (!looksLikePath(cleaned)) return;
  const key = normalizeTracePath(cleaned);
  const filename = basenameForTrace(cleaned).toLowerCase();
  if (seen.has(key)) return;

  const existingIdx = paths.findIndex(existing => {
    const existingKey = normalizeTracePath(existing);
    const existingName = basenameForTrace(existing).toLowerCase();
    return existingKey === key ||
      (existingName === filename && (existingKey === filename || key === filename));
  });

  if (existingIdx >= 0) {
    if (!/[\\/]/.test(paths[existingIdx]) && /[\\/]/.test(cleaned)) {
      paths[existingIdx] = cleaned;
    }
    seen.add(key);
    return;
  }

  seen.add(key);
  paths.push(cleaned);
}

export function parsePatchFileTargets(value: unknown): string[] {
  const text = cleanTraceString(value);
  if (!text) return [];

  const found: string[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((line) => {
    const trimmed = line.trim();
    const patchMatch = trimmed.match(/^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+)$/i);
    const legacyMatch = trimmed.match(/^File:\s+(.+)$/i);
    const gitMatch = trimmed.match(/^diff --git\s+a\/(.+?)\s+b\/(.+)$/i);
    const plusMatch = trimmed.match(/^\+\+\+\s+(?:b\/)?(.+)$/i);
    const target = patchMatch?.[1] || legacyMatch?.[1] || gitMatch?.[2] ||
      (plusMatch?.[1] && plusMatch[1] !== '/dev/null' ? plusMatch[1] : '');
    if (target) pushUniquePath(found, seen, target);
  });
  return found;
}

function collectPathsFromValue(value: unknown, paths: string[], seen: Set<string>, depth = 0): void {
  if (paths.length >= 30 || depth > 3 || value === null || value === undefined) return;

  if (Array.isArray(value)) {
    value.slice(0, 40).forEach(item => collectPathsFromValue(item, paths, seen, depth + 1));
    return;
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    PATH_KEYS.forEach((key) => {
      if (key in record) collectPathsFromValue(record[key], paths, seen, depth + 1);
    });

    if (Array.isArray(record.filesModified)) collectPathsFromValue(record.filesModified, paths, seen, depth + 1);
    if (Array.isArray(record.filesCreated)) collectPathsFromValue(record.filesCreated, paths, seen, depth + 1);
    if (Array.isArray(record.filesDeleted)) collectPathsFromValue(record.filesDeleted, paths, seen, depth + 1);
    if (Array.isArray(record.files)) collectPathsFromValue(record.files, paths, seen, depth + 1);
    if (Array.isArray(record.results)) collectPathsFromValue(record.results, paths, seen, depth + 1);
    if (Array.isArray(record.edits)) collectPathsFromValue(record.edits, paths, seen, depth + 1);

    return;
  }

  const text = cleanTraceString(value);
  if (!text) return;
  if (text.includes('\n')) {
    parsePatchFileTargets(text).forEach(target => pushUniquePath(paths, seen, target));
    return;
  }

  if ((text.startsWith('{') || text.startsWith('[')) && text.length < 5000) {
    try {
      collectPathsFromValue(JSON.parse(text), paths, seen, depth + 1);
      return;
    } catch {
      // Fall through to direct path parsing.
    }
  }

  text
    .split(/\s*,\s*/)
    .filter(Boolean)
    .forEach(part => pushUniquePath(paths, seen, part));
}

export function collectToolTraceTargets(toolName: string, args: any = {}, result?: any): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  void toolName;

  const collect = (value: unknown) => collectPathsFromValue(value, paths, seen);

  collect(result?.path || result?.filePath || result?.filepath);
  collect(result?.filesModified);
  collect(result?.filesCreated);
  collect(result?.filesDeleted);
  collect(result?.results);
  collect(args);

  return paths;
}

function summarizePathList(paths: string[], maxItems = 3): string {
  const names = paths.map(basenameForTrace).filter(Boolean);
  if (names.length === 0) return '';
  if (names.length <= maxItems) return names.join(', ');
  return `${names.slice(0, maxItems).join(', ')} +${names.length - maxItems}`;
}

function compactJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 2) return '[object]';
  if (Array.isArray(value)) return value.slice(0, 6).map(item => compactJsonValue(item, depth + 1));
  if (!value || typeof value !== 'object') return value;

  const out: Record<string, unknown> = {};
  Object.entries(value as Record<string, unknown>).slice(0, 12).forEach(([key, item]) => {
    if (HEAVY_KEYS.has(key)) {
      const text = typeof item === 'string' ? item : '';
      out[key] = text ? `[${text.length} chars]` : '[omitted]';
      return;
    }
    out[key] = compactJsonValue(item, depth + 1);
  });
  return out;
}

export function summarizeTraceValue(value: unknown, maxLength = 140): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    const patchTargets = value.includes('\n') ? parsePatchFileTargets(value) : [];
    const text = patchTargets.length > 0 ? summarizePathList(patchTargets) : value;
    return text.replace(/\s+/g, ' ').trim().slice(0, maxLength);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);

  const targets = collectToolTraceTargets('', value);
  if (targets.length > 0) return summarizePathList(targets).slice(0, maxLength);

  try {
    const json = JSON.stringify(compactJsonValue(value));
    return (json || '').slice(0, maxLength);
  } catch {
    return String(value).slice(0, maxLength);
  }
}

export function buildToolTraceFields(
  toolName: string,
  args: any,
  label?: Pick<ToolTraceLabel, 'argKey'>,
): ToolTraceFields {
  const canonicalToolName = normalizeToolTraceName(toolName);
  const targets = collectToolTraceTargets(canonicalToolName, args);
  const argKey = label?.argKey;
  const argValue = argKey ? args?.[argKey] : undefined;

  let secondary = targets.length > 0
    ? summarizePathList(targets)
    : summarizeTraceValue(argValue ?? args?.path ?? args?.command ?? args?.commands ?? args?.taskId ?? args?.mode ?? args?.query ?? args?.action ?? canonicalToolName);

  if (canonicalToolName === 'workspace_run_command' && args?.program) {
    secondary = formatTerminalProgram(args.program, Array.isArray(args.args) ? args.args : [], true);
  }

  if (!secondary && argKey) secondary = summarizeTraceValue(args?.[argKey]);
  if (!secondary) secondary = String(canonicalToolName || 'tool');

  return {
    secondary: secondary.slice(0, 160),
    filename: targets[0],
    files: targets.length > 0 ? targets : undefined,
    fileCount: targets.length > 0 ? targets.length : undefined,
  };
}
