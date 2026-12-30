'use client';

import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Camera, CameraOff, Monitor, X } from 'lucide-react';
import { useAppVisibility } from '../../lib/app-visibility';
import { type LiveVolumeStore, useLiveVolume } from '../../lib/live/volume-store';
import type { AbstractBallProps } from '../ui/AbstractBall';
import type { LiveOrbTheme } from '../ui/live-orb-theme';
import { PremiumMic, PremiumMicOff, PremiumVolume2, PremiumVolumeX } from '../ui/premium-icons';
import styles from './live-orb.module.css';

export interface LiveOrbControls {
  isMicMuted: boolean;
  isSpeakerMuted: boolean;
  isCameraEnabled: boolean;
  isScreenSharing: boolean;
  onToggleMicMute: () => void;
  onToggleSpeakerMute: () => void;
  onToggleCamera: () => void;
  onToggleScreenShare: () => void;
}

interface SurfaceProps {
  Ball: React.ComponentType<AbstractBallProps>;
  theme: LiveOrbTheme;
  liveState: string;
  store?: LiveVolumeStore;
  mic?: number;
  model?: number | number[];
  native?: boolean;
}

const canvasStyle: React.CSSProperties = {
  width: '100%', height: '100%', borderRadius: '50%', clipPath: 'circle(50% at 50% 50%)',
  pointerEvents: 'none', border: 'none', boxShadow: 'none', outline: 'none',
};

// Only the graphic consumes samples. The label, controls and drag target
// retain their React elements for the duration of a volume-only update.
function OrbSurface({
  Ball, theme, liveState, store, mic = 0, model = 0, native, children,
}: React.PropsWithChildren<SurfaceProps>) {
  const visible = useAppVisibility();
  const channel = liveState === 'listening' ? 'mic' : liveState === 'speaking' ? 'model' : null;
  const sample = useLiveVolume(visible ? store : undefined, channel);
  const level = store ? sample : channel === 'mic' ? mic : channel === 'model' ? model : 0;
  const volume = Array.isArray(level)
    ? level.reduce((total, value) => total + (Number(value) || 0), 0) / Math.max(1, level.length)
    : Number(level) || 0;
  const content = (
    <>
      <Ball
        perlinTime={22 + volume * 0.28}
        perlinMorph={16 + volume * 0.24}
        chromaRGBr={7.5}
        chromaRGBg={5}
        chromaRGBb={7}
        cameraZoom={58.5}
        cameraSpeedX={0.3}
        cameraSpeedY={0.4}
        style={canvasStyle}
        liveState={liveState as AbstractBallProps['liveState']}
        audioVolume={volume}
        orbTheme={theme}
      />
      {children}
    </>
  );
  if (native) return <div className={styles.surface}>{content}</div>;
  return (
    <motion.div
      className={styles.surface}
      animate={{ scale: 1 + volume / 100 * (channel === 'model' ? 0.12 : 0.1) }}
      transition={{ type: 'spring', stiffness: 350, damping: 20 }}
    >
      {content}
    </motion.div>
  );
}

const iconClass = 'w-3.5 h-3.5 pointer-events-none';
const buttonClass = 'w-[26px] h-[26px] flex items-center justify-center rounded-full transition-colors duration-150 pointer-events-auto cursor-pointer';

function VoiceButtons({ controls, theme, native }: { controls: LiveOrbControls; theme: LiveOrbTheme; native?: boolean }) {
  const { isSpeakerMuted, isMicMuted, isCameraEnabled, isScreenSharing } = controls;
  const button = (label: string, pressed: boolean, color: string, action: () => void, icon: React.ReactNode) => (
    <button
      type="button"
      className={`${buttonClass} hover:bg-black/[0.07]`}
      style={{ color: pressed ? color : '#374151' }}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      onClick={() => action()}
    >
      {icon}
    </button>
  );
  const camera = button(isCameraEnabled ? 'Stop Camera' : 'Start Camera', isCameraEnabled, theme.primary,
    controls.onToggleCamera, isCameraEnabled ? <Camera className={iconClass} /> : <CameraOff className={iconClass} />);
  const screen = button(isScreenSharing ? 'Stop sharing screen' : 'Share screen with Live', isScreenSharing,
    theme.primary, controls.onToggleScreenShare, <Monitor className={iconClass} />);
  return (
    <>
      {button(isSpeakerMuted ? 'Unmute Audio' : 'Mute Audio', isSpeakerMuted, '#ef4444', controls.onToggleSpeakerMute,
        isSpeakerMuted ? <PremiumVolumeX className={iconClass} /> : <PremiumVolume2 className={iconClass} />)}
      {native ? camera : screen}
      {native ? screen : camera}
      {button(isMicMuted ? 'Unmute Microphone' : 'Mute Microphone', isMicMuted, '#ef4444', controls.onToggleMicMute,
        isMicMuted ? <PremiumMicOff className={iconClass} /> : <PremiumMic className={iconClass} />)}
    </>
  );
}

interface LiveOrbProps extends SurfaceProps {
  status: string | null;
  controls?: LiveOrbControls;
  onClose: () => void;
  dragHandlers?: Pick<React.HTMLAttributes<HTMLDivElement>,
    'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel' | 'onLostPointerCapture'>;
}

export function LiveOrb({ status, controls, onClose, dragHandlers, ...surface }: LiveOrbProps) {
  const { theme, native } = surface;
  const [hovered, setHovered] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const leaveTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);

  const enter = (event: React.MouseEvent) => {
    event.stopPropagation();
    window.clearTimeout(leaveTimer.current);
    setHovered(true);
  };
  const leave = (event: React.MouseEvent) => {
    const next = event.relatedTarget;
    if (next instanceof Node && root.current?.contains(next)) return;
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => setHovered(false), 180);
  };
  const closeLabel = controls ? 'Stop live session' : 'Close task monitor';
  const contents = (
    <>
      <OrbSurface {...surface}>
        {status && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10">
            <span
              className={`${styles.label} ${controls ? '' : styles.monitor}`}
              style={{ backgroundImage: `linear-gradient(90deg, ${theme.statusStart} 0%, ${theme.statusMid} 50%, ${theme.statusEnd} 100%)` }}
            >
              {status}
            </span>
          </div>
        )}
        <div className={styles.handle} style={{ border: `1px solid ${theme.border}` }}
          onMouseEnter={enter} onMouseLeave={leave} {...dragHandlers} />
      </OrbSurface>
      <AnimatePresence>
        {hovered && (
          <motion.div
            initial={{ opacity: 0, x: '-50%', y: 4, scale: 0.95 }}
            animate={{ opacity: 1, x: '-50%', y: 0, scale: 1 }}
            exit={{ opacity: 0, x: '-50%', y: 4, scale: 0.95 }}
            transition={{ type: 'spring', stiffness: 500, damping: 30 }}
            className={`${styles.controls} ${native ? '' : styles.inPage}`}
            onPointerDown={event => event.stopPropagation()}
            onMouseEnter={enter} onMouseLeave={leave} onClick={enter}
          >
            {controls && <VoiceButtons controls={controls} theme={theme} native={native} />}
            <button type="button" title={closeLabel} aria-label={closeLabel} onClick={() => onClose()}
              className={`${buttonClass} hover:brightness-105`}
              style={{ background: theme.controlGradient, color: theme.controlText }}>
              <X className={`${iconClass} stroke-[2.35]`} />
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );

  const className = 'relative flex w-[132px] flex-col items-center pointer-events-none select-none';
  if (native) return <div ref={root} className={className}>{contents}</div>;
  return (
    <motion.div ref={root} drag dragMomentum={false} dragElastic={0}
      initial={{ opacity: 0, scale: 0.88 }} animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.9 }} whileDrag={{ scale: 1.02 }}
      transition={{ type: 'spring', stiffness: 440, damping: 32, mass: 0.7 }}
      className={className} style={{ touchAction: 'none' }}>
      {contents}
    </motion.div>
  );
}
