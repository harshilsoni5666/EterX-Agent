import { getCodingMode } from '../code/coding-modes';
import { normalizeComputerControl } from '../computer-control';
import { getStoredRuntimeSettingsRevision, readStoredRuntimeSettings } from './runtime-settings-store';
import type { AgentToolSettings, BuiltinAgentId } from './builtin-agent-settings';

let cachedRevision = '';
let cachedSettings: AgentToolSettings = {};
let cachedComputerUse: boolean | undefined;
let computerControl = normalizeComputerControl();
let cachedBrowserAccess: boolean | undefined;
let buildingDeclarations = false;

// All capability decisions in a single synchronous provider declaration
// build should see the same settings revision. No snapshot spans an await
// or a tool execution, even if schema conversion throws.
export function withDeclarationSettings<T>(build: () => T): T {
  if (buildingDeclarations) return build();
  readAgentToolSettings();
  buildingDeclarations = true;
  try { return build(); }
  finally { buildingDeclarations = false; }
}

export function readAgentToolSettings(): AgentToolSettings {
  if (buildingDeclarations) return cachedSettings;
  const revision = getStoredRuntimeSettingsRevision();
  if (revision !== cachedRevision) {
    const stored = readStoredRuntimeSettings();
    cachedSettings = stored.agentTools || {};
    cachedComputerUse = stored.computerUse;
    computerControl = normalizeComputerControl(stored.computerControl);
    cachedBrowserAccess = stored.browserAccess;
    cachedRevision = revision;
  }
  return cachedSettings;
}

export function isComputerUseDisabled(): boolean {
  readAgentToolSettings();
  return cachedComputerUse !== true;
}

export function getComputerControl() {
  readAgentToolSettings();
  return computerControl;
}

export function usesLiveComputer() {
  return !isComputerUseDisabled() && computerControl.mode === 'live';
}

export function canDelegateDesktop() {
  return !isComputerUseDisabled() && computerControl.mode !== 'screenshots';
}

export function usesNativeScreenshots() {
  return (process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux')
    && getComputerControl().screenshotDriver === 'native';
}

export function isBrowserAccessDisabled(): boolean {
  readAgentToolSettings();
  return cachedBrowserAccess === false;
}

export function isBuiltinToolEnabled(agent: BuiltinAgentId, name: string): boolean {
  if (agent === 'chat' && name !== 'web_search') return false;
  const override = readAgentToolSettings()[agent]?.[name];
  if (typeof override === 'boolean') return override;
  const coding = getCodingMode(agent);
  return coding ? (coding.tools as readonly string[]).includes(name) : true;
}

/** Keep custom agents, builders, supervisors and specialist runtimes isolated. */
export function builtinAgentForContext(context: any): BuiltinAgentId | null {
  if (!context || context.isUserProxy || context.customAgentId
    || context.agentRuntime === 'agent_builder'
    || String(context.projectId || '').startsWith('agent_builder_')
    || context.subAgentId || context.isSubAgent) return null;
  return getCodingMode(context.agentProfile)?.id || 'general';
}

export function isConfiguredToolAllowed(name: string, context: any): boolean {
  if (name === 'device' && (context?.customAgentId || context?.agentRuntime === 'custom_agent')) {
    const refs = context?._customAgentProfile?.directMainTools;
    return Array.isArray(refs) && refs.some((ref: { toolName: string }) => ref.toolName === name);
  }
  const agent = builtinAgentForContext(context);
  return !agent || isBuiltinToolEnabled(agent, name);
}
