import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { NativeProviderSetupError, type NativeProfile } from './types';

const win = process.platform === 'win32';
const executableName = (name: string) => name + (win ? '.exe' : '');
export type ProviderCliName = 'grok' | 'claude' | 'antigravity';
type ProviderCli = { path: string; version: string };
const names: Record<ProviderCliName, string[]> = {
  grok: ['grok'], claude: ['claude'], antigravity: ['agy', 'antigravity'],
};
const brand: Record<ProviderCliName, RegExp> = {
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

function providerCliPaths(name: ProviderCliName, configured: string, extraDirectories: string[] = []) {
  const windowsClaude = win && name === 'claude';
  if (configured) {
    const file = cleanCliPath(configured);
    return [file, ...(windowsClaude && /[\\/]claude\.(?:cmd|bat|ps1)$/i.test(file)
      ? windowsClaudeExecutables(path.dirname(file)) : [])];
  }

  const home = homedir();
  const { APPDATA, LOCALAPPDATA, GROK_HOME, NPM_CONFIG_PREFIX } = process.env;
  const directories = [
    ...String(process.env.PATH || '').split(path.delimiter),
    ...extraDirectories,
    path.join(home, '.local', 'bin'), path.join(home, '.' + name, 'bin'),
    ...(name === 'grok' && GROK_HOME ? [path.join(GROK_HOME, 'bin')] : []),
    ...(name === 'claude' && NPM_CONFIG_PREFIX ? [win ? NPM_CONFIG_PREFIX : path.join(NPM_CONFIG_PREFIX, 'bin')] : []),
    ...(windowsClaude && APPDATA ? [path.join(APPDATA, 'npm')] : []),
    ...(win && LOCALAPPDATA ? [path.join(LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links')] : []),
    ...(!win ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'] : []),
  ];
  return directories.map(cleanCliPath).filter(isLocalPath).flatMap(directory => [
    ...names[name].map(command => path.join(directory, executableName(command))),
    ...(windowsClaude ? windowsClaudeExecutables(directory) : []),
  ]);
}

const executeFile = promisify(execFile);

async function windowsPathUpdates(signal: AbortSignal) {
  const root = process.env.SystemRoot;
  if (!win || !root || !isLocalPath(root)) return [];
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
  return values.flatMap(value => value.split(path.delimiter).map(directory =>
    directory.replace(/%([^%]+)%/g, (token, key: string) => process.env[key] ?? token)));
}

export function requireProviderCli(name: 'grok' | 'claude', configured?: string) {
  const file = providerCliPaths(name, configured ?? '').find(isLocalCliExecutable);
  if (!file) throw new NativeProviderSetupError('Find or install the provider’s official CLI in Settings → Subscription.');
  return file;
}

// A new account must not pick up an API key, account token, bridge credential,
// or alternate model host from the environment that started EterX.
export function providerCliEnvironment(): NodeJS.ProcessEnv {
  const allowed = /^(?:path|home|userprofile|appdata|localappdata|systemroot|windir|comspec|pathext|temp|tmp|tmpdir|lang|lc_\w+|username|user|shell|xdg_(?:runtime|config|data|cache)_home|xdg_runtime_dir|display|wayland_display|dbus_session_bus_address|https?_proxy|all_proxy|no_proxy|node_extra_ca_certs|ssl_cert_(?:file|dir)|claude_code_git_bash_path)$/i;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key))),
    NODE_ENV: process.env.NODE_ENV,
  };
}

export function providerEnvironment(name: 'grok' | 'claude', profile: NativeProfile): NodeJS.ProcessEnv {
  const env = providerCliEnvironment();
  if (name === 'grok') return { ...env, GROK_HOME: profile.directory, NO_COLOR: '1' };
  const configDir = profile.claudeConfigDir === undefined ? profile.directory : profile.claudeConfigDir;
  return { ...env, ...(configDir && { CLAUDE_CONFIG_DIR: configDir }), DISABLE_AUTOUPDATER: '1', NO_COLOR: '1' };
}

export async function runProviderCli(
  command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; signal: AbortSignal; onOutput?: (output: string) => void },
) {
  options.signal.throwIfAborted();
  return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, signal: options.signal,
      shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let tail = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const observe = (chunk: string) => {
      if (!options.onOutput) return;
      tail = (tail + chunk).slice(-8192);
      options.onOutput(tail.replace(ANSI, ''));
    };
    child.stdout.on('data', chunk => {
      stdout = (stdout + chunk).slice(-1024 * 1024);
      observe(chunk);
    });
    child.stderr.on('data', observe);
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: stdout.replace(ANSI, '') }));
  });
}

async function probeProviderCli(name: ProviderCliName, command: string, signal: AbortSignal): Promise<ProviderCli | null> {
  const env = { ...providerCliEnvironment(), NO_COLOR: '1', DISABLE_AUTOUPDATER: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  const probeTimeoutMs = name === 'antigravity' ? 45_000 : 8000;
  const run = (args: string[], onOutput?: (output: string) => void) => runProviderCli(command, args, {
    cwd: homedir(), env, onOutput, signal: AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]),
  });
  try {
    const { code, stdout } = await run(['--version']);
    const version = stdout.trim().match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)*/)?.[0];
    if (code !== 0 || !version || (!brand[name].test(stdout) && !CLI_VERSION.test(stdout.trim()))) return null;
    if (name === 'antigravity') {
      // Antigravity writes ACP help to stderr on some releases.
      let help = '';
      const result = await run(['acp', '--help'], output => { help = output; });
      if (result.code !== 0 || !['--login', '--gemini-dir', '--app-data-dir'].every(flag => help.includes(flag))) return null;
    }
    return { path: command, version };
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
