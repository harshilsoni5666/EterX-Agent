'use client';

import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { subscribeChatPreview } from './chat-preview';
import { getLocalFileName, openLocalFilePath } from './local-file-link';
import { WorkspaceDocumentPreview } from './workspace-document-preview';
import { WorkspaceFileIcon } from './workspace-file-icon';

export function AttachmentDocumentPreviewHost({ composerRef }: { composerRef: RefObject<HTMLDivElement | null> }) {
  const [path, setPath] = useState('');
  const [openFailed, setOpenFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const composer = composerRef.current;
    if (composer) return subscribeChatPreview(composer, 'eterx-preview-document', ({ filePath }) => {
      if (!filePath) return;
      setOpenFailed(false);
      setPath(filePath);
    });
  }, [composerRef]);

  const open = Boolean(path);
  useEffect(() => {
    const node = dialog.current;
    if (!open || !node) return;
    const previousFocus = document.activeElement;
    node.showModal();
    return () => {
      node.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [open]);

  if (!path) return null;
  const close = () => setPath('');
  return createPortal(<dialog ref={dialog} className="eterx-text-preview" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="eterx-text-preview-panel">
      <header className="flex shrink-0 items-center gap-3 border-b border-[var(--border)] px-4 py-3">
        <WorkspaceFileIcon path={path} size={20} />
        <h2 id={titleId} className="min-w-0 flex-1 truncate text-sm font-semibold">{getLocalFileName(path)}</h2>
        <button type="button" autoFocus aria-label="Close preview" className="rounded-md p-1.5 hover:bg-[var(--muted)]" onClick={close}><X size={17} /></button>
      </header>
      {openFailed && <p className="border-b border-[var(--border)] px-4 py-2 text-xs" role="alert">Could not open this file in its desktop app.</p>}
      <WorkspaceDocumentPreview key={path} path={path} onOpen={() => { void openLocalFilePath(path).then(ok => setOpenFailed(!ok)); }} />
    </div>
  </dialog>, document.body);
}
