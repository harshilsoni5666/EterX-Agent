import type { NextRequest } from 'next/server';
import { getPreviewManager } from '../../../../lib/preview/manager';
import { getServerBrowserService, type PreviewStreamSink } from '../../../../lib/preview/server-browser';
import { previewStreamPacket } from '../../../../lib/preview/stream-packets';
import { addPreviewViewer, closePreviewViewer, previewInputSchema, sendPreviewInput } from '../../../../lib/preview/stream-viewers';
import { browserSessionFor, previewApiError, previewRequestOwner } from '../_shared';
import { jsonError } from '../../agent/_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const access = previewRequestOwner(req);
  if (access.error) return access.error;
  const id = req.nextUrl.searchParams.get('previewId') || '';
  const target = browserSessionFor(access.owner, id);
  if (target.error) return target.error;

  const browser = getServerBrowserService();
  try {
    const tab = await browser.getReadyTab(id);
    if (req.signal.aborted) return new Response(null, { status: 204 });
    const encoder = new TextEncoder();
    let cleanup = () => {};
    // Retain one frame while the reader is busy. A static page may never send a second one.
    let pendingFrame: Buffer | undefined;
    const flushFrame = (controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (!pendingFrame || (controller.desiredSize ?? 0) <= 0) return;
      controller.enqueue(previewStreamPacket('frame', pendingFrame));
      pendingFrame = undefined;
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let active = true;
        const sendEvent = (event: Record<string, unknown>) => {
          if (!active) return;
          controller.enqueue(previewStreamPacket('json', encoder.encode(JSON.stringify(event))));
          if (event.type === 'closed') cleanup();
        };
        const sink: PreviewStreamSink = {
          framesEnabled: req.nextUrl.searchParams.get('frames') !== '0',
          sendEvent,
          sendFrame(jpeg) {
            if (!active) return;
            pendingFrame = jpeg;
            flushFrame(controller);
          },
        };
        const viewerId = addPreviewViewer(access.owner, id, sink);
        const unsubscribe = getPreviewManager().subscribe(event => {
          if (event.type === 'control' && event.sessionId === id) sendEvent({ type: 'control', control: event.control });
        });
        const heartbeat = setInterval(() => {
          if ((controller.desiredSize ?? 0) > 0) sendEvent({ type: 'ping' });
        }, 15_000);
        cleanup = () => {
          if (!active) return;
          active = false;
          pendingFrame = undefined;
          clearInterval(heartbeat);
          unsubscribe();
          req.signal.removeEventListener('abort', cleanup);
          closePreviewViewer(viewerId);
          void browser.detachSink(id, sink);
          try { controller.close(); } catch {}
        };
        req.signal.addEventListener('abort', cleanup, { once: true });
        if (req.signal.aborted) { cleanup(); return; }
        sendEvent({ type: 'ready', viewerId, session: getPreviewManager().getSession(id) ?? target.session });
        const chooser = tab.pendingChooser();
        if (chooser) sendEvent({ type: 'fileChooser', ...chooser });
        void browser.attachSink(id, sink).then(() => {
          if (!active) return browser.detachSink(id, sink);
        }).catch(() => {
          sendEvent({ type: 'error', message: 'The browser stream could not start.' });
          cleanup();
        });
      },
      pull: flushFrame,
      cancel() { cleanup(); },
    }, { highWaterMark: 1 });
    return new Response(stream, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      },
    });
  } catch (error) {
    return previewApiError(error);
  }
}

export async function POST(req: NextRequest) {
  const access = previewRequestOwner(req);
  if (access.error) return access.error;
  const id = req.nextUrl.searchParams.get('previewId') || '';
  const target = browserSessionFor(access.owner, id);
  if (target.error) return target.error;
  const body = previewInputSchema.safeParse(await req.json().catch(() => null));
  if (!body.success) return jsonError('Invalid preview control input.', 400);
  try {
    return Response.json({ ok: true, ...await sendPreviewInput(id, access.owner, body.data) });
  } catch (error) {
    return previewApiError(error);
  }
}
