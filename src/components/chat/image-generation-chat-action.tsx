'use client';

import React, { type CSSProperties } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { getImageGenerationActivity } from '../../lib/image/image-generation-activity';
import { ReplyImage } from './image-gallery';
import { MediaGenerationCard } from './media-generation-card';
import styles from './media-generation-card.module.css';

export function ImageGenerationChatAction({ log, previews, turnActive }: {
  log: Parameters<typeof getImageGenerationActivity>[0];
  previews: Parameters<typeof getImageGenerationActivity>[1];
  turnActive: boolean;
}) {
  const { state, label, detail, images, requested, aspectRatio, providerLabel } = getImageGenerationActivity(log, previews, turnActive);
  const live = state === 'generating';
  const slots = live ? requested : images.length;

  return (
    <MediaGenerationCard kind="image" state={state} title={label} subtitle={providerLabel} detail={detail} count={requested}
      counter={live ? { ready: images.length, requested } : undefined}>
      {slots > 0 && (
        <div className={styles.grid} data-count={slots} style={{ '--media-aspect-ratio': aspectRatio } as CSSProperties}>
          {Array.from({ length: slots }, (_, index) => {
            const image = images[index];
            return (
              <div className={styles.tile} key={index} data-loading={image ? undefined : 'true'}>
                {image ? <ReplyImage src={image.src} alt={image.label} thumbnail />
                  : <ImageIcon size={23} strokeWidth={1.25} aria-hidden="true" />}
              </div>
            );
          })}
        </div>
      )}
    </MediaGenerationCard>
  );
}
