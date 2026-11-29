'use client';

import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import { ArrowLeft, Check, ChevronLeft, ChevronRight, LoaderCircle, Plus, X } from 'lucide-react';
import { RasterImagePreview } from '../chat/raster-image-preview';
import { isScreenshotFile, prepareScreenshot } from '../../lib/feedback/prepare-image';
import { MAX_FEEDBACK_IMAGES, MAX_FEEDBACK_LENGTH, type FeedbackStatus } from '../../lib/feedback/protocol';
import styles from './feedback-dialog.module.css';

type Screenshot = { id: string; blob?: Blob; preview?: string };
type Phase = 'editing' | 'submitting' | 'queued' | 'sent';

export function FeedbackDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [description, setDescription] = useState('');
  const [screenshots, setScreenshots] = useState<Screenshot[]>([]);
  const [selected, setSelected] = useState<string>();
  const [phase, setPhase] = useState<Phase>('editing');
  const [attachmentError, setAttachmentError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const formText = useRef<HTMLTextAreaElement>(null);
  const slots = useRef<Screenshot[]>([]);
  const errorTimer = useRef<number | undefined>(undefined);
  const draftId = useRef<string | undefined>(undefined);
  const submitLock = useRef(false);
  const ready = screenshots.filter(shot => shot.preview);
  const previewIndex = ready.findIndex(shot => shot.id === selected);
  const preview = ready[previewIndex];
  const finished = phase === 'queued' || phase === 'sent';
  const busy = phase === 'submitting';

  useEffect(() => () => {
    for (const screenshot of slots.current) if (screenshot.preview) URL.revokeObjectURL(screenshot.preview);
    slots.current = [];
    if (errorTimer.current !== undefined) window.clearTimeout(errorTimer.current);
  }, []);

  useEffect(() => {
    const id = draftId.current;
    if (phase !== 'queued' || !open || !id) return;
    const statusUrl = '/api/feedback?id=' + encodeURIComponent(id);
    const controller = new AbortController();
    const until = Date.now() + 18_000;
    let timeout: number;
    async function refresh() {
      try {
        const response = await fetch(statusUrl, {
          cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]),
        });
        const result = response.ok ? await response.json() as { status?: FeedbackStatus } : null;
        if (controller.signal.aborted) return;
        if (result && result.status === 'sent') { setPhase('sent'); return; }
        if (result && result.status === 'failed') {
          draftId.current = undefined;
          setSubmitError('EterX could not deliver this report. Your draft is still here.');
          setPhase('editing');
          return;
        }
      } catch { /* The saved report can continue sending after the dialog closes. */ }
      if (!controller.signal.aborted && Date.now() < until) timeout = window.setTimeout(refresh, 1_500);
    }
    timeout = window.setTimeout(refresh, 750);
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [open, phase]);

  function replace(next: Screenshot[]) {
    slots.current = next;
    setScreenshots(next);
  }

  function showAttachmentError(message: string) {
    setAttachmentError(message);
    if (errorTimer.current !== undefined) window.clearTimeout(errorTimer.current);
    errorTimer.current = window.setTimeout(() => setAttachmentError(''), 2_000);
  }

  function add(files: File[]) {
    if (submitLock.current || finished || !files.length) return;
    const images = files.filter(isScreenshotFile);
    const remaining = MAX_FEEDBACK_IMAGES - slots.current.length;
    if (images.length > remaining) showAttachmentError('You can attach up to five screenshots.');
    else if (images.length < files.length) showAttachmentError('Choose an image file.');
    const pending = images.slice(0, remaining).map(file => ({ file, id: crypto.randomUUID() }));
    if (!pending.length) return;
    draftId.current = undefined;
    replace([...slots.current, ...pending.map(({ id }) => ({ id }))]);
    // Prepare images in order to limit decoder memory when five large files are added.
    void (async () => {
      for (const item of pending) {
        if (!slots.current.some(screenshot => screenshot.id === item.id)) continue;
        try {
          const blob = await prepareScreenshot(item.file);
          if (!slots.current.some(screenshot => screenshot.id === item.id)) continue;
          const preview = URL.createObjectURL(blob);
          replace(slots.current.map(screenshot => screenshot.id === item.id ? { id: item.id, blob, preview } : screenshot));
        } catch {
          if (!slots.current.some(screenshot => screenshot.id === item.id)) continue;
          replace(slots.current.filter(screenshot => screenshot.id !== item.id));
          showAttachmentError('Could not attach that image. Try a PNG, JPEG or WebP.');
        }
      }
    })();
  }

  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    let files = Array.from(event.clipboardData.files);
    if (!files.length) files = Array.from(event.clipboardData.items).flatMap(item => {
      if (item.kind !== 'file') return [];
      const file = item.getAsFile();
      return file ? [file] : [];
    });
    if (!files.length) return;
    if (!event.clipboardData.getData('text/plain')) event.preventDefault();
    add(files);
  }

  function remove(id: string) {
    if (submitLock.current) return;
    const removed = slots.current.find(screenshot => screenshot.id === id);
    if (removed?.preview) URL.revokeObjectURL(removed.preview);
    replace(slots.current.filter(screenshot => screenshot.id !== id));
    draftId.current = undefined;
  }

  function close() {
    if (submitLock.current) return;
    setSelected(undefined);
    if (finished) {
      for (const shot of slots.current) if (shot.preview) URL.revokeObjectURL(shot.preview);
      replace([]);
      setDescription('');
      setSubmitError('');
      setPhase('editing');
      draftId.current = undefined;
    }
    onClose();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitLock.current || !description.trim() || slots.current.some(screenshot => !screenshot.blob)) return;
    submitLock.current = true;
    setPhase('submitting');
    setAttachmentError('');
    setSubmitError('');
    try {
      const id = draftId.current ??= crypto.randomUUID();
      const form = new FormData();
      form.set('id', id);
      form.set('description', description.trim());
      for (const [index, shot] of slots.current.entries()) {
        if (shot.blob) form.append('screenshot', shot.blob, 'screenshot-' + (index + 1) + (shot.blob.type === 'image/png' ? '.png' : '.webp'));
      }
      const response = await fetch('/api/feedback', { method: 'POST', body: form, signal: AbortSignal.timeout(20_000) });
      const result = await response.json().catch(() => null) as { id?: string; status?: FeedbackStatus; error?: string } | null;
      if (!response.ok || result?.id !== id || (result.status !== 'queued' && result.status !== 'sent')) {
        if (result?.status === 'failed') draftId.current = undefined;
        setSubmitError(result?.error ?? 'EterX could not submit the report. Your draft is still here.');
        setPhase('editing');
      } else setPhase(result.status);
    } catch {
      setSubmitError('Could not reach EterX. Try submitting again.');
      setPhase('editing');
    } finally {
      submitLock.current = false;
    }
  }

  return <Dialog.Root open={open} onOpenChange={next => { if (!next) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className={styles.overlay} />
      <Dialog.Content className={styles.dialog + (preview ? ' ' + styles.previewDialog : '')}
        onOpenAutoFocus={event => {
          if (!formText.current) return;
          event.preventDefault();
          formText.current.focus({ preventScroll: true });
        }}
        onPointerDownOutside={event => event.preventDefault()}
        onEscapeKeyDown={event => {
          if (busy || preview) event.preventDefault();
          if (preview) setSelected(undefined);
        }}>
        <header className={styles.header}>
          <div className={styles.titleRow}>
            {preview && <button type="button" className={styles.iconButton} aria-label="Return to report" onClick={() => setSelected(undefined)}><ArrowLeft size={17} /></button>}
            <Dialog.Title>{preview ? 'Screenshot ' + (previewIndex + 1) : 'Report a bug / feedback'}</Dialog.Title>
          </div>
          <button type="button" className={styles.iconButton} aria-label="Close feedback" onClick={close} disabled={busy}><X size={19} /></button>
        </header>
        <Dialog.Description className={styles.screenReader}>Send a report to the EterX team.</Dialog.Description>
        {preview ? <>
          <div className={styles.viewer}>
            <RasterImagePreview key={preview.id} source={preview.preview!} alt={'Screenshot ' + (previewIndex + 1)} />
          </div>
          <div className={styles.viewerNav}>
            <button type="button" className={styles.iconButton} aria-label="Previous screenshot" disabled={previewIndex <= 0}
              onClick={() => setSelected(ready[previewIndex - 1]?.id)}><ChevronLeft size={17} /></button>
            <span>{previewIndex + 1} / {ready.length}</span>
            <button type="button" className={styles.iconButton} aria-label="Next screenshot" disabled={previewIndex >= ready.length - 1}
              onClick={() => setSelected(ready[previewIndex + 1]?.id)}><ChevronRight size={17} /></button>
          </div>
        </> : finished ? <div className={styles.receipt} role="status">
          <span className={styles.receiptIcon}><Check size={22} /></span>
          <h3>{phase === 'sent' ? 'Report sent' : 'Report saved'}</h3>
          <p>{phase === 'sent' ? 'Thank you for helping improve EterX.' : 'EterX will send it when the connection is available.'}</p>
          <button type="button" className={styles.primary} onClick={close}>Done</button>
        </div> : <form className={styles.form} onSubmit={submit}>
          <div className={styles.descriptionHeader}>
            <p id="eterx-feedback-note">Describe your issue or feedback. Paste screenshots into the description or use the plus button.</p>
            <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif,image/heic,image/heif"
              multiple hidden onChange={event => { add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
            <button type="button" className={styles.add} disabled={busy || screenshots.length >= MAX_FEEDBACK_IMAGES}
              aria-label="Add screenshots" title="Add screenshots" onClick={() => input.current?.click()}><Plus size={19} /></button>
          </div>
          <div className={styles.editor}>
            <textarea ref={formText} aria-label="Description" aria-describedby="eterx-feedback-note"
              value={description} maxLength={MAX_FEEDBACK_LENGTH} onPaste={paste} disabled={busy}
              placeholder="Describe the issue, what you expected, and how to reproduce it."
              onChange={event => { draftId.current = undefined; setDescription(event.target.value); }} />
            <div className={styles.count}>{description.length} / {MAX_FEEDBACK_LENGTH}</div>
          </div>
          {screenshots.length > 0 && <ul className={styles.attachments} aria-label="Attached screenshots">
            {screenshots.map((shot, index) => <li key={shot.id} className={styles.attachment}>
              <button type="button" className={styles.thumbnail} disabled={!shot.preview || busy}
                aria-label={'Preview screenshot ' + (index + 1)} onClick={() => setSelected(shot.id)}>
                {shot.preview ? <img src={shot.preview} alt="" /> : <LoaderCircle className={styles.spinner} size={18} aria-label="Preparing screenshot" />}
              </button>
              <button type="button" className={styles.remove} disabled={busy} aria-label={'Remove screenshot ' + (index + 1)}
                onClick={() => remove(shot.id)}><X size={13} /></button>
            </li>)}
          </ul>}
          <div className={styles.attachmentStatus} aria-live="polite">{attachmentError}</div>
          {submitError && <div className={styles.submitError} role="alert">{submitError}</div>}
          <footer className={styles.footer}>
            <p>Your description, screenshots, and app release are sent to the EterX team.</p>
            <button type="submit" className={styles.primary} disabled={busy || !description.trim() || ready.length !== screenshots.length}>
              {busy && <LoaderCircle className={styles.spinner} size={15} />}{busy ? 'Submitting…' : 'Submit'}
            </button>
          </footer>
        </form>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
