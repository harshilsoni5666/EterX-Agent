'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, FileWarning, Loader2, Maximize, Minus, Plus, Search, X } from 'lucide-react';
import { AnnotationEditorType, AnnotationMode, getDocument, GlobalWorkerOptions, PasswordResponses, ResponseException, version, type PDFDocumentLoadingTask, type PDFDocumentProxy } from 'pdfjs-dist';
import type { EventBus, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs';
import 'pdfjs-dist/web/pdf_viewer.css';

const assetBase = `/api/pdf-assets/${version}/`;

type PasswordRequest = { submit: (password: string) => void; incorrect: boolean };
type ReaderControls = { viewer: PDFViewer; events: EventBus };
type FindCount = { current: number; total: number };

export function PdfReader({ source, name, children }: { source: string; name: string; children?: ReactNode }) {
  const [attempt, setAttempt] = useState(0);
  return <PdfReaderSession key={`${source}:${attempt}`} source={source} name={name} retry={() => setAttempt(value => value + 1)}>{children}</PdfReaderSession>;
}

function PdfReaderSession({ source, name, children, retry }: { source: string; name: string; children?: ReactNode; retry: () => void }) {
  const viewport = useRef<HTMLDivElement>(null);
  const pageSurface = useRef<HTMLDivElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const passwordId = useId();
  const controls = useRef<ReaderControls | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [failedPage, setFailedPage] = useState(0);
  const [password, setPassword] = useState<PasswordRequest>();
  const [page, setPage] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [pageDraft, setPageDraft] = useState<string>();
  const [zoom, setZoom] = useState({ scale: 1, fit: true });
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [findCount, setFindCount] = useState<FindCount>();
  const [findStatus, setFindStatus] = useState<'searching' | 'missing' | 'found'>('searching');

  useEffect(() => {
    const container = viewport.current;
    const surface = pageSurface.current;
    if (!container || !surface) return;
    const controller = new AbortController();
    const { signal } = controller;
    let task: PDFDocumentLoadingTask | undefined;
    let viewer: PDFViewer | undefined;
    let resize: ResizeObserver | undefined;
    let disposeLocalization: (() => Promise<void>) | undefined;
    const open = async () => {
      const assetRoot = new URL(assetBase, window.location.origin).href;
      GlobalWorkerOptions.workerSrc = `${assetRoot}build/pdf.worker.min.mjs`;
      task = getDocument({
        url: source,
        cMapUrl: `${assetRoot}cmaps/`,
        iccUrl: `${assetRoot}iccs/`,
        standardFontDataUrl: `${assetRoot}standard_fonts/`,
        wasmUrl: `${assetRoot}wasm/`,
        isEvalSupported: false,
        // Request additional bytes as the reader needs them. Small files still
        // work when the server returns the complete body in one response.
        disableStream: true,
        disableAutoFetch: true,
      });
      task.onPassword = (submit: PasswordRequest['submit'], reason: number) => {
        if (!signal.aborted) setPassword({ submit, incorrect: reason === PasswordResponses.INCORRECT_PASSWORD });
      };
      // The viewer bundle reads the public PDF.js API during initialization.
      const [pdf, ui] = await Promise.all([task.promise, import('pdfjs-dist/web/pdf_viewer.mjs')]);
      if (signal.aborted) return;

      const events = new ui.EventBus();
      const linkService = new ui.PDFLinkService({ eventBus: events, externalLinkTarget: ui.LinkTarget.BLANK });
      const findController = new ui.PDFFindController({ eventBus: events, linkService });
      const l10n = new ui.GenericL10n(undefined);
      disposeLocalization = () => l10n.destroy();
      const options = {
        container, viewer: surface, eventBus: events, abortSignal: signal, linkService, findController, l10n,
        annotationMode: AnnotationMode.ENABLE,
        annotationEditorMode: AnnotationEditorType.DISABLE,
        imageResourcesPath: `${assetRoot}images/`,
        enableAutoLinking: false,
        enablePermissions: true,
        maxCanvasPixels: 8 * 1024 * 1024,
      };
      const reader = new ui.PDFViewer(options);
      viewer = reader;
      controls.current = { viewer: reader, events };
      linkService.setViewer(reader);
      linkService.setDocument(pdf);
      const fitWidth = () => {
        if (container.clientWidth > 40) reader.currentScaleValue = 'page-width';
      };
      let fitting = true;
      events.on('pagesinit', () => {
        fitWidth();
        setPageCount(pdf.numPages);
      }, { signal });
      events.on('pagerendered', ({ error, pageNumber, cssTransform, isDetailView }: { error?: unknown; pageNumber: number; cssTransform?: boolean; isDetailView?: boolean }) => {
        if (cssTransform || isDetailView) return;
        if (error && pageNumber === reader.currentPageNumber) setFailedPage(pageNumber);
        else setFailedPage(value => value === pageNumber ? 0 : value);
        setReady(true);
      }, { signal });
      events.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => setPage(pageNumber), { signal });
      events.on('scalechanging', ({ scale, presetValue }: { scale: number; presetValue?: string }) => {
        fitting = presetValue === 'page-width';
        setZoom({ scale, fit: fitting });
      }, { signal });
      events.on('updatefindmatchescount', ({ matchesCount }: { matchesCount: FindCount }) => setFindCount(matchesCount), { signal });
      events.on('updatefindcontrolstate', ({ state, matchesCount }: { state: number; matchesCount: FindCount }) => {
        setFindCount(matchesCount);
        setFindStatus(state === ui.FindState.PENDING ? 'searching' : state === ui.FindState.NOT_FOUND ? 'missing' : 'found');
      }, { signal });
      setPassword(undefined);
      reader.setDocument(pdf);
      resize = new ResizeObserver(() => {
        if (fitting && reader.pagesCount) fitWidth();
        reader.update();
      });
      resize.observe(container);
      await reader.pagesPromise;
    };

    void open().catch(error => {
      if (signal.aborted) return;
      setPassword(undefined);
      setError(error instanceof ResponseException && error.status === 404
        ? 'This PDF may have moved or been deleted.' : 'This PDF could not be opened.');
      void task?.destroy().catch(() => {});
    });

    return () => {
      controller.abort();
      resize?.disconnect();
      controls.current = null;
      if (viewer) (viewer.setDocument as (document: PDFDocumentProxy | null) => void)(null);
      void disposeLocalization?.().catch(() => {});
      void task?.destroy().catch(() => {});
    };
  }, [source]);

  useEffect(() => { if (findOpen) findInput.current?.focus(); }, [findOpen]);

  const find = (value: string, type = '', findPrevious = false) => {
    controls.current?.events.dispatch('find', {
      query: value, type, findPrevious, highlightAll: true, caseSensitive: false, entireWord: false,
    });
  };
  const closeFind = () => {
    controls.current?.events.dispatch('findbarclose', {});
    setFindOpen(false);
    findButton.current?.focus();
  };
  const setScale = (scale: string) => {
    if (controls.current) controls.current.viewer.currentScaleValue = scale;
  };

  return <div className="eterx-file-reader" onKeyDown={event => {
    if (ready && (event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      event.stopPropagation();
      if (findOpen) findInput.current?.select();
      else { setFindOpen(true); if (query) find(query); }
    } else if (findOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeFind();
    }
  }}>
    <div className="eterx-file-reader-toolbar" aria-label="PDF controls">
      <form className="eterx-file-reader-group" onSubmit={event => {
        event.preventDefault();
        const number = Number(pageDraft);
        if (controls.current && Number.isInteger(number) && number >= 1 && number <= pageCount) controls.current.viewer.currentPageNumber = number;
        setPageDraft(undefined);
      }}>
        <button type="button" title="Previous page" aria-label="Previous page" disabled={!ready || page <= 1} onClick={() => controls.current?.viewer.previousPage()}><ChevronLeft size={16} /></button>
        <input className="eterx-pdf-page-number" aria-label="Page number" inputMode="numeric" disabled={!ready} value={pageDraft ?? (pageCount ? page : '')} onFocus={event => event.currentTarget.select()} onChange={event => setPageDraft(event.target.value)} onBlur={() => setPageDraft(undefined)} />
        <span className="eterx-pdf-page-count" aria-label={pageCount ? `${pageCount} pages` : undefined}>/ {pageCount || '–'}</span>
        <button type="button" title="Next page" aria-label="Next page" disabled={!ready || page >= pageCount} onClick={() => controls.current?.viewer.nextPage()}><ChevronRight size={16} /></button>
      </form>
      <div className="eterx-file-reader-group">
        <button type="button" title="Zoom out" aria-label="Zoom out" disabled={!ready || zoom.scale <= 0.1} onClick={() => setScale(String(Math.max(0.1, zoom.scale / 1.2)))}><Minus size={16} /></button>
        <button type="button" title="Actual size" aria-label="Show actual size" disabled={!ready} onClick={() => setScale('page-actual')}>{ready ? `${Math.round(zoom.scale * 100)}%` : '–'}</button>
        <button type="button" title="Zoom in" aria-label="Zoom in" disabled={!ready || zoom.scale >= 5} onClick={() => setScale(String(Math.min(5, zoom.scale * 1.2)))}><Plus size={16} /></button>
        <button type="button" title="Fit width" aria-label="Fit to width" aria-pressed={zoom.fit} disabled={!ready} onClick={() => setScale('page-width')}><Maximize size={15} /></button>
      </div>
      <div className="eterx-file-reader-actions">
        <button ref={findButton} type="button" title="Find in PDF" aria-label="Find in PDF" aria-expanded={findOpen} aria-keyshortcuts="Control+f Meta+f" disabled={!ready} onClick={() => {
          if (findOpen) closeFind();
          else { setFindOpen(true); if (query) find(query); }
        }}><Search size={16} /></button>
        {children}
      </div>
    </div>
    {findOpen && <div className="eterx-file-reader-search">
      <input ref={findInput} type="search" aria-label="Search PDF text" placeholder="Find in PDF" value={query} onChange={event => {
        setQuery(event.target.value);
        setFindCount(undefined);
        setFindStatus('searching');
        find(event.target.value);
      }} onKeyDown={event => {
        if (event.key === 'Enter') { event.preventDefault(); find(query, 'again', event.shiftKey); }
      }} />
      {query && <span role="status">{findCount?.total ? `${findCount.current} / ${findCount.total}` : findStatus === 'missing' ? 'No matches' : 'Searching…'}</span>}
      <button type="button" title="Previous match" aria-label="Previous match" disabled={!query} onClick={() => find(query, 'again', true)}><ChevronLeft size={16} /></button>
      <button type="button" title="Next match" aria-label="Next match" disabled={!query} onClick={() => find(query, 'again')}><ChevronRight size={16} /></button>
      <button type="button" title="Close search" aria-label="Close search" onClick={closeFind}><X size={16} /></button>
    </div>}
    {failedPage === page && <p className="eterx-pdf-page-error" role="alert">Page {page} could not be rendered.</p>}
    <div className="eterx-file-reader-body">
      <div ref={viewport} className="eterx-pdf-scroll eterx-scrollbar" tabIndex={ready && !error ? 0 : -1} role="region" aria-label={`${name} pages`}>
        <div ref={pageSurface} className="pdfViewer" />
      </div>
      {error ? <div className="eterx-file-reader-state" role="alert"><FileWarning size={28} /><p>{error}</p><button type="button" onClick={retry}>Try again</button></div>
        : password ? <form key={String(password.incorrect)} className="eterx-file-reader-state" onSubmit={event => {
          event.preventDefault();
          password.submit(String(new FormData(event.currentTarget).get('password') || ''));
        }}>
          <label htmlFor={passwordId}>{password.incorrect ? 'Incorrect password. Try again.' : 'This PDF is password-protected.'}</label>
          <input id={passwordId} name="password" type="password" autoComplete="off" required />
          <button type="submit">Unlock PDF</button>
        </form>
        : !ready && <div className="eterx-file-reader-state" role="status"><Loader2 size={22} className="animate-spin" /> Opening PDF…</div>}
    </div>
  </div>;
}
