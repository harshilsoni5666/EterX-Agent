import type { MainAgentThinkingLevel } from '../model-routing';
import type { ProjectContext } from '../schemas';
import type { NativeLimitSignal, NativeProviderModel, NativeUsageWindow } from '../../native-provider-contract';
import type { NativeMcp, NativeMcpTool } from './tools';
import type { NativeContextReporter } from './usage';
import type { NativeConversation } from './conversation';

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

export type NativeSteerPayload = {
  id: string;
  text: string;
  beginDelivery?: () => boolean;
  attachments?: NativeAttachment[];
  direct?: boolean;
};
export type NativeSteerResult = 'accepted' | 'declined';
export type NativeSteerStatus = 'completed' | 'declined' | 'cancelled';
export type NativeSteerHandler = (payload: NativeSteerPayload) => Promise<NativeSteerResult> | NativeSteerResult;
export type NativeInterruptHandler = () => Promise<void> | void;

export type NativeTurn = {
  cwd: string;
  model: NativeProviderModel;
  prompt: string;
  fullPrompt?: string;
  conversation?: NativeConversation;
  systemPrompt: string;
  staticInstruction?: string;
  signal: AbortSignal;
  thinking?: MainAgentThinkingLevel;
  files: NativeAttachment[];
  context?: ProjectContext;
  tools: NativeMcpTool[];
  mcp?: NativeMcp;
  beforeModelRequest?: (signal: AbortSignal) => Promise<void>;
  continueIfIncomplete: (stoppedEarly?: boolean) => Promise<boolean>;
  onPromptAccepted?: () => void;
  registerSteerHandler?: (handler: NativeSteerHandler) => (() => void) | void;
  registerInterruptHandler?: (handler: NativeInterruptHandler) => (() => void) | void;
  onSteerStatus?: (id: string, status: NativeSteerStatus) => void;
  onToolActivity: () => void;
  onTrace?: (event: Record<string, unknown>) => void;
  onText: (text: string) => void;
  onThought?: (text: string) => void;
  onContext?: NativeContextReporter;
  onLimit?: (limit: NativeLimitSignal) => void;
  onLimits?: (limits: NativeUsageWindow[]) => void;
};

export type NativeTurnResult = {
  text: string;
  usage?: Record<string, unknown>;
  limits?: NativeUsageWindow[];
};

export type NativeInspection = {
  models: NativeProviderModel[];
  limits?: NativeUsageWindow[];
  email?: string;
  planLabel?: string;
};
export type SignIn = {
  signal: AbortSignal;
  apiKey?: string;
  authorize: (url: string, deviceCode?: string) => void;
};

export type NativeAdapter = {
  signIn(profile: NativeProfile, options: SignIn): Promise<NativeInspection>;
  inspect(profile: NativeProfile, signal: AbortSignal, options?: { modelsOnly?: boolean }): Promise<NativeInspection>;
  readIdentity?(profile: NativeProfile, signal: AbortSignal): Promise<{ email?: string; planLabel?: string }>;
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
