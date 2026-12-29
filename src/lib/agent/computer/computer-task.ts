import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ZodError } from 'zod';
import { createLiveCatalogRequest } from '../../live/catalog-request';
import { listGeminiLiveModels, listOpenAIRealtimeModels } from '../../live/realtime-catalog';
import { asksForDesktopGuidance, parseDesktopModel, preferredDesktopModel, type ComputerTaskEvent, type DesktopModel } from '../../computer-control';
import { canDelegateDesktop, getComputerControl } from '../builtin-agent-tool-policy';
import { enforceToolCapability } from '../tools/security/tool_policy';
import { monitorEmitter } from '../monitor/emitter';
import { saveLiveReceipt } from '../../usage/ledger';
import { beginDesktopActivity, type ComputerFrame, type DesktopActivity } from './desktop-activity';
import { reserveDesktopHandoff } from './desktop-session';
import { desktopStepGuard } from './desktop-step';
import { driveLiveDesktop, type DesktopRuntime } from './live-desktop';
import type { DesktopConversation } from './desktop-conversation';

type Request = {
  goal: string;
  signal?: AbortSignal;
  onEvent?: (event: ComputerTaskEvent) => void;
} & ({ source: 'standalone'; selection: string; session?: DesktopConversation } | { source: 'agent'; context: any; returnImage?: boolean });

async function prepareModel(selection: DesktopModel, signal: AbortSignal, usage: (value: object) => void, guide = false, instructions?: string) {
  if ('entry' in selection) {
    const { prepareConfiguredDesktop } = await import('./configured-desktop');
    return prepareConfiguredDesktop(selection.entry, selection.kind === 'text', signal, guide, instructions);
  }
  const realtime = selection.kind === 'realtime';
  const label = realtime ? 'OpenAI Realtime' : 'Gemini Live';
  const client = createLiveCatalogRequest(realtime ? 'openai-realtime' : 'agent-live-convo', undefined, signal, selection.id);
  if (!client.hasKey) throw Error('Connect ' + label + ' in Live settings or choose another desktop model in Computer.');
  const ids = realtime ? (await listOpenAIRealtimeModels(client)).map(item => item.id)
    : (await listGeminiLiveModels(client)).map(item => item.id);
  const model = selection.id === 'auto' ? preferredDesktopModel(ids) : selection.id;
  if (!model || !ids.includes(model)) throw Error('The selected ' + label + ' model is unavailable. Check Settings → Computer.');
  return {
    model, delivery: selection.kind,
    drive: async (runtime: DesktopRuntime) => realtime
      ? (await import('./realtime-desktop')).driveRealtimeDesktop(runtime, model, client.selectedKey, value => usage(value))
      : driveLiveDesktop(runtime, model, client.selectedKey, usage),
  };
}

export async function runComputerTask(request: Request) {
  const standalone = request.source === 'standalone';
  const session = standalone ? request.session : undefined;
  const id = randomUUID();
  const configured = getComputerControl();
  const instructions = standalone ? configured.instructions : undefined;
  const selection = standalone ? request.selection : configured.liveModel;
  const selected = parseDesktopModel(selection);
  const shareResult = selected?.kind !== 'text' && !standalone && configured.mode === 'auto' && request.returnImage === true;
  const context = standalone ? { chatId: 'computer-' + id, runId: id } : request.context;
  const goal = request.goal?.trim() || '';
  const guide = Boolean(session?.guide || (!session?.voice && asksForDesktopGuidance(goal)));
  const checkAccess = () => {
    const current = getComputerControl();
    if (!session && current.review !== configured.review) throw Error('Desktop review settings changed. Start a new task.');
    if (standalone) {
      if (!current.standalone) throw Error('Enable Computer Use in Settings → General.');
      return;
    }
    if (!canDelegateDesktop() || current.mode !== configured.mode || current.liveModel !== selection ||
        context?.allowHostControl !== true || context?.computerUseEnabled === false) {
      throw Error('Allow computer actions and select Automatic or Dedicated model in Settings → Computer.');
    }
    if (context.allowNetwork === false || context.networkPolicy === 'deny') throw Error('This task does not allow a connection to the desktop model.');
    const decision = enforceToolCapability('computer', { action: 'live_task' }, context);
    if (!decision.allowed) throw Error(decision.reason);
  };
  const controller = new AbortController();
  // Duplex sessions have provider response and inactivity deadlines. Bound
  // each requested task independently of the time spent on earlier turns.
  const signal = AbortSignal.any([controller.signal, ...(!session?.voice ? [AbortSignal.timeout(240_000)] : []),
    ...[request.signal, context?.abortSignal, context?.signal, context?.runAbortSignal].filter(Boolean)]);
  let activity: DesktopActivity | undefined;
  let handoff: ReturnType<typeof reserveDesktopHandoff> | undefined;
  let lastImage: string | undefined;
  let steps = 0;
  let frames = 0;
  let model = '';
  let receipt: object | undefined;
  const videoReceipts: object[] = [];
  const realtimeReceipts: object[] = [];
  let success = false;
  let resolvingModel = false;
  const isRealtime = selected?.kind === 'realtime';
  const progress = (message: string) => request.onEvent?.({ type: 'progress', message, frames, steps });
  try {
    checkAccess();
    signal.throwIfAborted();
    if ((!goal && !session?.voice) || goal.length > 2000) throw Error('Describe one desktop task in 1 to 2,000 characters.');
    if (!selected) throw Error('Choose a valid Computer Use model.');
    if (session?.voice && selected.kind !== 'video' && selected.kind !== 'realtime') {
      throw Error('Select a live audio model to talk, or dictate a task for this model.');
    }
    if (!standalone) handoff = reserveDesktopHandoff(context, controller);
    progress('Checking the model connection…');
    resolvingModel = true;
    const connection = await prepareModel(selected, signal, usage => {
      if (isRealtime) realtimeReceipts.push(usage);
      else receipt = { ...receipt, ...usage };
    }, guide, instructions);
    resolvingModel = false;
    model = connection.model;
    // Retire cached coordinates only after resolving the selected connection.
    await handoff?.retireScreenshots();
    signal.throwIfAborted();
    checkAccess();
    progress('Starting Computer Use…');
    activity = await beginDesktopActivity({ ...context, abortSignal: signal }, {
      standalone, goal: goal || 'Listen for my spoken desktop instructions.', model,
      voice: session?.voice, guide, interactive: Boolean(session),
      controlId: session?.id, onControl: session ? packet => session.accept(packet) : undefined,
      live: connection.delivery === 'video', textOnly: connection.delivery === 'text',
      review: configured.review, shareResult, checkAccess,
    });
    const activeSignal = activity.signal || signal;
    const frame = activity.frame;
    if (!frame) throw Error('This EterX desktop version cannot provide live frames.');
    let guard = desktopStepGuard();
    let guardedRequest = session?.requestId;
    let turnStartedAt = Date.now();
    let previousPreview: string | undefined;
    let latestFrame: ComputerFrame | undefined;
    const observe = (value: ComputerFrame) => {
      activeSignal.throwIfAborted();
      checkAccess();
      frames++;
      latestFrame = value;
      if (!standalone && connection.delivery !== 'text' && (context.chatId || context.projectId) && previousPreview !== value.data) {
        monitorEmitter.desktopScreenshot(value.data, undefined, context.chatId || context.projectId);
        previousPreview = value.data;
      }
      return value;
    };
    let lastMessage = 'Observing the primary display';
    let nextGoal = goal;
    let previousGoal = goal;
    let resumed = false;
    let dispatching = false;
    let read: Promise<ComputerFrame> | undefined;
    for (;;) {
      const turn = new AbortController();
      const turnSignal = AbortSignal.any([activeSignal, turn.signal]);
      const stopInFlight = () => {
        if (dispatching) controller.abort(Error('Stopped during desktop input. Check its effect before continuing.'));
      };
      session?.bind(() => {
        stopInFlight();
        turn.abort(Error('Paused by the user.'));
      }, () => controller.abort(Object.assign(Error('Stopped by voice.'), { name: 'ToolCancelledError' })), previousGoal);
      const runtime: DesktopRuntime = {
        goal: nextGoal, signal: turnSignal, session, stopInFlight, instructions, guide,
        onImageSent: shareResult ? frame => { lastImage = frame.data; } : undefined,
        capture: async (afterTyping = false) => {
          turnSignal.throwIfAborted();
          read = frame(resumed || afterTyping ? { action: 'resume' } : undefined, undefined, session?.viewOnly);
          resumed = false;
          const current = observe(await read);
          turnSignal.throwIfAborted();
          if (frames === 1 || frames % 5 === 0) progress(lastMessage);
          return current;
        },
        step: async (raw, currentTurn) => {
          turnSignal.throwIfAborted();
          checkAccess();
          if (session?.voice && session.requestId !== guardedRequest) {
            guardedRequest = session.requestId;
            guard = desktopStepGuard();
            turnStartedAt = Date.now();
          }
          if (session?.voice && Date.now() - turnStartedAt > 240_000) {
            throw Error('This request reached its time limit. Check the screen before continuing.');
          }
          const step = guard(raw);
          if (step.action === 'done' || step.action === 'blocked') return step;
          await activity!.assertActive();
          turnSignal.throwIfAborted();
          if (currentTurn && !currentTurn()) return runtime.capture();
          if ((guide || session?.viewOnly) && !['inspect', 'point', 'wait', 'clear'].includes(step.action)) {
            return { action: 'blocked' as const, reason: 'I left the mouse and keyboard alone. Tell me the change you want me to make.' };
          }
          lastMessage = step.reason;
          steps++;
          progress(lastMessage);
          if (step.action === 'wait') {
            // Poll locally while loading. Only send the changed frame or the
            // last observation to the model, never a chain of identical turns.
            const before = latestFrame;
            const pauses = guide || session?.viewOnly ? [450, 900, 1500, 1800] : [170, 330, 650, 1100];
            let current = before;
            for (const ms of pauses) {
              await delay(ms, undefined, { signal: turnSignal });
              current = await runtime.capture();
              if (current.data !== before?.data || (currentTurn && !currentTurn())) return current;
            }
            return current ?? runtime.capture();
          }
          dispatching = !['inspect', 'point', 'clear'].includes(step.action);
          let current: ComputerFrame;
          try {
            read = frame(step, undefined, session?.viewOnly);
            current = observe(await read);
          } finally { dispatching = false; }
          turnSignal.throwIfAborted();
          if (!standalone) monitorEmitter.desktopAction(step.action, undefined, { provider: 'EterX Computer Use' }, context.chatId || context.projectId);
          return current;
        },
      };
      progress('Connecting to ' + model + '…');
      if (!session?.voice) session?.ready();
      let result;
      try {
        result = await connection.drive(runtime);
        turnSignal.throwIfAborted();
      } catch (error) {
        if (error instanceof Error && error.name === 'DesktopTakeover') session?.pause();
        if (!session || !turn.signal.aborted || activeSignal.aborted) throw error;
        // A native capture may still be completing after socket shutdown. Settle it
        // before allowing resume so an old frame cannot replace the new baseline.
        await read?.catch(error => { if (error.name !== 'DesktopTakeover') throw error; });
        activeSignal.throwIfAborted();
        progress('Paused. Sharing and microphone are off.');
        if (receipt) {
          videoReceipts.push(receipt);
          receipt = undefined;
        }
        const correction = await session.waitForResume(AbortSignal.any([activeSignal, AbortSignal.timeout(240_000)]));
        nextGoal = session.followUp(correction, previousGoal, steps);
        previousGoal = correction;
        checkAccess();
        resumed = true;
        lastMessage = 'Observing the current display';
        continue;
      }
      activeSignal.throwIfAborted();
      checkAccess();
      success = result.action === 'done';
      return { success, message: result.reason, model, steps, frames,
        ...(success && lastImage ? { vision: { inlineData: { data: lastImage, mimeType: 'image/jpeg' } } } : {}) };
    }
  } catch (error) {
    const message = error instanceof ZodError ? 'The model requested an invalid desktop action. Input stopped.'
      : error instanceof Error ? error.message.slice(0, 500) : 'The desktop task was interrupted.';
    let fallback = !standalone && resolvingModel && selected?.kind !== 'text' && configured.mode === 'auto' && !signal.aborted;
    if (fallback) {
      try { checkAccess(); } catch { fallback = false; }
    }
    const stopped = error instanceof Error && error.name === 'ToolCancelledError';
    return { success: false, message, model, steps, frames, ...(stopped ? { stopped: true } : {}), ...(fallback ? {
      next: 'No desktop session started. If authorized and you can read images, use computer or screen_agent to take a fresh screenshot and work directly.',
    } : {}) };
  } finally {
    session?.close();
    const cancelled = activity?.signal?.aborted || signal.aborted;
    await activity?.finish();
    handoff?.release();
    controller.abort();
    if (receipt) videoReceipts.push(receipt);
    for (const [index, videoReceipt] of videoReceipts.entries()) {
      try { saveLiveReceipt('gemini', model, index === 0 ? id : randomUUID(), Date.now(), videoReceipt, success ? 'succeeded' : cancelled ? 'cancelled' : 'failed'); }
      catch { console.warn('[computer-use] Could not store the live usage receipt.'); }
    }
    if (realtimeReceipts.length) {
      const outcome = success ? 'succeeded' : cancelled ? 'cancelled' : 'failed';
      for (const turnReceipt of realtimeReceipts) {
        try { saveLiveReceipt('openai', model, randomUUID(), Date.now(), turnReceipt, outcome); }
        catch { console.warn('[computer-use] Could not store a realtime usage receipt.'); }
      }
    }
  }
}
