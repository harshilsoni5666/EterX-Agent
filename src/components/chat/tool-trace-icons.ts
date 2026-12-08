import {
  Activity, AppWindow, ArrowLeftRight, AudioLines, BadgeCheck, Bell, Blocks,
  BookOpenText, Boxes, Brain, Braces, CalendarClock, Camera,
  ChartNoAxesCombined, CircleStop, ClipboardCheck, Clock, Cpu, Database, Eye,
  FileCode, FileDiff, FileMinus, FileOutput, FilePenLine, FilePlus, FileText,
  FolderOpen, FolderPlus, GitBranch, Globe, Image, Images, Keyboard, Lightbulb,
  ListChecks, ListTree, MessageCircleMore, MessageSquareMore, MessagesSquare,
  Monitor, Mouse, MousePointerClick, Network, Package, PackageMinus, PackagePlus,
  PanelsTopLeft, Paperclip, PhoneOff, Play, Plug, PlugZap, ScreenShare, Search,
  SearchCode, Send, ShieldCheck, Shuffle, SlidersHorizontal, SquareTerminal,
  Timer, Trash2, UserCog, UserRound, UserRoundCheck, UsersRound, Video, Workflow,
  type LucideIcon,
} from 'lucide-react';
import { getControlToolSurface } from '../../lib/control-tool-surface';

const categoryIcons = new Map<string, LucideIcon>(Object.entries({
  plan: Lightbulb,
  computer: Monitor,
  desktop: Monitor,
  browser: AppWindow,
  browser_launch: AppWindow,
  browser_control: AppWindow,
  browser_use: AppWindow,
  ui: Monitor,
  agent: UsersRound,
  terminal: SquareTerminal,
  command: SquareTerminal,
  clock: Clock,
  schedule: CalendarClock,
  image: Image,
  video: Video,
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
  skill: BookOpenText,
  code: FileCode,
  git: GitBranch,
  refactor: Shuffle,
  compare: FileDiff,
  artifact: FileOutput,
}));

const toolIcons = new Map<string, LucideIcon>(Object.entries({
  workspace_run_command: SquareTerminal,
  workspace_edit_file: FilePenLine,
  workspace_workbench: PanelsTopLeft,
  terminal_access: SquareTerminal,
  exec_command: SquareTerminal,
  write_stdin: SquareTerminal,
  apply_patch: FilePenLine,
  read_file: FileText,
  workspace_read_file: FileText,
  search_codebase: SearchCode,
  code_intelligence: SearchCode,
  git_operations: GitBranch,
  db_query: Database,
  database: Database,

  web_search: Globe,
  web_fetch: Globe,
  search_web: Globe,
  browser_search: Globe,
  deep_research: Globe,
  'web.run': Globe,
  web__run: Globe,
  mcp__search__web_search: Globe,
  browser_click: MousePointerClick,
  browser_snapshot: Eye,
  browser_screenshot: Camera,
  computer_screenshot: Camera,
  screenshot: Camera,
  screenshot_capture: Camera,

  image_generator: Image,
  image_asset_search: Images,
  video_generator: Video,
  desktop_notification: Bell,
  wait_timer: Timer,
  wait: Timer,
  sleep: Timer,
  timer: Timer,
  scheduled_tasks: CalendarClock,
  ask_user: MessageSquareMore,
  task_decomposer: Lightbulb,
  task_checkpoint: ListChecks,
  context_memory: Brain,
  get_skill_guidelines: BookOpenText,
  load_skill: BookOpenText,
  skill_loader: BookOpenText,
  spawn_sub_agent: UsersRound,
  agent_communicate: Send,
  channel_agent: MessageCircleMore,
  gateway_bridge: Network,
  connector_mcp: Plug,
  imported_action_results: ListTree,

  agent_builder_get_profile: UserRound,
  agent_builder_list_capabilities: ListTree,
  agent_builder_save_profile: UserCog,
  agent_builder_attach_main_tool: PackagePlus,
  agent_builder_attach_all_main_tools: Boxes,
  agent_builder_remove_tool: PackageMinus,
  agent_builder_attach_connector_tools: PlugZap,
  agent_builder_define_tool: Blocks,
  agent_builder_run_quality_check: ClipboardCheck,
  agent_builder_finalize: UserRoundCheck,
  agent_builder_save_flow: Workflow,
  agent_builder_list_flows: ListTree,
  agent_builder_delete_flow: Trash2,
  agent_builder_run_flow: Play,
  agent_flow_blackboard_set: Database,
  agent_flow_blackboard_get: Database,
  agent_flow_blackboard_list: Database,
  agent_tool_load: PackagePlus,
  agent_tool_unload: PackageMinus,

  // Live voice tools also produce activity rows in the chat feed.
  change_voice: AudioLines,
  camera_control: Camera,
  screen_share_control: ScreenShare,
  visual_watch: Eye,
  configure_live_behavior: SlidersHorizontal,
  end_call: PhoneOff,
  run_terminal_command: SquareTerminal,
  manage_terminal_task: SquareTerminal,
  read_workspace_file: FileText,
  write_workspace_file: FilePenLine,
  get_system_time: Clock,
  store_chat_memory: Brain,
  read_chat_memory: Brain,
  list_all_chats: MessagesSquare,
  get_coordinated_work: UsersRound,
  update_live_mission: ListChecks,
  read_chat_full_context: BookOpenText,
  send_prompt_to_main_agent: Send,
  manage_scheduled_tasks: CalendarClock,
  manage_custom_agents: UserCog,
  present_rich_response: FileOutput,
  select_sub_agent: UsersRound,
  list_available_models: ListTree,
  select_model: Cpu,
  add_attachment_to_prompt: Paperclip,
  get_main_agent_status: Activity,
  switch_active_chat: ArrowLeftRight,
  control_app_ui: PanelsTopLeft,
  stop_main_agent_run: CircleStop,
}));

const controlActionIcons = new Map<string, LucideIcon>(Object.entries({
  ask_user_browser: MessageSquareMore,
  click: MousePointerClick,
  click_in: MousePointerClick,
  dblclick: MousePointerClick,
  double_click: MousePointerClick,
  left_click: MousePointerClick,
  right_click: MousePointerClick,
  scroll: Mouse,
  scroll_to: Mouse,
  type: Keyboard,
  type_into: Keyboard,
  fill: Keyboard,
  key: Keyboard,
  press: Keyboard,
  observe: Eye,
  see: Eye,
  see_window: Eye,
  see_region: Eye,
  snapshot: Eye,
  screenshot: Camera,
}));

// Older chats may only store a display label.
const legacyLabelIcons = new Map<string, LucideIcon>(Object.entries({
  'Preparing plan': Lightbulb,
  'Updating plan': ListChecks,
  'Running command': SquareTerminal,
  'Running project command': SquareTerminal,
  'Ran command': SquareTerminal,
  'Ran commands': SquareTerminal,
  'Waiting for check-in': Timer,
  'Managing scheduled task': CalendarClock,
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
  'Spawning sub-agents': UsersRound,
  'API request': Braces,
  'API call': Braces,
  'Database query': Database,
  'Generating image': Image,
  'Generating video': Video,
  'Capturing screen': Camera,
  'Loading skill': BookOpenText,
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
  'Searching images': Images,
  'Previewing UI': Monitor,
  'Comparing files': FileDiff,
  Deleted: FileMinus,
  Deleting: FileMinus,
  'Using browser': AppWindow,
  'Browser use': AppWindow,
  'Launching browser': AppWindow,
  'Opening Chrome': AppWindow,
  'Right clicking': MousePointerClick,
  'Right clicked': MousePointerClick,
  'Left clicking': MousePointerClick,
  'Left clicked': MousePointerClick,
  Clicking: MousePointerClick,
  Clicked: MousePointerClick,
  'Double clicking': MousePointerClick,
  'Double clicked': MousePointerClick,
}));

type ToolTrace = {
  toolName?: unknown;
  tool?: unknown;
  name?: unknown;
  type?: unknown;
  icon?: unknown;
  iconCategory?: unknown;
  text?: unknown;
  toolArgs?: Record<string, unknown> | null;
  args?: Record<string, unknown> | null;
};

function iconKey(value: unknown): string {
  return typeof value === 'string'
    ? value.trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[\s-]+/g, '_')
    : '';
}

/** Resolve activity glyphs from tool identity and recorded presentation metadata. */
export function resolveToolTraceIcon(log?: ToolTrace | null): LucideIcon | undefined {
  if (log?.type === 'thought_stream' || log?.type === 'thought') return Brain;
  const qualifiedTool = iconKey(log?.toolName) || iconKey(log?.tool) || iconKey(log?.name);
  const tool = qualifiedTool.replace(/^(?:functions\.|mcp__eterx__)/, '');
  if (log?.type === 'task_plan') return Lightbulb;
  const toolIcon = toolIcons.get(tool);
  if (toolIcon) return toolIcon;

  const surface = getControlToolSurface(tool);
  const unnamedBrowser = !tool && log?.type === 'browser';
  if (surface || unnamedBrowser) {
    const action = iconKey(log?.toolArgs?.action ?? log?.args?.action);
    const actionIcon = controlActionIcons.get(action);
    if (actionIcon) return actionIcon;
    if (surface) return surface === 'browser' ? AppWindow : Monitor;
  }

  if (log?.type === 'console_output') return SquareTerminal;
  if (log?.type === 'ask_user') return MessageSquareMore;

  const category = iconKey(log?.iconCategory);
  const labelIcon = !tool && typeof log?.text === 'string' ? legacyLabelIcons.get(log.text.trim()) : undefined;
  if (log?.type === 'file_edit') {
    if (category === 'file_create' || labelIcon === FilePlus) return FilePlus;
    if (category === 'file_delete' || labelIcon === FileMinus) return FileMinus;
    return FilePenLine;
  }
  // Some runtimes set a generic iconCategory on every trace. A named custom
  // tool needs an explicit icon setting before that category is used.
  const categoryIcon = !tool || iconKey(log?.icon) ? categoryIcons.get(category) : undefined;
  return labelIcon ?? categoryIcon ?? (unnamedBrowser ? AppWindow : undefined);
}
