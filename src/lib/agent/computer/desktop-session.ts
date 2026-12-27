import { randomUUID } from 'crypto';
import { beginDesktopActivity, type DesktopActivity } from './desktop-activity';
import { captureCuaPreview, endCuaSession, executeCuaScreenAction, ensureCuaDriverDaemon, type CuaActionResult } from './cua-driver';
import { monitorEmitter } from '../monitor/emitter';
import { formatUnknownError } from '../error-format';
import { getComputerControl, isComputerUseDisabled, usesLiveComputer, usesNativeScreenshots } from '../builtin-agent-tool-policy';
import { NativeScreenshots, nativeScreenshotSchema } from './native-screenshots';

type DesktopSession = {
  key: string;
  chatId: string;
  runId: string;
  driverId: string;
  native?: NativeScreenshots;
  idleTimer?: NodeJS.Timeout;
  activity: DesktopActivity;
  controller: AbortController;
  signal: AbortSignal;
  closed: boolean;
  previewEnabled: boolean;
  previewInFlight: boolean;
  previewTimer?: NodeJS.Timeout;
  previewError?: string;
  frames: number;
  observed: boolean;
  close?: Promise<void>;
};

const shared = globalThis as typeof globalThis & {
  __eterxDesktopSessions?: Map<string, Promise<DesktopSession>>;
  __eterxClosedDesktopRuns?: Map<string, number>;
  __eterxDesktopStartups?: Map<string, AbortController>;
  __eterxDesktopHandoffs?: Map<string, AbortController>;
};
const sessions = shared.__eterxDesktopSessions ||= new Map();
const closedRuns = shared.__eterxClosedDesktopRuns ||= new Map();
const startups = shared.__eterxDesktopStartups ||= new Map();
const handoffs = shared.__eterxDesktopHandoffs ||= new Map();

function identity(context: any) {
  const chatId = String(context?.chatId || context?.projectId || 'desktop');
  const runId = String(context?.runId || context?.turnId || chatId);
  const ownerId = context?.subAgentId || (context?.isSubAgent ? context?.agentName : '') || 'main';
  return { chatId, runId, key: JSON.stringify([chatId, runId, ownerId]) };
}

async function closeSession(session: DesktopSession): Promise<void> {
  if (session.close) return session.close;
  session.closed = true;
  session.previewEnabled = false;
  if (session.previewTimer) clearTimeout(session.previewTimer);
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.controller.abort(new Error('Desktop session ended.'));
  // Stop the overlay and release the driver's connections independently.
  session.close = Promise.allSettled([
    session.activity.finish(),
    endCuaSession(session.driverId),
  ]).then(() => {});
  return session.close;
}

function startPreview(session: DesktopSession) {
  if (session.closed || !session.previewEnabled || session.previewTimer || session.previewInFlight) return;
  const tick = async () => {
    session.previewTimer = undefined;
    if (session.closed || !session.previewEnabled) { session.previewTimer = undefined; return; }
    session.previewInFlight = true;
    try {
      const frame = await captureCuaPreview(session.driverId, session.signal);
      if (!session.closed && session.previewEnabled && frame?.vision) {
        session.frames += 1;
        session.previewError = undefined;
        monitorEmitter.desktopScreenshot(frame.vision.inlineData.data, undefined, session.chatId);
      }
    } catch (error: any) {
      if (!session.closed && !session.signal.aborted) {
        const message = String(error?.message || error).slice(0, 400);
        if (session.previewError !== message) console.warn('[computer-use] Preview unavailable:', message);
        session.previewError = message;
      }
    } finally {
      session.previewInFlight = false;
      session.previewTimer = undefined;
      if (!session.closed && session.previewEnabled) startPreview(session);
    }
  };
  session.previewTimer = setTimeout(() => { void tick(); }, 1000);
  session.previewTimer.unref();
}

function assertRunOpen(key: string) {
  for (const [key, at] of closedRuns) if (Date.now() - at > 24 * 60 * 60_000) closedRuns.delete(key);
  if (closedRuns.has(key)) throw new Error('This task has ended its desktop session. Start a new task to use native control.');
  if (handoffs.has(key)) throw new Error('A delegated desktop task is already running. Wait for its result.');
}

/** Reserve this run before model selection. Stop and end-of-run cleanup must
 * reach a pending handoff even when no native session has opened yet. */
export function reserveDesktopHandoff(context: any, controller: AbortController) {
  const { key } = identity(context);
  assertRunOpen(key);
  handoffs.set(key, controller);
  return {
    retireScreenshots: () => finishScreenshotSession(key),
    release() { if (handoffs.get(key) === controller) handoffs.delete(key); },
  };
}

async function getSession(context: any): Promise<DesktopSession> {
  const owner = identity(context);
  assertRunOpen(owner.key);
  const current = sessions.get(owner.key);
  if (current) {
    const session = await current;
    if (!session.closed && Boolean(session.native) === usesNativeScreenshots()) return session;
    if (!session.closed) await closeSession(session);
    await session.close;
    if (sessions.get(owner.key) === current) sessions.delete(owner.key);
  }
  // Another caller may have opened a session while old cleanup was awaited.
  assertRunOpen(owner.key);
  const opening = sessions.get(owner.key);
  if (opening) return opening;
  const startup = new AbortController();
  startups.set(owner.key, startup);
  const requestSignal: AbortSignal | undefined = context?.abortSignal || context?.signal;
  const startupSignal = requestSignal ? AbortSignal.any([startup.signal, requestSignal]) : startup.signal;
  const pending = (async () => {
    const native = usesNativeScreenshots();
    const review = getComputerControl().review;
    const driver = native ? null : await ensureCuaDriverDaemon();
    startupSignal.throwIfAborted();
    if (closedRuns.has(owner.key)) throw new Error('The task ended before desktop control started.');
    if (driver && (!driver.installed || !driver.daemonRunning)) {
      const alternative = ['win32', 'darwin', 'linux'].includes(process.platform) ? ' Or choose EterX built-in under Screenshot control.' : '';
      throw new Error(driver.message + alternative);
    }
    const activity = await beginDesktopActivity({
      ...context,
      ...owner,
      // A tool request ending is not the end of the agent's desktop session.
      // Run cancellation and explicit cleanup own its lifetime instead.
      abortSignal: context?.runAbortSignal,
      signal: context?.runAbortSignal,
      isCancelled: context?.runIsCancelled,
    }, native ? {
      goal: 'Inspect and operate the primary display for this chat. Each action returns a fresh screenshot to the current model.',
      model: String(context?.selectedModelId || context?.modelId || 'The selected chat model'),
      live: false, standalone: false, review,
      checkAccess() {
        if (isComputerUseDisabled() || !usesNativeScreenshots() || getComputerControl().review !== review
            || (context?.agentId !== 'live' && usesLiveComputer())) {
          throw Error('Desktop access changed.');
        }
      },
    } : undefined, startupSignal);
    const controller = new AbortController();
    const session: DesktopSession = {
      ...owner, driverId: `${owner.chatId}:desktop:${randomUUID()}`, activity, controller,
      signal: activity.signal ? AbortSignal.any([controller.signal, activity.signal]) : controller.signal,
      native: native ? new NativeScreenshots() : undefined,
      closed: false, previewEnabled: !native, previewInFlight: false, frames: 0, observed: false,
    };
    activity.signal?.addEventListener('abort', () => { void closeSession(session); }, { once: true });
    if (activity.signal?.aborted) { await closeSession(session); activity.signal.throwIfAborted(); }
    if (startupSignal.aborted || closedRuns.has(owner.key)) { await closeSession(session); throw new Error('The task ended before desktop control started.'); }
    return session;
  })();
  sessions.set(owner.key, pending);
  try { return await pending; }
  catch (error) { if (sessions.get(owner.key) === pending) sessions.delete(owner.key); throw error; }
  finally { if (startups.get(owner.key) === startup) startups.delete(owner.key); }
}

async function finishScreenshotSession(key: string) {
  startups.get(key)?.abort();
  const pending = sessions.get(key);
  if (!pending) return;
  try { await closeSession(await pending); }
  catch { /* Startup already reported its error to the tool caller. */ }
  finally { if (sessions.get(key) === pending) sessions.delete(key); }
}

/** End only native control for this run; browser sessions are independent. */
export async function finishDesktopSession(context: any, endRun = false): Promise<void> {
  const owner = identity(context);
  if (endRun) {
    closedRuns.set(owner.key, Date.now());
    if (closedRuns.size > 2048) closedRuns.delete(closedRuns.keys().next().value!);
  }
  handoffs.get(owner.key)?.abort(new Error('The agent ended its desktop task.'));
  await finishScreenshotSession(owner.key);
}

export async function desktopSessionStatus(context: any) {
  const { key } = identity(context);
  if (handoffs.has(key)) return { active: true, preview: false, frames: 0 };
  const pending = sessions.get(key);
  if (!pending) return { active: false, preview: false, frames: 0 };
  const session = await pending.catch(() => null);
  return { active: Boolean(session && !session.closed), preview: Boolean(session && !session.closed && session.previewEnabled),
    frames: session?.frames || 0, previewError: session?.previewError };
}

/** A persistent model-driven observe → act → observe loop, using native tools. */
export async function executeDesktopAction(action: string, input: any, context: any): Promise<CuaActionResult & { action: string; desktopSession?: unknown }> {
  let actionResult: CuaActionResult | undefined;
  const response = (result: string, success = false): CuaActionResult & { action: string } => ({
    success, action, result, ...(!success ? { error: result } : {}),
    provider: usesNativeScreenshots() ? 'EterX desktop' : 'Cua Driver (native desktop)', vision: null, actionStatus: 'not_sent',
  });
  try {
    if (action === 'session_stop') {
      await finishDesktopSession(context);
      return { ...response('Native desktop session ended. Browser control is unchanged.', true), desktopSession: { active: false } };
    }
    if (action === 'stream_stop') {
      const pending = sessions.get(identity(context).key);
      const session = pending ? await pending : null;
      if (session) {
        session.previewEnabled = false;
        if (session.previewTimer) clearTimeout(session.previewTimer);
        session.previewTimer = undefined;
      }
      return response('Desktop preview paused. Use session_stop to end native desktop control.', true);
    }
    if (usesNativeScreenshots()) {
      const { chatId: _owner, ...args } = input;
      if (!nativeScreenshotSchema.safeParse({ ...args, action }).success) {
        return response('EterX built-in uses the primary display. Start with see, use screenshot pixels, and type into the focused field. Choose Cua Driver in Computer settings for exact windows or accessibility controls.');
      }
    }
    const session = await getSession(context);
    await session.activity.assertActive();
    const upstream: AbortSignal | undefined = context?.abortSignal || context?.signal;
    const signal = upstream ? AbortSignal.any([session.signal, upstream]) : session.signal;
    signal.throwIfAborted();
    if (session.activity.visible && action === 'key' && /^(esc|escape)$/i.test(String(input.text || '').trim())) {
      return response('Escape is reserved for the user to stop EterX. Use a named Cancel/Close control, or session_stop to end native control.');
    }
    const driverAction = action === 'session_start' || action === 'stream_start' ? 'see' : action;
    const options = { chatId: session.driverId, signal, openTarget: session.activity.openTarget };
    if (session.native) {
      clearTimeout(session.idleTimer);
      session.idleTimer = setTimeout(() => { void closeSession(session); }, 120_000);
      session.idleTimer.unref();
    }
    let result = session.native
      ? await session.native.execute(driverAction, input, session.activity, signal)
      : await executeCuaScreenAction(driverAction, input, options);
    if (!result) return response(`Native desktop action ${action} is unavailable. Use a supported native action; browser control is a separate tool.`);
    actionResult = result;
    if (!session.native && !context?.discoveryOnly && !session.observed && result.success && !result.vision && !result.observationError && !result.actionStatus) {
      // Enumeration has its own result even when the companion capture fails.
      const initial = await executeCuaScreenAction('see', {}, options);
      if (initial) result = { ...result, vision: initial.vision, observation: initial.observation,
        ...(!initial.success ? { observationError: String(initial.result) } : {}) };
    }
    if (!session.native && (action === 'stream_start' || action === 'session_start')) session.previewEnabled = true;
    if (result.vision) {
      session.observed = true;
      if (session.native) session.frames++;
      monitorEmitter.desktopScreenshot(result.vision.inlineData.data, undefined, session.chatId);
      startPreview(session);
    }
    if (session.native && !result.success && result.actionStatus === 'unknown') await closeSession(session);
    if (!session.observed && !result.vision && ['session_start', 'stream_start', 'see'].includes(action)
        && !result.success && result.actionStatus === 'not_sent') {
      await closeSession(session);
    }
    if (result.success) monitorEmitter.desktopAction(action, undefined, { provider: result.provider }, session.chatId);
    // The action feed retains `error`, while full tool results may be omitted
    // from its preview. Preserve a readable reason instead of a bare Failed row.
    return { ...result, action,
      ...(!result.success ? { error: formatUnknownError(result.error || result.observationError || result.result, 'The desktop action failed.', 700) } : {}),
      desktopSession: { active: !session.closed, automaticCapture: Boolean(session.native) || session.previewEnabled,
      next: result.vision
        ? 'Inspect the returned screenshot and choose the next action. Call session_stop when finished.'
        : result.actionStatus === 'sent' || result.actionStatus === 'unknown'
          ? 'Observe the target before deciding on further input. Do not repeat an action to recover a screenshot.'
          : 'Use see with the intended scope or the exact pid and window_id from list_apps to obtain an image before input.' } };
  } catch (error: any) {
    return { ...response(String(error?.message || error).slice(0, 700)), actionStatus: actionResult?.actionStatus || 'not_sent' };
  }
}
