'use client';

import React, { useState, useEffect, useRef } from 'react';
import { LiveOrb } from '../../components/chat/live-orb';
import AbstractBall from '../../components/ui/AbstractBall';
import { useLiveOrbTheme } from '../../components/ui/live-orb-theme';
import { LiveVolumeStore } from '../../lib/live/volume-store';

type OverlayView = {
  monitor: boolean;
  liveState: string;
  text: string | null;
  isMicMuted: boolean;
  isSpeakerMuted: boolean;
  isCameraEnabled: boolean;
  isScreenSharing: boolean;
};

function sendControl(action: 'stop' | 'toggle-speaker' | 'toggle-camera' | 'toggle-screen-share' | 'toggle-mic') {
  (window as any).electronAPI?.petReply?.(JSON.stringify({ action }));
}

export default function LiveOverlayPage() {
  const [view, setView] = useState<OverlayView | null>(null);
  const [levels] = useState(() => new LiveVolumeStore());
  const theme = useLiveOrbTheme(view !== null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const dragFrameRef = useRef<number | null>(null);
  const pendingPosition = useRef({ x: 0, y: 0 });

  useEffect(() => {
    const api = (window as any).electronAPI;
    let previous: OverlayView | undefined;
    const stopMeter = api?.onPetLevel?.((state: string, level: number) => {
      if (!previous || previous.monitor || previous.liveState !== state) return;
      if (state === 'listening') levels.setMic(level);
      else if (state === 'speaking') levels.setModel(level);
    });
    const unsubscribe = api?.onPetStatus?.((status: any) => {
      // The main process sends a complete snapshot with clamped levels.
      // Keep sample traffic outside the React state of the control surface.
      if (typeof status?.micVolume === 'number') levels.setMic(status.micVolume);
      if (typeof status?.modelVolume === 'number' || Array.isArray(status?.modelVolume)) {
        levels.setModel(status.modelVolume);
      }
      const monitor = status?.mode === 'monitor';
      const liveState = monitor ? 'idle' : status?.liveState ?? (status?.isThinking ? 'thinking' : 'listening');
      const text = String(status?.text || '').trim().replace(/\s+/g, ' ').slice(0, 28)
        || (monitor || liveState === 'thinking' ? 'Thinking' : null);
      const isMicMuted = status?.isMicMuted === true;
      const isSpeakerMuted = status?.isSpeakerMuted === true;
      const isCameraEnabled = status?.isCameraEnabled === true;
      const isScreenSharing = status?.isScreenSharing === true;
      if (previous && previous.monitor === monitor && previous.liveState === liveState && previous.text === text &&
          previous.isMicMuted === isMicMuted && previous.isSpeakerMuted === isSpeakerMuted &&
          previous.isCameraEnabled === isCameraEnabled && previous.isScreenSharing === isScreenSharing) return;
      previous = { monitor, liveState, text, isMicMuted, isSpeakerMuted, isCameraEnabled, isScreenSharing };
      setView(previous);
    });
    return () => {
      stopMeter?.();
      unsubscribe?.();
      if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current);
      dragFrameRef.current = null;
    };
  }, [levels]);

  const handleOrbPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.screenX,
      startY: event.screenY,
      originX: window.screenX,
      originY: window.screenY,
    };
  };

  const handleOrbPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const dragState = dragStateRef.current;
    if (!dragState || dragState.pointerId !== event.pointerId) return;
    pendingPosition.current.x = Math.round(dragState.originX + event.screenX - dragState.startX);
    pendingPosition.current.y = Math.round(dragState.originY + event.screenY - dragState.startY);
    if (dragFrameRef.current !== null) return;
    dragFrameRef.current = requestAnimationFrame(() => {
      dragFrameRef.current = null;
      (window as any).electronAPI?.movePetWindow?.(pendingPosition.current);
    });
  };

  const handleOrbPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current?.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <>
      <style>{`
        :root, html, body, #__next, main { background: transparent !important; margin: 0; padding: 0; overflow: hidden; pointer-events: none; color-scheme: dark; }
        :root[data-theme="light"], :root[data-theme="light"] body { background: transparent !important; }
        body::before, body::after { display: none !important; content: none !important; }
        canvas { background: transparent !important; }
        button, a, input { pointer-events: auto !important; }
      `}</style>
      <div className="w-screen h-screen flex items-center justify-center pointer-events-none">
        {view && (
          <LiveOrb
            native
            Ball={AbstractBall}
            theme={theme}
            liveState={view.liveState}
            store={levels}
            status={view.text}
            dragHandlers={{
              onPointerDown: handleOrbPointerDown,
              onPointerMove: handleOrbPointerMove,
              onPointerUp: handleOrbPointerUp,
              onPointerCancel: handleOrbPointerUp,
              onLostPointerCapture: handleOrbPointerUp,
            }}
            controls={view.monitor ? undefined : {
              isMicMuted: view.isMicMuted,
              isSpeakerMuted: view.isSpeakerMuted,
              isCameraEnabled: view.isCameraEnabled,
              isScreenSharing: view.isScreenSharing,
              onToggleSpeakerMute: () => sendControl('toggle-speaker'),
              onToggleMicMute: () => sendControl('toggle-mic'),
              onToggleCamera: () => sendControl('toggle-camera'),
              onToggleScreenShare: () => sendControl('toggle-screen-share'),
            }}
            onClose={() => {
              if (view.monitor) (window as any).electronAPI?.closePetWindow?.('monitor');
              else sendControl('stop');
            }}
          />
        )}
      </div>
    </>
  );
}
