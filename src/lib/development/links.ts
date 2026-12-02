'use client';

import { useMemo, useSyncExternalStore } from 'react';
import { appStorage, subscribeAppStorageKeys } from '../client-storage';
import type { DevelopmentScope, DevelopmentTarget, WorkItem } from './types';

export type DevelopmentLink = {
  scope: DevelopmentScope;
  target: DevelopmentTarget;
  item: WorkItem;
};

const storageKey = (chatId: string) => 'eterx_development_links_' + chatId;
const empty = '[]';

function decode(raw: string): DevelopmentLink[] {
  try {
    const data: unknown = JSON.parse(raw);
    return Array.isArray(data) ? data.filter(link => link?.scope?.root && link?.target?.key && link?.item?.id) : [];
  } catch { return []; }
}

export function useDevelopmentLinks(chatId: string | null) {
  const key = chatId ? storageKey(chatId) : '';
  const raw = useSyncExternalStore(
    onChange => key ? subscribeAppStorageKeys([key], onChange) : () => {},
    () => key ? appStorage.getItem(key) || empty : empty,
    () => empty,
  );
  return useMemo(() => decode(raw), [raw]);
}

export function readDevelopmentLinks(chatId: string) {
  return decode(appStorage.getItem(storageKey(chatId)) || empty);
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
