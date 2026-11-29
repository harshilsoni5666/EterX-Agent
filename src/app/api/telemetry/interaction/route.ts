import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { rejectCrossOrigin } from '../../agent/_shared';
import { telemetryClientContext } from '../../../../lib/telemetry/client-context';
import { normalizeDimensions, WORKSPACE_VIEWS } from '../../../../lib/telemetry/protocol';
import { observeTelemetryState, publicTelemetryModel, recordTelemetry } from '../../../../lib/telemetry/runtime';

export const runtime = 'nodejs';

const interaction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace-view'), view: z.enum(WORKSPACE_VIEWS) }),
  z.object({
    kind: z.literal('model-selected'), provider: z.string().max(48), model: z.string().max(220),
    selection: z.enum(['model', 'thinking']), effort: z.string().max(12).optional(),
  }),
]);

export async function POST(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  const context = telemetryClientContext(req);
  if (!context.clientType) return new NextResponse(null, { status: 204 });
  const parsed = interaction.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return new NextResponse(null, { status: 400 });
  const value = parsed.data;
  if (value.kind === 'workspace-view') {
    observeTelemetryState('app.workspace_view.observed', 'view', value.view, { ...context, workspaceView: value.view });
  } else {
    const provider = normalizeDimensions({ provider: value.provider }).provider;
    if (provider) recordTelemetry('app.model.selected', { ...context, selectionKind: value.selection }, {
      dimensions: { provider, model: publicTelemetryModel(provider, value.model), origin: 'interactive', effort: value.effort },
    });
  }
  return new NextResponse(null, { status: 204 });
}
