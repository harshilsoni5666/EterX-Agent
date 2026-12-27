'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { formatReviewCommentBlock } from './diff/review-comment-format';
import type { ReviewCommentContext } from './diff/review-comment-context';

const EMPTY_COMMENTS: ReadonlyArray<ReviewCommentContext> = Object.freeze([]);
const commentsByOwner = new Map<string, ReadonlyArray<ReviewCommentContext>>();
const transferredOwners = new Map<string, string>();
const listeners = new Map<string, Set<() => void>>();

let commentSeq = 0;

export function nextReviewCommentId(): string {
  commentSeq += 1;
  return `rc_${Date.now().toString(36)}_${commentSeq.toString(36)}`;
}

export function resolveReviewCommentOwner(owner: string): string {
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
  const key = resolveReviewCommentOwner(owner);
  const set = listeners.get(key) ?? new Set<() => void>();
  set.add(fn);
  listeners.set(key, set);
  return () => {
    set.delete(fn);
    if (!set.size && listeners.get(key) === set) listeners.delete(key);
    const current = resolveReviewCommentOwner(owner);
    if (current !== key) {
      const currentSet = listeners.get(current);
      currentSet?.delete(fn);
      if (currentSet && !currentSet.size) listeners.delete(current);
    }
  };
}

export function getReviewComments(owner: string): ReadonlyArray<ReviewCommentContext> {
  return commentsByOwner.get(resolveReviewCommentOwner(owner)) ?? EMPTY_COMMENTS;
}

export function useReviewComments(owner: string): ReadonlyArray<ReviewCommentContext> {
  return useSyncExternalStore(
    useCallback((fn) => subscribe(owner, fn), [owner]),
    () => getReviewComments(owner),
    () => EMPTY_COMMENTS,
  );
}

export function addReviewComment(owner: string, comment: ReviewCommentContext): void {
  const key = resolveReviewCommentOwner(owner);
  const previous = commentsByOwner.get(key) ?? EMPTY_COMMENTS;
  commentsByOwner.set(key, [...previous, comment]);
  notify(key);
}

export function removeReviewComment(owner: string, commentId: string): void {
  const key = resolveReviewCommentOwner(owner);
  const previous = commentsByOwner.get(key);
  if (!previous) return;
  const next = previous.filter((item) => item.id !== commentId);
  if (next.length === previous.length) return;
  if (next.length === 0) commentsByOwner.delete(key);
  else commentsByOwner.set(key, next);
  notify(key);
}

export function clearReviewComments(owner: string): ReadonlyArray<ReviewCommentContext> {
  const key = resolveReviewCommentOwner(owner);
  const previous = commentsByOwner.get(key) ?? EMPTY_COMMENTS;
  if (!previous.length) return EMPTY_COMMENTS;
  commentsByOwner.delete(key);
  notify(key);
  return previous;
}

export function restoreReviewComments(
  owner: string,
  snapshot: ReadonlyArray<ReviewCommentContext>,
): void {
  if (!snapshot.length) return;
  const key = resolveReviewCommentOwner(owner);
  const current = commentsByOwner.get(key) ?? EMPTY_COMMENTS;
  const seen = new Set(current.map((item) => item.id));
  const merged = [...snapshot.filter((item) => !seen.has(item.id)), ...current];
  commentsByOwner.set(key, merged);
  notify(key);
}

export function transferReviewComments(from: string, to: string): void {
  const sourceKey = resolveReviewCommentOwner(from);
  const targetKey = resolveReviewCommentOwner(to);
  if (sourceKey === targetKey) return;
  transferredOwners.set(sourceKey, targetKey);
  const source = commentsByOwner.get(sourceKey);
  if (source?.length) {
    const target = commentsByOwner.get(targetKey) ?? EMPTY_COMMENTS;
    const seen = new Set(target.map((item) => item.id));
    commentsByOwner.set(targetKey, [...target, ...source.filter((item) => !seen.has(item.id))]);
    commentsByOwner.delete(sourceKey);
  }
  const sourceListeners = listeners.get(sourceKey);
  const targetListeners = listeners.get(targetKey);
  if (sourceListeners?.size) {
    const merged = targetListeners ?? new Set<() => void>();
    for (const fn of sourceListeners) merged.add(fn);
    listeners.set(targetKey, merged);
    listeners.delete(sourceKey);
    merged.forEach((fn) => fn());
  } else {
    targetListeners?.forEach((fn) => fn());
  }
}

export function composePromptWithReviewComments(
  promptText: string,
  comments: ReadonlyArray<ReviewCommentContext>,
): string {
  if (!comments.length) return promptText;
  const blocks = comments.map((comment) =>
    formatReviewCommentBlock({
      sectionId: comment.sectionId,
      sectionTitle: comment.sectionTitle,
      filePath: comment.filePath,
      rangeLabel: comment.rangeLabel,
      text: comment.text,
      diff: comment.diff,
    }),
  );
  const trimmed = promptText.trim();
  return trimmed ? `${trimmed}\n\n${blocks.join('\n\n')}` : blocks.join('\n\n');
}
