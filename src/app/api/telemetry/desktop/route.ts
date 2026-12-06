import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isTrustedDesktopSubscriptionRequest } from '../../../../lib/agent/codex-subscription-runtime';
import { CHANNEL_PLATFORMS, DAY_MS, DELIVERY_DAYS, THEME_PREFERENCES } from '../../../../lib/telemetry/protocol';
import { recordDesktopTelemetryBatch } from '../../../../lib/telemetry/runtime';

export const runtime = 'nodejs';

const identity = { id: z.uuid(), at: z.number().int().positive().max(253402300799999) };
const desktopEvent = z.discriminatedUnion('kind', [
  z.object({ ...identity, kind: z.literal('theme'), preference: z.enum(THEME_PREFERENCES) }),
  z.object({ ...identity, kind: z.literal('terminal-started') }),
  z.object({
    ...identity, kind: z.literal('terminal-finished'), status: z.enum(['completed', 'failed', 'closed']),
    durationMs: z.number().int().min(0).max(10_000_000_000),
  }),
  z.object({ ...identity, kind: z.literal('channel-message'), platform: z.enum(CHANNEL_PLATFORMS) }),
]);
const payload = z.array(z.unknown()).min(1).max(64);

export async function POST(req: NextRequest) {
  if (!isTrustedDesktopSubscriptionRequest(req)) return NextResponse.json({ error: 'Unavailable.' }, { status: 404 });
  const parsed = payload.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid telemetry batch.' }, { status: 400 });

  const now = Date.now();
  const records: Parameters<typeof recordDesktopTelemetryBatch>[0] = [];
  let discarded = 0;
  for (const input of parsed.data) {
    const result = desktopEvent.safeParse(input);
    if (!result.success || result.data.at < now - DELIVERY_DAYS * DAY_MS) {
      discarded++;
      continue;
    }
    const event = result.data;
    const options = { key: event.id, at: Math.min(event.at, now) };
    switch (event.kind) {
      case 'theme':
        records.push({ ...options, name: 'app.theme.observed', properties: { themePreference: event.preference, clientType: 'desktop' } });
        break;
      case 'channel-message':
        records.push({
          ...options, name: 'channel.message.accepted', dimensions: { origin: 'gateway' },
          properties: { channelPlatform: event.platform, clientType: 'gateway', surface: 'gateway' },
        });
        break;
      case 'terminal-started':
        records.push({ ...options, name: 'terminal.session.started', properties: { terminalKind: 'interactive', clientType: 'desktop' } });
        break;
      case 'terminal-finished':
        records.push({
          ...options, name: 'terminal.session.finished',
          properties: { terminalKind: 'interactive', clientType: 'desktop', terminalStatus: event.status },
          measurements: { durationMs: event.durationMs, durationReports: 1 },
        });
        break;
    }
  }
  if (!recordDesktopTelemetryBatch(records)) return NextResponse.json({ error: 'Telemetry storage is busy.' }, { status: 503 });
  return NextResponse.json({ ok: true, discarded });
}
