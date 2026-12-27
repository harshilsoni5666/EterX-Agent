'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { isAppVisible, subscribeAppVisibility } from './app-visibility';
import type { ChatCommitReceipt } from './git/chat-commits';

export interface LiveChatSnapshot {
  id: string;
  title: string;
  updatedAt: number;
  traceLogs: any[];
  rewindVersion?: number;
  summaryOnly?: boolean;
  workspacePath?: string | null;
  modelSelection?: string;
  workspaceCommits?: ChatCommitReceipt[];
  isFavorite?: boolean;
}

const emptyChats: LiveChatSnapshot[] = [];
const emptyLogs: any[] = [];
const noSubscription = () => () => undefined;

/**
 * A renderer-local view of the authoritative immutable chat ledger. Ingestion
 * installs snapshots synchronously; only mounted consumers of a changed chat
 * are notified, at the next paint. Background agents never invalidate the
 * app shell merely because their transcripts changed.
 */
export class LiveChatLedger {
  private snapshot: LiveChatSnapshot[] = emptyChats;
  private positions = new Map<string, number>();
  private listeners = new Map<string, Set<() => void>>();
  private allListeners = new Set<() => void>();
  private pending = new Set<string>();
  private frame: number | null = null;
  private resumePaint?: () => void;

  getSnapshot = () => this.snapshot;
  getServerSnapshot = () => emptyChats;
  getChat = (id: string) => {
    const index = this.positions.get(id);
    return index === undefined ? undefined : this.snapshot[index];
  };

  indexOfChat(chats: LiveChatSnapshot[], id: string) {
    return chats === this.snapshot ? (this.positions.get(id) ?? -1) : chats.findIndex(chat => chat.id === id);
  }

  subscribe = (listener: () => void) => {
    this.allListeners.add(listener);
    return () => {
      this.allListeners.delete(listener);
      if (!this.allListeners.size && !this.listeners.size) this.cancelPendingPaint();
    };
  };

  subscribeChat(id: string, listener: () => void) {
    const listeners = this.listeners.get(id) || new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(id, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        this.listeners.delete(id);
        this.pending.delete(id);
      }
      if (!this.allListeners.size && !this.listeners.size) this.cancelPendingPaint();
    };
  }

  replace(chats: LiveChatSnapshot[], sameOrderAs?: LiveChatSnapshot[]) {
    if (chats === this.snapshot) return;
    // Transcript changes replace rows in place in a new array. Reuse the
    // index only if the caller based its changes on this exact snapshot.
    let next = this.positions;
    if (sameOrderAs !== this.snapshot || chats.length !== this.snapshot.length) {
      next = new Map<string, number>();
      for (let index = 0; index < chats.length; index++) next.set(chats[index].id, index);
    }
    for (const id of this.listeners.keys()) {
      const index = next.get(id);
      if (this.getChat(id) !== (index === undefined ? undefined : chats[index])) this.pending.add(id);
    }
    this.snapshot = chats;
    this.positions = next;
    this.schedulePaint();
  }

  private schedulePaint() {
    if (this.frame !== null || this.resumePaint || (!this.pending.size && !this.allListeners.size)) return;
    if (!isAppVisible()) {
      this.resumePaint = subscribeAppVisibility(() => {
        if (!isAppVisible()) return;
        this.resumePaint?.();
        this.resumePaint = undefined;
        this.schedulePaint();
      });
      return;
    }
    this.frame = window.requestAnimationFrame(() => {
      this.frame = null;
      if (!isAppVisible()) {
        this.schedulePaint();
        return;
      }
      const pending = this.pending;
      this.pending = new Set();
      const notify = new Set(this.allListeners);
      for (const id of pending) this.listeners.get(id)?.forEach(listener => notify.add(listener));
      notify.forEach(listener => listener());
    });
  }

  cancelPendingPaint() {
    this.resumePaint?.();
    this.resumePaint = undefined;
    if (this.frame !== null) window.cancelAnimationFrame(this.frame);
    this.frame = null;
    this.pending.clear();
  }
}

export function useLiveChat(ledger: LiveChatLedger | undefined, id: string) {
  const subscribe = useCallback((listener: () => void) =>
    ledger ? ledger.subscribeChat(id, listener) : noSubscription(), [ledger, id]);
  const read = useCallback(() => ledger?.getChat(id), [ledger, id]);
  return useSyncExternalStore(subscribe, read, () => undefined);
}

export function useLiveChats(ledger: LiveChatLedger | undefined, enabled: boolean) {
  return useSyncExternalStore(
    enabled && ledger ? ledger.subscribe : noSubscription,
    enabled && ledger ? ledger.getSnapshot : () => emptyChats,
    ledger?.getServerSnapshot || (() => emptyChats),
  );
}

/** Keep every metadata field, but never make transcript bytes a shell prop. */
export function projectChatMetadata<T extends LiveChatSnapshot>(previous: T[], next: T[]): T[] {
  let previousById: Map<string, T> | undefined;
  let changed = previous.length !== next.length;
  const projected = next.map((chat, index) => {
    if (previous[index]?.id !== chat.id && !previousById) {
      previousById = new Map();
      for (const item of previous) previousById.set(item.id, item);
    }
    const prior = previousById ? previousById.get(chat.id) : previous[index];
    const keys = Object.keys(chat) as Array<keyof T>;
    const same = prior && keys.length === Object.keys(prior).length &&
      keys.every(key => key === 'traceLogs' || (Object.hasOwn(prior, key) && Object.is(prior[key], chat[key])));
    const metadata = same ? prior : { ...chat, traceLogs: emptyLogs };
    if (metadata !== previous[index]) changed = true;
    return metadata;
  });
  return changed ? projected : previous;
}
