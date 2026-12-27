import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PreviewOwnershipError } from './contracts';
import { getPreviewManager } from './manager';
import { getServerBrowserService, type PreviewStreamSink } from './server-browser';

const coord = z.number().min(0).max(2560);
const point = z.object({ x: coord, y: coord });
const input = z.discriminatedUnion('type', [
  point.extend({
    type: z.literal('mouse'), action: z.enum(['move', 'down', 'up']),
    button: z.enum(['left', 'middle', 'right']).optional(), clickCount: z.number().int().min(1).max(3).optional(),
  }),
  point.extend({ type: z.literal('wheel'), deltaX: z.number().min(-5000).max(5000), deltaY: z.number().min(-5000).max(5000) }),
  z.object({ type: z.literal('key'), action: z.enum(['down', 'up', 'press']), key: z.string().min(1).max(80) }),
  z.object({ type: z.literal('text'), text: z.string().max(32_768) }),
  z.object({ type: z.literal('touch'), action: z.enum(['touchStart', 'touchMove', 'touchEnd']), points: z.array(point).max(4) }),
  z.object({
    type: z.literal('select'), selectId: z.string().max(80),
    indices: z.array(z.number().int().min(0).max(10_000)).max(200),
  }),
]);

export const previewInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('frames'), viewerId: z.uuid(), enabled: z.boolean(), revision: z.number().int().positive() }),
  z.object({ action: z.literal('take'), viewerId: z.uuid() }),
  z.object({ action: z.literal('release'), viewerId: z.uuid() }),
  z.object({ action: z.literal('input'), viewerId: z.uuid(), events: z.array(input).min(1).max(32) }),
]);

type Viewer = { owner: string; previewId: string; sink?: PreviewStreamSink; frameRevision: number };
const state = globalThis as typeof globalThis & { __eterxPreviewViewers?: Map<string, Viewer> };
const viewers = state.__eterxPreviewViewers ??= new Map();

export function addPreviewViewer(owner: string, previewId: string, sink?: PreviewStreamSink): string {
  const id = randomUUID();
  viewers.set(id, { owner, previewId, sink, frameRevision: 0 });
  return id;
}

export function requirePreviewViewer(viewerId: string, owner: string, previewId: string) {
  const viewer = viewers.get(viewerId);
  if (viewer?.owner !== owner || viewer.previewId !== previewId) {
    throw new PreviewOwnershipError('Reconnect the live preview to take control.');
  }
}

export function closePreviewViewer(viewerId: string): void {
  const viewer = viewers.get(viewerId);
  if (!viewer) return;
  viewers.delete(viewerId);
  releasePreviewViewer(viewer.previewId, viewerId);
}

function releasePreviewViewer(previewId: string, viewerId: string) {
  const manager = getPreviewManager();
  const browser = getServerBrowserService();
  const next = manager.control.releaseHuman(previewId, viewerId);
  if (!next) return;
  const tab = browser.getTab(previewId);
  if (tab) void tab.runCommand(() => tab.releaseHumanInput()).catch(() => {});
  browser.invalidateReferences(previewId);
  manager.setControl(previewId, next);
}

export async function sendPreviewInput(previewId: string, owner: string, body: z.infer<typeof previewInputSchema>) {
  const manager = getPreviewManager();
  const browser = getServerBrowserService();
  const { viewerId } = body;
  requirePreviewViewer(viewerId, owner, previewId);
  if (body.action === 'frames') {
    const viewer = viewers.get(viewerId)!;
    if (viewer.sink && body.revision > viewer.frameRevision) {
      viewer.frameRevision = body.revision;
      await browser.setSinkFrames(previewId, viewer.sink, body.enabled);
    }
    return {};
  }
  if (body.action === 'take') {
    const previous = manager.control.get(previewId);
    const next = manager.control.takeHumanControl(previewId, viewerId);
    if (next !== previous) browser.invalidateReferences(previewId);
    manager.setControl(previewId, next);
    return { control: next };
  }
  if (body.action === 'release') {
    releasePreviewViewer(previewId, viewerId);
    return { control: manager.control.get(previewId) };
  }
  const generation = manager.control.get(previewId).generation;
  manager.control.assertViewer(previewId, viewerId, generation);
  const tab = await browser.getReadyTab(previewId);
  await tab.runCommand(async () => {
    for (const event of body.events) {
      manager.control.assertViewer(previewId, viewerId, generation);
      if (event.type === 'mouse') await tab.dispatchHumanMouse(event);
      else if (event.type === 'wheel') await tab.dispatchHumanWheel(event.deltaX, event.deltaY, event.x, event.y);
      else if (event.type === 'key') await tab.dispatchHumanKey(event);
      else if (event.type === 'text') await tab.dispatchHumanText(event.text);
      else if (event.type === 'touch') await tab.dispatchHumanTouch(event);
      else await tab.chooseSelectOption(event.selectId, event.indices);
    }
  });
  return {};
}
