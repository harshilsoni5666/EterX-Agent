import type { MainAgentThinkingLevel } from '../model-routing';
import type { ProjectContext } from '../schemas';
import type { NativeLimitSignal, NativeProviderModel, NativeUsageWindow } from '../../native-provider-contract';
import type { NativeMcp, NativeMcpTool } from './tools';

export type NativeAttachment = { name?: string; path?: string; mimeType: string; data?: string; inlineData?: { data?: string } | string };

export type NativeProfile = {
  id: string;
  label: string;
  directory: string;
  binaryPath?: string;
  method: 'browser' | 'api-key';
  // A linked Claude Code login uses the recorded config directory, or the CLI default when null.
  claudeConfigDir?: string | null;
};

export type NativeTurn = {
  cwd: string;
  model: NativeProviderModel;
  prompt: string;
  systemPrompt: string;
  signal: AbortSignal;
  thinking?: MainAgentThinkingLevel;
  files: NativeAttachment[];
  context?: ProjectContext;
  tools: NativeMcpTool[];
  mcp?: NativeMcp;
  continueIfIncomplete: (stoppedEarly?: boolean) => Promise<boolean>;
  onPromptAccepted?: () => void;
  onToolActivity: () => void;
  onText: (text: string) => void;
  onThought?: (text: string) => void;
  onContext?: (used: number, size: number) => void;
  onLimit?: (limit: NativeLimitSignal) => void;
};

export type NativeTurnResult = {
  text: string;
  usage?: Record<string, unknown>;
  limits?: NativeUsageWindow[];
};

export type NativeInspection = { models: NativeProviderModel[]; limits?: NativeUsageWindow[] };
export type SignIn = {
  signal: AbortSignal;
  apiKey?: string;
  authorize: (url: string, deviceCode?: string) => void;
};

export type NativeAdapter = {
  signIn(profile: NativeProfile, options: SignIn): Promise<NativeInspection>;
  inspect(profile: NativeProfile, signal: AbortSignal): Promise<NativeInspection>;
  signOut(profile: NativeProfile, signal: AbortSignal): Promise<void>;
  run(profile: NativeProfile, turn: NativeTurn): Promise<NativeTurnResult>;
  isAuthError?(error: unknown): boolean;
  limitFromError?(error: unknown): NativeLimitSignal | undefined;
};

export type NativeTurnFailureLimit = {
  class: 'usage_limit' | 'rate_limit';
  code?: string;
  provider?: string;
  accountId?: string;
  resetAt?: number | null;
};

export class NativeProviderSetupError extends Error {}
export class NativeProviderAuthError extends NativeProviderSetupError {}
export class NativeProviderTurnFailure extends Error {
  limitDetails?: NativeTurnFailureLimit;

  constructor(message: string, limitDetails?: NativeTurnFailureLimit) {
    super(message);
    if (limitDetails) this.limitDetails = limitDetails;
  }
}
