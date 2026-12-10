'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Globe, PanelRightOpen, PictureInPicture2, X } from 'lucide-react';
import {
  clampMiniPlayerGeometry,
  computeDefaultMiniPlayerGeometry,
  MiniPlayerObstacleRect,
} from '../../lib/preview-mini-player-layout';
import { previewMiniPlayerStore, usePreviewState } from '../../lib/preview-mini-player-store';
import { ServerBrowserSurface } from './server-browser-surface';
import { DesktopPreviewSlot } from './desktop-preview-slot';
import type { PreviewSessionSnapshot } from '../../lib/preview/contracts';

interface PreviewMiniPlayerProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  onOpenInSidePanel: (session: PreviewSessionSnapshot) => void;
}

type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';

const RESIZE_HANDLES: ResizeDirection[] = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];

/**
 * Floating "small screen" preview window anchored inside the conversation pane.
 * Supports smooth drag, 8-edge resize, composer/side-panel obstacle avoidance, PiP pop-out, and side-panel handoff.
 */
export function PreviewMiniPlayer({ containerRef, onOpenInSidePanel }: PreviewMiniPlayerProps) {
  const snap = usePreviewState();
  const session = snap.sessions.find(item => item.id === snap.activePreviewId);
  const [error, setError] = useState('');
  const [hovered, setHovered] = useState(false);
  const [boundsReady, setBoundsReady] = useState(false);
  const dragStateRef = useRef<{
    mode: 'drag' | 'resize';
    dir?: ResizeDirection;
    startX: number;
    startY: number;
    orig: { x: number; y: number; width: number; height: number };
  } | null>(null);

  const readLayoutContext = useCallback(() => {
    const el = containerRef.current;
    if (!el) return null;
    const containerRect = el.getBoundingClientRect();
    const obstacles: MiniPlayerObstacleRect[] = [];
    const selectorList = ['.eterx-chat-input-dock', '#eterx-chat-work-panel'];
    for (const sel of selectorList) {
      const obsEl = el.querySelector(sel) || document.querySelector(sel);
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
  }, [containerRef]);

  // Re-clamp geometry whenever container resizes or obstacles move
  const syncGeometry = useCallback(() => {
    const ctx = readLayoutContext();
    if (!ctx || ctx.container.width < 320 || ctx.container.height < 220) return;
    const current = previewMiniPlayerStore.getSnapshot().miniPlayerGeometry;
    const next = current
      ? clampMiniPlayerGeometry(current, ctx.container, ctx.obstacles)
      : computeDefaultMiniPlayerGeometry(ctx.container, ctx.obstacles);
    previewMiniPlayerStore.setMiniPlayerGeometry(next);
    setBoundsReady(true);
  }, [readLayoutContext]);

  useEffect(() => {
    if (!snap.miniPlayerOpen || snap.sidePanelOpen || !session) return;
    syncGeometry();
    const el = containerRef.current;
    const ro = el ? new ResizeObserver(syncGeometry) : null;
    if (el && ro) {
      ro.observe(el);
      const layout = el.closest('.eterx-conversation-layout') || el;
      for (const item of layout.querySelectorAll('.eterx-chat-input-dock, .eterx-work-panel')) ro.observe(item);
    }
    window.addEventListener('resize', syncGeometry);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncGeometry);
    };
  }, [snap.miniPlayerOpen, snap.sidePanelOpen, session?.id, containerRef, syncGeometry]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const drag = dragStateRef.current;
      const ctx = readLayoutContext();
      if (!drag || !ctx) return;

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

      const clamped = clampMiniPlayerGeometry(candidate, ctx.container, ctx.obstacles);
      previewMiniPlayerStore.setMiniPlayerGeometry(clamped);
    };

    const onUp = () => {
      if (!dragStateRef.current) return;
      dragStateRef.current = null;
      const geo = previewMiniPlayerStore.getSnapshot().miniPlayerGeometry;
      if (geo) previewMiniPlayerStore.setMiniPlayerGeometry(geo, true);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [readLayoutContext]);

  if (!snap.miniPlayerOpen || snap.sidePanelOpen || !session || !snap.miniPlayerGeometry || !boundsReady) {
    return null;
  }

  const geo = snap.miniPlayerGeometry;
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

  return (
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
          dragStateRef.current = {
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
          pointer={snap.recentPointers[session.id] || session.lastPointer}
          compact
        /> : <DesktopPreviewSlot tabId={session.id} width={geo.width + geo.x} height={geo.height + geo.y} />}
      </div>

      {RESIZE_HANDLES.map((dir) => (
        <div
          key={dir}
          className={`eterx-mini-resize eterx-mini-resize-${dir}`}
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            dragStateRef.current = {
              mode: 'resize',
              dir,
              startX: e.clientX,
              startY: e.clientY,
              orig: { ...geo },
            };
          }}
        />
      ))}
    </div>
  );
}
