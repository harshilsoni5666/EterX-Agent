import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { ToolDefinition } from '../../schemas';
import path from 'path';
import { resolveFinalArtifactPathForContext } from '../../workspace/path_resolver';
import { enforceToolCapability } from '../security/tool_policy';
import { executeImageGeneration, type ImageGenerationResult } from '../../../image/image-generation-runtime';
import { IMAGE_PROVIDER_IDS, MAX_IMAGES_PER_GENERATION, type ImageProvider } from '../../../image/image-generation-config';
import { retainChatImageOutput } from '../../../chat-media-store';

/**
 * AI Image Generator Tool
 *
 * Use for creative raster images only: photos, illustrations, product shots,
 * UI mockups, visual concepts, and bitmap assets. For accurate data
 */

const STYLE_ENHANCERS: Record<string, string> = {
  realistic: 'photorealistic, high resolution, natural lighting, sharp focus, detailed textures, professional photography',
  illustration: 'digital illustration, vibrant colors, clean lines, concept art, detailed, beautiful composition',
  diagram: 'technical diagram, clean layout, labeled, professional, minimalist, infographic style, clear typography',
  icon: 'flat design icon, clean vector-style composition, minimal, geometric, professional, centered',
  abstract: 'abstract art, vibrant gradients, flowing shapes, creative, dynamic composition, modern art, bold colors',
  photo: 'professional photograph, high resolution, natural lighting, editorial quality, magazine style',
  '3d': '3D render, detailed, volumetric lighting, professional 3D, cinema quality',
  anime: 'anime style, detailed, studio quality, vibrant, beautiful lighting',
  logo: 'professional logo concept, clean, minimal, brand identity, modern, scalable, centered',
  ui: 'UI design mockup, clean interface, modern web design, premium, professional',
  product: 'product photography, studio lighting, professional commercial image, high detail, centered',
  landscape: 'landscape photography, golden hour, panoramic, high resolution, cinematic',
};

const QUALITY_BOOSTERS = ['masterpiece', 'best quality', 'highly detailed'];

function ensureExtension(filePath: string, extension: string): string {
  return filePath.toLowerCase().endsWith(extension.toLowerCase()) ? filePath : `${filePath}${extension}`;
}

export const imageGenTool: ToolDefinition = {
  name: 'image_generator',
  description: `Generate real raster images from text descriptions.

Use for creative images: photos, illustrations, product shots, UI mockups, cover art, sprites, visual concepts, and bitmap assets.

Do NOT return SVG/HTML placeholders when the user requested a generated raster image.

Uses the active image route in External service settings. On a ChatGPT plan model with Codex image generation enabled, leave provider and model unset to use the local Codex sign-in. Other routes use the configured provider and fallback order. If providerActionMode is pending, resume using the returned job's provider, model, and id as jobId.

Use count for multiple images that share a brief, up to ${MAX_IMAGES_PER_GENERATION} per call. When the brief describes distinct images, specify their order. The chat shows the files as they are saved.

Styles: realistic, illustration, diagram, icon, abstract, photo, 3d, anime, logo, ui, product, landscape.`,
  modelDescription: 'Create real raster images from a text brief. Use count for a batch sharing one brief. Leave provider and model unset to use the active route, including the local Codex connection for ChatGPT plan models. Resume a pending job with its provider, model, and jobId.',
  category: 'core',
  inputSchema: z.object({
    prompt: z.string().describe('Detailed image prompt. Include content, style, colors, composition, lighting, exact text, and constraints when relevant.'),
    style: z.enum(['realistic', 'illustration', 'diagram', 'icon', 'abstract', 'photo', '3d', 'anime', 'logo', 'ui', 'product', 'landscape'])
      .optional().default('illustration').describe('Visual style preset'),
    width: z.number().optional().default(1024).describe('Width in pixels (512-1920)'),
    height: z.number().optional().default(1024).describe('Height in pixels (512-1920)'),
    count: z.number().int().min(1).max(MAX_IMAGES_PER_GENERATION).optional().default(1).describe('Number of images to generate. Resuming a job produces one image.'),
    filename: z.string().optional().describe('Custom filename. Additional images get numbered suffixes.'),
    provider: z.enum(IMAGE_PROVIDER_IDS).optional().describe('Optional enabled image provider to try first.'),
    model: z.string().trim().min(1).optional().describe('Exact model for the chosen provider. Required with jobId.'),
    jobId: z.string().trim().min(1).optional().describe('Resume an existing generation using its returned provider and model.'),
    enhancePrompt: z.boolean().optional().default(true).describe('Auto-enhance the prompt with style and quality modifiers')
  }),
  outputSchema: z.object({
    success: z.boolean(),
    filePath: z.string(),
    message: z.string(),
    enhancedPrompt: z.string(),
    provider: z.string().optional(),
    model: z.string().optional(),
    providerActionMode: z.string().optional(),
    attemptedProviders: z.array(z.string()).optional(),
    failedProviders: z.array(z.object({ provider: z.string(), model: z.string(), error: z.string() })).optional(),
    job: z.object({ provider: z.string(), model: z.string(), id: z.string() }).optional(),
    downloadURL: z.string().optional(),
    displayUrl: z.string().optional(),
    requestedCount: z.number().optional(),
    filesCreated: z.array(z.string()).optional(),
    images: z.array(z.object({ src: z.string(), localPath: z.string(), name: z.string(), provider: z.string().optional() })).optional(),
  }),
  execute: async (input: {
    prompt: string,
    style?: string,
    width?: number,
    height?: number,
    count?: number,
    filename?: string,
    provider?: ImageProvider,
    model?: string,
    jobId?: string,
    enhancePrompt?: boolean
  }, context?: any) => {
    const policy = enforceToolCapability('image_generator', input, context);
    if (!policy.allowed) {
      return {
        success: false,
        filePath: '',
        enhancedPrompt: String(input?.prompt || ''),
        message: policy.reason || 'image_generator is not allowed in this context',
      };
    }

    const filename = input.filename || `generated_${Date.now()}_${randomUUID().slice(0, 8)}.png`;
    const filePath = ensureExtension(resolveFinalArtifactPathForContext(filename, '.png', undefined, context), '.png');
    const output = path.parse(filePath);
    const requestedCount = input.jobId ? 1 : (input.count ?? 1);

    const w = Math.min(1920, Math.max(512, input.width || 1024));
    const h = Math.min(1920, Math.max(512, input.height || 1024));
    const style = input.style || 'illustration';

    let finalPrompt = input.prompt;
    if (input.enhancePrompt !== false) {
      const styleEnhancer = STYLE_ENHANCERS[style] || STYLE_ENHANCERS.illustration;
      finalPrompt = `${input.prompt}, ${styleEnhancer}, ${QUALITY_BOOSTERS.join(', ')}`;
    }

    const signal = (context?.abortSignal ?? context?.signal) as AbortSignal | undefined;
    const ownerTraceId = context?.ownerTraceId;
    const chatId = String(context?.ownerChatId || context?.chatId || context?.projectId || '');
    const images: Array<{ src: string; localPath: string; name: string; provider?: string }> = [];
    const finish = (result: ImageGenerationResult) => ({
      ...result,
      filePath: images[0]?.localPath || '',
      displayUrl: images[0]?.src,
      images,
      requestedCount,
      filesCreated: images.map(image => image.localPath),
      enhancedPrompt: finalPrompt,
      provider: result.provider || undefined,
      model: result.model || undefined,
      message: images.length === requestedCount && requestedCount > 1
        ? `Created ${images.length} images.`
        : images.length && !result.success
          ? `Created ${images.length} of ${requestedCount} images. ${result.message}`
          : result.message,
    });

    for (let index = 0; index < requestedCount; index++) {
      signal?.throwIfAborted();
      const destination = index === 0 ? filePath : path.join(output.dir, `${output.name}-${index + 1}${output.ext}`);
      const prompt = requestedCount === 1 ? finalPrompt
        : `${finalPrompt}\n\nGenerate only image ${index + 1} of ${requestedCount} from the brief.`;
      const result = await executeImageGeneration({
        prompt, width: w, height: h, filePath: destination, provider: input.provider, model: input.model, jobId: input.jobId,
      }, context).catch((error): ImageGenerationResult => {
        signal?.throwIfAborted();
        return { success: false, filePath: '', provider: '', model: '', providerActionMode: 'failed',
          message: error instanceof Error ? error.message : String(error) };
      });
      if (!result.success) return finish(result);
      const displayUrl = await retainChatImageOutput(chatId, result.filePath).catch(() => '');
      images.push({ src: displayUrl || result.filePath, localPath: result.filePath, name: path.basename(result.filePath), provider: result.provider || undefined });
      if (images.length === requestedCount) return finish(result);
      if (ownerTraceId && typeof context?._onTrace === 'function') {
        context._onTrace({
          id: `image-progress-${ownerTraceId}`,
          type: 'tool_result_preview',
          toolName: 'image_generator',
          ownerTraceId,
          isStreaming: true,
          result: { providerActionMode: 'generating', requestedCount, images: [...images] },
          timestamp: Date.now(),
        });
      }
    }
    throw new Error('Image generation requires at least one image.');
  }
};
