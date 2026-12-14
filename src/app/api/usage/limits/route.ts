import { type NextRequest, NextResponse } from 'next/server';
import { rejectCrossOrigin } from '../../agent/_shared';
import { probeConnectedAntigravityUsage } from '../../../../lib/agent/antigravity/provider';
import { readNativeProviderSnapshot, refreshNativeUsageLimits } from '../../../../lib/agent/native-provider/accounts';
import { readCodexSubscriptionCatalog } from '../../../../lib/agent/codex-subscription-runtime';
import { readLocalCodexUsageLimits } from '../../../../lib/usage/codex-limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };

async function collectProviderLimits(force: boolean, signal: AbortSignal) {
  const [codex, codexCatalog, antigravity, native] = await Promise.all([
    readLocalCodexUsageLimits({ force, signal }).catch(() => null),
    readCodexSubscriptionCatalog(signal).catch(() => null),
    probeConnectedAntigravityUsage(force, undefined, signal).catch(() => null),
    (force ? refreshNativeUsageLimits(signal) : Promise.resolve(readNativeProviderSnapshot())).catch(() => null),
  ]);

  return {
    updatedAt: Date.now(),
    codex: codex || codexCatalog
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
      : null,
    antigravity: antigravity
      ? {
          activeAccountId: antigravity.activeAccountId,
          version: antigravity.version,
          accounts: antigravity.accounts,
          models: antigravity.models,
        }
      : null,
    native: native?.providers ?? null,
  };
}

export async function GET(req: NextRequest) {
  const origin = rejectCrossOrigin(req);
  if (origin) return origin;
  const force = req.nextUrl.searchParams.get('force') === '1';
  const payload = await collectProviderLimits(force, req.signal);
  return NextResponse.json(payload, { headers });
}

export async function POST(req: NextRequest) {
  const origin = rejectCrossOrigin(req);
  if (origin) return origin;
  const payload = await collectProviderLimits(true, req.signal);
  return NextResponse.json(payload, { headers });
}
