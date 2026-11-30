import {
  AppWindow, BadgeCheck, BookOpen, Bot, Brain, Braces, ChartNoAxesCombined,
  Clock, Database, FileCode, FileDiff, FileMinus, FileOutput, FilePenLine,
  FilePlus, FileText, FolderOpen, FolderPlus, GitBranch, Globe, Image,
  Lightbulb, Monitor, Network, Package, Plug, Search, SearchCode,
  ShieldCheck, Shuffle, SquareTerminal, Wrench, type LucideIcon,
} from 'lucide-react';

const categoryIcons = new Map<string, LucideIcon>(Object.entries({
  plan: Lightbulb,
  computer: Monitor,
  desktop: Monitor,
  browser: AppWindow,
  browser_launch: AppWindow,
  browser_control: AppWindow,
  browser_use: AppWindow,
  ui: Monitor,
  agent: Bot,
  terminal: SquareTerminal,
  command: SquareTerminal,
  clock: Clock,
  schedule: Clock,
  image: Image,
  file_read: FileText,
  file_create: FilePlus,
  file_edit: FilePenLine,
  file_delete: FileMinus,
  folder_read: FolderOpen,
  folder_create: FolderPlus,
  search: Search,
  web_search: Globe,
  verification: BadgeCheck,
  safety: ShieldCheck,
  database: Database,
  data: Database,
  network: Network,
  connector: Plug,
  api: Braces,
  chart: ChartNoAxesCombined,
  memory: Brain,
  package: Package,
  skill: BookOpen,
  code: FileCode,
  git: GitBranch,
  refactor: Shuffle,
  compare: FileDiff,
  artifact: FileOutput,
}));

const toolIcons = new Map<string, LucideIcon>(Object.entries({
  workspace_run_command: SquareTerminal,
  terminal_access: SquareTerminal,
  exec_command: SquareTerminal,
  write_stdin: SquareTerminal,
  workspace_edit_file: FilePenLine,
  apply_patch: FilePenLine,
  read_file: FileText,
  workspace_read_file: FileText,
  web_search: Globe,
  web_fetch: Globe,
  browser: AppWindow,
  browser_use: AppWindow,
  computer_use: Monitor,
  image_generator: Image,
  load_skill: BookOpen,
  spawn_sub_agent: Bot,
  agent_communicate: Bot,
  connector_mcp: Plug,
  wait_timer: Clock,
  scheduled_tasks: Clock,
  task_decomposer: Lightbulb,
  task_checkpoint: Lightbulb,
  context_memory: Brain,
  get_skill_guidelines: BookOpen,
  computer: Monitor,
  screen_agent: Monitor,
  screenshot_capture: Image,
  image_asset_search: Image,
  video_generator: Image,
  desktop_notification: Monitor,
  channel_agent: Plug,
  gateway_bridge: Plug,
  ask_user: Bot,
}));

// Older chats may only store a display label.
const legacyLabelIcons = new Map<string, LucideIcon>(Object.entries({
  'Preparing plan': Lightbulb,
  'Updating plan': Lightbulb,
  'Running command': SquareTerminal,
  'Running project command': SquareTerminal,
  'Managing scheduled task': Clock,
  'Reading file': FileText,
  'Reading files': FileText,
  'Reading PDF': FileText,
  'Scanning directory': FolderOpen,
  'Listing directory': FolderOpen,
  'Finding files': Search,
  'Outlining file': FileText,
  'Creating file': FilePlus,
  'Editing file': FilePenLine,
  'Editing files': FilePenLine,
  'Patching files': FilePenLine,
  'Writing artifact': FileOutput,
  'Searching codebase': SearchCode,
  Researching: Globe,
  'Reading source': Globe,
  'Deep researching': Globe,
  'Analyzing code': FileCode,
  'Refactoring code': Shuffle,
  'Verifying code': BadgeCheck,
  'Verifying output': BadgeCheck,
  'Git operation': GitBranch,
  'Spawning sub-agents': Bot,
  'API request': Braces,
  'API call': Braces,
  'Database query': Database,
  'Generating image': Image,
  'Loading skill': BookOpen,
  'Scaffolding project': FolderPlus,
  Slack: Network,
  'Sending Slack': Network,
  'Saving memory': Brain,
  'Reading memory': Brain,
  'Recalling context': Brain,
  'Automating UI': Monitor,
  'Controlling desktop': Monitor,
  'Network operation': Network,
  'Generating chart': ChartNoAxesCombined,
  'Analyzing data': Database,
  'Running safety check': ShieldCheck,
  'Auditing code': ShieldCheck,
  'Searching images': Image,
  'Previewing UI': Monitor,
  'Comparing files': FileDiff,
  Deleted: FileMinus,
  Deleting: FileMinus,
}));

type ToolTrace = {
  toolName?: unknown;
  tool?: unknown;
  name?: unknown;
  type?: unknown;
  iconCategory?: unknown;
  text?: unknown;
};

/** Resolve activity glyphs from tool identity and recorded presentation metadata. */
export function resolveToolTraceIcon(log?: ToolTrace | null): LucideIcon {
  const tool = String(log?.toolName || log?.tool || log?.name || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (log?.type === 'task_plan') return Lightbulb;
  const toolIcon = toolIcons.get(tool);
  if (toolIcon) return toolIcon;
  if (log?.type === 'file_edit') return FilePenLine;

  const categoryIcon = categoryIcons.get(String(log?.iconCategory || '').toLowerCase());
  if (categoryIcon) return categoryIcon;
  if (log?.type === 'console_output') return SquareTerminal;
  if (log?.type === 'browser') return AppWindow;
  return legacyLabelIcons.get(String(log?.text || '')) ?? Wrench;
}
