'use client';

import { useEffect, useRef, type MouseEvent } from 'react';
import { subscribeVisibleInterval } from '../../lib/app-visibility';
import { Check, LoaderCircle, X } from 'lucide-react';
import type { DictationControls } from '../../lib/use-local-dictation';
import { PremiumMic } from './premium-icons';
import { Tooltip } from './tooltip';
import { MicrophoneHelpDialog } from './microphone-help-dialog';
import { useWorkspacePaneVisible } from './workspace-pane-visibility';
import styles from './dictation-button.module.css';

const METER_BARS = 14;
const bars = Array.from({ length: METER_BARS }, (_, index) => <span key={index} />);

function RecordingActivity({ audioLevel }: Pick<DictationControls, 'audioLevel'>) {
  const meter = useRef<HTMLSpanElement>(null);
  const time = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const startedAt = performance.now();
    const columns = Array.from(meter.current!.children) as HTMLElement[];
    const history = new Float32Array(METER_BARS);
    let seconds = 0;
    return subscribeVisibleInterval(() => {
      const elapsed = Math.floor((performance.now() - startedAt) / 1000);
      if (elapsed !== seconds && time.current) {
        seconds = elapsed;
        time.current.textContent = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
      }
      for (let i = 0; i < columns.length; i++) {
        const level = i === columns.length - 1 ? audioLevel.current : history[i + 1];
        if (history[i] === level) continue;
        history[i] = level;
        columns[i].style.transform = `scaleY(${(2 + level * 10) / 12})`;
      }
    }, 80);
  }, [audioLevel]);

  return (
    <span className={styles.activity} aria-hidden="true">
      <span className={styles.recordingDot} />
      <span ref={time} className={styles.time}>0:00</span>
      <span ref={meter} className={styles.meter}>{bars}</span>
    </span>
  );
}

export function DictationButton({ dictation, onClick, onVoiceSettings, compact = false, disabled = false }: {
  dictation: DictationControls;
  onClick: () => void;
  onVoiceSettings?: () => void;
  compact?: boolean;
  disabled?: boolean;
}) {
  const { phase, message, progress, audioLevel, cancel, issue, dismissIssue } = dictation;
  const visible = useWorkspacePaneVisible();
  useEffect(() => {
    if (!visible && issue) dismissIssue();
  }, [visible, issue, dismissIssue]);
  const idle = phase === 'idle';
  const listening = phase === 'listening';
  const busy = phase === 'starting' || phase === 'finishing';
  const pendingLabel = phase === 'finishing' ? 'Transcribing…'
    : progress === undefined ? 'Preparing…' : `Downloading ${progress}%`;
  const status = message || (phase === 'starting' ? 'Preparing microphone' : 'Transcribing audio');
  const label = idle ? 'Start voice dictation' : listening ? 'Finish voice dictation' : status;
  const keepCaret = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.button === 0 && document.activeElement === dictation.inputRef.current) event.preventDefault();
  };

  return (
    <div className={`eterx-composer-dictation-control ${styles.control}`} data-dictation-phase={phase} data-compact={compact || undefined}>
      {visible && issue && <MicrophoneHelpDialog issue={issue} onDismiss={dismissIssue}
        onRetry={onClick} disabled={disabled} onVoiceSettings={onVoiceSettings} />}
      {!idle && (
        <Tooltip text="Cancel dictation" side="top">
          <button type="button" className={`${styles.button} ${styles.cancel}`} aria-label="Cancel dictation"
            onMouseDown={keepCaret} onClick={() => { cancel(); dictation.inputRef.current?.focus({ preventScroll: true }); }}>
            <X aria-hidden="true" size={15} strokeWidth={1.8} />
          </button>
        </Tooltip>
      )}
      {listening && <RecordingActivity audioLevel={audioLevel} />}
      {busy && <span className={styles.status} aria-hidden="true">{pendingLabel}</span>}
      <span className="sr-only" role="status">{idle ? '' : listening ? 'Listening' : status}</span>
      <Tooltip text={label} side="top" disabled={Boolean(issue)}>
        <button
          type="button"
          onMouseDown={keepCaret}
          onClick={busy ? undefined : () => {
            onClick();
            if (listening) dictation.inputRef.current?.focus({ preventScroll: true });
          }}
          disabled={disabled}
          aria-label={label}
          aria-disabled={busy || undefined}
          aria-busy={busy || undefined}
          className={`${styles.button} ${idle ? `eterx-control-button eterx-composer-dictation-button ${styles.mic}` : styles.confirm}`}
        >
          {idle ? <PremiumMic aria-hidden="true" className="eterx-composer-control-icon h-[18px] w-[18px]" strokeWidth={1.85} />
            : busy ? <LoaderCircle aria-hidden="true" size={15} className="motion-safe:animate-spin" />
            : <Check aria-hidden="true" size={17} strokeWidth={2} />}
        </button>
      </Tooltip>
    </div>
  );
}
