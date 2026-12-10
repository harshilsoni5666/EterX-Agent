import { z } from 'zod';

export type PreviewRuntime = 'desktop' | 'server';
export type PreviewNavStatus = 'idle' | 'loading' | 'ready' | 'error';
export type PreviewColorScheme = 'light' | 'dark' | 'system';
export type PreviewControlOwner = 'human' | 'agent' | 'unclaimed';
export type PreviewViewportPreset = 'desktop' | 'laptop' | 'tablet' | 'mobile' | 'custom';

export interface PreviewViewportSetting {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
  preset: PreviewViewportPreset;
}

export const PREVIEW_VIEWPORT_PRESETS: Record<
  Exclude<PreviewViewportPreset, 'custom'>,
  Omit<PreviewViewportSetting, 'preset'>
> = {
  desktop: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
  laptop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  tablet: { width: 834, height: 1112, deviceScaleFactor: 2, mobile: true },
  mobile: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
};

export interface PreviewControlState {
  owner: PreviewControlOwner;
  agentSessionId: string | null;
  generation: number;
  reason?: string;
  sinceIso: string;
}

export interface PreviewPointerState {
  x: number;
  y: number;
  viewportWidth: number;
  viewportHeight: number;
  clicking?: boolean;
  kind?: 'move' | 'click' | 'scroll' | 'type' | 'hover';
  label?: string;
  updatedAt: number;
}

export interface PreviewDialogInfo {
  id: string;
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  defaultValue?: string;
  openedAt: number;
}

export interface PreviewRecordingResult {
  recordingId: string;
  durationMs: number;
  framesCaptured: number;
  filename: string;
  downloadId: string;
}

export interface PreviewDownloadEntry {
  id: string;
  filename: string;
  url: string;
  mimeType?: string;
  bytes: number;
  state: 'in_progress' | 'completed' | 'failed';
  startedAt: number;
  completedAt?: number;
}

export interface PreviewSessionSnapshot {
  id: string;
  chatId: string;
  title: string;
  url: string;
  faviconUrl?: string;
  runtime: PreviewRuntime;
  navStatus: PreviewNavStatus;
  canGoBack: boolean;
  canGoForward: boolean;
  errorMessage?: string;
  viewport: PreviewViewportSetting;
  zoom: number;
  colorScheme: PreviewColorScheme;
  control: PreviewControlState;
  lastPointer?: PreviewPointerState;
  revealed?: boolean;
  profileName: string;
  incognito: boolean;
  activeDialog?: PreviewDialogInfo;
  recording: boolean;
  lastUpdatedAt: number;
  openedBy: 'user' | 'agent';
  sourceTool?: string;
  openerId?: string;
  agentSessionId?: string | null;
}

export type PreviewEvent =
  | { type: 'snapshot'; revision: number; sessions: PreviewSessionSnapshot[] }
  | { type: 'opened'; revision: number; session: PreviewSessionSnapshot; reveal: boolean }
  | { type: 'updated'; revision: number; session: PreviewSessionSnapshot }
  | { type: 'navigated'; revision: number; session: PreviewSessionSnapshot }
  | { type: 'resized'; revision: number; session: PreviewSessionSnapshot }
  | { type: 'failed'; revision: number; session: PreviewSessionSnapshot; error: string }
  | { type: 'closed'; revision: number; sessionId: string; chatId: string }
  | { type: 'reveal'; revision: number; session: PreviewSessionSnapshot; reason: string }
  | { type: 'pointer'; revision: number; sessionId: string; chatId: string; pointer: PreviewPointerState }
  | { type: 'control'; revision: number; sessionId: string; chatId: string; control: PreviewControlState };

export type ServerAttribution = 'agent' | 'terminal' | 'external';

export interface DiscoveredLocalServer {
  port: number;
  host: string;
  url: string;
  protocol: 'http' | 'https';
  pid: number;
  processName: string;
  chatId?: string;
  attribution: ServerAttribution;
  title?: string;
  statusCode?: number;
  canStop: boolean;
  detectedAt: number;
  lastSeenAt: number;
}

export const BrowserNavigationTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('url'),
    url: z.string().min(1),
  }),
  z.object({
    kind: z.literal('environment-port'),
    port: z.number().int().min(1).max(65535),
    path: z.string().optional(),
    protocol: z.enum(['http', 'https']).optional(),
  }),
]);

export type BrowserNavigationTarget = z.infer<typeof BrowserNavigationTargetSchema>;

export interface PreviewSnapshotNode {
  ref: string;
  role: string;
  name: string;
  value?: string;
  description?: string;
  disabled?: boolean;
  checked?: boolean | 'mixed';
  selected?: boolean;
  expanded?: boolean;
  level?: number;
  focused?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
  depth: number;
}

export interface PreviewConsoleEntry {
  type: 'log' | 'warn' | 'error' | 'info' | 'debug' | 'pageerror';
  text: string;
  url?: string;
  timestamp: number;
}

export interface PreviewNetworkEntry {
  method: string;
  url: string;
  status?: number;
  resourceType?: string;
  failedText?: string;
  durationMs?: number;
  timestamp: number;
}

export interface PreviewTimelineEntry {
  action: string;
  detail?: string;
  url: string;
  timestamp: number;
}

export interface PreviewSnapshotResult {
  previewId: string;
  generation: number;
  url: string;
  title: string;
  viewport: PreviewViewportSetting;
  scroll: { x: number; y: number; width: number; height: number };
  treeText: string;
  visibleText: string;
  nodes: PreviewSnapshotNode[];
  consoleErrors: PreviewConsoleEntry[];
  networkFailures: PreviewNetworkEntry[];
  recentActions: PreviewTimelineEntry[];
  activeDialog?: PreviewDialogInfo;
}

export interface PreviewSelectOption {
  index: number;
  value: string;
  label: string;
  disabled: boolean;
  selected: boolean;
}

export interface PreviewSelectMenuEvent {
  previewId: string;
  selectId: string;
  bounds: { x: number; y: number; width: number; height: number };
  multiple: boolean;
  options: PreviewSelectOption[];
}

export class PreviewUnavailableError extends Error {
  readonly code = 'PREVIEW_UNAVAILABLE';
  constructor(message: string) {
    super(message);
    this.name = 'PreviewUnavailableError';
  }
}

export class PreviewElementNotFoundError extends Error {
  readonly code = 'PREVIEW_ELEMENT_NOT_FOUND';
  constructor(message: string) {
    super(message);
    this.name = 'PreviewElementNotFoundError';
  }
}

export class PreviewOwnershipError extends Error {
  readonly code = 'PREVIEW_OWNERSHIP_CONFLICT';
  constructor(message: string) {
    super(message);
    this.name = 'PreviewOwnershipError';
  }
}

export class PreviewNavigationError extends Error {
  readonly code = 'PREVIEW_NAVIGATION_FAILED';
  constructor(message: string) {
    super(message);
    this.name = 'PreviewNavigationError';
  }
}

/**
 * Resolve URL or bare localhost/host input safely for preview navigation.
 */
export function normalizePreviewUrl(rawInput: string): string {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return 'about:blank';
  if (/^about:blank$/i.test(trimmed)) return 'about:blank';

  const blocked = /^(?:javascript|vbscript|file|data):/i;
  if (blocked.test(trimmed)) {
    throw new PreviewNavigationError(`Blocked unsafe URL protocol in preview: ${trimmed.slice(0, 32)}`);
  }

  let candidate = trimmed;
  if (/^:\d{1,5}(?:[/?#].*)?$/.test(candidate)) {
    candidate = `http://localhost${candidate}`;
  } else if (!/^https?:\/\//i.test(candidate)) {
    if (/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(candidate)) {
      throw new PreviewNavigationError(`Unsupported URL protocol in preview: ${candidate.slice(0, 32)}`);
    }
    const isLocalHostLike = /^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#].*)?$/i.test(candidate);
    candidate = `${isLocalHostLike ? 'http' : 'https'}://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new PreviewNavigationError(`Invalid preview URL: ${trimmed}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.href !== 'about:blank') {
    throw new PreviewNavigationError(`Unsupported URL protocol: ${parsed.protocol}`);
  }

  if (parsed.username || parsed.password) {
    throw new PreviewNavigationError('Use the browser to sign in instead of embedding credentials in the URL.');
  }
  return parsed.toString();
}

export function resolveNavigationTargetUrl(
  target: BrowserNavigationTarget,
  loopbackHost = 'localhost',
): string {
  if (target.kind === 'url') {
    return normalizePreviewUrl(target.url);
  }
  const protocol = target.protocol || 'http';
  const rawPath = target.path ? (target.path.startsWith('/') ? target.path : `/${target.path}`) : '/';
  const url = new URL(`${protocol}://${loopbackHost}:${target.port}`);
  return normalizePreviewUrl(url.origin + rawPath);
}
