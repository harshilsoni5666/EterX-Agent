'use client';

import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import {
  AlertCircle, ArrowLeft, Box, Camera, ChevronLeft, CircleStop, ExternalLink, Eye,
  Home, Keyboard, Loader2, MapPin, Maximize, MonitorSmartphone, Moon, MoreHorizontal,
  PictureInPicture2, Play, Power, RefreshCw, RotateCw, SendHorizontal, Shield,
  SlidersHorizontal, Smartphone, Square, Sun, Type, Video, X, type LucideIcon,
} from 'lucide-react';
import type { DeviceCommand } from '../../../lib/devices/commands';
import { subscribeVisibleInterval, useAppVisibility } from '../../../lib/app-visibility';
import { useWorkspacePaneVisible } from '../../ui/workspace-pane-visibility';
import { deviceRequest, type ScreenCommand } from '../../../lib/devices/client';
import type { DeviceElement, DeviceSession } from '../../../lib/devices/contracts';
import { playDevice, type FeedState } from '../../../lib/devices/player';
import Device3DViewport, { type Device3DHandle } from './device-3d-viewport';
import { CopyChip } from './device-icons';
import styles from './device.module.css';

function save(blob: Blob, extension: string) {
  const object = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = object;
  anchor.download = 'device-' + new Date().toISOString().replaceAll(':', '-') + '.' + extension;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(object), 30_000);
}

const formatDuration = (seconds: number) =>
  `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;

const keys = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'enter', Backspace: 'backspace', Escape: 'back' } as const;
type Point = { x: number; y: number };
function point(event: PointerEvent<HTMLCanvasElement>): Point {
  const rect = event.currentTarget.getBoundingClientRect();
  const clamp = (n: number) => Math.max(0, Math.min(1, n));
  return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
}
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Device action failed.';

const LOCATION_PRESETS = [
  { label: 'SF', name: 'San Francisco', lat: 37.7749, lng: -122.4194 },
  { label: 'NYC', name: 'New York', lat: 40.7128, lng: -74.006 },
  { label: 'London', name: 'London', lat: 51.5074, lng: -0.1278 },
  { label: 'Tokyo', name: 'Tokyo', lat: 35.6762, lng: 139.6503 },
] as const;

const ORIENTATION_OPTIONS = [
  { value: 'portrait', label: 'Portrait', angle: 0 },
  { value: 'landscape_left', label: 'Landscape left', angle: -90 },
  { value: 'portrait_upside_down', label: 'Upside down', angle: 180 },
  { value: 'landscape_right', label: 'Landscape right', angle: 90 },
] as const;

const FONT_SCALES = [
  { value: 'small', short: 'S', label: 'Small' },
  { value: 'normal', short: 'M', label: 'Default' },
  { value: 'large', short: 'L', label: 'Large' },
  { value: 'largest', short: 'XL', label: 'Extra large' },
] as const;

type Props = {
  chat: string;
  session: DeviceSession;
  busy: string;
  error: string;
  run: (command: DeviceCommand, label: string) => Promise<void>;
  onError: (error: string) => void;
};

export default function DeviceScreen({ chat, session, run, busy, error, onError }: Props) {
  const { device, id: sessionId } = session;
  const android = device.platform === 'android';
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [sourceCanvas, setSourceCanvas] = useState<HTMLCanvasElement | null>(null);
  const setCanvasRef = useCallback((node: HTMLCanvasElement | null) => {
    canvas.current = node;
    setSourceCanvas(node);
  }, []);
  const viewer3d = useRef<Device3DHandle>(null);
  const start = useRef<(Point & { time: number; pointer: number }) | null>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const ratio = size.width > 0 && size.height > 0 ? size.width / size.height : 9 / 19.5;
  const [feed, setFeed] = useState<FeedState>('connecting');
  const [detail, setDetail] = useState('');
  const [attempt, reconnect] = useState(0);
  const [presentation, setPresentation] = useState<'3d' | 'flat'>('3d');
  const [webglUnavailable, setWebglUnavailable] = useState(false);
  const [tools, setTools] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [appearance, setAppearance] = useState<'light' | 'dark'>('dark');
  const [elements, setElements] = useState<DeviceElement[]>([]);
  const [hoveredAx, setHoveredAx] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [appId, setAppId] = useState('');
  const [url, setUrl] = useState('');
  const [lat, setLat] = useState('');
  const [lng, setLng] = useState('');
  const [powerConfirm, setPowerConfirm] = useState(false);
  const [recording, setRecording] = useState(false);
  const [floatingActive, setFloatingActive] = useState(false);
  const paneVisible = useWorkspacePaneVisible();
  const visible = useAppVisibility() && paneVisible;
  const [suspended, setSuspended] = useState(false);
  const streamNeeded = visible || recording || floatingActive || !suspended;
  const [recordSeconds, setRecordSeconds] = useState(0);
  const recorder = useRef<MediaRecorder | null>(null);
  const floating = useRef<HTMLVideoElement | null>(null);
  const inputs = useRef(Promise.resolve());
  const controller = useRef<AbortController | null>(null);
  const playable = feed === 'live' || feed === 'stills';
  const show3d = presentation === '3d' && playable && !webglUnavailable && elements.length === 0 && sourceCanvas !== null;
  const hasToast = Boolean(error || recording || feed === 'stills' || (device.physical && !session.agentAccess));
  const target = { sessionId };

  useEffect(() => {
    const current = new AbortController();
    controller.current = current;
    return () => {
      current.abort();
      if (recorder.current?.state === 'recording') recorder.current.stop();
      const player = floating.current;
      floating.current = null;
      if (player) {
        if (document.pictureInPictureElement === player) void document.exitPictureInPicture().catch(() => {});
        player.pause();
        (player.srcObject as MediaStream | null)?.getTracks().forEach(track => track.stop());
        player.srcObject = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!moreOpen) return;
    const close = (event: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(event.target as Node)) setMoreOpen(false);
    };
    const esc = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [moreOpen]);

  useEffect(() => {
    if (!recording) return;
    const startedAt = performance.now();
    return subscribeVisibleInterval(() => setRecordSeconds(Math.floor((performance.now() - startedAt) / 1000)), 1000);
  }, [recording]);

  useEffect(() => {
    if (visible) {
      setSuspended(false);
      return;
    }
    // Keep the decoder warm for quick window switches.
    const timer = window.setTimeout(() => setSuspended(true), 5000);
    return () => window.clearTimeout(timer);
  }, [visible]);

  useEffect(() => {
    if (!streamNeeded) {
      // Pin only the existing session while hidden. The server stops capture
      // when playDevice is disposed. Active agent operations are independent.
      const controller = new AbortController();
      const keep = async () => {
        try {
          const result = await deviceRequest(chat, { action: 'status', sessionId },
            AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]));
          await result.body?.cancel();
        } catch { /* Status is reconciled on restore. */ }
      };
      const timer = window.setInterval(keep, 60_000);
      void keep();
      return () => { window.clearInterval(timer); controller.abort(); };
    }
    return playDevice(
      chat, sessionId, canvas.current!,
      (state, reason) => {
        setFeed(state);
        setDetail(reason || '');
      },
      (width, height) => {
        setSize({ width, height });
        setElements([]);
        setHoveredAx(null);
      },
      () => viewer3d.current?.frameUpdated(),
    );
  }, [chat, sessionId, attempt, streamNeeded]);

  const send = useCallback((command: ScreenCommand) => {
    const signal = controller.current?.signal;
    inputs.current = inputs.current.then(async () => {
      if (signal?.aborted) return;
      onError('');
      try {
        const response = await deviceRequest(chat, { ...command, sessionId }, signal);
        if (signal?.aborted) return;
        if (command.action === 'screenshot') save(await response.blob(), 'png');
        else if (command.action === 'inspect') {
          const result = await response.json();
          setElements(result.elements);
          setHoveredAx(null);
          if (!result.elements.length) onError('No accessible controls on this screen.');
        } else {
          setElements([]);
          setHoveredAx(null);
        }
      } catch (cause) {
        if (!signal?.aborted) onError(errorMessage(cause));
      }
    });
  }, [chat, sessionId, onError]);

  const onDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!playable || !event.isPrimary || event.button !== 0) return;
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    start.current = { ...point(event), time: event.timeStamp, pointer: event.pointerId };
  };

  const onUp = (event: PointerEvent<HTMLCanvasElement>) => {
    const origin = start.current;
    if (!origin || origin.pointer !== event.pointerId) return;
    start.current = null;
    const { x, y } = origin;
    const end = point(event);
    const duration = Math.round(event.timeStamp - origin.time);
    if (duration < 420 && Math.hypot(end.x - x, end.y - y) < .012) send({ action: 'tap', x, y });
    else send({ action: 'swipe', x, y, endX: end.x, endY: end.y, duration: Math.max(55, Math.min(3000, duration)) });
  };

  const on3DTouch = useCallback((phase: 'tap' | 'swipe', from: Point, to: Point, duration: number) => {
    if (phase === 'tap') send({ action: 'tap', x: from.x, y: from.y });
    else send({ action: 'swipe', x: from.x, y: from.y, endX: to.x, endY: to.y, duration });
  }, [send]);

  const on3DUnavailable = useCallback(() => {
    setWebglUnavailable(true);
    setPresentation('flat');
  }, []);

  const keyDown = (event: KeyboardEvent) => {
    if (!playable || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    const button = keys[event.key as keyof typeof keys];
    if (button) send({ action: 'button', button });
    else if (event.key.length === 1) send({ action: 'type', text: event.key });
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const record = () => {
    if (recorder.current) {
      if (recorder.current.state === 'recording') recorder.current.stop();
      return;
    }
    let media: MediaStream | undefined;
    try {
      media = canvas.current!.captureStream(30);
      const driver = new MediaRecorder(media);
      const chunks: Blob[] = [];
      driver.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      driver.onstop = () => {
        media?.getTracks().forEach(track => track.stop());
        // Let the download own the completed video. A retained recorder
        // must not pin every chunk until the next recording or panel close.
        driver.ondataavailable = driver.onerror = driver.onstop = null;
        if (recorder.current === driver) {
          recorder.current = null;
          if (!controller.current?.signal.aborted) {
            setRecording(false);
            setRecordSeconds(0);
          }
        }
        if (!chunks.length) return;
        const video = new Blob(chunks, { type: driver.mimeType });
        chunks.length = 0;
        save(video, driver.mimeType.includes('mp4') ? 'mp4' : 'webm');
      };
      driver.onerror = () => onError('Recording stopped unexpectedly.');
      driver.start(1000);
      recorder.current = driver;
      setRecordSeconds(0);
      setRecording(true);
    } catch (cause) {
      media?.getTracks().forEach(track => track.stop());
      onError(errorMessage(cause));
    }
  };

  const float = async () => {
    setMoreOpen(false);
    if (document.pictureInPictureElement === floating.current && floating.current) return document.exitPictureInPicture();
    if (floating.current) return; // A play or PiP request is still pending.
    const player = document.createElement('video');
    const release = () => {
      player.removeEventListener('leavepictureinpicture', release);
      player.pause();
      (player.srcObject as MediaStream | null)?.getTracks().forEach(track => track.stop());
      player.srcObject = null;
      if (floating.current === player) {
        floating.current = null;
        setFloatingActive(false);
      }
    };
    try {
      player.muted = true;
      player.srcObject = canvas.current!.captureStream(30);
      player.addEventListener('leavepictureinpicture', release, { once: true });
      floating.current = player;
      setFloatingActive(true);
      await player.play();
      if (floating.current !== player) return release();
      await player.requestPictureInPicture();
      if (floating.current !== player && document.pictureInPictureElement === player) {
        await document.exitPictureInPicture().catch(() => {});
      }
    } catch (cause) {
      release();
      if (!controller.current?.signal.aborted) onError(errorMessage(cause));
    }
  };

  const tool = (title: string, Icon: LucideIcon, click: () => void, opts?: { pressed?: boolean; disabled?: boolean; tone?: 'danger' | 'active' }) => (
    <button
      type="button"
      className={styles.railBtn}
      data-tone={opts?.tone}
      title={title}
      aria-label={title}
      aria-pressed={opts?.pressed}
      disabled={opts?.disabled}
      onClick={click}
    >
      <Icon />
    </button>
  );

  const reload = () => {
    setMoreOpen(false);
    onError('');
    reconnect(n => n + 1);
  };

  const toggleAppearance = () => {
    const next = appearance === 'dark' ? 'light' : 'dark';
    setAppearance(next);
    send({ action: 'appearance', appearance: next });
  };

  const closeDevice = () => {
    setMoreOpen(false);
    void run({ action: 'close', ...target }, 'Closing device');
  };

  const statusText = busy || ({ live: 'Live', connecting: 'Connecting', stills: 'Screenshots', offline: 'Offline' })[feed];
  const phoneUnavailableReason = webglUnavailable
    ? '3D view unavailable on this browser'
    : elements.length > 0
      ? 'Hide accessibility bounds to use 3D'
      : undefined;

  return (
    <div className={styles.screen}>
      <div className={styles.workspace}>
        <div
          className={styles.stageShell}
          tabIndex={0}
          role="application"
          aria-label={device.name + ' screen. Click, drag or type.'}
          onKeyDown={keyDown}
          onPaste={event => {
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
            const value = event.clipboardData.getData('text/plain');
            if (value) {
              event.preventDefault();
              send({ action: 'type', text: value });
            }
          }}
        >
          {/* Minimal floating top HUD — keeps the full canvas edge-to-edge like T3 Code */}
          <div className={styles.hudTop}>
            <div className={styles.hudChip}>
              <button
                type="button"
                className={styles.hudBack}
                title="Back to devices"
                aria-label="Back to devices"
                disabled={!!busy}
                onClick={closeDevice}
              >
                <ArrowLeft />
              </button>
              <div className={styles.hudIdentity}>
                <strong>{device.name}</strong>
                <small title={detail}>
                  <span className={styles.liveDot} data-state={feed} aria-hidden="true" />
                  <span>{statusText}</span>
                  <span className={styles.metaDot} aria-hidden="true">·</span>
                  <span>{device.version}</span>
                </small>
              </div>
            </div>

            <button
              type="button"
              className={styles.agentPill}
              role="switch"
              aria-checked={session.agentAccess}
              disabled={!!busy}
              title="Allow the enabled agent in this chat to view and control this device"
              onClick={() => void run({ action: 'share', ...target, enabled: !session.agentAccess }, 'Updating access')}
            >
              <span>Agent {session.agentAccess ? 'on' : 'off'}</span>
              <span className={styles.switchTrack} aria-hidden="true" />
            </button>
          </div>

          {/* Floating status pills (only when active — never cuts into layout) */}
          <div className={styles.hudToasts}>
            {error && (
              <div className={styles.toast} data-tone="danger" role="alert">
                <AlertCircle />
                <span>{error}</span>
                <button type="button" className={styles.toastClose} aria-label="Dismiss" onClick={() => onError('')}>
                  <X />
                </button>
              </div>
            )}

            {recording && (
              <div className={styles.toast} data-tone="danger" role="status">
                <span className={styles.recDot} aria-hidden="true" />
                <span>Recording · {formatDuration(recordSeconds)}</span>
                <button type="button" className={styles.toastAction} onClick={record}>
                  <CircleStop /> Stop
                </button>
              </div>
            )}

            {feed === 'stills' && (
              <div className={styles.toast} data-tone="warn" role="status">
                <span>{detail}</span>
                <button type="button" className={styles.toastAction} onClick={reload}>Retry video</button>
              </div>
            )}

            {device.physical && !session.agentAccess && (
              <div className={styles.toast} data-tone="neutral">
                <Shield />
                <span>Private view</span>
                <button
                  type="button"
                  className={styles.toastAction}
                  disabled={!!busy}
                  onClick={() => void run({ action: 'share', ...target, enabled: true }, 'Updating access')}
                >
                  Share with agent
                </button>
              </div>
            )}
          </div>

          {/* Flat 2D video surface — always mounted so H.264 decoding, recording & PiP never drop frames */}
          <div className={styles.stageCenter} data-mode={show3d ? '3d' : 'flat'} data-has-toast={hasToast ? 'true' : undefined}>
            <div
              hidden={!playable}
              className={styles.frame}
              data-hidden-3d={show3d ? 'true' : undefined}
              data-landscape={ratio > 1 ? 'true' : 'false'}
              style={{ '--ratio': ratio } as CSSProperties}
            >
              <canvas
                ref={setCanvasRef}
                data-device-screen-canvas="true"
                tabIndex={-1}
                onPointerDown={onDown}
                onPointerUp={onUp}
                onPointerCancel={() => { start.current = null; }}
              />
              {elements.map((element, index) => (
                <span
                  className={styles.bounds}
                  data-hovered={hoveredAx === index ? 'true' : undefined}
                  key={index}
                  style={{
                    left: element.x * 100 + '%',
                    top: element.y * 100 + '%',
                    width: element.width * 100 + '%',
                    height: element.height * 100 + '%',
                  }}
                >
                  {(element.label || element.role) && (
                    <span className={styles.boundsTag}>{element.label || element.role}</span>
                  )}
                </span>
              ))}
            </div>

            {show3d && (
              <Device3DViewport
                source={sourceCanvas}
                platform={device.platform}
                deviceName={device.name}
                onTouch={on3DTouch}
                onUnavailable={on3DUnavailable}
                viewerRef={viewer3d}
              />
            )}

            {!playable && (
              <div className={styles.loadingView} role={feed === 'offline' ? 'alert' : 'status'}>
                <div className={styles.loadingGlyph} data-state={feed}>
                  {feed === 'connecting' ? <MonitorSmartphone /> : <AlertCircle />}
                </div>
                <div className={styles.loadingMeta}>
                  <strong>{device.name}</strong>
                  <small>{device.version}</small>
                </div>
                <div className={styles.loadingStatus}>
                  {feed === 'connecting' && <Loader2 className={styles.spin} />}
                  <span>{feed === 'connecting' ? 'Connecting video…' : detail || 'Stream disconnected.'}</span>
                </div>
                {feed === 'offline' ? (
                  <button type="button" className={styles.outlineAction} onClick={reload}>
                    <RefreshCw />
                    <span>Reconnect</span>
                  </button>
                ) : (
                  <div className={styles.stepTrack} aria-label="Step 2 of 2: connecting video">
                    <span data-active="true" />
                    <span data-active="true" />
                  </div>
                )}
              </div>
            )}
          </div>

          {/* T3 Code's signature floating rounded-full glass control rail */}
          <aside className={styles.railWrap} aria-label="Device controls">
            <div className={styles.rail} role="toolbar" aria-label="Device controls">
              {tool('Home', Home, () => send({ action: 'button', button: 'home' }))}
              {android && tool('Back', ChevronLeft, () => send({ action: 'button', button: 'back' }))}
              {android && tool('Recent apps', Square, () => send({ action: 'button', button: 'recents' }))}
              {tool('Rotate screen', RotateCw, () => send({ action: 'rotate', orientation: ratio < 1 ? 'landscape_left' : 'portrait' }))}
              <span className={styles.railDivider} aria-hidden="true" />
              {tool(
                appearance === 'dark' ? 'Switch to light mode' : 'Switch to dark mode',
                appearance === 'dark' ? Sun : Moon,
                toggleAppearance,
              )}
              {tool('Save screenshot', Camera, () => send({ action: 'screenshot' }))}
              {typeof MediaRecorder !== 'undefined' && tool(
                recording ? 'Stop and save recording' : 'Record video',
                recording ? CircleStop : Video,
                record,
                { pressed: recording, disabled: !playable && !recording, tone: recording ? 'danger' : undefined },
              )}
              {tool('Device tools', SlidersHorizontal, () => setTools(value => !value), { pressed: tools, tone: tools ? 'active' : undefined })}
              <div className={styles.moreWrap} ref={moreRef}>
                {tool('More device actions', MoreHorizontal, () => setMoreOpen(open => !open), { pressed: moreOpen })}
                {moreOpen && (
                  <div className={styles.popover} role="menu" aria-label="More device actions">
                    <button type="button" role="menuitem" onClick={reload}>
                      <RefreshCw /><span>Reconnect video</span>
                    </button>
                    {document.pictureInPictureEnabled && (
                      <button type="button" role="menuitem" disabled={!playable} onClick={() => void float()}>
                        <PictureInPicture2 /><span>Picture in picture</span>
                      </button>
                    )}
                    <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); send({ action: 'button', button: 'power' }); }}>
                      <Power /><span>Lock / Wake</span>
                    </button>
                    <hr />
                    <button type="button" role="menuitem" disabled={!!busy} onClick={closeDevice}>
                      <X /><span>Close device panel</span>
                    </button>
                    {!device.physical && (
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.menuDanger}
                        disabled={!!busy}
                        onClick={() => { setMoreOpen(false); setTools(true); setPowerConfirm(true); }}
                      >
                        <Power /><span>Power off device</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
              <span className={styles.railDivider} aria-hidden="true" />
              {tool(
                phoneUnavailableReason || '3D view',
                Box,
                () => setPresentation('3d'),
                { pressed: show3d, disabled: !playable || !!phoneUnavailableReason, tone: show3d ? 'active' : undefined },
              )}
              {tool(
                'Flat view',
                Smartphone,
                () => setPresentation('flat'),
                { pressed: !show3d, disabled: !playable, tone: !show3d && playable ? 'active' : undefined },
              )}
              {show3d && tool('Restore 3D view', Maximize, () => viewer3d.current?.resetPose())}
            </div>
          </aside>

          {show3d && !hasToast && (
            <span className={styles.orbitHint} aria-hidden="true">
              Drag outside phone to rotate
            </span>
          )}
        </div>

        {/* T3 Code's crisp hairline inspector panel */}
        {tools && (
          <aside className={styles.drawer} aria-label="Device tools">
            <header className={styles.drawerHeader}>
              <h3>Tools</h3>
              <button type="button" className={styles.drawerClose} title="Close tools" aria-label="Close tools" onClick={() => setTools(false)}>
                <X />
              </button>
            </header>

            <div className={styles.drawerScroll}>
              <section className={styles.inspectorSection}>
                <h4>Device</h4>
                <div className={styles.inspectorRow}>
                  <span>ID</span>
                  <div className={styles.idInline}>
                    <code title={device.id}>{device.id}</code>
                    <CopyChip value={device.id} label="Copy device ID" />
                  </div>
                </div>
                {size.width > 0 && (
                  <div className={styles.inspectorRow}>
                    <span>Resolution</span>
                    <code>{size.width}×{size.height}</code>
                  </div>
                )}
                <button type="button" className={styles.outlineAction} onClick={() => send({ action: 'button', button: 'power' })}>
                  <Power /><span>Lock / Wake</span>
                </button>
              </section>

              <section className={styles.inspectorSection}>
                <h4>App</h4>
                <form
                  className={styles.inlineForm}
                  onSubmit={event => {
                    event.preventDefault();
                    if (url) send({ action: 'open_url', url });
                  }}
                >
                  <input
                    required
                    className={styles.monoInput}
                    value={url}
                    onChange={event => setUrl(event.target.value)}
                    placeholder="https://… or myapp://"
                    aria-label="Open link"
                  />
                  <button className={styles.outlineAction} type="submit" disabled={!url} aria-label="Open link on device">
                    Open
                  </button>
                </form>

                <form
                  className={styles.appForm}
                  onSubmit={event => {
                    event.preventDefault();
                    if (appId) send({ action: 'launch', appId });
                  }}
                >
                  <input
                    required
                    className={styles.monoInput}
                    value={appId}
                    onChange={event => setAppId(event.target.value)}
                    placeholder={android ? 'Package name' : 'Bundle ID'}
                    aria-label={android ? 'Package name' : 'Bundle ID'}
                  />
                  <div className={styles.splitActions}>
                    <button type="submit" className={styles.outlineAction} disabled={!appId}>
                      <Play /><span>Launch</span>
                    </button>
                    <button type="button" className={styles.outlineAction} disabled={!appId} onClick={() => send({ action: 'terminate', appId })}>
                      <Square /><span>Terminate</span>
                    </button>
                  </div>
                </form>
              </section>

              <section className={styles.inspectorSection}>
                <h4>Display</h4>
                <div className={styles.inspectorRow}>
                  <span>Appearance</span>
                  <div className={styles.miniSegment}>
                    <button
                      type="button"
                      aria-pressed={appearance === 'light'}
                      onClick={() => { setAppearance('light'); send({ action: 'appearance', appearance: 'light' }); }}
                    >
                      <Sun /><span>Light</span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={appearance === 'dark'}
                      onClick={() => { setAppearance('dark'); send({ action: 'appearance', appearance: 'dark' }); }}
                    >
                      <Moon /><span>Dark</span>
                    </button>
                  </div>
                </div>

                <div className={styles.inspectorRow}>
                  <span><Type /> Text size</span>
                  <div className={styles.pillRow}>
                    {FONT_SCALES.map(scale => (
                      <button
                        key={scale.value}
                        type="button"
                        className={styles.pillBtn}
                        title={scale.label}
                        aria-label={`Text size ${scale.label}`}
                        onClick={() => send({ action: 'font', scale: scale.value })}
                      >
                        {scale.short}
                      </button>
                    ))}
                  </div>
                </div>

                <div className={styles.inspectorRow}>
                  <span>Orientation</span>
                  <div className={styles.pillRow}>
                    {ORIENTATION_OPTIONS.map(option => (
                      <button
                        key={option.value}
                        type="button"
                        className={styles.pillBtn}
                        title={option.label}
                        aria-label={option.label}
                        onClick={() => send({ action: 'rotate', orientation: option.value })}
                      >
                        <Smartphone style={{ transform: `rotate(${option.angle}deg)` }} />
                      </button>
                    ))}
                  </div>
                </div>
              </section>

              <section className={styles.inspectorSection}>
                <h4>Accessibility</h4>
                <button
                  type="button"
                  className={styles.outlineAction}
                  aria-pressed={elements.length > 0}
                  onClick={() => elements.length ? setElements([]) : send({ action: 'inspect' })}
                >
                  <Eye />
                  <span>{elements.length ? `Hide bounds (${elements.length})` : 'Inspect UI'}</span>
                </button>
                {elements.length > 0 && (
                  <div className={styles.axList}>
                    {elements.slice(0, 8).map((el, index) => (
                      <button
                        key={index}
                        type="button"
                        className={styles.axChip}
                        onMouseEnter={() => setHoveredAx(index)}
                        onMouseLeave={() => setHoveredAx(null)}
                        onClick={() => send({ action: 'tap', x: el.x + el.width / 2, y: el.y + el.height / 2 })}
                      >
                        <small>{el.role || 'Node'}</small>
                        <span>{el.label || 'Unnamed'}</span>
                      </button>
                    ))}
                  </div>
                )}
              </section>

              <section className={styles.inspectorSection}>
                <h4>Keyboard</h4>
                <form
                  className={styles.inlineForm}
                  onSubmit={event => {
                    event.preventDefault();
                    if (!text) return;
                    send({ action: 'type', text });
                    setText('');
                  }}
                >
                  <input
                    required
                    maxLength={3000}
                    autoComplete="off"
                    value={text}
                    onChange={event => setText(event.target.value)}
                    placeholder="Type on device…"
                    aria-label="Type on device"
                  />
                  <button className={styles.outlineIcon} type="submit" disabled={!text} aria-label="Send text" title="Send text">
                    <SendHorizontal />
                  </button>
                </form>
              </section>

              {!device.physical && (
                <>
                  <form
                    className={styles.inspectorSection}
                    onSubmit={event => {
                      event.preventDefault();
                      send({ action: 'location', latitude: Number(lat), longitude: Number(lng) });
                    }}
                  >
                    <h4><MapPin /> Location</h4>
                    <div className={styles.presetRow}>
                      {LOCATION_PRESETS.map(preset => (
                        <button
                          key={preset.label}
                          type="button"
                          className={styles.pillBtn}
                          title={preset.name}
                          onClick={() => {
                            setLat(String(preset.lat));
                            setLng(String(preset.lng));
                            send({ action: 'location', latitude: preset.lat, longitude: preset.lng });
                          }}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                    <div className={styles.splitActions}>
                      <input
                        required
                        name="lat"
                        type="number"
                        min={-90}
                        max={90}
                        step="any"
                        placeholder="Lat"
                        aria-label="Latitude"
                        className={styles.monoInput}
                        value={lat}
                        onChange={event => setLat(event.target.value)}
                      />
                      <input
                        required
                        name="lng"
                        type="number"
                        min={-180}
                        max={180}
                        step="any"
                        placeholder="Lng"
                        aria-label="Longitude"
                        className={styles.monoInput}
                        value={lng}
                        onChange={event => setLng(event.target.value)}
                      />
                    </div>
                    <button className={styles.outlineAction} type="submit">Set location</button>
                  </form>

                  <section className={styles.inspectorSection}>
                    {powerConfirm ? (
                      <div className={styles.splitActions}>
                        <button type="button" className={styles.outlineAction} disabled={!!busy} onClick={() => setPowerConfirm(false)}>
                          Cancel
                        </button>
                        <button type="button" className={styles.danger} disabled={!!busy} onClick={() => void run({ action: 'shutdown', sessionId }, 'Stopping')}>
                          <Power /><span>Confirm</span>
                        </button>
                      </div>
                    ) : (
                      <button type="button" className={styles.dangerGhost} disabled={!!busy} onClick={() => setPowerConfirm(true)}>
                        <Power /><span>Shut down device</span>
                      </button>
                    )}
                  </section>
                </>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
