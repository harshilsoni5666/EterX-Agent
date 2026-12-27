'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Globe, PanelRightOpen, PictureInPicture2, X } from 'lucide-react';
import {
  clampMiniPlayerGeometry,
  computeDefaultMiniPlayerGeometry,
  MiniPlayerObstacleRect,
} from '../../lib/preview-mini-player-layout';
import { previewMiniPlayerStore, usePreviewSelector, type PreviewMiniPlayerGeometry } from '../../lib/preview-mini-player-store';
import { ServerBrowserSurface } from './server-browser-surface';
import { DesktopPreviewSlot } from './desktop-preview-slot';
import type { PreviewSessionSnapshot } from '../../lib/preview/contracts';

interface PreviewMiniPlayerProps {
  onOpenInSidePanel: (session: PreviewSessionSnapshot) => void;
}

type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';

const RESIZE_HANDLES: ResizeDirection[] = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];

export function PreviewMiniPlayer({ onOpenInSidePanel }: PreviewMiniPlayerProps) {
  const session = usePreviewSelector(state => state.miniPlayerOpen && !state.sidePanelOpen
    ? state.sessions.find(item => item.id === state.activePreviewId) : undefined);
  const pointer = usePreviewSelector(state => session ? state.recentPointers[session.id] : undefined);
  const sessionId = session?.id;
  const [error, setError] = useState('');
  const [hovered, setHovered] = useState(false);
  const [geometry, setGeometry] = useState<PreviewMiniPlayerGeometry>();
  const pendingGeometry = useRef<PreviewMiniPlayerGeometry>(undefined);
  const dragStateRef = useRef<{
    pointerId: number;
    mode: 'drag' | 'resize';
    dir?: ResizeDirection;
    startX: number;
    startY: number;
    orig: { x: number; y: number; width: number; height: number };
  } | null>(null);

  const readLayoutContext = useCallback(() => {
    const containerRect = { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    const obstacles: MiniPlayerObstacleRect[] = [];
    const selectorList = ['.eterx-chat-input-dock', '#eterx-chat-work-panel'];
    for (const sel of selectorList) {
      const obsEl = document.querySelector(sel);
      if (!(obsEl instanceof HTMLElement)) continue;
      const r = obsEl.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      obstacles.push({
        left: r.left - containerRect.left,
        top: r.top - containerRect.top,
        right: r.right - containerRect.left,
        bottom: r.bottom - containerRect.top,
      });
    }
    return {
      container: { width: containerRect.width, height: containerRect.height },
      obstacles,
    };
  }, []);

  // Avoid the composer on first open, then respect the position chosen by the user.
  const syncGeometry = useCallback(() => {
    const ctx = readLayoutContext();
    if (!ctx.container.width || !ctx.container.height) return;
    const current = previewMiniPlayerStore.getSnapshot().miniPlayerGeometry;
    const next = current
      ? clampMiniPlayerGeometry(current, ctx.container)
      : computeDefaultMiniPlayerGeometry(ctx.container, ctx.obstacles);
    previewMiniPlayerStore.setMiniPlayerGeometry(next);
    setGeometry(next);
  }, [readLayoutContext]);

  useEffect(() => {
    if (!sessionId) return;
    setError('');
    syncGeometry();
    window.addEventListener('resize', syncGeometry);
    return () => {
      dragStateRef.current = null;
      pendingGeometry.current = undefined;
      window.removeEventListener('resize', syncGeometry);
    };
  }, [sessionId, syncGeometry]);

  useEffect(() => {
    if (!sessionId) return;
    let frame: number | undefined;
    const onMove = (e: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;

      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      let candidate = { ...drag.orig };

      if (drag.mode === 'drag') {
        candidate.x = drag.orig.x + dx;
        candidate.y = drag.orig.y + dy;
      } else if (drag.dir) {
        if (drag.dir.includes('e')) candidate.width = drag.orig.width + dx;
        if (drag.dir.includes('s')) candidate.height = drag.orig.height + dy;
        if (drag.dir.includes('w')) {
          candidate.width = drag.orig.width - dx;
          candidate.x = drag.orig.x + dx;
        }
        if (drag.dir.includes('n')) {
          candidate.height = drag.orig.height - dy;
          candidate.y = drag.orig.y + dy;
        }
      }

      const clamped = clampMiniPlayerGeometry(candidate, { width: window.innerWidth, height: window.innerHeight });
      // Keep pointer movement local so chat activities do not re-render during a drag.
      pendingGeometry.current = clamped;
      if (frame === undefined) frame = requestAnimationFrame(() => {
        frame = undefined;
        if (pendingGeometry.current) setGeometry(pendingGeometry.current);
      });
    };

    const onUp = (event: PointerEvent) => {
      if (dragStateRef.current?.pointerId !== event.pointerId) return;
      dragStateRef.current = null;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      const geo = pendingGeometry.current;
      pendingGeometry.current = undefined;
      if (geo) {
        setGeometry(geo);
        previewMiniPlayerStore.setMiniPlayerGeometry(geo, true);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [sessionId]);

  if (!session || !geometry) {
    return null;
  }

  const geo = geometry;
  let hostLabel = session.url;
  try {
    hostLabel = new URL(session.url).host || session.url;
  } catch {}

  const handlePopPip = async () => {
    const api = (window as any).electronAPI;
    const route = '/preview-window?' + new URLSearchParams({ chatId: session.chatId, previewId: session.id });
    try {
      if (api?.workspaceBrowserPipOpen) {
        await api.workspaceBrowserPipOpen(session.id, session.runtime === 'server' ? session.chatId : undefined);
      } else if (!window.open(route, '_blank', 'popup=yes,width=480,height=360')) {
        throw new Error('The preview window was blocked.');
      }
      previewMiniPlayerStore.closeMiniPlayer(false);
    } catch (error) {
      setError((error as Error).message);
    }
  };

  return createPortal(
    <div
      className="eterx-preview-mini-player"
      style={{
        left: `${geo.x}px`,
        top: `${geo.y}px`,
        width: `${geo.width}px`,
        height: `${geo.height}px`,
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      role="region"
      aria-label="Floating live browser preview"
    >
      {/* Drag bar header */}
      <div
        className="eterx-preview-mini-header"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          if (e.button !== 0 || !e.isPrimary) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragStateRef.current = {
            pointerId: e.pointerId,
            mode: 'drag',
            startX: e.clientX,
            startY: e.clientY,
            orig: { ...geo },
          };
        }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={`eterx-status-dot ${
              session.control.owner === 'agent'
                ? 'eterx-status-dot-agent'
                : session.control.owner === 'human'
                  ? 'eterx-status-dot-human'
                  : ''
            }`}
          />
          <Globe size={12} className="opacity-70 shrink-0" />
          <span className="truncate text-[11px] font-medium">{hostLabel}</span>
        </div>

        <div className={`eterx-preview-mini-actions ${hovered ? 'is-visible' : ''}`}>
          <button
            type="button"
            title="Open in side panel"
            aria-label="Open in side panel"
            onClick={() => {
              previewMiniPlayerStore.closeMiniPlayer(false);
              onOpenInSidePanel(session);
            }}
          >
            <PanelRightOpen size={13} />
          </button>
          <button
            type="button"
            title="Pop out into Picture-in-Picture"
            aria-label="Pop into Picture-in-Picture"
            onClick={() => void handlePopPip()}
          >
            <PictureInPicture2 size={13} />
          </button>
          <button
            type="button"
            title="Dismiss floating preview"
            aria-label="Close floating preview"
            onClick={() => previewMiniPlayerStore.closeMiniPlayer(true)}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Live preview viewport */}
      {error && <div className="eterx-workspace-inline-error" role="alert">{error}</div>}
      <div className="eterx-preview-mini-body">
        {session.runtime === 'server' ? <ServerBrowserSurface
          key={session.id}
          previewId={session.id}
          viewport={session.viewport}
          control={session.control}
          pointer={pointer || session.lastPointer}
          compact
        /> : <DesktopPreviewSlot tabId={session.id} x={geo.x} y={geo.y} />}
      </div>

      {RESIZE_HANDLES.map((dir) => (
        <div
          key={dir}
          className={`eterx-mini-resize eterx-mini-resize-${dir}`}
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.button !== 0 || !e.isPrimary) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            dragStateRef.current = {
              pointerId: e.pointerId,
              mode: 'resize',
              dir,
              startX: e.clientX,
              startY: e.clientY,
              orig: { ...geo },
            };
          }}
        />
      ))}
    </div>,
    document.body,
  );
}
