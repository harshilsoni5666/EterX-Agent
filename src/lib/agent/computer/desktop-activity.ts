import { createHash, randomUUID } from 'crypto';
import fs from 'fs-extra';
import path from 'path';
import { getEterxDataDir } from '../storage-paths';
import { isComputerUseDisabled, usesLiveComputer, usesNativeScreenshots } from '../builtin-agent-tool-policy';

export type ComputerFrame = { data: string; width: number; height: number };
export type ComputerTask = {
  standalone: boolean; goal: string; live: boolean; model: string;
  review: boolean;
  voice?: boolean;
  interactive?: boolean;
  controlId?: string;
  onControl?: (packet: unknown) => void;
  guide?: boolean;
  textOnly?: boolean;
  shareResult?: boolean;
  checkAccess: () => void;
};

export type DesktopActivity = {
  visible: boolean;
  signal?: AbortSignal;
  assertActive: () => Promise<void>;
  openTarget?: (kind: 'url' | 'path', target: string) => Promise<unknown>;
  frame?: (step?: object, signal?: AbortSignal, viewOnly?: boolean) => Promise<ComputerFrame>;
  finish: () => Promise<void>;
};

function desktopError(message: string, reason = 'connection_unavailable'): Error {
  const error = new Error(message);
  error.name = reason === 'user_escape' ? 'ToolCancelledError' : 'DesktopControlError';
  return error;
}

/** Owns the OS overlay and its emergency-stop channel for a desktop session. */
export async function beginDesktopActivity(context: any, task?: ComputerTask, startupSignal?: AbortSignal): Promise<DesktopActivity> {
  const upstream: AbortSignal | undefined = context?.abortSignal || context?.signal;
  const opening = upstream && startupSignal ? AbortSignal.any([upstream, startupSignal]) : startupSignal || upstream;
  opening?.throwIfAborted();
  const descriptorPath = path.join(getEterxDataDir(), '.temp', 'desktop-control-bridge.json');
  if (!(await fs.pathExists(descriptorPath))) {
    if (task) throw new Error('Start the EterX desktop app on Windows, macOS or Linux to use this feature.');
    if (process.env.ETERX_DESKTOP_PARENT_PID) throw new Error('Desktop stop controls are unavailable. Reopen the EterX desktop app before controlling the screen.');
    // A standalone web/server deployment has no Electron display surface.
    return { visible: false, signal: upstream, assertActive: async () => { upstream?.throwIfAborted(); }, finish: async () => {} };
  }
  const descriptor = await fs.readJson(descriptorPath);
  if (!Number.isInteger(descriptor.port) || descriptor.port < 1 || descriptor.port > 65535 || !/^[a-f0-9]{64}$/.test(String(descriptor.token))) {
    throw new Error('Desktop control connection is unavailable. Reopen the EterX desktop app.');
  }
  const chatId = String(context?.chatId || context?.projectId || 'desktop');
  const runKey = createHash('sha256').update(`${chatId}:${context?.runId || context?.turnId || chatId}`).digest('hex');
  const leaseId = randomUUID();
  const request = async (action: string, timeout = 2000, extra: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const response = await fetch(`http://127.0.0.1:${descriptor.port}/${action}`, {
      method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${descriptor.token}` },
      body: JSON.stringify({ ...extra, runKey, leaseId }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    });
    if (response.ok && response.headers.get('content-type') === 'image/jpeg') {
      const width = Number(response.headers.get('x-frame-width'));
      const height = Number(response.headers.get('x-frame-height'));
      const fingerprint = response.headers.get('x-frame-id') || undefined;
      const bytes = Buffer.from(await response.arrayBuffer());
      return { width, height, fingerprint, data: bytes.toString('base64') };
    }
    const result = await response.json();
    if (!response.ok && !result.stopped) throw new Error(result.error || 'Desktop stop controls are unavailable.');
    return result;
  };
  const controller = new AbortController();
  const heartbeatController = new AbortController();
  let finished = false;
  let ending: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let pulsePending: Promise<void> | undefined;
  let lastPulseAt = Date.now();
  let connectionGraceMs = 6000;
  let lastFrame: (ComputerFrame & { fingerprint: string }) | undefined;
  const finish = async () => {
    if (finished) return ending;
    // Invalidate pending replies BEFORE ending the lease. A late timeout or
    // lease_ended reply must never stop the chat or a newer desktop session.
    finished = true;
    if (timer) clearInterval(timer);
    heartbeatController.abort();
    upstream?.removeEventListener('abort', onUpstreamAbort);
    ending = request('end').then(() => {}, () => {});
    return ending;
  };
  const stop = (reason: string, message: string) => {
    if (finished || controller.signal.aborted) return;
    controller.abort(desktopError(message, reason));
    // A transport failure is a desktop error, never a user stop of the whole
    // chat (which would also cancel browser and coding work).
    if (reason === 'user_escape' && !task?.standalone) {
      void import('../roles/sub_agent').then(({ cancelAgent }) => cancelAgent(chatId)).catch(() => {});
    }
    void finish();
  };
  const onUpstreamAbort = () => stop('task_ended', 'The task ended its desktop session.');
  async function connectControls(onControl: (packet: unknown) => void) {
    const openingTimer = new AbortController();
    const timeout = setTimeout(() => openingTimer.abort(), 5000);
    const response = await fetch(`http://127.0.0.1:${descriptor.port}/controls`, {
      method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${descriptor.token}` },
      body: JSON.stringify({ runKey, leaseId }),
      signal: AbortSignal.any([openingTimer.signal, heartbeatController.signal, ...(opening ? [opening] : [])]),
    }).finally(() => clearTimeout(timeout));
    if (!response.ok || !response.body) throw Error('Could not open floating controls. Restart the updated EterX desktop app.');
    const reader = response.body.getReader();
    void (async () => {
      let pending = '';
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) throw Error('Controls closed.');
        const lines = (pending + decoder.decode(value, { stream: true })).split('\n');
        pending = lines.pop() || '';
        if (pending.length > 16384) throw Error('Control packet too large.');
        for (const line of lines) {
          if (!line) continue;
          if (line.length > 16384) throw Error('Control packet too large.');
          const packet = JSON.parse(line);
          if (packet.stopped) {
            stop(packet.reason === 'user_escape' ? 'user_escape' : 'controls_ended',
              typeof packet.message === 'string' ? packet.message : 'Computer Use stopped.');
            return;
          }
          onControl(packet);
        }
      }
    })().catch(() => {
      if (!finished) stop('controls_lost', 'The floating controls disconnected. No input was retried.');
    }).finally(() => reader.cancel().catch(() => {}));
  }
  const checkStop = (result: any) => {
    if (finished) return;
    if (result.stopped) stop(String(result.reason || 'connection_unavailable'), result.message || 'Desktop control connection is unavailable.');
    controller.signal.throwIfAborted();
  };
  const pulse = (): Promise<void> => {
    if (pulsePending) return pulsePending;
    pulsePending = (async () => {
      if (finished) throw desktopError('Desktop activity has ended.', 'lease_ended');
      const cancelled = async (value: unknown) => value === true || (typeof value === 'function' && await value.call(context) === true);
      if (upstream?.aborted || await cancelled(context?.isCancelled)
          || (context?.runIsCancelled !== context?.isCancelled && await cancelled(context?.runIsCancelled))) {
        stop('task_ended', 'The task ended its desktop session.');
      }
      if (task) {
        try { task.checkAccess(); }
        catch { stop('access_disabled', 'Computer Use access or model settings changed.'); }
      } else if (isComputerUseDisabled() || usesNativeScreenshots() || (context?.agentId !== 'live' && usesLiveComputer())) {
        stop('access_disabled', 'Desktop access or the screenshot provider changed in Settings.');
      }
      controller.signal.throwIfAborted();
      const result = await request('pulse', 2000, {}, heartbeatController.signal);
      if (finished) return;
      checkStop(result);
      lastPulseAt = Date.now();
    })().finally(() => { pulsePending = undefined; });
    return pulsePending;
  };
  try {
    task?.checkAccess();
    const initial = await request('begin', task ? 90_000 : 25_000, task ? { task: { ...task, binaryFrames: true } } : {}, opening);
    checkStop(initial);
    if (task && !initial.supportsFrames) throw new Error('Restart the updated EterX desktop app before using live control.');
    if (task?.onControl) {
      if (!initial.supportsConversation) throw new Error('Restart the updated desktop app to use the floating controls.');
      await connectControls(task.onControl);
      controller.signal.throwIfAborted();
    }
    opening?.throwIfAborted();
    task?.checkAccess();
    connectionGraceMs = Math.max(1000, Math.min(6000, Number(initial.leaseTimeoutMs || 15_000) / 2));
    lastPulseAt = Date.now();
    upstream?.addEventListener('abort', onUpstreamAbort, { once: true });
    timer = setInterval(() => {
      if (finished) return;
      void pulse().catch(() => {
        if (!finished && Date.now() - lastPulseAt >= connectionGraceMs) {
          stop('connection_unavailable', 'The desktop activity connection was lost. Native input stopped; reconnect desktop control before continuing.');
        }
      });
    }, 1000);
    timer.unref();
  } catch (error) {
    await finish();
    throw error;
  }
  return {
    visible: true,
    frame: task ? async (step, signal, viewOnly) => {
      task.checkAccess();
      upstream?.throwIfAborted();
      controller.signal.throwIfAborted();
      if (finished) throw desktopError('Desktop activity has ended.');
      const result = await request(step ? 'input' : 'frame', step ? 65_000 : 10_000, { step, viewOnly, knownFrame: !step ? lastFrame?.fingerprint : undefined },
        signal ? AbortSignal.any([signal, controller.signal]) : controller.signal);
      checkStop(result);
      if (result.paused && task.interactive) throw Object.assign(Error('You took control of the desktop.'), { name: 'DesktopTakeover' });
      task.checkAccess();
      if (!finished && !step && result.unchanged && lastFrame && lastFrame.fingerprint === result.fingerprint) return lastFrame;
      if (finished || !result.data || !result.width || !result.height) throw desktopError('No desktop image is available.');
      if (task.live && result.fingerprint) lastFrame = result;
      return result;
    } : undefined,
    signal: upstream ? AbortSignal.any([upstream, controller.signal]) : controller.signal,
    assertActive: async () => {
      try { await pulse(); }
      catch (error) {
        controller.signal.throwIfAborted();
        throw desktopError('Desktop stop controls could not be reached. No new input was sent; observe again once the connection is available.');
      }
      if (finished) throw desktopError('Desktop activity has ended.', 'lease_ended');
      controller.signal.throwIfAborted();
    },
    openTarget: task ? undefined : async (kind, target) => {
      upstream?.throwIfAborted();
      controller.signal.throwIfAborted();
      const result = await request('open_target', 12_000, { kind, target });
      checkStop(result);
      return result;
    },
    finish,
  };
}
