'use client';

import { useEffect, useImperativeHandle, useRef, type PointerEvent, type Ref, type WheelEvent } from 'react';
import { createPhoneViewer, type PhoneViewerHandle } from './phone-viewer';
import { useWorkspacePaneVisible } from '../../ui/workspace-pane-visibility';
import styles from './device.module.css';

export type Device3DHandle = {
  frameUpdated: () => void;
  resetPose: () => void;
};

type Point = { x: number; y: number };

export default function Device3DViewport({
  source,
  platform,
  deviceName,
  onTouch,
  onUnavailable,
  viewerRef,
}: {
  source: HTMLCanvasElement;
  platform: 'ios' | 'android';
  deviceName: string;
  onTouch: (phase: 'tap' | 'swipe', start: Point, end: Point, duration: number) => void;
  onUnavailable: () => void;
  viewerRef: Ref<Device3DHandle>;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const paneVisible = useWorkspacePaneVisible();
  const handleRef = useRef<PhoneViewerHandle | null>(null);
  const touchCbRef = useRef(onTouch);
  const unavailableCbRef = useRef(onUnavailable);
  const activeRef = useRef<{
    id: number;
    mode: 'touch' | 'orbit';
    startScreen: Point | null;
    lastScreen: Point | null;
    lastPointer: Point;
    startTime: number;
  } | null>(null);
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    touchCbRef.current = onTouch;
    unavailableCbRef.current = onUnavailable;
  }, [onTouch, onUnavailable]);

  useImperativeHandle(viewerRef, () => ({
    frameUpdated: () => handleRef.current?.frameUpdated(),
    resetPose: () => handleRef.current?.resetPose(),
  }), []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    // Create a fresh canvas per effect lifetime so StrictMode double-mounts never
    // reuse a DOM canvas whose WebGL context was disposed by forceContextLoss().
    const canvas = document.createElement('canvas');
    canvas.className = styles.canvas3d;
    canvas.setAttribute('data-device-3d', 'true');
    canvas.setAttribute(
      'aria-label',
      `Interactive 3D ${deviceName}. Click or drag the screen to interact. Drag outside it to rotate.`,
    );
    host.appendChild(canvas);

    let viewer: PhoneViewerHandle | null = null;
    try {
      viewer = createPhoneViewer({
        canvas,
        source,
        platform,
        deviceName,
        onUnavailable: () => unavailableCbRef.current(),
      });
      handleRef.current = viewer;
    } catch {
      canvas.remove();
      unavailableCbRef.current();
      return;
    }

    const syncSize = () => {
      const rect = host.getBoundingClientRect();
      viewer?.resize(rect.width, rect.height, window.devicePixelRatio || 1);
    };
    syncSize();
    viewer.frameUpdated();

    const observer = new ResizeObserver(syncSize);
    observer.observe(host);

    return () => {
      if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
      activeRef.current = null;
      observer.disconnect();
      handleRef.current = null;
      viewer?.dispose();
      canvas.remove();
    };
  }, [source, platform, deviceName]);

  useEffect(() => {
    handleRef.current?.setPaneVisible(paneVisible);
  }, [paneVisible, source, platform, deviceName]);

  const normalized = (event: PointerEvent<HTMLDivElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / rect.width,
      y: (event.clientY - rect.top) / rect.height,
    };
  };

  const finishPointer = (event: PointerEvent<HTMLDivElement>) => {
    const current = activeRef.current;
    if (!current || current.id !== event.pointerId) return;
    activeRef.current = null;
    const viewer = handleRef.current;
    // Cancellation and lost capture release the pose only. Neither event
    // represents a deliberate tap or swipe on the connected device.
    if (event.type === 'pointerup' && current.mode === 'touch' && current.startScreen) {
      const pt = normalized(event);
      const end = viewer?.screenPoint(pt.x, pt.y, true) ?? current.lastScreen ?? current.startScreen;
      const duration = Math.round(event.timeStamp - current.startTime);
      if (duration < 420 && Math.hypot(end.x - current.startScreen.x, end.y - current.startScreen.y) < 0.015) {
        touchCbRef.current('tap', current.startScreen, end, duration);
      } else {
        touchCbRef.current('swipe', current.startScreen, end, Math.max(55, Math.min(3000, duration)));
      }
    }
    viewer?.setInteractionActive(false, current.mode);
  };

  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (activeRef.current || event.ctrlKey) return;
    const viewer = handleRef.current;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!viewer || rect.width <= 0 || rect.height <= 0) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
    const clamp = (n: number, limit: number) => Math.min(limit, Math.max(-limit, n));
    viewer.orbit(clamp((-event.deltaX * unit) / rect.width, 0.25), clamp((-event.deltaY * unit) / rect.height, 0.25));
    if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
    wheelTimerRef.current = setTimeout(() => {
      if (!activeRef.current) handleRef.current?.setInteractionActive(false, 'orbit');
    }, 140);
  };

  return (
    <div
      ref={hostRef}
      className={styles.viewport3d}
      onPointerDown={event => {
        if (event.button !== 0 || activeRef.current) return;
        const viewer = handleRef.current;
        if (!viewer) return;
        const pt = normalized(event);
        const hit = event.altKey ? null : viewer.screenPoint(pt.x, pt.y, false);
        event.currentTarget.setPointerCapture(event.pointerId);
        (event.currentTarget.closest('[role="application"]') as HTMLElement | null)?.focus();
        const mode = hit ? 'touch' : 'orbit';
        activeRef.current = {
          id: event.pointerId,
          mode,
          startScreen: hit,
          lastScreen: hit,
          lastPointer: pt,
          startTime: event.timeStamp,
        };
        viewer.setInteractionActive(true, mode);
      }}
      onPointerMove={event => {
        const current = activeRef.current;
        const viewer = handleRef.current;
        if (!current || current.id !== event.pointerId || !viewer) return;
        const pt = normalized(event);
        if (current.mode === 'touch') {
          const screen = viewer.screenPoint(pt.x, pt.y, true);
          if (screen) current.lastScreen = screen;
        } else {
          viewer.orbit(pt.x - current.lastPointer.x, pt.y - current.lastPointer.y);
        }
        current.lastPointer = pt;
      }}
      onPointerUp={finishPointer}
      onPointerCancel={finishPointer}
      onLostPointerCapture={finishPointer}
      onWheel={onWheel}
    >
      <div className={styles.floorShadow} aria-hidden="true" />
    </div>
  );
}
