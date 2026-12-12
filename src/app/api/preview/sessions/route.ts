import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { PREVIEW_VIEWPORT_PRESETS, normalizePreviewUrl } from '../../../../lib/preview/contracts';
import { getPreviewManager } from '../../../../lib/preview/manager';
import { getServerBrowserService } from '../../../../lib/preview/server-browser';
import { jsonError } from '../../agent/_shared';
import {
  browserSessionFor, previewApiError, previewChatAccess, previewRequestOwner, runPreviewUserCommand,
} from '../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const tab = z.object({ previewId: z.string().min(1).max(160), viewerId: z.uuid().optional() });
const colorScheme = z.enum(['system', 'light', 'dark']);
const preset = z.enum(['desktop', 'laptop', 'tablet', 'mobile']);
const url = z.string().min(1).max(8192);
const open = tab.partial().extend({
  action: z.literal('open'), chatId: z.string(), url: url.optional(), profileName: z.string().trim().min(1).max(64).optional(),
  viewportPreset: preset.optional(), colorScheme: colorScheme.optional(), zoom: z.number().min(0.25).max(2.5).optional(), incognito: z.boolean().optional(),
});
const desktop = tab.extend({
  action: z.literal('registerDesktopSession'), chatId: z.string(), url, title: z.string().max(256), faviconUrl: url.optional(),
});
const point = z.object({ x: z.number().min(0).max(2560), y: z.number().min(0).max(1600) });
const actionSchema = z.discriminatedUnion('action', [
  open, desktop,
  z.object({ action: z.literal('transferDraft'), fromChatId: z.string().startsWith('terminal-draft-'), chatId: z.string() }),
  tab.extend({ action: z.literal('close') }),
  tab.extend({ action: z.literal('navigate'), url }),
  tab.extend({ action: z.literal('goBack') }),
  tab.extend({ action: z.literal('goForward') }),
  tab.extend({ action: z.literal('stop') }),
  tab.extend({ action: z.literal('reload'), hard: z.boolean().optional() }),
  tab.extend({ action: z.literal('resize'), preset: preset.optional(),
    width: z.number().int().min(320).max(2560).optional(), height: z.number().int().min(240).max(1600).optional(),
    deviceScaleFactor: z.number().min(1).max(3).optional(), mobile: z.boolean().optional() }),
  tab.extend({ action: z.literal('setZoom'), zoom: z.number().min(0.25).max(2.5) }),
  tab.extend({ action: z.literal('setColorScheme'), colorScheme }),
  tab.extend({ action: z.literal('clearSiteData'), origin: url }),
  tab.extend({ action: z.literal('find'), text: z.string().min(1).max(500) }),
  tab.extend({ action: z.literal('capture'), clip: z.object({
    x: z.number().min(0).max(2560), y: z.number().min(0).max(2560), width: z.number().min(1).max(2560), height: z.number().min(1).max(1600),
  }).optional() }),
  tab.extend({ action: z.literal('annotate'), start: point, end: point }),
  tab.extend({ action: z.literal('clipboard'), cut: z.boolean() }),
  tab.extend({ action: z.literal('recordingStart') }),
  tab.extend({ action: z.literal('recordingStop') }),
  tab.extend({ action: z.literal('dialog'), accept: z.boolean(), promptText: z.string().max(2000).optional() }),
]);

export async function GET(req: NextRequest) {
  const access = previewRequestOwner(req);
  if (access.error) return access.error;
  const chatId = req.nextUrl.searchParams.get('chatId') || '';
  const rejected = previewChatAccess(access.owner, chatId);
  if (rejected) return rejected;
  const manager = getPreviewManager();
  return NextResponse.json({ ok: true, revision: manager.getRevision(), sessions: manager.listSessions(chatId) });
}

export async function POST(req: NextRequest) {
  const access = previewRequestOwner(req);
  if (access.error) return access.error;
  const parsed = actionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError('Invalid browser preview request.', 400);

  const body = parsed.data;
  const manager = getPreviewManager();
  const browser = getServerBrowserService();
  try {
    if (body.action === 'transferDraft') {
      const rejected = previewChatAccess(access.owner, body.fromChatId) ?? previewChatAccess(access.owner, body.chatId);
      if (rejected) return rejected;
      if (body.fromChatId !== body.chatId) manager.transferDraft(body.fromChatId, body.chatId);
      return NextResponse.json({ ok: true });
    }
    if (body.action === 'open' || body.action === 'registerDesktopSession') {
      const rejected = previewChatAccess(access.owner, body.chatId);
      if (rejected) return rejected;
      if (body.action === 'registerDesktopSession') {
        const existing = manager.getSession(body.previewId);
        if (existing && (existing.chatId !== body.chatId || existing.runtime !== 'desktop')) {
          return jsonError('Browser preview tab not found.', 404);
        }
        const url = normalizePreviewUrl(body.url);
        const session = manager.createOrGetSession({
          id: body.previewId, chatId: body.chatId, runtime: 'desktop', url, title: body.title, reveal: false,
        });
        return NextResponse.json({ ok: true, session: manager.updateSession(session.id, {
          url, title: body.title, faviconUrl: body.faviconUrl, navStatus: 'ready',
        }) });
      }
      const { session } = await browser.openOrEnsureTab({
        chatId: body.chatId,
        previewId: body.previewId,
        url: body.url,
        viewport: body.viewportPreset ? { ...PREVIEW_VIEWPORT_PRESETS[body.viewportPreset], preset: body.viewportPreset } : undefined,
        colorScheme: body.colorScheme, zoom: body.zoom,
        profileName: body.profileName,
        incognito: body.incognito,
        reveal: false,
      });
      return NextResponse.json({ ok: true, session });
    }

    const id = body.previewId;
    const target = browserSessionFor(access.owner, id);
    if (target.error) return target.error;
    if (body.action === 'close') {
      await browser.closeTab(id);
      return NextResponse.json({ ok: true });
    }
    if (target.session.runtime !== 'server') return jsonError('Open this tab in the desktop browser.', 409);
    if (body.action === 'capture') {
      const tab = await browser.getReadyTab(id);
      const png = await tab.capturePngSnapshot(body.clip);
      return NextResponse.json({ ok: true, dataUrl: 'data:image/png;base64,' + png.toString('base64') });
    }
    if (body.action === 'annotate') {
      const tab = await browser.getReadyTab(id);
      return NextResponse.json({ ok: true, ...await tab.annotate(body.start, body.end) });
    }
    if (body.action === 'dialog' || body.action === 'stop') {
      const tab = await browser.getReadyTab(id);
      const control = manager.control.get(id);
      if (control.owner === 'human') manager.control.assertViewer(id, body.viewerId || '');
      if (body.action === 'dialog') {
        return NextResponse.json({ ok: true, ...await tab.respondToDialog(body.accept, body.promptText) });
      }
      if (control.owner === 'agent') return jsonError('Take control before stopping the browser.', 409);
      await tab.stopNavigation();
      return NextResponse.json({ ok: true });
    }

    return await runPreviewUserCommand(id, body.viewerId, async tab => {
      const session = manager.getSession(id)!;
      switch (body.action) {
        case 'navigate': await tab.navigate(normalizePreviewUrl(body.url)); break;
        case 'goBack': await tab.goBack(); break;
        case 'goForward': await tab.goForward(); break;
        case 'reload': await tab.reload(body.hard); break;
        case 'resize': {
          const viewport = body.preset
            ? { ...PREVIEW_VIEWPORT_PRESETS[body.preset], preset: body.preset }
            : {
              width: body.width ?? session.viewport.width, height: body.height ?? session.viewport.height,
              deviceScaleFactor: body.deviceScaleFactor ?? session.viewport.deviceScaleFactor,
              mobile: body.mobile ?? session.viewport.mobile, preset: 'custom' as const,
            };
          await tab.setViewport(viewport);
          manager.updateSession(id, { viewport }, 'resized');
          break;
        }
        case 'setZoom':
          await tab.setZoom(body.zoom);
          manager.updateSession(id, { zoom: body.zoom });
          break;
        case 'setColorScheme':
          await tab.setColorScheme(body.colorScheme);
          manager.updateSession(id, { colorScheme: body.colorScheme });
          break;
        case 'clipboard': return NextResponse.json({ ok: true, text: await tab.copySelection(body.cut) });
        case 'clearSiteData': await tab.clearSiteData(body.origin); break;
        case 'find': return NextResponse.json({ ok: true, found: await tab.findText(body.text) });
        case 'recordingStart': {
          const recording = await tab.startRecording();
          manager.updateSession(id, { recording: true });
          return NextResponse.json({ ok: true, ...recording });
        }
        case 'recordingStop': {
          try {
            const recording = await tab.stopRecording();
            return NextResponse.json({ ok: true, recording });
          } finally {
            manager.updateSession(id, { recording: false });
          }
        }
      }
      return NextResponse.json({ ok: true, session: manager.getSession(id) });
    });
  } catch (error) {
    return previewApiError(error);
  }
}
