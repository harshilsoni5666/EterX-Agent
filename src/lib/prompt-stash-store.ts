'use client';

/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import { useCallback, useSyncExternalStore } from 'react';
import type { AssistantCitation } from './chat-citations/text-selection';
import type { ReviewCommentContext } from './diff/review-comment-context';

export const PROMPT_STASH_STORAGE_KEY = 'eterx:prompt-stash:v1';
export const MAX_STASH_ENTRIES = 50;

export interface PromptStashEntry {
  readonly id: string;
  readonly createdAt: number;
  readonly prompt: string;
  readonly citations: ReadonlyArray<AssistantCitation>;
  readonly reviewComments: ReadonlyArray<ReviewCommentContext>;
}

const EMPTY_ENTRIES: ReadonlyArray<PromptStashEntry> = Object.freeze([]);
let cachedEntries: ReadonlyArray<PromptStashEntry> | null = null;
let storageReady = false;
let seq = 0;
const listeners = new Set<() => void>();

function nextStashId(): string {
  seq += 1;
  return `ps_${Date.now().toString(36)}_${seq.toString(36)}`;
}

function isValidEntry(value: unknown): value is PromptStashEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<PromptStashEntry>;
  return (
    typeof entry.id === 'string' &&
    entry.id.length > 0 &&
    typeof entry.createdAt === 'number' &&
    Number.isFinite(entry.createdAt) &&
    typeof entry.prompt === 'string' &&
    Array.isArray(entry.citations) &&
    Array.isArray(entry.reviewComments)
  );
}

function parseEntries(raw: string | null): ReadonlyArray<PromptStashEntry> {
  if (!raw) return EMPTY_ENTRIES;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_ENTRIES;
    return parsed.filter(isValidEntry).slice(0, MAX_STASH_ENTRIES);
  } catch {
    return EMPTY_ENTRIES;
  }
}

function readFromStorage(): ReadonlyArray<PromptStashEntry> {
  if (typeof window === 'undefined') return EMPTY_ENTRIES;
  try {
    return parseEntries(window.localStorage.getItem(PROMPT_STASH_STORAGE_KEY));
  } catch {
    return cachedEntries ?? EMPTY_ENTRIES;
  }
}

function ensureLoaded(): ReadonlyArray<PromptStashEntry> {
  if (cachedEntries === null) {
    cachedEntries = readFromStorage();
    if (!storageReady && typeof window !== 'undefined') {
      storageReady = true;
      window.addEventListener('storage', (event) => {
        if (event.key !== PROMPT_STASH_STORAGE_KEY) return;
        cachedEntries = parseEntries(event.newValue);
        notify();
      });
    }
  }
  return cachedEntries;
}

function notify() {
  listeners.forEach((fn) => fn());
}

function persist(entries: ReadonlyArray<PromptStashEntry>): { ok: boolean; error?: string } {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(PROMPT_STASH_STORAGE_KEY, JSON.stringify(entries));
    } catch {
      return { ok: false, error: 'Could not save stashed draft (storage full or unavailable).' };
    }
  }
  cachedEntries = entries;
  notify();
  return { ok: true };
}

export function hasStashableDraft(draft: {
  prompt: string;
  citations: ReadonlyArray<AssistantCitation>;
  reviewComments: ReadonlyArray<ReviewCommentContext>;
}): boolean {
  return (
    draft.prompt.trim().length > 0 ||
    draft.citations.length > 0 ||
    draft.reviewComments.length > 0
  );
}

export function getStashEntries(): ReadonlyArray<PromptStashEntry> {
  return ensureLoaded();
}

export function usePromptStash(): ReadonlyArray<PromptStashEntry> {
  return useSyncExternalStore(
    useCallback((fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    }, []),
    () => getStashEntries(),
    () => EMPTY_ENTRIES,
  );
}

export function addStashEntry(draft: {
  prompt: string;
  citations: ReadonlyArray<AssistantCitation>;
  reviewComments: ReadonlyArray<ReviewCommentContext>;
}, now = Date.now()): { ok: boolean; entry?: PromptStashEntry; error?: string } {
  if (!hasStashableDraft(draft)) return { ok: false };
  const entry: PromptStashEntry = {
    id: nextStashId(),
    createdAt: now,
    prompt: draft.prompt,
    citations: [...draft.citations],
    reviewComments: [...draft.reviewComments],
  };
  const next = [entry, ...ensureLoaded()].slice(0, MAX_STASH_ENTRIES);
  const result = persist(next);
  if (!result.ok) return result;
  return { ok: true, entry };
}

/**
 * Restores the chosen entry while atomically parking any non-empty current draft
 * at the top of the stash so nothing is ever overwritten.
 */
export function popStashEntryWithSwap(
  entryId: string,
  currentDraft: {
    prompt: string;
    citations: ReadonlyArray<AssistantCitation>;
    reviewComments: ReadonlyArray<ReviewCommentContext>;
  },
  now = Date.now(),
): { ok: boolean; restored?: PromptStashEntry; swapped?: boolean; error?: string } {
  const existing = ensureLoaded();
  const target = existing.find((item) => item.id === entryId);
  if (!target) return { ok: false, error: 'That stashed draft is no longer available.' };

  const remaining = existing.filter((item) => item.id !== entryId);
  const swapped = hasStashableDraft(currentDraft);
  const next = swapped
    ? [
        {
          id: nextStashId(),
          createdAt: now,
          prompt: currentDraft.prompt,
          citations: [...currentDraft.citations],
          reviewComments: [...currentDraft.reviewComments],
        },
        ...remaining,
      ].slice(0, MAX_STASH_ENTRIES)
    : remaining;

  const result = persist(next);
  if (!result.ok) return result;
  return { ok: true, restored: target, swapped };
}

export function removeStashEntry(entryId: string): boolean {
  const existing = ensureLoaded();
  const next = existing.filter((item) => item.id !== entryId);
  if (next.length === existing.length) return false;
  return persist(next).ok;
}

export function clearPromptStash(): boolean {
  if (!ensureLoaded().length) return true;
  return persist(EMPTY_ENTRIES).ok;
}

export function formatRelativeStashTime(createdAt: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - createdAt) / 1000));
  if (diffSec < 45) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** Test-only reset helper so integration tests never leak state across cases. */
export function resetPromptStashForTests(): void {
  cachedEntries = EMPTY_ENTRIES;
  notify();
}
