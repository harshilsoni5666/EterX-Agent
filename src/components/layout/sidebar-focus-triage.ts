import { useEffect, useRef, useState } from 'react';
import type { ChatFocusMutation, ChatFocusUpdate } from '../../lib/chat-focus';
import { ScheduledTaskRequestError, updateScheduledTaskFocus } from '../../lib/scheduled-task-sync';
import type { ScheduledTaskRecord } from '../../lib/scheduled-tasks';
import {
  cancelOfflineTriageForChat, enqueueOfflineTriage, flushOfflineTriageOutbox, readSidebarUndoNotice,
  showSidebarUndoNotice, undoLatestSidebarAction, usePendingTriageChatIds, useSidebarUndoNotice,
  type TriageOutboxEntry,
} from '../../lib/sidebar-triage';
import { useEventCallback } from '../../lib/use-event-callback';

type FocusAction = 'settle' | 'unsettle' | 'snooze' | 'unsnooze';
const actionLabels: Record<FocusAction, string> = {
  settle: 'Settled',
  unsettle: 'Restored to Focus',
  snooze: 'Snoozed',
  unsnooze: 'Woke',
};

export function useFocusTriage({
  desktop,
  updateChat,
  advance,
}: {
  desktop: boolean;
  updateChat: (id: string, update: ChatFocusUpdate, expectedUpdatedAt?: number) => ChatFocusMutation | null;
  advance: (ids: ReadonlySet<string>) => void;
}) {
  const notice = useSidebarUndoNotice();
  const pendingIds = usePendingTriageChatIds();
  const [error, setError] = useState('');
  const latestMutations = useRef(new Map<string, ChatFocusMutation>());
  const editedSinceNotice = useRef<string | null>(null);
  const taskInFlight = useRef(new Set<string>());

  const undo = useEventCallback(async () => {
    setError('');
    try {
      await undoLatestSidebarAction();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not undo this change.');
    }
  });

  useEffect(() => {
    if (!desktop) return;
    const reconnect = () => { if (navigator.onLine) void flushOfflineTriageOutbox(); };
    const onInput = () => { editedSinceNotice.current = readSidebarUndoNotice()?.id ?? null; };
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.shiftKey || event.altKey || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z') return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"], .xterm')) return;
      const current = readSidebarUndoNotice();
      if (!current || editedSinceNotice.current === current.id) return;
      event.preventDefault();
      event.stopPropagation();
      void undo();
    };
    reconnect();
    window.addEventListener('online', reconnect);
    window.addEventListener('focus', reconnect);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('input', onInput, true);
    return () => {
      window.removeEventListener('online', reconnect);
      window.removeEventListener('focus', reconnect);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('input', onInput, true);
    };
  }, [desktop, undo]);

  useEffect(() => {
    if (!desktop || pendingIds.size === 0) return;
    const timer = window.setInterval(() => {
      if (navigator.onLine) void flushOfflineTriageOutbox();
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [desktop, pendingIds.size]);

  const trackSave = (id: string, kind: TriageOutboxEntry['kind'], mutation: ChatFocusMutation) => {
    cancelOfflineTriageForChat(id);
    latestMutations.current.set(id, mutation);
    const queue = () => enqueueOfflineTriage({
      id: crypto.randomUUID(), chatId: id, kind, queuedAt: Date.now(), flush: mutation.save,
    });
    if (!navigator.onLine) queue();
    void mutation.saved.then(saved => {
      if (latestMutations.current.get(id) !== mutation) return;
      latestMutations.current.delete(id);
      if (saved) cancelOfflineTriageForChat(id);
      else queue();
    });
  };

  const change = useEventCallback((ids: readonly string[], action: FocusAction, wakeAt?: number) => {
    setError('');
    if (action === 'snooze' && (wakeAt === undefined || wakeAt <= Date.now())) {
      throw new Error('Choose a snooze time in the future.');
    }
    const update: ChatFocusUpdate = {
      focusSettled: action === 'settle',
      focusWakeAt: action === 'snooze' ? wakeAt : action === 'unsnooze' ? Date.now() : null,
    };
    const changed = new Map<string, ChatFocusMutation>();
    for (const id of new Set(ids)) {
      const mutation = updateChat(id, update);
      if (!mutation) continue;
      changed.set(id, mutation);
      trackSave(id, action, mutation);
    }
    if (!changed.size) throw new Error('This chat changed. Check its latest status and try again.');
    if (action === 'settle' || action === 'snooze') advance(new Set(changed.keys()));
    showSidebarUndoNotice({
      label: `${actionLabels[action]} ${changed.size === 1 ? 'chat' : `${changed.size} chats`}`,
      count: changed.size,
      undo: () => {
        for (const [id, mutation] of changed) {
          const previous = mutation.previous;
          const restored = updateChat(id, {
            focusSettled: previous.focusSettled,
            focusWakeAt: previous.focusWakeAt,
          }, mutation.updatedAt);
          if (restored) trackSave(id, action, restored);
        }
      },
    });
  });

  const settleTask = useEventCallback(async (task: ScheduledTaskRecord, settled: boolean) => {
    if (taskInFlight.current.has(task.id)) return;
    setError('');
    const key = 'task:' + task.id;
    const taskAction = settled ? 'settle' : 'restore';
    const saveTask = () => updateScheduledTaskFocus(task.id, { action: taskAction });
    let taskWasQueued = false;
    let writeStarted = false;
    const queue = () => {
      taskWasQueued = true;
      enqueueOfflineTriage({
        id: crypto.randomUUID(), chatId: key, kind: settled ? 'settle' : 'unsettle', queuedAt: Date.now(),
        flush: async () => {
          writeStarted = true;
          try {
            await saveTask();
          } catch (failure) {
            if (!(failure instanceof ScheduledTaskRequestError) || failure.status >= 500) throw failure;
            setError(failure.message);
          }
          return true;
        },
      });
    };
    taskInFlight.current.add(task.id);
    try {
      if (!navigator.onLine && settled) queue();
      else {
        try { await saveTask(); }
        catch (failure) {
          if (!settled || failure instanceof ScheduledTaskRequestError) throw failure;
          queue();
        }
      }
    } finally {
      taskInFlight.current.delete(task.id);
    }
    showSidebarUndoNotice({
      label: settled ? 'Settled task' : 'Restored task',
      undo: async () => {
        const cancelled = cancelOfflineTriageForChat(key);
        if (taskWasQueued && cancelled && !writeStarted) return;
        await updateScheduledTaskFocus(task.id, { action: settled ? 'restore' : 'settle' });
      },
    });
  });

  const dismissWoke = useEventCallback((id: string, at: number) => {
    updateChat(id, { focusWokeDismissedAt: at });
  });

  return { notice, pendingIds, error, setError, undo, change, settleTask, dismissWoke };
}
