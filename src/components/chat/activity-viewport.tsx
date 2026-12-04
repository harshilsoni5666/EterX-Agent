import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ChevronDown, ChevronUp } from 'lucide-react';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';

type ActivityReadingPosition = {
  feed: HTMLElement | null;
  visibleTop: number;
  contentOffset: number;
  row: HTMLElement | undefined;
  rowOffset: number;
};

/** One scroll boundary for an activity phase. Never clips or removes its history. */
export function ActivityViewport({ children, active, label, onInspect, compactTerminalOutput = false }: {
  children: React.ReactNode;
  active: boolean;
  label: string;
  onInspect?: () => void;
  compactTerminalOutput?: boolean;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(active);
  const activeRef = useRef(active);
  const inspectRef = useRef(onInspect);
  const lastScrollTopRef = useRef(0);
  const readingPositionRef = useRef<ActivityReadingPosition | null>(null);
  const compactContentsHeightRef = useRef<number | undefined>(undefined);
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
    followingRef.current = false;
    inspectRef.current?.();
  }, []);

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

      // Terminal output takes up scroll space without increasing the height
      // of the compact action list. Keep the disclosure's opening/closing
      // animation inside the same scroll region.
      const terminalDetails = compactTerminalOutput
        ? content.querySelectorAll<HTMLElement>('.eterx-terminal-trace-details')
        : [];
      let detailsHeight = 0;
      for (const detail of terminalDetails) {
        if (detail.closest('.eterx-activity-viewport') === viewport) detailsHeight += detail.getBoundingClientRect().height;
      }
      const compactHeight = compactTerminalOutput
        ? Math.max(0, (content.getBoundingClientRect().height - detailsHeight) / (content.currentCSSZoom || 1))
        : undefined;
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
        viewport.scrollTop = viewport.scrollHeight;
        lastScrollTopRef.current = viewport.scrollTop;
      }
      measure();
    };
    const schedule = () => {
      if (frame === null) frame = window.requestAnimationFrame(sync);
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    observer?.observe(viewport);
    observer?.observe(content);
    const unsubscribe = subscribeAppVisibility(schedule);
    window.addEventListener('resize', schedule);
    sync();
    return () => {
      observer?.disconnect();
      unsubscribe();
      window.removeEventListener('resize', schedule);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [compactTerminalOutput, expanded, measure, pauseFollowing]);

  const jumpToLatest = () => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    followingRef.current = true;
    viewport.scrollTop = viewport.scrollHeight;
    lastScrollTopRef.current = viewport.scrollTop;
    // The button disappears at the end, so leave focus on the scroll region.
    viewport.focus({ preventScroll: true });
    measure();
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
            const selection = window.getSelection();
            if (movement > 0 && atEnd && !contentRef.current?.contains(document.activeElement) && (!selection || selection.isCollapsed)) {
              followingRef.current = true;
            }
            lastScrollTopRef.current = viewport.scrollTop;
            measure();
          }}
          onWheelCapture={event => {
            if (!event.ctrlKey && !event.metaKey && !event.shiftKey && -event.deltaY > Math.abs(event.deltaX)) pauseFollowing();
          }}
          onTouchStart={pauseFollowing}
          onPointerDownCapture={pauseFollowing}
          onKeyDownCapture={event => {
            if (['ArrowUp', 'PageUp', 'Home', 'Enter', ' '].includes(event.key)) pauseFollowing();
          }}
          onFocusCapture={event => {
            if (event.target !== event.currentTarget) pauseFollowing();
          }}
        >
          <div ref={contentRef} className="eterx-activity-contents">{children}</div>
        </div>
        {!expanded && edges.top && <div className="eterx-activity-edge eterx-activity-edge-top" aria-hidden="true" />}
        {!expanded && edges.bottom && <div className="eterx-activity-edge eterx-activity-edge-bottom" aria-hidden="true" />}
      </div>
      {(edges.historyOverflow || expanded) && (
        <div className="eterx-activity-footer">
          <button type="button" onClick={toggleExpanded} aria-expanded={expanded} aria-controls={viewportId}>
            {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
            <span>{expanded ? 'Compact view' : 'Show full activity'}</span>
          </button>
          {!expanded && edges.bottom && (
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
