import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getEterxDataDir } from '../agent/storage-paths';
import { findExecutable } from '../agent/tools/core/shell_resolver';

const { createHostEnvironment } = require('../../../electron/host-environment') as {
  createHostEnvironment: (base?: NodeJS.ProcessEnv, overrides?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};
const windows = process.platform === 'win32';
export const HUB_VERSION = '0.26.1';
const directory = () => path.join(getEterxDataDir(), 'devices', 'expo-device-hub', HUB_VERSION);
const entry = (root = directory()) => path.join(root, 'node_modules', 'expo-device-hub', 'dist', 'server', 'cli.mjs');
export const hubInstalled = () => existsSync(entry());

export function deviceEnvironment() {
  const env = createHostEnvironment();
  const fallback = windows ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Android', 'Sdk')
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Android', 'sdk') : path.join(os.homedir(), 'Android', 'Sdk');
  const sdk = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, fallback].find((p): p is string => !!p && path.isAbsolute(p) && existsSync(p));
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  if (sdk) {
    env.ANDROID_HOME = sdk;
    env[pathKey] = [path.join(sdk, 'platform-tools'), path.join(sdk, 'emulator'), path.join(sdk, 'cmdline-tools', 'latest', 'bin'), env[pathKey]].join(path.delimiter);
  }
  const adb = findExecutable([windows ? 'adb.exe' : 'adb'], env);
  const emulator = findExecutable([windows ? 'emulator.exe' : 'emulator'], env);
  const xcrun = process.platform === 'darwin' ? findExecutable(['xcrun'], env) : null;
  const ffmpeg = findExecutable([env.SERVE_EMU_FFMPEG || '', windows ? 'ffmpeg.exe' : 'ffmpeg'], env);
  return { env, adb, emulator, xcrun, ffmpeg };
}

export function runHost(file: string | null, args: string[], env: NodeJS.ProcessEnv, options: {
  input?: string; timeout?: number; cwd?: string; signal?: AbortSignal;
} = {}): Promise<string> {
  if (!file) throw new Error('Required SDK tool unavailable. Check Android Studio or Xcode and refresh devices.');
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      env, cwd: options.cwd || os.homedir(), windowsHide: true, shell: false, encoding: 'utf8',
      timeout: options.timeout ?? 15_000, signal: options.signal, maxBuffer: 2 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        // Never include argv, package-manager diagnostics or a pairing code in a trace.
        const detail = options.input ? 'Pairing failed. Check the pairing address and request a fresh code.'
          : error.killed ? 'Device command timed out.' : stderr.trim().slice(0, 260) || 'Device command failed.';
        reject(new Error(detail));
      } else resolve(stdout.trim());
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(options.input);
  });
}

async function installHub() {
  if (hubInstalled()) return;
  const root = directory();
  const parent = path.dirname(root);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(path.join(parent, '.install-'));
  try {
    const env = createHostEnvironment();
    const npm = findExecutable([windows ? 'npm.cmd' : 'npm'], env);
    if (!npm) throw new Error('Install Node.js with npm, restart EterX, then try setup again.');
    const npmCli = windows ? path.join(path.dirname(npm), 'node_modules', 'npm', 'bin', 'npm-cli.js') : npm;
    if (!existsSync(npmCli)) throw new Error('The npm CLI could not be found beside npm.cmd.');
    // A fixed, versioned package only. Never run project scripts or install into a user's project.
    const install = ['install', '--prefix', stage, '--no-audit', '--no-fund', '--ignore-scripts', '--no-save', 'expo-device-hub@' + HUB_VERSION];
    try {
      await runHost(windows ? process.execPath : npmCli, windows ? [npmCli, ...install] : install,
        { ...env, ELECTRON_RUN_AS_NODE: '1' }, { cwd: stage, timeout: 180_000 });
    } catch {
      throw new Error('Could not install Expo Device Hub. Check npm registry access, disk space and the Node.js installation, then retry.');
    }
    if (!existsSync(entry(stage))) throw new Error('Device Hub installation did not finish.');
    try { await rename(stage, root); } catch (error) { if (!hubInstalled()) throw error; }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function loopbackPort() {
  return new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => address && typeof address !== 'string' ? resolve(address.port) : reject(new Error('No free device port.')));
    });
  });
}

// Adapted from T3 Code's windowsEmulator.raw.mjs (see THIRD_PARTY_NOTICES.md).
// A detached Windows emulator otherwise loses its console handles during headless boot.
const preload = [
  'import cp from "node:child_process"; import {syncBuiltinESMExports} from "node:module";',
  'import {basename} from "node:path";',
  'if (process.platform === "win32") { const original = cp.spawn; cp.spawn = function(file,...args) {',
  'if (basename(file).toLowerCase() === "emulator.exe") { const i = Array.isArray(args[0]) ? 1 : 0;',
  'args[i] = {...args[i], detached:false, windowsHide:true}; } return original(file,...args); }; syncBuiltinESMExports(); }',
  'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));',
].join('\n');

export type Hub = { origin: string; token: string };
const shared = globalThis as typeof globalThis & {
  __mobileHub?: { installing?: Promise<void>; starting?: Promise<Hub>; child?: ChildProcess; idle?: NodeJS.Timeout; generation?: number };
};
const runtime = shared.__mobileHub ??= {} as NonNullable<typeof shared.__mobileHub>;
export function setupHub() {
  return runtime.installing ??= installHub().finally(() => { runtime.installing = undefined; });
}
export function keepHubAlive() {
  if (runtime.idle) {
    runtime.idle.refresh();
    return;
  }
  runtime.idle = setTimeout(() => void stopHub(), 120_000);
  runtime.idle.unref();
}
export async function stopHub(): Promise<void> {
  clearTimeout(runtime.idle);
  runtime.idle = undefined;
  runtime.generation = (runtime.generation ?? 0) + 1;
  runtime.starting = undefined;
  const child = runtime.child;
  runtime.child = undefined;
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  // Close the ownership pipe first. Escalate only on this exact child,
  // never a process looked up by name or a previously recorded PID.
  await new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(force);
      child.removeListener('exit', finish);
      resolve();
    };
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* Already gone. */ }
      }
      finish();
    }, 1000);
    force.unref();
    child.once('exit', finish);
    child.stdin?.end();
  });
}
async function launch(generation: number): Promise<Hub> {
  if (!hubInstalled()) throw new Error('Run Device setup first.');
  const port = await loopbackPort();
  if (generation !== (runtime.generation ?? 0)) throw new Error('Device Hub startup cancelled.');
  const { env } = deviceEnvironment();
  if ((windows || process.platform === 'darwin') && !env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS) {
    env.EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS = '-gpu host';
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--import', 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64'), entry(),
      '--host', '127.0.0.1', '--port', String(port), '--require-token', '--hide-sidebar', '--hide-boot-device',
      ...(process.platform === 'darwin' ? [] : ['--platform', 'android']),
    ], { cwd: directory(), windowsHide: true, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'pipe' });
    runtime.child = child;
    const timeout = setTimeout(() => {
      if (runtime.child === child) void stopHub();
      reject(new Error('Device Hub did not start in 30 seconds. Retry setup.'));
    }, 30_000);
    let pending = '';
    child.stdin.on('error', () => {});
    child.stderr.resume();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      pending = (pending + chunk).slice(-4096);
      const token = /\btoken=([\w.~_-]+)(?=[\s\x1b])/.exec(pending)?.[1];
      if (!token || runtime.child !== child) return;
      clearTimeout(timeout);
      child.stdout.removeAllListeners('data');
      child.stdout.resume();
      resolve({ origin: 'http://127.0.0.1:' + port, token });
    });
    const stopped = () => {
      clearTimeout(timeout);
      if (runtime.child === child) { runtime.child = undefined; runtime.starting = undefined; }
      reject(new Error('Device Hub stopped before it was ready. Check Node.js and the SDK installation.'));
    };
    child.once('exit', stopped);
    child.once('error', stopped);
  });
}

export function getHub(): Promise<Hub> {
  keepHubAlive();
  if (runtime.starting) return runtime.starting;
  const pending: Promise<Hub> = launch(runtime.generation ?? 0).catch(error => {
    if (runtime.starting === pending) runtime.starting = undefined;
    throw error;
  });
  runtime.starting = pending;
  return pending;
}

export async function hubRequest(hub: Hub, route: string, options: {
  body?: object; signal?: AbortSignal; timeout?: number;
} = {}) {
  const timeout = options.timeout === 0 ? undefined : AbortSignal.timeout(options.timeout ?? 18_000);
  const response = await fetch(hub.origin + route, {
    cache: 'no-store', redirect: 'error', method: options.body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + hub.token, origin: hub.origin, 'content-type': 'application/json' },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: options.signal && timeout ? AbortSignal.any([timeout, options.signal]) : options.signal ?? timeout,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Device Hub returned HTTP ' + response.status + '. Check that the device is unlocked and online.');
  }
  return response;
}

export function hubSocket(hub: Hub, route: string) {
  const Socket = require('ws') as new (url: string, options: object) => WebSocket;
  const socket = new Socket(hub.origin.replace(/^http:/, 'ws:') + route, {
    headers: { authorization: 'Bearer ' + hub.token, origin: hub.origin },
    handshakeTimeout: 12_000, maxPayload: 12 * 1024 * 1024, perMessageDeflate: false,
  });
  socket.binaryType = 'arraybuffer';
  socket.onerror = () => socket.close();
  return socket;
}
