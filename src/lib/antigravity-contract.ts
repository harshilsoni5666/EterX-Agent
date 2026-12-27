import type { ModelThinkingCapabilities } from './agent/model-routing';
import type { ProviderLimitObservation, ProviderUsageLimitsSnapshot } from './usage/provider-limits';

export type AntigravityModel = {
  id: string;
  label: string;
  thinking: ModelThinkingCapabilities | null;
  capabilities?: { image: boolean; audio: boolean; embeddedContext: boolean };
};

export type AntigravityTurnUsage = {
  model: string;
  completedAt: number;
  inputTokens: number | null;
  outputTokens: number | null;
};

export type AntigravityAccount = {
  id: string;
  label: string;
  email?: string | null;
  planLabel?: string | null;
  connected: boolean;
  runningTurns: number;
  lastTurn: AntigravityTurnUsage | null;
  limits?: ProviderUsageLimitsSnapshot | null;
  limit?: ProviderLimitObservation | null;
};

export type AntigravityDownloadPhase = 'checking' | 'downloading' | 'extracting' | 'verifying';

export type AntigravityDownloadProgress = {
  phase: AntigravityDownloadPhase;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
};

export type AntigravityState = {
  revision: string;
  usageRevision: string;
  supported: boolean;
  version: string | null;
  binaryPath: string;
  cliChecked: boolean;
  managedCli: boolean;
  cliUpdateVersion: string | null;
  connected: boolean;
  activeAccountId: string | null;
  accounts: AntigravityAccount[];
  models: AntigravityModel[];
  catalogPending?: boolean;
  capabilities: { image: boolean; audio: boolean; embeddedContext: boolean };
  activity: 'checking-cli' | 'installing' | 'signing-in' | 'refreshing' | 'signing-out' | 'switching' | 'removing' | null;
  activityAccountId: string | null;
  download: AntigravityDownloadProgress | null;
  authorizationUrl: string | null;
  error: string | null;
};

export const ANTIGRAVITY_ACTIONS = [
  'state', 'watch', 'detect', 'binary', 'install', 'sign-in', 'submit-code', 'cancel', 'refresh', 'refresh-usage', 'sign-out', 'disconnect-all', 'switch', 'remove',
] as const;

export type AntigravityAction = typeof ANTIGRAVITY_ACTIONS[number];

export type AntigravityRequest = {
  action: AntigravityAction;
  refreshCatalog?: boolean;
  accountId?: string;
  label?: string;
  code?: string;
  binaryPath?: string;
  revision?: string;
};
