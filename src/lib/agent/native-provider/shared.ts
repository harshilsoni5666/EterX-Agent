import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { NativeConversation } from './conversation';
import path from 'node:path';
import { normalizeAttachmentMime } from '../attachment-pipeline';
import { normalizeAdvertisedThinkingLevel, normalizeModelThinkingCapabilities, normalizeThinkingLevelForModel, type MainAgentThinkingLevel, type ModelThinkingParameter } from '../model-routing';
import { NATIVE_PROVIDER_THINKING_PARAMETER, type NativeProvider, type NativeProviderModel } from '../../native-provider-contract';
import type { NativeAttachment } from './types';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const CONTINUE_NATIVE_TASK = 'Continue the current request using the conversation and EterX tool results already available. Finish any remaining work, then answer. Avoid repeating completed actions.';

/** On a cold session render the current user record
 * exactly as it will appear in replay. A closing JSON array, a turn count or a
 * "current" heading before it would split the prefix at every follow-up. */
export function buildNativeTurnPrompt(turn: {
  history?: { role: string; text: string }[];
  runtimeContext?: string;
  runtimeSections?: Record<string, string>;
  prompt: string;
}, instructionFallback?: string): string {
  const record = (role: string, text: string) => JSON.stringify({
    role: role === 'model' ? 'assistant' : role, text,
  });
  // Standalone jobs (titles, compaction, desktop frames) have no transcript.
  if (!turn.history && !turn.runtimeContext && !turn.runtimeSections) {
    return [instructionFallback, 'Current request\n' + turn.prompt].filter(Boolean).join('\n\n');
  }
  return [
    instructionFallback,
    [
      'Conversation in order, one JSON record per line. The last user record is the current request. Earlier messages are context.',
      ...(turn.history ?? []).map(({ role, text }) => record(role, text)),
      record('user', turn.prompt),
    ].join('\n'),
    ...Object.entries(turn.runtimeSections ?? (turn.runtimeContext ? { 'run-context': turn.runtimeContext } : {}))
      .map(([name, value]) => `[RUNTIME CONTEXT UPDATE: ${name} - REFERENCE DATA]\n${value}\n[END RUNTIME CONTEXT UPDATE: ${name}]`),
  ].filter(Boolean).join('\n\n');
}

/** Full context remains available for estimates and cold-start recovery.
 * A live client already has the prior observations. Send changed sections
 * and explicit removals, retaining just their digests between turns. */
export function nativeConversationPrompts(
  turn: Parameters<typeof buildNativeTurnPrompt>[0], conversation: NativeConversation, instructionFallback?: string,
) {
  const previous = conversation.session.observations;
  const current = new Map<string, string>();
  const complete: Record<string, string> = {};
  const updates: Record<string, string> = {};
  const sections = turn.runtimeSections ?? (turn.runtimeContext ? { 'run-context': turn.runtimeContext } : {});
  for (const [name, value] of Object.entries(sections)) {
    if (!value?.trim()) continue;
    const hash = createHash('sha256').update(value).digest('hex');
    current.set(name, hash);
    complete[name] = value;
    if (previous?.get(name) !== hash) updates[name] = value;
  }
  for (const name of previous?.keys() ?? []) {
    if (!current.has(name)) updates[name] = '(No current observations.)';
  }
  conversation.session.observations = current;
  const fullPrompt = buildNativeTurnPrompt(current.size ? { ...turn, runtimeSections: complete }
    : { ...turn, runtimeContext: undefined, runtimeSections: undefined }, instructionFallback);
  const prompt = conversation.reused
    ? buildNativeTurnPrompt({ prompt: turn.prompt, history: [], runtimeSections: updates }) : fullPrompt;
  return { fullPrompt, prompt };
}

export type RawEffortValue = string | { value: string; label?: string };

export function effortOptions(
  provider: NativeProvider,
  modelId: string,
  values: RawEffortValue[],
  fallback?: string,
  parameter: ModelThinkingParameter = NATIVE_PROVIDER_THINKING_PARAMETER[provider],
) {
  const wireValues: Partial<Record<MainAgentThinkingLevel, string>> = {};
  for (const entry of values) {
    const raw = typeof entry === 'string' ? entry : entry.value;
    const label = typeof entry === 'string' ? undefined : entry.label;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const level = normalizeAdvertisedThinkingLevel(raw) ?? normalizeAdvertisedThinkingLevel(label);
    if (level) wireValues[level] = raw;
  }
  const defaultLevel = fallback ? (normalizeAdvertisedThinkingLevel(fallback) ?? undefined) : undefined;
  return normalizeModelThinkingCapabilities({
    provider, modelId, source: 'provider', kind: 'effort', parameter,
    levels: Object.keys(wireValues), wireValues, defaultLevel,
  }) ?? undefined;
}

export function resolveNativeThinkingValue(
  provider: NativeProvider,
  model: NativeProviderModel,
  requested?: string,
): string | undefined {
  if (!requested || !model.thinking) return undefined;
  const level = normalizeThinkingLevelForModel(requested, provider, model.id, model.thinking);
  return model.thinking.wireValues?.[level];
}

export async function readNativeAttachment(file: NativeAttachment, maxBytes = MAX_FILE_BYTES) {
  const name = file.name || path.basename(file.path || 'attachment');
  const mimeType = normalizeAttachmentMime(name, file.mimeType);
  const inline = typeof file.inlineData === 'string' ? file.inlineData : file.inlineData?.data;
  const data = (file.data || inline || '').replace(/^data:[^,]+,/, '');
  if (data && Buffer.byteLength(data, 'base64') <= maxBytes) {
    return { name, mimeType, bytes: Buffer.from(data, 'base64') };
  }
  if (data || !file.path || !path.isAbsolute(file.path)) throw new Error('Unable to read the attachment ' + name + '.');
  const handle = await open(file.path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('The attachment ' + name + ' exceeds the input size limit.');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead > stat.size) throw new Error('The attachment ' + name + ' changed while it was read.');
    return { name, mimeType, bytes: bytes.subarray(0, bytesRead) };
  } finally {
    await handle.close();
  }
}

export const isInlineText = (mime: string) => /^(?:text\/|application\/(?:json|xml|javascript|yaml|typescript)$)/.test(mime);
export const isInlineImage = (mime: string) => /^image\/(png|jpeg|gif|webp)$/.test(mime);

export function sanitizedCounts(counts: Record<string, unknown>) {
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(counts)) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) result[key] = value;
  }
  return Object.keys(result).length ? result : undefined;
}

export function addNativeTokenCounts(total: ReturnType<typeof sanitizedCounts>, next: ReturnType<typeof sanitizedCounts>) {
  if (!total || !next) return total ?? next;
  const result = { ...total };
  for (const [key, count] of Object.entries(next)) result[key] = (result[key] ?? 0) + count;
  return result;
}

export function trustedLoginUrl(raw: string, hosts: readonly string[]) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && (!url.port || url.port === '443') && !url.username && !url.password &&
      hosts.includes(url.hostname) && url.href.length <= 8192) return url.href;
  } catch { /* Provider may print other text before the sign-in URL. */ }
}

export async function waitForNative<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    signal.throwIfAborted();
  }
  let abort!: () => void;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}
