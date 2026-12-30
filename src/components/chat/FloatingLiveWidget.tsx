import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { LiveOrb, type LiveOrbControls } from './live-orb';
import type { AbstractBallProps } from '../ui/AbstractBall';
import { liveOrbFallback, useLiveOrbTheme } from '../ui/live-orb-theme';
import type { LiveVolumeStore } from '../../lib/live/volume-store';

export interface FloatingLiveWidgetProps extends LiveOrbControls {
  liveState: string;
  liveVolumeStore?: LiveVolumeStore;
  liveMicVolume?: number;
  liveModelVolume?: number | number[];
  liveActiveTool?: string | null;
  liveActivityLabel?: string | null;
  controlMessage?: string | null;
  onLiveStop: () => void;
}

// Desktop Live has its own renderer. The conversation window needs Three.js
// only for the browser version or when the native overlay is unavailable.
function BrowserOrb(props: AbstractBallProps) {
  const [Ball, setBall] = useState<React.ComponentType<AbstractBallProps> | null>(null);
  useEffect(() => {
    let active = true;
    void import('../ui/AbstractBall').then(module => {
      if (active) setBall(() => module.default);
    }).catch(() => { /* Keep the themed orb and all controls usable offline. */ });
    return () => { active = false; };
  }, []);
  return Ball ? <Ball {...props} /> : <div style={{ ...props.style, background: liveOrbFallback(props.orbTheme) }} />;
}

// Only the orb uses this scalar. The equalizer keeps the original bands.
function nativeLevel(value: number | number[]) {
  const clamp = (sample: number) => Math.min(100, Math.max(0, Number(sample) || 0));
  if (!Array.isArray(value)) return clamp(value);
  const count = Math.min(8, value.length);
  let total = 0;
  for (let i = 0; i < count; i++) total += clamp(value[i]);
  return total / Math.max(1, count);
}

export const FloatingLiveWidget = React.memo(function FloatingLiveWidget({
  liveState,
  liveVolumeStore,
  liveMicVolume: mic = 0,
  liveModelVolume: model = 0,
  isMicMuted,
  isSpeakerMuted,
  isCameraEnabled,
  isScreenSharing,
  liveActiveTool,
  liveActivityLabel,
  controlMessage,
  onToggleMicMute,
  onToggleSpeakerMute,
  onToggleCamera,
  onToggleScreenShare,
  onLiveStop,
}: FloatingLiveWidgetProps) {
  const [mounted, setMounted] = useState(false);
  const [nativeOverlayFailed, setNativeOverlayFailed] = useState(false);
  const isLiveActive = liveState !== 'idle' && liveState !== 'error';
  const isElectron = typeof window !== 'undefined' && Boolean((window as any).electronAPI?.openPetWindow);
  const inPage = mounted && isLiveActive && (!isElectron || nativeOverlayFailed);
  const channel = liveState === 'listening' ? 'mic' : liveState === 'speaking' ? 'model' : null;
  const orbTheme = useLiveOrbTheme(inPage);
  const sendNative = useRef<((immediate: boolean) => void) | null>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  const getCenterStatusText = (): string | null => {
    if (controlMessage?.trim()) {
      return controlMessage.trim().replace(/\s+/g, ' ').slice(0, 28);
    }
    if (liveActivityLabel?.trim()) {
      return liveActivityLabel.trim().replace(/\s+/g, ' ').slice(0, 28);
    }
    if (liveActiveTool) {
      const toolLower = liveActiveTool.toLowerCase();
      if (toolLower.includes('search') || toolLower.includes('web')) return 'Searching';
      if (toolLower.includes('browser')) return 'Browsing';
      if (toolLower.includes('screen')) return 'Viewing screen';
      if (toolLower.includes('camera') || toolLower.includes('computer')) return 'Viewing';
      if (toolLower.includes('read') || toolLower.includes('file')) return 'Reading';
      if (toolLower.includes('write')) return 'Writing';
      if (toolLower.includes('send') || toolLower.includes('prompt')) return 'Dispatching';
      if (toolLower.includes('switch') || toolLower.includes('chat')) return 'Switching';
      if (toolLower.includes('memory')) return 'Remembering';
      if (toolLower.includes('model') || toolLower.includes('agent')) return 'Configuring';
      return 'Working';
    }
    if (liveState === 'thinking') return 'Thinking';
    return null;
  };

  const statusText = getCenterStatusText();
  const thinking = liveState === 'thinking' || Boolean(liveActiveTool);
  const status = React.useMemo(() => ({
    title: 'EterX Live Agent', text: statusText ?? '', liveState, isThinking: thinking,
    isMicMuted, isSpeakerMuted, isCameraEnabled, isScreenSharing,
  }), [statusText, liveState, thinking, isMicMuted, isSpeakerMuted, isCameraEnabled, isScreenSharing]);
  const latest = useRef({ status, mic, model });

  useEffect(() => {
    const immediate = latest.current.status !== status;
    latest.current = { status, mic, model };
    if (isLiveActive) sendNative.current?.(immediate);
  }, [status, mic, model, isLiveActive]);

  useEffect(() => {
    if (!isElectron || nativeOverlayFailed || !liveVolumeStore || !channel) return;
    // The overlay may be visible while its owner is minimized. Sample only
    // the displayed channel, independent of the owner's frame clock.
    const subscribe = channel === 'mic' ? liveVolumeStore.subscribeMic : liveVolumeStore.subscribeModel;
    return subscribe(() => sendNative.current?.(false));
  }, [isElectron, nativeOverlayFailed, channel, liveVolumeStore]);

  useEffect(() => {
    if (!isLiveActive) {
      setNativeOverlayFailed(false);
      return;
    }
    if (!isElectron) return;
    const api = (window as any).electronAPI;
    let disposed = false;
    let failed = false;
    let reopening = false;
    let ready = false;
    let lastSent = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reopen: ReturnType<typeof setTimeout> | undefined;
    const readLevel = () => {
      const { status, mic, model } = latest.current;
      if (status.liveState === 'listening') return nativeLevel(liveVolumeStore?.readMic() ?? mic);
      if (status.liveState === 'speaking') return nativeLevel(liveVolumeStore?.readModel() ?? model);
      return 0;
    };
    const readStatus = (level = readLevel()) => {
      const { status } = latest.current;
      return { ...status, micVolume: status.liveState === 'listening' ? level : 0,
        modelVolume: status.liveState === 'speaking' ? level : 0 };
    };
    let previous = -1;
    const flush = (immediate = false) => {
      timer = undefined;
      if (disposed || failed || !ready) return;
      const level = readLevel();
      if (!immediate && previous === level) return;
      previous = level;
      lastSent = performance.now();
      if (!immediate && api.updatePetLevel) api.updatePetLevel(latest.current.status.liveState, level);
      else api.updatePetWindow(readStatus(level));
    };
    const schedule = (immediate = false) => {
      if (disposed || failed || !ready) return;
      if (immediate) {
        clearTimeout(timer);
        flush(true);
      } else if (timer === undefined) {
        timer = setTimeout(flush, Math.max(0, 50 - (performance.now() - lastSent)));
      }
    };
    const open = async () => {
      try {
        await api.openPetWindow(readStatus());
        if (disposed) return;
        ready = true;
        setNativeOverlayFailed(false);
        // Controls or audio may have changed while the overlay was loading.
        schedule(true);
      } catch {
        if (disposed) return;
        failed = true;
        clearTimeout(reopen);
        setNativeOverlayFailed(true);
      }
    };
    const unsubscribeClosed = api.onPetWindowClosed?.(() => {
      if (disposed || failed || !ready) return;
      ready = false;
      clearTimeout(timer);
      timer = undefined;
      if (reopening) {
        failed = true;
        setNativeOverlayFailed(true);
        return;
      }
      // A crashing overlay must not create an unbounded BrowserWindow loop.
      reopening = true;
      reopen = setTimeout(open, 280);
    });
    sendNative.current = schedule;
    void open();
    return () => {
      disposed = true;
      sendNative.current = null;
      unsubscribeClosed?.();
      clearTimeout(timer);
      clearTimeout(reopen);
      api.closePetWindow?.('live');
    };
  }, [isElectron, isLiveActive, liveVolumeStore]);

  if (!inPage) return null;
  return createPortal(
    <div className="fixed bottom-[124px] left-1/2 -translate-x-1/2 z-[999999] pointer-events-none">
      <LiveOrb
        Ball={BrowserOrb}
        theme={orbTheme}
        liveState={liveState}
        store={liveVolumeStore}
        mic={mic}
        model={model}
        status={statusText}
        controls={{
          isMicMuted, isSpeakerMuted, isCameraEnabled, isScreenSharing,
          onToggleMicMute, onToggleSpeakerMute, onToggleCamera, onToggleScreenShare,
        }}
        onClose={onLiveStop}
      />
    </div>,
    document.body,
  );
});
