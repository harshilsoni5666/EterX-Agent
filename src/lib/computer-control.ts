import { modelEntryKey, parseModelEntryKey, type ModelSelectorEntry } from './agent/model-selector-store';
import { isOpenAIRealtimeModel } from './live/live-provider';

/** Shared by the renderer, settings store and agent. No provider credentials. */
export type ComputerControl = {
  standalone: boolean;
  instructions: string;
  mode: 'screenshots' | 'live' | 'auto';
  screenshotDriver: 'native' | 'cua';
  review: boolean;
  /** Preserves the original Gemini setting. Other models use provider-qualified catalog IDs. */
  liveModel: string;
};

export const nativeScreenActions = [
  'session_start', 'see', 'session_stop', 'click', 'right_click', 'double_click',
  'hover', 'drag', 'scroll', 'key', 'type', 'wait_ms',
] as const;

export const nativeScreenDescription = 'Operate the primary display with EterX. Begin with see. Read each returned image. Use its actual screenshot pixels for x,y and drag endpoints without applying display scale. Type into the focused field. Use Win or Command+Space to find native apps. End with session_stop. Use preview tools for pages.';

export function isDesktopLiveModel(value: unknown): boolean {
  // The duplex endpoint cannot accept ordered image + text turns. Extended
  // thinking requires asynchronous tools, incompatible with one input at a time.
  return typeof value === 'string' && /^gemini-(?:live-\d+(?:\.\d+)?(?:-flash)?|\d+(?:\.\d+)?-(?:flash-)?live)(?:-preview)?(?:-\d{3}|-\d{2}-\d{4}|-\d{4}-\d{2}-\d{2})?$/i.test(value);
}

export function isRealtimeDesktopModel(value: unknown): boolean {
  return typeof value === 'string' && /^gpt-realtime(?:[.-]|$)/i.test(value) && isOpenAIRealtimeModel(value);
}

export type DesktopModel =
  | { kind: 'video' | 'realtime'; id: string }
  | { kind: 'images' | 'text'; entry: ModelSelectorEntry };

export function parseDesktopModel(value: unknown): DesktopModel | undefined {
  if (typeof value !== 'string' || !value || value.length > 1024) return;
  if (value === 'auto' || isDesktopLiveModel(value)) return { kind: 'video', id: value };
  if (isRealtimeDesktopModel(value)) return { kind: 'realtime', id: value };
  const text = value.startsWith('text:');
  const key = text ? value.slice(5) : value;
  const entry = parseModelEntryKey(key);
  if (!entry || key !== modelEntryKey(entry.provider, entry.modelId) || /[\u0000-\u001f\u007f]/.test(entry.modelId)) return;
  return { kind: text ? 'text' : 'images', entry };
}

export function normalizeComputerControl(value?: Partial<ComputerControl> | null): ComputerControl {
  return {
    standalone: value?.standalone === true,
    instructions: typeof value?.instructions === 'string' ? value.instructions.slice(0, 1000) : '',
    mode: value?.mode === 'live' || value?.mode === 'auto' ? value.mode : 'screenshots',
    screenshotDriver: value?.screenshotDriver === 'native' ? 'native' : 'cua',
    review: value?.review === true,
    // Keep an unavailable selection inert. A corrupt or removed model must
    // never silently direct a user's desktop to a different provider.
    liveModel: value?.liveModel == null ? 'auto'
      : typeof value.liveModel === 'string' && parseDesktopModel(value.liveModel) ? value.liveModel : 'unavailable',
  };
}

export function preferredDesktopModel(models: string[]) {
  return models.filter(isDesktopLiveModel).sort((a, b) =>
    Number(b.startsWith('gemini-live-')) - Number(a.startsWith('gemini-live-')) ||
    b.localeCompare(a, 'en', { numeric: true }))[0];
}

export type ComputerTaskStatus = {
  ready: boolean;
  barAccess?: boolean;
  agentAccess?: boolean;
  accessibility?: boolean;
  recording?: boolean;
  message: string;
};

// An explicit request to explain or point gets an extra input lock. This
// conservative hint never grants a permission or authorizes an operation.
export function asksForDesktopGuidance(text: string): boolean {
  const request = text.split('\n\nEarlier exchange for reference only.')[0].trim().toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, ' ');
  return /\b(?:do not|don't|never|without) (?:click|type|change|touch|edit|act|take control|move the mouse)\b/.test(request)
    || /\b(?:where's|what's this|which (?:one|button|option|setting)|how (?:to|does)|can you see|what do you see)\b/.test(request)
    || /\b(?:show me (?:where|how|which)|point (?:out|to|at)|walk me through|guide me|teach me|where (?:is|are|can|do|should)|how (?:can|do|would|should) i|what (?:am i|does|is|are|should i|went wrong)|what's (?:this|that|wrong|on)|why (?:is|are|did|does)|help me understand)\b/.test(request)
    || /^(?:hey |please |(?:can|could|would) you )*(?:explain|describe|summari[sz]e|read|review|inspect|diagnose|identify|show me|highlight|circle|draw an arrow|tell me|look at|check (?:if|whether))\b/.test(request)
    || /\b(?:kahan hai|kaise karu|samjhao|dikhao|ye kya hai)\b|कहाँ|समझाओ|दिखाओ|怎么|在哪|解释|expl[ií]came|d[oó]nde est[aá]|montre[- ]moi|erkläre mir/.test(request);
}

export function refersToLastDesktopTurn(text: string): boolean {
  return /\b(?:that|it|them|those|same|instead|again|now do|next step|what next|continue|go ahead|previous|you (?:said|showed|mentioned)|do so|usko|wahi)\b/i.test(text);
}

export type ComputerTaskEvent =
  | { type: 'progress'; message: string; steps: number; frames: number }
  | { type: 'result'; message: string; steps: number; frames: number; success: boolean; stopped?: boolean };

/** Ephemeral media and controls stay out of progress, chat and usage records. */
export type ComputerSessionUpdate =
  | { kind: 'ready'; rate?: 16000 | 24000 }
  | { kind: 'paused' | 'interrupted' | 'listening' | 'working' | 'clear' }
  | { kind: 'caption'; speaker: 'user' | 'assistant'; text: string }
  | { kind: 'audio'; data: string; rate: number; item?: string };

export type ComputerSessionEvent = { type: 'session' } & ComputerSessionUpdate;

export type ComputerCommand =
  | { kind: 'text'; text: string }
  | { kind: 'audio'; data: string }
  | { kind: 'truncate'; item: string; milliseconds: number }
  | { kind: 'mute' }
  | { kind: 'pause' }
  | { kind: 'resume'; text: string };
