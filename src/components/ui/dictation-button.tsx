'use client';

import { useEffect, useState } from 'react';
import { Check, LoaderCircle, X } from 'lucide-react';
import type { DictationControls } from '../../lib/use-local-dictation';
import { PremiumMic } from './premium-icons';
import { Tooltip } from './tooltip';
import styles from './dictation-button.module.css';

const METER_BARS = 14;

function RecordingActivity({ audioLevel }: Pick<DictationControls, 'audioLevel'>) {
  const [levels, setLevels] = useState(() => Array<number>(METER_BARS).fill(0));
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    const startedAt = performance.now();
    const tick = setInterval(() => {
      setElapsed(Math.floor((performance.now() - startedAt) / 1000));
      setLevels(previous => [...previous.slice(1), audioLevel.current]);
    }, 80);
    return () => clearInterval(tick);
  }, [audioLevel]);

  return (
    <span className={styles.activity} aria-hidden="true">
      <span className={styles.recordingDot} />
      <span className={styles.time}>{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}</span>
      <span className={styles.meter}>
        {levels.map((level, index) => <span key={index} style={{ height: `${2 + level * 10}px` }} />)}
      </span>
    </span>
  );
}

export function DictationButton({ dictation, onClick, compact = false, disabled = false }: {
  dictation: DictationControls;
  onClick: () => void;
  compact?: boolean;
  disabled?: boolean;
}) {
  const { phase, message, progress, audioLevel, cancel } = dictation;
  const idle = phase === 'idle';
  const listening = phase === 'listening';
  const busy = phase === 'starting' || phase === 'finishing';
  const pendingLabel = phase === 'finishing' ? 'Transcribing…'
    : progress === undefined ? 'Preparing…' : `Downloading ${progress}%`;
  const status = message || (phase === 'starting' ? 'Preparing microphone' : 'Transcribing audio');
  const label = idle ? 'Start voice dictation' : listening ? 'Finish voice dictation' : status;

  return (
    <div className={`eterx-composer-dictation-control ${styles.control}`} data-dictation-phase={phase} data-compact={compact || undefined}>
      {!idle && (
        <Tooltip text="Cancel dictation" side="top">
          <button type="button" className={`${styles.button} ${styles.cancel}`} aria-label="Cancel dictation" onClick={cancel}>
            <X aria-hidden="true" size={15} strokeWidth={1.8} />
          </button>
        </Tooltip>
      )}
      {listening && <RecordingActivity audioLevel={audioLevel} />}
      {busy && <span className={styles.status} aria-hidden="true">{pendingLabel}</span>}
      <span className="sr-only" role="status">{idle ? '' : listening ? 'Listening' : status}</span>
      <Tooltip text={label} side="top">
        <button
          type="button"
          onClick={busy ? undefined : onClick}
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
