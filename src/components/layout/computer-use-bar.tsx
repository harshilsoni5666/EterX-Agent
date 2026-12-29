'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowUp, CircleAlert, ExternalLink, Mic, MicOff, Pause, SlidersHorizontal, Square, Volume2, VolumeX, X } from 'lucide-react';
import { appStorage, appStorageReady, subscribeAppStorageKeys } from '../../lib/client-storage';
import { asksForDesktopGuidance, refersToLastDesktopTurn, normalizeComputerControl, parseDesktopModel, type ComputerControl, type ComputerTaskEvent, type ComputerCommand } from '../../lib/computer-control';
import { computerCommandWriter, stopComputerTask, streamComputerTask, type ActiveComputerTask } from '../../lib/computer-task-stream';
import { ComputerVoice } from '../../lib/computer-voice';
import { useDictationSubmit, useLocalDictation } from '../../lib/use-local-dictation';
import dynamic from 'next/dynamic';
import { ComputerUseLogo } from '../ui/computer-use-logo';
import { useComputerAccess } from './use-computer-access';
import styles from './computer-use-bar.module.css';

const SETTINGS_KEY = 'eterx_settings';
const BAR_MODEL = 'eterx_computer_bar_model';
const BAR_STARTED = 'eterx_computer_bar_started';
const BarModelPicker = dynamic(() => import('./computer-model-picker').then(module => module.BarModelPicker), {
  ssr: false, loading: () => <span>Loading models…</span>,
});

type AgentActivity = { id: string; title: string };
type ComputerBarApi = {
  armComputerBarTask?: (id: string) => Promise<boolean>;
  onComputerBarAgent?: (callback: (activity: AgentActivity | null) => void) => () => void;
  stopComputerBarAgent?: (id: string) => void;
  closeComputerBar?: () => Promise<{ open?: boolean }>;
  focusMainFromComputerBar?: (tab?: string) => Promise<boolean>;
  resizeComputerBar?: (options: { width: number; height: number }) => void;
  moveComputerBar?: (pos: { x: number; y: number }) => void;
  setComputerBarRunning?: (running: boolean, focus?: boolean) => void;
  stopComputerBarTask?: (id: string) => void;
  clearComputerMarks?: () => void;
  computerBarInteraction?: () => void;
  onComputerBarShortcut?: (callback: (key: string) => void) => () => void;
  onComputerBarPause?: (callback: () => void) => () => void;
};

function getBarApi(): ComputerBarApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as Window & { electronAPI?: ComputerBarApi }).electronAPI;
}

function readSettingsRaw(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(appStorage.getItem(SETTINGS_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readComputerControl(): ComputerControl {
  return normalizeComputerControl(readSettingsRaw().computerControl as Partial<ComputerControl> | undefined);
}

function readSavedLiveModel() {
  return readComputerControl().liveModel;
}

const subscribeSettings = (notify: () => void) => subscribeAppStorageKeys([SETTINGS_KEY], notify);

// The native window follows the pill's measured size. Only animate its
// contents, so a pulse never resizes the window or moves its hit targets.
function Presence({ state, audio, dictation }: {
  state: 'connecting' | 'listening' | 'working' | 'speaking';
  audio: React.RefObject<ComputerVoice | null>;
  dictation: React.RefObject<number>;
}) {
  const surface = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const node = surface.current;
    if (!node || (state !== 'listening' && state !== 'speaking')) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let frame = 0;
    let level = 0;
    let last = 0;
    const draw = (time: number) => {
      if (!reduced.matches && time - last >= 32) {
        last = time;
        const sample = audio.current?.level() ?? dictation.current;
        level += (sample - level) * (sample > level ? 0.58 : 0.17);
        node.style.setProperty('--energy', level.toFixed(3));
      }
      if (!reduced.matches) frame = requestAnimationFrame(draw);
    };
    const restart = () => {
      cancelAnimationFrame(frame);
      node.style.removeProperty('--energy');
      if (!reduced.matches) frame = requestAnimationFrame(draw);
    };
    restart();
    reduced.addEventListener('change', restart);
    return () => {
      cancelAnimationFrame(frame);
      reduced.removeEventListener('change', restart);
      node.style.removeProperty('--energy');
    };
  }, [audio, dictation, state]);

  return <span ref={surface} className={styles.presence} data-state={state} aria-hidden="true">
    <span className={styles.plasma} />
    <span className={styles.lens} />
    <ComputerUseLogo size={62} className={styles.mark} />
  </span>;
}

function taskTitle(value: string) {
  return value.split('\n')[0].trim().replace(/\s+/g, ' ').replace(/[.!]+$/, '').slice(0, 140);
}

export function ComputerUseBar() {
  const [hydrated, setHydrated] = useState(false);
  const savedModel = useSyncExternalStore(subscribeSettings, readSavedLiveModel, () => 'auto');
  const previous = useRef<{ question: string; answer: string; selection: string; at: number } | null>(null);
  const questionRef = useRef('');
  const [selectionOverride, setSelectionOverride] = useState<string | null>(null);
  const selection = selectionOverride ?? savedModel;

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sessionStarted, setSessionStarted] = useState(false);
  const [agent, setAgent] = useState<AgentActivity | null>(null);
  const [attached, setAttached] = useState(false);
  // The server resolves the selected model on launch. Only enumerate other
  // providers when the user actually opens the picker.
  const { native: nativeStatus } = useComputerAccess(attached && !agent);
  const selectedModel = parseDesktopModel(selection);
  const inputKind = selectedModel?.kind;
  const [work, setWork] = useState('');
  const stepCount = useRef(0);
  const [goal, setGoal] = useState('');
  const [event, setEvent] = useState<ComputerTaskEvent>();
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);
  const [phase, setPhase] = useState<'connecting' | 'ready' | 'pausing' | 'paused'>('connecting');
  const paused = phase === 'paused';
  const [voice, setVoice] = useState(false);
  const [observationOnly, setObservationOnly] = useState(false);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [muted, setMuted] = useState(false);
  const [micIssue, setMicIssue] = useState('');
  const [quiet, setQuiet] = useState(false);
  const [caption, setCaption] = useState('');
  const [pauseKey, setPauseKey] = useState('');
  const audioRef = useRef<ComputerVoice | null>(null);
  const quietRef = useRef(false);
  const mutedRef = useRef(false);
  const focusOnPause = useRef(false);
  const sendRef = useRef<((command: ComputerCommand) => void) | null>(null);
  const [responseDismissed, setResponseDismissed] = useState(false);

  const typingLive = running && voice && muted && phase === 'ready' && !work && !speaking;
  const showInput = !agent && (!running || paused || typingLive);
  const shellRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<ActiveComputerTask | null>(null);
  const textRef = useRef('');
  const pendingText = useRef<string | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const dragFrameRef = useRef<number | null>(null);

  useEffect(() => {
    document.documentElement.style.backgroundColor = 'transparent';
    document.body.style.backgroundColor = 'transparent';
    document.documentElement.style.background = 'none';
    document.body.style.background = 'none';
    // A reload may remount React during the same native window's lifetime.
    // A new BrowserWindow has a fresh sessionStorage and can choose a model.
    try { if (sessionStorage.getItem(BAR_STARTED)) setSessionStarted(true); } catch { /* Keep local state. */ }
    const badge = new Image();
    badge.src = '/icons/ui/computer-use-badge.png';
    let cancelled = false;
    const offAgent = getBarApi()?.onComputerBarAgent?.(activity => {
      if (activity) {
        setDrawerOpen(false);
        setSessionStarted(true);
        setResponseDismissed(true);
      }
      setAgent(activity);
      setAttached(true);
    });
    if (!offAgent) setAttached(true);
    void appStorageReady.finally(() => {
      if (cancelled) return;
      setSelectionOverride(appStorage.getItem(BAR_MODEL));
      setHydrated(true);
    });
    return () => {
      cancelled = true;
      offAgent?.();
      if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current);
    };
  }, []);

  const updateText = useCallback((value: string) => {
    textRef.current = value;
    setGoal(value);
    setError('');
    if (value) setMicIssue('');
  }, []);

  const dictation = useLocalDictation({
    getOwner: () => 'eterx-computer-bar',
    getText: () => textRef.current,
    onText: updateText,
    onError: message => {
      setError(message);
      setResponseDismissed(false);
    },
  });

  useEffect(() => {
    if (sessionStarted) {
      try { sessionStorage.setItem(BAR_STARTED, '1'); } catch { /* Keep local state. */ }
    }
  }, [sessionStarted]);

  useEffect(() => {
    if (agent && dictation.phase !== 'idle') dictation.cancel();
  }, [agent, dictation.phase, dictation.cancel]);

  useLayoutEffect(() => {
    const input = dictation.inputRef.current;
    if (!input) return;
    dictation.presentDraft(input);
    input.style.height = 'auto';
    input.style.height = `${Math.min(72, Math.max(24, input.scrollHeight))}px`;
  }, [goal, showInput, dictation.phase, dictation.inputRef, dictation.presentDraft]);

  useEffect(() => {
    if (!hydrated || !showInput || drawerOpen || dictation.phase !== 'idle') return;
    const timer = window.setTimeout(() => dictation.inputRef.current?.focus(), 40);
    return () => window.clearTimeout(timer);
  }, [hydrated, showInput, drawerOpen, dictation.phase, dictation.inputRef]);

  useEffect(() => {
    if (!running || phase !== 'ready') return;
    getBarApi()?.setComputerBarRunning?.(!typingLive, typingLive);
  }, [running, phase, typingLive]);

  useLayoutEffect(() => {
    // The input unmounts while connecting. Escape should still work before
    // the native screen indicator has installed the global stop shortcut.
    if (running && phase === 'connecting') shellRef.current?.focus({ preventScroll: true });
  }, [running, phase]);

  const release = useCallback(() => {
    focusOnPause.current = false;
    // Also discard an unused launch request if model resolution failed.
    if (activeRef.current) getBarApi()?.stopComputerBarTask?.(activeRef.current.id);
    activeRef.current = null;
    pendingText.current = null;
    sendRef.current = null;
    audioRef.current?.close();
    audioRef.current = null;
    setVoice(false);
    setListening(false);
    setSpeaking(false);
    setMicIssue('');
    setWork('');
    setMuted(mutedRef.current = false);
    setRunning(false);
    setPhase('connecting');
    setCaption('');
    getBarApi()?.setComputerBarRunning?.(false);
  }, []);

  const stopTask = useCallback(() => {
    const task = activeRef.current;
    if (!task) return;
    release();
    stopComputerTask(task);
  }, [release]);

  useEffect(() => {
    const onPageHide = () => stopTask();
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      stopTask();
    };
  }, [stopTask]);

  useEffect(() => {
    if (paused) {
      getBarApi()?.setComputerBarRunning?.(false, focusOnPause.current);
      focusOnPause.current = false;
    }
  }, [paused]);

  useLayoutEffect(() => {
    const node = shellRef.current;
    if (!node) return;
    let lastWidth = 0;
    let lastHeight = 0;
    const pushSize = () => {
      const api = getBarApi();
      if (!api?.resizeComputerBar) return;
      const rect = node.getBoundingClientRect();
      const width = Math.ceil(rect.width), height = Math.ceil(rect.height);
      if (!width || !height || (width === lastWidth && height === lastHeight)) return;
      lastWidth = width;
      lastHeight = height;
      api.resizeComputerBar({ width, height });
    };
    pushSize();
    const observer = new ResizeObserver(pushSize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const supportsVoice = inputKind === 'video' || inputKind === 'realtime';
  const viewOnly = !nativeStatus?.ready && nativeStatus?.recording === true;
  const nativeReady = nativeStatus?.ready || (viewOnly && (asksForDesktopGuidance(goal) || (!goal.trim() && supportsVoice)));
  const connectionIssue = !hydrated || !nativeStatus ? ''
    : !nativeReady ? nativeStatus.message : !inputKind ? 'Choose an available computer model.' : '';
  const isDictating = dictation.phase !== 'idle';
  const canStart = Boolean(hydrated && nativeReady && inputKind && goal.trim() && goal.length <= 2000);

  const startTask = useCallback(async (talk = false) => {
    const prompt = textRef.current.trim();
    if ((!talk && !prompt) || prompt.length > 2000 || activeRef.current) return;
    if (!hydrated || !nativeReady || !inputKind || (talk && !supportsVoice)) {
      setResponseDismissed(false);
      setError(connectionIssue || 'Choose a connected model in Computer settings.');
      return;
    }
    const task: ActiveComputerTask = { id: crypto.randomUUID(), controller: new AbortController(), voice: talk,
      guide: viewOnly || (!talk && asksForDesktopGuidance(prompt)) };
    setObservationOnly(Boolean(task.guide));
    const prior = previous.current;
    let request = prompt;
    if (prior?.selection === selection && Date.now() - prior.at < 180000 && refersToLastDesktopTurn(prompt)) {
      const context = '\n\nEarlier exchange for reference only. Verify the current screen before acting.\n'
        + JSON.stringify({ question: prior.question.slice(0, 500), answer: prior.answer.slice(0, 400) });
      if (prompt.length + context.length <= 2000) request += context;
    }
    questionRef.current = prompt;
    stepCount.current = 0;
    setWork(taskTitle(prompt));
    previous.current = null;
    activeRef.current = task;
    setPhase('connecting');
    setVoice(talk);
    setMuted(mutedRef.current = false);
    setCaption('');
    setDrawerOpen(false);
    setResponseDismissed(false);
    setRunning(true);
    setError('');
    setEvent({ type: 'progress', message: 'Preparing desktop access…', steps: 0, frames: 0 });
    const failed = (failure: Error) => {
      if (activeRef.current !== task) return;
      stopTask();
      setEvent(undefined);
      setError(failure.message);
      setResponseDismissed(false);
    };
    try {
      const send = computerCommandWriter(task, failed);
      sendRef.current = send;
      if (talk) {
        const settings = readSettingsRaw();
        const provider = inputKind === 'video' ? 'agent-live-convo' : 'openai-realtime';
        if (settings.liveConvoProvider === provider && typeof settings.liveConvoVoice === 'string') {
          task.voiceName = settings.liveConvoVoice;
        }
        audioRef.current = new ComputerVoice({
          send, failed, listening: setListening, speaking: setSpeaking,
          microphoneUnavailable: reason => {
            if (activeRef.current !== task) return;
            setMuted(mutedRef.current = true);
            setMicIssue(reason + ' Type here or try the microphone again.');
            setResponseDismissed(false);
          },
          input: typeof settings.microphoneDeviceId === 'string' ? settings.microphoneDeviceId : undefined,
          output: typeof settings.audioOutputDeviceId === 'string' ? settings.audioOutputDeviceId : undefined,
        });
      }
      task.onSession = value => {
        if (activeRef.current !== task) return;
        const audio = audioRef.current;
        if (value.kind === 'ready') {
          setSessionStarted(true);
          setPhase('ready');
          updateText('');
          dictation.reset('');
          if (talk && !mutedRef.current) void audio?.unmute(value.rate);
        } else if (value.kind === 'clear') {
          getBarApi()?.clearComputerMarks?.();
        } else if (value.kind === 'paused') {
          audio?.mute(false);
          audio?.interrupt();
          getBarApi()?.clearComputerMarks?.();
          setPhase('paused');
          setWork('');
          setCaption('');
          // Keep an unsent draft across inactivity, takeover and a voice
          // turn which raced submission. Never replay it automatically.
          pendingText.current = null;
        } else if (value.kind === 'caption') {
          if (value.speaker === 'user') {
            if (pendingText.current === value.text) {
              pendingText.current = null;
              updateText('');
              dictation.reset('');
            }
            questionRef.current = value.text;
            setWork(taskTitle(value.text));
            setCaption('');
          } else {
            if (questionRef.current) previous.current = { question: questionRef.current, answer: value.text, selection, at: Date.now() };
            setCaption(value.text);
            setResponseDismissed(false);
          }
        } else if (value.kind === 'working') {
          setWork(current => current || 'Working');
        } else if (value.kind === 'listening') {
          setWork('');
        } else if (value.kind === 'interrupted') {
          audio?.interrupt(true);
          setWork('');
          setCaption('');
        } else if (value.kind === 'audio' && !quietRef.current) {
          audio?.play(value.data, value.rate, value.item);
        }
      };
      const armed = await getBarApi()?.armComputerBarTask?.(task.id);
      if (activeRef.current !== task) return;
      if (!armed) throw Error('Reopen the floating bar in the updated EterX desktop app.');
      await streamComputerTask(task, request, selection, value => {
        if (activeRef.current === task) {
          if (value.type === 'result' && value.stopped) {
            updateText('');
            setEvent(undefined);
            setResponseDismissed(true);
            return;
          }
          if (value.type === 'result' && value.success && questionRef.current) {
            previous.current = { question: questionRef.current, answer: value.message, selection, at: Date.now() };
          }
          if (value.type === 'progress') {
            // Background video heartbeats reuse the last step. They must not
            // switch a completed turn from Listening back to Working.
            if (value.steps === stepCount.current && value.frames > 1) return;
            if (value.steps > stepCount.current) {
              stepCount.current = value.steps;
              setWork(taskTitle(questionRef.current) || taskTitle(value.message) || 'Working');
            }
          } else if (value.success) {
            updateText('');
          }
          setEvent(value);
          setResponseDismissed(false);
        }
      });
    } catch (failure) {
      if (!task.controller.signal.aborted) failed(failure instanceof Error ? failure : Error('Computer Use stopped.'));
    } finally {
      if (activeRef.current === task) {
        task.controller.abort();
        release();
      }
    }
  }, [hydrated, connectionIssue, nativeReady, selection, viewOnly, supportsVoice, stopTask, release, updateText, dictation.reset, inputKind]);

  const pause = useCallback(() => {
    if (phase !== 'ready' || !sendRef.current) return;
    focusOnPause.current = true;
    setPhase('pausing');
    getBarApi()?.clearComputerMarks?.();
    audioRef.current?.mute(false);
    audioRef.current?.interrupt();
    sendRef.current({ kind: 'pause' });
  }, [phase]);

  useEffect(() => getBarApi()?.onComputerBarPause?.(pause), [pause]);
  useEffect(() => getBarApi()?.onComputerBarShortcut?.(setPauseKey), []);

  const resume = (useMic = false) => {
    const text = textRef.current.trim();
    if (!paused || (!text && (!voice || (!useMic && mutedRef.current)))) return;
    if (useMic) setMuted(mutedRef.current = false);
    if (text) questionRef.current = text;
    setWork(taskTitle(text));
    setPhase('connecting');
    getBarApi()?.setComputerBarRunning?.(true);
    sendRef.current?.({ kind: 'resume', text });
  };

  function toggleMic() {
    setMicIssue('');
    if (!running) {
      setDrawerOpen(false);
      setResponseDismissed(true);
      if (supportsVoice && !isDictating) void startTask(true);
      else void dictation.toggle();
      return;
    }
    if (paused) { resume(true); return; }
    if (phase !== 'ready') return;
    mutedRef.current = !mutedRef.current;
    setMuted(mutedRef.current);
    if (mutedRef.current) audioRef.current?.mute();
    else void audioRef.current?.unmute();
  }

  function toggleQuiet() {
    quietRef.current = !quietRef.current;
    setQuiet(quietRef.current);
    if (quietRef.current) audioRef.current?.interrupt();
  }

  const submitPrompt = useDictationSubmit(dictation, () => {
    if (paused) { resume(); return; }
    if (typingLive) {
      const text = textRef.current.trim();
      if (!text || text.length > 2000 || !sendRef.current || pendingText.current) return;
      pendingText.current = text;
      questionRef.current = text;
      setWork(taskTitle(text));
      setCaption('');
      getBarApi()?.setComputerBarRunning?.(true);
      sendRef.current({ kind: 'text', text });
      return;
    }
    if (!agent) void startTask();
  });

  const handleStop = () => {
    if (agent) { getBarApi()?.stopComputerBarAgent?.(agent.id); return; }
    if (isDictating) { dictation.stop(false); return; }
    stopTask();
    getBarApi()?.setComputerBarRunning?.(false, true);
    setResponseDismissed(true);
    setEvent(undefined);
    setError('');
    updateText('');
  };

  const handleHide = () => {
    if (running) handleStop();
    void getBarApi()?.closeComputerBar?.();
  };

  const handleOpenSettings = (tab?: string) => {
    void getBarApi()?.focusMainFromComputerBar?.(tab);
  };

  const handleModelChange = (nextModel: string | null) => {
    previous.current = null;
    setSelectionOverride(nextModel);
    if (nextModel) appStorage.setItem(BAR_MODEL, nextModel);
    else appStorage.removeItem(BAR_MODEL);
    setEvent(undefined);
    setError('');
  };

  const handleDragStart = (pointerEvent: React.PointerEvent<HTMLElement>) => {
    if (pointerEvent.button !== 0) return;
    const target = pointerEvent.target as HTMLElement | null;
    if (target?.closest('button, textarea, input, select, [role="listbox"]')) return;
    pointerEvent.currentTarget.setPointerCapture(pointerEvent.pointerId);
    dragRef.current = {
      pointerId: pointerEvent.pointerId,
      startX: pointerEvent.screenX,
      startY: pointerEvent.screenY,
      originX: window.screenX,
      originY: window.screenY,
      moved: false,
    };
  };

  const handleDragMove = (pointerEvent: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== pointerEvent.pointerId) return;
    const dx = pointerEvent.screenX - drag.startX;
    const dy = pointerEvent.screenY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 4) drag.moved = true;
    if (!drag.moved) return;
    const nextPos = {
      x: Math.round(drag.originX + dx),
      y: Math.round(drag.originY + dy),
    };
    if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current);
    dragFrameRef.current = requestAnimationFrame(() => {
      getBarApi()?.moveComputerBar?.(nextPos);
      dragFrameRef.current = null;
    });
  };

  const handleDragEnd = (pointerEvent: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== pointerEvent.pointerId) return;
    dragRef.current = null;
    if (pointerEvent.currentTarget.hasPointerCapture(pointerEvent.pointerId)) {
      pointerEvent.currentTarget.releasePointerCapture(pointerEvent.pointerId);
    }
  };

  const modelLabel = !selectedModel ? 'Computer Use' : 'entry' in selectedModel
    ? selectedModel.entry.provider + ' · ' + selectedModel.entry.modelId
    : selectedModel.id === 'auto' ? 'Gemini Live · Auto' : selectedModel.id;
  const showPicker = hydrated && !sessionStarted && !running && !agent && !isDictating;
  const composing = showInput && !isDictating;
  const showDrawer = showPicker && drawerOpen;
  const waiting = running && (phase === 'connecting' || phase === 'pausing');
  const startingMic = voice && !muted && !listening && !speaking && !work;
  const state = agent ? 'working' : waiting || startingMic || dictation.phase === 'starting' ? 'connecting'
    : speaking ? 'speaking' : work || (running && !voice) || dictation.phase === 'finishing' ? 'working' : 'listening';
  const title = agent ? agent.title
    : isDictating ? dictation.phase === 'starting' ? 'Starting microphone' : dictation.phase === 'finishing' ? 'Transcribing' : 'Listening'
    : phase === 'pausing' ? 'Pausing' : phase === 'connecting' ? 'Connecting'
    : speaking ? 'Speaking' : work || (!voice ? 'Working' : startingMic ? 'Starting microphone' : 'Listening');
  const micLabel = paused ? 'Resume with microphone' : running ? muted ? 'Turn on microphone' : 'Mute and type'
    : supportsVoice ? 'Talk to EterX about your screen' : 'Dictate a task';
  const notice = !agent && !running && !isDictating && !showDrawer && !responseDismissed
    ? error || (event?.type === 'result' ? event.message : connectionIssue) : '';
  const failed = Boolean(error || (event?.type === 'result' && !event.success) || (!event && connectionIssue));
  const reply = running && !paused && !responseDismissed
    ? micIssue || (quiet || (!work && !speaking) ? caption : '') : '';
  const details = agent ? 'EterX is using your computer' : [
    observationOnly ? 'View only' : 'Primary display', voice ? listening ? 'Mic on' : 'Mic off' : '',
    event?.type === 'progress' && event.steps > 0 ? event.message : '', pauseKey ? pauseKey + ' to pause' : '',
  ].filter(Boolean).join(' · ');
  const sendable = Boolean(goal.trim() && (running ? goal.length <= 2000 : canStart));

  // Keep long answers and errors available for reading and copying. Let a
  // brief acknowledgment clear itself once the pointer leaves the card.
  const shortReply = !failed && !micIssue && !work && !speaking && (!voice || !quiet) ? notice || reply : '';
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell || !shortReply || shortReply.length > 180) return;
    let timer: number;
    const hold = () => window.clearTimeout(timer);
    const schedule = () => {
      hold();
      timer = window.setTimeout(() => {
        if (!window.getSelection()?.toString()) setResponseDismissed(true);
      }, 4000 + shortReply.length * 45);
    };
    if (!shell.matches(':hover')) schedule();
    shell.addEventListener('pointerenter', hold);
    shell.addEventListener('pointerleave', schedule);
    return () => {
      hold();
      shell.removeEventListener('pointerenter', hold);
      shell.removeEventListener('pointerleave', schedule);
    };
  }, [shortReply]);

  const stopButton = <button type="button" className={styles.stop} aria-label={isDictating ? 'Finish dictation' : 'Stop computer use'}
    title={isDictating ? 'Finish dictation' : 'Stop (Esc)'} onClick={handleStop}>
    <Square size={10} fill="currentColor" strokeWidth={2.5} aria-hidden="true" />
  </button>;

  return (
    <>
      <style>{`
        :root, html, body, #__next, main {
          background: transparent !important; margin: 0 !important; padding: 0 !important;
          min-height: 0 !important; overflow: hidden !important;
        }
        body::before, body::after { display: none !important; content: none !important; }
      `}</style>
      <div
        ref={shellRef}
        tabIndex={-1}
        className={styles.shell}
        style={{ visibility: attached ? 'visible' : 'hidden' }}
        data-active={!composing}
        onKeyDown={e => {
          if (e.key !== 'Escape' || e.defaultPrevented || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (running || agent) handleStop();
          else if (isDictating) dictation.cancel();
          else if (drawerOpen) setDrawerOpen(false);
          else handleHide();
        }}
        onClickCapture={() => {
          if (running && !paused) getBarApi()?.computerBarInteraction?.();
        }}
      >
        {composing ? (
          <div className={styles.composer} data-live={running} data-expanded={showDrawer}
            onPointerDown={handleDragStart} onPointerMove={handleDragMove}
            onPointerUp={handleDragEnd} onPointerCancel={handleDragEnd}>
            {running && <span className={styles.signal} data-paused={paused}
              title={paused ? 'Paused · Sharing and microphone off' : 'Screen sharing · Microphone off'} />}
            <textarea
              ref={dictation.inputRef}
              className={styles.input}
              rows={1}
              maxLength={2000}
              placeholder={paused ? 'Paused · Give new directions' : 'Control computer'}
              aria-label={paused ? 'Give EterX new directions' : 'Control computer'}
              title={running ? (paused ? 'Sharing is paused' : 'Type in this live session') : modelLabel}
              spellCheck={false}
              value={goal}
              onChange={e => {
                updateText(e.target.value);
                dictation.reset(e.target.value);
                setResponseDismissed(true);
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (sendable) submitPrompt();
                }
              }}
            />
            <div className={styles.tools}>
              {showPicker && <button type="button" className={styles.secondary} data-visible={showDrawer || Boolean(connectionIssue)}
                aria-label="Model and settings" aria-expanded={showDrawer} title={modelLabel + ' · Model and settings'}
                onClick={() => setDrawerOpen(open => !open)}>
                <SlidersHorizontal size={15} aria-hidden="true" />
              </button>}
              {(!running || voice) && <button type="button" className={styles.icon} aria-label={micLabel}
                title={micLabel} onClick={toggleMic} disabled={!hydrated || !nativeStatus}>
                <Mic size={19} strokeWidth={1.8} aria-hidden="true" />
              </button>}
              {goal.trim() && <button type="button" className={styles.send} aria-label="Send task" title="Send task (Enter)"
                disabled={!sendable} onClick={submitPrompt}>
                <ArrowUp size={17} strokeWidth={2.3} aria-hidden="true" />
              </button>}
              {running ? stopButton : <button type="button" aria-label="Close Computer Use" title="Close (Esc)"
                className={styles.close} onClick={handleHide}><X size={14} aria-hidden="true" /></button>}
            </div>
          </div>
        ) : (
          <div className={styles.active} onPointerDown={handleDragStart}
            onPointerMove={handleDragMove} onPointerUp={handleDragEnd} onPointerCancel={handleDragEnd}>
            <div className={styles.crown} title="Drag to move EterX">
              <Presence state={state} audio={audioRef} dictation={dictation.audioLevel} />
              {running && !agent && phase === 'ready' && (
                <div className={styles.quick}>
                  {voice && <button type="button" title={micLabel} aria-label={micLabel} onClick={toggleMic}>
                    {muted ? <MicOff size={15} /> : <Mic size={15} />}
                  </button>}
                  <button type="button" title="Pause sharing and type" aria-label="Pause sharing and type" onClick={pause}>
                    <Pause size={14} fill="currentColor" />
                  </button>
                  {voice && <button type="button" aria-label={quiet ? 'Hear replies' : 'Silence replies'}
                    title={quiet ? 'Hear replies' : 'Silence replies'} onClick={toggleQuiet}>
                    {quiet ? <VolumeX size={15} /> : <Volume2 size={15} />}
                  </button>}
                </div>
              )}
            </div>
            <div className={styles.pill}>
              <button type="button" className={styles.activity} disabled={Boolean(agent) || !running || phase !== 'ready'}
                aria-label={agent || isDictating || waiting ? title : state === 'listening' ? 'Mute and type' : 'Pause and give new directions'}
                title={title + '\n' + details}
                onClick={state === 'listening' ? toggleMic : pause}>
                <span role="status" aria-live="polite" aria-atomic="true">{title}</span>
              </button>
              {stopButton}
            </div>
          </div>
        )}

        {showDrawer && (
          <div className={styles.drawer}>
            <div className={styles.drawerHeader}>
              <span>Computer model</span>
              <button type="button" className={styles.link} onClick={() => handleOpenSettings('computer')}>
                Settings <ExternalLink size={12} aria-hidden="true" />
              </button>
            </div>
            <BarModelPicker selection={selection} onChange={handleModelChange} />
            {selectionOverride && <button type="button" className={styles.link} onClick={() => handleModelChange(null)}>
              Use model from Settings
            </button>}
          </div>
        )}

        {(notice || reply) && <div className={styles.answer} data-error={failed && !reply}
          role={failed && !reply ? 'alert' : 'status'}>
          {failed && !reply && <CircleAlert size={15} className={styles.alert} aria-hidden="true" />}
          <div className={styles.answerText}>
            <p>{notice || reply}</p>
            {failed && !reply && <div className={styles.links}>
              <button type="button" className={styles.link} onClick={() => handleOpenSettings('computer')}>
                Computer settings <ExternalLink size={12} aria-hidden="true" />
              </button>
              {showPicker && <button type="button" className={styles.link} onClick={() => setDrawerOpen(true)}>Choose model</button>}
            </div>}
          </div>
          <button type="button" className={styles.dismiss} aria-label="Dismiss" onClick={() => {
            setResponseDismissed(true);
            setError('');
          }}><X size={14} aria-hidden="true" /></button>
        </div>}
      </div>
    </>
  );
}
