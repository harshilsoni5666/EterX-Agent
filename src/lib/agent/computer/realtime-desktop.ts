import { desktopDeclaration, desktopInstructions, type DesktopStep } from './desktop-step';
import type { DesktopRuntime } from './live-desktop';
import type { ComputerFrame } from './desktop-activity';

/** One server-side Realtime conversation per approved task. Only completed
 * function calls can produce input. Deltas, partial output and narration cannot. */
export function driveRealtimeDesktop(
  runtime: DesktopRuntime, model: string, key: string, receipt: (usage: object) => void,
): Promise<DesktopStep> {
  const { signal } = runtime;
  signal.throwIfAborted();
  const Socket = require('ws') as new (url: string, options: object) => WebSocket;
  return new Promise((resolve, reject) => {
    const socket = new Socket('wss://api.openai.com/v1/realtime?model=' + encodeURIComponent(model), {
      headers: { Authorization: 'Bearer ' + key }, handshakeTimeout: 15_000, maxPayload: 8 * 1024 * 1024,
    });
    let state: 'setup' | 'capturing' | 'waiting' | 'closed' = 'setup';
    let deadline: ReturnType<typeof setTimeout>;
    const seen = new Set<string>();
    const imageItemIds: string[] = [];
    let awaitingImageItem = false;
    const close = () => {
      state = 'closed';
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
      try {
        const ws = socket as WebSocket & { terminate?: () => void };
        if (ws.readyState === 0 && typeof ws.terminate === 'function') ws.terminate();
        else if (ws.readyState < 2) ws.close();
      } catch { /* Socket may already be closing. */ }
    };
    const fail = (error: unknown) => {
      if (state === 'closed') return;
      close();
      reject(error);
    };
    const abort = () => fail(signal.reason || Error('Computer Use stopped.'));
    const timeout = (ms: number) => {
      clearTimeout(deadline);
      deadline = setTimeout(() => fail(Error('OpenAI Realtime timed out. Inspect the last action before continuing.')), ms);
    };
    const send = (payload: object) => {
      signal.throwIfAborted();
      if (state === 'closed' || socket.readyState !== 1) throw Error('OpenAI Realtime disconnected.');
      socket.send(JSON.stringify(payload));
    };
    const observe = (frame: ComputerFrame, text: string) => {
      // Retain only the latest 2 screenshot items so long tasks stay fast and within context limits.
      while (imageItemIds.length >= 2) {
        const oldId = imageItemIds.shift();
        if (oldId) send({ type: 'conversation.item.delete', item_id: oldId });
      }
      awaitingImageItem = true;
      send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [
        { type: 'input_text', text },
        { type: 'input_image', image_url: 'data:image/jpeg;base64,' + frame.data },
      ] } });
      runtime.onImageSent?.(frame);
      state = 'waiting';
      send({ type: 'response.create' });
      timeout(35_000);
    };
    const receive = async (event: MessageEvent) => {
      if (state === 'closed') return;
      let message;
      try { message = JSON.parse(String(event.data)); }
      catch { throw Error('OpenAI Realtime returned an unreadable event. Input stopped.'); }
      if (message.type === 'error') throw Error('OpenAI Realtime refused the request. Check the model, image support and API quota.');
      if ((message.type === 'conversation.item.created' || message.type === 'conversation.item.added')
          && awaitingImageItem && message.item?.role === 'user' && typeof message.item?.id === 'string'
          && Array.isArray(message.item?.content) && message.item.content.some((part: any) => part?.type === 'input_image')) {
        awaitingImageItem = false;
        imageItemIds.push(message.item.id);
        return;
      }
      if (message.type === 'session.updated' && state === 'setup') {
        state = 'capturing';
        observe(await runtime.capture(), runtime.goal);
        return;
      }
      if (message.type !== 'response.done') return;
      const response = message.response;
      if (response?.usage) receipt(response.usage);
      if (state !== 'waiting' || response?.status !== 'completed' || !Array.isArray(response.output)) {
        throw Error('The realtime response was incomplete. No further input was sent.');
      }
      const calls = response.output.filter((item: any) => item.type === 'function_call');
      const call = calls[0];
      if (calls.length !== 1 || call.name !== 'desktop' || (call.status != null && call.status !== 'completed')
          || !call.call_id || seen.has(call.call_id) || typeof call.arguments !== 'string' || call.arguments.length > 8000) {
        throw Error('Expected one completed desktop action. No further input was sent.');
      }
      state = 'capturing';
      seen.add(call.call_id);
      timeout(75_000);
      let step: unknown;
      try { step = JSON.parse(call.arguments); }
      catch { throw Error('The realtime model returned invalid desktop instructions.'); }
      const result = await runtime.step(step);
      if (socket.readyState !== 1 || signal.aborted) return;
      if ('action' in result) {
        close();
        resolve(result);
        return;
      }
      send({ type: 'conversation.item.create', item: {
        type: 'function_call_output', call_id: call.call_id, output: JSON.stringify({ observed: true }),
      } });
      observe(result, 'Inspect the new screen. Verify the result before choosing the next step.');
    };
    timeout(20_000);
    signal.addEventListener('abort', abort, { once: true });
    socket.addEventListener('open', () => {
      try {
        send({ type: 'session.update', session: {
          type: 'realtime', output_modalities: ['text'], tool_choice: 'required',
          instructions: desktopInstructions + ' Call desktop exactly once per response, including for done or blocked.',
          tools: [{ type: 'function', name: desktopDeclaration.name,
            description: desktopDeclaration.description, parameters: desktopDeclaration.parametersJsonSchema }],
        } });
      } catch (error) { fail(error); }
    });
    socket.addEventListener('message', event => { void receive(event).catch(fail); });
    socket.addEventListener('error', () => fail(Error('Could not connect to OpenAI Realtime. Check the connection and API key.')));
    socket.addEventListener('close', () => fail(Error('OpenAI Realtime disconnected. No steps were retried.')));
  });
}
