'use client';

import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { SubscriptionProvider } from '../../lib/native-provider-contract';
import type { ChatLimitRecoveryRecord, ProviderAccountOption } from '../../lib/usage/limit-recovery';
import {
  useChatLimitRecovery,
  type ChatLimitCandidate,
} from '../../lib/usage/use-chat-limit-recovery';
import { UsageLimitRecoveryBanner } from './usage-limit-recovery-banner';

interface RecoveryBridgeState {
  now: number;
  activeRecovery: ChatLimitRecoveryRecord | null;
  switchCandidates: readonly ProviderAccountOption[];
  isResuming: boolean;
  switchingAccountId: string | null;
  actionError: string | null;
  setAutoResume: (chatId: string, enabled: boolean) => void;
  resumeNow: (chatId: string) => void;
  snoozeUntilReset: (chatId: string) => void;
  wakeFromSnooze: (chatId: string) => void;
  switchAndResume: (chatId: string, accountId: string) => Promise<void>;
  dismissBanner: (chatId: string, failedRunId: string) => void;
}

const listeners = new Set<() => void>();
let currentSnapshot: RecoveryBridgeState | null = null;

function publishBridgeState(next: RecoveryBridgeState | null) {
  currentSnapshot = next;
  for (const listener of listeners) listener();
}

function subscribeBridge(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readBridgeSnapshot() {
  return currentSnapshot;
}

export interface ChatLimitRecoveryMonitorProps {
  activeChatId: string | null;
  activeChatLogs: readonly any[];
  activeChatModelProvider?: string | null;
  activeChatBusy?: boolean;
  activeChatSettled?: boolean;
  candidates?: readonly ChatLimitCandidate[];
  onResumeChat: (chatId: string, prompt: string) => Promise<boolean> | boolean;
  onUpdateChatSnooze?: (chatId: string, wakeAt: number | null) => void;
}

/**
 * Headless always-mounted controller running timer & session-change auto-resume
 * across paused chats regardless of whether ChatInput or Usage/Settings is open.
 */
export function ChatLimitRecoveryMonitor(props: ChatLimitRecoveryMonitorProps) {
  const recovery = useChatLimitRecovery(props);

  const snapshot = useMemo<RecoveryBridgeState>(
    () => ({
      now: recovery.now,
      activeRecovery: recovery.activeRecovery,
      switchCandidates: recovery.switchCandidates,
      isResuming: recovery.isResuming,
      switchingAccountId: recovery.switchingAccountId,
      actionError: recovery.actionError,
      setAutoResume: recovery.setAutoResume,
      resumeNow: recovery.resumeNow,
      snoozeUntilReset: recovery.snoozeUntilReset,
      wakeFromSnooze: recovery.wakeFromSnooze,
      switchAndResume: recovery.switchAndResume,
      dismissBanner: recovery.dismissBanner,
    }),
    [
      recovery.actionError,
      recovery.activeRecovery,
      recovery.dismissBanner,
      recovery.isResuming,
      recovery.now,
      recovery.resumeNow,
      recovery.setAutoResume,
      recovery.snoozeUntilReset,
      recovery.switchAndResume,
      recovery.switchCandidates,
      recovery.switchingAccountId,
      recovery.wakeFromSnooze,
    ],
  );

  useEffect(() => {
    publishBridgeState(snapshot);
  }, [snapshot]);

  useEffect(() => {
    return () => {
      publishBridgeState(null);
    };
  }, []);

  return null;
}

export function ChatLimitRecoveryBannerSlot({
  onManageSubscription,
}: {
  onManageSubscription: (provider: SubscriptionProvider) => void;
}) {
  const state = useSyncExternalStore(subscribeBridge, readBridgeSnapshot, () => null);
  const recovery = state?.activeRecovery;
  if (!state || !recovery) return null;

  return (
    <UsageLimitRecoveryBanner
      recovery={recovery}
      now={state.now}
      switchCandidates={state.switchCandidates}
      isResuming={state.isResuming}
      switchingAccountId={state.switchingAccountId}
      error={state.actionError}
      onToggleAutoResume={enabled => state.setAutoResume(recovery.chatId, enabled)}
      onResumeNow={() => state.resumeNow(recovery.chatId)}
      onSnoozeUntilReset={() => state.snoozeUntilReset(recovery.chatId)}
      onWakeNow={() => state.wakeFromSnooze(recovery.chatId)}
      onSwitchAccountAndResume={accountId => void state.switchAndResume(recovery.chatId, accountId)}
      onManageSubscription={onManageSubscription}
      onDismiss={() => state.dismissBanner(recovery.chatId, recovery.failedRunId)}
    />
  );
}
