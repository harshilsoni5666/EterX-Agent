import { modelEntryKey, parseModelEntryKey, type ModelSelectorEntry } from './agent/model-selector-store';
import { isOpenAIRealtimeModel } from './live/live-provider';

/** Shared by the renderer, settings store and agent. No provider credentials. */
export type ComputerControl = {
  standalone: boolean;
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
    mode: value?.mode === 'live' || value?.mode === 'auto' ? value.mode : 'screenshots',
    screenshotDriver: value?.screenshotDriver === 'native' ? 'native' : 'cua',
    review: value?.review !== false,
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
  accessibility?: boolean;
  recording?: boolean;
  message: string;
};

export type ComputerTaskEvent =
  | { type: 'progress'; message: string; steps: number; frames: number }
  | { type: 'result'; message: string; steps: number; frames: number; success: boolean };
