/**
 * ═══════════════════════════════════════════════════════════════
 * EterX live browser stream.
 * Streams current browser frames and activity events over SSE without
 * replaying stale screenshots from previous sessions.
 * ═══════════════════════════════════════════════════════════════
 */

import { NextRequest } from 'next/server';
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
    connected: { type: 'connected', ts: Date.now() },
    replay: false,
    includeVisual: true,
    heartbeat: { interval: 10000, data: () => ({ type: 'heartbeat', ts: Date.now() }) },
    project(ev) {
      const ts = ev.ts;
      if (ev.type === 'browser_screenshot' && ev.screenshot) {
        return { type: 'screenshot', ts, base64: ev.screenshot, url: ev.url, chatId: ev.chatId };
      }
      if (ev.type === 'browser_nav') return { type: 'nav', ts, url: ev.url, chatId: ev.chatId };
      if (ev.type === 'tool_start' || ev.type === 'tool_end') {
        return { type: 'activity', ts, tool: ev.tool, eventType: ev.type, durationMs: ev.durationMs };
      }
      if (ev.type === 'thought' || ev.type === 'task_start' || ev.type === 'task_done' || ev.type === 'milestone') {
        return { type: 'step', ts, text: ev.text, stepType: ev.type };
      }
      if (ev.type === 'terminal_cmd') return { type: 'terminal', ts, cmd: ev.cmd };
      if (ev.type === 'file_write' || ev.type === 'file_read') {
        return { type: 'file', ts, path: ev.filePath, action: ev.type };
      }
      return undefined;
    },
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

// Polling intentionally does not return cached frames; use the live SSE stream.
export async function POST(req: NextRequest) {
  try {
    const originError = rejectCrossOrigin(req);
    if (originError) return originError;

    return Response.json({
      screenshot: null,
      liveOnly: true,
      message: 'Browser frames are available only from the live SSE stream.',
      ts: Date.now(),
    });
  } catch (e: any) {
    return Response.json({ error: e.message }, { status: 500 });
  }
}
