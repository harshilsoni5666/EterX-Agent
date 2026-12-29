/* Adapted from opensky-desktop/opensky, revision 9e1479525d61d6fc1b81cd9f379a148a3efa35464b1458b24f37e9fd789cdf1e.
MIT License

Copyright (c) 2026 Saad Kamal and Opensky contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
import { desktopTool, desktopInstructions, desktopPreferences, guideInstructions, voiceInstructions, type DesktopStep } from './desktop-step';
import type { ComputerFrame } from './desktop-activity';
import type { DesktopConversation } from './desktop-conversation';

export type DesktopRuntime = {
  goal: string;
  signal: AbortSignal;
  capture: (afterTyping?: boolean) => Promise<ComputerFrame>;
  onImageSent?: (frame: ComputerFrame) => void;
  step: (raw: unknown, currentTurn?: () => boolean) => Promise<DesktopStep | ComputerFrame>;
  session?: DesktopConversation;
  instructions?: string;
  guide?: boolean;
  stopInFlight?: () => void;
};

function connect(key: string): WebSocket {
  // Node's ws client accepts headers. Keep the key out of URLs, logs and the renderer.
  const Socket = require('ws') as new (url: string, options: object) => WebSocket;
  return new Socket('wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent', {
    headers: { 'x-goog-api-key': key }, handshakeTimeout: 15_000, maxPayload: 8 * 1024 * 1024,
  });
}

const image = (frame: ComputerFrame) => ({ inlineData: { mimeType: 'image/jpeg', data: frame.data } });

/**
 * EterX adaptation of OpenSky's Gemini wire protocol. The ordered first turn
 * ties a typed request to its frame. Background video never races a desktop
 * step. A tool response carries its own post-action image, even on a still UI.
 */
export function driveLiveDesktop(
  runtime: DesktopRuntime, model: string, key: string, usage: (value: object) => void,
  open: (key: string) => WebSocket = connect,
): Promise<DesktopStep> {
  const { signal, session } = runtime;
  const voice = session?.voice ? session : undefined;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = open(key);
    let ready = false;
    let sentGoal = false;
    let closed = false;
    let pending = false;
    let generation = 0;
    let requested = Boolean(runtime.goal);
    let speaking = false;
    let promptedForResult = false;
    let previous = '';
    let background: Promise<void> | undefined;
    let unsentFrame: ComputerFrame | undefined;
    let skipped = 0;
    let detailUntil = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    let deadline: ReturnType<typeof setTimeout>;
    const calls = new Set<string>();
    const close = () => {
      closed = true;
      clearInterval(timer);
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
      try {
        const ws = socket as WebSocket & { terminate?: () => void };
        if (ws.readyState === 0 && typeof ws.terminate === 'function') ws.terminate();
        else if (ws.readyState < 2) ws.close();
      } catch { /* Socket may already be closing. */ }
    };
    const fail = (error: unknown) => {
      if (closed) return;
      close();
      reject(error);
    };
    const abort = () => fail(signal.reason || Error('Desktop use cancelled.'));
    // Native consent has already completed. Capture while the socket opens,
    // then re-observe if the handshake left the initial image stale.
    let capturedAt = 0;
    const initialFrame = runtime.capture().then(frame => {
      capturedAt = Date.now();
      return frame;
    });
    void initialFrame.catch(fail);
    const timeout = (ms: number) => {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        if (voice && sentGoal && !requested && !pending) voice.pause();
        else fail(Error('The live model stopped responding. Check the last step before trying again.'));
      }, ms);
    };
    const send = (payload: object) => {
      signal.throwIfAborted();
      if (closed || socket.readyState !== 1) throw Error('The live connection closed.');
      socket.send(JSON.stringify(payload));
    };
    async function sendVideo() {
      const frame = await runtime.capture();
      if (closed) return;
      if (frame.data === previous) { unsentFrame = undefined; return; }
      // A call may have arrived while desktopCapturer was reading the screen.
      // Don't apply a decision to a newer frame that Gemini hasn't seen.
      if (pending || socket.bufferedAmount > 256_000) {
        unsentFrame = frame;
        return;
      }
      send({ realtimeInput: { video: image(frame).inlineData } });
      unsentFrame = undefined;
      runtime.onImageSent?.(frame);
      previous = frame.data;
    }
    async function receive(event: MessageEvent) {
      if (closed) return;
      let message;
      try { message = JSON.parse(String(event.data)); }
      catch { throw Error('Gemini Live returned an unreadable event. Input stopped.'); }
      if (message.error) throw Error('Gemini Live refused this session. Check the selected model, key, and quota in Live settings.');
      if (message.usageMetadata) usage(message.usageMetadata);
      if (message.goAway || (!voice && (message.toolCallCancellation || message.serverContent?.interrupted))) {
        throw Error('Gemini interrupted desktop control. Inspect the current screen before resuming.');
      }
      if (voice && (message.toolCallCancellation || message.serverContent?.interrupted)) {
        generation++;
        runtime.stopInFlight?.();
        voice.send({ kind: 'interrupted' });
        voice.newTurn();
        speaking = false;
        requested = false;
        timeout(90_000);
      }
      if (message.setupComplete && !ready) {
        ready = true;
        let frame = await initialFrame;
        if (!closed && Date.now() - capturedAt > 900) frame = await runtime.capture();
        if (closed) return;
        previous = frame.data;
        if (runtime.goal) {
          send({ clientContent: { turns: [{ role: 'user', parts: [image(frame), { text: runtime.goal }] }], turnComplete: true } });
        } else {
          send({ realtimeInput: { video: image(frame).inlineData } });
        }
        runtime.onImageSent?.(frame);
        sentGoal = true;
        if (voice) voice.ready(16000, input => {
          if (input.kind === 'truncate') return;
          if (input.kind === 'text') {
            if (pending || requested) { voice.pause(); return; }
            const turn = ++generation;
            requested = pending = true;
            speaking = false;
            voice.typedRequest(input.text);
            timeout(35_000);
            // Drain an older screen read before taking a fresh image. The
            // frame and new request share a single ordered provider turn.
            void (async () => {
              await background;
              if (closed || generation !== turn) return;
              const current = await runtime.capture(true);
              if (closed || generation !== turn) return;
              previous = current.data;
              unsentFrame = undefined;
              detailUntil = skipped = 0;
              send({ clientContent: { turns: [{ role: 'user', parts: [image(current), { text: input.text }] }], turnComplete: true } });
              runtime.onImageSent?.(current);
            })().catch(fail).finally(() => { pending = false; });
            return;
          }
          if (socket.bufferedAmount > 4 * 1024 * 1024) throw Error('The voice connection is too slow.');
          send({ realtimeInput: input.kind === 'mute'
            ? { audioStreamEnd: true } : { audio: { mimeType: 'audio/pcm;rate=16000', data: input.data } } });
        });
        timeout(voice ? 90_000 : 35_000);
        timer = setInterval(() => {
          if (pending || background || closed || Date.now() < detailUntil || socket.bufferedAmount > 256_000) return;
          background = sendVideo().catch(fail).finally(() => { background = undefined; });
        }, 1000);
        return;
      }
      const content = message.serverContent;
      if (voice && sentGoal && content) {
        const input = content.inputTranscription?.text;
        if (typeof input === 'string' && input.trim()) {
          requested = true;
          voice.transcript('user', input, true);
          timeout(90_000);
        }
        if (!content.interrupted) {
          const text = content.outputTranscription?.text;
          if (typeof text === 'string') voice.transcript('assistant', text, true);
          for (const part of content.modelTurn?.parts || []) {
            const audio = part.inlineData;
            if (typeof audio?.data === 'string' && audio.mimeType?.startsWith('audio/pcm')) {
              speaking = true;
              voice.send({ kind: 'audio', rate: 24000, data: audio.data });
            }
          }
        }
        if (content.turnComplete && !pending && content.interactionStatus !== 'IN_PROGRESS') {
          if (!message.toolCall && (speaking || requested)) {
            requested = false;
            voice.send({ kind: 'listening' });
          }
          speaking = false;
          voice.newTurn();
          timeout(90_000);
        }
      }
      const actions = message.toolCall?.functionCalls;
      if (!actions) {
        if (!voice && sentGoal && !pending && message.serverContent?.turnComplete && message.serverContent.interactionStatus !== 'IN_PROGRESS') {
          if (promptedForResult) throw Error('Gemini ended the turn without verifying the desktop result.');
          promptedForResult = true;
          send({ clientContent: { turns: [{ role: 'user', parts: [{
            text: 'Report the current state using desktop with done or blocked. Do not repeat any previous input.',
          }] }], turnComplete: true } });
          timeout(20_000);
        }
        return;
      }
      if (!sentGoal || pending || !Array.isArray(actions) || actions.length !== 1 || actions[0].name !== 'desktop') {
        throw Error('Expected a single desktop step after the task started. No additional input was sent.');
      }
      const call = actions[0];
      if (voice && !requested) {
        send({ toolResponse: { functionResponses: [{ id: call.id, name: 'desktop',
          response: { output: 'No new spoken or typed request. Do not act. Wait for the user.' } }] } });
        return;
      }
      if (promptedForResult && !['done', 'blocked'].includes(call.args?.action)) {
        throw Error('Gemini did not report a final result. No further input was sent.');
      }
      if (call.id && calls.has(call.id)) throw Error('Duplicate desktop call stopped.');
      if (call.id) calls.add(call.id);
      pending = true;
      const turn = generation;
      const current = () => !closed && turn === generation;
      timeout(75_000);
      await background;
      if (!current()) { pending = false; return; }
      const changed = call.args?.action === 'blocked' ? undefined : unsentFrame;
      unsentFrame = undefined;
      if (changed) {
        if (++skipped > 4) {
          throw Error('The screen kept changing while the model was deciding. No further input was sent.');
        }
      } else {
        skipped = 0;
      }
      const result = changed || await runtime.step(call.args, current);
      if (!current()) { pending = false; return; }
      if ('action' in result) {
        if (voice) {
          requested = false;
          pending = false;
          voice.send({ kind: 'listening' });
          voice.transcript('assistant', result.reason);
          voice.newTurn();
          send({ toolResponse: { functionResponses: [{ id: call.id, name: 'desktop',
            response: { output: result.reason, status: result.action } }] } });
          timeout(90_000);
          return;
        }
        close();
        resolve(result);
        return;
      }
      previous = result.data;
      if (!changed && call.args?.action === 'inspect') detailUntil = Date.now() + 2400;
      send({ toolResponse: { functionResponses: [{
        id: call.id, name: 'desktop', response: { output: changed
          ? 'The screen changed. No action was taken. Inspect this image and decide again.'
          : 'Inspect this new screen before taking the next step.' },
        parts: [image(result)],
      }] } });
      runtime.onImageSent?.(result);
      pending = false;
      timeout(35_000);
    }
    signal.addEventListener('abort', abort, { once: true });
    timeout(20_000);
    socket.addEventListener('open', () => {
      if (closed) return;
      try {
        send({ setup: {
          model: 'models/' + model,
          generationConfig: { responseModalities: ['AUDIO'],
            ...(voice?.voiceName ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice.voiceName } } } } : {}),
          },
          ...(voice ? { inputAudioTranscription: {}, outputAudioTranscription: {},
            realtimeInputConfig: { automaticActivityDetection: {
              silenceDurationMs: 400,
              prefixPaddingMs: 120,
            } },
          } : {}),
          systemInstruction: { parts: [{ text: [desktopInstructions, desktopPreferences(runtime.instructions), runtime.guide ? guideInstructions : '',
            voice ? voiceInstructions : 'Respond only with the desktop function, including for done or blocked.'].join('\n') }] },
          tools: [{ functionDeclarations: [{ ...desktopTool(runtime.guide), behavior: 'BLOCKING' }] }],
          contextWindowCompression: { slidingWindow: {} },
        } });
      } catch (error) { fail(error); }
    });
    socket.addEventListener('message', event => { void receive(event).catch(fail); });
    socket.addEventListener('error', () => fail(Error('Could not connect to Gemini Live. Check the Live key and network.')));
    socket.addEventListener('close', event => fail(Error('Gemini Live disconnected (' + event.code + '). No steps were retried.')));
  });
}
