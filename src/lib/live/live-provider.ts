import { parseModelEntryKey } from '../agent/model-selector-store';

export type LiveModelOption = {
  value: string;
  label: string;
  tag?: string;
  description?: string;
};

export type LiveProviderTransport =
  | 'model-voice'
  | 'gemini-native'
  | 'openai-webrtc'
  | 'xai-native'
  | 'deepgram-native'
  | 'elevenlabs-native';

export type LiveProviderOption = {
  value: string;
  /** Provider id used by the selected native live transport. */
  provider: string;
  /** Key slot used in Settings > Live Convo. */
  keyProvider: string;
  label: string;
  description: string;
  transport: LiveProviderTransport;
  /** Whether the server must mint a short-lived browser credential. */
  browserAuth: 'api-key' | 'ephemeral' | 'signed-url' | 'none';
  /** True only for transports that can send visual frames to the model. */
  supportsVision: boolean;
  /** A provider-specific setup value, such as an ElevenLabs agent id. */
  requiresAgentId?: boolean;
};

export const LIVE_PROVIDER_OPTIONS: LiveProviderOption[] = [
  {
    value: 'model-voice',
    provider: 'model-voice',
    keyProvider: '',
    label: 'Any configured model',
    description: 'Speak to a model from a connected API, subscription or local server and run agent tasks',
    transport: 'model-voice',
    browserAuth: 'none',
    supportsVision: false,
  },
  {
    value: 'agent-live-convo',
    provider: 'gemini',
    keyProvider: 'gemini',
    label: 'Google Gemini Live',
    description: 'Native bidirectional audio, video, transcription, and tool-calling session',
    transport: 'gemini-native',
    browserAuth: 'ephemeral',
    supportsVision: true,
  },
  {
    value: 'openai-realtime',
    provider: 'openai',
    keyProvider: 'openai',
    label: 'OpenAI Realtime',
    description: 'Native browser voice session over WebRTC with server-minted ephemeral credentials',
    transport: 'openai-webrtc',
    browserAuth: 'ephemeral',
    supportsVision: false,
  },
  {
    value: 'grok-realtime',
    provider: 'grok',
    keyProvider: 'grok',
    label: 'xAI Grok Voice',
    description: 'Native bidirectional Grok speech-to-speech WebSocket session',
    transport: 'xai-native',
    browserAuth: 'ephemeral',
    supportsVision: false,
  },
  {
    value: 'deepgram-voice-agent',
    provider: 'deepgram',
    keyProvider: 'deepgram',
    label: 'Deepgram Voice Agent',
    description: 'Deepgram Voice Agent WebSocket with streaming STT, reasoning, and TTS',
    transport: 'deepgram-native',
    browserAuth: 'ephemeral',
    supportsVision: false,
  },
  {
    value: 'elevenlabs-convai',
    provider: 'elevenlabs',
    keyProvider: 'elevenlabs',
    label: 'ElevenLabs Conversational Agent',
    description: 'ElevenLabs Conversational AI agent with signed WebSocket authentication',
    transport: 'elevenlabs-native',
    browserAuth: 'signed-url',
    supportsVision: false,
    requiresAgentId: true,
  },
];

export const DEFAULT_DEEPGRAM_SPEAK_MODEL = 'aura-2-thalia-en';
export const DEFAULT_DEEPGRAM_THINK_MODEL = 'gpt-5-mini';
export const DEEPGRAM_MAX_RECONNECT_ATTEMPTS = 3;

export const isDeepgramLiveModel = (value: unknown): value is string =>
  /^(?:flux-general-(?:en|multi)|nova-(?:3|2)(?:-[a-z0-9-]+)?)$/.test(String(value ?? '').trim());

export const isDeepgramLiveVoice = (value: unknown): value is string =>
  /^(?:aura(?:-2)?|flux)-[a-z0-9]+-[a-z]{2,3}$/.test(String(value ?? '').trim());

export const getDeepgramReconnectDelay = (attempt: number): number =>
  Math.min(8000, 500 * 2 ** Math.max(0, Math.floor(attempt) - 1));

export const readDeepgramGrantCredential = (payload: unknown): { token: string; expiresIn: number } => {
  const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  const token = String(record.access_token ?? '').trim();
  const expiresIn = Number(record.expires_in);
  if (!token) throw new Error('Deepgram grant response did not include access_token.');
  if (!Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > 3600) {
    throw new Error('Deepgram grant response included an invalid expires_in.');
  }
  return { token, expiresIn };
};

export const getDefaultLiveVoice = (providerValue: unknown): string => {
  const provider = getLiveProvider(providerValue).provider;
  if (provider === 'model-voice') return 'system-default';
  if (provider === 'gemini') return 'Kore';
  if (provider === 'openai') return 'marin';
  if (provider === 'grok') return 'eve';
  if (provider === 'deepgram') return 'aura-2-thalia-en';
  return 'agent-default';
};

export type LiveRealtimeCredential = {
  token: string;
  expiresAt?: number;
};

export const readLiveRealtimeCredential = (payload: any): LiveRealtimeCredential => {
  // OpenAI returns { client_secret: { value, expires_at } }; xAI returns the
  // same short-lived credential as a top-level value. Keep this normalization
  // at the provider boundary so browser transports consume one stable shape.
  const clientSecret = payload?.client_secret || payload?.clientSecret || payload || {};
  return {
    token: String(clientSecret?.value || clientSecret?.token || '').trim(),
    expiresAt: Number(clientSecret?.expires_at || clientSecret?.expiresAt || payload?.expires_at) || undefined,
  };
};

export const getLiveProvider = (value: unknown): LiveProviderOption => {
  const normalized = String(value || '').trim().toLowerCase();
  const aliases: Record<string, string> = {
    gemini: 'agent-live-convo',
    'gemini-live': 'agent-live-convo',
    'agent-live': 'agent-live-convo',
    openai: 'openai-realtime',
    'openai-live': 'openai-realtime',
    grok: 'grok-realtime',
    xai: 'grok-realtime',
    deepgram: 'deepgram-voice-agent',
    elevenlabs: 'elevenlabs-convai',
  };
  const resolved = aliases[normalized] || normalized;
  return LIVE_PROVIDER_OPTIONS.find(option => option.value === resolved)
    || LIVE_PROVIDER_OPTIONS.find(option => option.value === 'agent-live-convo')!;
};

export const normalizeLiveProvider = (value: unknown): LiveProviderOption => getLiveProvider(value);

export const isLiveModelForProvider = (providerValue: unknown, modelValue: unknown): boolean => {
  const model = String(modelValue || '').trim();
  if (model === 'auto') return true;
  const provider = getLiveProvider(providerValue);
  if (provider.transport === 'model-voice') return parseModelEntryKey(model) !== null;
  if (provider.provider === 'deepgram') return isDeepgramLiveModel(model);
  if (provider.provider === 'gemini') return isGeminiLiveModel(model);
  if (provider.provider === 'openai') return isOpenAIRealtimeModel(model);
  if (provider.provider === 'grok') return /^grok-voice(?:-[a-z0-9.-]+)?$/i.test(model);
  return provider.provider === 'elevenlabs' && model === 'agent-default';
};

export const normalizeGeminiLiveModelName = (value: unknown): string => {
  const model = String(value || '').trim();
  if (!model || model === 'auto') return '';
  return model.startsWith('models/') ? model : `models/${model}`;
};

export const isGeminiLiveModel = (value: unknown): boolean => {
  const model = String(value || '').trim().toLowerCase();
  if (!model || model.includes('translate') || model.includes('robotics')) return false;
  return model.includes('native-audio') || /(?:^|-)live(?:-|$)/.test(model);
};

/** OpenAI exposes realtime snapshots through /v1/models in addition to the
 * stable aliases. Keep the selector/provider boundary open for those exact
 * provider IDs instead of silently resetting a discovered selection to auto. */
export const isOpenAIRealtimeModel = (value: unknown): boolean => {
  const model = String(value || '').trim().toLowerCase();
  if (/(?:^|-)(?:whisper|transcribe|translate)(?:-|$)/.test(model)) return false;
  return /^gpt-(?:realtime(?:[-.][a-z0-9.-]+)?|4o-realtime(?:[-.][a-z0-9.-]+)?)$/.test(model);
};
