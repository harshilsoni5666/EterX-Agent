import type { TelemetryProperties } from './protocol';

type WorkspaceView = NonNullable<TelemetryProperties['workspaceView']>;
type Interaction =
  | { kind: 'workspace-view'; view: WorkspaceView }
  | { kind: 'model-selected'; provider: string; model: string; selection: 'model' | 'thinking'; effort?: string };

export function reportTelemetryInteraction(event: Interaction) {
  void fetch('/api/telemetry/interaction', {
    method: 'POST', keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(event),
  }).catch(() => {});
}
