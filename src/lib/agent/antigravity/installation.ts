import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { downloadCliRelease, isNewerCliVersion, readCliMetadata, type CliRelease } from '../cli-download';
import { findProviderCli } from '../native-provider/cli';

const MANIFEST_ROOT = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const RELEASE_ROOT = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/';

export const antigravityBinaryName = process.platform === 'win32' ? 'agy.exe' : 'antigravity';
const platform = process.platform === 'win32' ? 'windows' : process.platform;
const cpu = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : null;
export const supportsAntigravity = Boolean(cpu && ['windows', 'darwin', 'linux'].includes(platform));

const musl = platform === 'linux' && existsSync(`/lib/libc.musl-${cpu === 'arm64' ? 'aarch64' : 'x86_64'}.so.1`);
const suffix = musl ? '_musl' : '';

export async function readAntigravityCliRelease(signal: AbortSignal): Promise<CliRelease> {
  if (!supportsAntigravity) throw new Error('Antigravity is unavailable on this desktop platform.');
  const target = `${platform}_${cpu === 'x64' ? 'amd64' : 'arm64'}${suffix}`;
  const release = JSON.parse(await readCliMetadata(`${MANIFEST_ROOT}/${target}.json`, signal));
  if (typeof release?.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(release.version) ||
      typeof release?.url !== 'string' || typeof release?.sha512 !== 'string' || !/^[a-f\d]{128}$/i.test(release.sha512)) {
    throw new Error('Google returned an invalid Antigravity release manifest.');
  }
  const prefix = `${RELEASE_ROOT}${release.version}-`;
  const folder = `${platform}-${cpu === 'arm64' ? 'arm' : 'x64'}${musl ? '-musl' : ''}`;
  const os = platform === 'darwin' ? 'mac' : platform;
  const extension = platform === 'windows' ? 'exe' : 'tar.gz';
  const artifact = `${folder}/cli_${os}_${cpu}${suffix}.${extension}`;
  const tail = release.url.startsWith(prefix) ? release.url.slice(prefix.length) : '';
  if (!/^\d+\//.test(tail) || tail.replace(/^\d+\//, '') !== artifact) {
    throw new Error('The Antigravity release did not point to Google’s download server.');
  }

  return { version: release.version, url: release.url, checksum: { algorithm: 'sha512', hex: release.sha512 } };
}

async function extractExecutable(archive: string, target: string, signal: AbortSignal) {
  // Read just the named regular executable into an EterX-owned file. No archive
  // paths, permissions or links are installed on the host filesystem.
  const command = existsSync('/usr/bin/tar') ? '/usr/bin/tar' : '/bin/tar';
  const tar = spawn(command, ['-xOzf', archive, antigravityBinaryName], { signal, windowsHide: true });
  tar.stdin.end();
  tar.stderr.resume();
  const exit = new Promise<void>((resolve, reject) => {
    tar.once('error', reject);
    tar.once('close', code => code === 0 ? resolve() : reject(new Error('Could not extract the Antigravity executable.')));
  });
  try {
    await Promise.all([exit, pipeline(tar.stdout, createWriteStream(target, { flags: 'wx', mode: 0o700 }), { signal })]);
  } finally {
    if (tar.exitCode === null) tar.kill();
  }
}

const RETRYABLE_RENAME_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM']);
const RENAME_BACKOFF_MS = [150, 300, 500, 800];

export async function renameAntigravityBinaryWithRetry(from: string, to: string, signal: AbortSignal) {
  const existing = await lstat(to).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new Error('Refusing to overwrite a symlinked Antigravity binary path.');
  }
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String((error as NodeJS.ErrnoException).code) : '';
      const delay = RENAME_BACKOFF_MS[attempt];
      if (!RETRYABLE_RENAME_ERRORS.has(code) || delay === undefined) throw error;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, delay);
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason instanceof Error ? signal.reason : new Error('CANCELLED_BY_USER'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

export async function installAntigravity(
  binDir: string,
  release: CliRelease,
  signal: AbortSignal,
  options?: { verify?: (executable: string, signal: AbortSignal) => Promise<{ version: string } | null> },
) {
  if (isNewerCliVersion('1.5.1', release.version)) {
    throw new Error(`Published Antigravity CLI version ${release.version} is older than required 1.5.1.`);
  }
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(path.join(binDir, '.download-'));
  const download = path.join(staging, 'download');
  const executable = path.join(staging, antigravityBinaryName);
  try {
    await downloadCliRelease(release, download, signal);
    if (process.platform === 'win32') await rename(download, executable);
    else {
      await extractExecutable(download, executable, signal);
      await chmod(executable, 0o555);
    }
    signal.throwIfAborted();
    const verify = options?.verify ?? ((exe: string, probeSignal: AbortSignal) => findProviderCli('antigravity', exe, probeSignal));
    const verified = await verify(executable, signal);
    if (!verified) {
      throw new Error('The downloaded Antigravity runtime failed verification.');
    }
    if (verified.version !== release.version) {
      throw new Error(`Downloaded Antigravity runtime version (${verified.version}) did not match expected ${release.version}.`);
    }
    await renameAntigravityBinaryWithRetry(executable, path.join(binDir, antigravityBinaryName), signal);
  } finally {
    await Promise.allSettled([unlink(download), unlink(executable)]);
    await rmdir(staging).catch(() => undefined);
  }
}
