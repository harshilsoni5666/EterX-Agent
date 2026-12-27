/**
 * AgentContextCacheManager
 *
 * Optionally caches the static portion of the EterX system prompt (base
 * identity + rules + all tool declarations) on the Gemini server as reusable,
 * content-addressed variants. Prefer provider-managed reuse when it is working.
 *
 * Savings depend on the active prompt/tool surface and provider cache tier.
 *
 * Key behaviours:
 *  - Singleton via globalThis — survives Next.js hot reloads.
 *  - Keyed by credential fingerprint, model and exact system/tool content.
 *  - Short storage leases renewed only by active traffic.
 *  - Self-heals on NOT_FOUND: clears stale entry, recreates immediately.
 *  - ETERX_ENABLE_EXPLICIT_GEMINI_CACHE=1 requests immediate creation, 0 disables it.
 *  - ETERX_DISABLE_CONTEXT_CACHE=1 suppresses all EterX cache controls.
 */

import * as crypto from 'crypto';
import { canonicalizeToolDeclarations, normalizeProviderCacheUsage } from './provider-prompt-cache';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

interface CacheEntry {
  /** e.g. "cachedContents/abc123" */
  name: string;
  /** Non-reversible key fingerprint used for local ownership checks. */
  apiKeyId: string;
  modelName: string;
  /** Full static prompt and tool-declaration fingerprint. */
  contentHash: string;
  /** Unix ms when the cache should be considered expired on our side */
  expiresAt: number;
  lastUsedAt: number;
  renewAfter: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const CACHE_SAFETY_BUFFER_MS = 30_000;
const RENEW_BEFORE_MS = 2 * 60_000;
const MAX_CACHE_VARIANTS_PER_MODEL = 32;
const CACHE_RETRY_COOLDOWN_MS = 10 * 60 * 1000;

function geminiExpiry(started: number, ttlSeconds: number, cache?: { expireTime?: string }) {
  const requested = started + ttlSeconds * 1000;
  const reported = cache?.expireTime ? Date.parse(cache.expireTime) : NaN;
  return (Number.isFinite(reported) ? Math.min(requested, reported) : requested) - CACHE_SAFETY_BUFFER_MS;
}

// ─────────────────────────────────────────────────────────────────────────────
// Global singleton cache store
// ─────────────────────────────────────────────────────────────────────────────

const globalForAgentCache = globalThis as typeof globalThis & {
  __eterxAgentContextCaches?: Map<string, CacheEntry>;
  __eterxAgentContextCacheInflight?: Map<string, Promise<string | null>>;
  /** Temporary per-key/per-model backoff after a cache quota/permission error. */
  __eterxAgentCacheDisabledUntil?: Map<string, number>;
  __eterxGeminiPrefixUse?: Map<string, { at: number; consecutiveCold: number }>;
};

function getCacheStore(): Map<string, CacheEntry> {
  if (!globalForAgentCache.__eterxAgentContextCaches) {
    globalForAgentCache.__eterxAgentContextCaches = new Map();
  }
  return globalForAgentCache.__eterxAgentContextCaches;
}

function getCacheBackoffStore(): Map<string, number> {
  if (!globalForAgentCache.__eterxAgentCacheDisabledUntil) {
    globalForAgentCache.__eterxAgentCacheDisabledUntil = new Map();
  }
  return globalForAgentCache.__eterxAgentCacheDisabledUntil;
}

function getInflightStore(): Map<string, Promise<string | null>> {
  if (!globalForAgentCache.__eterxAgentContextCacheInflight) {
    globalForAgentCache.__eterxAgentContextCacheInflight = new Map();
  }
  return globalForAgentCache.__eterxAgentContextCacheInflight;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

export function isGeminiExplicitCacheSupported(modelName: string): boolean {
  const lower = (modelName || '').toLowerCase();
  // Gemini 4 only has implicit caching. Don't probe it with a billable create.
  return /^(?:models\/)?gemini[-_](?:2\.5|3)(?:[._-]|$)/.test(lower)
    && !/embedding|image|imagen|tts|speech|robotics|live|audio/.test(lower);
}

function cacheOwnerKey(apiKey: string, modelName: string): string {
  return `${apiKeyId(apiKey)}:${modelName}`;
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? String(value) : encoded;
  }
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${stableSerialize(item)}`)
    .join(',')}}`;
}

function normalizeGeminiCacheToolDeclarations(toolDeclarations: any[]): any[] {
  return canonicalizeToolDeclarations(toolDeclarations).map((declaration) => {
    if (!declaration || typeof declaration !== 'object') return declaration;
    const normalized = { ...declaration };
    // Cached-content accepts standard JSON Schema through the dedicated JSON
    // fields. Supplying lowercase JSON Schema as the proto `parameters` field
    // is what produced the repeated "Unknown name type" failures.
    if (declaration.parameters) {
      normalized.parametersJsonSchema = declaration.parameters;
      delete normalized.parameters;
    }
    if (declaration.response) {
      normalized.responseJsonSchema = declaration.response;
      delete normalized.response;
    }
    return normalized;
  });
}

export function isExplicitGeminiCacheEnabled(): boolean {
  return process.env.ETERX_ENABLE_EXPLICIT_GEMINI_CACHE !== '0'
    && process.env.ETERX_DISABLE_CONTEXT_CACHE !== '1';
}

export type GeminiPromptCache = {
  name: string | null;
  complete: (usage: unknown) => void;
  reject: () => void;
};

/**
 * Only a completed inference counts as a use. The first call can be cold,
 * so give implicit caching a second call before paying to store a prefix.
 * A positive implicit read can include the transcript as well as the system
 * block. Keep that route warm instead of replacing it with a shorter prefix.
 * Only fingerprints and counters survive the request.
 */
export async function prepareGeminiPromptCache(
  ai: any, apiKey: string, model: string, system: string, tools: any[],
): Promise<GeminiPromptCache | undefined> {
  if (!isExplicitGeminiCacheEnabled() || !isGeminiExplicitCacheSupported(model) || !apiKey) return;
  const declarations = normalizeGeminiCacheToolDeclarations(tools);
  const key = storeKey(apiKey, model, buildContentHash(system, declarations));
  const uses = globalForAgentCache.__eterxGeminiPrefixUse ??= new Map<string, { at: number; consecutiveCold: number }>();
  const recent = () => {
    const last = uses.get(key);
    return last && Date.now() - last.at < CACHE_RETRY_COOLDOWN_MS ? last.consecutiveCold : 0;
  };
  const active = getCacheStore().get(key);
  const shouldCreate = process.env.ETERX_ENABLE_EXPLICIT_GEMINI_CACHE === '1' || recent() >= 2;
  if (active && active.expiresAt <= Date.now()) getCacheStore().delete(key);
  const name = (active && active.expiresAt > Date.now()) || shouldCreate || getInflightStore().has(key)
    ? await acquireGeminiCache(ai, apiKey, model, system, declarations, key)
    : null;
  return {
    name,
    complete(usage) {
      if (name) {
        uses.delete(key);
        return;
      }
      const measured = normalizeProviderCacheUsage('gemini', usage);
      // Absent counters don't establish a miss in usage reporting. Repeated
      // work without a confirmed read can still benefit from a named cache.
      const consecutiveCold = measured.cachedTokens > 0 ? 0 : Math.min(2, recent() + 1);
      uses.delete(key);
      uses.set(key, { at: Date.now(), consecutiveCold });
      while (uses.size > 256) uses.delete(uses.keys().next().value!);
    },
    reject() {
      if (!name || getCacheStore().get(key)?.name !== name) return;
      getCacheStore().delete(key);
      getInflightStore().delete(key);
      getCacheBackoffStore().set(`${key}:content`, Date.now() + CACHE_RETRY_COOLDOWN_MS);
    },
  };
}

function buildContentHash(staticSystemInstruction: string, toolDeclarations: any[]): string {
  return crypto
    .createHash('sha256')
    .update(staticSystemInstruction)
    .update('\0')
    .update(stableSerialize(toolDeclarations))
    .digest('hex')
    .slice(0, 24);
}

function apiKeyId(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 24);
}

/** Returns a stable key prefix without retaining raw key material. */
function storeKeyPrefix(apiKey: string, modelName: string): string {
  return `${apiKeyId(apiKey)}:${modelName}`;
}

function storeKey(apiKey: string, modelName: string, contentHash: string): string {
  return `${storeKeyPrefix(apiKey, modelName)}:${contentHash}`;
}

/**
 * Returns the name of a valid Gemini cached-content object for this
 * (apiKey × modelName) pair, creating it on first call.
 *
 * Returns `null` if:
 *  - ETERX_ENABLE_EXPLICIT_GEMINI_CACHE=0
 *  - ETERX_DISABLE_CONTEXT_CACHE=1
 *  - Model doesn't support caching
 *  - Any error during creation (silent fallback to uncached)
 */
async function getOrCreateAgentCacheUnlocked(
  ai: any,              // GoogleGenAI instance
  apiKey: string,
  modelName: string,
  staticSystemInstruction: string,
  toolDeclarations: any[],
  ownsLookup: () => boolean,
): Promise<string | null> {
  if (!ownsLookup() || !isExplicitGeminiCacheEnabled()) return null;
  if (!isGeminiExplicitCacheSupported(modelName)) return null;
  // The desktop settings can change while this process is still running.
  // Use a single lifetime for the remote operation and its local expiry.
  const CACHE_TTL_S = process.env.ETERX_ENABLE_EXPLICIT_GEMINI_CACHE === '1' ? 3600 : 600;

  // Quota/permission failures are often temporary (tier upgrade, model change,
  // or provider-side recovery). Back off per model instead of disabling the
  // whole API key for the lifetime of the desktop process.
  const keyId = apiKeyId(apiKey);
  const ownerKey = cacheOwnerKey(apiKey, modelName);
  const store = getCacheStore();
  const hash = buildContentHash(staticSystemInstruction, toolDeclarations);
  const key = storeKey(apiKey, modelName, hash);

  // ── Check existing valid cache ──
  const existing = store.get(key);
  if (existing && Date.now() < existing.expiresAt) {
    existing.lastUsedAt = Date.now();
    // This lookup is single-flight. No timers retain a client or pay for
    // idle storage. An unsuccessful refresh can still use an unexpired name.
    if (Date.now() < existing.renewAfter || !ai.caches?.update) return existing.name;
    const started = Date.now();
    try {
      const updated = await ai.caches.update({ name: existing.name, config: { ttl: `${CACHE_TTL_S}s` } });
      existing.expiresAt = geminiExpiry(started, CACHE_TTL_S, updated);
      existing.renewAfter = existing.expiresAt - RENEW_BEFORE_MS;
    } catch (error: any) {
      if (/not[_ ]?found|404/i.test(String(error?.message || error))) existing.expiresAt = 0;
      else existing.renewAfter = Date.now() + 60_000;
    }
    if (!ownsLookup() || store.get(key) !== existing || !isExplicitGeminiCacheEnabled()) return null;
    if (Date.now() < existing.expiresAt) return existing.name;
  }

  // Failure to create one variant must not disable an already usable cache.
  // A too-small prefix only backs off that content, not larger prompts using
  // the same credential/model.
  const contentBackoffKey = `${key}:content`;
  const backoff = getCacheBackoffStore();
  for (const [backoffKey, until] of backoff) {
    if (until <= Date.now()) backoff.delete(backoffKey);
  }
  for (const backoffKey of [ownerKey, contentBackoffKey]) {
    const until = backoff.get(backoffKey) || 0;
    if (until > Date.now()) return null;
    if (until) backoff.delete(backoffKey);
  }

  // ── Invalidate stale entry ──
  if (existing) {
    store.delete(key);
    console.log(`[AgentCache] 🔄 Stale/changed cache invalidated for model ${modelName}`);
    // Local expiry includes a safety buffer. Another in-flight request can
    // still hold this name, so stop renewal and let its remote TTL expire.
  }

  // Automatic storage is bounded by active leases. Evicting a live name
  // locally cannot end its remote storage charge, and can cause paid churn.
  if (process.env.ETERX_ENABLE_EXPLICIT_GEMINI_CACHE !== '1') {
    const prefix = ownerKey + ':';
    let active = 0;
    for (const [id, entry] of store) {
      if (entry.expiresAt <= Date.now()) store.delete(id);
      else if (id.startsWith(prefix)) active++;
    }
    for (const id of getInflightStore().keys()) {
      if (id !== key && id.startsWith(prefix) && !store.has(id)) active++;
    }
    if (active >= MAX_CACHE_VARIANTS_PER_MODEL) return null;
  }

  // ── Create new cache ──
  try {
    console.log(`[AgentCache] 🔨 Creating context cache for model ${modelName} ...`);
    const started = Date.now();
    const cache = await ai.caches.create({
      model: modelName,
      config: {
        systemInstruction: staticSystemInstruction,
        tools: toolDeclarations.length > 0
          ? [{ functionDeclarations: toolDeclarations }]
          : [],
        ttl: `${CACHE_TTL_S}s`,
      },
    });

    // SDK may use `.name` or `.cachedContentId` depending on version
    const cacheName: string | undefined = cache?.name ?? cache?.cachedContentId;
    if (!cacheName) {
      throw new Error('Cache create() returned an object with no name/cachedContentId');
    }

    if (!ownsLookup() || !isExplicitGeminiCacheEnabled()) return null;
    const expiresAt = geminiExpiry(started, CACHE_TTL_S, cache);
    if (expiresAt <= Date.now()) return null;
    const entry: CacheEntry = {
      name: cacheName,
      apiKeyId: keyId,
      modelName,
      contentHash: hash,
      expiresAt,
      renewAfter: expiresAt - RENEW_BEFORE_MS,
      lastUsedAt: Date.now(),
    };

    for (const [id, variant] of store) {
      if (variant.expiresAt <= Date.now()) store.delete(id);
    }
    store.set(key, entry);

    const prefix = `${storeKeyPrefix(apiKey, modelName)}:`;
    const variants = [...store.entries()]
      .filter(([entryKey]) => entryKey.startsWith(prefix))
      .sort(([, left], [, right]) => (left.lastUsedAt || 0) - (right.lastUsedAt || 0));
    while (variants.length > MAX_CACHE_VARIANTS_PER_MODEL) {
      const [oldestKey] = variants.shift()!;
      if (oldestKey === key) continue;
      store.delete(oldestKey);
      // Another chat may already be using this remote name. Retire local
      // ownership/renewal but let the bounded remote TTL expire naturally.
    }

    const providerCachedTokens = Number(
      cache?.usageMetadata?.totalTokenCount ??
      cache?.usageMetadata?.totalTokens ??
      0,
    );
    const estimatedTokens = providerCachedTokens > 0
      ? providerCachedTokens
      : Math.round((staticSystemInstruction.length + stableSerialize(toolDeclarations).length) / 4);
    console.log(
      `[AgentCache] ✅ Created cache: ${cacheName}` +
      ` (${estimatedTokens.toLocaleString()} cached tokens${providerCachedTokens > 0 ? '' : ' estimated'}, TTL=${CACHE_TTL_S}s)`
    );

    return cacheName;
  } catch (err: any) {
    const msg = String(err?.message || err);
    // Detect free-tier / permission quota and temporarily back off so repeated
    // turns do not burn a cache-create request while the route is unavailable.
    const isQuotaOrPermError = [403, 429].includes(Number(err?.status ?? err?.code))
      || /RESOURCE_EXHAUSTED|quota exceeded|rate limit/i.test(msg) ||
      msg.includes('TotalCachedContentStorage') ||
      msg.includes('FreeTier') ||
      msg.includes('PERMISSION_DENIED') ||
      msg.includes('403');
    if (isQuotaOrPermError) {
      getCacheBackoffStore().set(ownerKey, Date.now() + CACHE_RETRY_COOLDOWN_MS);
      console.warn(
        `[AgentCache] ℹ️ Context caching unavailable for this API key ` +
        `(free-tier, quota, or permission). Falling back temporarily; EterX will retry.`
      );
    } else {
      const contentIneligible = /too (?:small|short)|minimum|min[_ ]?total[_ ]?token|not (?:supported|support)|unsupported/i.test(msg);
      getCacheBackoffStore().set(contentBackoffKey, Date.now() + (contentIneligible ? CACHE_RETRY_COOLDOWN_MS : 30_000));
      console.warn('[AgentCache] Cache creation failed. Continuing with implicit caching.');
    }
    return null;
  }
}

export async function getOrCreateAgentCache(
  ai: any,
  apiKey: string,
  modelName: string,
  staticSystemInstruction: string,
  toolDeclarations: any[]
): Promise<string | null> {
  if (!isExplicitGeminiCacheEnabled() || !isGeminiExplicitCacheSupported(modelName)) return null;
  const cacheToolDeclarations = normalizeGeminiCacheToolDeclarations(toolDeclarations);
  const inflightKey = storeKey(
    apiKey,
    modelName,
    buildContentHash(staticSystemInstruction, cacheToolDeclarations),
  );
  return acquireGeminiCache(ai, apiKey, modelName, staticSystemInstruction, cacheToolDeclarations, inflightKey);
}

async function acquireGeminiCache(
  ai: any, apiKey: string, modelName: string, staticSystemInstruction: string,
  cacheToolDeclarations: any[], inflightKey: string,
): Promise<string | null> {
  const inflight = getInflightStore();
  const pending = inflight.get(inflightKey);
  if (pending) return pending;

  const creation: Promise<string | null> = Promise.resolve().then(() => getOrCreateAgentCacheUnlocked(
    ai,
    apiKey,
    modelName,
    staticSystemInstruction,
    cacheToolDeclarations,
    () => inflight.get(inflightKey) === creation,
  ));
  inflight.set(inflightKey, creation);
  try {
    return await creation;
  } finally {
    if (inflight.get(inflightKey) === creation) inflight.delete(inflightKey);
  }
}

/**
 * Call this when a request errors with NOT_FOUND referring to a cachedContent.
 * Invalidate that exact cache and join any replacement already in progress.
 *
 * Returns the new cache name, or null if rebuild also fails.
 */
export async function handleAgentCacheNotFound(
  ai: any,
  apiKey: string,
  modelName: string,
  staticSystemInstruction: string,
  toolDeclarations: any[],
  rejectedCacheName: string,
): Promise<string | null> {
  const cacheToolDeclarations = normalizeGeminiCacheToolDeclarations(toolDeclarations);
  const store = getCacheStore();
  const key = storeKey(
    apiKey,
    modelName,
    buildContentHash(staticSystemInstruction, cacheToolDeclarations),
  );
  const existing = store.get(key);
  if (existing?.name === rejectedCacheName) {
    store.delete(key);
    // A concurrent lookup may still be resolving with this removed name.
    getInflightStore().delete(key);
    console.log(`[AgentCache] 🔄 Cache NOT_FOUND — rebuilding for model ${modelName} ...`);
  }
  return getOrCreateAgentCache(ai, apiKey, modelName, staticSystemInstruction, toolDeclarations);
}

/**
 * Invalidates all cache entries associated with a given API key.
 * Call after key rotation so the next request builds a fresh cache for the new key.
 */
export function invalidateAgentCacheForKey(apiKey: string): void {
  const store = getCacheStore();
  const keyId = apiKeyId(apiKey);
  for (const key of getInflightStore().keys()) {
    if (key.startsWith(`${keyId}:`)) getInflightStore().delete(key);
  }
  for (const [k, entry] of store.entries()) {
    if (entry.apiKeyId === keyId) {
      store.delete(k);
    }
  }
  for (const key of getCacheBackoffStore().keys()) {
    if (key.startsWith(`${keyId}:`)) getCacheBackoffStore().delete(key);
  }
  for (const key of globalForAgentCache.__eterxGeminiPrefixUse?.keys() ?? []) {
    if (key.startsWith(`${keyId}:`)) globalForAgentCache.__eterxGeminiPrefixUse?.delete(key);
  }
}
