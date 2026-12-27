import { createHash } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { rejectCrossOrigin } from '../../agent/_shared';
import { probeConnectedAntigravityUsage } from '../../../../lib/agent/antigravity/provider';
import { readNativeProviderSnapshot, refreshNativeUsageLimits } from '../../../../lib/agent/native-provider/accounts';
import { readCodexSubscriptionCatalog } from '../../../../lib/agent/codex-subscription-runtime';
import { readLocalCodexUsageLimits } from '../../../../lib/usage/codex-limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStoreHeaders = { 'Cache-Control': 'no-store' };

type ScopedLimitsProvider = 'codex' | 'antigravity' | 'claude-code';
type CodexLimitsResult = Awaited<ReturnType<typeof readLocalCodexUsageLimits>>;
type CodexCatalogResult = Awaited<ReturnType<typeof readCodexSubscriptionCatalog>>;
type AntigravityUsageResult = Awaited<ReturnType<typeof probeConnectedAntigravityUsage>>;
type NativeSnapshotResult = ReturnType<typeof readNativeProviderSnapshot>;
type LimitsPayload = {
  updatedAt: number;
  codex: (Partial<NonNullable<CodexLimitsResult>> & {
    subscriptionStatus?: NonNullable<CodexCatalogResult>['status'];
    catalogReady?: NonNullable<CodexCatalogResult>['catalogReady'];
    models?: NonNullable<CodexCatalogResult>['models'];
  }) | null;
  antigravity: Pick<NonNullable<AntigravityUsageResult>, 'activeAccountId' | 'version' | 'accounts' | 'models'> | null;
  native: NativeSnapshotResult['providers'] | null;
};
type LimitsCacheEntry = { payload: LimitsPayload; json: string; etag: string; freshUntil: number; staleUntil: number };

const LIMITS_FRESH_MS = 10_000;
const LIMITS_STALE_MS = 60_000;
const limitsGlobals = globalThis as typeof globalThis & {
  __eterxUsageLimitsCache?: Map<string, LimitsCacheEntry>;
  __eterxUsageLimitsInFlight?: Map<string, { generation: number; force: boolean; promise: Promise<LimitsCacheEntry> }>;
  __eterxUsageLimitsGeneration?: Map<string, number>;
};
const limitsCache = limitsGlobals.__eterxUsageLimitsCache ||= new Map<string, LimitsCacheEntry>();
const limitsInFlight = limitsGlobals.__eterxUsageLimitsInFlight ||= new Map();
const limitsGeneration = limitsGlobals.__eterxUsageLimitsGeneration ||= new Map();

function buildLimitsEntry(payload: LimitsPayload, now: number): LimitsCacheEntry {
  const json = JSON.stringify(payload);
  const etag = `W/"${createHash('sha256').update(json).digest('hex').slice(0, 20)}"`;
  return { payload, json, etag, freshUntil: now + LIMITS_FRESH_MS, staleUntil: now + LIMITS_STALE_MS };
}

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const bare = etag.replace(/^W\//, '');
  return header.split(',').some(tag => tag.trim().replace(/^W\//, '') === bare);
}

function limitsResponse(req: NextRequest, entry: LimitsCacheEntry, isGet: boolean) {
  const headers: Record<string, string> = isGet
    ? { 'Cache-Control': 'private, no-cache', ETag: entry.etag, 'Content-Type': 'application/json' }
    : { ...noStoreHeaders, ETag: entry.etag, 'Content-Type': 'application/json' };
  if (isGet && etagMatches(req.headers.get('if-none-match'), entry.etag)) {
    return new NextResponse(null, { status: 304, headers: { 'Cache-Control': 'private, no-cache', ETag: entry.etag } });
  }
  return new NextResponse(entry.json, { status: 200, headers });
}

function awaitWithRequestSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function loadLimits(provider: ScopedLimitsProvider | null, force: boolean): Promise<LimitsCacheEntry> {
  const key = provider ?? '*';
  const existing = limitsInFlight.get(key);
  if (existing && (!force || existing.force)) return existing.promise;

  const generation = (limitsGeneration.get(key) ?? 0) + 1;
  limitsGeneration.set(key, generation);
  const previous = limitsCache.get(key)?.payload ?? null;
  const controller = new AbortController();
  const promise = collectProviderLimits(force, controller.signal, provider, previous)
    .then(payload => {
      const now = Date.now();
      const entry = buildLimitsEntry(payload, now);
      // Generation fencing prevents an older non-force probe from overwriting a newer forced refresh.
      if ((limitsGeneration.get(key) ?? 0) === generation) {
        limitsCache.set(key, entry);
        if (provider && limitsCache.has('*')) {
          const all = limitsCache.get('*')!;
          const patched: LimitsPayload = {
            ...all.payload,
            updatedAt: Math.max(all.payload.updatedAt, payload.updatedAt),
            ...(provider === 'codex' && payload.codex ? { codex: payload.codex } : {}),
            ...(provider === 'antigravity' && payload.antigravity ? { antigravity: payload.antigravity } : {}),
            ...(provider === 'claude-code' && payload.native ? { native: payload.native } : {}),
          };
          limitsCache.set('*', buildLimitsEntry(patched, now));
        }
      }
      return entry;
    })
    .finally(() => {
      if (limitsInFlight.get(key)?.promise === promise) limitsInFlight.delete(key);
    });
  limitsInFlight.set(key, { generation, force, promise });
  return promise;
}

function parseProviderFilter(raw: string | null): ScopedLimitsProvider | null {
  if (raw === 'codex' || raw === 'antigravity' || raw === 'claude-code') return raw;
  return null;
}

async function collectProviderLimits(
  force: boolean,
  signal: AbortSignal,
  provider: ScopedLimitsProvider | null = null,
  previous: LimitsPayload | null = null,
): Promise<LimitsPayload> {
  const wantCodex = !provider || provider === 'codex';
  const wantAntigravity = !provider || provider === 'antigravity';
  const wantClaude = !provider || provider === 'claude-code';

  const [codex, codexCatalog, antigravity, native] = await Promise.all([
    wantCodex ? readLocalCodexUsageLimits({ force, signal }).catch(() => null) : Promise.resolve(null),
    wantCodex ? readCodexSubscriptionCatalog(signal).catch(() => null) : Promise.resolve(null),
    wantAntigravity ? probeConnectedAntigravityUsage(force, undefined, signal).catch(() => null) : Promise.resolve(null),
    wantClaude
      ? (force || provider === 'claude-code'
          ? refreshNativeUsageLimits(signal, { force })
          : Promise.resolve(readNativeProviderSnapshot())
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  const codexData = codex || codexCatalog
    ? {
        ...(codex ?? {}),
        ...(codexCatalog
          ? {
              subscriptionStatus: codexCatalog.status,
              catalogReady: codexCatalog.catalogReady,
              models: codexCatalog.models,
            }
          : {}),
      }
    : (wantCodex ? previous?.codex ?? null : null);

  const antigravityData = antigravity
    ? {
        activeAccountId: antigravity.activeAccountId,
        version: antigravity.version,
        accounts: antigravity.accounts,
        models: antigravity.models,
      }
    : (wantAntigravity ? previous?.antigravity ?? null : null);

  const nativeData = native?.providers ?? (wantClaude ? previous?.native ?? null : null);

  const timestamps: number[] = [];
  const codexChecked = (codex as { limits?: { checkedAt?: number } } | null)?.limits?.checkedAt;
  if (typeof codexChecked === 'number' && codexChecked > 0) timestamps.push(codexChecked);
  for (const account of antigravity?.accounts ?? []) {
    if (account.limits?.checkedAt) timestamps.push(account.limits.checkedAt);
  }
  const updatedAt = timestamps.length ? Math.max(...timestamps) : Date.now();

  return {
    updatedAt,
    codex: codexData,
    antigravity: antigravityData,
    native: nativeData,
  };
}

export async function GET(req: NextRequest) {
  const origin = rejectCrossOrigin(req);
  if (origin) return origin;
  const force = req.nextUrl.searchParams.get('force') === '1';
  const provider = parseProviderFilter(req.nextUrl.searchParams.get('provider'));
  if (!force) {
    const key = provider ?? '*';
    const cached = limitsCache.get(key);
    const now = Date.now();
    if (cached && now < cached.freshUntil) {
      return limitsResponse(req, cached, true);
    }
    if (cached && now < cached.staleUntil) {
      void loadLimits(provider, false).catch(() => {});
      return limitsResponse(req, cached, true);
    }
    const entry = await awaitWithRequestSignal(loadLimits(provider, false), req.signal);
    return limitsResponse(req, entry, true);
  }
  const entry = await awaitWithRequestSignal(loadLimits(provider, true), req.signal);
  return limitsResponse(req, entry, true);
}

export async function POST(req: NextRequest) {
  const origin = rejectCrossOrigin(req);
  if (origin) return origin;
  const provider = parseProviderFilter(req.nextUrl.searchParams.get('provider'));
  const entry = await awaitWithRequestSignal(loadLimits(provider, true), req.signal);
  return limitsResponse(req, entry, false);
}
