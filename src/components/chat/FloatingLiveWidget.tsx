import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { Camera, CameraOff, Monitor, X } from 'lucide-react';
import { PremiumMic, PremiumMicOff, PremiumVolume2, PremiumVolumeX } from '../ui/premium-icons';
import AbstractBall from '../ui/AbstractBall';
import { useLiveOrbTheme } from '../ui/live-orb-theme';
import { type LiveVolumeStore, useLiveVolumes } from '../../lib/live/volume-store';

export interface FloatingLiveWidgetProps {
  liveState: string;
  liveVolumeStore?: LiveVolumeStore;
  liveMicVolume?: number;
  liveModelVolume?: number | number[];
  isMicMuted: boolean;
  isSpeakerMuted: boolean;
  isCameraEnabled: boolean;
  isScreenSharing: boolean;
  liveActiveTool?: string | null;
  liveActivityLabel?: string | null;
  controlMessage?: string | null;
  onToggleMicMute: () => void;
  onToggleSpeakerMute: () => void;
  onToggleCamera: () => void;
  onToggleScreenShare: () => void;
  onLiveStop: () => void;
}

const LIVE_ORB_SIZE = 132;
const LIVE_ORB_CONTROL_TOP = 107;

export const FloatingLiveWidget: React.FC<FloatingLiveWidgetProps> = ({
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
}) => {
  const [mounted, setMounted] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [nativeOverlayFailed, setNativeOverlayFailed] = useState(false);
  const isLiveActive = liveState !== 'idle' && liveState !== 'error';
  // The desktop orb can remain visible while the main app is minimized.
  const levels = useLiveVolumes(isLiveActive ? liveVolumeStore : undefined);
  const liveMicVolume = liveVolumeStore ? levels.liveMicVolume : mic;
  const liveModelVolume = liveVolumeStore ? levels.liveModelVolume : model;
  const orbTheme = useLiveOrbTheme(isLiveActive);
  const hoverTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const hoverSurfaceRef = useRef<HTMLDivElement | null>(null);
  const nativeReopenTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const nativeVolumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nativeVolumeLastSentRef = useRef(0);
  const liveStateRef = useRef(liveState);
  const nativeStatusRef = useRef<Record<string, unknown> | null>(null);
  const latestNativeVolumesRef = useRef({ liveMicVolume, liveModelVolume });
  latestNativeVolumesRef.current = { liveMicVolume, liveModelVolume };
  liveStateRef.current = liveState;

  const isElectron = typeof window !== 'undefined' && Boolean((window as any).electronAPI?.openPetWindow);

  useEffect(() => {
    setMounted(true);
    return () => {
      if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
      if (nativeReopenTimeoutRef.current) clearTimeout(nativeReopenTimeoutRef.current);
      if (nativeVolumeTimerRef.current !== null) clearTimeout(nativeVolumeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (isElectron) {
      if (liveState !== 'idle' && liveState !== 'error') {
        let statusStr = controlMessage?.trim() || liveActivityLabel?.trim() || '';
        if (liveActiveTool) {
          const toolLower = liveActiveTool.toLowerCase();
          if (!statusStr && (toolLower.includes('search') || toolLower.includes('web'))) statusStr = 'Searching';
          else if (!statusStr && toolLower.includes('browser')) statusStr = 'Browsing';
          else if (!statusStr && toolLower.includes('screen')) statusStr = 'Viewing screen';
          else if (!statusStr && (toolLower.includes('camera') || toolLower.includes('computer'))) statusStr = 'Viewing';
          else if (!statusStr && (toolLower.includes('read') || toolLower.includes('file'))) statusStr = 'Reading';
          else if (!statusStr && toolLower.includes('write')) statusStr = 'Writing';
          else if (!statusStr && (toolLower.includes('send') || toolLower.includes('prompt'))) statusStr = 'Dispatching';
          else if (!statusStr) statusStr = 'Working';
        } else if (liveState === 'thinking') {
          statusStr = 'Thinking';
        }
        statusStr = statusStr.replace(/\s+/g, ' ').slice(0, 28);
        const nativeStatus = {
          title: 'EterX Live Agent',
          text: statusStr,
          liveState,
          isThinking: liveState === 'thinking' || Boolean(liveActiveTool),
          isMicMuted,
          isSpeakerMuted,
          isCameraEnabled,
          isScreenSharing,
          micVolume: liveMicVolume,
          modelVolume: liveModelVolume,
        };
        nativeStatusRef.current = nativeStatus;
        Promise.resolve((window as any).electronAPI.openPetWindow(nativeStatus))
          .then(() => setNativeOverlayFailed(false))
          .catch(() => setNativeOverlayFailed(true));
      } else {
        nativeStatusRef.current = null;
        (window as any).electronAPI.closePetWindow?.();
      }
    }
  }, [liveState, liveActiveTool, liveActivityLabel, controlMessage, isElectron, isMicMuted, isSpeakerMuted, isCameraEnabled, isScreenSharing]);

  useEffect(() => {
    if (!isElectron || !isLiveActive || !(window as any).electronAPI?.updatePetWindow) {
      if (nativeVolumeTimerRef.current !== null) clearTimeout(nativeVolumeTimerRef.current);
      nativeVolumeTimerRef.current = null;
      return;
    }
    if (nativeVolumeTimerRef.current !== null) return;
    const waitMs = Math.max(0, 50 - (performance.now() - nativeVolumeLastSentRef.current));
    nativeVolumeTimerRef.current = setTimeout(() => {
      nativeVolumeTimerRef.current = null;
      const baseStatus = nativeStatusRef.current;
      if (!baseStatus || liveStateRef.current === 'idle' || liveStateRef.current === 'error') return;
      // Use the newest sample, including samples received while the timer was
      // pending, so the native orb never receives an old captured volume.
      const { liveMicVolume, liveModelVolume } = latestNativeVolumesRef.current;
      const nextStatus = {
        ...baseStatus,
        micVolume: Number.isFinite(liveMicVolume)
          ? Math.min(100, Math.max(0, liveMicVolume))
          : 0,
        modelVolume: Array.isArray(liveModelVolume)
          ? liveModelVolume.slice(0, 8).map(value => Math.min(100, Math.max(0, Number(value) || 0)))
          : Math.min(100, Math.max(0, Number(liveModelVolume) || 0)),
      };
      const previousModelVolume = baseStatus.modelVolume;
      const sameModelVolume = Array.isArray(nextStatus.modelVolume) && Array.isArray(previousModelVolume)
        ? nextStatus.modelVolume.length === previousModelVolume.length && nextStatus.modelVolume.every((value, index) => value === previousModelVolume[index])
        : nextStatus.modelVolume === previousModelVolume;
      if (nextStatus.micVolume === baseStatus.micVolume && sameModelVolume) return;
      nativeVolumeLastSentRef.current = performance.now();
      nativeStatusRef.current = nextStatus;
      (window as any).electronAPI.updatePetWindow(nextStatus);
    }, waitMs);
  }, [isElectron, isLiveActive, liveMicVolume, liveModelVolume]);

  useEffect(() => {
    if (!isElectron) return;
    const api = (window as any).electronAPI;
    const unsubscribe = api?.onPetWindowClosed?.(() => {
      if (nativeReopenTimeoutRef.current) clearTimeout(nativeReopenTimeoutRef.current);
      nativeReopenTimeoutRef.current = setTimeout(() => {
        nativeReopenTimeoutRef.current = null;
        const currentState = liveStateRef.current;
        const currentStatus = nativeStatusRef.current;
        if (
          currentStatus &&
          currentState !== 'idle' &&
          currentState !== 'error'
        ) {
          Promise.resolve(api.openPetWindow(currentStatus))
            .then(() => setNativeOverlayFailed(false))
            .catch(() => setNativeOverlayFailed(true));
        }
      }, 280);
    });
    return () => {
      unsubscribe?.();
      if (nativeReopenTimeoutRef.current) {
        clearTimeout(nativeReopenTimeoutRef.current);
        nativeReopenTimeoutRef.current = null;
      }
    };
  }, [isElectron]);

  if (
    !mounted ||
    liveState === 'idle' ||
    liveState === 'error' ||
    (isElectron && !nativeOverlayFailed)
  ) return null;

  const isSpeaking = liveState === 'speaking';
  const isListening = liveState === 'listening';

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

  let volumeScale = 1;
  let currentVol = 0;
  if (isSpeaking) {
    const avgVol = Array.isArray(liveModelVolume)
      ? liveModelVolume.reduce((a, b) => a + (Number(b) || 0), 0) / Math.max(1, liveModelVolume.length)
      : Number(liveModelVolume);
    currentVol = avgVol;
    volumeScale = 1 + (avgVol / 100) * 0.12;
  } else if (isListening) {
    currentVol = liveMicVolume;
    volumeScale = 1 + (liveMicVolume / 100) * 0.10;
  }

  const perlinMorph = 16.0 + (currentVol / 100) * 24.0;
  const perlinTime = 22.0 + (currentVol / 100) * 28.0;

  const handlePillEnter = (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
    setIsHovered(true);
  };

  const handleMouseLeave = (e?: React.MouseEvent) => {
    const nextTarget = e?.relatedTarget;
    if (nextTarget instanceof Node && hoverSurfaceRef.current?.contains(nextTarget)) return;
    if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
    hoverTimeoutRef.current = setTimeout(() => {
      setIsHovered(false);
    }, 180);
  };

  return createPortal(
    <>
      <style dangerouslySetInnerHTML={{
        __html: `
        @keyframes eterx-shimmer-anim {
          0% { background-position: 200% 0; }
          100% { background-position: -200% 0; }
        }
      ` }} />
      <div
        className="fixed bottom-[124px] left-1/2 -translate-x-1/2 z-[999999] select-none"
        style={{ pointerEvents: 'none' }}
      >
      <motion.div
        ref={hoverSurfaceRef}
        drag
        dragMomentum={false}
        dragElastic={0}
        initial={{ opacity: 0, scale: 0.88 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.9 }}
        whileDrag={{ scale: 1.02 }}
        transition={{ type: 'spring', stiffness: 440, damping: 32, mass: 0.7 }}
        className="relative flex flex-col items-center"
        style={{ width: LIVE_ORB_SIZE, pointerEvents: 'none', touchAction: 'none' }}
      >
        {/* Compact circular Live orb */}
        <motion.div
          animate={{ scale: volumeScale }}
          transition={{ type: 'spring', stiffness: 350, damping: 20 }}
          className="rounded-full overflow-hidden relative pointer-events-auto cursor-grab active:cursor-grabbing shrink-0"
          style={{
            width: LIVE_ORB_SIZE,
            height: LIVE_ORB_SIZE,
            boxSizing: 'border-box',
            clipPath: 'circle(50% at 50% 50%)',
            WebkitClipPath: 'circle(50% at 50% 50%)',
            border: 'none',
            outline: 'none',
            boxShadow: 'none',
            background: 'transparent',
            transformOrigin: '50% 50%',
            backfaceVisibility: 'hidden',
            willChange: 'transform',
          }}
        >
          {/* 3D Sphere */}
          <AbstractBall
            perlinTime={perlinTime}
            perlinMorph={perlinMorph}
            chromaRGBr={7.5}
            chromaRGBg={5.0}
            chromaRGBb={7.0}
            cameraZoom={58.5}
            cameraSpeedX={0.3}
            cameraSpeedY={0.4}
            style={{ width: '100%', height: '100%', borderRadius: '50%', clipPath: 'circle(50% at 50% 50%)', WebkitClipPath: 'circle(50% at 50% 50%)', pointerEvents: 'none', border: 'none', boxShadow: 'none', outline: 'none' }}
            liveState={liveState as any}
            audioVolume={currentVol}
            orbTheme={orbTheme}
          />

          {/* PLAIN GRAY SHIMMER TEXT — Smooth Continuous 1-Pass Linear Shimmer */}
          {statusText && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
              <span
                className="select-none text-center text-[12px] font-semibold leading-[1.18] tracking-[0.01em] text-transparent bg-clip-text"
                style={{
                  fontWeight: 600,
                  maxWidth: 104,
                  overflowWrap: 'break-word',
                  backgroundImage: `linear-gradient(90deg, ${orbTheme.statusStart} 0%, ${orbTheme.statusMid} 50%, ${orbTheme.statusEnd} 100%)`,
                  backgroundSize: '200% 100%',
                  animation: 'eterx-shimmer-anim 3.5s linear infinite',
                  filter: 'none'
                }}
              >
                {statusText}
              </span>
            </div>
          )}

          {/* Transparent overlay — reliable hover detection on top of canvas */}
          <div
            className="absolute inset-0 rounded-full pointer-events-none z-30"
            style={{
              boxSizing: 'border-box',
              border: `1px solid ${orbTheme.border}`,
              transform: 'translateZ(0)',
            }}
          />

          <div
            className="absolute inset-0 rounded-full cursor-grab active:cursor-grabbing z-40"
            style={{
              clipPath: 'circle(50% at 50% 50%)',
              WebkitClipPath: 'circle(50% at 50% 50%)',
              pointerEvents: 'auto',
            }}
            onMouseEnter={handlePillEnter}
            onMouseMove={handlePillEnter}
            onMouseLeave={handleMouseLeave}
          />
        </motion.div>

      {/* ABSOLUTE FLOATING CONTROL PILL — 100% perfectly centered below abstract ball */}
      <AnimatePresence>
        {isHovered && (
          <motion.div
            initial={{ opacity: 0, x: '-50%', y: 4, scale: 0.95 }}
            animate={{ opacity: 1, x: '-50%', y: 0, scale: 1 }}
            exit={{ opacity: 0, x: '-50%', y: 4, scale: 0.95 }}
            transition={{ type: 'spring', stiffness: 500, damping: 30 }}
            className="absolute flex items-center gap-px p-1 rounded-full pointer-events-auto z-[50] shrink-0"
            style={{
              top: LIVE_ORB_CONTROL_TOP,
              left: '50%',
              background: 'rgba(255, 255, 255, 0.96)',
              backdropFilter: 'blur(24px) saturate(1.8)',
              WebkitBackdropFilter: 'blur(24px) saturate(1.8)',
              boxShadow: 'none',
              whiteSpace: 'nowrap',
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseEnter={handlePillEnter}
            onMouseMove={handlePillEnter}
            onMouseLeave={handleMouseLeave}
          >
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handlePillEnter(e);
                onToggleSpeakerMute();
              }}
              className="w-[26px] h-[26px] flex items-center justify-center rounded-full transition-colors duration-150 hover:bg-black/[0.07] pointer-events-auto cursor-pointer"
              style={{ color: isSpeakerMuted ? '#ef4444' : '#374151', pointerEvents: 'auto' }}
              title={isSpeakerMuted ? "Unmute Audio" : "Mute Audio"}
              aria-pressed={isSpeakerMuted}
            >
              {isSpeakerMuted
                ? <PremiumVolumeX className="w-3.5 h-3.5 text-red-500 pointer-events-none" />
                : <PremiumVolume2 className="w-3.5 h-3.5 text-gray-600 pointer-events-none" />}
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handlePillEnter(e);
                onToggleScreenShare();
              }}
              className="w-[26px] h-[26px] flex items-center justify-center rounded-full transition-colors duration-150 hover:bg-black/[0.07] pointer-events-auto cursor-pointer"
              style={{ color: isScreenSharing ? orbTheme.primary : '#374151', pointerEvents: 'auto' }}
              title={isScreenSharing ? 'Stop sharing screen' : 'Share screen with Live'}
              aria-pressed={isScreenSharing}
            >
              <Monitor className="w-3.5 h-3.5 pointer-events-none" />
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handlePillEnter(e);
                onToggleCamera();
              }}
              className="w-[26px] h-[26px] flex items-center justify-center rounded-full transition-colors duration-150 hover:bg-black/[0.07] pointer-events-auto cursor-pointer"
              style={{ color: isCameraEnabled ? orbTheme.primary : '#374151', pointerEvents: 'auto' }}
              title={isCameraEnabled ? 'Stop Camera' : 'Start Camera'}
              aria-pressed={isCameraEnabled}
            >
              {isCameraEnabled
                ? <Camera className="w-3.5 h-3.5 pointer-events-none" />
                : <CameraOff className="w-3.5 h-3.5 text-gray-600 pointer-events-none" />}
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handlePillEnter(e);
                onToggleMicMute();
              }}
              className="w-[26px] h-[26px] flex items-center justify-center rounded-full transition-colors duration-150 hover:bg-black/[0.07] pointer-events-auto cursor-pointer"
              style={{ color: isMicMuted ? '#ef4444' : '#374151', pointerEvents: 'auto' }}
              title={isMicMuted ? "Unmute Microphone" : "Mute Microphone"}
              aria-pressed={isMicMuted}
            >
              {isMicMuted
                ? <PremiumMicOff className="w-3.5 h-3.5 text-red-500 pointer-events-none" />
                : <PremiumMic className="w-3.5 h-3.5 text-gray-600 pointer-events-none" />}
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handlePillEnter(e);
                onLiveStop();
              }}
              className="w-[26px] h-[26px] flex items-center justify-center rounded-full transition-colors duration-150 hover:brightness-105 pointer-events-auto cursor-pointer"
              style={{
                background: orbTheme.controlGradient,
                color: orbTheme.controlText,
                boxShadow: 'none',
                pointerEvents: 'auto',
              }}
              title="Close Live Session"
            >
              <X className="w-3.5 h-3.5 stroke-[2.35] pointer-events-none" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>
      </motion.div>
      </div>
    </>,
    document.body
  );
};
