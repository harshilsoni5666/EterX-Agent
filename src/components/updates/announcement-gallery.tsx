'use client';

import { ChevronLeft, ChevronRight, LoaderCircle, RotateCcw } from 'lucide-react';
import { useRef, useState } from 'react';
import type { AnnouncementMedia } from '../../lib/app-presentation/contract';
import { AnnouncementVideoPlayer } from './announcement-video-dialog';
import './announcement-video.css';

function SlideImage({ image, onAspect }: {
  image: Extract<AnnouncementMedia, { kind: 'image' }>;
  onAspect?: (ratio: number) => void;
}) {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  return <>
    <img key={attempt} className="eterx-media-image" src={image.src} alt={image.alt} decoding="async"
      referrerPolicy="no-referrer" draggable={false}
      onLoad={event => {
        const { naturalWidth, naturalHeight } = event.currentTarget;
        if (naturalHeight > 0) onAspect?.(naturalWidth / naturalHeight);
        setStatus('loaded');
      }} onError={() => setStatus('failed')} />
    {status !== 'loaded' && <div className="eterx-media-status" role="status">
      {status === 'loading' ? <>
        <LoaderCircle className="eterx-media-spinner" size={22} aria-hidden="true" /><span className="eterx-media-sr">Loading image</span>
      </> : <>
        <p>Could not load this image.</p>
        <button type="button" className="eterx-media-glass eterx-media-action"
          onClick={() => { setStatus('loading'); setAttempt(value => value + 1); }}><RotateCcw size={15} /> Retry</button>
      </>}
    </div>}
  </>;
}

export function AnnouncementGallery({ media, title, autoplay = true, onAspect }: {
  media: AnnouncementMedia[];
  title: string;
  autoplay?: boolean;
  onAspect?: (ratio: number) => void;
}) {
  const [position, setPosition] = useState(0);
  const dots = useRef<Array<HTMLButtonElement | null>>([]);
  const index = Math.min(position, media.length - 1);
  const slide = media[index];
  if (!slide) return null;
  const multiple = media.length > 1;
  const key = slide.kind === 'image' ? slide.src : JSON.stringify(slide.video);
  const label = slide.kind === 'video' ? 'Video' : slide.alt || 'Image';
  const previous = index > 0;
  const next = index + 1 < media.length;

  function go(nextIndex: number, moveFocus = false) {
    if (nextIndex < 0 || nextIndex >= media.length) return;
    setPosition(nextIndex);
    if (moveFocus) dots.current[nextIndex]?.focus({ preventScroll: true });
  }

  return <div className="eterx-announcement-gallery" role="region" aria-label={multiple ? 'Announcement gallery' : label}
    aria-roledescription={multiple ? 'carousel' : undefined}
    onKeyDown={event => {
      if (!multiple || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      go(event.key === 'Home' ? 0 : event.key === 'End' ? media.length - 1 : index + (event.key === 'ArrowLeft' ? -1 : 1), true);
    }}>
    <div className="eterx-media-surface" key={index + ':' + key} role={multiple ? 'group' : undefined}
      aria-roledescription={multiple ? 'slide' : undefined} aria-label={multiple ? index + 1 + ' of ' + media.length + ', ' + label : undefined}>
      {slide.kind === 'video'
        ? <AnnouncementVideoPlayer video={slide.video} title={title} autoplay={autoplay && slide.video.autoplay} onAspect={onAspect} />
        : <SlideImage image={slide} onAspect={onAspect} />}
    </div>
    {multiple && <>
      {previous && <button className="eterx-media-glass eterx-media-step is-previous" type="button"
        aria-label="Previous slide" title="Previous slide" onClick={() => go(index - 1, index === 1)}><ChevronLeft size={24} /></button>}
      {next && <button className="eterx-media-glass eterx-media-step is-next" type="button"
        aria-label="Next slide" title="Next slide" onClick={() => go(index + 1, index === media.length - 2)}><ChevronRight size={24} /></button>}
      <div className="eterx-media-pagination" role="group" aria-label="Choose slide">
        {media.map((item, itemIndex) => (
          <button type="button" className="eterx-media-dot" key={itemIndex}
            aria-label={'Slide ' + (itemIndex + 1) + ', ' + (item.kind === 'video' ? 'Video' : item.alt || 'Image')}
            aria-current={index === itemIndex ? 'true' : undefined}
            ref={node => { dots.current[itemIndex] = node; }} onClick={() => go(itemIndex)}><span /></button>
        ))}
      </div>
      <span className="eterx-media-sr" aria-live="polite">{'Slide ' + (index + 1) + ' of ' + media.length + ', ' + label}</span>
    </>}
  </div>;
}
