import type { NextRequest } from 'next/server';
import { getPreviewManager } from '../../../../lib/preview/manager';
import { previewChatAccess, previewRequestOwner } from '../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const access = previewRequestOwner(req);
  if (access.error) return access.error;
  const chatId = req.nextUrl.searchParams.get('chatId') || '';
  const rejected = previewChatAccess(access.owner, chatId);
  if (rejected) return rejected;

  const manager = getPreviewManager();
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode('data: ' + JSON.stringify(data) + '\n\n'));
        } catch {
          cleanup();
        }
      };
      const unsubscribe = manager.subscribe(event => {
        if (closed || event.type === 'snapshot') return;
        if (('session' in event ? event.session.chatId : event.chatId) === chatId) {
          if ((controller.desiredSize ?? 0) > -32) send(event);
          else cleanup();
        }
      });
      const heartbeat = setInterval(() => {
        if (closed) return;
        if ((controller.desiredSize ?? 0) > 0) {
          try { controller.enqueue(encoder.encode(': ping\n\n')); }
          catch { cleanup(); }
        }
      }, 15_000);
      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        req.signal.removeEventListener('abort', cleanup);
        try { controller.close(); } catch {}
      };
      send({ type: 'snapshot', revision: manager.getRevision(), sessions: manager.listSessions(chatId) });
      req.signal.addEventListener('abort', cleanup, { once: true });
      if (req.signal.aborted) cleanup();
    },
    cancel() { cleanup(); },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no',
    },
  });
}
