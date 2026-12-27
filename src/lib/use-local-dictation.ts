'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { appStorage, appStorageReady } from './client-storage';
import { dictationDraft, paintDictation, prepareDictationPaint, readDictationSelection, type DictationPaint } from './dictation-text';
import { createDictationCapture, DICTATION_FINISH_TIMEOUT_MS, microphoneIssue, requireMicrophonePermission, type DictationPhase, type MicrophoneIssue } from './microphone';

const IDLE = { phase: 'idle' } as const;

type DictationEvent = {
  sessionId: string;
  type: 'loading' | 'capture-ready' | 'ready' | 'processing' | 'capture-limit' | 'partial' | 'final' | 'error' | 'stopped';
  revision: number;
  text?: string;
  progress?: number;
  completed?: boolean;
};

type DictationBridge = {
  requestLiveMediaPermissions?: () => Promise<{ microphone?: string }>;
  startSpeechDictation: (language: string, sessionId: string, modelId?: string) => Promise<{ started: boolean; cancelled?: boolean; permission?: string; error?: string }>;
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
  selection: ReturnType<typeof readDictationSelection>;
  caret?: number;
  heardAudio: boolean;
  listeningSince?: number;
  silent?: boolean;
  disconnected?: boolean;
  beginCapture?: () => void;
  engineReady?: Promise<void>;
  finishForSend?: () => void;
  capture?: ReturnType<typeof createDictationCapture>;
  finishTimer?: ReturnType<typeof setTimeout>;
};

function getBridge() {
  return (window as Window & { electronAPI?: DictationBridge }).electronAPI;
}

export function useLocalDictation(options: {
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  getOwner: () => string | null;
  getText: () => string;
  onText: (value: string) => void;
  onError: (message: string) => void;
}) {
  const callbacks = useRef(options);
  callbacks.current = options;
  const session = useRef<Recording | null>(null);
  const pendingSend = useRef<Recording | null>(null);
  const mounted = useRef(false);
  const audioLevel = useRef(0);
  const ownInput = useRef<HTMLTextAreaElement>(null);
  const inputRef = options.inputRef ?? ownInput;
  const paint = useRef<DictationPaint | null>(null);
  const clearMotion = useRef<(() => void) | undefined>(undefined);
  const [status, setStatus] = useState<{
    phase: DictationPhase; message?: string; progress?: number; issue?: MicrophoneIssue; owner?: string;
  }>(IDLE);

  const presentDraft = useCallback((input: HTMLTextAreaElement) => {
    const next = paint.current;
    clearMotion.current?.();
    clearMotion.current = undefined;
    if (!next || input !== next.input || input.value !== next.value) return;
    paint.current = null;
    clearMotion.current = paintDictation(next);
  }, []);

  const dismissIssue = useCallback(() => {
    setStatus(current => current.issue ? IDLE : current);
  }, []);

  const clear = useCallback((active: Recording, completed = false) => {
    if (session.current !== active) return false;
    session.current = null;
    audioLevel.current = 0;
    clearTimeout(active.finishTimer);
    active.beginCapture?.();
    active.capture?.stop();
    if (completed && active.finishForSend) pendingSend.current = active;
    if (mounted.current) setStatus(IDLE);
    return true;
  }, []);

  const stop = useCallback((discard = true) => {
    if (discard) {
      pendingSend.current = null;
      paint.current = null;
      clearMotion.current?.();
    }
    const active = session.current;
    if (!active) {
      if (mounted.current) dismissIssue();
      return;
    }
    if (active.phase === 'finishing' && !discard) return;
    if (discard || active.phase === 'starting') {
      clear(active);
      void active.api.stopSpeechDictation(active.id, true).catch(() => {});
      return;
    }

    active.phase = 'finishing';
    const duration = active.listeningSince === undefined ? 0 : performance.now() - active.listeningSince;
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
        active.silent = duration >= 1500 && !active.heardAudio;
        // Capture can finish while the native model is still loading. The
        // desktop already has the audio, so wait for it to be ready to drain.
        await active.engineReady;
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
  }, [clear, dismissIssue]);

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
    if (draft === active.rendered && draft !== active.base) {
      const input = inputRef.current;
      if (input) paint.current = {
        input, value: active.base, selection: active.selection, follow: false,
        scrollTop: input.scrollTop, revealStart: 0, revealEnd: 0,
      };
      callbacks.current.onText(active.base);
    }
  }, [inputRef, owns, stop]);

  // Only an explicit Send waits for the final transcript. Cancellation,
  // editing, switching chats or a different recorder taking over cancels it.
  const finishForSend = useCallback((send: () => void) => {
    const active = session.current;
    if (!active || active.phase !== 'listening' || !owns(active)) return;
    active.finishForSend = send;
    stop(false);
  }, [owns, stop]);

  const reset = useCallback((value: string) => {
    const active = session.current;
    if (!active || !owns(active) || value === active.rendered) return;
    clearMotion.current?.();
    paint.current = null;
    active.finishForSend = undefined;
    active.base = value;
    active.rendered = value;
    active.selection = readDictationSelection(inputRef.current, value);
    active.caret = undefined;
    active.revision++;
    active.capture?.reset(active.revision);
    active.api.resetSpeechDictation(active.id, active.revision);
  }, [inputRef, owns]);

  useEffect(() => {
    mounted.current = true;
    const unsubscribe = getBridge()?.onSpeechDictationEvent?.(event => {
      const active = session.current;
      if (!active || event.sessionId !== active.id || !owns(active)) return;
      switch (event.type) {
        case 'loading':
          if (active.phase === 'starting') setStatus({ phase: 'starting', message: event.text, progress: event.progress });
          break;
        case 'capture-ready':
        case 'ready':
          active.beginCapture?.();
          break;
        case 'capture-limit':
          stop(false);
          break;
        case 'error':
          stop();
          callbacks.current.onError(event.text || 'Local dictation stopped. Try the microphone again.');
          break;
        case 'stopped': {
          const issue = active.disconnected ? 'disconnected'
            : event.completed && active.silent && active.caret === undefined ? 'silent' : undefined;
          clear(active, Boolean(event.completed && !issue && callbacks.current.getText() === active.rendered));
          if (issue) setStatus({ ...IDLE, issue, owner: active.owner });
          break;
        }
        case 'partial':
        case 'final': {
          if (event.revision !== active.revision) return;
          const draft = callbacks.current.getText();
          if (draft !== active.rendered) { reset(draft); return; }
          const text = event.text?.trim();
          if (!text) return;
          const next = dictationDraft(active.base, active.selection, text);
          if (next.value === active.rendered) return;
          const input = inputRef.current;
          if (input) {
            const selection = active.caret === undefined ? active.selection : { start: active.caret, end: active.caret };
            paint.current = prepareDictationPaint(input, active.rendered, selection, next);
          }
          active.caret = next.caret;
          active.rendered = next.value;
          callbacks.current.onText(next.value);
          break;
        }
      }
    });
    return () => {
      mounted.current = false;
      unsubscribe?.();
      stop();
    };
  }, [clear, inputRef, owns, reset, stop]);

  useEffect(() => {
    if (session.current) owns(session.current);
    if (status.issue && callbacks.current.getOwner() !== status.owner) dismissIssue();
    const pending = pendingSend.current;
    if (pending && status.phase === 'idle') {
      pendingSend.current = null;
      if (!session.current && callbacks.current.getOwner() === pending.owner && callbacks.current.getText() === pending.rendered) {
        pending.finishForSend?.();
      }
    }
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
    const active: Recording = {
      api, id: crypto.randomUUID(), owner, phase: 'starting', revision: 0, base, rendered: base,
      selection: readDictationSelection(inputRef.current, base), heardAudio: false,
    };
    session.current = active;
    setStatus({ phase: 'starting' });

    try {
      const capture = createDictationCapture((pcm, revision, rms) => {
        if (!owns(active)) return;
        if (rms >= 0.0005) active.heardAudio = true;
        audioLevel.current = Math.min(1, rms * 9);
        api.pushSpeechDictationAudio(pcm, active.id, revision);
      }, () => {
        if (!owns(active) || active.phase === 'finishing') return;
        active.disconnected = true;
        stop(false);
        if (active.phase === 'starting') setStatus({ ...IDLE, issue: 'disconnected', owner });
      }, message => {
        if (!owns(active)) return;
        stop();
        callbacks.current.onError(message);
      });
      active.capture = capture;
      await Promise.all([
        capture.ready,
        appStorageReady,
        api.requestLiveMediaPermissions?.().then(result => requireMicrophonePermission(result?.microphone)),
      ]);
      if (!owns(active)) return;
      let settings: Record<string, unknown> | null = null;
      try { settings = JSON.parse(appStorage.getItem('eterx_settings') || '{}'); } catch {}
      const model = typeof settings?.dictationModel === 'string' ? settings.dictationModel : undefined;
      const language = typeof settings?.dictationLanguage === 'string' ? settings.dictationLanguage : 'auto';
      const device = typeof settings?.microphoneDeviceId === 'string' ? settings.microphoneDeviceId : 'default';
      const captureReady = new Promise<void>(resolve => { active.beginCapture = resolve; });
      active.engineReady = api.startSpeechDictation(language, active.id, model).then(result => {
        if (!owns(active)) {
          void api.stopSpeechDictation(active.id, true).catch(() => {});
          return;
        }
        if (result?.cancelled) { stop(); return; }
        requireMicrophonePermission(result?.permission);
        if (!result?.started) throw new Error(result?.error || 'Local dictation could not start.');
        active.beginCapture?.();
      });
      // A user may have edited the draft during permission or storage setup.
      if (active.revision) api.resetSpeechDictation(active.id, active.revision);
      await Promise.all([active.engineReady, captureReady.then(async () => {
        if (!owns(active)) return;
        if (await capture.start(device) && owns(active)) {
          active.listeningSince = performance.now();
          active.phase = 'listening';
          setStatus({ phase: 'listening' });
        }
      })]);
    } catch (error) {
      if (!owns(active)) return;
      stop();
      const issue = microphoneIssue(error);
      if (issue) setStatus({ ...IDLE, issue, owner });
      else callbacks.current.onError(error instanceof Error ? error.message : 'Local dictation could not start.');
    }
  }, [inputRef, owns, stop]);

  return { ...status, inputRef, presentDraft, audioLevel, toggle, cancel, stop, reset, dismissIssue, finishForSend };
}

export type DictationControls = Pick<ReturnType<typeof useLocalDictation>,
  'phase' | 'message' | 'progress' | 'inputRef' | 'presentDraft' | 'audioLevel' | 'cancel' | 'issue' | 'dismissIssue' | 'finishForSend'>;

// Re-enter the ordinary submit path after React has committed the final draft,
// so model, network, attachment and chat ownership guards all run afresh.
export function useDictationSubmit({ phase, finishForSend }: DictationControls, submit: () => void) {
  const latest = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    latest.current = submit;
    return () => { latest.current = null; };
  }, [submit]);
  return useCallback(() => {
    if (phase === 'listening') finishForSend(() => latest.current?.());
    else if (phase === 'idle') latest.current?.();
  }, [phase, finishForSend]);
}
