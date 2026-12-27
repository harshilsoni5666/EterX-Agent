import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getPortDiscoveryService } from '../../../../lib/preview/port-scanner';
import { jsonError } from '../../agent/_shared';
import { previewApiError, previewChatAccess, previewRequestOwner } from '../_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const access = previewRequestOwner(req);
  if (access.error) return access.error;
  const chatId = req.nextUrl.searchParams.get('chatId') || '';
  const rejected = previewChatAccess(access.owner, chatId);
  if (rejected) return rejected;

  const service = getPortDiscoveryService();
  if (req.nextUrl.searchParams.get('stream') !== '1') {
    try {
      await service.scanOnce();
      return Response.json({ ok: true, servers: service.getServers(chatId) });
    } catch (error) {
      return previewApiError(error);
    }
  }

  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let previous = '';
      const send = () => {
        if (closed || (controller.desiredSize ?? 0) <= 0) return;
        const servers = service.getServers(chatId).map(({ lastSeenAt, ...server }) => server);
        const next = JSON.stringify({ servers });
        if (next === previous) return;
        previous = next;
        try {
          controller.enqueue(encoder.encode('data: ' + next + '\n\n'));
        } catch {
          cleanup();
        }
      };
      const unsubscribe = service.subscribe(send);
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
      req.signal.addEventListener('abort', cleanup, { once: true });
      if (req.signal.aborted) cleanup();
      else send();
    },
    cancel() { cleanup(); },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' },
  });
}

const stop = z.object({
  action: z.literal('stop'), chatId: z.string(), host: z.enum(['localhost', '127.0.0.1', '[::1]']),
  pid: z.number().int().positive(), port: z.number().int().min(1024).max(65535),
});

export async function POST(req: NextRequest) {
  const access = previewRequestOwner(req);
  if (access.error) return access.error;
  const body = stop.safeParse(await req.json().catch(() => null));
  if (!body.success) return jsonError('Invalid local server selection.', 400);
  const rejected = previewChatAccess(access.owner, body.data.chatId);
  if (rejected) return rejected;

  try {
    await getPortDiscoveryService().stopServer(body.data.chatId, body.data);
    return Response.json({ ok: true });
  } catch (error) {
    return previewApiError(error);
  }
}
