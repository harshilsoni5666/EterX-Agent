import { isFeedTraceExplicitlySettled, isFeedTraceOpen } from './chat-feed-lifecycle';
import { parseToolResult, toolResultFailed } from './tool-result-presentation';

export type MediaGenerationTrace = {
  type?: string;
  toolName?: unknown;
  tool?: unknown;
  name?: unknown;
  toolArgs?: unknown;
  args?: unknown;
  toolResult?: unknown;
  result?: unknown;
  output?: unknown;
  status?: string;
  error?: unknown;
  filepath?: string;
  filename?: string;
  mediaType?: string;
  artifactKind?: string;
};

export function mediaGenerationKind(log?: MediaGenerationTrace | null) {
  const name = String(log?.toolName || log?.tool || log?.name || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (name === 'image_generator') return 'image';
  if (name === 'video_generator' || (log?.type === 'file_preview' && log.mediaType === 'video' && log.artifactKind === 'media')) return 'video';
  return undefined;
}

export function mediaResultFields(value: unknown): Record<string, unknown> {
  const parsed = parseToolResult(value);
  return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
}

const resultOf = (log?: MediaGenerationTrace) => log?.toolResult ?? log?.result ?? log?.output;
const isProgress = (log: MediaGenerationTrace) =>
  isFeedTraceOpen(log) || mediaResultFields(resultOf(log)).providerActionMode === 'generating';

export function readMediaGenerationActivity(log: MediaGenerationTrace, previews: MediaGenerationTrace[], turnActive: boolean) {
  const candidates = log.type === 'tool_result_preview' ? [log, ...previews] : previews;
  const finalPreview = candidates.findLast(item => !isProgress(item) && resultOf(item) != null);
  const progressPreview = candidates.findLast(isProgress);
  const terminal = resultOf(finalPreview) ?? (log.type === 'tool_result_preview' ? undefined : resultOf(log));
  const result = mediaResultFields(terminal);
  const progress = mediaResultFields(resultOf(progressPreview));
  const args = mediaResultFields(log.toolArgs ?? log.args ?? finalPreview?.toolArgs);
  const open = isFeedTraceOpen(log) || Boolean(progressPreview);
  const stopped = result.cancelled === true || ['stopped', 'cancelled', 'canceled'].includes(log.status || '')
    || (!turnActive && terminal == null && open && !['failed', 'error'].includes(log.status || ''));
  const pending = result.providerActionMode === 'pending';
  const failed = toolResultFailed(terminal) || ['failed', 'error'].includes(log.status || '');
  const live = turnActive && terminal == null && open && !isFeedTraceExplicitlySettled(log);
  const state = stopped ? 'stopped' : pending ? 'pending' : failed ? 'failed' : live ? 'generating' : 'settled';
  return { state, args, terminal, result, progress, message: result.message || result.error || log.error } as const;
}

export const positiveMediaNumber = (value: unknown, fallback: number) => {
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
};
