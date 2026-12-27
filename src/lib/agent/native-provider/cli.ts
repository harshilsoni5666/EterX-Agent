import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, openSync, readSync, closeSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getEterxDataDir } from '../storage-paths';
import { NativeProviderSetupError, type NativeProfile } from './types';

const win = process.platform === 'win32';
const executableName = (name: string) => name + (win ? '.exe' : '');
export type ProviderCliName = 'grok' | 'claude' | 'antigravity' | 'codex';
type ProviderCli = { path: string; version: string };
type CachedProbeEntry = {
  fingerprint: string;
  result: ProviderCli | null;
  checkedAt: number;
  launcher: boolean;
};
const PROBE_CACHE_FILE = 'cli-local-probe-v1.json';
const LAUNCHER_CACHE_TTL_MS = 5 * 60_000;
const FAILURE_CACHE_TTL_MS = 60_000;
const WINDOWS_PATH_CACHE_TTL_MS = 60_000;
const probeGlobals = globalThis as typeof globalThis & {
  __eterxCliProbeCache?: Map<string, CachedProbeEntry>;
  __eterxCliProbeLoaded?: boolean;
  __eterxCliProbeInFlight?: Map<string, Promise<ProviderCli | null>>;
  __eterxCliProbeSaveTimer?: ReturnType<typeof setTimeout>;
  __eterxWindowsPathCache?: { at: number; dirs: string[] };
};
const getProbeCache = () => probeGlobals.__eterxCliProbeCache ??= new Map();
const getProbeInFlight = () => probeGlobals.__eterxCliProbeInFlight ??= new Map();
const probeCachePath = () => path.join(getEterxDataDir(), 'caches', PROBE_CACHE_FILE);

async function ensureProbeCacheLoaded() {
  if (probeGlobals.__eterxCliProbeLoaded) return;
  probeGlobals.__eterxCliProbeLoaded = true;
  try {
    const raw = await readFile(probeCachePath(), 'utf8');
    const parsed = JSON.parse(raw) as { version?: number; entries?: Record<string, CachedProbeEntry> };
    if (parsed?.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') return;
    const cache = getProbeCache();
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (entry && typeof entry.fingerprint === 'string' && typeof entry.checkedAt === 'number' && !cache.has(key)) {
        cache.set(key, entry);
      }
    }
  } catch { /* No cache yet or unreadable; rebuild lazily. */ }
}

function scheduleProbeCacheSave() {
  if (probeGlobals.__eterxCliProbeSaveTimer) return;
  probeGlobals.__eterxCliProbeSaveTimer = setTimeout(() => {
    probeGlobals.__eterxCliProbeSaveTimer = undefined;
    const target = probeCachePath();
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    const entries = Object.fromEntries([...getProbeCache().entries()].slice(-128));
    void mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
      .then(() => writeFile(tmp, JSON.stringify({ version: 1, entries }), 'utf8'))
      .then(() => rename(tmp, target))
      .catch(() => rm(tmp, { force: true }).catch(() => undefined));
  }, 150);
  probeGlobals.__eterxCliProbeSaveTimer.unref?.();
}

function isLauncherLike(file: string): boolean {
  const lower = file.toLowerCase();
  if (/(?:volta-shim|[\\/]mise[\\/]|aqua-proxy|\.bunx|\.shim)/.test(lower)) return true;
  if (win && path.extname(lower) !== '.exe') return true;
  try {
    const fd = openSync(file, 'r');
    try {
      const buf = Buffer.alloc(2);
      const bytes = readSync(fd, buf, 0, 2, 0);
      return bytes === 2 && buf[0] === 0x23 && buf[1] === 0x21; // #!
    } finally { closeSync(fd); }
  } catch { return true; }
}

function binaryFingerprint(name: ProviderCliName, file: string, env: NodeJS.ProcessEnv): { key: string; fingerprint: string; launcher: boolean } | null {
  try {
    const real = realpathSync(file);
    const info = statSync(real);
    if (!info.isFile()) return null;
    const envHash = createHash('sha256')
      .update(String(env.SSL_CERT_FILE ?? ''))
      .update('\0')
      .update(String(env.SSL_CERT_DIR ?? ''))
      .update('\0')
      .update(String(env.NIX_SSL_CERT_FILE ?? ''))
      .digest('hex')
      .slice(0, 12);
    const launcher = isLauncherLike(real);
    const key = `${name}:${win ? real.toLowerCase() : real}`;
    const fingerprint = `${real}:${info.size}:${Math.trunc(info.mtimeMs)}:${info.ino}:${envHash}`;
    return { key, fingerprint, launcher };
  } catch { return null; }
}

const names: Record<ProviderCliName, string[]> = {
  codex: ['codex'],
  grok: ['grok'], claude: ['claude'], antigravity: ['agy', 'antigravity'],
};
const brand: Record<ProviderCliName, RegExp> = {
  codex: /\bcodex(?:-cli)?\b/i,
  grok: /\bgrok\b/i, claude: /\bclaude(?: code)?\b/i, antigravity: /\b(?:agy|antigravity)\b/i,
};
export const CLI_VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)*$/;
export const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;

function windowsClaudeExecutables(directory: string) {
  const scope = path.join(directory, 'node_modules', '@anthropic-ai');
  const nativePackage = 'claude-code-win32-' + process.arch;
  return [
    path.join(scope, 'claude-code', 'bin', 'claude.exe'),
    path.join(scope, nativePackage, 'claude.exe'),
    path.join(scope, 'claude-code', 'node_modules', '@anthropic-ai', nativePackage, 'claude.exe'),
    ...(path.basename(directory).toLowerCase() === 'links'
      ? [path.join(directory, '..', 'Packages', 'Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe', 'claude.exe')]
      : []),
  ];
}

export function cleanCliPath(file: string) {
  return file.trim().replace(/^"(.+)"$/, '$1');
}

function isLocalPath(file: string) {
  return path.isAbsolute(file) && (!win || /^[a-z]:[\\/]/i.test(file));
}

export function isLocalCliExecutable(file: string) {
  if (!isLocalPath(file) || (win && path.extname(file).toLowerCase() !== '.exe')) return false;
  try {
    accessSync(file, win ? constants.R_OK : constants.X_OK);
    return statSync(file).isFile();
  } catch { return false; }
}

// npm's Windows shim isn't an executable. Resolve its native dependency without
// passing user-supplied paths through cmd.exe or PowerShell.
function windowsCodexExecutables(directory: string) {
  const scope = path.join(directory, 'node_modules', '@openai');
  const target = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc';
  const pkg = 'codex-win32-' + process.arch;
  return [
    path.join(scope, pkg),
    path.join(scope, 'codex', 'node_modules', '@openai', pkg),
    path.join(scope, 'codex'),
  ].flatMap(root => ['bin', 'codex'].map(bin => path.join(root, 'vendor', target, bin, 'codex.exe')));
}

function providerCliPaths(name: ProviderCliName, configured: string, extraDirectories: string[] = []) {
  const windowsClaude = win && name === 'claude';
  const windowsCodex = win && name === 'codex';
  if (configured) {
    const file = cleanCliPath(configured);
    if (windowsCodex && /[\\/]codex\.(?:cmd|bat|ps1)$/i.test(file)) return windowsCodexExecutables(path.dirname(file));
    return [file, ...(windowsClaude && /[\\/]claude\.(?:cmd|bat|ps1)$/i.test(file)
      ? windowsClaudeExecutables(path.dirname(file)) : [])];
  }

  const home = homedir();
  const { APPDATA, LOCALAPPDATA, GROK_HOME, NPM_CONFIG_PREFIX } = process.env;
  const directories = [
    ...String(process.env.PATH || '').split(path.delimiter),
    ...extraDirectories,
    path.join(home, '.local', 'bin'), path.join(home, '.' + name, 'bin'),
    ...(name === 'claude' ? [path.join(home, '.claude', 'local')] : []),
    ...(name === 'grok' && GROK_HOME ? [path.join(GROK_HOME, 'bin')] : []),
    ...((name === 'claude' || name === 'codex') && NPM_CONFIG_PREFIX ? [win ? NPM_CONFIG_PREFIX : path.join(NPM_CONFIG_PREFIX, 'bin')] : []),
    ...((windowsClaude || windowsCodex) && APPDATA ? [path.join(APPDATA, 'npm')] : []),
    ...(windowsCodex && LOCALAPPDATA ? [path.join(LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin')] : []),
    ...(name === 'codex' && process.platform === 'darwin' ? ['/Applications/Codex.app/Contents/Resources'] : []),
    ...(win && LOCALAPPDATA ? [path.join(LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links')] : []),
    ...(!win ? [
      '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.cargo', 'bin'),
      ...(process.platform === 'linux' ? ['/snap/bin', '/run/current-system/sw/bin'] : []),
    ] : []),
  ];
  return directories.map(cleanCliPath).filter(isLocalPath).flatMap(directory => [
    ...names[name].map(command => path.join(directory, executableName(command))),
    ...(windowsClaude ? windowsClaudeExecutables(directory) : []),
    ...(windowsCodex ? windowsCodexExecutables(directory) : []),
  ]);
}

const executeFile = promisify(execFile);

async function windowsPathUpdates(signal: AbortSignal) {
  const root = process.env.SystemRoot;
  if (!win || !root || !isLocalPath(root)) return [];
  const cached = probeGlobals.__eterxWindowsPathCache;
  if (cached && Date.now() - cached.at < WINDOWS_PATH_CACHE_TTL_MS) return cached.dirs;
  // Explorer and an already running desktop app may still have the PATH from before an install.
  const values = await Promise.all([
    'HKCU\\Environment',
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  ].map(async key => {
    try {
      const { stdout } = await executeFile(path.join(root, 'System32', 'reg.exe'), ['query', key, '/v', 'Path'], {
        signal, windowsHide: true, timeout: 2000, maxBuffer: 65536,
      });
      return stdout.match(/^\s*Path[ \t]+REG_(?:EXPAND_)?SZ[ \t]+(.*)$/im)?.[1] ?? '';
    } catch { return ''; }
  }));
  signal.throwIfAborted();
  const dirs = values.flatMap(value => value.split(path.delimiter).map(directory =>
    directory.replace(/%([^%]+)%/g, (token, key: string) => process.env[key] ?? token)));
  probeGlobals.__eterxWindowsPathCache = { at: Date.now(), dirs };
  return dirs;
}

export function requireProviderCli(name: 'grok' | 'claude', configured?: string) {
  const file = providerCliPaths(name, configured ?? '').find(isLocalCliExecutable);
  if (!file) throw new NativeProviderSetupError('Find or install the provider’s official CLI in Settings → Subscription.');
  return file;
}

// A new account must not pick up an API key, account token, bridge credential,
// or alternate model host from the environment that started EterX.
export function providerCliEnvironment(): NodeJS.ProcessEnv {
  const allowed = /^(?:path|home|homedrive|homepath|userprofile|appdata|localappdata|programdata|systemroot|windir|comspec|pathext|temp|tmp|tmpdir|lang|language|logname|lc_\w+|username|user|shell|xdg_(?:runtime|config|data|cache)_home|xdg_runtime_dir|display|wayland_display|dbus_session_bus_address|https?_proxy|all_proxy|no_proxy|node_extra_ca_certs|ssl_cert_(?:file|dir)|curl_ca_bundle|nix_ssl_cert_file|claude_code_git_bash_path)$/i;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key))),
    ...(process.env.NODE_ENV ? { NODE_ENV: process.env.NODE_ENV } : {}),
  } as NodeJS.ProcessEnv;
}

export function providerEnvironment(name: 'grok' | 'claude', profile: NativeProfile): NodeJS.ProcessEnv {
  const env = providerCliEnvironment();
  if (name === 'grok') return { ...env, GROK_HOME: profile.directory, NO_COLOR: '1' };
  const configDir = profile.claudeConfigDir === undefined ? profile.directory : profile.claudeConfigDir;
  return { ...env, ...(configDir && { CLAUDE_CONFIG_DIR: configDir }), DISABLE_AUTOUPDATER: '1', NO_COLOR: '1' };
}

export function forceKillCliTree(child: ReturnType<typeof spawn>) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (win && child.pid) {
    const root = process.env.SystemRoot || process.env.windir;
    const taskkill = root ? path.join(root, 'System32', 'taskkill.exe') : 'taskkill.exe';
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3_000 }, error => {
      if (error) { try { child.kill(); } catch { /* ignore */ } }
    });
    return;
  }
  try {
    if (!win && child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

export async function runProviderCli(
  command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; signal: AbortSignal; onOutput?: (output: string) => void },
) {
  options.signal.throwIfAborted();
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd, env: options.env, shell: false, windowsHide: true,
      detached: !win, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let tail = '';
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      options.signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      if (win) {
        forceKillCliTree(child);
      } else {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        killTimer = setTimeout(() => forceKillCliTree(child), 1_000);
        killTimer.unref?.();
      }
      settled = true;
      cleanup();
      reject(options.signal.reason instanceof Error ? options.signal.reason : new Error('Aborted'));
    };
    options.signal.addEventListener('abort', onAbort, { once: true });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const observe = (chunk: string) => {
      if (!options.onOutput) return;
      tail = (tail + chunk).slice(-8192);
      options.onOutput(tail.replace(ANSI, ''));
    };
    child.stdout?.on('data', chunk => {
      if (stdout.length < 1024 * 1024) stdout = (stdout + chunk).slice(0, 1024 * 1024);
      observe(chunk);
    });
    child.stderr?.on('data', chunk => {
      if (stderr.length < 256 * 1024) stderr = (stderr + chunk).slice(0, 256 * 1024);
      observe(chunk);
    });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code, stdout: stdout.replace(ANSI, ''), stderr: stderr.replace(ANSI, '') });
    });
  });
}

async function probeProviderCliUncached(name: ProviderCliName, command: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<ProviderCli | null> {
  const probeTimeoutMs = name === 'antigravity' ? 45_000 : 20_000;
  const run = (args: string[], onOutput?: (output: string) => void) => runProviderCli(command, args, {
    cwd: homedir(), env, onOutput, signal: AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]),
  });
  let combined = '';
  const { code, stdout } = await run(['--version'], output => { combined = output; });
  const versionPattern = /\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)*)\b/;
  const versionOutput = versionPattern.test(stdout) ? stdout : combined;
  const version = versionOutput.trim().match(versionPattern)?.[1];
  if (code !== 0 || !version || (!brand[name].test(versionOutput) && !CLI_VERSION.test(versionOutput.trim()))) return null;
  if (name === 'codex') {
    if (!brand.codex.test(versionOutput)) return null;
    const help = await run(['app-server', '--help']);
    if (help.code !== 0 || !/app-server\b/i.test(help.stdout + help.stderr)) return null;
  }
  if (name === 'antigravity') {
    // Antigravity writes ACP help to stderr on some releases.
    let help = '';
    const result = await run(['acp', '--help'], output => { help = output; });
    if (result.code !== 0 || !['--login', '--gemini-dir', '--app-data-dir'].every(flag => help.includes(flag))) return null;
  }
  return { path: command, version };
}

async function probeProviderCli(name: ProviderCliName, command: string, signal: AbortSignal): Promise<ProviderCli | null> {
  await ensureProbeCacheLoaded();
  const env = { ...providerCliEnvironment(), NO_COLOR: '1', DISABLE_AUTOUPDATER: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true', MISE_OFFLINE: '1' };
  const identity = binaryFingerprint(name, command, env);
  if (identity) {
    const cached = getProbeCache().get(identity.key);
    if (cached && cached.fingerprint === identity.fingerprint) {
      const age = Date.now() - cached.checkedAt;
      if (cached.result && (!cached.launcher || age < LAUNCHER_CACHE_TTL_MS)) return cached.result;
      if (!cached.result && age < FAILURE_CACHE_TTL_MS) return null;
    }
    const inFlightKey = `${identity.key}:${identity.fingerprint}`;
    const existing = getProbeInFlight().get(inFlightKey);
    if (existing) return existing;
    // Detach the shared probe from any single caller's signal so caller A aborting cannot poison caller B.
    const probeTimeoutMs = name === 'antigravity' ? 95_000 : 45_000;
    const promise = probeProviderCliUncached(name, command, env, AbortSignal.timeout(probeTimeoutMs))
      .then(result => {
        getProbeCache().set(identity.key, {
          fingerprint: identity.fingerprint, result, checkedAt: Date.now(), launcher: identity.launcher,
        });
        scheduleProbeCacheSave();
        return result;
      })
      .catch(() => {
        getProbeCache().set(identity.key, {
          fingerprint: identity.fingerprint, result: null, checkedAt: Date.now(), launcher: identity.launcher,
        });
        scheduleProbeCacheSave();
        return null;
      })
      .finally(() => {
        if (getProbeInFlight().get(inFlightKey) === promise) getProbeInFlight().delete(inFlightKey);
      });
    getProbeInFlight().set(inFlightKey, promise);
    if (signal.aborted) { signal.throwIfAborted(); }
    return new Promise<ProviderCli | null>((resolve, reject) => {
      const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        result => { signal.removeEventListener('abort', onAbort); resolve(result); },
        error => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }
  try {
    return await probeProviderCliUncached(name, command, env, signal);
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

export async function findProviderCli(name: ProviderCliName, configured: string, signal: AbortSignal) {
  const seen = new Set<string>();
  async function search(candidates: string[]) {
    for (const candidate of candidates) {
      signal.throwIfAborted();
      const command = path.normalize(candidate);
      const key = win ? command.toLowerCase() : command;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!isLocalCliExecutable(command)) continue;
      const result = await probeProviderCli(name, command, signal);
      if (result) return result;
    }
    return null;
  }
  const result = await search(providerCliPaths(name, configured));
  if (result || configured || !win) return result;
  return search(providerCliPaths(name, '', await windowsPathUpdates(signal)));
}
