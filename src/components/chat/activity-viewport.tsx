import React, { createContext, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ChevronDown, ChevronUp } from 'lucide-react';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';
import { useBottomFollow } from './use-bottom-follow';

type ActivityReadingPosition = {
  feed: HTMLElement | null;
  visibleTop: number;
  contentOffset: number;
  row: HTMLElement | undefined;
  rowOffset: number;
};

const ROW_DISCLOSURE = '[data-activity-row-disclosure]';
const ACTIVITY_VIEWPORT = '.eterx-activity-viewport';

export const TerminalOutputScrollsWithActivity = createContext(false);

/** One scroll boundary for an activity phase. Never clips or removes its history. */
export function ActivityViewport({ children, active, label, onInspect, keepCompactHeight = false }: {
  children: React.ReactNode;
  active: boolean;
  label: string;
  onInspect?: () => void;
  keepCompactHeight?: boolean;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(true);
  const [following, setFollowing] = useState(true);
  const bottomFollow = useBottomFollow(viewportRef);
  const activeRef = useRef(active);
  const inspectRef = useRef(onInspect);
  const lastScrollTopRef = useRef(0);
  const readingPositionRef = useRef<ActivityReadingPosition | null>(null);
  const compactContentsHeightRef = useRef<number | undefined>(undefined);
  const revealedDetails = useRef(new WeakSet<HTMLElement>());
  const [expanded, setExpanded] = useState(false);
  const [edges, setEdges] = useState({ top: false, bottom: false, overflow: false, historyOverflow: false });
  const viewportId = React.useId();
  activeRef.current = active;
  inspectRef.current = onInspect;

  const measure = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const { clientHeight, scrollHeight, scrollTop } = viewport;
    const next = {
      top: scrollTop > 2,
      bottom: scrollHeight - clientHeight - scrollTop > 2,
      overflow: scrollHeight - clientHeight > 2,
      historyOverflow: (compactContentsHeightRef.current ?? scrollHeight) - clientHeight > 2,
    };
    setEdges(previous => previous.top === next.top && previous.bottom === next.bottom &&
      previous.overflow === next.overflow && previous.historyOverflow === next.historyOverflow ? previous : next);
  }, []);

  const pauseFollowing = useCallback(() => {
    bottomFollow.cancel();
    if (!followingRef.current) return;
    followingRef.current = false;
    setFollowing(false);
    inspectRef.current?.();
  }, [bottomFollow]);

  useLayoutEffect(() => {
    if (active && !expanded && followingRef.current) bottomFollow.schedule();
  }, [active, bottomFollow, expanded]);

  useLayoutEffect(() => {
    const position = readingPositionRef.current;
    const viewport = viewportRef.current;
    if (!position || !viewport) return;
    readingPositionRef.current = null;

    const viewportTop = viewport.getBoundingClientRect().top;
    const contentOffset = position.row && viewport.contains(position.row)
      ? position.row.getBoundingClientRect().top - viewportTop + viewport.scrollTop + position.rowOffset
      : position.contentOffset;
    if (!expanded) viewport.scrollTop = contentOffset;
    // Move the reading point between the inner activity scroller and the chat.
    if (position.feed?.isConnected) {
      position.feed.scrollTop += viewportTop + contentOffset - viewport.scrollTop - position.visibleTop;
    }
    lastScrollTopRef.current = viewport.scrollTop;
    viewport.focus({ preventScroll: true });
  }, [expanded]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    let frame: number | null = null;
    const sync = () => {
      frame = null;
      if (!isAppVisible() || !viewport.isConnected) return;

      // Only subtract top-level details in this viewport. A detail inside
      // another detail or activity group already has its own scroll boundary.
      const details = keepCompactHeight
        ? Array.from(content.querySelectorAll<HTMLElement>(ROW_DISCLOSURE))
          .filter(detail => detail.parentElement?.closest(`${ROW_DISCLOSURE}, ${ACTIVITY_VIEWPORT}`) === viewport)
          .map(detail => ({ detail, bounds: detail.getBoundingClientRect() }))
        : [];
      const zoom = content.currentCSSZoom || 1;
      const detailsHeight = details.reduce((height, detail) => height + detail.bounds.height, 0);
      const compactHeight = keepCompactHeight
        ? Math.max(0, (content.getBoundingClientRect().height - detailsHeight) / zoom)
        : undefined;
      const previousScrollTop = viewport.scrollTop;
      if (compactHeight !== compactContentsHeightRef.current) {
        compactContentsHeightRef.current = compactHeight;
        if (compactHeight === undefined) viewport.style.removeProperty('--activity-compact-content-height');
        else viewport.style.setProperty('--activity-compact-content-height', `${compactHeight}px`);
      }

      const selection = window.getSelection();
      const selecting = selection && !selection.isCollapsed && (
        content.contains(selection.anchorNode) || content.contains(selection.focusNode)
      );
      if (selecting) pauseFollowing();
      // A reader inspecting output keeps their position as later tools arrive.
      if (!expanded && activeRef.current && followingRef.current) {
        bottomFollow.schedule();
      }

      // When a row opens at the bottom, scroll just enough to show the start
      // of its details. Wait for that much of the opening animation to exist.
      for (const { detail, bounds } of details) {
        if (detail.inert || revealedDetails.current.has(detail)) continue;
        // The terminal command bar fills most of the default reveal by itself.
        const previewHeight = detail.querySelector('[data-scroll-with-activity="true"]') ? 112 : 48;
        const visibleHeight = Math.min(previewHeight, detail.scrollHeight, viewport.clientHeight) * zoom;
        if (visibleHeight <= 0 || bounds.height + 1 < visibleHeight) continue;
        revealedDetails.current.add(detail);
        if (expanded || (activeRef.current && followingRef.current)) continue;
        const viewportBounds = viewport.getBoundingClientRect();
        const detailTop = bounds.top + (previousScrollTop - viewport.scrollTop) * zoom;
        const trigger = detail.parentElement?.querySelector(':scope > [aria-expanded="true"]');
        const triggerBounds = trigger?.getBoundingClientRect();
        const triggerVisible = triggerBounds && triggerBounds.top < viewportBounds.bottom && triggerBounds.bottom > viewportBounds.top;
        if (triggerVisible && detailTop >= viewportBounds.top) {
          const overlap = detailTop + visibleHeight - viewportBounds.bottom;
          if (overlap > 0) {
            viewport.scrollTop += overlap / zoom;
            lastScrollTopRef.current = viewport.scrollTop;
          }
        }
      }
      measure();
    };
    const schedule = () => {
      if (frame === null) frame = window.requestAnimationFrame(sync);
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    observer?.observe(viewport);
    observer?.observe(content);
    const unsubscribe = subscribeAppVisibility(() => {
      if (isAppVisible()) schedule();
      else bottomFollow.cancel();
    });
    window.addEventListener('resize', schedule);
    sync();
    return () => {
      observer?.disconnect();
      unsubscribe();
      window.removeEventListener('resize', schedule);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [bottomFollow, keepCompactHeight, expanded, measure, pauseFollowing]);

  const jumpToLatest = () => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    followingRef.current = true;
    setFollowing(true);
    bottomFollow.schedule();
    // The button disappears at the end, so leave focus on the scroll region.
    viewport.focus({ preventScroll: true });
  };

  const toggleExpanded = () => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    pauseFollowing();
    const feed = viewport.closest<HTMLElement>('.eterx-chat-feed-scroll');
    const bounds = viewport.getBoundingClientRect();
    const visibleTop = Math.min(bounds.bottom, Math.max(bounds.top, feed?.getBoundingClientRect().top ?? bounds.top));
    const row = Array.from(content.querySelectorAll<HTMLElement>('[data-feed-action-id], .eterx-thought-block'))
      .find(item => item.getBoundingClientRect().bottom > visibleTop);
    readingPositionRef.current = {
      feed,
      visibleTop,
      contentOffset: viewport.scrollTop + visibleTop - bounds.top,
      row,
      rowOffset: row ? visibleTop - row.getBoundingClientRect().top : 0,
    };
    setExpanded(value => !value);
  };

  const showJumpToLatest = !expanded && (active ? !following && edges.overflow : edges.bottom);

  return (
    <div className="eterx-activity-body" data-expanded={expanded ? 'true' : 'false'}>
      <div className="eterx-activity-scroll-frame">
        <div
          id={viewportId}
          ref={viewportRef}
          className="eterx-activity-viewport eterx-scrollbar"
          role="region"
          aria-label={label}
          tabIndex={edges.overflow && !expanded ? 0 : -1}
          onScroll={event => {
            const viewport = event.currentTarget;
            const movement = viewport.scrollTop - lastScrollTopRef.current;
            const atEnd = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 2;
            if (movement < -1 && !atEnd) pauseFollowing();
            lastScrollTopRef.current = viewport.scrollTop;
            measure();
          }}
          onWheelCapture={event => {
            if (!event.ctrlKey && !event.metaKey && !event.shiftKey && -event.deltaY > Math.abs(event.deltaX)) pauseFollowing();
          }}
          onTouchMove={pauseFollowing}
          onPointerDownCapture={pauseFollowing}
          onKeyDownCapture={event => {
            if (['ArrowUp', 'PageUp', 'Home', 'Enter', ' '].includes(event.key)) pauseFollowing();
          }}
          onFocusCapture={event => {
            if (event.target !== event.currentTarget) pauseFollowing();
          }}
        >
          <div ref={contentRef} className="eterx-activity-contents">
            <TerminalOutputScrollsWithActivity.Provider value={keepCompactHeight}>
              {children}
            </TerminalOutputScrollsWithActivity.Provider>
          </div>
        </div>
        {!expanded && edges.top && <div className="eterx-activity-edge eterx-activity-edge-top" aria-hidden="true" />}
        {!expanded && edges.bottom && <div className="eterx-activity-edge eterx-activity-edge-bottom" aria-hidden="true" />}
      </div>
      {(edges.historyOverflow || expanded || showJumpToLatest) && (
        <div className="eterx-activity-footer">
          {(edges.historyOverflow || expanded) && (
            <button type="button" onClick={toggleExpanded} aria-expanded={expanded} aria-controls={viewportId}>
              {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
              <span>{expanded ? 'Compact view' : 'Show full activity'}</span>
            </button>
          )}
          {showJumpToLatest && (
            <button type="button" onClick={jumpToLatest}>
              <ArrowDown aria-hidden="true" />
              <span>{active ? 'Jump to latest' : 'Jump to end'}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
