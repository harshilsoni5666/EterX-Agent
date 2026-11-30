import { isFeedTraceExplicitlySettled, isFeedTraceOpen } from '../chat-feed-lifecycle';
import { getToolMedia, parseToolResult, toolResultFailed } from '../tool-result-presentation';
import { MAX_IMAGES_PER_GENERATION } from './image-generation-config';

type ImageTrace = {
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
};

export function isImageGenerationTrace(log?: ImageTrace | null) {
  return String(log?.toolName || log?.tool || log?.name || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'image_generator';
}

const fields = (value: unknown): Record<string, unknown> => {
  const parsed = parseToolResult(value);
  return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
};
const resultOf = (log?: ImageTrace) => log?.toolResult ?? log?.result ?? log?.output;
const isProgress = (log: ImageTrace) =>
  isFeedTraceOpen(log) || fields(resultOf(log)).providerActionMode === 'generating';
const finiteNumber = (value: unknown, fallback: number) => {
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
};

export function getImageGenerationActivity(log: ImageTrace, previews: ImageTrace[], turnActive: boolean) {
  const candidates = log.type === 'tool_result_preview' ? [log, ...previews] : previews;
  const finalPreview = candidates.findLast(item => !isProgress(item) && resultOf(item) != null);
  const progressPreview = candidates.findLast(isProgress);
  const terminal = resultOf(finalPreview) ?? (log.type === 'tool_result_preview' ? undefined : resultOf(log));
  const result = fields(terminal);
  const progress = fields(resultOf(progressPreview));
  const args = fields(log.toolArgs ?? log.args ?? finalPreview?.toolArgs);
  const finalImages = getToolMedia(terminal);
  const media = finalImages.length ? finalImages : getToolMedia(progress);
  const images = [...new Map(media.map(image => [image.src, image])).values()];
  const count = Math.trunc(finiteNumber(result.requestedCount ?? progress.requestedCount ?? args.count, 1));
  const requested = Math.max(images.length, 1, Math.min(MAX_IMAGES_PER_GENERATION, count));
  const open = isFeedTraceOpen(log) || Boolean(progressPreview);
  const stopped = result.cancelled === true || ['stopped', 'cancelled', 'canceled'].includes(log.status || '')
    || (!turnActive && terminal == null && open);
  const pending = result.providerActionMode === 'pending';
  const failed = toolResultFailed(terminal) || ['failed', 'error'].includes(log.status || '');
  const live = turnActive && terminal == null && open && !isFeedTraceExplicitlySettled(log);
  const state = stopped ? 'stopped' : pending ? 'pending' : failed ? 'failed' : live ? 'generating'
    : images.length ? 'created' : 'unavailable';
  const imageCount = images.length === 1 ? 'image' : `${images.length} images`;
  const label = state === 'generating' ? (requested === 1 ? 'Creating image' : `Creating ${requested} images`)
    : images.length ? (images.length < requested ? `Created ${images.length} of ${requested} images` : `Created ${imageCount}`)
    : state === 'failed' ? 'Image creation failed' : state === 'pending' ? 'Image job pending'
    : state === 'stopped' ? 'Image creation stopped' : 'Image result unavailable';
  const message = result.message || result.error || log.error;
  const detail = (state === 'failed' || state === 'pending') && typeof message === 'string'
    ? message.replace(/^Created \d+ of \d+ images\.\s*/, '').slice(0, 500)
    : state === 'stopped' && images.length ? 'Image creation stopped before the batch finished.' : '';
  const aspectRatio = Math.max(2 / 3, Math.min(16 / 9, finiteNumber(args.width, 1024) / finiteNumber(args.height, 1024)));
  return { state, label, detail, images, requested, aspectRatio };
}
