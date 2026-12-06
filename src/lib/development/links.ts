'use client';

import { useMemo, useSyncExternalStore } from 'react';
import { appStorage, subscribeAppStorageKeys } from '../client-storage';
import type { DevelopmentScope, DevelopmentTarget, WorkItem } from './types';
import { pullActivity, type PullStatus, type PullWatch } from './activity';

export type DevelopmentLink = {
  scope: DevelopmentScope;
  target: DevelopmentTarget;
  item: WorkItem;
  watch?: PullWatch;
  relatedIssue?: { targetKey: string; id: string };
};

export const DEVELOPMENT_LINK_PREFIX = 'eterx_development_links_';
const linkPrefix = DEVELOPMENT_LINK_PREFIX;
const storageKey = (chatId: string) => linkPrefix + chatId;
const empty = '[]';
export const WATCH_CHANGED_EVENT = 'eterx-development-watch-changed';

export function isTrackerIssue(link: DevelopmentLink) {
  return link.item.kind === 'issue' && (link.scope?.tracker === 'jira' || link.scope?.tracker === 'linear');
}

export function decodeDevelopmentLinks(raw: string): DevelopmentLink[] {
  try {
    const data: unknown = JSON.parse(raw);
    return Array.isArray(data)
      ? data.filter(link => link?.target?.key && link?.item?.id && (link.scope?.root || isTrackerIssue(link)))
      : [];
  } catch { return []; }
}

export function useDevelopmentLinks(chatId: string | null) {
  const key = chatId ? storageKey(chatId) : '';
  const raw = useSyncExternalStore(
    onChange => key ? subscribeAppStorageKeys([key], onChange) : () => {},
    () => key ? appStorage.getItem(key) || empty : empty,
    () => empty,
  );
  return useMemo(() => decodeDevelopmentLinks(raw), [raw]);
}

export function readDevelopmentLinks(chatId: string) {
  return decodeDevelopmentLinks(appStorage.getItem(storageKey(chatId)) || empty);
}

export function sameDevelopmentItem(left: DevelopmentLink, right: DevelopmentLink) {
  return left.target.key === right.target.key && left.item.kind === right.item.kind && left.item.id === right.item.id;
}

export function summarizeItem(item: WorkItem): WorkItem {
  const { kind, id, label, title, state, status, author, url, updatedAt } = item;
  return { kind, id, label, title, state, status, author, url, updatedAt };
}

export function saveDevelopmentLink(chatId: string, link: DevelopmentLink, linked: boolean) {
  const previous = readDevelopmentLinks(chatId);
  const existing = previous.find(item => sameDevelopmentItem(item, link));
  if (!existing && !linked) return;
  if (!existing && previous.length >= 50) throw new Error('This chat has 50 linked items. Remove a link before adding another.');
  const updated = { ...existing, ...link, item: summarizeItem(link.item) };
  const next = existing ? previous.flatMap(item => item !== existing ? [item] : linked ? [updated] : []) : [...previous, updated];
  appStorage.setItem(storageKey(chatId), JSON.stringify(next));
}

export function refreshDevelopmentLink(chatId: string, link: DevelopmentLink) {
  const stored = readDevelopmentLinks(chatId).find(item => sameDevelopmentItem(item, link));
  if (stored) saveDevelopmentLink(chatId, { ...stored, item: link.item }, true);
}

export function readWatchedPulls(chatIds: ReadonlySet<string>) {
  return appStorage.entries(linkPrefix).flatMap(([key, raw]) => {
    const chatId = key.slice(linkPrefix.length);
    if (!chatIds.has(chatId)) return [];
    return decodeDevelopmentLinks(raw).filter(link => link.item.kind === 'pull-request' && link.watch?.enabled).map(link => ({ chatId, link }));
  });
}

export function setPullWatch(chatId: string, link: DevelopmentLink, enabled: boolean) {
  const stored = readDevelopmentLinks(chatId).find(item => sameDevelopmentItem(item, link));
  if (!stored && !enabled) return;
  saveDevelopmentLink(chatId, {
    ...link, watch: { ...stored?.watch, enabled, checkedAt: 0, events: stored?.watch?.events || [], error: undefined },
  }, true);
  window.dispatchEvent(new Event(WATCH_CHANGED_EVENT));
}

export function recordPullStatus(chatId: string, link: DevelopmentLink, snapshot: PullStatus | null, error?: string) {
  const stored = readDevelopmentLinks(chatId).find(item => sameDevelopmentItem(item, link));
  if (!stored?.watch?.enabled) return;
  const now = Date.now();
  const previous = stored.watch.last;
  const latest = snapshot && previous ? {
    ...snapshot, reviews: snapshot.reviews || previous.reviews,
  } : snapshot;
  const events = latest && previous ? pullActivity(previous, latest).map(text => ({ at: now, text })) : [];
  saveDevelopmentLink(chatId, {
    ...stored, item: latest?.item || stored.item, watch: {
      enabled: true, checkedAt: now, last: latest || previous, error, events: [...events, ...stored.watch.events].slice(0, 12),
    },
  }, true);
}
