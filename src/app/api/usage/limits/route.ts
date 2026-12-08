import { type NextRequest, NextResponse } from 'next/server';
import { rejectCrossOrigin } from '../../agent/_shared';
import { antigravityAction, probeConnectedAntigravityUsage } from '../../../../lib/agent/antigravity/provider';
import { refreshNativeUsageLimits } from '../../../../lib/agent/native-provider/accounts';
import { readLocalCodexUsageLimits } from '../../../../lib/usage/codex-limits';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };

async function collectProviderLimits(force: boolean, signal: AbortSignal) {
  const [codex, antigravity, native] = await Promise.all([
    readLocalCodexUsageLimits({ force, signal }).catch(() => null),
    (force
      ? probeConnectedAntigravityUsage(true, undefined, signal)
      : antigravityAction({ action: 'state' }, signal)
    ).catch(() => null),
    (force ? refreshNativeUsageLimits(signal) : Promise.resolve(null)).catch(() => null),
  ]);

  return {
    updatedAt: Date.now(),
    codex,
    antigravity: antigravity
      ? {
          activeAccountId: antigravity.activeAccountId,
          version: antigravity.version,
          accounts: antigravity.accounts,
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
