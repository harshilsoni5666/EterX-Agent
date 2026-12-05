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
export function ActivityViewport({ children, active, label, onInspect, scrollTerminalWithActivity = false }: {
  children: React.ReactNode;
  active: boolean;
  label: string;
  onInspect?: () => void;
  scrollTerminalWithActivity?: boolean;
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
  const revealedDetails = useRef(new WeakSet<HTMLElement>());
  const [expanded, setExpanded] = useState(false);
  const [edges, setEdges] = useState({ top: false, bottom: false, overflow: false });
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
    };
    setEdges(previous => previous.top === next.top && previous.bottom === next.bottom &&
      previous.overflow === next.overflow ? previous : next);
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

      const selection = window.getSelection();
      const selecting = selection && !selection.isCollapsed && (
        content.contains(selection.anchorNode) || content.contains(selection.focusNode)
      );
      if (selecting) pauseFollowing();
      // A reader inspecting output keeps their position as later tools arrive.
      if (!expanded && activeRef.current && followingRef.current) {
        bottomFollow.schedule();
      }

      // Natural group height exposes short previews. In a capped group,
      // bring the opening preview into view while keeping its trigger visible.
      if (!expanded && !(activeRef.current && followingRef.current) && viewport.scrollHeight > viewport.clientHeight) {
        const viewportBounds = viewport.getBoundingClientRect();
        const zoom = viewport.currentCSSZoom || 1;
        for (const detail of content.querySelectorAll<HTMLElement>(ROW_DISCLOSURE)) {
          if (detail.inert) {
            revealedDetails.current.delete(detail);
            continue;
          }
          if (revealedDetails.current.has(detail) ||
              detail.parentElement?.closest(`${ROW_DISCLOSURE}, ${ACTIVITY_VIEWPORT}`) !== viewport) continue;

          const trigger = detail.parentElement.querySelector(':scope > [aria-expanded="true"]');
          if (!trigger) continue;
          const triggerBounds = trigger.getBoundingClientRect();
          if (triggerBounds.bottom <= viewportBounds.top || triggerBounds.top >= viewportBounds.bottom) continue;

          const detailBounds = detail.getBoundingClientRect();
          const roomBelowTrigger = viewportBounds.height - (detailBounds.top - triggerBounds.top);
          const revealHeight = Math.min(detail.scrollHeight * zoom, roomBelowTrigger);
          if (revealHeight <= 0 || detailBounds.height + 1 < revealHeight) continue;
          revealedDetails.current.add(detail);

          const revealTop = Math.max(viewportBounds.top, detailBounds.top + revealHeight - viewportBounds.height);
          const offset = Math.min(triggerBounds.top, revealTop) - viewportBounds.top;
          if (Math.abs(offset) > 1) {
            viewport.scrollBy({ top: offset / zoom, behavior: 'instant' });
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
  }, [bottomFollow, expanded, measure, pauseFollowing]);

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
            <TerminalOutputScrollsWithActivity.Provider value={scrollTerminalWithActivity}>
              {children}
            </TerminalOutputScrollsWithActivity.Provider>
          </div>
        </div>
        {!expanded && edges.top && <div className="eterx-activity-edge eterx-activity-edge-top" aria-hidden="true" />}
        {!expanded && edges.bottom && <div className="eterx-activity-edge eterx-activity-edge-bottom" aria-hidden="true" />}
      </div>
      {(edges.overflow || expanded) && (
        <div className="eterx-activity-footer">
          <button type="button" onClick={toggleExpanded} aria-expanded={expanded} aria-controls={viewportId}>
            {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
            <span>{expanded ? 'Compact view' : 'Show full activity'}</span>
          </button>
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
