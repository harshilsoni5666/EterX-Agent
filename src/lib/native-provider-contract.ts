import type { ModelThinkingCapabilities, ModelThinkingParameter } from './agent/model-routing';
import type { ProviderUsageWindowKind } from './usage/provider-limits';

export const NATIVE_PROVIDERS = ['cursor', 'grok-build', 'claude-code'] as const;
export type NativeProvider = typeof NATIVE_PROVIDERS[number];
export type NativeCliProvider = Exclude<NativeProvider, 'cursor'>;
export type SubscriptionCliProvider = 'antigravity' | 'codex' | NativeCliProvider;

export const NATIVE_PROVIDER_INFO = {
  cursor: { name: 'Cursor', auth: 'Cursor', setupUrl: 'https://cursor.com/docs/sdk/typescript',
    usageUrl: 'https://cursor.com/dashboard?tab=usage', apiKey: true },
  'grok-build': { name: 'Grok Build', auth: 'Grok', setupUrl: 'https://docs.x.ai/build/overview',
    usageUrl: 'https://grok.com', apiKey: false },
  'claude-code': { name: 'Claude Code', auth: 'Claude', setupUrl: 'https://code.claude.com/docs/en/setup',
    usageUrl: 'https://claude.ai/settings/usage', apiKey: false },
} as const;

export function isNativeProvider(value: unknown): value is NativeProvider {
  return typeof value === 'string' && (NATIVE_PROVIDERS as readonly string[]).includes(value);
}

export type NativeSessionProvider = 'antigravity' | NativeProvider;
export type SubscriptionProvider = 'codex' | NativeSessionProvider;
export const SUBSCRIPTION_PROVIDER_NAMES: Record<SubscriptionProvider, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: NATIVE_PROVIDER_INFO.cursor.name,
  'grok-build': NATIVE_PROVIDER_INFO['grok-build'].name,
  'claude-code': NATIVE_PROVIDER_INFO['claude-code'].name,
};
export const isNativeSessionProvider = (value: unknown): value is NativeSessionProvider =>
  value === 'antigravity' || isNativeProvider(value);
export const isSubscriptionProvider = (value: unknown): value is SubscriptionProvider =>
  value === 'codex' || isNativeSessionProvider(value);
export function normalizeSubscriptionProvider(value: unknown): SubscriptionProvider | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  return isSubscriptionProvider(clean) ? clean : null;
}

export const NATIVE_PROVIDER_THINKING_PARAMETER: Record<NativeProvider, ModelThinkingParameter> = {
  cursor: 'reasoning_effort',
  'grok-build': 'thought_level',
  'claude-code': 'output_config.effort',
};

export function withNativeThinkingParameter(
  provider: NativeProvider,
  thinking?: ModelThinkingCapabilities | null,
): ModelThinkingCapabilities | undefined {
  if (!thinking) return undefined;
  return thinking.parameter ? thinking : { ...thinking, parameter: NATIVE_PROVIDER_THINKING_PARAMETER[provider] };
}

export type NativeProviderModel = {
  id: string;
  label: string;
  thinking?: ModelThinkingCapabilities;
  effortId?: string;
  capabilities?: string[];
};

export type NativeUsageWindow = {
  id?: string;
  kind?: ProviderUsageWindowKind;
  label: string;
  usedPercent: number;
  resetsAt: number | null;
  windowDurationMins?: number | null;
  modelFamily?: string;
};
export type NativeLimitSignal = { kind: 'plan' | 'request'; code?: string; retryAt?: number };
export type NativeLimitObservation = NativeLimitSignal & { observedAt: number };
export type NativeProviderAccount = {
  id: string;
  label: string;
  email?: string | null;
  planLabel?: string | null;
  connected: boolean;
  method: 'browser' | 'api-key';
  linkedCli?: boolean;
  runningTurns: number;
  lastTurn?: { model: string; input: number | null; output: number | null };
  limits?: NativeUsageWindow[];
  limitsUpdatedAt?: number;
  limit?: NativeLimitObservation;
};

export const NATIVE_PROVIDER_ACTIONS = ['watch', 'detect', 'install', 'refresh', 'refresh-usage', 'binary', 'sign-in', 'link-cli', 'switch', 'cancel', 'sign-out', 'remove', 'clear'] as const;
export type NativeProviderAction = typeof NATIVE_PROVIDER_ACTIONS[number];
export type NativeProviderRequest = {
  action: NativeProviderAction;
  refreshCatalog?: boolean;
  provider?: NativeProvider | 'codex';
  codexMode?: 'auto' | 'http';
  accountId?: string;
  label?: string;
  apiKey?: string;
  binaryPath?: string;
  revision?: string;
};

export type NativeProviderStatus = {
  accounts: NativeProviderAccount[];
  activeAccountId: string | null;
  models: NativeProviderModel[];
  catalogPending?: boolean;
  version: string | null;
  binaryPath: string;
  cliChecked: boolean;
  canInstallCli: boolean;
  cliUpdateVersion: string | null;
  activity: 'checking-cli' | 'installing' | 'refresh' | 'sign-in' | 'sign-out' | 'remove' | 'clear' | null;
  authorizationUrl?: string;
  deviceCode?: string;
  error?: string;
};

export type CodexCliStatus = {
  mode: 'auto' | 'http';
  binaryPath: string;
  version: string | null;
  cliChecked: boolean;
  canInstallCli: boolean;
  cliUpdateVersion: string | null;
  activity: 'checking-cli' | 'installing' | null;
  download?: import('./antigravity-contract').AntigravityDownloadProgress;
  error?: string;
  runningTurns: number;
};

export type NativeProviderSnapshot = {
  codexCli?: CodexCliStatus;
  revision: string;
  usageRevision: number;
  providers: Record<NativeProvider, NativeProviderStatus>;
};
