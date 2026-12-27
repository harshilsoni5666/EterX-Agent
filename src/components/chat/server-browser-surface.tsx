'use client';

import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { AlertCircle, Download, Hand, Loader2, Upload, X } from 'lucide-react';
import type {
  PreviewControlState, PreviewDialogInfo, PreviewDownloadEntry, PreviewPointerState,
  PreviewSelectMenuEvent, PreviewSessionSnapshot, PreviewViewportSetting,
} from '../../lib/preview/contracts';
import { readPreviewStream } from '../../lib/preview/stream-packets';
import { previewDownloadUrl, previewJson } from '../../lib/preview-client';
import { useAppVisibility } from '../../lib/app-visibility';
import { useWorkspacePaneVisible } from '../ui/workspace-pane-visibility';
import { AgentBrowserCursor } from './agent-browser-cursor';

type Coord = { x: number; y: number };
export type PreviewAnnotation = { start: Coord; end: Coord };

interface ServerBrowserSurfaceProps {
  previewId: string;
  viewport: PreviewViewportSetting;
  control: PreviewControlState;
  pointer?: PreviewPointerState;
  compact?: boolean;
  onViewerChange?: (viewerId: string | undefined) => void;
  onAnnotation?: (selection: PreviewAnnotation) => void;
  annotating?: boolean;
}

const mouseButton = (button: number) => button === 2 ? 'right' : button === 1 ? 'middle' : 'left';
const clamp = (value: number, max: number) => Math.min(max, Math.max(0, Math.round(value)));

export function ServerBrowserSurface({
  previewId, viewport, control, pointer, compact, onViewerChange, onAnnotation, annotating,
}: ServerBrowserSurfaceProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const keyInput = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const controlButton = useRef<HTMLButtonElement>(null);
  const viewer = useRef<string | undefined>(undefined);
  const appVisible = useAppVisibility();
  const paneVisible = useWorkspacePaneVisible();
  const showFrames = appVisible && paneVisible;
  const visible = useRef(showFrames);
  const frameRevision = useRef(0);
  const [connectedViewer, setConnectedViewer] = useState<string>();
  const requestedFrames = useRef(true);
  const resumePaint = useRef<() => void>(undefined);
  const queue = useRef<Record<string, unknown>[]>([]);
  const flushTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sending = useRef(false);
  const compositing = useRef(false);
  const observer = useRef(onViewerChange);
  observer.current = onViewerChange;
  const annotationStart = useRef<Coord | null>(null);
  const [selection, setSelection] = useState<PreviewAnnotation>();
  const [status, setStatus] = useState<'connecting' | 'live' | 'error'>('connecting');
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [controlNotice, setControlNotice] = useState('');
  const [ownedGeneration, setOwnedGeneration] = useState<number>();
  const [streamControl, setStreamControl] = useState<PreviewControlState>();
  const [localPointer, setLocalPointer] = useState<PreviewPointerState>();
  const [dialog, setDialog] = useState<PreviewDialogInfo>();
  const [prompt, setPrompt] = useState('');
  const [selectMenu, setSelectMenu] = useState<PreviewSelectMenuEvent>();
  const [selectedOptions, setSelectedOptions] = useState<number[]>([]);
  const [fileChooser, setFileChooser] = useState<{ multiple: boolean }>();
  const [download, setDownload] = useState<PreviewDownloadEntry>();
  const [size, setSize] = useState({ width: 0, height: 0 });
  const streamUrl = '/api/preview/stream?' + new URLSearchParams({ previewId });
  const current = streamControl && streamControl.generation >= control.generation ? streamControl : control;
  const interactive = current.owner === 'human' && current.generation === ownedGeneration;

  useLayoutEffect(() => {
    visible.current = showFrames;
    if (showFrames) resumePaint.current?.();
  }, [showFrames]);

  useEffect(() => {
    if (!connectedViewer || connectedViewer !== viewer.current || requestedFrames.current === showFrames) return;
    // Keep the same viewer ID and control generation. Closing the connection
    // on minimize would release human control and discard pending dialogs.
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 1500;
    const update = async () => {
      if (controller.signal.aborted || connectedViewer !== viewer.current) return;
      requestedFrames.current = showFrames;
      try {
        await previewJson(streamUrl, {
          action: 'frames', viewerId: connectedViewer, enabled: showFrames, revision: ++frameRevision.current,
        }, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]));
      } catch {
        if (!controller.signal.aborted && connectedViewer === viewer.current) {
          retryTimer = setTimeout(update, retryDelay);
          retryDelay = Math.min(30_000, retryDelay * 2);
        }
      }
    };
    void update();
    return () => { controller.abort(); clearTimeout(retryTimer); };
  }, [connectedViewer, showFrames, streamUrl]);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const resize = () => {
      const scale = Math.min(stage.clientWidth / viewport.width, stage.clientHeight / viewport.height);
      const width = Math.round(viewport.width * scale);
      const height = Math.round(viewport.height * scale);
      setSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [viewport.width, viewport.height]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: Uint8Array<ArrayBuffer> | undefined;
    let decoding = false;
    let streamGeneration = 0;
    let waitingForVisibility = false;

    async function paint() {
      if (decoding || !frame || !visible.current || controller.signal.aborted) return;
      decoding = true;
      const bytes = frame;
      const generation = streamGeneration;
      frame = undefined;
      let bitmap: ImageBitmap | undefined;
      try {
        bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        const canvas = canvasRef.current;
        if (canvas && !controller.signal.aborted && generation === streamGeneration && visible.current) {
          if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
          if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
          canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
          setStatus('live');
        }
      } catch { /* A later frame can replace an invalid image. */ }
      finally {
        bitmap?.close();
        decoding = false;
        if (frame) void paint();
      }
    }

    function resetViewer() {
      streamGeneration++;
      viewer.current = undefined;
      setConnectedViewer(undefined);
      frame = undefined;
      observer.current?.(undefined);
      setOwnedGeneration(undefined);
      setLocalPointer(undefined);
      setSelectMenu(undefined);
      setFileChooser(undefined);
      queue.current = [];
      clearTimeout(flushTimer.current);
      flushTimer.current = undefined;
    }

    async function connect() {
      setStatus('connecting');
      setError('');
      try {
        requestedFrames.current = visible.current;
        const url = visible.current ? streamUrl : streamUrl + '&frames=0';
        const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!response.ok || !response.body) {
          const body = await response.json().catch(() => null);
          setError(body?.error || 'The preview could not connect.');
          setStatus('error');
          return;
        }
        const decoder = new TextDecoder();
        await readPreviewStream(response.body, (kind, payload) => {
          if (controller.signal.aborted) return;
          if (kind === 'frame') {
            frame = payload;
            void paint();
            return;
          }
          const msg = JSON.parse(decoder.decode(payload));
          if (msg.type === 'ready') {
            viewer.current = String(msg.viewerId);
            setConnectedViewer(viewer.current);
            observer.current?.(viewer.current);
            const session = msg.session as PreviewSessionSnapshot;
            setStreamControl(session.control);
            setDialog(session.activeDialog);
            setPrompt(session.activeDialog?.defaultValue || '');
          } else if (msg.type === 'control') {
            setStreamControl(msg.control);
            if (msg.control.owner !== 'agent') setLocalPointer(undefined);
          } else if (msg.type === 'cursor') setLocalPointer(msg.pointer);
          else if (msg.type === 'dialog') {
            setDialog(msg.dialog || undefined);
            setPrompt(msg.dialog?.defaultValue || '');
          } else if (msg.type === 'selectMenu') {
            const menu = msg.menu as PreviewSelectMenuEvent;
            setSelectMenu(menu);
            setSelectedOptions(menu.options.filter(option => option.selected).map(option => option.index));
          } else if (msg.type === 'fileChooser') setFileChooser({ multiple: Boolean(msg.multiple) });
          else if (msg.type === 'download') setDownload(msg.download);
          else if (msg.type === 'error' || msg.type === 'closed') {
            setError(msg.message || 'The browser tab closed.');
            setStatus('error');
          }
        });
      } catch {
        if (!controller.signal.aborted) {
          setError('The preview connection was interrupted.');
          setStatus('error');
        }
      } finally {
        if (!controller.signal.aborted) {
          resetViewer();
          if (visible.current) {
            timer = setTimeout(() => {
              timer = undefined;
              if (visible.current) void connect();
              else waitingForVisibility = true;
            }, 1500);
          } else waitingForVisibility = true;
        }
      }
    }

    resumePaint.current = () => {
      if (waitingForVisibility) {
        waitingForVisibility = false;
        void connect();
      } else void paint();
    };
    void connect();
    return () => {
      resumePaint.current = undefined;
      controller.abort();
      resetViewer();
      clearTimeout(timer);
    };
  }, [streamUrl, retry]);

  const sendInput = async () => {
    flushTimer.current = undefined;
    if (sending.current || !viewer.current || !queue.current.length) return;
    sending.current = true;
    const id = viewer.current;
    const events = queue.current.splice(0, 32);
    try {
      await previewJson(streamUrl, { action: 'input', viewerId: id, events });
    } catch (error) {
      if (viewer.current === id) {
        queue.current = [];
        setControlNotice((error as Error).message);
      }
    } finally {
      sending.current = false;
      if (queue.current.length && !flushTimer.current) flushTimer.current = setTimeout(() => void sendInput(), 16);
    }
  };

  const send = (event: Record<string, unknown>) => {
    if (!interactive || !viewer.current) return;
    const previous = queue.current.at(-1);
    if (event.type === 'mouse' && event.action === 'move' && previous?.type === 'mouse' && previous.action === 'move') {
      queue.current[queue.current.length - 1] = event;
    } else if (event.type === 'wheel' && previous?.type === 'wheel' &&
      previous.x === event.x && previous.y === event.y &&
      Math.abs(Number(previous.deltaX) + Number(event.deltaX)) <= 5000 &&
      Math.abs(Number(previous.deltaY) + Number(event.deltaY)) <= 5000) {
      previous.deltaX = Number(previous.deltaX) + Number(event.deltaX);
      previous.deltaY = Number(previous.deltaY) + Number(event.deltaY);
    } else {
      queue.current.push(event);
    }
    if (!flushTimer.current) flushTimer.current = setTimeout(() => void sendInput(), 16);
  };

  const changeControl = async () => {
    const id = viewer.current;
    if (!id) return;
    setControlNotice('');
    if (interactive) {
      queue.current = [];
      setSelectMenu(undefined);
    }
    try {
      const result = await previewJson<{ control: PreviewControlState }>(streamUrl, {
        action: interactive ? 'release' : 'take', viewerId: id,
      });
      if (id !== viewer.current) return;
      setStreamControl(result.control);
      setOwnedGeneration(interactive ? undefined : result.control.generation);
      if (!interactive) keyInput.current?.focus({ preventScroll: true });
    } catch (error) {
      setControlNotice((error as Error).message);
    }
  };

  const coords = (clientX: number, clientY: number): Coord => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return { x: 0, y: 0 };
    return {
      x: clamp((clientX - rect.left) / rect.width * viewport.width, viewport.width - 1),
      y: clamp((clientY - rect.top) / rect.height * viewport.height, viewport.height - 1),
    };
  };

  const movePointer = (event: PointerEvent<HTMLCanvasElement>, action: 'down' | 'move' | 'up') => {
    const point = coords(event.clientX, event.clientY);
    if (annotating) {
      if (action === 'down') {
        event.currentTarget.setPointerCapture(event.pointerId);
        annotationStart.current = point;
        setSelection({ start: point, end: point });
      } else if (annotationStart.current) {
        const result = { start: annotationStart.current, end: point };
        setSelection(result);
        if (action === 'up') {
          annotationStart.current = null;
          setSelection(undefined);
          onAnnotation?.(result);
        }
      }
      return;
    }
    if (!interactive) return;
    if (action === 'down') {
      event.currentTarget.setPointerCapture(event.pointerId);
      keyInput.current?.focus({ preventScroll: true });
      setSelectMenu(undefined);
    }
    if (event.pointerType === 'touch') {
      send({
        type: 'touch',
        action: action === 'down' ? 'touchStart' : action === 'up' ? 'touchEnd' : 'touchMove',
        points: action === 'up' ? [] : [point],
      });
    } else {
      send({ type: 'mouse', action, ...point, button: mouseButton(event.button),
        clickCount: Math.max(1, Math.min(3, event.detail || 1)) });
    }
  };

  const handleDialog = async (accept: boolean) => {
    try {
      await previewJson('/api/preview/sessions', {
        action: 'dialog', previewId, viewerId: viewer.current,
        accept, promptText: dialog?.type === 'prompt' ? prompt : undefined,
      });
      setDialog(undefined);
      if (interactive) keyInput.current?.focus({ preventScroll: true });
    } catch (error) {
      setControlNotice((error as Error).message);
    }
  };

  const upload = async (files: FileList | null) => {
    if (!files?.length || !viewer.current) return;
    const body = new FormData();
    Array.from(files).forEach(file => body.append('files', file));
    try {
      const response = await fetch('/api/preview/stream/upload?' + new URLSearchParams({ previewId }), {
        method: 'POST', body, headers: { 'X-Preview-Viewer': viewer.current },
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.error || 'File upload failed.');
      setFileChooser(undefined);
      keyInput.current?.focus({ preventScroll: true });
    } catch (error) {
      setControlNotice((error as Error).message);
    } finally {
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const copySelection = async (cut: boolean) => {
    if (!interactive || !viewer.current) return;
    try {
      const result = await previewJson<{ text: string }>('/api/preview/sessions', {
        action: 'clipboard', previewId, viewerId: viewer.current, cut,
      });
      if (result.text) await navigator.clipboard.writeText(result.text);
    } catch (error) {
      setControlNotice((error as Error).message);
    }
  };

  const label = interactive ? 'You have control' : current.owner === 'agent' ? 'Agent has control'
    : current.owner === 'human' ? 'Another viewer has control' : 'Watching';
  return (
    <div className="eterx-server-browser-surface" data-compact={Boolean(compact)}>
      <div className="eterx-server-browser-stage" ref={stageRef}>
        <div className="eterx-server-browser-picture" style={size} data-annotating={Boolean(annotating)}>
          <canvas
            ref={canvasRef} className="eterx-server-browser-canvas" aria-label="Live browser viewport"
            onPointerDown={event => movePointer(event, 'down')}
            onPointerMove={event => movePointer(event, 'move')}
            onPointerUp={event => movePointer(event, 'up')}
            onPointerCancel={event => {
              if (annotating) { annotationStart.current = null; setSelection(undefined); }
              else movePointer(event, 'up');
            }}
            onContextMenu={event => event.preventDefault()}
            onWheel={event => send({ type: 'wheel', ...coords(event.clientX, event.clientY),
              deltaX: Math.max(-5000, Math.min(5000, event.deltaX * (event.deltaMode ? 20 : 1))),
              deltaY: Math.max(-5000, Math.min(5000, event.deltaY * (event.deltaMode ? 20 : 1))),
            })}
          />
          <AgentBrowserCursor pointer={localPointer || pointer} visible={current.owner === 'agent'} />
          {selection && <div className="eterx-preview-selection" style={{
            left: Math.min(selection.start.x, selection.end.x) / viewport.width * size.width,
            top: Math.min(selection.start.y, selection.end.y) / viewport.height * size.height,
            width: Math.abs(selection.end.x - selection.start.x) / viewport.width * size.width,
            height: Math.abs(selection.end.y - selection.start.y) / viewport.height * size.height,
          }} />}
          {selectMenu && interactive && <div className="eterx-select-menu-overlay" role="group" aria-label="Page choices"
            style={{
              left: Math.max(0, Math.min(65, selectMenu.bounds.x / viewport.width * 100)) + '%',
              top: Math.max(0, Math.min(65, (selectMenu.bounds.y + selectMenu.bounds.height) / viewport.height * 100)) + '%',
            }}>
            {selectMenu.options.map(option => <button type="button" key={option.index} disabled={option.disabled}
              className={selectedOptions.includes(option.index) ? 'is-selected' : undefined}
              onClick={() => {
                if (selectMenu.multiple) setSelectedOptions(current => current.includes(option.index)
                  ? current.filter(index => index !== option.index) : [...current, option.index]);
                else {
                  send({ type: 'select', selectId: selectMenu.selectId, indices: [option.index] });
                  setSelectMenu(undefined);
                  keyInput.current?.focus({ preventScroll: true });
                }
              }}>{option.label}</button>)}
            {selectMenu.multiple && <button type="button" onClick={() => {
              send({ type: 'select', selectId: selectMenu.selectId, indices: selectedOptions });
              setSelectMenu(undefined);
              keyInput.current?.focus({ preventScroll: true });
            }}>Apply</button>}
          </div>}
        </div>
        <textarea ref={keyInput} className="eterx-server-browser-input" tabIndex={interactive ? 0 : -1}
          aria-label="Type in preview. Press Shift and Escape to return to preview controls."
          autoComplete="off" spellCheck={false}
          onCompositionStart={() => { compositing.current = true; }}
          onCompositionEnd={event => {
            compositing.current = false;
            send({ type: 'text', text: event.data });
            event.currentTarget.value = '';
          }}
          onInput={event => {
            const target = event.currentTarget;
            if (!compositing.current && target.value) {
              send({ type: 'text', text: target.value });
              target.value = '';
            }
          }}
          onKeyDown={event => {
            if (!interactive || compositing.current || event.nativeEvent.isComposing) return;
            if (event.shiftKey && event.key === 'Escape') {
              event.preventDefault();
              controlButton.current?.focus();
              return;
            }
            const key = event.key;
            if ((event.ctrlKey || event.metaKey) && ['c', 'v', 'x'].includes(key.toLowerCase())) {
              if (key.toLowerCase() !== 'v') {
                event.preventDefault();
                void copySelection(key.toLowerCase() === 'x');
              }
              return;
            }
            if (['Alt', 'Control', 'Meta', 'Shift', 'Dead', 'Unidentified'].includes(key)) return;
            if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) return;
            event.preventDefault();
            const modifiers = [event.ctrlKey && 'Control', event.metaKey && 'Meta', event.altKey && 'Alt', event.shiftKey && 'Shift'];
            send({ type: 'key', action: 'press', key: [...modifiers.filter(Boolean), key].join('+') });
          }}
          onPaste={event => {
            event.preventDefault();
            const text = event.clipboardData.getData('text/plain').slice(0, 32_768);
            if (text) send({ type: 'text', text });
          }} />

        {status !== 'live' && <div className="eterx-server-status-overlay" role="status">
          {status === 'connecting' ? <><Loader2 size={17} className="animate-spin" /> Connecting preview</>
            : <><span>{error}</span><button type="button" onClick={() => setRetry(value => value + 1)}>Retry</button></>}
        </div>}
        {dialog && <div className="eterx-preview-dialog-bar" role="dialog" aria-label="Browser dialog">
          <AlertCircle size={15} />
          <div className="min-w-0 flex-1">
            <div className="text-xs break-words">{dialog.message}</div>
            {dialog.type === 'prompt' && <input autoFocus aria-label="Dialog response" value={prompt}
              onChange={event => setPrompt(event.target.value)} />}
          </div>
          {dialog.type !== 'alert' && <button type="button" onClick={() => void handleDialog(false)}>Cancel</button>}
          <button type="button" className="is-primary" onClick={() => void handleDialog(true)}>OK</button>
        </div>}
        {!dialog && interactive && fileChooser && <div className="eterx-preview-dialog-bar">
          <Upload size={15} /><span className="text-xs flex-1">Page requested a file</span>
          <input ref={fileInput} type="file" multiple={fileChooser.multiple} hidden
            onChange={event => void upload(event.target.files)} />
          <button type="button" className="is-primary" onClick={() => fileInput.current?.click()}>Choose file</button>
          <button type="button" aria-label="Dismiss file chooser" onClick={() => setFileChooser(undefined)}><X size={13} /></button>
        </div>}
        {!dialog && download && <div className="eterx-preview-download-toast">
          <Download size={14} /><span className="truncate text-xs flex-1">{download.filename}</span>
          {download.state === 'completed'
            ? <a href={previewDownloadUrl(previewId, download.id)} download={download.filename}>Save</a>
            : <span>{download.state === 'failed' ? 'Failed' : 'Downloading'}</span>}
          <button type="button" aria-label="Dismiss download" onClick={() => setDownload(undefined)}><X size={13} /></button>
        </div>}
      </div>
      <div className="eterx-server-control-pill">
        <span className={'eterx-status-dot' + (interactive ? ' eterx-status-dot-human' : current.owner === 'agent' ? ' eterx-status-dot-agent' : '')} />
        <span className="truncate" title={controlNotice || label} role="status">{controlNotice || label}</span>
        <button type="button" ref={controlButton} className="eterx-control-action-btn"
          disabled={!viewer.current || (current.owner === 'human' && !interactive)}
          onClick={() => void changeControl()}>
          <Hand size={13} /> {interactive ? 'Release control' : 'Take control'}
        </button>
      </div>
    </div>
  );
}
