/**
 * ═══════════════════════════════════════════════════════════════
 * ETERX LIVE STREAM ENGINE v4 — Persistent C# Screen Streaming
 * ═══════════════════════════════════════════════════════════════
 * • Warm C# persistent capture process (zero-process-spawn overhead)
 * • Hardware accelerated GDI BitBlt captures in 5-15ms
 * • Adaptive fps: 1–12fps — fast when screen changes, slow when idle
 * • Lightweight: ~15-40KB per frame at 1280px wide / 80 JPEG quality
 * • Auto-starts when the agent uses the computer-control surface
 * ═══════════════════════════════════════════════════════════════
 */

import path from 'path';
import fs from 'fs-extra';
import { spawn, execFile, ChildProcessWithoutNullStreams } from 'child_process';
import { promisify } from 'util';
import { createInterface } from 'node:readline';
import { monitorEmitter } from '../monitor/emitter';
import {
  getComputerCaptureTarget,
  isUnsafeHostControlEnabled,
} from './computer-session';
import { captureManagedFrame } from './managed-computer';
import { capturePlatformScreen } from './platform-screen';
import { getEterxAppRoot, getEterxExecutableAssetPath, getEterxWorkspaceDir } from '../storage-paths';

const execFileAsync = promisify(execFile);

// ─── Stream config ────────────────────────────────────────────────────────────
export interface StreamConfig {
  fps?: number;       // target fps cap (1–12), adaptive below this
  quality?: number;   // JPEG quality 1–95 (default 80)
  maxWidth?: number;  // resize to this width (default 1280)
  chatId?: string;
  targetTitle?: string;
  captureProvider?: 'native' | 'cua';
}

export interface LiveStreamHandle {
  stop: () => void;
  setConfig: (cfg: Partial<StreamConfig>) => void;
  getStats: () => { fps: number; framesSent: number; kbStreamed: number; activeTitle: string };
}

// ─── Global persistent process state ──────────────────────────────────────────
interface CaptureSession {
  active: boolean;
  timer: NodeJS.Timeout | null;
  cfg: Required<StreamConfig>;
  stats: ReturnType<LiveStreamHandle['getStats']>;
  stop: () => void;
}

interface CaptureRuntime {
  stream?: CaptureSession;
  autoStop?: NodeJS.Timeout;
  child?: ChildProcessWithoutNullStreams;
  starting?: Promise<ChildProcessWithoutNullStreams | null>;
  generation: number;
  idle?: NodeJS.Timeout;
  frame?: (frame: string | null) => void;
  title?: (title: string) => void;
  titleRequest?: Promise<string>;
}

// Agent tools and API handlers can be loaded from separate Next route bundles.
// One process owns one capture loop and one native helper.
const globalForLiveStream = globalThis as typeof globalThis & {
  __eterxLiveCapture?: CaptureRuntime;
  __eterxLiveStreamCleanup?: () => void;
  __eterxLiveStreamExitListeners?: boolean;
};
const capture: CaptureRuntime = globalForLiveStream.__eterxLiveCapture ??= { generation: 0 };

// Ensure compiled binary exists
async function ensureBinary(): Promise<string> {
  if (process.platform !== 'win32') {
    throw new Error(`The Windows native stream binary is unavailable on ${process.platform}; the cross-platform screenshot stream fallback should be used instead.`);
  }
  const bundledBinary = getEterxExecutableAssetPath('native', 'win', 'EterXScreenStream.exe');
  if (await fs.pathExists(bundledBinary)) return bundledBinary;

  const srcPath = path.resolve(getEterxAppRoot(), 'src', 'lib', 'agent', 'computer', 'EterXScreenStream.cs');
  const outDir = getEterxWorkspaceDir('temp', 'screen-stream');
  const exePath = path.join(outDir, 'EterXScreenStream.exe');

  await fs.ensureDir(outDir);

  const exeExists = await fs.pathExists(exePath);
  const needsCompile = !exeExists || (await fs.stat(srcPath)).mtimeMs > (await fs.stat(exePath)).mtimeMs;
  if (!needsCompile) {
    return exePath;
  }

  const cscPath = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  if (!await fs.pathExists(cscPath)) {
    throw new Error(`C# compiler not found at ${cscPath}`);
  }

  try {
    await execFileAsync(cscPath, [
      '/r:System.Windows.Forms.dll,System.Drawing.dll',
      `/out:${exePath}`,
      srcPath
    ]);
    return exePath;
  } catch (e: any) {
    console.error('[live-stream] Failed to compile EterXScreenStream.cs:', e.message);
    throw e;
  }
}

function cleanupChild(expected?: ChildProcessWithoutNullStreams) {
  if (expected && expected !== capture.child) return;
  clearTimeout(capture.idle);
  capture.idle = undefined;
  capture.generation++;
  capture.starting = undefined;
  const { child, frame, title } = capture;
  capture.child = undefined;
  capture.frame = undefined;
  capture.title = undefined;
  capture.titleRequest = undefined;
  frame?.(null);
  title?.('');
  if (child && !child.killed && child.exitCode === null) {
    try { child.stdin.end('QUIT\n'); } catch {}
    try { child.kill(); } catch {}
  }
}

function releaseIdleChild(child: ChildProcessWithoutNullStreams) {
  if (capture.child !== child || capture.stream || capture.frame || capture.title) return;
  clearTimeout(capture.idle);
  capture.idle = setTimeout(() => {
    if (!capture.stream && !capture.frame && !capture.title) cleanupChild(child);
  }, 45_000);
  capture.idle.unref?.();
}

async function launchChild(generation: number): Promise<ChildProcessWithoutNullStreams | null> {
  try {
    const exePath = await ensureBinary();
    if (generation !== capture.generation) return null;
    const child = spawn(exePath, [], { stdio: 'pipe', windowsHide: true });
    capture.child = child;
    // The helper emits one UTF-8 line per title or JPEG, followed by a
    // separate frame delimiter. Decode split characters and scan each byte once.
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let frame: string | null = null;
    lines.on('line', line => {
      if (child !== capture.child) return;
      const content = line.trim();
      if (content.startsWith('[TITLE]')) {
        capture.title?.(content.slice('[TITLE]'.length).trim());
      } else if (content === '[FRAME_END]') {
        capture.frame?.(frame);
        frame = null;
      } else if (capture.frame) {
        frame = content.startsWith('ERROR') ? null : content;
      }
    });
    const failed = () => cleanupChild(child);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    lines.on('error', failed);
    child.on('error', failed);
    child.once('exit', () => {
      lines.close();
      cleanupChild(child);
    });
    return child;
  } catch (error: any) {
    if (generation === capture.generation) cleanupChild();
    console.error('[live-stream] Failed to start C# process:', error.message);
    return null;
  }
}

async function getChildProcess(): Promise<ChildProcessWithoutNullStreams | null> {
  if (process.platform !== 'win32') return null;
  if (capture.starting) return capture.starting;
  if (capture.child?.pid && !capture.child.killed && capture.child.exitCode === null) {
    clearTimeout(capture.idle);
    return capture.child;
  }
  cleanupChild();
  const request = launchChild(capture.generation).finally(() => {
    if (capture.starting === request) capture.starting = undefined;
  });
  capture.starting = request;
  return request;
}

// ─── Single frame capture via warm child process ─────────────────────────────
async function captureFrame(cfg: Required<StreamConfig>, signal?: AbortSignal): Promise<string | null> {
  if (cfg.captureProvider === 'cua') {
    const { captureCuaPreview } = await import('./cua-driver');
    return (await captureCuaPreview(cfg.chatId))?.vision?.inlineData.data || null;
  }
  if (signal?.aborted) return null;
  if (process.platform !== 'win32') {
    const captured = await capturePlatformScreen('live', { target: 'fullscreen', signal });
    return captured?.base64 || null;
  }
  if (!isUnsafeHostControlEnabled()) {
    return captureManagedFrame(cfg.quality, cfg.maxWidth, cfg.chatId);
  }

  const targetTitle = cfg.targetTitle || getComputerCaptureTarget(cfg.chatId);
  const child = await getChildProcess();
  if (!child || child !== capture.child || capture.frame) return null;
  if (signal?.aborted) {
    releaseIdleChild(child);
    return null;
  }
  return new Promise<string | null>(resolve => {
    // A late reply has no request ID. Retire the process on timeout before
    // letting a new capture read from the same pipe.
    const timeout = setTimeout(() => cleanupChild(child), 4000);
    capture.frame = frame => {
      clearTimeout(timeout);
      capture.frame = undefined;
      releaseIdleChild(child);
      resolve(frame);
    };
    try {
      const command = targetTitle
        ? `CAP_WINDOW_B64 ${cfg.quality} ${cfg.maxWidth} ${Buffer.from(targetTitle, 'utf8').toString('base64')}`
        : `CAP ${cfg.quality} ${cfg.maxWidth}`;
      child.stdin.write(`${command}\n`);
    } catch {
      cleanupChild(child);
    }
  });
}

globalForLiveStream.__eterxLiveStreamCleanup = () => stopLiveStream();

if (typeof process !== 'undefined' && !globalForLiveStream.__eterxLiveStreamExitListeners) {
  globalForLiveStream.__eterxLiveStreamExitListeners = true;
  process.on('exit', () => globalForLiveStream.__eterxLiveStreamCleanup?.());
  process.on('SIGINT', () => { globalForLiveStream.__eterxLiveStreamCleanup?.(); process.exit(); });
  process.on('SIGTERM', () => { globalForLiveStream.__eterxLiveStreamCleanup?.(); process.exit(); });
}

// ─── Start streaming ──────────────────────────────────────────────────────────
function streamConfig(config: StreamConfig): Required<StreamConfig> {
  return {
    fps:      config.captureProvider === 'cua' ? 1 : Math.min(12, Math.max(1, config.fps ?? 8)),
    quality:  Math.min(95, Math.max(40, config.quality ?? 80)),
    maxWidth: config.maxWidth ?? 1280,
    chatId:   config.chatId ?? '',
    targetTitle: config.targetTitle ?? '',
    captureProvider: config.captureProvider ?? 'native',
  };
}

export async function startLiveStream(config: StreamConfig = {}, onStop?: () => void): Promise<LiveStreamHandle> {
  const cfg = streamConfig(config);
  if (capture.stream?.cfg.chatId !== cfg.chatId) clearAutoStop();
  capture.stream?.stop();
  const lifetime = new AbortController();
  const state = {
    active: true,
    timer: null as NodeJS.Timeout | null,
    cfg,
    stats: { fps: cfg.fps, framesSent: 0, kbStreamed: 0, activeTitle: '' },
    lastFrame: '',
    staleFrames: 0,
    currentFps: cfg.fps,
    stop: () => {},
  };
  state.stop = () => {
    if (!state.active) return;
    state.active = false;
    lifetime.abort();
    if (state.timer) clearTimeout(state.timer);
    state.lastFrame = '';
    if (capture.stream === state) capture.stream = undefined;
    onStop?.();
  };
  capture.stream = state;

  const tick = async () => {
    if (!state.active) return;
    const t0 = Date.now();
    const cfg = state.cfg;
    state.stats.activeTitle = cfg.targetTitle || getComputerCaptureTarget(cfg.chatId);

    const frame = await captureFrame(cfg, lifetime.signal).catch(() => null);
    if (!state.active) return;
    if (state.cfg !== cfg) {
      state.timer = setTimeout(tick, 0);
      return;
    }
    if (!frame && state.cfg.captureProvider === 'cua') {
      state.stop();
      return;
    }
    if (frame) {
      // Compare the complete encoded frame so small edits are never missed.
      if (frame !== state.lastFrame) {
        state.lastFrame = frame;
        state.staleFrames = 0;
        state.currentFps = Math.min(cfg.fps, state.currentFps + 2);
        state.stats.framesSent++;
        state.stats.kbStreamed += Math.round(frame.length * 0.75 / 1024); // base64 → bytes → KB
        state.stats.fps = state.currentFps;
        if (cfg.captureProvider === 'cua') {
          monitorEmitter.desktopScreenshot(frame, undefined, cfg.chatId || undefined);
        } else {
          monitorEmitter.liveFrame(frame, cfg.maxWidth, Math.round(cfg.maxWidth * 0.5625), cfg.quality, cfg.chatId || undefined);
        }
      } else {
        // No change — slow down adaptively
        state.staleFrames++;
        if (state.staleFrames > 2) {
          state.currentFps = Math.max(1, state.currentFps - 1);
          state.stats.fps = state.currentFps;
        }
      }
    }

    if (!state.active) return;
    const elapsed = Date.now() - t0;
    const interval = Math.max(80, Math.round(1000 / state.currentFps) - elapsed);
    state.timer = setTimeout(tick, interval);
  };

  // Kick off immediately
  state.timer = setTimeout(tick, 0);

  return {
    stop() {
      if (capture.stream === state) stopLiveStream();
    },
    setConfig(newCfg) {
      if (capture.stream !== state) return;
      state.cfg = streamConfig({ ...state.cfg, ...newCfg });
      state.currentFps = state.cfg.fps;
      state.lastFrame = '';
      state.staleFrames = 0;
    },
    getStats() { return { ...state.stats }; },
  };
}

// ─── Stop / status ────────────────────────────────────────────────────────────
function clearAutoStop() {
  clearTimeout(capture.autoStop);
  capture.autoStop = undefined;
}

export function stopLiveStream(chatId?: string): void {
  if (chatId && capture.stream?.cfg.chatId !== chatId) return;
  clearAutoStop();
  capture.stream?.stop();
  if (!capture.stream) cleanupChild();
}

/** Do not let a legacy capture stream publish a different desktop's frames. */
export function stopNativeLiveStream(): void {
  if (capture.stream?.cfg.captureProvider === 'native') stopLiveStream();
}

export function isLiveStreaming(): boolean { return capture.stream?.active === true; }
export function getLiveStreamStats() { return capture.stream?.stats ?? null; }

// ─── AUTO-START: keeps stream active while agent is working ──────────────────
export function autoStreamPing(chatId: string): void {
  clearAutoStop();
  if (capture.stream && chatId && capture.stream.cfg.chatId !== chatId) stopLiveStream();
  if (!isLiveStreaming()) {
    startLiveStream({ fps: 8, quality: 80, maxWidth: 1280, chatId }).catch(() => {});
  }
  // Arm only after switching owners, since stopping the old stream disarms it.
  const owner = capture.stream?.cfg.chatId;
  const timer = setTimeout(() => {
    if (capture.autoStop !== timer) return;
    capture.autoStop = undefined;
    if (capture.stream?.cfg.chatId === owner) stopLiveStream();
  }, 45_000);
  capture.autoStop = timer;
  timer.unref?.();
}

// ─── Single frame for vision ──────────────────────────────────────────────────
export async function captureFrameForVision(quality = 82, maxWidth = 1280, chatId = ''): Promise<string | null> {
  return captureFrame({ fps: 8, quality, maxWidth, chatId, targetTitle: '', captureProvider: 'native' });
}

// ─── Active window title ──────────────────────────────────────────────────────
export async function getActiveWindowTitle(): Promise<string> {
  if (capture.titleRequest) return capture.titleRequest;
  const child = await getChildProcess();
  if (!child || child !== capture.child) return '';
  if (capture.titleRequest) return capture.titleRequest;
  const request = new Promise<string>(resolve => {
    const timeout = setTimeout(() => cleanupChild(child), 2000);
    capture.title = title => {
      clearTimeout(timeout);
      capture.title = undefined;
      releaseIdleChild(child);
      resolve(title);
    };
    try {
      child.stdin.write('TITLE\n');
    } catch {
      cleanupChild(child);
    }
  }).finally(() => {
    if (capture.titleRequest === request) capture.titleRequest = undefined;
  });
  capture.titleRequest = request;
  return request;
}
