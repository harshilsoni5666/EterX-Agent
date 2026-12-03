'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { appStorage, appStorageReady } from './client-storage';
import { createDictationCapture, DICTATION_FINISH_TIMEOUT_MS, type DictationPhase } from './microphone';

const IDLE = { phase: 'idle' } as const;

type DictationEvent = {
  sessionId: string;
  type: 'loading' | 'ready' | 'processing' | 'capture-limit' | 'partial' | 'final' | 'error' | 'stopped';
  revision: number;
  text?: string;
  progress?: number;
};

type DictationBridge = {
  requestLiveMediaPermissions?: () => Promise<{ microphone?: string }>;
  showMicrophonePermissionHelp?: () => Promise<boolean>;
  startSpeechDictation: (language: string, sessionId: string, modelId?: string) => Promise<{ started: boolean; cancelled?: boolean; error?: string }>;
  stopSpeechDictation: (sessionId: string, discard?: boolean) => Promise<boolean>;
  pushSpeechDictationAudio: (pcm: ArrayBuffer, sessionId: string, revision: number) => void;
  resetSpeechDictation: (sessionId: string, revision: number) => void;
  onSpeechDictationEvent: (listener: (event: DictationEvent) => void) => () => void;
};

type Recording = {
  api: DictationBridge;
  id: string;
  owner: string;
  phase: Exclude<DictationPhase, 'idle'>;
  revision: number;
  base: string;
  rendered: string;
  capture?: ReturnType<typeof createDictationCapture>;
  finishTimer?: ReturnType<typeof setTimeout>;
};

function getBridge() {
  return (window as Window & { electronAPI?: DictationBridge }).electronAPI;
}

export function useLocalDictation(options: {
  getOwner: () => string | null;
  getText: () => string;
  onText: (value: string) => void;
  onError: (message: string) => void;
}) {
  const callbacks = useRef(options);
  callbacks.current = options;
  const session = useRef<Recording | null>(null);
  const mounted = useRef(false);
  const audioLevel = useRef(0);
  const [status, setStatus] = useState<{ phase: DictationPhase; message?: string; progress?: number }>(IDLE);

  const clear = useCallback((active: Recording) => {
    if (session.current !== active) return false;
    session.current = null;
    audioLevel.current = 0;
    clearTimeout(active.finishTimer);
    active.capture?.stop();
    if (mounted.current) setStatus(IDLE);
    return true;
  }, []);

  const stop = useCallback((discard = true) => {
    const active = session.current;
    if (!active || (active.phase === 'finishing' && !discard)) return;
    if (discard || active.phase === 'starting') {
      clear(active);
      void active.api.stopSpeechDictation(active.id, true).catch(() => {});
      return;
    }

    active.phase = 'finishing';
    setStatus({ phase: 'finishing' });
    active.finishTimer = setTimeout(() => {
      if (!clear(active)) return;
      void active.api.stopSpeechDictation(active.id, true).catch(() => {});
      callbacks.current.onError('Transcription took too long. Your existing text is kept. Try the microphone again.');
    }, DICTATION_FINISH_TIMEOUT_MS);

    void (async () => {
      try {
        // Send the last PCM packet before asking the engine to drain the session.
        await active.capture?.finish();
        if (session.current !== active) return;
        // The stopped event follows the final text. An IPC reply can arrive
        // before that event is delivered to the renderer.
        if (!await active.api.stopSpeechDictation(active.id)) clear(active);
      } catch {
        if (session.current !== active) return;
        stop();
        callbacks.current.onError('Could not finish transcription. Your existing text is kept. Try the microphone again.');
      }
    })();
  }, [clear]);

  const owns = useCallback((active: Recording) => {
    if (session.current !== active) return false;
    if (callbacks.current.getOwner() === active.owner) return true;
    stop();
    return false;
  }, [stop]);

  const cancel = useCallback(() => {
    const active = session.current;
    if (!active || !owns(active)) return;
    const draft = callbacks.current.getText();
    stop();
    if (draft === active.rendered && draft !== active.base) callbacks.current.onText(active.base);
  }, [owns, stop]);

  const reset = useCallback((value: string) => {
    const active = session.current;
    if (!active || !owns(active) || value === active.rendered) return;
    active.base = value;
    active.rendered = value;
    active.revision++;
    active.capture?.reset(active.revision);
    active.api.resetSpeechDictation(active.id, active.revision);
  }, [owns]);

  useEffect(() => {
    mounted.current = true;
    const unsubscribe = getBridge()?.onSpeechDictationEvent?.(event => {
      const active = session.current;
      if (!active || event.sessionId !== active.id || !owns(active)) return;
      switch (event.type) {
        case 'loading':
          if (active.phase === 'starting') setStatus({ phase: 'starting', message: event.text, progress: event.progress });
          break;
        case 'capture-limit':
          stop(false);
          break;
        case 'error':
          stop();
          callbacks.current.onError(event.text || 'Local dictation stopped. Try the microphone again.');
          break;
        case 'stopped':
          clear(active);
          break;
        case 'partial':
        case 'final': {
          if (event.revision !== active.revision) return;
          const draft = callbacks.current.getText();
          if (draft !== active.rendered) { reset(draft); return; }
          const text = event.text?.trim();
          const separator = active.base && !/\s$/.test(active.base) ? ' ' : '';
          const next = text ? active.base + separator + text : active.base;
          if (next === active.rendered) return;
          active.rendered = next;
          callbacks.current.onText(next);
          break;
        }
      }
    });
    return () => {
      mounted.current = false;
      unsubscribe?.();
      stop();
    };
  }, [clear, owns, reset, stop]);

  useEffect(() => {
    if (session.current) owns(session.current);
  });

  const toggle = useCallback(async () => {
    if (session.current) { stop(false); return; }
    const api = getBridge();
    if (!api?.startSpeechDictation || !api.pushSpeechDictationAudio || !api.stopSpeechDictation || !api.resetSpeechDictation || !api.onSpeechDictationEvent) {
      callbacks.current.onError('Local microphone dictation is available in the EterX desktop app.');
      return;
    }
    const owner = callbacks.current.getOwner();
    if (owner === null) return;
    const base = callbacks.current.getText();
    const active: Recording = { api, id: crypto.randomUUID(), owner, phase: 'starting', revision: 0, base, rendered: base };
    session.current = active;
    setStatus({ phase: 'starting' });

    try {
      const capture = createDictationCapture((pcm, revision) => {
        if (!owns(active)) return;
        const samples = new Int16Array(pcm);
        let energy = 0;
        for (const sample of samples) energy += sample * sample;
        audioLevel.current = samples.length ? Math.min(1, Math.sqrt(energy / samples.length) / 3600) : 0;
        api.pushSpeechDictationAudio(pcm, active.id, revision);
      }, () => {
        if (owns(active)) stop(false);
      }, message => {
        if (!owns(active)) return;
        stop();
        callbacks.current.onError(message);
      });
      active.capture = capture;
      await capture.ready;
      if (!owns(active)) return;
      const permission = await api.requestLiveMediaPermissions?.();
      if (!owns(active)) return;
      if (permission?.microphone === 'denied' || permission?.microphone === 'restricted') {
        throw new DOMException('Allow EterX to use the microphone in system settings.', 'NotAllowedError');
      }

      await appStorageReady;
      if (!owns(active)) return;
      let settings: Record<string, unknown> | null = null;
      try { settings = JSON.parse(appStorage.getItem('eterx_settings') || '{}'); } catch {}
      const model = typeof settings?.dictationModel === 'string' ? settings.dictationModel : undefined;
      const language = typeof settings?.dictationLanguage === 'string' ? settings.dictationLanguage : 'auto';
      const device = typeof settings?.microphoneDeviceId === 'string' ? settings.microphoneDeviceId : 'default';
      const result = await api.startSpeechDictation(language, active.id, model);
      if (!owns(active)) {
        void api.stopSpeechDictation(active.id, true).catch(() => {});
        return;
      }
      if (result?.cancelled) { stop(); return; }
      if (!result?.started) throw new Error(result?.error || 'Local dictation could not start.');
      api.resetSpeechDictation(active.id, active.revision);
      if (await capture.start(device) && owns(active)) {
        active.phase = 'listening';
        setStatus({ phase: 'listening' });
      }
    } catch (error) {
      if (!owns(active)) return;
      stop();
      if (error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name)) {
        if (await api.showMicrophonePermissionHelp?.().catch(() => false)) return;
        if (mounted.current) callbacks.current.onError('Allow EterX to use the microphone in system settings.');
        return;
      }
      if (error instanceof DOMException && error.name === 'NotFoundError') {
        callbacks.current.onError('No microphone was found. Connect a microphone and try again.');
      } else if (error instanceof DOMException && error.name === 'NotReadableError') {
        callbacks.current.onError('Could not open the microphone. Check the selected device in Settings → General.');
      } else {
        callbacks.current.onError(error instanceof Error ? error.message : 'Local dictation could not start.');
      }
    }
  }, [owns, stop]);

  return { ...status, audioLevel, toggle, cancel, stop, reset };
}

export type DictationControls = Pick<ReturnType<typeof useLocalDictation>, 'phase' | 'message' | 'progress' | 'audioLevel' | 'cancel'>;
