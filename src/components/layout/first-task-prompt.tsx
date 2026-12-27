'use client';

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'framer-motion';
import { ArrowUpRight, MessageSquare, Star, X } from 'lucide-react';
import type { AntigravityState } from '../../lib/antigravity-contract';
import { FIRST_TASK_PROMPT_ID, isRecord } from '../../lib/app-presentation/contract';
import { requestAntigravity, useAntigravity } from '../../lib/antigravity-client';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import { requestNativeProvider, useNativeProviders } from '../../lib/native-provider-client';
import { SUBSCRIPTION_PROVIDER_NAMES, type CodexCliStatus, type NativeProviderSnapshot, type NativeProviderStatus, type SubscriptionCliProvider } from '../../lib/native-provider-contract';
import { ProviderIconAsset } from '../ui/provider-icon';
import styles from './first-task-prompt.module.css';

const REPOSITORY_URL = 'https://github.com/harshilsoni5666/EterX-Agent';
const DISMISSED_UPDATES = 'eterx_dismissed_cli_updates';
const CLI_UPDATE_PROVIDERS: readonly SubscriptionCliProvider[] = ['antigravity', 'codex', 'grok-build', 'claude-code'];
const subscribeDismissals = (listener: () => void) => subscribeAppStorageKeys([DISMISSED_UPDATES], listener);
const readDismissals = () => appStorage.getItem(DISMISSED_UPDATES);

type CliUpdateStatus = AntigravityState | CodexCliStatus | NativeProviderStatus;
type CliUpdateItem = {
  provider: SubscriptionCliProvider;
  name: string;
  version: string;
  status: CliUpdateStatus;
};

function getCliStatus(
  provider: SubscriptionCliProvider,
  antigravity: AntigravityState | null,
  native: NativeProviderSnapshot | null,
): CliUpdateStatus | null | undefined {
  if (provider === 'antigravity') return antigravity;
  if (provider === 'codex') return native?.codexCli;
  return native?.providers[provider];
}

function isProviderBusy(status: CliUpdateStatus) {
  if (status.activity) return true;
  return 'runningTurns' in status
    ? status.runningTurns > 0
    : status.accounts.some(account => account.runningTurns > 0);
}

function canInstallProvider(status: CliUpdateStatus) {
  return 'canInstallCli' in status ? status.canInstallCli : status.supported;
}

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
  multiEmblem?: boolean;
  variant?: 'update';
  dismissLabel: string;
  onDismiss: () => void;
  children: ReactNode;
};

function PromptCard({ title, description, emblem, multiEmblem, variant, dismissLabel, onDismiss, children }: PromptCardProps) {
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
      <div className={styles.intro} data-multi-emblem={multiEmblem || undefined}>
        <span className={multiEmblem ? styles.emblemGroup : styles.emblem} aria-hidden="true">{emblem}</span>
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
  const availableUpdates: CliUpdateItem[] = showCliUpdates && !open
    ? CLI_UPDATE_PROVIDERS.flatMap(provider => {
        const status = getCliStatus(provider, antigravity, native);
        const version = status?.cliUpdateVersion;
        if (!status || !version || status.activity === 'installing') return [];
        return [{ provider, name: SUBSCRIPTION_PROVIDER_NAMES[provider], version, status }];
      })
    : [];
  const hasUndismissedUpdate = availableUpdates.some(item => dismissed[item.provider] !== item.version);
  // Keep previously dismissed updates visible whenever another CLI update arrives so users can update all together.
  const visibleUpdates = hasUndismissedUpdate ? availableUpdates : [];
  const multipleUpdates = visibleUpdates.length > 1;
  const updateTitle = visibleUpdates.length === 1
    ? 'Update available for ' + visibleUpdates[0].name
    : visibleUpdates.length === 2
      ? 'Updates available for ' + visibleUpdates[0].name + ' and ' + visibleUpdates[1].name
      : visibleUpdates.length > 2
        ? visibleUpdates.length + ' CLI updates available'
        : '';
  const updateDescription = visibleUpdates.length === 1
    ? 'Version ' + visibleUpdates[0].version + ' is ready to install.'
    : multipleUpdates
      ? visibleUpdates.map(item => item.name + ' ' + item.version).join(' · ') + ' ready to install.'
      : '';
  const updateAnnouncement = visibleUpdates.length ? updateTitle + '. ' + updateDescription : '';

  function dismissFirstTask() {
    restoreFocus();
    onDismiss();
  }

  function dismissUpdates() {
    if (!visibleUpdates.length) return;
    restoreFocus();
    const next = { ...dismissedVersions(readDismissals()) };
    for (const item of visibleUpdates) next[item.provider] = item.version;
    appStorage.setItem(DISMISSED_UPDATES, JSON.stringify(next));
  }

  function updateAll() {
    if (!visibleUpdates.length) return;
    const startable = visibleUpdates.filter(item => canInstallProvider(item.status) && !isProviderBusy(item.status));
    onOpenProviderSettings(startable[0]?.provider ?? visibleUpdates[0].provider);
    for (const item of startable) {
      const install = item.provider === 'antigravity'
        ? requestAntigravity('install')
        : requestNativeProvider({ provider: item.provider, action: 'install' });
      // Settings shows progress and allows a retry if the request could not start.
      void install.catch(() => undefined);
    }
  }

  return (
    <>
      <span role="status" className="sr-only">{open ? 'Enjoying EterX? Star on GitHub or share feedback.' : updateAnnouncement}</span>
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
        ) : visibleUpdates.length > 0 ? (
          <PromptCard
            key="cli-updates"
            variant="update"
            title={updateTitle}
            description={updateDescription}
            multiEmblem={multipleUpdates}
            emblem={multipleUpdates
              ? visibleUpdates.map(item => (
                  <span key={item.provider} className={styles.emblemTile} title={item.name}>
                    <ProviderIconAsset provider={item.provider} className="size-[17px]" />
                  </span>
                ))
              : <ProviderIconAsset provider={visibleUpdates[0].provider} className="size-[22px]" />}
            dismissLabel={multipleUpdates ? 'Dismiss CLI updates' : 'Dismiss CLI update'}
            onDismiss={dismissUpdates}
          >
            <button type="button" className={styles.primary} onClick={updateAll}>
              Update all <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          </PromptCard>
        ) : null}
      </AnimatePresence>
    </>
  );
}
