'use client';

import React from 'react';
import { updateFocusScrollEdges } from './desktop-focus-list';

interface ScrollMetrics {
  visible: boolean;
  thumbHeight: number;
  thumbTop: number;
  maxScrollTop: number;
  trackHeight: number;
}

const MIN_THUMB_HEIGHT = 28;
const TRACK_INSET_Y = 4;
const SCROLL_IDLE_HIDE_MS = 750;

function computeScrollMetrics(viewport: HTMLElement | null): ScrollMetrics {
  if (!viewport) {
    return { visible: false, thumbHeight: 0, thumbTop: 0, maxScrollTop: 0, trackHeight: 0 };
  }
  const { scrollHeight, clientHeight, scrollTop } = viewport;
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  if (clientHeight <= 0 || maxScrollTop <= 2) {
    return { visible: false, thumbHeight: 0, thumbTop: 0, maxScrollTop: 0, trackHeight: 0 };
  }
  const trackHeight = Math.max(0, clientHeight - TRACK_INSET_Y * 2);
  const rawThumb = Math.round((clientHeight / scrollHeight) * trackHeight);
  const thumbHeight = Math.min(trackHeight, Math.max(MIN_THUMB_HEIGHT, rawThumb));
  const maxThumbTravel = Math.max(0, trackHeight - thumbHeight);
  const thumbTop = maxScrollTop > 0 ? Math.round((scrollTop / maxScrollTop) * maxThumbTravel) : 0;
  return {
    visible: trackHeight > 0 && thumbHeight < trackHeight,
    thumbHeight,
    thumbTop,
    maxScrollTop,
    trackHeight,
  };
}

/**
 * Scrollable container with smooth edge fades and an auto-hiding T3-style
 * overlay pill scrollbar rendered outside the masked scrollport.
 */
export function FocusScrollArea({
  className,
  onScroll,
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  const viewportRef = React.useRef<HTMLDivElement>(null);
  const trackRef = React.useRef<HTMLDivElement>(null);
  const scrollTimerRef = React.useRef<number | undefined>(undefined);
  const dragRef = React.useRef<{
    pointerId: number;
    startY: number;
    startScrollTop: number;
    maxScrollTop: number;
    maxThumbTravel: number;
  } | null>(null);

  const [hovered, setHovered] = React.useState(false);
  const [scrolling, setScrolling] = React.useState(false);
  const [dragging, setDragging] = React.useState(false);
  const [metrics, setMetrics] = React.useState<ScrollMetrics>(() => computeScrollMetrics(null));

  const syncMetrics = React.useCallback(() => {
    const viewport = viewportRef.current;
    if (viewport) updateFocusScrollEdges(viewport);
    const next = computeScrollMetrics(viewport);
    setMetrics(current => (
      current.visible === next.visible
      && current.thumbHeight === next.thumbHeight
      && current.thumbTop === next.thumbTop
      && current.maxScrollTop === next.maxScrollTop
      && current.trackHeight === next.trackHeight
        ? current
        : next
    ));
  }, []);

  React.useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    syncMetrics();
    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncMetrics) : undefined;
    resizeObserver?.observe(viewport);
    const mutationObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(syncMetrics) : undefined;
    mutationObserver?.observe(viewport, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [syncMetrics]);

  React.useEffect(() => () => window.clearTimeout(scrollTimerRef.current), []);

  const handleViewportScroll = (event: React.UIEvent<HTMLDivElement>) => {
    syncMetrics();
    setScrolling(true);
    window.clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = window.setTimeout(() => setScrolling(false), SCROLL_IDLE_HIDE_MS);
    onScroll?.(event);
  };

  const handleTrackPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    const track = trackRef.current;
    if (!viewport || !track || event.button !== 0 || !metrics.visible) return;
    event.preventDefault();
    event.stopPropagation();

    const maxThumbTravel = Math.max(1, metrics.trackHeight - metrics.thumbHeight);
    if ((event.target as Element)?.closest('[data-slot="scroll-area-thumb"]')) {
      dragRef.current = {
        pointerId: event.pointerId,
        startY: event.clientY,
        startScrollTop: viewport.scrollTop,
        maxScrollTop: metrics.maxScrollTop,
        maxThumbTravel,
      };
      setDragging(true);
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
      return;
    }

    const rect = track.getBoundingClientRect();
    const targetThumbTop = Math.max(0, Math.min(maxThumbTravel, event.clientY - rect.top - metrics.thumbHeight / 2));
    viewport.scrollTop = (targetThumbTop / maxThumbTravel) * metrics.maxScrollTop;
  };

  const handleTrackPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    const drag = dragRef.current;
    if (!viewport || !drag || drag.pointerId !== event.pointerId) return;
    const deltaY = event.clientY - drag.startY;
    viewport.scrollTop = drag.startScrollTop + (deltaY / drag.maxThumbTravel) * drag.maxScrollTop;
  };

  const stopDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || dragRef.current.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch {}
  };

  return (
    <div
      className="eterx-focus-scroll-root"
      onPointerEnter={() => { syncMetrics(); setHovered(true); }}
      onPointerLeave={() => setHovered(false)}
    >
      <div
        ref={viewportRef}
        className={className}
        onScroll={handleViewportScroll}
        {...rest}
      >
        {children}
      </div>
      {metrics.visible && (
        <div
          ref={trackRef}
          aria-hidden="true"
          data-slot="scroll-area-scrollbar"
          data-hovering={hovered || undefined}
          data-scrolling={scrolling || undefined}
          data-dragging={dragging || undefined}
          className="eterx-focus-scrollbar-track"
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={stopDrag}
          onPointerCancel={stopDrag}
          onLostPointerCapture={stopDrag}
        >
          <div
            data-slot="scroll-area-thumb"
            className="eterx-focus-scrollbar-thumb"
            style={{
              height: `${metrics.thumbHeight}px`,
              transform: `translate3d(0, ${metrics.thumbTop}px, 0)`,
            }}
          />
        </div>
      )}
    </div>
  );
}
