'use client';

import React, { useId, useState, type CSSProperties } from 'react';
import { ChevronDown, Image as ImageIcon } from 'lucide-react';
import { getImageGenerationActivity } from '../../lib/image/image-generation-activity';
import { ReplyImage } from './image-gallery';
import styles from './image-generation-chat-action.module.css';

export function ImageGenerationChatAction({ log, previews, turnActive }: {
  log: Parameters<typeof getImageGenerationActivity>[0];
  previews: Parameters<typeof getImageGenerationActivity>[1];
  turnActive: boolean;
}) {
  const panelId = useId();
  const [expanded, setExpanded] = useState(true);
  const { state, label, detail, images, requested, aspectRatio } = getImageGenerationActivity(log, previews, turnActive);
  const live = state === 'generating';
  const slots = live ? requested : images.length;

  return (
    <section className={styles.card} data-count={requested} data-state={state} aria-label="Image generation">
      <div className={styles.header}>
        <span className={styles.icon} aria-hidden="true"><ImageIcon size={16} strokeWidth={1.75} /></span>
        <span className={styles.title} role="status">
          {label}
          {live && <span className="sr-only">{`, ${images.length} of ${requested} ready`}</span>}
        </span>
        {live && <span className={styles.counter} aria-hidden="true">{images.length} / {requested}</span>}
        {slots > 0 && (
          <button type="button" className={styles.toggle} aria-label={expanded ? 'Hide image previews' : 'Show image previews'}
            aria-controls={panelId} aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
            <ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
      </div>
      {slots > 0 && (
        <div id={panelId} hidden={!expanded} className={styles.panel}>
          <div className={styles.grid} data-count={slots} style={{ '--image-aspect-ratio': aspectRatio } as CSSProperties}>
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
        </div>
      )}
      {detail && <p className={styles.detail}>{detail}</p>}
    </section>
  );
}
