/**
 * ═══════════════════════════════════════════════════════════════
 * /api/monitor/live — High-performance Live Stream SSE Endpoint
 * ═══════════════════════════════════════════════════════════════
 * Streams real-time JPEG frames of the desktop/browser/any app.
 * Also accepts control commands: start, stop, config, takeover
 * ═══════════════════════════════════════════════════════════════
 */

import { NextRequest } from 'next/server';
import { monitorEmitter, monitorFrameKey } from '../../../../lib/agent/monitor/emitter';
import { monitorEventStream } from '../../../../lib/agent/monitor/event-stream';
import { rejectCrossOrigin } from '../../agent/_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;

  const url = new URL(req.url);
  const chatId = url.searchParams.get('chatId') || undefined;
  const onlyFrames = url.searchParams.get('frames') === '1';

  const stream = monitorEventStream(req.signal, chatId, {
    connected: { type: 'connected', ts: Date.now(), stats: monitorEmitter.getStats() },
    includeVisual: true,
    replayLimit: onlyFrames ? 5 : 80,
    project: event => !onlyFrames || event.type === 'heartbeat' || monitorFrameKey(event) ? event : undefined,
    heartbeat: {
      interval: 8000,
      data: () => ({ type: 'ping', ts: Date.now(), stats: monitorEmitter.getStats() }),
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-store, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

// ─── POST: control commands ───────────────────────────────────────────────────

export async function POST(req: NextRequest) {
  try {
    const originError = rejectCrossOrigin(req);
    if (originError) return originError;

    const body = await req.json();
    const { action, chatId } = body;

    switch (action) {
      case 'start_stream': {
        const { isUnsafeHostControlEnabled } = await import('../../../../lib/agent/computer/computer-session');
        if (!isUnsafeHostControlEnabled()) {
          const { listManagedWindows } = await import('../../../../lib/agent/computer/managed-computer');
          const windows = await listManagedWindows(chatId || '');
          if (windows.length === 0) {
            return Response.json({
              ok: false,
              action: 'stream_not_ready',
              error: 'EterX Computer has no active app yet. Start a browser, desktop app, or connected app first.',
            }, { status: 409 });
          }
        }

        const { startLiveStream } = await import('../../../../lib/agent/computer/live-stream');
        await startLiveStream({
          fps: body.fps || 8,
          quality: body.quality || 80,
          maxWidth: body.maxWidth || 1280,
          chatId: chatId || '',
        });
        return Response.json({ ok: true, action: 'stream_started' });
      }

      case 'stop_stream': {
        const { stopLiveStream } = await import('../../../../lib/agent/computer/live-stream');
        stopLiveStream();
        return Response.json({ ok: true, action: 'stream_stopped' });
      }

      case 'user_takeover': {
        monitorEmitter.userTakeover(chatId);
        return Response.json({ ok: true, action: 'user_takeover', userInControl: true });
      }

      case 'agent_takeover': {
        monitorEmitter.agentTakeover(chatId);
        return Response.json({ ok: true, action: 'agent_takeover', userInControl: false });
      }

      case 'list_apps': {
        const { listApps } = await import('../../../../lib/agent/computer/app-connector');
        const apps = await listApps();
        return Response.json({ ok: true, apps });
      }

      case 'focus_app': {
        const { focusApp } = await import('../../../../lib/agent/computer/app-connector');
        const ok = await focusApp(body.app || '', chatId);
        return Response.json({ ok, action: 'focus_app', app: body.app });
      }

      case 'capture_frame': {
        const { captureFrameForVision } = await import('../../../../lib/agent/computer/live-stream');
        const frame = await captureFrameForVision(body.quality || 80, body.maxWidth || 1280, chatId || '');
        return Response.json({ ok: !!frame, frame: frame || null, ts: Date.now() });
      }

      case 'get_stats': {
        const { getLiveStreamStats, isLiveStreaming } = await import('../../../../lib/agent/computer/live-stream');
        return Response.json({
          ok: true,
          streaming: isLiveStreaming(),
          streamStats: getLiveStreamStats(),
          monitorStats: monitorEmitter.getStats(),
        });
      }

      default:
        return Response.json({ ok: false, error: `Unknown action: ${action}` }, { status: 400 });
    }
  } catch (e: any) {
    return Response.json({ ok: false, error: e.message }, { status: 500 });
  }
}
