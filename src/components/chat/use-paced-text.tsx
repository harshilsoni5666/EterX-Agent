'use client';

import React, { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isFeedTurnBoundary } from '../../lib/chat-feed-lifecycle';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';
import {
  createPlaybackHistory,
  hasSeenPlaybackId,
  matchesPreviouslyReadPlaybackText,
  normalizePlaybackText,
  rememberPlaybackRender,
  rememberPlaybackSource,
  type PlaybackEntry,
  type PlaybackHistory,
} from '../../lib/chat-playback-history';

export const getTextPlaybackId = (log: any): string => {
  const id = log?._feedPresentationId ?? log?.traceId ?? log?.id ?? log?._traceIdx;
  return `${log?.type || 'text'}:${id ?? log?.startTime ?? log?.timestamp ?? ''}`;
};

const PlaybackContext = createContext<{ history: PlaybackHistory; owners: Map<string, string> } | null>(null);

/** The initial transcript and anything received while details were closed are
 * already read. Only text first mounted in its arrival commit can type in. */
export function TextPlaybackScope({ logs, children }: { logs: any[]; children: React.ReactNode }) {
  const committed = useRef<{ entries: PlaybackEntry[]; owners: Map<string, string> } | null>(null);
  const snapshot = useMemo(() => {
    const previous = committed.current;
    let owner = 'preamble';
    let turn = 0;
    const entries: PlaybackEntry[] = [];
    let ownersChanged = !previous;
    for (const log of logs) {
      if (isFeedTurnBoundary(log)) {
        owner = `turn:${++turn}`;
        continue;
      }
      if (log?.type !== 'answer' && log?.type !== 'work_note') continue;
      const id = getTextPlaybackId(log);
      const text = String(log.text || '');
      const prior = previous?.entries[entries.length];
      if (prior && prior.id === id && prior.owner === owner) {
        entries.push(prior.text === text ? prior : { id, owner, text });
      } else {
        ownersChanged = true;
        entries.push({ id, owner, text });
      }
    }
    // The context describes ownership. A token extending an existing entry
    // does not need to invalidate every historical answer and work note.
    const owners = previous && !ownersChanged && entries.length === previous.entries.length
      ? previous.owners : new Map(entries.map(entry => [entry.id, entry.owner] as const));
    return { entries, owners };
  }, [logs]);
  const { entries, owners } = snapshot;
  const [history] = useState<PlaybackHistory>(() => createPlaybackHistory(entries));
  useLayoutEffect(() => {
    // Replay a changed suffix in order, including duplicate IDs in recovered
    // transcripts. The initializer already recorded the first commit.
    const previous = committed.current;
    if (previous) {
      let index = 0;
      while (index < entries.length && previous.entries[index] === entries[index]) index++;
      for (; index < entries.length; index++) rememberPlaybackSource(history, entries[index]);
    }
    committed.current = snapshot;
  }, [entries, history, snapshot]);
  const value = useMemo(() => ({ history, owners }), [history, owners]);
  return <PlaybackContext.Provider value={value}>{children}</PlaybackContext.Provider>;
}

type PlaybackJob = (now: number) => boolean;
const jobs = new Set<PlaybackJob>();
let frame: number | null = null;
let lastFrame = 0;

// A single frame source for visible prose at up to 60fps. No per-character
// timers, DOM measurements, or animation queues per agent.
function tick(now: number) {
  frame = null;
  if (now - lastFrame >= 15) {
    lastFrame = now;
    for (const job of jobs) if (!job(now)) jobs.delete(job);
  }
  if (jobs.size && frame === null) frame = window.requestAnimationFrame(tick);
}

function schedule(job: PlaybackJob) {
  jobs.add(job);
  if (frame === null) frame = window.requestAnimationFrame(tick);
}

function cancel(job: PlaybackJob) {
  jobs.delete(job);
  if (!jobs.size && frame !== null) {
    window.cancelAnimationFrame(frame);
    frame = null;
  }
}

// Preserve surrogate pairs and avoid momentarily turning an unfinished link
// target into a different URL. These boundaries concern display only.
function safePrefixEnd(text: string, end: number) {
  // A complete snapshot has no reveal boundary. In particular the common
  // streaming path shouldn't search the entire reply for every small delta.
  if (end >= text.length || end <= 0) return end;
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
  // Reveal a complete inline link as one unit instead of typing its Markdown
  // punctuation and native path before replacing it with a file chip.
  const opening = text.lastIndexOf('[', end - 1);
  if (opening >= 0 && text[opening - 1] !== '\\') {
    const destination = text.indexOf('](', opening);
    if (destination >= opening && !/[\[\]\n]/.test(text.slice(opening + 1, destination))) {
      const closing = text.indexOf(')', destination + 2);
      if (closing >= end) end = closing + 1;
    }
  }
  const link = text.lastIndexOf('](', end);
  if (link >= 0) {
    const closing = text.indexOf(')', link + 2);
    if (closing >= end) end = closing + 1;
  }
  return end;
}

export function usePacedText(text: string, live: boolean, enabled: boolean, playbackId?: string) {
  const playback = useContext(PlaybackContext);
  const rootRef = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(() => {
    if (!enabled || !playbackId || !playback || hasSeenPlaybackId(playback.history, playbackId)) return text;
    const owner = playback.owners.get(playbackId) || 'preamble';
    const normalized = normalizePlaybackText(text);
    if (matchesPreviouslyReadPlaybackText(playback.history, owner, normalized, playback.owners)) return text;
    return text.slice(0, safePrefixEnd(text, Math.min(2, text.length)));
  });
  const owner = playbackId ? playback?.owners.get(playbackId) : undefined;
  const history = playback?.history;
  useLayoutEffect(() => {
    if (enabled && history && playbackId) {
      // Remember the actual renderer input too: normalization can make it
      // differ from the raw trace retained by the parent scope.
      rememberPlaybackRender(history, playbackId, owner || 'preamble', text);
    }
  }, [enabled, history, playbackId, owner, text]);
  const state = useRef({ target: text, shown, revealed: shown, animate: live || shown !== text, live, visible: null as boolean | null, reduced: false, last: 0, carry: 0, rate: 1800 });
  const job = useMemo<PlaybackJob>(() => now => {
    const current = state.current;
    // The intersection callback schedules the first visible frame. Polling
    // while awaiting it can run indefinitely for a detached feed.
    if (current.visible === null && isAppVisible() && !current.reduced) return false;
    if (!current.visible || current.reduced || !isAppVisible()) {
      current.shown = current.target;
      if (!current.revealed.startsWith(current.target)) current.revealed = current.target;
      setShown(current.target);
      return false;
    }
    const remaining = current.target.length - current.shown.length;
    if (remaining <= 0) return false;
    const elapsed = current.last ? Math.min(48, Math.max(1, now - current.last)) : 16;
    current.last = now;
    // Live tokens paint near-instantly on the next 60fps frame (while keeping
    // surrogate-pair and inline link-chip boundaries intact). Large bursts
    // sweep smoothly at high speed instead of lagging behind the model.
    if (current.live && remaining <= 240) {
      current.shown = current.target;
      current.revealed = current.shown;
      current.carry = 0;
      setShown(current.shown);
      return false;
    }
    const desiredRate = Math.min(24000, 1800 + remaining * 12);
    current.rate += (desiredRate - current.rate) * (1 - Math.exp(-elapsed / 60));
    current.carry += current.rate * elapsed / 1000;
    const budget = Math.min(512, Math.floor(current.carry));
    current.carry -= Math.floor(current.carry);
    if (budget < 1) return true;
    const end = safePrefixEnd(current.target, Math.min(current.target.length, current.shown.length + budget));
    current.shown = current.target.slice(0, end);
    current.revealed = current.shown;
    setShown(current.shown);
    return end < current.target.length;
  }, []);

  useLayoutEffect(() => {
    const current = state.current;
    const wasCaughtUp = current.target === current.shown;
    current.live = live;
    current.animate ||= live;
    current.target = text;
    if (!enabled) {
      cancel(job);
      current.shown = text;
      if (!current.revealed.startsWith(text)) current.revealed = text;
      return;
    }
    if (current.revealed.startsWith(text)) {
      // Every glyph in this snapshot has already been displayed, even when
      // the provider regrows a truncated snapshot in several smaller chunks.
      cancel(job);
      current.shown = text;
      setShown(text);
      return;
    }
    // A shorter snapshot may be authoritative for this frame, but previously
    // displayed glyphs must not type again when its cumulative text returns.
    if (text.startsWith(current.revealed) && current.revealed.length > current.shown.length) {
      current.shown = current.revealed;
      setShown(current.shown);
    }
    // Corrections/replacements are authoritative; never type across stale text.
    if (!current.animate || !text.startsWith(current.shown) || current.reduced || !isAppVisible() || current.visible === false) {
      cancel(job);
      current.shown = text;
      if (!current.revealed.startsWith(text)) current.revealed = text;
      setShown(text);
    } else if (text !== current.shown) {
      if (wasCaughtUp) { current.last = 0; current.carry = 0; }
      if (current.visible === true) schedule(job);
    }
  }, [text, live, enabled, job]);

  const watching = enabled && (live || shown !== text);
  useLayoutEffect(() => {
    if (!watching) return;
    const root = rootRef.current;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      state.current.reduced = media.matches;
      if (!isAppVisible() || media.matches || !state.current.visible) {
        cancel(job);
        state.current.shown = state.current.target;
        if (!state.current.revealed.startsWith(state.current.target)) state.current.revealed = state.current.target;
        setShown(state.current.target);
      }
    };
    // Visibility is browser-observed, not measured on every streamed token.
    const observer = root && typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(entries => {
        state.current.visible = entries.at(-1)?.isIntersecting ?? false;
        sync();
        if (state.current.visible && state.current.shown !== state.current.target) schedule(job);
      }, {
        root: root.closest('.eterx-chat-feed-scroll'),
        // A newly inserted tail can be one line below the scrollport until
        // auto-follow's queued frame. Do not flush its reveal in that handoff.
        rootMargin: '0px 0px 96px 0px',
      }) : null;
    if (root && observer) observer.observe(root);
    else state.current.visible = true;
    state.current.reduced = media.matches;
    if (!isAppVisible() || media.matches) sync();
    else if (!observer && state.current.shown !== state.current.target) schedule(job);
    const unsubscribeVisibility = subscribeAppVisibility(sync);
    media.addEventListener('change', sync);
    return () => {
      cancel(job);
      state.current.visible = null;
      observer?.disconnect();
      unsubscribeVisibility();
      media.removeEventListener('change', sync);
    };
  }, [watching, job]);

  const visibleText = enabled && text.startsWith(shown) ? shown : text;
  return { text: visibleText, revealing: visibleText !== text, rootRef };
}
