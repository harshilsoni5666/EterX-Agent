export type DictationPhase = 'idle' | 'starting' | 'listening' | 'finishing';
export type MicrophoneIssue = 'denied' | 'restricted' | 'missing' | 'selected' | 'busy' | 'disconnected' | 'silent';

class MicrophoneError extends Error {
  constructor(readonly issue: MicrophoneIssue, message: string) { super(message); }
}

export function requireMicrophonePermission(status?: string) {
  if (status === 'denied' || status === 'restricted') {
    throw new MicrophoneError(status, 'Allow EterX to use the microphone in system settings.');
  }
}

export function microphoneIssue(error: unknown): MicrophoneIssue | undefined {
  if (error instanceof MicrophoneError) return error.issue;
  // Media errors can cross a preload boundary and lose their DOM prototype.
  if (!error || typeof error !== 'object' || !('name' in error)) return;
  switch (error.name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError': return 'denied';
    case 'NotFoundError': return 'missing';
    case 'OverconstrainedError': return 'selected';
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError': return 'busy';
  }
}

// Leave time for the desktop engine's five-minute drain and its final IPC event.
export const DICTATION_FINISH_TIMEOUT_MS = 315_000;

const DICTATION_PROCESSOR_URL = '/audio/dictation-processor.js?v=3';
const FLUSH_TIMEOUT_MS = 500;

export function microphoneConstraints(deviceId?: string, extra: MediaTrackConstraints = {}): MediaTrackConstraints {
  return {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    ...extra,
    ...(deviceId && deviceId !== 'default' ? { deviceId: { exact: deviceId } } : {}),
  };
}

export async function captureMicrophone(deviceId?: string, extra: MediaTrackConstraints = {}, signal?: AbortSignal): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone capture is unavailable in this app session.');
  const open = async () => {
    signal?.throwIfAborted();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints(deviceId, extra) });
      // getUserMedia can resolve well after a permission prompt was cancelled.
      if (signal?.aborted) {
        stream.getTracks().forEach(track => track.stop());
        signal.throwIfAborted();
      }
      return stream;
    } catch (error) {
      if (deviceId && deviceId !== 'default' && error instanceof DOMException && ['NotFoundError', 'OverconstrainedError'].includes(error.name)) {
        throw new MicrophoneError('selected', 'The selected microphone is unavailable. Reconnect it or choose another microphone in Settings → Voice.');
      }
      throw error;
    }
  };
  try {
    return await open();
  } catch (error) {
    const api = (window as Window & { electronAPI?: { platform?: string; restartVoiceAudioService?: () => Promise<boolean> } }).electronAPI;
    if (
      !signal?.aborted && error instanceof DOMException
      && ['NotFoundError', 'NotReadableError'].includes(error.name)
      && api?.platform === 'linux'
      && await api.restartVoiceAudioService?.().catch(() => false)
    ) {
      return open();
    }
    throw error;
  }
}

// Resume during the click, before waiting for permission or model loading.
export function createDictationCapture(
  onAudio: (pcm: ArrayBuffer, revision: number, rms: number) => void,
  onEnded: () => void,
  onError: (message: string) => void,
  liveRate?: 16000 | 24000,
) {
  const context = new AudioContext({ latencyHint: 'interactive' });
  const controller = new AbortController();
  let stopped = false;
  let revision = 0;
  let stream: MediaStream | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let processor: AudioWorkletNode | null = null;
  let completeFlush: (() => void) | null = null;
  const ready = Promise.all([
    context.resume(),
    context.audioWorklet?.addModule(DICTATION_PROCESSOR_URL) ?? Promise.reject(new Error('Audio processing is unavailable in this app session.')),
  ]);

  const stop = () => {
    if (stopped) return;
    stopped = true;
    controller.abort();
    completeFlush?.();
    stream?.getTracks().forEach(track => track.stop());
    source?.disconnect();
    if (processor) {
      processor.onprocessorerror = null;
      processor.port.onmessage = null;
    }
    processor?.disconnect();
    processor?.port.close();
    if (context.state !== 'closed') void context.close().catch(() => {});
  };

  return {
    ready,
    stop,
    reset(nextRevision: number) {
      revision = nextRevision;
      if (!stopped) processor?.port.postMessage({ type: 'reset', revision });
    },
    async finish() {
      if (!processor || stopped) return;
      const port = processor.port;
      try {
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => completeFlush?.(), FLUSH_TIMEOUT_MS);
          completeFlush = () => {
            clearTimeout(timer);
            completeFlush = null;
            resolve();
          };
          port.postMessage({ type: 'finish' });
        });
      } finally {
        stop();
      }
    },
    async start(deviceId?: string) {
      if (stopped) return false;
      stream = await captureMicrophone(deviceId, {}, controller.signal);
      if (stopped) {
        stream.getTracks().forEach(track => track.stop());
        return false;
      }
      const tracks = stream.getAudioTracks();
      if (!tracks.some(track => track.readyState === 'live')) throw new MicrophoneError('disconnected', 'The microphone disconnected. Reconnect it and try again.');
      tracks.forEach(track => track.addEventListener('ended', () => { if (!stopped) onEnded(); }, { once: true }));
      if (context.state === 'suspended') await context.resume();
      if (stopped) {
        stream.getTracks().forEach(track => track.stop());
        return false;
      }
      source = context.createMediaStreamSource(stream);
      processor = new AudioWorkletNode(context, 'eterx-dictation', {
        channelCount: 1,
        channelCountMode: 'explicit',
        outputChannelCount: [1],
        processorOptions: { revision, liveRate },
      });
      processor.onprocessorerror = () => {
        if (!stopped) onError('Microphone audio processing stopped. Try the microphone again.');
      };
      processor.port.onmessage = ({ data }) => {
        if (stopped) return;
        if (data.type === 'flushed') completeFlush?.();
        else if (data.type === 'audio' && data.revision === revision) onAudio(data.pcm, data.revision, data.rms);
      };
      source.connect(processor);
      // The worklet emits silence to the output and sends the captured PCM over its port.
      processor.connect(context.destination);
      return true;
    },
  };
}
