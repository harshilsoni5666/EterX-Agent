import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAX_CLI_BYTES = 512 * 1024 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;
const PROGRESS_INTERVAL_MS = 150;
const DISK_HEADROOM_BYTES = 64 * 1024 * 1024;

export type CliRelease = {
  version: string;
  url: string;
  size?: number;
  checksum?: { algorithm: 'sha256' | 'sha512'; hex: string };
};

export type CliDownloadProgress = {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
};

export type DownloadCliOptions = {
  onProgress?: (progress: CliDownloadProgress) => void;
  allowedRedirectHosts?: readonly string[];
};

function isAllowedRedirectTarget(target: URL, originHost: string, allowedHosts: readonly string[]): boolean {
  if (target.protocol !== 'https:' || target.username || target.password) return false;
  const host = target.hostname.toLowerCase();
  if (host === originHost.toLowerCase()) return true;
  return allowedHosts.some(pattern => {
    const normalized = pattern.toLowerCase();
    return normalized.startsWith('.') ? host.endsWith(normalized) : host === normalized;
  });
}

async function fetchCliResponse(url: string, signal: AbortSignal, allowedRedirectHosts: readonly string[] = []): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop++) {
    const parsed = URL.parse(current);
    if (!parsed || parsed.protocol !== 'https:') throw new Error('The CLI download URL is invalid.');
    const response = await fetch(current, { signal, redirect: 'manual', cache: 'no-store' });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || hop >= MAX_REDIRECTS) throw new Error('The CLI download redirected too many times.');
      const next = URL.parse(location, current);
      if (!next || !isAllowedRedirectTarget(next, parsed.hostname, allowedRedirectHosts)) {
        throw new Error('The CLI download redirected to an untrusted host.');
      }
      current = next.href;
      continue;
    }
    return response;
  }
}

export async function readCliMetadata(url: string, signal: AbortSignal, allowedRedirectHosts: readonly string[] = []) {
  const response = await fetchCliResponse(url, signal, allowedRedirectHosts);
  if (!response.ok || !response.body) throw new Error('The provider release information is unavailable.');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])) {
    bytes += chunk.length;
    if (bytes > MAX_METADATA_BYTES) throw new Error('The provider returned too much release information.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function assertSufficientDiskSpace(targetFile: string, expectedBytes: number) {
  const stats = await statfs(path.dirname(targetFile)).catch(() => null);
  if (!stats) return;
  const available = Number(stats.bavail) * Number(stats.bsize);
  if (!Number.isFinite(available)) return;
  if (available < expectedBytes * 1.2 + DISK_HEADROOM_BYTES) {
    throw new Error('Not enough free disk space to download and install the CLI update.');
  }
}

export async function downloadCliRelease(
  release: CliRelease,
  file: string,
  signal: AbortSignal,
  options?: DownloadCliOptions,
) {
  const response = await fetchCliResponse(release.url, signal, options?.allowedRedirectHosts);
  if (!response.ok || !response.body) throw new Error('The CLI download is unavailable.');
  const headerSize = Number(response.headers.get('content-length')) || undefined;
  const expectedSize = release.size ?? headerSize;
  if (expectedSize !== undefined && (expectedSize <= 0 || expectedSize > MAX_CLI_BYTES)) {
    await response.body.cancel();
    throw new Error('The provider returned an invalid CLI download size.');
  }
  if (expectedSize !== undefined) {
    await assertSufficientDiskSpace(file, expectedSize);
  }
  const hash = release.checksum ? createHash(release.checksum.algorithm) : undefined;
  const totalBytes = expectedSize ?? null;
  let bytes = 0;
  let lastProgressAt = 0;
  const emitProgress = (force = false) => {
    if (!options?.onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
    lastProgressAt = now;
    const percent = totalBytes ? Math.min(100, Math.round((bytes / totalBytes) * 100)) : null;
    options.onProgress({ downloadedBytes: bytes, totalBytes, percent });
  };
  emitProgress(true);
  await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > (expectedSize ?? MAX_CLI_BYTES)) return callback(new Error('The CLI download exceeded its expected size.'));
      hash?.update(chunk);
      emitProgress();
      callback(null, chunk);
    },
  }), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
  if (bytes === 0 || (expectedSize !== undefined && bytes !== expectedSize)) {
    throw new Error('The CLI download did not complete.');
  }
  if (hash && hash.digest('hex') !== release.checksum?.hex.toLowerCase()) {
    throw new Error('The CLI download did not match the provider’s checksum.');
  }
  options?.onProgress?.({ downloadedBytes: bytes, totalBytes: expectedSize ?? bytes, percent: 100 });
}

export function isNewerCliVersion(latest: string, current: string) {
  const stable = /^(\d+)\.(\d+)\.(\d+)$/;
  const available = latest.match(stable);
  const installed = current.match(/^(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/);
  if (!available || !installed) return false;
  for (const index of [1, 2, 3]) {
    const difference = Number(available[index]) - Number(installed[index]);
    if (difference) return difference > 0;
  }
  return Boolean(installed[4]);
}

export function availableCliUpdate(installed: string | null, latest?: string) {
  return installed && latest && isNewerCliVersion(latest, installed) ? latest : null;
}
