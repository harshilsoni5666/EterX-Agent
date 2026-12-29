import { isPreviewTool } from '../../../preview/tool-names';
import type { ToolDefinition } from '../../schemas';
import { isConfiguredToolAllowed, isComputerUseDisabled, isBrowserAccessDisabled, usesLiveComputer } from '../../builtin-agent-tool-policy';
import { swarmCoordinator, SWARM_LIMITS } from '../../swarm-coordinator';
import { allowsPlanningTool, planModeForContext } from '../../plan-mode';

export type ToolCapabilityDecision = {
  allowed: boolean;
  reason?: string;
  capability?: string;
};

export const DEFAULT_MAIN_AGENT_ALLOWED_CAPABILITIES = [
  'command.workspace',
  'filesystem.read',
  'filesystem.write',
  'memory.manage',
  'tool.utility',
  'network.public',
  'browser.control',
  'device.control',
  'agent.spawn',
  'code.dynamic',
  'communication.connected',
];

const CAPABILITY_BY_TOOL: Record<string, string> = {
  device: 'device.control',
  context_memory: 'memory.manage',
  web_search: 'network.public',
  image_asset_search: 'network.public',
  image_generator: 'network.public',
  video_generator: 'network.public',

  workspace_run_command: 'command.workspace',
  spawn_sub_agent: 'agent.spawn',

  screen_agent: 'host.control',
  computer: 'host.control',
  screenshot_capture: 'host.screenshot',
  desktop_notification: 'host.notification',

  channel_agent: 'communication.connected',
  gateway_bridge: 'communication.connected',
  connector_mcp: 'communication.connected',
};

const DEFAULT_ALLOWED_CAPABILITIES = new Set([
  'command.workspace',
  'filesystem.read',
  'filesystem.write',
  'memory.manage',
  'tool.utility',
  'communication.connected',
]);

export function validateToolInput(
  tool: ToolDefinition,
  args: any,
): { success: true; args: any } | { success: false; error: string } {
  const schema: any = tool.inputSchema;
  if (!schema || typeof schema.safeParse !== 'function') {
    return { success: true, args };
  }

  const parsed = schema.safeParse(args ?? {});
  if (parsed.success) {
    return { success: true, args: parsed.data };
  }

  const details = parsed.error?.issues
    ?.slice(0, 5)
    .map((issue: any) => `${issue.path?.join('.') || '<root>'}: ${issue.message}`)
    .join('; ');
  return {
    success: false,
    error: `Invalid arguments for ${tool.name}: ${details || parsed.error?.message || 'schema validation failed'}`,
  };
}

export function enforceToolCapability(
  toolName: string,
  _args: any,
  context?: any,
): ToolCapabilityDecision {
  if (context?.disablePlannerTools && (toolName === 'task_decomposer' || toolName === 'task_checkpoint')) {
    return { allowed: false, reason: 'Planning tools are disabled for this run. Answer or work directly with the available tools.' };
  }
  if (planModeForContext(context) && !allowsPlanningTool(toolName, _args)) {
    return { allowed: false, reason: 'Plan mode supports investigation and proposals. Use the available inspection tools or finish the proposal. Implementation requires Auto mode.' };
  }
  if (toolName === 'spawn_sub_agent' && ['spawn', 'consensus', 'debate', 'specialist', 'delegate'].includes(String(_args?.mode || ''))) {
    if (context?.disableSubAgents === true || context?.allowAgentSpawning !== true || Number(context?.agentDepth || 0) >= SWARM_LIMITS.maxDepth) {
      return { allowed: false, reason: 'Delegation is disabled or this branch reached its depth limit. Complete the work locally.', capability: 'agent.spawn' };
    }
  }
  if (toolName === 'workspace_edit_file') {
    const targets = [_args?.filename, ...(_args?.files || []).map((file: any) => file.filename || _args?.filename)].filter((value): value is string => typeof value === 'string');
    const conflict = swarmCoordinator.writeConflict(context || {}, targets);
    if (conflict) return { allowed: false, reason: conflict, capability: 'filesystem.write' };
  }
  if (!isConfiguredToolAllowed(toolName, context)) {
    return {
      allowed: false,
      reason: `${toolName} is disabled for this agent. Right-click the agent in the composer menu to enable it, or use the currently enabled tools.`,
    };
  }
  const capability = isPreviewTool(toolName) ? 'browser.control' : CAPABILITY_BY_TOOL[toolName] || inferCapability(toolName);
  if (capability === 'device.control' && (context?.allowDeviceControl === false || context?.isUserProxy ||
    context?.isSubAgent || context?.subAgentId || context?.agentRuntime === 'agent_builder' ||
    (['connect', 'setup'].includes(_args?.action) && (context?.networkPolicy === 'deny' || context?.allowNetwork === false)))) {
    return { allowed: false, capability, reason: 'Mobile device access is unavailable in this task.' };
  }
  if (capability === 'browser.control' && (isBrowserAccessDisabled() || context?.allowBrowserControl === false)) {
    return { allowed: false, capability, reason: 'Browser control is disabled. Desktop access does not enable browser control.' };
  }

  // An explicit desktop setting takes precedence over an inherited capability
  // or an unsafe-tools flag. Tool registration alone never enables the device.
  if ((capability === 'host.control' || capability === 'host.screenshot')
    && (isComputerUseDisabled() || context?.computerUseEnabled === false || context?.allowHostControl === false)) {
    return { allowed: false, capability, reason: 'Computer Use is disabled for this task. Enable it in Settings > Computer and allow desktop access for this agent.' };
  }

  if ((capability === 'host.control' || capability === 'host.screenshot') && context?.agentId !== 'live') {
    const liveOnly = usesLiveComputer();
    if (liveOnly && (toolName === 'screenshot_capture' || (toolName === 'screen_agent' && _args?.action !== 'session_stop'))) {
      return { allowed: false, capability, reason: 'A dedicated desktop model is selected. Give computer one live_task with a goal.' };
    }
    if (toolName === 'computer' && (liveOnly || _args?.action === 'live_task') && (!isConfiguredToolAllowed('screen_agent', context)
      || context?.allowNetwork === false || context?.networkPolicy === 'deny')) {
      return { allowed: false, capability, reason: 'Delegated desktop tasks require Computer actions and network access.' };
    }
  }
  if (capability === 'host.control' && _args) {
    const selectsWindow = _args.pid != null && _args.window_id != null &&
      ['connect', 'focus_app', 'see', 'session_start', 'see_window'].includes(_args.action);
    const opensPage = !selectsWindow && ['launch_app', 'open_file', 'connect', 'focus_app', 'see', 'session_start', 'see_window', 'find_app'].includes(_args.action)
      && [_args.url, _args.path, _args.app, _args.text].some(value =>
        typeof value === 'string' && /^(?:https?:\/\/|(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?=[:/]|$))/i.test(value.trim()));
    if (_args.action === 'open_url' || opensPage) {
      return { allowed: false, capability, reason: 'Open web pages with preview_open using the URL or port. No desktop action was sent.' };
    }
    if (_args.action === 'open_external_url' && (isBrowserAccessDisabled() || context?.allowBrowserControl === false)) {
      return { allowed: false, capability, reason: 'Browser access is disabled for this task.' };
    }
  }

  if (isCapabilityAllowed(capability, context)) {
    return { allowed: true, capability };
  }

  return {
    allowed: false,
    capability,
    reason: `Tool ${toolName} requires capability "${capability}"`,
  };
}

function inferCapability(toolName: string): string {
  if (toolName.startsWith('workspace_')) return 'filesystem.write';
  if (toolName.includes('network')) return 'network.public';
  if (toolName.includes('search') || toolName.includes('scraper') || toolName.includes('rss')) return 'network.public';
  return 'tool.utility';
}

function isCapabilityAllowed(capability: string, context?: any): boolean {
  if (context?.allowUnsafeTools === true || process.env.ETERX_ALLOW_UNSAFE_TOOLS === '1') return true;

  if (capability.startsWith('network.') && context?.networkPolicy === 'deny' && context?.allowNetwork !== true) {
    return false;
  }

  const configured = new Set<string>([
    ...DEFAULT_ALLOWED_CAPABILITIES,
    ...readStringList(context?.allowedCapabilities),
    ...readStringList(context?.toolPolicy?.allowedCapabilities),
  ]);

  if (configured.has(capability)) return true;

  if (capability.startsWith('network.') && (context?.allowNetwork === true || context?.networkPolicy === 'allow')) {
    return true;
  }

  if (capability.startsWith('host.') && context?.allowHostControl === true) return true;
  if (capability.startsWith('communication.') && context?.allowExternalCommunication === true) return true;
  if (capability.startsWith('automation.') && context?.allowAutomation === true) return true;
  if (capability.startsWith('agent.') && context?.allowAgentSpawning === true) return true;
  if (capability === 'command.raw' && context?.allowRawCommand === true) return true;
  if (capability === 'code.dynamic' && context?.allowDynamicCode === true) return true;
  if (capability === 'browser.control' && context?.allowBrowserControl === true) return true;
  if (capability === 'secrets.manage' && context?.allowSecretManagement === true) return true;
  if (capability === 'vcs.local' && context?.allowVcs === true) return true;

  return false;
}

function readStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).map(v => v.trim()).filter(Boolean);
  if (typeof value !== 'string') return [];
  return value.split(/[,\n]/).map(v => v.trim()).filter(Boolean);
}
