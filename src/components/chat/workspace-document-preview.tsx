'use client';

import { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { Download, ExternalLink, Loader2 } from 'lucide-react';
import { buildFilePreviewUrl } from '../../lib/path-utils';
import { WorkspaceFileIcon } from './workspace-file-icon';
import './workspace-file-preview.css';

const PdfReader = dynamic(() => import('./pdf-reader').then(module => module.PdfReader), {
  ssr: false,
  loading: ({ error }) => error
    ? <div className="eterx-file-reader-state" role="alert">The PDF reader could not start.</div>
    : <div className="eterx-file-reader-state" role="status"><Loader2 size={22} className="animate-spin" /> Opening PDF…</div>,
});

/** Conversion belongs to this file selection; late results cannot replace it. */
export function WorkspaceDocumentPreview({ path, revision = 0, isActive = true, onOpen, showOpenAction = true }: {
  path: string; revision?: number; isActive?: boolean; onOpen: () => void; showOpenAction?: boolean;
}) {
  const [preview, setPreview] = useState<{ key: string; url?: string; error?: string } | null>(null);
  const [started, setStarted] = useState(isActive);
  const filename = path.split(/[\\/]/).pop() || path;
  const key = `${path}:${revision}`;
  const isPdf = /\.pdf$/i.test(path);
  const supportsConversion = /\.docx$/i.test(path);
  const current = preview?.key === key ? preview : null;
  useEffect(() => { if (isActive) setStarted(true); }, [isActive]);
  useEffect(() => {
    if (!isActive || !supportsConversion || current) return;
    let disposed = false;
    const convert = async () => {
      try {
        const api = (window as Window & { electronAPI?: { convertDocxToPdf?: (path: string) => Promise<string | null> } }).electronAPI;
        if (!api?.convertDocxToPdf) throw new Error('Document preview is unavailable on this device.');
        const pdf = await api.convertDocxToPdf(path);
        if (!disposed) setPreview({ key, ...(pdf ? { url: buildFilePreviewUrl(pdf) } : { error: 'This document could not be previewed.' }) });
      } catch {
        if (!disposed) setPreview({ key, error: 'This document could not be previewed. Open it in its desktop app.' });
      }
    };
    void convert();
    return () => { disposed = true; };
  }, [key, path, isActive, supportsConversion, current]);
  const source = isPdf ? buildFilePreviewUrl(path, { revision }) : current?.url;
  const actions = <>
    {showOpenAction && <button type="button" title="Open in app" aria-label="Open in app" onClick={onOpen}><ExternalLink size={15} /></button>}
    <a title="Download original" aria-label="Download original" href={buildFilePreviewUrl(path, { download: true })} download={filename}><Download size={16} /></a>
  </>;
  if (source && (started || isActive)) return <PdfReader source={source} name={filename}>{actions}</PdfReader>;
  if (isPdf) return null;

  return <div className="eterx-file-reader">
    <div className="eterx-file-reader-toolbar"><div className="eterx-file-reader-actions">{actions}</div></div>
    <div className="eterx-file-reader-state">
      {supportsConversion && !current ? <><Loader2 size={22} className="animate-spin" /><p role="status">Preparing document preview…</p></> :
        <><WorkspaceFileIcon path={path} size={40} /><h3>{filename}</h3><p>{current?.error || 'Open this file in its desktop app to view or edit it.'}</p>{current?.error && <button type="button" onClick={() => setPreview(null)}>Retry preview</button>}<button type="button" onClick={onOpen}>Open in app</button></>}
    </div>
  </div>;
}
