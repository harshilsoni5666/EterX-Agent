import { appStorage } from './client-storage';

export type PromptEnterBehavior = 'send' | 'newline';
export const DEFAULT_PROMPT_ENTER_BEHAVIOR: PromptEnterBehavior = 'send';

export function normalizePromptEnterBehavior(value: unknown): PromptEnterBehavior {
  const settings = value && typeof value === 'object'
    ? value as { promptEnterBehavior?: unknown; requireCtrlEnter?: unknown }
    : {};
  if (settings.promptEnterBehavior === 'send' || settings.promptEnterBehavior === 'newline') {
    return settings.promptEnterBehavior;
  }
  return settings.requireCtrlEnter === true ? 'newline' : DEFAULT_PROMPT_ENTER_BEHAVIOR;
}

export function readPromptEnterBehavior(): PromptEnterBehavior {
  try {
    return normalizePromptEnterBehavior(JSON.parse(appStorage.getItem('eterx_settings') ?? '{}'));
  } catch {
    return DEFAULT_PROMPT_ENTER_BEHAVIOR;
  }
}
