import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { NATIVE_PROVIDER_INFO, type NativeCliProvider } from '../../native-provider-contract';
import { downloadCliRelease, readCliMetadata, type CliRelease } from '../cli-download';
import { findProviderCli } from './cli';
import { NativeProviderSetupError } from './types';

// The same public release feeds used by the vendors' CLI installers.
const CLAUDE_RELEASES = 'https://downloads.claude.ai/claude-code-releases';
const GROK_RELEASES = 'https://storage.googleapis.com/grok-build-public-artifacts/cli';
const platform = process.platform;
const arch = process.arch;
const musl = platform === 'linux' && existsSync('/lib/libc.musl-' + (arch === 'arm64' ? 'aarch64' : 'x86_64') + '.so.1');
export const supportsNativeCliDownload = ['win32', 'darwin', 'linux'].includes(platform) && ['x64', 'arm64'].includes(arch);
export const nativeCliNames = { 'grok-build': 'grok', 'claude-code': 'claude' } as const;
const extension = platform === 'win32' ? '.exe' : '';

export function managedNativeCli(provider: NativeCliProvider, providerDirectory: string) {
  return path.join(providerDirectory, 'runtime', nativeCliNames[provider] + extension);
}

export async function readNativeCliRelease(provider: NativeCliProvider, signal: AbortSignal): Promise<CliRelease> {
  if (!supportsNativeCliDownload) throw new NativeProviderSetupError('The CLI download is unavailable on this platform.');
  const base = provider === 'grok-build' ? GROK_RELEASES : CLAUDE_RELEASES;
  const version = (await readCliMetadata(base + '/stable', signal)).trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('The provider returned an invalid stable CLI version.');

  if (provider === 'grok-build') {
    const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform;
    const cpu = arch === 'arm64' ? 'aarch64' : 'x86_64';
    return { version, url: base + '/grok-' + version + '-' + os + '-' + cpu + extension };
  }

  const target = platform + '-' + arch + (musl ? '-musl' : '');
  const manifest = JSON.parse(await readCliMetadata(base + '/' + version + '/manifest.json', signal));
  const artifact = manifest?.platforms?.[target];
  if (manifest?.version !== version || typeof artifact?.checksum !== 'string' || !/^[a-f\d]{64}$/i.test(artifact.checksum) ||
    !Number.isSafeInteger(artifact.size) || artifact.size <= 0) {
    throw new Error('Anthropic did not provide a verified Claude Code download for this platform.');
  }
  return {
    version,
    url: base + '/' + version + '/' + target + '/claude' + extension,
    size: artifact.size,
    checksum: { algorithm: 'sha256', hex: artifact.checksum },
  };
}

export async function installNativeCli(provider: NativeCliProvider, target: string, release: CliRelease, signal: AbortSignal) {
  const directory = path.dirname(target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(path.join(directory, '.download-'));
  const executable = path.join(staging, path.basename(target));
  try {
    await downloadCliRelease(release, executable, signal);
    if (platform !== 'win32') await chmod(executable, 0o700);
    const cli = await findProviderCli(nativeCliNames[provider], executable, signal);
    if (cli?.version !== release.version) {
      throw new NativeProviderSetupError('The downloaded ' + NATIVE_PROVIDER_INFO[provider].name + ' CLI did not start. Try downloading it again.');
    }
    signal.throwIfAborted();
    await rename(executable, target);
  } finally {
    await unlink(executable).catch(() => undefined);
    await rmdir(staging).catch(() => undefined);
  }
}
