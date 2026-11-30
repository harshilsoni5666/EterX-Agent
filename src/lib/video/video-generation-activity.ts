import { positiveMediaNumber, readMediaGenerationActivity, type MediaGenerationTrace } from '../media-generation-activity';
import { buildFilePreviewUrl, isAbsolutePathLike } from '../path-utils';
import { getToolMedia } from '../tool-result-presentation';
import { VIDEO_PROVIDER_META, type VideoProvider } from './video-generation-config';

export function getVideoGenerationActivity(log: MediaGenerationTrace, previews: MediaGenerationTrace[], turnActive: boolean) {
  const legacy = log.type === 'file_preview' ? log : previews.findLast(preview => preview.mediaType === 'video' && Boolean(preview.filepath));
  const activity = readMediaGenerationActivity(log, previews.filter(preview => preview.type === 'tool_result_preview'), turnActive);
  const { args, result, progress, terminal, message } = activity;
  const media = getToolMedia(terminal)[0];
  const path = media?.src || legacy?.filepath || '';
  const previewUrl = !path.startsWith('/api/') && isAbsolutePathLike(path) ? buildFilePreviewUrl(path) : path;
  const localName = typeof result.filePath === 'string' ? result.filePath.split(/[\\/]/).pop() : undefined;
  const name = localName || legacy?.filename || media?.label || 'Generated video';
  const state = previewUrl && (activity.state === 'settled' || result.success === true || (legacy && !terminal)) ? 'created'
    : activity.state === 'settled' ? 'unavailable' : activity.state;
  const labels = {
    generating: 'Generating video', created: 'Created video', pending: 'Video job pending',
    failed: 'Video generation failed', stopped: 'Video generation stopped', unavailable: 'Video result unavailable',
  };
  const provider = result.provider || progress.provider;
  const providerLabel = typeof provider === 'string' && Object.hasOwn(VIDEO_PROVIDER_META, provider)
    ? VIDEO_PROVIDER_META[provider as VideoProvider].label : '';
  return {
    state, label: labels[state], previewUrl: state === 'created' ? previewUrl : '', name, providerLabel,
    saving: state === 'generating' && progress.phase === 'saving',
    detail: (state === 'failed' || state === 'pending') && typeof message === 'string' ? message.slice(0, 500) : '',
    aspectRatio: Math.max(9 / 16, Math.min(16 / 9, positiveMediaNumber(args.width, 1280) / positiveMediaNumber(args.height, 720))),
  };
}
