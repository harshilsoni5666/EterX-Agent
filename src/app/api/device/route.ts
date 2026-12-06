import { NextRequest, NextResponse } from 'next/server';
import { rejectCrossOrigin } from '../agent/_shared';
import { resolveLocalDeviceIdentity } from '../../../lib/device-identity';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function guardLocalRequest(request: NextRequest) {
  const denied = rejectCrossOrigin(request);
  if (denied) return denied;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(request.nextUrl.hostname)) {
    return NextResponse.json(
      { error: 'Local device metadata is only available on localhost.' },
      { status: 403, headers: HEADERS },
    );
  }
  if (request.headers.get('sec-fetch-site') === 'cross-site') {
    return NextResponse.json(
      { error: 'Cross-site requests are not allowed.' },
      { status: 403, headers: HEADERS },
    );
  }
  return null;
}

export async function GET(request: NextRequest) {
  const denied = guardLocalRequest(request);
  if (denied) return denied;
  const identity = await resolveLocalDeviceIdentity();
  return NextResponse.json(identity, { headers: HEADERS });
}
