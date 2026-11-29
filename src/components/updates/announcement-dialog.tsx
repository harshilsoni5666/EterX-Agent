'use client';

import { FileText, Maximize2, Minimize2, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { announcementSlides, type AnnouncementDraft } from '../../lib/app-presentation/contract';
import { AnnouncementMessage } from './announcement-content';
import { AnnouncementGallery } from './announcement-gallery';

type AnnouncementDialogProps = {
  announcement: AnnouncementDraft; dismiss: () => void; preview?: boolean;
};

export function AnnouncementDialog({ announcement, dismiss, preview = false }: AnnouncementDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const detailsId = useId();
  const slides = useMemo(() => announcementSlides(announcement), [announcement]);
  const [sizeOverride, setSizeOverride] = useState<boolean | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [aspect, setAspect] = useState(16 / 9);
  const media = slides.length > 0;
  const hasText = Boolean(announcement.body.trim() || announcement.sections.length);
  const full = media && (sizeOverride ?? (announcement.layout === 'fullscreen' || Boolean(announcement.video)));
  const bare = media && (full || !hasText);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = document.activeElement;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const className = [
    'eterx-announcement', media && 'eterx-announcement-with-media',
    bare && 'eterx-announcement-bare', full && 'eterx-announcement-fullscreen',
  ].filter(Boolean).join(' ');
  const style = {
    '--announcement-width': announcement.width + 'px',
    '--announcement-media-ratio': slides.length === 1 ? Math.max(.2, Math.min(5, aspect)) : 16 / 9,
  } as CSSProperties;

  return (
    <dialog ref={ref} className={className} aria-labelledby={titleId} style={style}
      onCancel={event => {
        event.preventDefault();
        if (full && showDetails) setShowDetails(false);
        else dismiss();
      }}>
      <div className="eterx-announcement-frame">
        <header className={bare ? 'eterx-announcement-media-header' : 'eterx-announcement-header'}>
          <h1 id={titleId} className={bare ? 'eterx-media-sr' : undefined}>{announcement.title}</h1>
          {media && <button type="button" className={bare ? 'eterx-media-glass' : 'eterx-announcement-close'}
            aria-label={full ? 'Show in a window' : 'Fill app window'} title={full ? 'Show in a window' : 'Fill app window'}
            onClick={() => { setShowDetails(false); setSizeOverride(!full); }}>
            {full ? <Minimize2 size={18} /> : <Maximize2 size={17} />}
          </button>}
          <button type="button" className={bare ? 'eterx-media-glass' : 'eterx-announcement-close'}
            aria-label="Close announcement" title="Close announcement" autoFocus onClick={dismiss}><X size={bare ? 21 : 17} strokeWidth={1.85} /></button>
        </header>
        <div className={bare ? 'eterx-announcement-media-body' : 'eterx-announcement-scroll'}
          tabIndex={bare ? undefined : 0} aria-label={bare ? undefined : 'Announcement details'}>
          {media && <AnnouncementGallery media={slides} title={announcement.title} onAspect={setAspect} />}
          {!full && hasText && <div className={media ? 'eterx-announcement-media-copy' : undefined}>
            <AnnouncementMessage announcement={announcement} preview={preview} />
          </div>}
        </div>
        {full && hasText && <>
          <button type="button" className="eterx-media-glass eterx-media-action eterx-announcement-details-toggle"
            aria-expanded={showDetails} aria-controls={detailsId} onClick={() => setShowDetails(value => !value)}>
            <FileText size={16} />{showDetails ? 'Hide update' : 'Read update'}
          </button>
          {showDetails && <aside className="eterx-announcement-media-details" id={detailsId} aria-label="Announcement details" tabIndex={0}>
            <h2>{announcement.title}</h2>
            <AnnouncementMessage announcement={announcement} preview={preview} />
          </aside>}
        </>}
      </div>
    </dialog>
  );
}
