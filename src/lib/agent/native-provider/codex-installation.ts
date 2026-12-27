import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { AntigravityDownloadProgress } from '../../antigravity-contract';
import { downloadCliRelease, readCliMetadata, type CliRelease } from '../cli-download';
import { findProviderCli } from './cli';
import { installVerifiedCliBinary, supportsNativeCliDownload } from './installation';
import { NativeProviderSetupError } from './types';

const win = process.platform === 'win32';
const tar = win ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  : existsSync('/usr/bin/tar') ? '/usr/bin/tar' : '/bin/tar';
const extension = win ? '.exe' : '';
export const canInstallCodex = supportsNativeCliDownload && existsSync(tar);
export const managedCodexPath = (root: string) => path.join(root, 'runtime', 'bin', 'codex' + extension);

const registry = 'https://registry.npmjs.org/@openai%2fcodex/';
export async function readCodexRelease(signal: AbortSignal): Promise<CliRelease> {
  const latest = JSON.parse(await readCliMetadata(registry + 'latest', signal));
  const version = latest.version;
  const platform = process.platform + '-' + process.arch;
  const tag = version + '-' + platform;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) ||
      latest.optionalDependencies?.['@openai/codex-' + platform] !== 'npm:@openai/codex@' + tag) {
    throw new NativeProviderSetupError('OpenAI has no compatible Codex package for this platform.');
  }
  const pkg = JSON.parse(await readCliMetadata(registry + tag, signal));
  const url = 'https://registry.npmjs.org/@openai/codex/-/codex-' + tag + '.tgz';
  const digest = /^sha512-([a-zA-Z0-9+/]{86}==)$/.exec(pkg.dist?.integrity ?? '')?.[1];
  if (pkg.name !== '@openai/codex' || pkg.version !== tag || pkg.dist?.tarball !== url || !digest) {
    throw new NativeProviderSetupError('The Codex package metadata could not be verified.');
  }
  return { version, url, checksum: { algorithm: 'sha512', hex: Buffer.from(digest, 'base64').toString('hex') } };
}

// Read two explicitly named files to stdout. No archive filenames or links
// become filesystem destinations, and no npm lifecycle scripts are executed.
async function extract(archive: string, bin: string, name: string, signal: AbortSignal) {
  const cpu = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const os = win ? 'pc-windows-msvc' : process.platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl';
  const entry = 'package/vendor/' + cpu + '-' + os + '/bin/' + name + extension;
  const target = path.join(bin, name + extension);
  const child = spawn(tar, ['-xOzf', archive, entry], { shell: false, windowsHide: true, signal });
  child.stdin.end();
  child.stderr.resume();
  const exit = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new NativeProviderSetupError('Could not unpack ' + name + '.')));
  });
  try {
    await Promise.all([exit, pipeline(child.stdout, createWriteStream(target, { flags: 'wx', mode: 0o700 }), { signal })]);
    if (!win) await chmod(target, 0o555);
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

export async function installCodex(root: string, release: CliRelease, signal: AbortSignal,
  progress: (value: AntigravityDownloadProgress) => void) {
  const target = path.dirname(managedCodexPath(root));
  const runtime = path.dirname(target);
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(path.join(runtime, '.download-'));
  const archive = path.join(staging, 'download.tgz');
  const bin = path.join(staging, 'bin');
  let bytes = 0;
  try {
    await downloadCliRelease(release, archive, signal, { onProgress(value) {
      bytes = value.downloadedBytes;
      progress({ phase: 'downloading', ...value });
    } });
    const done = { downloadedBytes: bytes, totalBytes: bytes, percent: 100 };
    progress({ ...done, phase: 'extracting' });
    await mkdir(bin, { mode: 0o700 });
    await extract(archive, bin, 'codex', signal);
    await extract(archive, bin, 'codex-code-mode-host', signal);
    await unlink(archive);
    progress({ ...done, phase: 'verifying' });
    const cli = await findProviderCli('codex', path.join(bin, 'codex' + extension), signal);
    if (cli?.version !== release.version) throw new NativeProviderSetupError('The downloaded Codex CLI failed app-server verification.');
    signal.throwIfAborted();
    // Switch the executable and its matching host together. Never overwrite
    // a system install or the user's manually configured executable.
    await installVerifiedCliBinary('codex', target, bin, signal);
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
