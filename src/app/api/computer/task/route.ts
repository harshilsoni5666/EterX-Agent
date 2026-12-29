import { NextRequest } from 'next/server';
import { z } from 'zod';
import { rejectCrossOrigin, jsonError } from '../../agent/_shared';
import { getComputerControl } from '../../../../lib/agent/builtin-agent-tool-policy';
import { runComputerTask } from '../../../../lib/agent/computer/computer-task';
import { DesktopConversation } from '../../../../lib/agent/computer/desktop-conversation';
import { GEMINI_LIVE_VOICE_OPTIONS, OPENAI_REALTIME_VOICE_OPTIONS } from '../../../../lib/live/voice-catalog';
import { isRealtimeDesktopModel } from '../../../../lib/computer-control';
import type { ComputerTaskEvent, ComputerSessionEvent } from '../../../../lib/computer-control';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type DirectTask = { id: string; controller: AbortController; signal: AbortSignal; settled: Promise<void> };
const owner = globalThis as typeof globalThis & { __eterxDirectTask?: DirectTask };
const input = z.object({
  id: z.uuid(), goal: z.string().trim().max(2000), selection: z.string().min(1).max(1024),
  voice: z.boolean().default(false), guide: z.boolean().default(false), interactive: z.boolean().default(false),
  voiceName: z.string().max(80).optional(),
}).strict().refine(value => value.voice || value.goal.length > 0);

function reject(request: NextRequest) {
  return rejectCrossOrigin(request) || (!request.headers.get('origin')
    || !request.headers.get('content-type')?.startsWith('application/json')
    ? jsonError('Open Computer Use from EterX.', 403) : null);
}

export async function DELETE(request: NextRequest) {
  const error = reject(request);
  if (error) return error;
  const body = await request.json().catch(() => null);
  const current = owner.__eterxDirectTask;
  if (current && current.id === body?.id) current.controller.abort(new Error('Stopped by the user.'));
  return new Response(null, { status: 204 });
}

export async function POST(request: NextRequest) {
  const error = reject(request);
  if (error) return error;
  if (!getComputerControl().standalone) return jsonError('Turn on Computer Use in Settings → General.', 403);
  const task = input.safeParse(await request.json().catch(() => null));
  if (!task.success) return jsonError('Provide a desktop task and a model.');
  const prior = owner.__eterxDirectTask;
  if (prior?.signal?.aborted) {
    // A rapid Stop → Start may overlap native teardown. Never displace a
    // live owner, and re-read the lock in case another request won the race.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([prior.settled, new Promise<void>(resolve => { timer = setTimeout(resolve, 2500); })]);
    } finally { clearTimeout(timer); }
  }
  if (owner.__eterxDirectTask) return jsonError('Another Computer Use task is running.', 409);
  const controller = new AbortController();
  const { id, goal, selection, voice, guide, interactive } = task.data;
  const voices = isRealtimeDesktopModel(selection) ? OPENAI_REALTIME_VOICE_OPTIONS : GEMINI_LIVE_VOICE_OPTIONS;
  const voiceName = voice && task.data.voiceName !== 'auto' && voices.some(option => option.value === task.data.voiceName)
    ? task.data.voiceName : undefined;
  const signal = AbortSignal.any([controller.signal, request.signal]);
  let release!: () => void;
  const settled = new Promise<void>(resolve => { release = resolve; });
  const current: DirectTask = { id, controller, signal, settled };
  owner.__eterxDirectTask = current;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(sink) {
      const emit = (event: ComputerTaskEvent | ComputerSessionEvent) => {
        if (signal.aborted) return;
        try { sink.enqueue(encoder.encode(JSON.stringify(event) + '\n')); }
        catch { controller.abort(Error('Desktop controls disconnected.')); }
      };
      const session = interactive || voice || guide ? new DesktopConversation(id, voice, guide, emit, voiceName) : undefined;
      void runComputerTask({ source: 'standalone', goal, selection, signal, session, onEvent: emit })
        .then(result => emit({ type: 'result', success: result.success, message: result.message,
          steps: result.steps, frames: result.frames, stopped: 'stopped' in result && result.stopped === true }))
        .catch(() => emit({ type: 'result', success: false, message: 'Desktop task interrupted.', steps: 0, frames: 0 }))
        .finally(() => {
          session?.close();
          if (owner.__eterxDirectTask === current) delete owner.__eterxDirectTask;
          release();
          try { sink.close(); } catch { /* Reader was cancelled. */ }
        });
    },
    cancel() { controller.abort(new Error('Computer Use closed.')); },
  });
  return new Response(stream, { headers: {
    'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no',
  } });
}
