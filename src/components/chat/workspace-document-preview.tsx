'use client';

import { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { Download, ExternalLink, Loader2 } from 'lucide-react';
import { isPdfFile, isWordReadingFile, supportsDocumentLayout, type WordReadingPreview } from '../../lib/document-preview-types';
import { buildFilePreviewUrl } from '../../lib/path-utils';
import { WorkspaceFileIcon } from './workspace-file-icon';
import './workspace-file-preview.css';

const PdfReader = dynamic(() => import('./pdf-reader').then(module => module.PdfReader), {
  ssr: false,
  loading: ({ error }) => error
    ? <div className="eterx-file-reader-state" role="alert">The PDF reader could not start.</div>
    : <div className="eterx-file-reader-state" role="status"><Loader2 size={22} className="animate-spin" /> Opening PDF…</div>,
});

type View = 'reading' | 'layout';
type LayoutError = 'busy' | 'changed' | 'failed' | 'missing' | 'unsupported' | 'unavailable';
type LayoutResult = { path: string } | { error: LayoutError };
type PreviewResult = { key: string } & ({ source: string } | { word: WordReadingPreview } | { error: string });

const layoutErrors: Record<LayoutError, string> = {
  busy: 'Other documents are being prepared. Try again in a moment.',
  changed: 'This file changed while its page layout was being prepared.',
  failed: 'The installed app could not prepare this page layout.',
  missing: 'This file may have moved or been deleted.',
  unsupported: 'Page layout is unavailable for this file type.',
  unavailable: 'Page layout needs LibreOffice, or Microsoft Word on Windows for Word files.',
};

function WordReadingView({ preview, name }: { preview: WordReadingPreview; name: string }) {
  return <article className="eterx-word-reading eterx-scrollbar" tabIndex={0} aria-label={`${name} reading view`}>
    <div className="eterx-word-prose">
      {preview.blocks.map((block, index) => {
        if (block.kind === 'table') return <div key={index} className="eterx-word-table eterx-scrollbar" tabIndex={0} role="region" aria-label="Document table">
          <table><tbody>{block.rows.map((row, rowIndex) => <tr key={rowIndex}>
            {row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}
          </tr>)}</tbody></table>
        </div>;
        if (block.heading) {
          const Heading = block.heading === 1 ? 'h2' : block.heading === 2 ? 'h3' : 'h4';
          return <Heading key={index}>{block.text}</Heading>;
        }
        return <p key={index} data-list={block.list}>{block.text}</p>;
      })}
      {preview.truncated && <p className="eterx-word-preview-note">Open the original file to read the full document.</p>}
    </div>
  </article>;
}

export function WorkspaceDocumentPreview({ path, revision = 0, isActive = true, onOpen, showOpenAction = true }: {
  path: string; revision?: number; isActive?: boolean; onOpen: () => void; showOpenAction?: boolean;
}) {
  const pdf = isPdfFile(path);
  const word = isWordReadingFile(path);
  const layout = supportsDocumentLayout(path);
  const [view, setView] = useState<View>(word ? 'reading' : 'layout');
  const [results, setResults] = useState<Partial<Record<View, PreviewResult>>>({});
  const [started, setStarted] = useState(isActive);
  const filename = path.split(/[\\/]/).pop() || path;
  const key = `${path}:${revision}`;
  const result = results[view]?.key === key ? results[view] : undefined;
  const canPreview = view === 'reading' ? word : layout;

  useEffect(() => { if (isActive) setStarted(true); }, [isActive]);
  useEffect(() => {
    if (!isActive || !canPreview || result) return;
    const controller = new AbortController();
    const receive = (next: PreviewResult) => {
      if (!controller.signal.aborted) setResults(previous => ({ ...previous, [view]: next }));
    };
    const prepare = async () => {
      if (view === 'reading') {
        const response = await fetch(`/api/document-preview?path=${encodeURIComponent(path)}`, { signal: controller.signal });
        const data = await response.json();
        if (!response.ok) { receive({ key, error: data.error || 'This document could not be opened.' }); return; }
        receive({ key, word: data });
        return;
      }

      const api = (window as Window & { electronAPI?: { workspaceDocumentLayout?: (path: string) => Promise<LayoutResult> } }).electronAPI;
      if (!api?.workspaceDocumentLayout) { receive({ key, error: 'Page layout is available in the desktop app.' }); return; }
      const converted = await api.workspaceDocumentLayout(path);
      if ('path' in converted) receive({ key, source: buildFilePreviewUrl(converted.path) });
      else receive({ key, error: layoutErrors[converted.error] });
    };
    void prepare().catch(() => receive({ key, error: 'This document could not be opened.' }));
    return () => controller.abort();
  }, [isActive, canPreview, key, path, result, view]);

  const actions = <>
    {word && <div className="eterx-file-reader-group eterx-document-view" aria-label="Document view">
      <button type="button" aria-pressed={view === 'reading'} onClick={() => setView('reading')}>Reading view</button>
      <button type="button" aria-pressed={view === 'layout'} onClick={() => setView('layout')}>Page layout</button>
    </div>}
    {showOpenAction && <button type="button" title="Open in app" aria-label="Open in app" onClick={onOpen}><ExternalLink size={15} /></button>}
    <a title="Download original" aria-label="Download original" href={buildFilePreviewUrl(path, { download: true })} download={filename}><Download size={16} /></a>
  </>;

  const source = pdf ? buildFilePreviewUrl(path, { revision }) : result && 'source' in result ? result.source : '';
  if (source && (started || isActive)) return <PdfReader source={source} name={filename}>{actions}</PdfReader>;
  if (pdf) return null;

  const error = result && 'error' in result ? result.error : '';
  const reading = result && 'word' in result ? result.word : undefined;
  return <div className="eterx-file-reader">
    <div className="eterx-file-reader-toolbar"><div className="eterx-file-reader-actions">{actions}</div></div>
    {reading?.blocks.length ? <WordReadingView preview={reading} name={filename} /> :
      <div className="eterx-file-reader-state">
        {canPreview && !result ? <><Loader2 size={22} className="animate-spin" /><p role="status">{view === 'reading' ? 'Opening document…' : 'Preparing page layout…'}</p></> :
          <><WorkspaceFileIcon path={path} size={40} /><h3>{filename}</h3>
            <p role={error ? 'alert' : undefined}>{error || (reading ? 'This document contains no text for reading view.' : 'Open this file in its desktop app to view or edit it.')}</p>
            {error && <button type="button" onClick={() => setResults(previous => ({ ...previous, [view]: undefined }))}>Try again</button>}
            {!showOpenAction && <button type="button" onClick={onOpen}>Open in app</button>}
          </>}
      </div>}
  </div>;
}
