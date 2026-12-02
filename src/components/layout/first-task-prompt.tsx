'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'framer-motion';
import { ArrowUpRight, MessageSquare, Star, X } from 'lucide-react';
import { FIRST_TASK_PROMPT_ID, isRecord } from '../../lib/app-presentation/contract';
import styles from './first-task-prompt.module.css';

const REPOSITORY_URL = 'https://github.com/harshilsoni5666/EterX-Agent';

async function claimFirstTaskPrompt() {
  const response = await fetch('/api/app-presentation', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: FIRST_TASK_PROMPT_ID }),
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('Could not save the first-task prompt receipt.');
  const result: unknown = await response.json();
  return isRecord(result) && result.claimed === true;
}

export function useFirstTaskPrompt(canShow: boolean) {
  const [phase, setPhase] = useState<'idle' | 'pending' | 'open' | 'closed'>('idle');
  const claiming = useRef(false);

  const recordCompletion = useCallback(() => {
    setPhase(current => current === 'idle' ? 'pending' : current);
  }, []);

  useEffect(() => {
    if (!canShow || phase !== 'pending' || claiming.current) return;
    claiming.current = true;
    void claimFirstTaskPrompt().then(
      claimed => setPhase(claimed ? 'open' : 'closed'),
      () => setPhase('idle'),
    ).finally(() => { claiming.current = false; });
  }, [canShow, phase]);

  const dismiss = useCallback(() => setPhase('closed'), []);
  return { open: canShow && phase === 'open', recordCompletion, dismiss };
}

type PromptActions = {
  onDismiss: () => void;
  onFeedback: () => void;
  restoreFocus: () => void;
};

function PromptCard({ onDismiss, onFeedback, restoreFocus }: PromptActions) {
  const titleId = useId();
  const isPresent = useIsPresent();
  const reduceMotion = useReducedMotion();
  const edge = { opacity: 0, x: reduceMotion ? 0 : 36 };
  const close = () => {
    restoreFocus();
    onDismiss();
  };

  return (
    <motion.aside
      aria-labelledby={titleId}
      inert={!isPresent}
      className={styles.card}
      initial={edge}
      animate={{ opacity: 1, x: 0 }}
      exit={edge}
      transition={{ duration: reduceMotion ? 0 : isPresent ? 0.24 : 0.17, ease: 'easeOut' }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <div className={styles.intro}>
        <span className={styles.emblem} aria-hidden="true"><Star size={21} strokeWidth={1.6} /></span>
        <div>
          <h2 id={titleId}>Enjoying EterX?</h2>
          <p>A GitHub star helps more developers find EterX.</p>
        </div>
      </div>
      <div className={styles.actions}>
        <a
          className={styles.primary}
          href={REPOSITORY_URL}
          target="_blank"
          rel="noopener noreferrer"
          onClick={close}
          onAuxClick={event => { if (event.button === 1) close(); }}
        >
          Star on GitHub <ArrowUpRight size={14} aria-hidden="true" />
        </a>
        <button type="button" className={styles.secondary} onClick={() => { restoreFocus(); onFeedback(); }}>
          <MessageSquare size={15} aria-hidden="true" /> Feedback
        </button>
      </div>
      <button type="button" className={styles.close} aria-label="Dismiss EterX prompt" onClick={close}>
        <X size={17} aria-hidden="true" />
      </button>
    </motion.aside>
  );
}

export function FirstTaskPrompt({ open, onDismiss, onFeedback, restoreFocus }: PromptActions & { open: boolean }) {
  const feedbackAfterExit = useRef(false);

  return (
    <>
      <span role="status" className="sr-only">{open ? 'Enjoying EterX? Star on GitHub or share feedback.' : ''}</span>
      <AnimatePresence onExitComplete={() => {
        if (!feedbackAfterExit.current) return;
        feedbackAfterExit.current = false;
        onFeedback();
      }}>
        {open && (
          <PromptCard
            key="first-task-prompt"
            onDismiss={onDismiss}
            restoreFocus={restoreFocus}
            onFeedback={() => {
              feedbackAfterExit.current = true;
              onDismiss();
            }}
          />
        )}
      </AnimatePresence>
    </>
  );
}
