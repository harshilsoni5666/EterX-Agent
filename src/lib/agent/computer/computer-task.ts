import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ZodError } from 'zod';
import { createLiveCatalogRequest } from '../../live/catalog-request';
import { listGeminiLiveModels, listOpenAIRealtimeModels } from '../../live/realtime-catalog';
import { parseDesktopModel, preferredDesktopModel, type ComputerTaskEvent, type DesktopModel } from '../../computer-control';
import { canDelegateDesktop, getComputerControl } from '../builtin-agent-tool-policy';
import { enforceToolCapability } from '../tools/security/tool_policy';
import { monitorEmitter } from '../monitor/emitter';
import { saveLiveReceipt } from '../../usage/ledger';
import { beginDesktopActivity, type ComputerFrame, type DesktopActivity } from './desktop-activity';
import { reserveDesktopHandoff } from './desktop-session';
import { desktopStepGuard } from './desktop-step';
import { driveLiveDesktop, type DesktopRuntime } from './live-desktop';

type Request = {
  goal: string;
  signal?: AbortSignal;
  onEvent?: (event: ComputerTaskEvent) => void;
} & ({ source: 'standalone'; selection: string } | { source: 'agent'; context: any; returnImage?: boolean });

async function prepareModel(selection: DesktopModel, signal: AbortSignal, usage: (value: object) => void) {
  if ('entry' in selection) {
    const { prepareConfiguredDesktop } = await import('./configured-desktop');
    return prepareConfiguredDesktop(selection.entry, selection.kind === 'text', signal);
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
  const id = randomUUID();
  const configured = getComputerControl();
  const selection = standalone ? request.selection : configured.liveModel;
  const selected = parseDesktopModel(selection);
  const shareResult = selected?.kind !== 'text' && !standalone && configured.mode === 'auto' && request.returnImage === true;
  const context = standalone ? { chatId: 'computer-' + id, runId: id } : request.context;
  const goal = request.goal?.trim();
  const checkAccess = () => {
    const current = getComputerControl();
    if (current.review !== configured.review) throw Error('Desktop review settings changed. Start a new task.');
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
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(240_000),
    ...[request.signal, context?.abortSignal, context?.signal, context?.runAbortSignal].filter(Boolean)]);
  let activity: DesktopActivity | undefined;
  let handoff: ReturnType<typeof reserveDesktopHandoff> | undefined;
  let lastImage: string | undefined;
  let steps = 0;
  let frames = 0;
  let model = '';
  let receipt: object | undefined;
  const realtimeReceipts: object[] = [];
  let success = false;
  let resolvingModel = false;
  const isRealtime = selected?.kind === 'realtime';
  const progress = (message: string) => request.onEvent?.({ type: 'progress', message, frames, steps });
  try {
    checkAccess();
    signal.throwIfAborted();
    if (!goal || goal.length > 2000) throw Error('Describe one desktop task in 1 to 2,000 characters.');
    if (!selected) throw Error('Choose a valid Computer Use model.');
    if (!standalone) handoff = reserveDesktopHandoff(context, controller);
    progress('Checking the model connection…');
    resolvingModel = true;
    const connection = await prepareModel(selected, signal, usage => {
      if (isRealtime) realtimeReceipts.push(usage);
      else receipt = { ...receipt, ...usage };
    });
    resolvingModel = false;
    model = connection.model;
    // Retire cached coordinates only after resolving the selected connection.
    await handoff?.retireScreenshots();
    signal.throwIfAborted();
    checkAccess();
    progress('Approve the task in the EterX desktop window.');
    activity = await beginDesktopActivity({ ...context, abortSignal: signal }, {
      standalone, goal, model, live: connection.delivery === 'video', textOnly: connection.delivery === 'text',
      review: configured.review, shareResult, checkAccess,
    });
    const activeSignal = activity.signal || signal;
    const frame = activity.frame;
    if (!frame) throw Error('This EterX desktop version cannot provide live frames.');
    const guard = desktopStepGuard();
    let previousPreview: string | undefined;
    const observe = (value: ComputerFrame) => {
      activeSignal.throwIfAborted();
      checkAccess();
      frames++;
      if (!standalone && connection.delivery !== 'text' && (context.chatId || context.projectId) && previousPreview !== value.data) {
        monitorEmitter.desktopScreenshot(value.data, undefined, context.chatId || context.projectId);
        previousPreview = value.data;
      }
      return value;
    };
    let lastMessage = 'Observing the primary display';
    const runtime: DesktopRuntime = {
      goal, signal: activeSignal,
      onImageSent: shareResult ? frame => { lastImage = frame.data; } : undefined,
      capture: async () => {
        const current = observe(await frame());
        progress(lastMessage);
        return current;
      },
      step: async raw => {
        activeSignal.throwIfAborted();
        checkAccess();
        const step = guard(raw);
        if (step.action === 'done' || step.action === 'blocked') return step;
        await activity!.assertActive();
        lastMessage = step.reason;
        steps++;
        progress(lastMessage);
        if (step.action === 'wait') await delay(700, undefined, { signal: activeSignal });
        const current = observe(await frame(step.action === 'wait' ? undefined : step));
        if (!standalone) monitorEmitter.desktopAction(step.action, undefined, { provider: 'EterX Computer Use' }, context.chatId || context.projectId);
        return current;
      },
    };
    progress('Connecting to ' + model + '…');
    const result = await connection.drive(runtime);
    activeSignal.throwIfAborted();
    checkAccess();
    success = result.action === 'done';
    return { success, message: result.reason, model, steps, frames,
      ...(success && lastImage ? { vision: { inlineData: { data: lastImage, mimeType: 'image/jpeg' } } } : {}) };
  } catch (error) {
    const message = error instanceof ZodError ? 'The model requested an invalid desktop action. Input stopped.'
      : error instanceof Error ? error.message.slice(0, 500) : 'The desktop task was interrupted.';
    let fallback = !standalone && resolvingModel && selected?.kind !== 'text' && configured.mode === 'auto' && !signal.aborted;
    if (fallback) {
      try { checkAccess(); } catch { fallback = false; }
    }
    return { success: false, message, model, steps, frames, ...(fallback ? {
      next: 'No desktop session started. If authorized and you can read images, use computer or screen_agent to take a fresh screenshot and work directly.',
    } : {}) };
  } finally {
    const cancelled = activity?.signal?.aborted || signal.aborted;
    await activity?.finish();
    handoff?.release();
    controller.abort();
    if (receipt) {
      try { saveLiveReceipt('gemini', model, id, Date.now(), receipt, success ? 'succeeded' : cancelled ? 'cancelled' : 'failed'); }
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
