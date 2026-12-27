import { createHash } from 'node:crypto';
import { requestJson } from './request-json';

// Share catalog reads only when the URL and credentials are identical. Never
// retain credentials themselves, failed responses, or unbounded cache entries.
type CatalogRead = {
  controller: AbortController;
  readers: number;
  request: ReturnType<typeof requestJson>;
};
const pending = new Map<string, CatalogRead>();
type CachedRead = { expires: number; response: Awaited<ReturnType<typeof requestJson>> };
const directories = new Map<string, CachedRead>();
const details = new Map<string, CachedRead>();

// A Live settings panel can close while another window or a chat is still
// using the same directory. Only the last reader can cancel the shared fetch.
async function joinCatalogRead(read: CatalogRead, signal?: AbortSignal | null) {
  read.readers++;
  let cancel: (() => void) | undefined;
  try {
    if (!signal) return await read.request;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    return await Promise.race([read.request, aborted]);
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel);
    if (--read.readers === 0 && signal?.aborted) read.controller.abort();
  }
}

export async function requestModelCatalog(input: string, init: RequestInit = {}, timeoutMs = 12_000, detailVersion?: string) {
  init.signal?.throwIfAborted();
  // Keep per-model schemas separate. A large list of templates must not
  // evict the directory, and a changed model digest must miss the cache.
  const cache = detailVersion === undefined ? directories : details;
  const key = createHash('sha256').update(JSON.stringify([
    input, init.method || 'GET', Array.from(new Headers(init.headers).entries()).sort(), init.body || '', init.redirect || 'follow', detailVersion,
  ])).digest('hex');
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return cached.response;
  cache.delete(key);
  const existing = pending.get(key);
  if (existing && !existing.controller.signal.aborted) return joinCatalogRead(existing, init.signal);
  const controller = new AbortController();
  const request = requestJson(input, { ...init, signal: controller.signal }, Math.min(timeoutMs, 12_000)).then(async response => {
    // Parse under the request lifetime, and don't cache malformed responses.
    const payload = await response.json().catch(error => {
      if (response.ok) throw error;
      return null;
    });
    const reusable = { ok: response.ok, status: response.status, json: async () => payload };
    if (response.ok && !controller.signal.aborted) {
      if (cache.size >= 128) cache.delete(cache.keys().next().value!);
      const ttl = detailVersion === undefined ? 20_000 : 10 * 60_000;
      cache.set(key, { expires: Date.now() + ttl, response: reusable });
    }
    return reusable;
  }).finally(() => {
    if (pending.get(key)?.controller === controller) pending.delete(key);
  });
  const read = { controller, readers: 0, request };
  pending.set(key, read);
  return joinCatalogRead(read, init.signal);
}
