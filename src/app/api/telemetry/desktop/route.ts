import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isTrustedDesktopSubscriptionRequest } from '../../../../lib/agent/codex-subscription-runtime';
import { CHANNEL_PLATFORMS, DAY_MS, DELIVERY_DAYS, THEME_PREFERENCES } from '../../../../lib/telemetry/protocol';
import { recordTelemetry } from '../../../../lib/telemetry/runtime';

export const runtime = 'nodejs';

const identity = { id: z.uuid(), at: z.number().int().positive() };
const payload = z.array(z.discriminatedUnion('kind', [
  z.object({ ...identity, kind: z.literal('theme'), preference: z.enum(THEME_PREFERENCES) }),
  z.object({ ...identity, kind: z.literal('terminal-started') }),
  z.object({
    ...identity, kind: z.literal('terminal-finished'), status: z.enum(['completed', 'failed', 'closed']),
    durationMs: z.number().int().min(0).max(10_000_000_000),
  }),
  z.object({ ...identity, kind: z.literal('channel-message'), platform: z.enum(CHANNEL_PLATFORMS) }),
])).min(1).max(64);

export async function POST(req: NextRequest) {
  if (!isTrustedDesktopSubscriptionRequest(req)) return NextResponse.json({ error: 'Unavailable.' }, { status: 404 });
  const parsed = payload.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid telemetry batch.' }, { status: 400 });

  const now = Date.now();
  for (const event of parsed.data) {
    if (event.at < now - DELIVERY_DAYS * DAY_MS) continue;
    const options = { key: event.id, at: Math.min(event.at, now) };
    let saved: boolean;
    switch (event.kind) {
      case 'theme':
        saved = recordTelemetry('app.theme.observed', { themePreference: event.preference, clientType: 'desktop' }, options);
        break;
      case 'channel-message':
        saved = recordTelemetry('channel.message.accepted', { channelPlatform: event.platform, clientType: 'gateway', surface: 'gateway' }, {
          ...options, dimensions: { origin: 'gateway' },
        });
        break;
      case 'terminal-started':
        saved = recordTelemetry('terminal.session.started', { terminalKind: 'interactive', clientType: 'desktop' }, options);
        break;
      case 'terminal-finished':
        saved = recordTelemetry('terminal.session.finished', {
          terminalKind: 'interactive', clientType: 'desktop', terminalStatus: event.status,
        }, { ...options, measurements: { durationMs: event.durationMs, durationReports: 1 } });
        break;
    }
    if (!saved) return NextResponse.json({ error: 'Telemetry storage is busy.' }, { status: 503 });
  }
  return NextResponse.json({ ok: true });
}
