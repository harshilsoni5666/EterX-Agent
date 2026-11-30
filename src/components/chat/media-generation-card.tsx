'use client';

import React, { useId, useState, type ReactNode } from 'react';
import { ChevronDown, Image as ImageIcon, Video as VideoIcon } from 'lucide-react';
import styles from './media-generation-card.module.css';

export function MediaGenerationCard({ kind, state, title, subtitle, detail, count, counter, children }: {
  kind: 'image' | 'video';
  state: string;
  title: string;
  subtitle?: string;
  detail?: string;
  count?: number;
  counter?: { ready: number; requested: number };
  children?: ReactNode;
}) {
  const panelId = useId();
  const [expanded, setExpanded] = useState(true);
  const Icon = kind === 'image' ? ImageIcon : VideoIcon;
  const previewLabel = kind === 'image' ? 'image previews' : 'video preview';

  return (
    <section className={styles.card} data-kind={kind} data-count={count} data-state={state}
      aria-label={kind === 'image' ? 'Image generation' : 'Video generation'}>
      <div className={styles.header}>
        <span className={styles.icon} aria-hidden="true"><Icon size={16} strokeWidth={1.75} /></span>
        <div className={styles.heading}>
          <span className={styles.title} role="status">
            {title}
            {counter && <span className="sr-only">{`, ${counter.ready} of ${counter.requested} ready`}</span>}
          </span>
          {subtitle && <span className={styles.subtitle} title={subtitle}>{subtitle}</span>}
        </div>
        {counter && <span className={styles.counter} aria-hidden="true">{counter.ready} / {counter.requested}</span>}
        {children && (
          <button type="button" className={styles.toggle} aria-label={(expanded ? 'Hide ' : 'Show ') + previewLabel}
            aria-controls={panelId} aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
            <ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
      </div>
      {children && <div id={panelId} hidden={!expanded} className={styles.panel}>{children}</div>}
      {detail && <p className={styles.detail}>{detail}</p>}
    </section>
  );
}
