import { createHash } from 'node:crypto';
import { DURATION_BUCKET_BOUNDS, type Measurements, type TelemetryEvent } from './protocol';

const WINDOW_MS = 5 * 60_000;
const groupedEvents = new Set<TelemetryEvent['name']>([
  'provider.request.completed', 'mcp.tool.invoked', 'mcp.delegated_task.finished', 'feature.used',
  'channel.message.accepted',
]);

export function rollupWindowEnd(at: number) {
  return (Math.floor(at / WINDOW_MS) + 1) * WINDOW_MS;
}

export function rollupIdentity(event: TelemetryEvent) {
  if (!groupedEvents.has(event.name)) return;
  const { durationSeconds: _duration, ...properties } = event.properties ?? {};
  return createHash('sha256').update(JSON.stringify([event.name, event.dimensions, properties])).digest('hex');
}

export type EventRollup = {
  event: TelemetryEvent;
  count: number;
  durationTotal: number;
  durationMin?: number;
  durationMax?: number;
  buckets?: number[];
};

export function mergeRollup(previous: EventRollup | undefined, event: TelemetryEvent): EventRollup {
  const rollup: EventRollup = previous ?? {
    event: {
      ...event,
      id: createHash('sha256').update('eterx-telemetry-rollup\0').update(event.id).digest('hex').slice(0, 32),
      measurements: {},
    },
    count: 0,
    durationTotal: 0,
  };
  rollup.count++;
  rollup.event.at = Math.max(rollup.event.at, event.at);
  const totals = rollup.event.measurements ??= {};
  for (const [key, value] of Object.entries(event.measurements ?? {})) {
    if (key === 'durationMs' || key === 'durationReports' || value === undefined) continue;
    const field = key as keyof Measurements;
    totals[field] = (totals[field] ?? 0) + value;
  }
  const duration = event.measurements?.durationMs;
  const count = duration === undefined ? 0 : event.measurements?.durationReports ?? 1;
  if (duration !== undefined || event.measurements?.durationReports !== undefined) {
    totals.durationReports = (totals.durationReports ?? 0) + count;
  }
  if (duration !== undefined && count > 0) {
    rollup.durationTotal += duration * count;
    rollup.durationMin = Math.min(rollup.durationMin ?? duration, duration);
    rollup.durationMax = Math.max(rollup.durationMax ?? duration, duration);
    const buckets = rollup.buckets ??= new Array<number>(DURATION_BUCKET_BOUNDS.length + 1).fill(0);
    const index = DURATION_BUCKET_BOUNDS.findIndex(bound => duration <= bound);
    buckets[index === -1 ? DURATION_BUCKET_BOUNDS.length : index] += count;
  }
  return rollup;
}

export function eventFromRollup({ event, count, durationTotal, durationMin, durationMax, buckets }: EventRollup): TelemetryEvent {
  if (count === 1) {
    return {
      ...event,
      measurements: { ...event.measurements, durationMs: durationMin },
    };
  }
  const durationReports = event.measurements?.durationReports ?? 0;
  const durationMs = durationReports ? Math.round(durationTotal / durationReports) : undefined;
  return {
    ...event,
    measurements: { ...event.measurements, durationMs },
    properties: {
      ...event.properties,
      eventCount: count,
      rollupVersion: 1,
      durationSeconds: event.properties?.durationSeconds !== undefined && durationMs !== undefined ? Math.round(durationMs / 1_000) : undefined,
      durationTotalMs: durationReports ? durationTotal : undefined,
      durationMinMs: durationMin,
      durationMaxMs: durationMax,
      durationBucketCounts: buckets,
    },
  };
}
