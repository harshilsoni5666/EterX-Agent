import { execFile, spawn } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { cuaProcessFailure, decodeCuaResponse } from './cua-response';

import { setTimeout as delay } from 'timers/promises';

type CuaHealth = {
  schema_version?: string;
  platform?: string;
  driver_version?: string;
  overall?: 'ok' | 'degraded' | 'failed' | string;
  checks?: Array<{ name?: string; status?: string; message?: string; hint?: string }>;
};

export type CuaDriverStatus = {
  installed: boolean;
  version: string | null;
  daemonRunning: boolean;
  healthy: boolean;
  overall: string;
  platform: string;
  message: string;
  health?: CuaHealth;
};

export type CuaActionResult = {
  success: boolean;
  error?: string;
  result: unknown;
  provider: string;
  vision?: { inlineData: { data: string; mimeType: 'image/png' | 'image/jpeg' } } | null;
  observation?: Record<string, any>;
  observationError?: string;
  observationRequired?: boolean;
  actionStatus?: 'not_sent' | 'sent' | 'unknown';
};

const PROVIDER = 'Cua Driver (native desktop)';
const STATUS_TTL_MS = 15_000;
let statusCache: { expiresAt: number; value: CuaDriverStatus } | null = null;
let statusPromise: Promise<CuaDriverStatus> | null = null;
let daemonPromise: Promise<CuaDriverStatus> | null = null;
let daemonCache: { expiresAt: number; value: CuaDriverStatus } | null = null;

export function invalidateCuaDaemon() {
  statusCache = null;
  daemonCache = null;
  statusPromise = null;
}

export function driverCommand(): string {
  const configured = String(process.env.ETERX_CUA_DRIVER_CMD || '').trim();
  if (configured) return configured.replace(/^"(.+)"$/, '$1');

  const home = os.homedir();
  const windows = process.platform === 'win32';
  const binary = windows ? 'cua-driver.exe' : 'cua-driver';
  // Packaged GUI apps often inherit a smaller PATH than the user's terminal.
  const candidates = windows
    ? [path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'Cua', 'cua-driver', 'bin', binary)]
    : process.platform === 'darwin'
      ? ['/opt/homebrew/bin/cua-driver', '/usr/local/bin/cua-driver',
        '/Applications/CuaDriver.app/Contents/MacOS/cua-driver', path.join(home, 'Applications/CuaDriver.app/Contents/MacOS/cua-driver')]
      : ['/usr/local/bin/cua-driver', '/usr/bin/cua-driver'];
  candidates.push(path.join(home, '.local', 'bin', binary), path.join(home, '.cua-driver', 'bin', binary),
    path.join(home, '.cua-driver', 'packages', 'current', binary));
  return candidates.find(candidate => fs.existsSync(candidate)) || 'cua-driver';
}

function parseJson<T>(stdout: string): T | null {
  try { return decodeCuaResponse(stdout).value as T; }
  catch { return null; }
}

function daemonIsRunning(stdout: string): boolean {
  const value = parseJson<Record<string, unknown>>(stdout);
  for (const flag of [value?.running, value?.daemonRunning, value?.daemon_running]) {
    if (typeof flag === 'boolean') return flag;
  }
  const status = String(value?.status || value?.state || stdout).replace(/\x1b\[[0-9;]*m/g, '');
  return /\b(?:running|ready|active)\b/i.test(status)
    && !/\b(?:not|isn't)\s+(?:running|ready|active)\b|\b(?:stopped|inactive|offline)\b/i.test(status);
}

export async function runCua(args: string[], timeout = 8000, signal?: AbortSignal, stdin?: string): Promise<string> {
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = execFile(driverCommand(), args, {
        timeout, signal, windowsHide: true, maxBuffer: 24 * 1024 * 1024, encoding: 'utf8',
      }, (error, stdout, stderr) => {
        if (error) {
          Object.assign(error, { stdout, stderr });
          reject(error);
        } else resolve(String(stdout || ''));
      });
      // CLI tool arguments use stdin so long Unicode/multiline typing is not
      // constrained by Windows command-line limits or exposed in process argv.
      child.stdin?.on('error', () => { /* Process completion carries the failure. */ });
      child.stdin?.end(stdin);
    });
  } catch (error: any) {
    // execFile's message contains the entire argv, including text being typed.
    // Do not echo that into the chat or the monitor on a process failure.
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Desktop input stopped. Observe the target before repeating any input that may already have been sent.');
    const detail = cuaProcessFailure(String(error?.stdout || ''), String(error?.stderr || ''), stdin);
    const operation = args[0] === 'call' ? ` (${args[1]})` : '';
    throw new Error(error?.code === 'ENOENT'
      ? 'Cua Driver executable was not found. Install it or set ETERX_CUA_DRIVER_CMD to its executable path.'
      : error?.killed
        ? 'Cua Driver timed out. Input may have been delivered; observe the target before retrying.'
        : `Cua Driver${operation}: ${detail || `Could not complete the request (${String(error?.code || 'process error')}). Refresh desktop status for setup details.`}`);
  }
}

function summarizeHealth(health: CuaHealth | undefined, running: boolean, version: string, detail?: string): CuaDriverStatus {
  const overall = health?.overall?.toLowerCase() || (running ? 'unknown' : 'stopped');
  const check = health?.checks?.find(item => /^(fail|failed|error|denied|blocked)$/i.test(item.status || ''));
  const healthy = running && !check && ['ok', 'healthy', 'pass', 'ready'].includes(overall);
  return {
    installed: true, version: health?.driver_version || version || null,
    daemonRunning: running, healthy, overall, platform: health?.platform || process.platform, health,
    message: healthy ? 'The native desktop driver is ready.'
      : check?.message || detail || (running ? 'The desktop service needs attention.' : 'Start the desktop service in Settings > Computer.'),
  };
}

async function readDaemon(version: string, timeout = 3500): Promise<CuaDriverStatus> {
  try {
    return summarizeHealth(undefined, daemonIsRunning(await runCua(['status'], timeout)), version);
  } catch (error) {
    return summarizeHealth(undefined, false, version, (error as Error).message);
  }
}

async function probeDaemonOnly(): Promise<CuaDriverStatus> {
  try {
    const version = (await runCua(['--version'], 5000)).trim().replace(/^cua-driver\s+/i, '');
    return readDaemon(version);
  } catch (error) {
    const message = (error as Error).message;
    const missing = message.includes('executable was not found');
    return {
      installed: !missing, version: null, daemonRunning: false, healthy: false,
      overall: missing ? 'missing' : 'unavailable', platform: process.platform,
      message: missing ? 'Install Cua Driver or configure ETERX_CUA_DRIVER_CMD, then refresh desktop status.'
        : 'The desktop driver could not start. ' + message,
    };
  }
}

async function probeStatus(): Promise<CuaDriverStatus> {
  const daemon = await probeDaemonOnly();
  if (!daemon.daemonRunning) return daemon;
  try {
    const { value } = decodeCuaResponse(await runCua(['call', 'health_report', '{}'], 9000));
    if (typeof value?.overall === 'string') return summarizeHealth(value, true, daemon.version || '');
  } catch (error) {
    if (daemon.daemonRunning) return { ...daemon, message: (error as Error).message };
  }
  return daemon;
}

export async function getCuaDriverStatus(force = false): Promise<CuaDriverStatus> {
  if (force) invalidateCuaDaemon();
  if (statusCache && statusCache.expiresAt > Date.now()) return statusCache.value;
  if (statusPromise) return statusPromise;
  const pending: Promise<CuaDriverStatus> = probeStatus().then(value => {
    if (statusPromise === pending) {
      statusCache = { value, expiresAt: Date.now() + STATUS_TTL_MS };
      daemonCache = value.daemonRunning ? statusCache : null;
    }
    return value;
  }).finally(() => { if (statusPromise === pending) statusPromise = null; });
  statusPromise = pending;
  return pending;
}

export async function ensureCuaDriverDaemon(force = false): Promise<CuaDriverStatus> {
  if (daemonPromise) return daemonPromise;
  if (!force && daemonCache && daemonCache.expiresAt > Date.now()) return daemonCache.value;
  daemonPromise = (async () => {
    let current = await probeDaemonOnly();
    if (current.installed && current.overall === 'stopped') {
      const child = spawn(driverCommand(), ['serve'], { detached: true, stdio: 'ignore', windowsHide: true });
      await new Promise<void>((resolve, reject) => {
        child.once('error', () => reject(new Error('Could not start the Cua Driver background service.')));
        child.once('spawn', () => { child.unref(); resolve(); });
      });
      const deadline = Date.now() + 12_000;
      const version = current.version || '';
      do {
        await delay(300);
        current = await readDaemon(version, Math.max(100, Math.min(2000, deadline - Date.now())));
        if (child.exitCode && !current.daemonRunning) {
          current.message = 'The desktop service exited during startup (code ' + child.exitCode + '). Check the installation and OS permissions.';
          break;
        }
      } while (!current.daemonRunning && Date.now() < deadline);
    }
    invalidateCuaDaemon();
    daemonCache = { value: current, expiresAt: Date.now() + (current.daemonRunning ? 10_000 : 2000) };
    return current;
  })().finally(() => { daemonPromise = null; });
  return daemonPromise;
}

export { executeCuaScreenAction, captureCuaPreview, endCuaSession } from './cua-actions';

export function cuaDriverProvider(): string {
  return PROVIDER;
}
