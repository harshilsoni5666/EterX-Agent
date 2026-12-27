import { NextRequest } from 'next/server';
import { z } from 'zod';
import { rejectCrossOrigin, jsonError } from '../../agent/_shared';
import { getComputerControl } from '../../../../lib/agent/builtin-agent-tool-policy';
import { runComputerTask } from '../../../../lib/agent/computer/computer-task';
import type { ComputerTaskEvent } from '../../../../lib/computer-control';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const owner = globalThis as typeof globalThis & { __eterxDirectTask?: { id: string; controller: AbortController } };
const input = z.object({ id: z.uuid(), goal: z.string().trim().min(1).max(2000), selection: z.string().min(1).max(1024) }).strict();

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
  if (owner.__eterxDirectTask) return jsonError('Another Computer Use task is running.', 409);
  const controller = new AbortController();
  const { id, goal, selection } = task.data;
  owner.__eterxDirectTask = { id, controller };
  const signal = AbortSignal.any([controller.signal, request.signal]);
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(sink) {
      const emit = (event: ComputerTaskEvent) => {
        if (signal.aborted) return;
        try { sink.enqueue(encoder.encode(JSON.stringify(event) + '\n')); }
        catch { /* Stream closed by client. */ }
      };
      void runComputerTask({ source: 'standalone', goal, selection, signal, onEvent: emit })
        .then(({ success, message, steps, frames }) => emit({ type: 'result', success, message, steps, frames }))
        .catch(() => emit({ type: 'result', success: false, message: 'Desktop task interrupted.', steps: 0, frames: 0 }))
        .finally(() => {
          if (owner.__eterxDirectTask?.id === id) delete owner.__eterxDirectTask;
          try { sink.close(); } catch { /* Reader was cancelled. */ }
        });
    },
    cancel() { controller.abort(new Error('Computer Use closed.')); },
  });
  return new Response(stream, { headers: {
    'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no',
  } });
}
