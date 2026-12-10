'use client';

import React, { useEffect, useState } from 'react';
import { MousePointer2 } from 'lucide-react';
import type { PreviewPointerState } from '../../lib/preview/contracts';

interface AgentBrowserCursorProps {
  pointer?: PreviewPointerState | null;
  visible?: boolean;
  label?: string;
}

/**
 * Animated remote pointer overlay showing where an agent is clicking, typing,
 * hovering, or scrolling inside the streamed browser canvas.
 */
export function AgentBrowserCursor({ pointer, visible = true, label }: AgentBrowserCursorProps) {
  const [recentClick, setRecentClick] = useState(false);
  const [stale, setStale] = useState(false);

  useEffect(() => {
    if (!pointer) return;
    setStale(false);
    if (pointer.clicking || pointer.kind === 'click') {
      setRecentClick(true);
      const t = setTimeout(() => setRecentClick(false), 380);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [pointer?.updatedAt, pointer?.clicking, pointer?.kind]);

  useEffect(() => {
    if (!pointer) return;
    const t = setTimeout(() => setStale(true), 5500);
    return () => clearTimeout(t);
  }, [pointer?.updatedAt]);

  if (!visible || !pointer || stale) return null;

  const vw = Math.max(1, pointer.viewportWidth || 1280);
  const vh = Math.max(1, pointer.viewportHeight || 800);
  const leftPct = Math.max(0, Math.min(100, (pointer.x / vw) * 100));
  const topPct = Math.max(0, Math.min(100, (pointer.y / vh) * 100));

  const badgeText =
    label ||
    pointer.label ||
    (pointer.kind === 'type'
      ? 'Typing'
      : pointer.kind === 'scroll'
        ? 'Scrolling'
        : pointer.kind === 'hover'
          ? 'Hovering'
          : 'Agent');

  return (
    <div
      className="pointer-events-none absolute inset-0 overflow-hidden z-20"
      aria-hidden="true"
    >
      <div
        className="eterx-agent-cursor"
        style={{
          left: `${leftPct}%`,
          top: `${topPct}%`,
        }}
      >
        {recentClick && <span className="eterx-agent-cursor-ripple" />}
        <MousePointer2
          size={17}
          className="text-cyan-400 drop-shadow-[0_2px_6px_rgba(0,0,0,0.65)] fill-cyan-500/80"
        />
        {badgeText && (
          <span className="eterx-agent-cursor-badge">
            {badgeText}
          </span>
        )}
      </div>
    </div>
  );
}
