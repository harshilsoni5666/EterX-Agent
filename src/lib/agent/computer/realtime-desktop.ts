import { desktopTool, desktopInstructions, desktopPreferences, guideInstructions, voiceInstructions, type DesktopStep } from './desktop-step';
import type { DesktopRuntime } from './live-desktop';
import type { ComputerFrame } from './desktop-activity';

/** One server-side Realtime conversation per approved task. Only completed
 * function calls can produce input. Deltas, partial output and narration cannot. */
export function driveRealtimeDesktop(
  runtime: DesktopRuntime, model: string, key: string, receipt: (usage: object) => void,
): Promise<DesktopStep> {
  const { signal, session } = runtime;
  const voice = session?.voice ? session : undefined;
  const tool = desktopTool(runtime.guide);
  signal.throwIfAborted();
  const Socket = require('ws') as new (url: string, options: object) => WebSocket;
  return new Promise((resolve, reject) => {
    const socket = new Socket('wss://api.openai.com/v1/realtime?model=' + encodeURIComponent(model), {
      headers: { Authorization: 'Bearer ' + key }, handshakeTimeout: 15_000, maxPayload: 8 * 1024 * 1024,
    });
    let state: 'setup' | 'capturing' | 'waiting' | 'listening' | 'closed' = 'setup';
    let generation = 0;
    let responseTurn = 0;
    let pendingSpeech = false;
    let speakingItem: string | undefined;
    let transcript = Promise.resolve(true);
    let finishTranscript: ((valid: boolean) => void) | undefined;
    let latestAudioItem: string | undefined;
    let interruptedItem: string | undefined;
    let requested = Boolean(runtime.goal);
    let reporting = false;
    let deadline: ReturnType<typeof setTimeout>;
    const seen = new Set<string>();
    const imageItemIds: string[] = [];
    let awaitingImageItem = false;
    const close = () => {
      state = 'closed';
      finishTranscript?.(false);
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
    let capturedAt = 0;
    const initialFrame = runtime.goal ? runtime.capture().then(frame => {
      capturedAt = Date.now();
      return frame;
    }) : undefined;
    void initialFrame?.catch(fail);
    const timeout = (ms: number) => {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        if (voice && state === 'listening') voice.pause();
        else fail(Error('OpenAI Realtime timed out. Inspect the last action before continuing.'));
      }, ms);
    };
    const send = (payload: object) => {
      signal.throwIfAborted();
      if (state === 'closed' || socket.readyState !== 1) throw Error('OpenAI Realtime disconnected.');
      socket.send(JSON.stringify(payload));
    };
    const respond = (summary = false) => {
      state = 'waiting';
      responseTurn = generation;
      reporting = summary;
      send({ type: 'response.create', ...(summary ? { response: { tool_choice: 'none',
        instructions: 'Briefly tell the user the last desktop result and wait for their next request.' } } : {}) });
      timeout(35_000);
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
      respond();
    };
    const listen = async (): Promise<void> => {
      if (state === 'closed' || signal.aborted) return;
      state = 'listening';
      timeout(90_000);
      if (!pendingSpeech) {
        voice?.send({ kind: 'listening' });
        return;
      }
      const turn = generation;
      pendingSpeech = false;
      state = 'capturing';
      const frame = await runtime.capture();
      if (turn !== generation) return listen();
      requested = true;
      observe(frame, 'Current primary display for the latest spoken request. Ignore superseded instructions.');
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
        // The user request must survive eviction of old image items.
        if (runtime.goal) send({ type: 'conversation.item.create', item: {
          type: 'message', role: 'user', content: [{ type: 'input_text', text: runtime.goal }],
        } });
        if (voice) voice.ready(24000, input => {
          if (input.kind === 'text') {
            if (state !== 'listening' || pendingSpeech || speakingItem) {
              voice.pause();
              return;
            }
            state = 'capturing';
            const turn = ++generation;
            requested = true;
            transcript = Promise.resolve(true);
            voice.typedRequest(input.text);
            timeout(35_000);
            void runtime.capture(true).then(frame => {
              if (signal.aborted || socket.readyState !== 1) return;
              if (turn !== generation) return listen();
              send({ type: 'conversation.item.create', item: {
                type: 'message', role: 'user', content: [{ type: 'input_text', text: input.text }],
              } });
              observe(frame, 'Fresh primary display for the latest typed request.');
            }).catch(fail);
            return;
          }
          if (input.kind === 'truncate') {
            if (input.item === interruptedItem) {
              send({ type: 'conversation.item.truncate', item_id: interruptedItem, content_index: 0, audio_end_ms: input.milliseconds });
              interruptedItem = undefined;
            }
            return;
          }
          if (socket.bufferedAmount > 4 * 1024 * 1024) throw Error('The voice connection is too slow.');
          if (input.kind === 'mute') {
            send({ type: 'input_audio_buffer.clear' });
            if (state === 'listening' && !pendingSpeech) {
              // Muting mid-word can discard an uncommitted VAD item. Do not
              // leave a transcript promise blocking every future typed turn.
              finishTranscript?.(false);
              finishTranscript = undefined;
              speakingItem = undefined;
              transcript = Promise.resolve(true);
            }
          } else send({ type: 'input_audio_buffer.append', audio: input.data });
        });
        if (!initialFrame) return listen();
        const turn = generation;
        let frame = await initialFrame;
        if (!signal.aborted && turn === generation && Date.now() - capturedAt > 900) frame = await runtime.capture();
        if (turn !== generation) return listen();
        observe(frame, 'Initial primary display for the task.');
        return;
      }
      if (voice) {
        if (message.type === 'input_audio_buffer.speech_started') {
          generation++;
          finishTranscript?.(false);
          transcript = new Promise<boolean>(resolveSpeech => { finishTranscript = resolveSpeech; });
          pendingSpeech = requested = false;
          speakingItem = message.item_id;
          runtime.stopInFlight?.();
          voice.send({ kind: 'interrupted' });
          voice.newTurn();
          // Only the renderer knows which samples reached the speakers.
          interruptedItem = latestAudioItem;
          latestAudioItem = undefined;
          timeout(90_000);
          return;
        }
        if (message.type === 'input_audio_buffer.committed') {
          // Audio is in the model's context. Let image capture and inference
          // overlap transcription, but hold physical input until it completes.
          if (!finishTranscript) transcript = new Promise<boolean>(resolveSpeech => { finishTranscript = resolveSpeech; });
          speakingItem = message.item_id;
          pendingSpeech = true;
          voice.send({ kind: 'working' });
          if (state === 'listening') await listen();
          return;
        }
        if (message.type === 'conversation.item.input_audio_transcription.failed') {
          if (message.item_id !== speakingItem) return;
          throw Error('The model could not transcribe this request. No further input was sent.');
        }
        if (message.type === 'conversation.item.input_audio_transcription.completed') {
          if (message.item_id !== speakingItem) return;
          speakingItem = undefined;
          const text = typeof message.transcript === 'string' ? message.transcript.trim() : '';
          if (text) voice.transcript('user', text);
          finishTranscript?.(Boolean(text) && !signal.aborted);
          finishTranscript = undefined;
          return;
        }
        if (responseTurn === generation && state === 'waiting') {
          if (message.type === 'response.output_audio.delta' && typeof message.delta === 'string') {
            latestAudioItem = message.item_id;
            voice.send({ kind: 'audio', rate: 24000, item: message.item_id, data: message.delta });
          } else if (message.type === 'response.output_audio_transcript.delta') {
            voice.transcript('assistant', message.delta, true);
          } else if (message.type === 'response.output_audio_transcript.done') {
            voice.transcript('assistant', message.transcript);
          }
        }
      }
      if (message.type !== 'response.done') return;
      const response = message.response;
      if (response?.usage) receipt(response.usage);
      if (voice && responseTurn !== generation) return listen();
      if (state !== 'waiting' || response?.status !== 'completed' || !Array.isArray(response.output)) {
        throw Error('The realtime response was incomplete. No further input was sent.');
      }
      const calls = response.output.filter((item: any) => item.type === 'function_call');
      if (voice && !calls.length) {
        // A late ASR result belongs to this turn. Let it finish before the
        // next Listening notification so the UI cannot resurrect old work.
        const turn = generation;
        if (finishTranscript) await transcript;
        if (turn !== generation) return listen();
        requested = false;
        voice.newTurn();
        return listen();
      }
      if (!requested || reporting) throw Error('Waiting for a new user request. No input was sent.');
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
      const turn = generation;
      if (voice) {
        const understood = await transcript;
        if (signal.aborted || socket.readyState !== 1) return;
        if (turn !== generation) return listen();
        if (!understood) {
          requested = false;
          send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: call.call_id,
            output: 'No clear user speech. No input was sent.' } });
          voice.transcript('assistant', 'I couldn’t make that out. Please repeat the request.');
          return listen();
        }
      }
      const result = await runtime.step(step, () => generation === turn);
      if (socket.readyState !== 1 || signal.aborted) return;
      if (turn !== generation) return listen();
      if ('action' in result) {
        if (voice) {
          requested = false;
          voice.newTurn();
          send({ type: 'conversation.item.create', item: { type: 'function_call_output',
            call_id: call.call_id, output: JSON.stringify({ status: result.action, reason: result.reason }) } });
          respond(true);
          return;
        }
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
          type: 'realtime', output_modalities: [voice ? 'audio' : 'text'], tool_choice: voice ? 'auto' : 'required',
          ...(voice ? { audio: {
            input: { format: { type: 'audio/pcm', rate: 24000 }, transcription: { model: 'gpt-4o-mini-transcribe' },
              turn_detection: { type: 'server_vad', create_response: false, interrupt_response: true,
                silence_duration_ms: 400 } },
            output: { format: { type: 'audio/pcm', rate: 24000 }, voice: voice.voiceName || 'marin' },
          } } : {}),
          instructions: [desktopInstructions, desktopPreferences(runtime.instructions), runtime.guide ? guideInstructions : '',
            voice ? voiceInstructions : 'Call desktop exactly once per response, including for done or blocked.'].join('\n'),
          tools: [{ type: 'function', name: tool.name,
            description: tool.description, parameters: tool.parametersJsonSchema }],
        } });
      } catch (error) { fail(error); }
    });
    socket.addEventListener('message', event => { void receive(event).catch(fail); });
    socket.addEventListener('error', () => fail(Error('Could not connect to OpenAI Realtime. Check the connection and API key.')));
    socket.addEventListener('close', () => fail(Error('OpenAI Realtime disconnected. No steps were retried.')));
  });
}
