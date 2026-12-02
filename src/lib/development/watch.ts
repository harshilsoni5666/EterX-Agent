'use client';

import { useEffect, useRef } from 'react';
import { appStorageReady } from '../client-storage';
import { subscribeAppVisibility } from '../app-visibility';
import { readDevelopment } from './client';
import { readDevelopmentLinks, readWatchedPulls, recordPullStatus, refreshDevelopmentLink, WATCH_CHANGED_EVENT, type DevelopmentLink } from './links';
import type { PullStatus } from './activity';
import type { Issue } from './types';

const PULL_INTERVAL = 60_000;
const CLOSED_PULL_INTERVAL = 5 * 60_000;
const ISSUE_INTERVAL = 180_000;
const POLL_INTERVAL = 25_000;
const LOCAL_LINK_LIMIT = 4;
const linkKey = (link: DevelopmentLink) => JSON.stringify([link.target.key, link.item.kind, link.item.id]);

export function useDevelopmentWatch(chats: readonly { id: string }[], activeChatId: string | null, enabled = true) {
  const selection = useRef({ chats, activeChatId });
  selection.current = { chats, activeChatId };
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const issueReads = new Map<string, number>();
    let ticking = false;
    const poll = async () => {
      const startedAt = Date.now();
      const ids = new Set(selection.current.chats.map(chat => chat.id));
      const pulls = readWatchedPulls(ids).filter(({ link }) => {
        const watch = link.watch;
        const state = watch?.last?.item.state;
        const interval = state === 'closed' ? CLOSED_PULL_INTERVAL : PULL_INTERVAL;
        return watch && startedAt - watch.checkedAt >= interval && (!watch.checkedAt || state !== 'merged');
      }).sort((left, right) => (left.link.watch?.checkedAt || 0) - (right.link.watch?.checkedAt || 0));
      const groups = new Map<string, typeof pulls>();
      for (const pull of pulls) {
        const key = linkKey(pull.link);
        if (groups.has(key)) groups.get(key)!.push(pull);
        else if (groups.size < LOCAL_LINK_LIMIT) groups.set(key, [pull]);
      }
      const requests = [...groups.values()].map(async group => {
        const { link } = group[0];
        try {
          const status = await readDevelopment<PullStatus>(link.scope, {
            action: 'pull-status', id: link.item.id, targetKey: link.target.key,
          }, controller.signal);
          if (!controller.signal.aborted) group.forEach(entry => recordPullStatus(entry.chatId, entry.link, status));
        } catch (error) {
          if (!controller.signal.aborted) group.forEach(entry => recordPullStatus(entry.chatId, entry.link, null, error instanceof Error ? error.message : 'Could not refresh this pull request.'));
        }
      });
      const active = selection.current.activeChatId;
      const issues = active ? readDevelopmentLinks(active).filter(link => link.item.kind === 'issue' && startedAt - (issueReads.get(linkKey(link)) || 0) >= ISSUE_INTERVAL).slice(0, 3) : [];
      await Promise.allSettled([...requests, ...issues.map(async link => {
        issueReads.set(linkKey(link), startedAt);
        if (issueReads.size > 100) issueReads.delete(issueReads.keys().next().value!);
        const item = await readDevelopment<Issue>(link.scope, { action: 'issue-status', id: link.item.id, targetKey: link.target.key }, controller.signal);
        if (active && !controller.signal.aborted) refreshDevelopmentLink(active, { ...link, item });
      })]);
    };
    const tick = async () => {
      if (ticking || controller.signal.aborted) return;
      ticking = true;
      try {
        const ready = await appStorageReady;
        if (!ready || controller.signal.aborted) return;
        if (navigator.locks) {
          await navigator.locks.request('eterx-development-watch', { ifAvailable: true }, lock => lock && !controller.signal.aborted ? poll() : undefined);
        } else await poll();
      } finally { ticking = false; }
    };
    const requestTick = () => { void tick().catch(() => {}); };
    requestTick();
    const interval = window.setInterval(requestTick, POLL_INTERVAL);
    window.addEventListener(WATCH_CHANGED_EVENT, requestTick);
    const unsubscribe = subscribeAppVisibility(requestTick);
    return () => { controller.abort(); window.clearInterval(interval); window.removeEventListener(WATCH_CHANGED_EVENT, requestTick); unsubscribe(); };
  }, [enabled, activeChatId]);
}
