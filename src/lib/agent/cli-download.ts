import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAX_CLI_BYTES = 512 * 1024 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;

export type CliRelease = {
  version: string;
  url: string;
  size?: number;
  checksum?: { algorithm: 'sha256' | 'sha512'; hex: string };
};

export async function readCliMetadata(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, redirect: 'error', cache: 'no-store' });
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

export async function downloadCliRelease(release: CliRelease, file: string, signal: AbortSignal) {
  const response = await fetch(release.url, { signal, redirect: 'error', cache: 'no-store' });
  if (!response.ok || !response.body) throw new Error('The CLI download is unavailable.');
  const headerSize = Number(response.headers.get('content-length')) || undefined;
  const expectedSize = release.size ?? headerSize;
  if (expectedSize !== undefined && (expectedSize <= 0 || expectedSize > MAX_CLI_BYTES)) {
    await response.body.cancel();
    throw new Error('The provider returned an invalid CLI download size.');
  }
  const hash = release.checksum ? createHash(release.checksum.algorithm) : undefined;
  let bytes = 0;
  await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > (expectedSize ?? MAX_CLI_BYTES)) return callback(new Error('The CLI download exceeded its expected size.'));
      hash?.update(chunk);
      callback(null, chunk);
    },
  }), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
  if (bytes === 0 || (expectedSize !== undefined && bytes !== expectedSize)) {
    throw new Error('The CLI download did not complete.');
  }
  if (hash && hash.digest('hex') !== release.checksum?.hex.toLowerCase()) {
    throw new Error('The CLI download did not match the provider’s checksum.');
  }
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
