'use client';

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'framer-motion';
import { ArrowUpRight, Download, MessageSquare, Star, X } from 'lucide-react';
import { FIRST_TASK_PROMPT_ID, isRecord } from '../../lib/app-presentation/contract';
import { requestAntigravity, useAntigravity } from '../../lib/antigravity-client';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import { requestNativeProvider, useNativeProviders } from '../../lib/native-provider-client';
import { SUBSCRIPTION_PROVIDER_NAMES, type SubscriptionCliProvider } from '../../lib/native-provider-contract';
import styles from './first-task-prompt.module.css';

const REPOSITORY_URL = 'https://github.com/harshilsoni5666/EterX-Agent';
const DISMISSED_UPDATES = 'eterx_dismissed_cli_updates';
const subscribeDismissals = (listener: () => void) => subscribeAppStorageKeys([DISMISSED_UPDATES], listener);
const readDismissals = () => appStorage.getItem(DISMISSED_UPDATES);

function dismissedVersions(value: string | null) {
  try {
    const parsed: unknown = value && JSON.parse(value);
    if (isRecord(parsed)) return parsed;
  } catch { /* A malformed receipt can be replaced on the next dismissal. */ }
  return {};
}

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

type PromptCardProps = {
  title: string;
  description: string;
  emblem: ReactNode;
  variant?: 'update';
  dismissLabel: string;
  onDismiss: () => void;
  children: ReactNode;
};

function PromptCard({ title, description, emblem, variant, dismissLabel, onDismiss, children }: PromptCardProps) {
  const titleId = useId();
  const isPresent = useIsPresent();
  const reduceMotion = useReducedMotion();
  const edge = { opacity: 0, x: reduceMotion ? 0 : 36 };

  return (
    <motion.aside
      aria-labelledby={titleId}
      inert={!isPresent}
      className={styles.card}
      data-variant={variant}
      initial={edge}
      animate={{ opacity: 1, x: 0 }}
      exit={edge}
      transition={{ duration: reduceMotion ? 0 : isPresent ? 0.24 : 0.17, ease: 'easeOut' }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      }}
    >
      <div className={styles.intro}>
        <span className={styles.emblem} aria-hidden="true">{emblem}</span>
        <div>
          <h2 id={titleId}>{title}</h2>
          <p>{description}</p>
        </div>
      </div>
      <div className={styles.actions}>{children}</div>
      <button type="button" className={styles.close} aria-label={dismissLabel} onClick={onDismiss}>
        <X size={17} aria-hidden="true" />
      </button>
    </motion.aside>
  );
}

type HeaderPromptProps = PromptActions & {
  open: boolean;
  showCliUpdates: boolean;
  onOpenProviderSettings: (provider: SubscriptionCliProvider) => void;
};

export function ChatHeaderPrompts({ open, onDismiss, onFeedback, restoreFocus, showCliUpdates, onOpenProviderSettings }: HeaderPromptProps) {
  const feedbackAfterExit = useRef(false);
  const native = useNativeProviders();
  const antigravity = useAntigravity();
  const receipts = useSyncExternalStore(subscribeDismissals, readDismissals, () => null);
  const dismissed = dismissedVersions(receipts);
  const update = showCliUpdates && !open ? ([
    ['antigravity', antigravity],
    ['grok-build', native?.providers['grok-build']],
    ['claude-code', native?.providers['claude-code']],
  ] as const).find(([provider, status]) =>
    status?.cliUpdateVersion && status.activity !== 'installing' && dismissed[provider] !== status.cliUpdateVersion,
  ) : undefined;
  const updateVersion = update?.[1]?.cliUpdateVersion;
  const updateTitle = update ? 'Update available for ' + SUBSCRIPTION_PROVIDER_NAMES[update[0]] : '';

  function dismissFirstTask() {
    restoreFocus();
    onDismiss();
  }

  function dismissUpdate(provider: SubscriptionCliProvider, version: string) {
    restoreFocus();
    appStorage.setItem(DISMISSED_UPDATES, JSON.stringify({ ...dismissedVersions(readDismissals()), [provider]: version }));
  }

  function openUpdate() {
    if (!update) return;
    const [provider, status] = update;
    onOpenProviderSettings(provider);
    if (!status || status.activity || status.accounts.some(account => account.runningTurns > 0)) return;
    const install = provider === 'antigravity'
      ? requestAntigravity('install')
      : requestNativeProvider({ provider, action: 'install' });
    // Settings shows progress and allows a retry if the request could not start.
    void install.catch(() => undefined);
  }

  return (
    <>
      <span role="status" className="sr-only">{open ? 'Enjoying EterX? Star on GitHub or share feedback.' : updateTitle}</span>
      <AnimatePresence mode="wait" onExitComplete={() => {
        if (!feedbackAfterExit.current) return;
        feedbackAfterExit.current = false;
        onFeedback();
      }}>
        {open ? (
          <PromptCard
            key="first-task-prompt"
            title="Enjoying EterX?"
            description="A GitHub star helps more developers find EterX."
            emblem={<Star size={21} strokeWidth={1.6} />}
            dismissLabel="Dismiss EterX prompt"
            onDismiss={dismissFirstTask}
          >
            <a className={styles.primary} href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer"
              onClick={dismissFirstTask} onAuxClick={event => { if (event.button === 1) dismissFirstTask(); }}>
              Star on GitHub <ArrowUpRight size={14} aria-hidden="true" />
            </a>
            <button type="button" className={styles.secondary} onClick={() => {
              feedbackAfterExit.current = true;
              dismissFirstTask();
            }}>
              <MessageSquare size={15} aria-hidden="true" /> Feedback
            </button>
          </PromptCard>
        ) : update && updateVersion ? (
          <PromptCard
            key={update[0] + ':' + updateVersion}
            variant="update"
            title={updateTitle}
            description={'Version ' + updateVersion + ' is ready to install.'}
            emblem={<Download size={21} strokeWidth={1.6} />}
            dismissLabel="Dismiss CLI update"
            onDismiss={() => dismissUpdate(update[0], updateVersion)}
          >
            <button type="button" className={styles.primary} onClick={openUpdate}>
              Update now <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          </PromptCard>
        ) : null}
      </AnimatePresence>
    </>
  );
}
