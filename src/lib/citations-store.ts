'use client';

/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import { useCallback, useSyncExternalStore } from 'react';
import { formatAssistantQuoteBlock } from './chat-citations/citation-format';
import type { AssistantCitation } from './chat-citations/text-selection';

const EMPTY_CITATIONS: ReadonlyArray<AssistantCitation> = Object.freeze([]);
const citationsByOwner = new Map<string, ReadonlyArray<AssistantCitation>>();
const transferredOwners = new Map<string, string>();
const listeners = new Map<string, Set<() => void>>();

let citationSeq = 0;

export function nextCitationId(): string {
  citationSeq += 1;
  return `aq_${Date.now().toString(36)}_${citationSeq.toString(36)}`;
}

export function resolveCitationOwner(owner: string): string {
  let current = owner || 'terminal-draft-initial';
  const visited = new Set<string>();
  while (transferredOwners.has(current) && !visited.has(current)) {
    visited.add(current);
    current = transferredOwners.get(current)!;
  }
  return current;
}

function notify(owner: string) {
  listeners.get(owner)?.forEach((fn) => fn());
}

function subscribe(owner: string, fn: () => void): () => void {
  const key = resolveCitationOwner(owner);
  const set = listeners.get(key) ?? new Set<() => void>();
  set.add(fn);
  listeners.set(key, set);
  return () => {
    set.delete(fn);
    if (!set.size && listeners.get(key) === set) listeners.delete(key);
    const current = resolveCitationOwner(owner);
    if (current !== key) {
      const currentSet = listeners.get(current);
      currentSet?.delete(fn);
      if (currentSet && !currentSet.size) listeners.delete(current);
    }
  };
}

export function getCitations(owner: string): ReadonlyArray<AssistantCitation> {
  return citationsByOwner.get(resolveCitationOwner(owner)) ?? EMPTY_CITATIONS;
}

export function useCitations(owner: string): ReadonlyArray<AssistantCitation> {
  return useSyncExternalStore(
    useCallback((fn) => subscribe(owner, fn), [owner]),
    () => getCitations(owner),
    () => EMPTY_CITATIONS,
  );
}

export function addCitation(owner: string, citation: AssistantCitation): void {
  const key = resolveCitationOwner(owner);
  const previous = citationsByOwner.get(key) ?? EMPTY_CITATIONS;
  citationsByOwner.set(key, [...previous, citation]);
  notify(key);
}

export function removeCitation(owner: string, citationId: string): void {
  const key = resolveCitationOwner(owner);
  const previous = citationsByOwner.get(key);
  if (!previous) return;
  const next = previous.filter((item) => item.id !== citationId);
  if (next.length === previous.length) return;
  if (next.length === 0) citationsByOwner.delete(key);
  else citationsByOwner.set(key, next);
  notify(key);
}

export function clearCitations(owner: string): ReadonlyArray<AssistantCitation> {
  const key = resolveCitationOwner(owner);
  const previous = citationsByOwner.get(key) ?? EMPTY_CITATIONS;
  if (!previous.length) return EMPTY_CITATIONS;
  citationsByOwner.delete(key);
  notify(key);
  return previous;
}

export function restoreCitations(
  owner: string,
  snapshot: ReadonlyArray<AssistantCitation>,
): void {
  if (!snapshot.length) return;
  const key = resolveCitationOwner(owner);
  const current = citationsByOwner.get(key) ?? EMPTY_CITATIONS;
  const seen = new Set(current.map((item) => item.id));
  const merged = [...snapshot.filter((item) => !seen.has(item.id)), ...current];
  citationsByOwner.set(key, merged);
  notify(key);
}

export function transferCitations(from: string, to: string): void {
  const sourceKey = resolveCitationOwner(from);
  const targetKey = resolveCitationOwner(to);
  if (sourceKey === targetKey) return;
  transferredOwners.set(sourceKey, targetKey);
  const source = citationsByOwner.get(sourceKey);
  if (source?.length) {
    const target = citationsByOwner.get(targetKey) ?? EMPTY_CITATIONS;
    const seen = new Set(target.map((item) => item.id));
    citationsByOwner.set(targetKey, [...target, ...source.filter((item) => !seen.has(item.id))]);
    citationsByOwner.delete(sourceKey);
  }
  const sourceListeners = listeners.get(sourceKey);
  const targetListeners = listeners.get(targetKey);
  if (sourceListeners?.size) {
    const merged = targetListeners ?? new Set<() => void>();
    for (const fn of sourceListeners) merged.add(fn);
    listeners.set(targetKey, merged);
    listeners.delete(sourceKey);
  }
  notify(targetKey);
}

export function composePromptWithCitations(
  prompt: string,
  citations: ReadonlyArray<AssistantCitation>,
): string {
  if (!citations.length) return prompt;
  const blocks = citations.map((citation) => formatAssistantQuoteBlock(citation)).join('\n\n');
  const trimmed = prompt.trim();
  if (!trimmed) {
    return `${blocks}\n\nPlease address the quoted passage${citations.length === 1 ? '' : 's'} above.`;
  }
  return `${blocks}\n\n${trimmed}`;
}
