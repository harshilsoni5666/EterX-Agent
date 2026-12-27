import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { NativeUsageWindow } from '../native-provider-contract';
import { clampPercent, type ProviderUsageWindowKind } from './provider-limits';

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

const CLAUDE_WINDOW_META: Record<
  string,
  { label: string; kind: ProviderUsageWindowKind; windowDurationMins: number | null }
> = {
  five_hour: { label: 'Five hours', kind: 'session', windowDurationMins: 5 * 60 },
  seven_day: { label: 'Weekly', kind: 'weekly', windowDurationMins: 7 * 24 * 60 },
  seven_day_opus: { label: 'Weekly Opus', kind: 'weekly', windowDurationMins: 7 * 24 * 60 },
  seven_day_sonnet: { label: 'Weekly Sonnet', kind: 'weekly', windowDurationMins: 7 * 24 * 60 },
  seven_day_oauth_apps: { label: 'Weekly connected apps', kind: 'weekly', windowDurationMins: 7 * 24 * 60 },
  seven_day_overage_included: { label: 'Included overage', kind: 'weekly', windowDurationMins: 7 * 24 * 60 },
  overage: { label: 'Extra usage', kind: 'monthly', windowDurationMins: null },
};

const oauthBackoffGlobals = globalThis as typeof globalThis & {
  __eterxClaudeUsageBackoff?: Map<string, { until: number; failures: number }>;
};
const oauthBackoff = () => oauthBackoffGlobals.__eterxClaudeUsageBackoff ??= new Map();

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(30 * 60_000, Math.max(1_000, Number(trimmed) * 1_000));
  const date = Date.parse(trimmed);
  if (Number.isFinite(date) && date > Date.now()) return Math.min(30 * 60_000, date - Date.now());
  return null;
}

function recordOAuthBackoff(key: string, delayMs?: number | null) {
  const store = oauthBackoff();
  const prev = store.get(key);
  const failures = Math.min(6, (prev?.failures ?? 0) + 1);
  const delay = delayMs && delayMs > 0 ? delayMs : Math.min(15 * 60_000, 30_000 * 2 ** (failures - 1));
  store.set(key, { until: Date.now() + delay, failures });
}

function parseResetMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function normalizeClaudeRateWindows(rateLimits: Record<string, any>): NativeUsageWindow[] {
  const windows: NativeUsageWindow[] = [];
  for (const [key, row] of Object.entries(rateLimits)) {
    if (key === 'model_scoped' && Array.isArray(row)) {
      for (const scoped of row) {
        const pct = scoped?.utilization ?? scoped?.percent;
        const label = typeof scoped?.display_name === 'string' ? scoped.display_name.trim() : '';
        if (typeof pct !== 'number' || !Number.isFinite(pct) || !label) continue;
        windows.push({
          id: `scoped:${label.toLowerCase()}`,
          kind: 'weekly',
          label: `Weekly (${label})`,
          usedPercent: clampPercent(pct),
          resetsAt: parseResetMs(scoped?.resets_at),
          windowDurationMins: 7 * 24 * 60,
        });
      }
      continue;
    }

    const meta = CLAUDE_WINDOW_META[key];
    const utilization = row?.utilization ?? row?.percent;
    if (!meta || typeof utilization !== 'number' || !Number.isFinite(utilization)) continue;
    windows.push({
      id: key,
      kind: meta.kind,
      label: meta.label,
      usedPercent: clampPercent(utilization),
      resetsAt: parseResetMs(row?.resets_at),
      windowDurationMins: meta.windowDurationMins,
    });
  }
  return windows;
}

async function readClaudeOAuthToken(configDir: string | null | undefined): Promise<{ token: string; expired: boolean } | null> {
  const baseDir = configDir ? path.resolve(configDir) : path.join(homedir(), '.claude');
  const candidates = [
    path.join(baseDir, '.credentials.json'),
    path.join(baseDir, 'credentials.json'),
  ];
  for (const file of candidates) {
    try {
      const data = JSON.parse(await readFile(file, 'utf8')) as Record<string, any>;
      const token =
        (typeof data?.claudeAiOauth?.accessToken === 'string' && data.claudeAiOauth.accessToken.trim()) ||
        (typeof data?.access_token === 'string' && data.access_token.trim()) ||
        null;
      if (token) {
        const expiresAt = Number(data?.claudeAiOauth?.expiresAt ?? data?.expiresAt ?? 0);
        const expired = Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= Date.now();
        return { token, expired };
      }
    } catch {
      // Try next location.
    }
  }
  return null;
}

export async function probeClaudeOAuthUsageLimits(
  configDir: string | null | undefined,
  signal?: AbortSignal,
): Promise<NativeUsageWindow[] | undefined> {
  const backoffKey = configDir ? path.resolve(configDir) : path.join(homedir(), '.claude');
  const state = oauthBackoff().get(backoffKey);
  if (state && state.until > Date.now()) return undefined;
  const auth = await readClaudeOAuthToken(configDir);
  if (!auth || auth.expired) return undefined;
  const timeout = AbortSignal.timeout(6_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetch(CLAUDE_USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'anthropic-beta': 'oauth-2025-04-20',
      },
      signal: combined,
      cache: 'no-store',
    });
    if (!response.ok) {
      if (response.status === 429) {
        recordOAuthBackoff(backoffKey, parseRetryAfterMs(response.headers.get('retry-after')));
      } else if (response.status === 401 || response.status === 403) {
        recordOAuthBackoff(backoffKey, 15 * 60_000);
      } else {
        recordOAuthBackoff(backoffKey);
      }
      return undefined;
    }
    oauthBackoff().delete(backoffKey);
    const payload = (await response.json()) as Record<string, any>;
    const windows = normalizeClaudeRateWindows(payload);
    return windows.length > 0 ? windows : undefined;
  } catch {
    if (!signal?.aborted) recordOAuthBackoff(backoffKey);
    return undefined;
  }
}
