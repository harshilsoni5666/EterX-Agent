import { getToolMedia } from '../tool-result-presentation';
import { mediaResultFields, positiveMediaNumber, readMediaGenerationActivity, type MediaGenerationTrace } from '../media-generation-activity';
import { IMAGE_PROVIDER_META, MAX_IMAGES_PER_GENERATION, type ImageProvider } from './image-generation-config';

export function getImageGenerationActivity(log: MediaGenerationTrace, previews: MediaGenerationTrace[], turnActive: boolean) {
  const activity = readMediaGenerationActivity(log, previews, turnActive);
  const { args, terminal, result, progress, message } = activity;
  const finalImages = getToolMedia(terminal);
  const media = finalImages.length ? finalImages : getToolMedia(progress);
  const images = [...new Map(media.map(image => [image.src, image])).values()];
  const count = Math.trunc(positiveMediaNumber(result.requestedCount ?? progress.requestedCount ?? args.count, 1));
  const requested = Math.max(images.length, 1, Math.min(MAX_IMAGES_PER_GENERATION, count));
  const state = activity.state === 'settled' ? (images.length ? 'created' : 'unavailable') : activity.state;
  const imageCount = images.length === 1 ? 'image' : `${images.length} images`;
  const label = state === 'generating' ? (requested === 1 ? 'Creating image' : `Creating ${requested} images`)
    : images.length ? (images.length < requested ? `Created ${images.length} of ${requested} images` : `Created ${imageCount}`)
    : state === 'failed' ? 'Image creation failed' : state === 'pending' ? 'Image job pending'
    : state === 'stopped' ? 'Image creation stopped' : 'Image result unavailable';
  const detail = (state === 'failed' || state === 'pending') && typeof message === 'string'
    ? message.replace(/^Created \d+ of \d+ images\.\s*/, '').slice(0, 500)
    : state === 'stopped' && images.length ? 'Image creation stopped before the batch finished.' : '';
  const aspectRatio = Math.max(2 / 3, Math.min(16 / 9, positiveMediaNumber(args.width, 1024) / positiveMediaNumber(args.height, 1024)));
  const savedImages = finalImages.length ? result.images : progress.images;
  const providerIds = new Set(Array.isArray(savedImages) ? savedImages.map(item => mediaResultFields(item).provider).filter(Boolean) : []);
  if (!providerIds.size) providerIds.add(result.provider || progress.provider);
  const providerLabel = [...providerIds].flatMap(provider => {
    if (provider === 'codex') return ['Codex'];
    return typeof provider === 'string' && Object.hasOwn(IMAGE_PROVIDER_META, provider) ? [IMAGE_PROVIDER_META[provider as ImageProvider].label] : [];
  }).join(' · ');
  return { state, label, detail, images, requested, aspectRatio, providerLabel };
}
