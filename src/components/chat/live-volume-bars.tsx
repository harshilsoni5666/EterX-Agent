'use client';

import { memo } from 'react';
import { useAppVisibility } from '../../lib/app-visibility';
import { type LiveVolumeStore, useLiveVolume } from '../../lib/live/volume-store';
import { useWorkspacePaneVisible } from '../ui/workspace-pane-visibility';

const bars = [0, 1, 2, 3];
const speakingWeights = [0.6, 1, 0.85, 0.5];
const listeningWeights = [0.6, 1, 0.9, 0.7];

export const LiveVolumeBars = memo(function LiveVolumeBars({
  store, state, compact, mic = 0, model = 0,
}: { store?: LiveVolumeStore; state?: string; compact?: boolean; mic?: number; model?: number | number[] }) {
  const visible = useAppVisibility();
  const paneVisible = useWorkspacePaneVisible();
  const speaking = state === 'speaking';
  const listening = state === 'listening';
  const connecting = state === 'connecting';
  const channel = compact || listening ? 'mic' : speaking ? 'model' : null;
  const level = useLiveVolume(visible && paneVisible ? store : undefined, channel);
  const input = store && typeof level === 'number' ? level : mic;
  const output = store ? level : model;

  if (compact) {
    const height = Math.max(8, Math.min(18, 8 + input / 100 * 10));
    return <div className="flex items-center gap-[3px] h-[18px]">
      {bars.map(i => <div key={i} className="w-[3px] rounded-full bg-white transition-all duration-100 ease-out" style={{ height }} />)}
    </div>;
  }
  return <div className="flex items-center justify-center gap-[4px] h-[36px]">
    {bars.map(i => {
      const amplitude = speaking
        ? Array.isArray(output) ? (output[i] ?? 0) / 100 * 24 : output / 100 * 22 * speakingWeights[i]
        : listening ? input / 100 * 22 * listeningWeights[i] : 0;
      return <div key={i}
        className={`w-[14px] rounded-full bg-white transition-all duration-100 ease-out ${connecting ? 'animate-pulse' : ''}`}
        style={{
          height: Math.max(14, Math.min(36, 14 + amplitude)),
          opacity: connecting ? 0.75 : 1,
          transform: `scaleY(${connecting ? 1 + (i % 2) * 0.2 : 1})`,
        }}
      />;
    })}
  </div>;
});
