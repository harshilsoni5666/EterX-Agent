import { createHash } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { rejectCrossOrigin } from '../agent/_shared';
import { getChatStoreFileRevision, openChatHistory } from '../../../lib/chat-store';
import { getUsageLedgerRevision, usageBuckets } from '../../../lib/usage/ledger';
import { currentRates, currentRatesVersion, refreshRates } from '../../../lib/usage/pricing-store';
import type { UsageReport } from '../../../lib/usage/summary';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStoreHeaders = { 'Cache-Control': 'no-store' };
const REPORT_CACHE_TTL_MS = 10_000;
const REPORT_CACHE_MAX_ENTRIES = 16;
type ReportCacheEntry = { report: UsageReport; json: string; etag: string; expiresAt: number };
const usageRouteGlobals = globalThis as typeof globalThis & {
  __eterxUsageReportCache?: Map<string, ReportCacheEntry>;
  __eterxUsageReportInFlight?: Map<string, Promise<ReportCacheEntry>>;
};
const usageReportCache = usageRouteGlobals.__eterxUsageReportCache ||= new Map();
const usageReportInFlight = usageRouteGlobals.__eterxUsageReportInFlight ||= new Map();

function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const bare = etag.replace(/^W\//, '');
  return header.split(',').some(tag => tag.trim().replace(/^W\//, '') === bare);
}

function respondReport(req: NextRequest, entry: ReportCacheEntry) {
  if (etagMatches(req.headers.get('if-none-match'), entry.etag)) {
    return new NextResponse(null, { status: 304, headers: { 'Cache-Control': 'private, no-cache', ETag: entry.etag } });
  }
  return new NextResponse(entry.json, {
    status: 200,
    headers: { 'Cache-Control': 'private, no-cache', ETag: entry.etag, 'Content-Type': 'application/json' },
  });
}

export async function GET(req: NextRequest) {
  const origin = rejectCrossOrigin(req);
  if (origin) return origin;
  const end = Date.now();
  const earliest = end - 92 * 86_400_000;
  const requested = Number(req.nextUrl.searchParams.get('start'));
  const start = requested > 0 ? Math.min(end, Math.max(earliest, requested)) : earliest;
  const zone = req.nextUrl.searchParams.get('tz') || 'UTC';
  let timeZone: string;
  try { timeZone = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone; }
  catch { return NextResponse.json({ error: 'Invalid time zone.' }, { status: 400, headers: noStoreHeaders }); }
  try {
    void refreshRates();
    const fileRev = await getChatStoreFileRevision();
    const cacheKey = `${fileRev.signature}|${getUsageLedgerRevision()}|${Math.floor(start / 60_000)}|${timeZone}|${currentRatesVersion()}`;
    const cached = usageReportCache.get(cacheKey);
    if (cached && end < cached.expiresAt) {
      return respondReport(req, cached);
    }
    let inflight = usageReportInFlight.get(cacheKey);
    if (!inflight) {
      inflight = (async (): Promise<ReportCacheEntry> => {
        const saved = await openChatHistory(undefined, { summary: true }).catch(() => null);
        const computedAt = Date.now();
        let usage: ReturnType<typeof usageBuckets>;
        try {
          usage = usageBuckets(start, computedAt, timeZone, saved?.chats ?? []);
        } finally {
          saved?.close();
        }
        const report: UsageReport = {
          ...usage,
          asOf: currentRates().asOf,
          updatedAt: computedAt,
          timeZone,
          savedUsageAvailable: Boolean(saved),
        };
        const json = JSON.stringify(report);
        const etag = `W/"${createHash('sha256').update(cacheKey).digest('hex').slice(0, 20)}"`;
        const entry: ReportCacheEntry = { report, json, etag, expiresAt: computedAt + REPORT_CACHE_TTL_MS };
        if (usageReportCache.size >= REPORT_CACHE_MAX_ENTRIES) {
          const oldest = usageReportCache.keys().next().value;
          if (oldest !== undefined) usageReportCache.delete(oldest);
        }
        usageReportCache.set(cacheKey, entry);
        return entry;
      })().finally(() => {
        if (usageReportInFlight.get(cacheKey) === inflight) usageReportInFlight.delete(cacheKey);
      });
      usageReportInFlight.set(cacheKey, inflight);
    }
    return respondReport(req, await inflight);
  } catch {
    return NextResponse.json({ error: 'Usage records could not be read.' }, { status: 503, headers: noStoreHeaders });
  }
}
