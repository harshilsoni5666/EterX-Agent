'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowUp, Check, CircleAlert, LoaderCircle, Monitor, Settings2, Square, X } from 'lucide-react';
import { appStorage } from '../../lib/client-storage';
import { normalizeComputerControl, type ComputerTaskEvent } from '../../lib/computer-control';
import { stopComputerTask, streamComputerTask, type ActiveComputerTask } from '../../lib/computer-task-stream';
import { ComputerModelPicker } from './computer-model-picker';
import { useLocalDictation } from '../../lib/use-local-dictation';
import { DictationButton } from '../ui/dictation-button';
import { useComputerConnections } from './use-computer-connections';
import styles from './computer-use-dialog.module.css';

function defaultDesktopModel() {
  try { return normalizeComputerControl(JSON.parse(appStorage.getItem('eterx_settings') || '{}')?.computerControl).liveModel; }
  catch { return 'auto'; }
}

export default function ComputerUseDialog({ close, openSettings }: {
  close: () => void;
  openSettings: (tab: string) => void;
}) {
  const [selection, setSelection] = useState(defaultDesktopModel);
  const connection = useComputerConnections(true, selection);
  const [goal, setGoal] = useState('');
  const [event, setEvent] = useState<ComputerTaskEvent>();
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);
  const active = useRef<ActiveComputerTask | null>(null);
  const text = useRef('');
  const updateText = (value: string) => {
    text.current = value;
    setGoal(value);
    setError('');
    setEvent(undefined);
  };
  const dictation = useLocalDictation({
    getOwner: () => 'eterx-computer-use', getText: () => text.current, onText: updateText, onError: setError,
  });
  useLayoutEffect(() => {
    if (dictation.inputRef.current) dictation.presentDraft(dictation.inputRef.current);
  }, [goal, dictation.inputRef, dictation.presentDraft]);
  const stopTask = useCallback(() => {
    const task = active.current;
    if (!task) return;
    active.current = null;
    stopComputerTask(task);
  }, []);
  useEffect(() => {
    window.addEventListener('pagehide', stopTask);
    return () => { window.removeEventListener('pagehide', stopTask); stopTask(); };
  }, [stopTask]);

  const connectionIssue = !connection.native?.ready ? connection.native?.message : connection.error;
  const canStart = connection.native?.ready && connection.current && !connection.error && !connection.loading
    && goal.trim() && goal.length <= 2000 && dictation.phase === 'idle';

  async function start() {
    if (!canStart || active.current) return;
    const task = { id: crypto.randomUUID(), controller: new AbortController() };
    active.current = task;
    setRunning(true);
    setError('');
    setEvent({ type: 'progress', message: 'Preparing desktop access…', steps: 0, frames: 0 });
    try {
      await streamComputerTask(task, goal.trim(), selection, value => { if (active.current === task) setEvent(value); });
    } catch (failure) {
      if (active.current === task) {
        setEvent(undefined);
        setError(failure instanceof Error ? failure.message : 'Computer Use stopped.');
      }
    } finally {
      if (active.current === task) { active.current = null; setRunning(false); }
    }
  }
  function stop() {
    stopTask();
    setRunning(false);
    setEvent(previous => ({ type: 'result', success: false, message: 'Stopped. Review the last action before continuing.',
      frames: previous?.frames || 0, steps: previous?.steps || 0 }));
  }
  const setup = !connection.native?.ready ? 'computer'
    : connection.input === 'video' || connection.input === 'realtime' ? 'live-convo' : 'api';
  return <Dialog.Root open onOpenChange={open => { if (!open) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className={styles.backdrop} />
      <Dialog.Content id="eterx-computer-use" className={styles.panel}
        onOpenAutoFocus={e => { e.preventDefault(); dictation.inputRef.current?.focus(); }}
        onPointerDownOutside={e => { if (running) e.preventDefault(); }}
        onEscapeKeyDown={e => { if (running) { e.preventDefault(); stop(); } }}>
        <header className={styles.header}>
          <div className={styles.mark}><Monitor size={19} aria-hidden="true" /></div>
          <Dialog.Title>EterX Computer Use</Dialog.Title>
          <button type="button" disabled={running} aria-label="Computer Use settings" onClick={() => openSettings('computer')}><Settings2 size={17} /></button>
          <Dialog.Close aria-label={running ? 'Stop and close' : 'Close'}><X size={18} /></Dialog.Close>
        </header>
        <Dialog.Description className={styles.description}>Start a separate desktop task. Your chat and coding model stay unchanged.</Dialog.Description>
        <div className={styles.composer}>
          <textarea ref={dictation.inputRef} aria-label="Desktop task" rows={4} maxLength={2000} readOnly={running}
            placeholder="Open Calendar and find my next free hour tomorrow…"
            value={goal} onChange={e => { updateText(e.target.value); dictation.reset(e.target.value); }}
            onKeyDown={e => {
              e.stopPropagation();
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) { e.preventDefault(); void start(); }
            }} />
          <div className={styles.actions}>
            <span>{goal.length > 1800 ? goal.length + ' / 2000' : running ? 'Esc to stop' : 'Type or dictate a task'}</span>
            {!running && <DictationButton compact dictation={dictation} onClick={() => void dictation.toggle()} onVoiceSettings={() => openSettings('voice')} />}
            {running ? <button type="button" className={styles.stop} onClick={stop}><Square size={12} fill="currentColor" />Stop</button>
              : <button type="button" className={styles.start} disabled={!canStart} onClick={() => void start()}>Start<ArrowUp size={15} /></button>}
          </div>
        </div>
        <ComputerModelPicker connection={connection} disabled={running}
          onChange={value => { setSelection(value); setEvent(undefined); setError(''); }} />
        {event && <div role="status" className={styles.result} data-error={event.type === 'result' && !event.success}>
          {event.type === 'progress' ? <LoaderCircle className={styles.spin} size={16} /> : event.success ? <Check size={16} /> : <CircleAlert size={16} />}
          <div>{event.message}
            {event.frames > 0 && <small>{event.steps} steps · {event.frames} frames</small>}
          </div>
        </div>}
        {error && <p role="alert" className={styles.error}>{error}</p>}
        {!running && connectionIssue && <div className={styles.setup} role="status">
          <span>{connectionIssue}</span>
          <button type="button" onClick={() => openSettings(setup)}>Open settings</button>
          {connection.native?.ready && setup !== 'api' && <button type="button" onClick={() => openSettings('api')}>API & local models</button>}
          {connection.native?.ready && <button type="button" onClick={() => openSettings('subscription')}>Subscriptions</button>}
        </div>}
        <p className={styles.notice}>This choice applies to this task. Sharing starts after approval. Press <kbd>Esc</kbd> to stop.</p>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
