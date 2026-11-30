'use client';

import React, { type CSSProperties } from 'react';
import { Play, Video } from 'lucide-react';
import { getVideoGenerationActivity } from '../../lib/video/video-generation-activity';
import { dispatchChatPreview } from './chat-preview';
import { MediaGenerationCard } from './media-generation-card';
import styles from './media-generation-card.module.css';

export function VideoGenerationChatAction({ log, previews, turnActive }: {
  log: Parameters<typeof getVideoGenerationActivity>[0];
  previews: Parameters<typeof getVideoGenerationActivity>[1];
  turnActive: boolean;
}) {
  const { state, label, previewUrl, name, providerLabel, saving, detail, aspectRatio } = getVideoGenerationActivity(log, previews, turnActive);
  const live = state === 'generating';
  const subtitle = [providerLabel, saving ? 'Saving video' : ''].filter(Boolean).join(' · ');

  return (
    <MediaGenerationCard kind="video" state={state} title={label} subtitle={subtitle} detail={detail}>
      {(live || previewUrl) && (
        <div className={`${styles.tile} ${styles.videoTile}`} data-loading={live || undefined}
          style={{ '--video-aspect-ratio': aspectRatio } as CSSProperties}>
          {previewUrl ? (
            <button type="button" className={styles.videoLink} aria-label={`Play video: ${name}`} title={name}
              onClick={event => dispatchChatPreview(event.currentTarget, 'eterx-preview-media', { previewUrl, kind: 'video', fileName: name })}>
              <video src={previewUrl} muted playsInline preload="metadata" aria-hidden="true" />
              <span className={styles.playIcon} aria-hidden="true"><Play size={19} fill="currentColor" /></span>
            </button>
          ) : <Video size={26} strokeWidth={1.25} aria-hidden="true" />}
        </div>
      )}
    </MediaGenerationCard>
  );
}
