'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowUp,
  AudioLines,
  Check,
  CircleAlert,
  ExternalLink,
  LoaderCircle,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react';
import { appStorage, appStorageReady, subscribeAppStorageKeys } from '../../lib/client-storage';
import { normalizeComputerControl, type ComputerControl, type ComputerTaskEvent } from '../../lib/computer-control';
import { stopComputerTask, streamComputerTask, type ActiveComputerTask } from '../../lib/computer-task-stream';
import { useDictationSubmit, useLocalDictation } from '../../lib/use-local-dictation';
import { ComputerModelPicker } from './computer-model-picker';
import { useComputerConnections } from './use-computer-connections';
import styles from './computer-use-bar.module.css';

const SETTINGS_KEY = 'eterx_settings';

type ComputerBarApi = {
  closeComputerBar?: () => Promise<{ open?: boolean }>;
  focusMainFromComputerBar?: (tab?: string) => Promise<boolean>;
  resizeComputerBar?: (options: { height: number }) => void;
  moveComputerBar?: (pos: { x: number; y: number }) => void;
  setComputerBarRunning?: (running: boolean) => void;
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

function persistLiveModel(nextModel: string) {
  const settings = readSettingsRaw();
  const nextControl = normalizeComputerControl({
    ...(settings.computerControl as Partial<ComputerControl> | undefined),
    liveModel: nextModel,
  });
  appStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, computerControl: nextControl }));
  void fetch('/api/settings/runtime', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { computerControl: nextControl } }),
  }).catch(() => {});
}

export function ComputerUseBar() {
  const [hydrated, setHydrated] = useState(false);
  const savedModel = useSyncExternalStore(subscribeSettings, readSavedLiveModel, () => 'auto');
  const [selectionOverride, setSelectionOverride] = useState<string | null>(null);
  const selection = selectionOverride ?? savedModel;

  const connection = useComputerConnections(hydrated, selection, hydrated);
  const [goal, setGoal] = useState('');
  const [event, setEvent] = useState<ComputerTaskEvent>();
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [responseDismissed, setResponseDismissed] = useState(false);

  const shellRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<ActiveComputerTask | null>(null);
  const textRef = useRef('');
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
    focusOnClick: boolean;
  } | null>(null);
  const dragFrameRef = useRef<number | null>(null);

  useEffect(() => {
    document.documentElement.style.backgroundColor = 'transparent';
    document.body.style.backgroundColor = 'transparent';
    document.documentElement.style.background = 'none';
    document.body.style.background = 'none';
    let cancelled = false;
    void appStorageReady.finally(() => {
      if (!cancelled) setHydrated(true);
    });
    return () => {
      cancelled = true;
      if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current);
    };
  }, []);

  const updateText = useCallback((value: string) => {
    textRef.current = value;
    setGoal(value);
    setError('');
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

  useLayoutEffect(() => {
    const input = dictation.inputRef.current;
    if (!input) return;
    dictation.presentDraft(input);
    input.style.height = 'auto';
    input.style.height = `${Math.min(72, Math.max(24, input.scrollHeight))}px`;
  }, [goal, dictation.inputRef, dictation.presentDraft]);

  useEffect(() => {
    if (!hydrated || running) return;
    const timer = window.setTimeout(() => dictation.inputRef.current?.focus(), 40);
    return () => window.clearTimeout(timer);
  }, [hydrated, running, dictation.inputRef]);

  const stopTask = useCallback(() => {
    const task = activeRef.current;
    if (!task) return;
    activeRef.current = null;
    stopComputerTask(task);
    getBarApi()?.setComputerBarRunning?.(false);
  }, []);

  useEffect(() => {
    const onPageHide = () => stopTask();
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      stopTask();
    };
  }, [stopTask]);

  useEffect(() => {
    getBarApi()?.setComputerBarRunning?.(running);
  }, [running]);

  useEffect(() => {
    const node = shellRef.current;
    if (!node) return;
    const pushSize = () => {
      const api = getBarApi();
      if (!api?.resizeComputerBar) return;
      const rect = node.getBoundingClientRect();
      if (rect.height > 0) api.resizeComputerBar({ height: Math.ceil(rect.height) });
    };
    pushSize();
    const observer = new ResizeObserver(pushSize);
    observer.observe(node);
    return () => observer.disconnect();
  }, [drawerOpen, event, error, responseDismissed, hydrated]);

  const { native: nativeStatus, current: selectedModel, error: connError, loading: connLoading } = connection;
  const connectionIssue = hydrated
    ? (!nativeStatus?.ready ? nativeStatus?.message : connError)
    : '';
  const isDictating = dictation.phase !== 'idle';
  const canStart = Boolean(
    hydrated
    && nativeStatus?.ready
    && selectedModel
    && !connError
    && !connLoading
    && goal.trim()
    && goal.length <= 2000,
  );

  const startTask = useCallback(async () => {
    const prompt = textRef.current.trim();
    if (!prompt || prompt.length > 2000 || activeRef.current) return;
    if (!nativeStatus?.ready || !selectedModel || connError || connLoading) {
      setResponseDismissed(false);
      setDrawerOpen(true);
      return;
    }
    const task: ActiveComputerTask = { id: crypto.randomUUID(), controller: new AbortController() };
    activeRef.current = task;
    setDrawerOpen(false);
    setResponseDismissed(false);
    setRunning(true);
    setError('');
    setEvent({ type: 'progress', message: 'Preparing desktop access…', steps: 0, frames: 0 });
    getBarApi()?.setComputerBarRunning?.(true);
    try {
      await streamComputerTask(task, prompt, selection, value => {
        if (activeRef.current === task) {
          setEvent(value);
          setResponseDismissed(false);
        }
      });
    } catch (failure) {
      if (activeRef.current === task) {
        setEvent(undefined);
        setError(failure instanceof Error ? failure.message : 'Computer Use stopped.');
        setResponseDismissed(false);
      }
    } finally {
      if (activeRef.current === task) {
        activeRef.current = null;
        setRunning(false);
        getBarApi()?.setComputerBarRunning?.(false);
      }
    }
  }, [connError, connLoading, nativeStatus?.ready, selectedModel, selection]);

  const submitPrompt = useDictationSubmit(dictation, () => {
    void startTask();
  });

  const handleStop = () => {
    stopTask();
    setRunning(false);
    setResponseDismissed(false);
    setEvent(previous => ({
      type: 'result',
      success: false,
      message: 'Stopped. Review the last action before continuing.',
      frames: previous?.frames || 0,
      steps: previous?.steps || 0,
    }));
  };

  const handleHide = () => {
    if (running) handleStop();
    void getBarApi()?.closeComputerBar?.();
  };

  const handleOpenSettings = (tab?: string) => {
    void getBarApi()?.focusMainFromComputerBar?.(tab);
  };

  const handleModelChange = (nextModel: string) => {
    setSelectionOverride(nextModel);
    persistLiveModel(nextModel);
    setEvent(undefined);
    setError('');
  };

  const handleDragStart = (pointerEvent: React.PointerEvent<HTMLElement>, focusOnClick: boolean) => {
    if (pointerEvent.button !== 0) return;
    if (!focusOnClick) {
      const target = pointerEvent.target as HTMLElement | null;
      if (target?.closest('button, textarea, input, select, [role="listbox"]')) return;
    }
    pointerEvent.currentTarget.setPointerCapture(pointerEvent.pointerId);
    dragRef.current = {
      pointerId: pointerEvent.pointerId,
      startX: pointerEvent.screenX,
      startY: pointerEvent.screenY,
      originX: window.screenX,
      originY: window.screenY,
      moved: false,
      focusOnClick,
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
    if (!drag.moved && drag.focusOnClick) {
      handleOpenSettings();
    }
  };

  const setupTab = !nativeStatus?.ready
    ? 'computer'
    : connection.input === 'video' || connection.input === 'realtime'
      ? 'live-convo'
      : 'api';

  const hasResponse = !responseDismissed && Boolean(event || error);
  const showSetupNotice = !running && !drawerOpen && !hasResponse && Boolean(connectionIssue);
  const showBody = hasResponse || showSetupNotice;
  const showFooter = showBody || drawerOpen || running || isDictating;

  const modelLabel = selectedModel
    ? `${selectedModel.provider} · ${selectedModel.name.replace(/^Auto · /, '')}`
    : connection.savedName
      ? connection.savedName
      : connLoading
        ? 'Checking models…'
        : 'Choose a model';

  const statusTone = (() => {
    if (error || (event?.type === 'result' && !event.success)) return 'error';
    if (connectionIssue && !running) return 'warn';
    if (running || isDictating || selectedModel) return 'active';
    return 'idle';
  })();

  const statusLabel = (() => {
    if (dictation.phase === 'listening') return 'Listening';
    if (dictation.phase === 'starting') return 'Starting mic';
    if (dictation.phase === 'finishing') return 'Transcribing';
    if (running) return event?.frames ? 'Working' : 'Connecting';
    if (error) return 'Stopped';
    if (event?.type === 'result') return event.success ? 'Done' : 'Stopped';
    if (connectionIssue) return 'Setup needed';
    if (selectedModel) return 'Ready';
    return 'Idle';
  })();

  return (
    <>
      <style dangerouslySetInnerHTML={{
        __html: `
          :root, html, body, #__next, main {
            background: transparent !important;
            background-color: transparent !important;
            margin: 0 !important;
            padding: 0 !important;
            min-height: 0 !important;
            overflow: hidden !important;
          }
          body::before, body::after { display: none !important; content: none !important; }
        `,
      }} />
      <div
        ref={shellRef}
        className={styles.shell}
        onKeyDown={keyEvent => {
          if (keyEvent.key !== 'Escape') return;
          if (running) {
            keyEvent.preventDefault();
            handleStop();
            return;
          }
          if (drawerOpen) {
            keyEvent.preventDefault();
            setDrawerOpen(false);
            return;
          }
          handleHide();
        }}
      >
        <div className={styles.card} data-running={running} data-drawer={drawerOpen}>
          <div
            className={styles.barRow}
            onPointerDown={e => handleDragStart(e, false)}
            onPointerMove={handleDragMove}
            onPointerUp={handleDragEnd}
          >
            <button
              type="button"
              className={styles.brandButton}
              aria-label="Open EterX (drag to move bar)"
              title="Drag to move · Click to open EterX"
              onPointerDown={e => {
                e.stopPropagation();
                handleDragStart(e, true);
              }}
              onPointerMove={handleDragMove}
              onPointerUp={handleDragEnd}
            >
              <img src="/logo.png" alt="EterX" draggable={false} className={styles.brandLogo} />
            </button>

            <textarea
              ref={dictation.inputRef}
              rows={1}
              maxLength={2000}
              readOnly={running}
              className={styles.input}
              aria-label="Ask EterX to do something"
              placeholder={running ? 'Working on your desktop…' : 'Ask EterX to do something…'}
              value={goal}
              onChange={e => {
                updateText(e.target.value);
                dictation.reset(e.target.value);
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submitPrompt();
                }
              }}
            />

            <div className={styles.controls}>
              <button
                type="button"
                className={styles.iconButton}
                data-active={drawerOpen}
                aria-label="Model and settings"
                aria-expanded={drawerOpen}
                title="Model and settings"
                onClick={() => setDrawerOpen(open => !open)}
                disabled={running}
              >
                <SlidersHorizontal size={15} strokeWidth={1.9} aria-hidden="true" />
              </button>

              {running ? (
                <button
                  type="button"
                  className={styles.stopButton}
                  aria-label="Stop computer use"
                  title="Stop (Esc)"
                  onClick={handleStop}
                >
                  <Square size={10} fill="currentColor" strokeWidth={2} aria-hidden="true" />
                </button>
              ) : goal.trim() ? (
                <button
                  type="button"
                  className={styles.sendButton}
                  aria-label="Run desktop task"
                  title="Run task (Enter)"
                  disabled={!canStart && !isDictating}
                  onClick={() => submitPrompt()}
                >
                  <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
                </button>
              ) : null}

              <button
                type="button"
                className={styles.voiceButton}
                data-phase={dictation.phase}
                aria-label={isDictating ? 'Stop listening' : 'Speak to EterX'}
                title={isDictating ? 'Stop listening' : 'Voice command'}
                disabled={running}
                onClick={() => void dictation.toggle()}
              >
                {dictation.phase === 'starting' || dictation.phase === 'finishing' ? (
                  <LoaderCircle size={15} className={styles.spin} aria-hidden="true" />
                ) : (
                  <AudioLines size={16} strokeWidth={2.1} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          {showBody && (
            <div className={styles.responseSection} role={error ? 'alert' : 'status'}>
              <div className={styles.responseContent}>
                {hasResponse ? (
                  <>
                    <span className={styles.responseIcon} data-tone={statusTone} aria-hidden="true">
                      {event?.type === 'progress' && running ? (
                        <LoaderCircle size={13} className={styles.spin} />
                      ) : event?.type === 'result' && event.success ? (
                        <Check size={13} strokeWidth={2.3} />
                      ) : (
                        <CircleAlert size={13} strokeWidth={2} />
                      )}
                    </span>
                    <div className={styles.responseTextWrap}>
                      <p className={styles.responseText}>{error || event?.message}</p>
                      {event && event.frames > 0 && (
                        <span className={styles.metaText}>
                          {event.steps} {event.steps === 1 ? 'step' : 'steps'} · {event.frames} {event.frames === 1 ? 'frame' : 'frames'}
                        </span>
                      )}
                    </div>
                    {!running && (
                      <button
                        type="button"
                        className={styles.dismissButton}
                        aria-label="Dismiss message"
                        onClick={() => {
                          setResponseDismissed(true);
                          setError('');
                        }}
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    )}
                  </>
                ) : (
                  <div className={styles.setupInline}>
                    <p className={styles.setupText}>{connectionIssue}</p>
                    <div className={styles.setupLinks}>
                      <button type="button" onClick={() => handleOpenSettings(setupTab)}>Open settings</button>
                      {connection.native?.ready && setupTab !== 'api' && (
                        <button type="button" onClick={() => handleOpenSettings('api')}>API &amp; local</button>
                      )}
                      {connection.native?.ready && (
                        <button type="button" onClick={() => handleOpenSettings('subscription')}>Subscriptions</button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {drawerOpen && (
            <div className={styles.drawer}>
              <ComputerModelPicker
                connection={connection}
                disabled={running}
                onChange={handleModelChange}
                inline
              />
              <div className={styles.drawerFooter}>
                <span className={styles.shortcutHint}>
                  Press <kbd>Esc</kbd> to stop
                </span>
                <div className={styles.drawerActions}>
                  <button
                    type="button"
                    className={styles.drawerLink}
                    onClick={() => handleOpenSettings('computer')}
                  >
                    <ExternalLink size={12} aria-hidden="true" />
                    Settings
                  </button>
                  <button
                    type="button"
                    className={styles.drawerLink}
                    onClick={handleHide}
                  >
                    <X size={12} aria-hidden="true" />
                    Hide
                  </button>
                </div>
              </div>
            </div>
          )}

          {showFooter && (
            <div className={styles.footer}>
              <span className={styles.modelMeta}>
                <span className={styles.statusDot} data-tone={statusTone} aria-hidden="true" />
                <span className={styles.modelLabel}>{modelLabel}</span>
              </span>
              <span className={styles.stateLabel} data-active={running || isDictating}>
                {statusLabel}
              </span>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
