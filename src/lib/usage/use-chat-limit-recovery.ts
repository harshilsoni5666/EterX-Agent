import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { requestAntigravity, useAntigravity } from '../antigravity-client';
import { getDesktopSubscription, useChatGptSubscription, type ChatGptSwitchMode } from '../chatgpt-subscription-client';
import { appStorage } from '../client-storage';
import { requestNativeProvider, useNativeProviders } from '../native-provider-client';
import { isNativeProvider, type SubscriptionProvider } from '../native-provider-contract';
import {
  buildProviderSessionSignature,
  DEFAULT_LIMIT_RESUME_PROMPT,
  evaluateAccountChangeAutoResume,
  extractLatestLimitFailureFromLogs,
  listProviderSwitchCandidates,
  resolveProviderResetAt,
  shouldAutoResumeOnReset,
  type ChatLimitRecoveryRecord,
  type DetectedChatLimitFailure,
  type ProviderAccountOption,
} from './limit-recovery';

const STORAGE_KEY = 'eterx_chat_limit_recovery_v1';
const MAX_STORED_RECORDS = 40;

export interface ChatLimitCandidate {
  chatId: string;
  logs: readonly any[];
  modelProvider?: string | null;
  busy?: boolean;
  settled?: boolean;
  summaryOnly?: boolean;
}

export interface UseChatLimitRecoveryOptions {
  activeChatId: string | null;
  activeChatLogs: readonly any[];
  activeChatModelProvider?: string | null;
  activeChatBusy?: boolean;
  activeChatSettled?: boolean;
  activeChatSummaryOnly?: boolean;
  candidates?: readonly ChatLimitCandidate[];
  onResumeChat: (chatId: string, prompt: string) => Promise<boolean> | boolean;
  onUpdateChatSnooze?: (chatId: string, wakeAt: number | null) => void;
}

function readStoredRecoveries(): Record<string, ChatLimitRecoveryRecord> {
  try {
    const raw = appStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, ChatLimitRecoveryRecord>;
  } catch {
    return {};
  }
}

function writeStoredRecoveries(records: Record<string, ChatLimitRecoveryRecord>) {
  try {
    const entries = Object.entries(records)
      .sort((a, b) => (b[1].failedAt ?? 0) - (a[1].failedAt ?? 0))
      .slice(0, MAX_STORED_RECORDS);
    appStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Storage quota or unavailable in SSR.
  }
}

export async function switchSubscriptionAccount(
  provider: string,
  accountId: string,
  mode: ChatGptSwitchMode = 'resume',
): Promise<boolean> {
  if (!accountId) return false;
  if (provider === 'codex') {
    const desktop = getDesktopSubscription();
    if (!desktop?.switchAccount) return false;
    await desktop.switchAccount(accountId, mode);
    return true;
  }
  if (provider === 'antigravity') {
    const result = await requestAntigravity('switch', { accountId });
    return Boolean(result?.activeAccountId === accountId);
  }
  if (isNativeProvider(provider)) {
    const result = await requestNativeProvider({ provider, action: 'switch', accountId });
    return Boolean(result?.providers[provider]?.activeAccountId === accountId);
  }
  return false;
}

export function useChatLimitRecovery(options: UseChatLimitRecoveryOptions) {
  const chatgpt = useChatGptSubscription();
  const antigravity = useAntigravity();
  const native = useNativeProviders();

  const [records, setRecords] = useState<Record<string, ChatLimitRecoveryRecord>>(() =>
    readStoredRecoveries(),
  );
  const [dismissedRuns, setDismissedRuns] = useState<Record<string, string>>({});
  const [resumingChats, setResumingChats] = useState<Record<string, boolean>>({});
  const [switchingAccountId, setSwitchingAccountId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);

  const recordsRef = useRef(records);
  recordsRef.current = records;
  const inFlightDispatchRef = useRef<Set<string>>(new Set());
  const onResumeRef = useRef(options.onResumeChat);
  onResumeRef.current = options.onResumeChat;
  const onUpdateChatSnoozeRef = useRef(options.onUpdateChatSnooze);
  onUpdateChatSnoozeRef.current = options.onUpdateChatSnooze;

  const sources = useMemo(
    () => ({ chatgpt, antigravity, native }),
    [chatgpt, antigravity, native],
  );
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;

  const commitRecords = useCallback(
    (
      updater: (
        prev: Record<string, ChatLimitRecoveryRecord>,
      ) => Record<string, ChatLimitRecoveryRecord>,
    ) => {
      setRecords(prev => {
        const next = updater(prev);
        if (next === prev) return prev;
        recordsRef.current = next;
        writeStoredRecoveries(next);
        return next;
      });
    },
    [],
  );

  const combinedCandidates = useMemo(() => {
    const map = new Map<string, ChatLimitCandidate>();
    for (const candidate of options.candidates ?? []) {
      if (candidate.chatId) map.set(candidate.chatId, candidate);
    }
    if (options.activeChatId) {
      map.set(options.activeChatId, {
        chatId: options.activeChatId,
        logs: options.activeChatLogs,
        modelProvider: options.activeChatModelProvider,
        busy: options.activeChatBusy,
        settled: options.activeChatSettled,
        summaryOnly: options.activeChatSummaryOnly,
      });
    }
    return map;
  }, [
    options.activeChatBusy,
    options.activeChatId,
    options.activeChatLogs,
    options.activeChatModelProvider,
    options.activeChatSettled,
    options.activeChatSummaryOnly,
    options.candidates,
  ]);

  // Keep recovery records synchronized with observed failures / newer user turns across candidates.
  useEffect(() => {
    const nowMs = Date.now();
    commitRecords(prev => {
      let changed = false;
      const next = { ...prev };

      for (const [chatId, candidate] of combinedCandidates.entries()) {
        if (candidate.busy) {
          const current = next[chatId];
          if (current && current.dispatchedForRunId !== current.failedRunId) {
            next[chatId] = { ...current, dispatchedForRunId: current.failedRunId };
            changed = true;
          }
          continue;
        }

        if (candidate.summaryOnly && candidate.logs.length === 0) {
          continue;
        }

        const detected: DetectedChatLimitFailure | null = candidate.settled
          ? null
          : extractLatestLimitFailureFromLogs(candidate.logs, candidate.modelProvider);
        const existing = next[chatId];

        if (!detected) {
          if (existing) {
            delete next[chatId];
            changed = true;
          }
          continue;
        }

        const inferredAccountId =
          detected.accountId ||
          (detected.provider === 'codex'
            ? sourcesRef.current.chatgpt?.activeAccountId ?? undefined
            : detected.provider === 'antigravity'
              ? sourcesRef.current.antigravity?.activeAccountId ?? undefined
              : isNativeProvider(detected.provider)
                ? sourcesRef.current.native?.providers[detected.provider]?.activeAccountId ?? undefined
                : undefined);
        const resolvedResetAt =
          detected.resetAt ??
          resolveProviderResetAt(detected.provider, inferredAccountId, sourcesRef.current, nowMs);

        if (!existing || existing.failedRunId !== detected.failedRunId) {
          const sig = buildProviderSessionSignature(detected.provider, sourcesRef.current, nowMs);

          next[chatId] = {
            chatId,
            failedRunId: detected.failedRunId,
            provider: detected.provider,
            ...(inferredAccountId ? { accountId: inferredAccountId } : {}),
            limitClass: detected.limitClass,
            limitCode: detected.limitCode,
            message: detected.message,
            failedAt: detected.failedAt,
            resetAt: resolvedResetAt,
            autoResume: false,
            snoozedUntil: null,
            armedSessionSignature: sig,
          };
          changed = true;
        } else if (resolvedResetAt && existing.resetAt !== resolvedResetAt && (!existing.resetAt || detected.resetAt === resolvedResetAt)) {
          next[chatId] = { ...existing, resetAt: resolvedResetAt };
          changed = true;
        }
      }

      return changed ? next : prev;
    });
  }, [combinedCandidates, commitRecords]);

  const dispatchResume = useCallback(
    async (
      chatId: string,
      reason: ChatLimitRecoveryRecord['lastResumeReason'],
    ): Promise<boolean> => {
      const current = recordsRef.current[chatId];
      if (!current) return false;
      const key = `${chatId}:${current.failedRunId}`;
      if (inFlightDispatchRef.current.has(key)) return false;

      const candidate = combinedCandidates.get(chatId);
      if (candidate?.busy || candidate?.settled) return false;

      inFlightDispatchRef.current.add(key);
      setResumingChats(prev => ({ ...prev, [chatId]: true }));
      setActionError(null);

      commitRecords(prev => {
        const entry = prev[chatId];
        if (!entry) return prev;
        return {
          ...prev,
          [chatId]: {
            ...entry,
            dispatchedForRunId: entry.failedRunId,
            snoozedUntil: null,
            lastResumeReason: reason,
            lastAttemptAt: Date.now(),
          },
        };
      });

      onUpdateChatSnoozeRef.current?.(chatId, null);

      try {
        const started = await onResumeRef.current(chatId, DEFAULT_LIMIT_RESUME_PROMPT);
        if (!started) {
          commitRecords(prev => {
            const entry = prev[chatId];
            if (!entry || entry.dispatchedForRunId !== entry.failedRunId) return prev;
            return {
              ...prev,
              [chatId]: {
                ...entry,
                dispatchedForRunId: null,
              },
            };
          });
          setActionError('Could not dispatch resume request yet. Check connection and try again.');
        }
        return Boolean(started);
      } catch (err) {
        commitRecords(prev => {
          const entry = prev[chatId];
          if (!entry || entry.dispatchedForRunId !== entry.failedRunId) return prev;
          return {
            ...prev,
            [chatId]: {
              ...entry,
              dispatchedForRunId: null,
            },
          };
        });
        setActionError(
          err instanceof Error && err.message ? err.message : 'Could not resume the paused task.',
        );
        return false;
      } finally {
        inFlightDispatchRef.current.delete(key);
        setResumingChats(prev => {
          const next = { ...prev };
          delete next[chatId];
          return next;
        });
      }
    },
    [combinedCandidates, commitRecords],
  );

  // Automatic Account / Session-Change Detector:
  // When autoResume is already active for a paused chat and the active account
  // switches to another healthy account or re-authenticates, immediately resume.
  useEffect(() => {
    const nowMs = Date.now();
    const toResume: Array<{ chatId: string }> = [];
    const signatureUpdates: Record<string, string> = {};

    for (const [chatId, recovery] of Object.entries(recordsRef.current)) {
      if (!recovery.autoResume) continue;
      if (recovery.dispatchedForRunId === recovery.failedRunId) continue;
      const candidate = combinedCandidates.get(chatId);
      if (candidate?.busy || candidate?.settled) continue;

      const decision = evaluateAccountChangeAutoResume({
        recovery,
        sources,
        nowMs,
      });

      if (decision.shouldResume) {
        toResume.push({ chatId });
      } else if (
        decision.nextSessionSignature !== recovery.armedSessionSignature &&
        !decision.nextSessionSignature.endsWith(':connected:healthy')
      ) {
        // Track session transition to disconnected/limited while waiting for recovery.
        signatureUpdates[chatId] = decision.nextSessionSignature;
      }
    }

    if (Object.keys(signatureUpdates).length > 0) {
      commitRecords(prev => {
        let changed = false;
        const next = { ...prev };
        for (const [chatId, sig] of Object.entries(signatureUpdates)) {
          const entry = next[chatId];
          if (entry && entry.armedSessionSignature !== sig) {
            next[chatId] = { ...entry, armedSessionSignature: sig };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }

    for (const { chatId } of toResume) {
      void dispatchResume(chatId, 'account_switch');
    }
  }, [combinedCandidates, commitRecords, dispatchResume, records, sources]);

  // Timer loop for resetAt / snoozedUntil expirations across armed chats.
  useEffect(() => {
    const nowMs = Date.now();
    const dueChats: string[] = [];
    let nextWakeAt = Infinity;

    const expiredSnoozeChats: string[] = [];
    for (const [chatId, recovery] of Object.entries(records)) {
      const candidate = combinedCandidates.get(chatId);
      if (candidate?.busy || candidate?.settled) continue;

      if (recovery.snoozedUntil && recovery.snoozedUntil <= nowMs) {
        expiredSnoozeChats.push(chatId);
      }

      if (shouldAutoResumeOnReset(recovery, nowMs)) {
        dueChats.push(chatId);
        continue;
      }

      if (recovery.autoResume && recovery.dispatchedForRunId !== recovery.failedRunId) {
        if (recovery.resetAt && recovery.resetAt > nowMs) {
          nextWakeAt = Math.min(nextWakeAt, recovery.resetAt);
        }
        if (recovery.snoozedUntil && recovery.snoozedUntil > nowMs) {
          nextWakeAt = Math.min(nextWakeAt, recovery.snoozedUntil);
        }
      }
    }

    if (expiredSnoozeChats.length > 0) {
      commitRecords(prev => {
        let changed = false;
        const next = { ...prev };
        for (const chatId of expiredSnoozeChats) {
          const entry = next[chatId];
          if (entry && entry.snoozedUntil !== null && entry.snoozedUntil <= nowMs) {
            next[chatId] = { ...entry, snoozedUntil: null };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      for (const chatId of expiredSnoozeChats) {
        onUpdateChatSnoozeRef.current?.(chatId, null);
      }
    }

    for (const chatId of dueChats) {
      void dispatchResume(chatId, 'reset_timer');
    }

    const activeRecord = options.activeChatId ? records[options.activeChatId] : undefined;
    if (activeRecord?.resetAt && activeRecord.resetAt > nowMs) {
      nextWakeAt = Math.min(nextWakeAt, Math.min(activeRecord.resetAt, nowMs + 30_000));
    }
    if (activeRecord?.snoozedUntil && activeRecord.snoozedUntil > nowMs) {
      nextWakeAt = Math.min(nextWakeAt, Math.min(activeRecord.snoozedUntil, nowMs + 30_000));
    }

    if (!Number.isFinite(nextWakeAt)) return;
    const delay = Math.min(2_147_000_000, Math.max(250, nextWakeAt - nowMs + 100));
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [combinedCandidates, commitRecords, dispatchResume, now, options.activeChatId, records]);

  // Backfill missing reset timestamps when live provider usage state updates.
  useEffect(() => {
    const nowMs = Date.now();
    commitRecords(prev => {
      let changed = false;
      const next = { ...prev };
      for (const [chatId, entry] of Object.entries(next)) {
        if (entry.resetAt && entry.resetAt > nowMs) continue;
        const fromSource = resolveProviderResetAt(entry.provider, entry.accountId, sources, nowMs);
        if (fromSource && fromSource > nowMs && fromSource !== entry.resetAt) {
          next[chatId] = { ...entry, resetAt: fromSource };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [commitRecords, sources]);

  const getRecoveryForChat = useCallback(
    (chatId: string | null | undefined): ChatLimitRecoveryRecord | null => {
      if (!chatId) return null;
      const candidate = combinedCandidates.get(chatId);
      if (candidate?.busy || candidate?.settled) return null;
      const record = records[chatId];
      if (!record) return null;
      if (record.dispatchedForRunId === record.failedRunId) return null;
      if (dismissedRuns[chatId] === record.failedRunId) return null;
      return record;
    },
    [combinedCandidates, dismissedRuns, records],
  );

  const activeRecovery = useMemo(
    () => getRecoveryForChat(options.activeChatId),
    [getRecoveryForChat, options.activeChatId],
  );

  const getSwitchCandidates = useCallback(
    (provider: string): ProviderAccountOption[] => listProviderSwitchCandidates(provider, sources, now),
    [now, sources],
  );

  const switchCandidates: ProviderAccountOption[] = useMemo(() => {
    if (!activeRecovery) return [];
    return getSwitchCandidates(activeRecovery.provider);
  }, [activeRecovery, getSwitchCandidates]);

  const setAutoResume = useCallback(
    (chatId: string, enabled: boolean) => {
      setActionError(null);
      const nowMs = Date.now();
      commitRecords(prev => {
        const entry = prev[chatId];
        if (!entry) return prev;
        return {
          ...prev,
          [chatId]: {
            ...entry,
            autoResume: enabled,
            ...(enabled
              ? {
                  armedAt: nowMs,
                  armedSessionSignature: buildProviderSessionSignature(
                    entry.provider,
                    sourcesRef.current,
                    nowMs,
                  ),
                }
              : {}),
          },
        };
      });
    },
    [commitRecords],
  );

  const snoozeUntilReset = useCallback(
    (chatId: string) => {
      const entry = recordsRef.current[chatId];
      if (!entry || !entry.resetAt || entry.resetAt <= Date.now()) return;
      const wakeAt = entry.resetAt;
      commitRecords(prev => {
        const current = prev[chatId];
        if (!current) return prev;
        return { ...prev, [chatId]: { ...current, snoozedUntil: wakeAt } };
      });
      onUpdateChatSnoozeRef.current?.(chatId, wakeAt);
    },
    [commitRecords],
  );

  const wakeFromSnooze = useCallback(
    (chatId: string) => {
      const nowMs = Date.now();
      const current = recordsRef.current[chatId];
      if (!current) return;
      commitRecords(prev => {
        const entry = prev[chatId];
        if (!entry) return prev;
        return { ...prev, [chatId]: { ...entry, snoozedUntil: null } };
      });
      onUpdateChatSnoozeRef.current?.(chatId, null);
      if (current.autoResume && (!current.resetAt || current.resetAt <= nowMs)) {
        void dispatchResume(chatId, 'wake');
      }
    },
    [commitRecords, dispatchResume],
  );

  const switchAndResume = useCallback(
    async (chatId: string, targetAccountId: string) => {
      const current = recordsRef.current[chatId];
      if (!current || switchingAccountId) return;
      setActionError(null);
      setSwitchingAccountId(targetAccountId);
      const nowMs = Date.now();
      // Arm autoResume BEFORE switching so the account-change detector triggers cleanly when the switch settles.
      commitRecords(prev => {
        const entry = prev[chatId];
        if (!entry) return prev;
        return {
          ...prev,
          [chatId]: {
            ...entry,
            autoResume: true,
            armedAt: nowMs,
            armedSessionSignature: buildProviderSessionSignature(
              entry.provider,
              sourcesRef.current,
              nowMs,
            ),
          },
        };
      });
      try {
        const switched = await switchSubscriptionAccount(
          current.provider as SubscriptionProvider,
          targetAccountId,
          'resume',
        );
        if (!switched) {
          setActionError('Could not switch to the selected account.');
        }
      } catch (err) {
        setActionError(
          err instanceof Error && err.message ? err.message : 'Account switch did not complete.',
        );
      } finally {
        setSwitchingAccountId(null);
      }
    },
    [commitRecords, switchingAccountId],
  );

  const dismissBanner = useCallback((chatId: string, failedRunId: string) => {
    setDismissedRuns(prev => ({ ...prev, [chatId]: failedRunId }));
  }, []);

  return {
    now,
    activeRecovery,
    switchCandidates,
    getRecoveryForChat,
    getSwitchCandidates,
    isChatResuming: (chatId: string) => Boolean(resumingChats[chatId]),
    isResuming: Boolean(activeRecovery && resumingChats[activeRecovery.chatId]),
    switchingAccountId,
    actionError,
    setAutoResume,
    resumeNow: (chatId: string) => void dispatchResume(chatId, 'manual'),
    snoozeUntilReset,
    wakeFromSnooze,
    switchAndResume,
    dismissBanner,
  };
}
