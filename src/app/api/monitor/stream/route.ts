/**
 * ETERX MONITOR — Server-Sent Events (SSE) Stream
 * Real-time agent event feed for the Monitor Panel UI.
 */

import { NextRequest } from 'next/server';
import { monitorEmitter } from '../../../../lib/agent/monitor/emitter';
import { monitorEventStream } from '../../../../lib/agent/monitor/event-stream';
import { rejectCrossOrigin } from '../../agent/_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;

  const url = new URL(req.url);
  const chatId = url.searchParams.get('chatId') || undefined;
  const stream = monitorEventStream(req.signal, chatId, {
    connected: { type: 'connected', ts: Date.now(), version: '2.0' },
    includeGlobal: true,
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

export async function POST(req: NextRequest) {
  try {
    const originError = rejectCrossOrigin(req);
    if (originError) return originError;

    const body = await req.json().catch(() => ({}));
    const limit = Math.min(Number(body.limit) || 100, 500);
    const chatId = typeof body.chatId === 'string' && body.chatId.trim() ? body.chatId.trim() : '';
    const events = chatId
      ? monitorEmitter.getRecentForChat(chatId, limit, { includeGlobal: true })
      : monitorEmitter.getRecent(limit);
    return Response.json({ events, ts: Date.now() });
  } catch (e: any) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}
