import { chmod, copyFile, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { providerCliEnvironment, runProviderCli } from '../native-provider/cli';
import {
  clampPercent,
  sortProviderWindows,
  type ProviderUsageLimitsSnapshot,
  type ProviderUsageWindow,
  type ProviderUsageWindowKind,
} from '../../usage/provider-limits';

export const ANTIGRAVITY_USAGE_MIN_VERSION = '1.5.22';
const USAGE_TOKEN_FILENAMES = ['antigravity-oauth-token'] as const;
const USAGE_PROBE_TIMEOUT_MS = 30_000;

interface AntigravityUsageBucketRaw {
  id?: unknown;
  name?: unknown;
  window?: unknown;
  window_type?: unknown;
  remaining_fraction?: unknown;
  reset_time?: string | {
    seconds?: unknown;
    nanos?: unknown;
  } | null;
}

interface AntigravityUsageGroupRaw {
  id?: unknown;
  name?: unknown;
  label?: unknown;
  buckets?: unknown;
}

interface AntigravityUsageCommandRaw {
  command?: string | { name?: unknown; data?: { groups?: unknown } | null };
  status?: unknown;
  message?: unknown;
  error?: { message?: unknown } | null;
  data?: {
    groups?: unknown;
  } | null;
}

export interface AntigravityUsageProbeInput {
  binaryPath: string;
  cliVersion?: string | null;
  profileDir: string;
  appDataDir: string;
  signal?: AbortSignal;
  baseEnv?: NodeJS.ProcessEnv;
  runCommand?: (
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
  ) => Promise<{ code: number | null; stdout: string; stderr?: string }>;
}

const REMOVED_ENV_KEYS = new Set([
  'GEMINI_HOME',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_REGION',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_GENAI_USE_ENTERPRISE',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'AGY_OAUTH_TOKEN',
  'CLAUDECODE',
  'BROWSER',
  'ELECTRON_RUN_AS_NODE',
  'CHROME_CRASHPAD_PIPE_NAME',
  'DISPLAY',
]);

export function compareSemver(left: string, right: string): number {
  const parse = (value: string) =>
    value
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]!
      .split('.')
      .slice(0, 3)
      .map(part => {
        const parsed = Number.parseInt(part, 10);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
      });
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isAntigravityUsageSupported(version: string | null | undefined): boolean {
  if (!version || typeof version !== 'string') return false;
  return compareSemver(version, ANTIGRAVITY_USAGE_MIN_VERSION) >= 0;
}

async function resolveCaBundlePath(baseEnv: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  if (baseEnv.SSL_CERT_FILE || baseEnv.SSL_CERT_DIR) return undefined;
  const candidates = [
    baseEnv.NIX_SSL_CERT_FILE,
    '/etc/ssl/certs/ca-bundle.crt',
    '/etc/ssl/certs/ca-certificates.crt',
    '/etc/pki/tls/certs/ca-bundle.crt',
    '/etc/ssl/cert.pem',
  ];
  for (const candidate of candidates) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {
      // Try next system bundle candidate.
    }
  }
  return undefined;
}

/**
 * `agy usage` reads its credentials under `$HOME/.gemini/antigravity-cli/`
 * rather than `GEMINI_HOME`, so probe with an isolated home per account.
 */
export function antigravityUsageEnvironment(
  baseEnv: Record<string, string | undefined>,
  usageHome: string,
  caBundlePath?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: (baseEnv.NODE_ENV ?? process.env.NODE_ENV) as NodeJS.ProcessEnv['NODE_ENV'] };
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!REMOVED_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  return {
    ...env,
    ...(caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: caBundlePath }
      : {}),
    HOME: usageHome,
    USERPROFILE: usageHome,
    // Keep the CLI reading the isolated credential file instead of a shared OS keyring entry.
    SSH_CONNECTION: baseEnv.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0',
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    NO_COLOR: '1',
  };
}

function parseAntigravityResetAt(resetTime: AntigravityUsageBucketRaw['reset_time']): number | undefined {
  if (typeof resetTime === 'string') {
    const ms = Date.parse(resetTime);
    return ms > 0 ? ms : undefined;
  }
  if (!resetTime || typeof resetTime !== 'object') return undefined;
  const rawSeconds =
    typeof resetTime.seconds === 'string' ? Number(resetTime.seconds) : resetTime.seconds;
  const rawNanos =
    typeof resetTime.nanos === 'string' ? Number(resetTime.nanos) : (resetTime.nanos ?? 0);
  if (typeof rawSeconds !== 'number' || !Number.isFinite(rawSeconds) || rawSeconds <= 0) {
    return undefined;
  }
  const nanos = typeof rawNanos === 'number' && Number.isFinite(rawNanos) ? rawNanos : 0;
  const ms = Math.round(rawSeconds * 1000 + nanos / 1_000_000);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function bucketKindAndDuration(rawType: unknown): {
  kind: ProviderUsageWindowKind;
  shortLabel: string;
  mins: number | null;
} {
  const normalized = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
  if (normalized === '5h' || normalized === 'session' || normalized === 'five_hour') {
    return { kind: 'session', shortLabel: '5-hour', mins: 5 * 60 };
  }
  if (normalized === 'weekly' || normalized === '7d' || normalized === 'seven_day') {
    return { kind: 'weekly', shortLabel: 'Weekly', mins: 7 * 24 * 60 };
  }
  return {
    kind: 'unknown',
    shortLabel: typeof rawType === 'string' && rawType.trim() ? rawType.trim() : 'Allowance',
    mins: null,
  };
}

function normalizeModelFamily(group: AntigravityUsageGroupRaw): string {
  const id = typeof group.id === 'string' ? group.id.trim().toLowerCase() : '';
  const label = (typeof group.name === 'string' && group.name.trim()) ||
    (typeof group.label === 'string' ? group.label.trim() : '');
  const lower = label.toLowerCase();
  if (lower.includes('gemini') || id.includes('gemini')) return label || 'Gemini';
  if (id.startsWith('3p-') || lower.includes('claude') || lower.includes('gpt') || lower.includes('3p')) {
    return label || 'Claude / GPT';
  }
  return label || (typeof group.id === 'string' ? group.id.trim() : '') || 'Quota';
}

function extractUsageJson(stdout: string): AntigravityUsageCommandRaw | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as AntigravityUsageCommandRaw;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as AntigravityUsageCommandRaw;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function parseAntigravityUsagePayload(
  raw: AntigravityUsageCommandRaw,
  checkedAt = Date.now(),
): ProviderUsageLimitsSnapshot {
  // Current releases nest the result under command. Keep accepting flat snapshots.
  const command = typeof raw.command === 'string' ? { name: raw.command, data: raw.data } : raw.command;
  if (command?.name !== 'usage') {
    return {
      status: 'unavailable',
      checkedAt,
      windows: [],
      unavailable: { reason: 'probe_failed', message: 'Antigravity returned an unexpected usage payload.' },
    };
  }
  if (raw.status !== 'SUCCESS' && raw.status !== 'ok') {
    const msg =
      (typeof raw.message === 'string' && raw.message.trim()) ||
      (typeof raw.error?.message === 'string' && raw.error.message.trim()) ||
      '';
    const authRequired = /\b(?:not logged in|not signed in|please sign in|sign.?in required|unauthenticated|authentication required|not authenticated)\b/i.test(msg);
    return {
      status: 'unavailable',
      checkedAt,
      windows: [],
      unavailable: {
        reason: authRequired ? 'auth_required' : 'probe_failed',
        message: msg || 'Antigravity could not report quota usage.',
      },
    };
  }

  const groups: AntigravityUsageGroupRaw[] = Array.isArray(command.data?.groups) ? command.data.groups : [];
  const rawWindows: ProviderUsageWindow[] = [];
  for (const [groupIndex, group] of groups.entries()) {
    if (!group || typeof group !== 'object') continue;
    const modelFamily = normalizeModelFamily(group);
    const groupKey =
      typeof group.id === 'string' && group.id.trim() ? group.id.trim() : `group-${groupIndex}`;
    const buckets = Array.isArray(group.buckets) ? (group.buckets as AntigravityUsageBucketRaw[]) : [];
    for (let bucketIndex = 0; bucketIndex < buckets.length; bucketIndex++) {
      const bucket = buckets[bucketIndex];
      if (!bucket) continue;
      const remainingFraction = bucket.remaining_fraction;
      if (typeof remainingFraction !== 'number' || !Number.isFinite(remainingFraction)) continue;
      const clampedRemaining = Math.min(1, Math.max(0, remainingFraction));
      const windowType = bucket.window ?? bucket.window_type;
      const { kind, shortLabel, mins } = bucketKindAndDuration(windowType);
      const resetsAt = parseAntigravityResetAt(bucket.reset_time);
      rawWindows.push({
        id: typeof bucket.id === 'string' && bucket.id.trim()
          ? bucket.id.trim()
          : `${groupKey}:${typeof windowType === 'string' ? windowType : bucketIndex}`,
        kind,
        label: kind === 'unknown' && typeof bucket.name === 'string' && bucket.name.trim()
          ? bucket.name.trim() : shortLabel,
        modelFamily,
        usedPercent: clampPercent((1 - clampedRemaining) * 100),
        ...(mins !== null ? { windowDurationMins: mins } : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      });
    }
  }

  const windows = sortProviderWindows('antigravity', rawWindows);
  if (windows.length === 0) {
    return {
      status: 'unavailable',
      checkedAt,
      windows: [],
      unavailable: {
        reason: 'unsupported',
        message: 'No Antigravity usage windows were returned for this account.',
      },
    };
  }

  return {
    status: 'ready',
    checkedAt,
    windows,
  };
}

async function resolveAntigravityUsageTokenFile(appDataDir: string): Promise<string | null> {
  const candidates = [
    ...USAGE_TOKEN_FILENAMES.map(name => path.join(appDataDir, name)),
    ...USAGE_TOKEN_FILENAMES.map(name => path.join(appDataDir, 'antigravity-cli', name)),
  ];
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (info.isFile() && info.size > 0) return candidate;
    } catch {
      // Try next location.
    }
  }
  return null;
}

export async function probeAntigravityUsageLimits(
  input: AntigravityUsageProbeInput,
): Promise<ProviderUsageLimitsSnapshot> {
  const checkedAt = Date.now();
  if (input.cliVersion && !isAntigravityUsageSupported(input.cliVersion)) {
    return {
      status: 'unavailable',
      checkedAt,
      windows: [],
      unavailable: {
        reason: 'old_cli',
        message: `Update the Antigravity CLI to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to view quota limits.`,
      },
    };
  }

  const usageHome = path.join(input.profileDir, 'usage-home');
  const destTokenDir = path.join(usageHome, '.gemini', 'antigravity-cli');
  const destTokenFile = path.join(destTokenDir, 'antigravity-oauth-token');
  const sourceTokenFile = await resolveAntigravityUsageTokenFile(input.appDataDir);

  if (!sourceTokenFile) {
    await rm(destTokenFile, { force: true }).catch(() => undefined);
    return {
      status: 'unavailable',
      checkedAt,
      windows: [],
      unavailable: {
        reason: 'auth_required',
        message: 'Sign in with Google Antigravity CLI credentials to load live quota windows.',
      },
    };
  }

  await mkdir(destTokenDir, { recursive: true, mode: 0o700 });
  await copyFile(sourceTokenFile, destTokenFile);
  if (process.platform !== 'win32') {
    await chmod(destTokenFile, 0o600).catch(() => undefined);
  }

  const baseEnv = input.baseEnv ?? providerCliEnvironment();
  const caBundlePath = await resolveCaBundlePath(baseEnv);
  const env = antigravityUsageEnvironment(baseEnv, usageHome, caBundlePath);
  const timeoutSignal = AbortSignal.timeout(USAGE_PROBE_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  const runner =
    input.runCommand ??
    ((command, args, opts) =>
      runProviderCli(command, args, { cwd: opts.cwd, env: opts.env, signal: opts.signal }));

  try {
    const result = await runner(input.binaryPath, ['usage', '--json'], {
      cwd: usageHome,
      env,
      signal,
    });
    const combinedDiag = `${result.stderr ?? ''}\n${result.stdout ?? ''}`;
    if (result.code !== 0) {
      if (/unexpected argument ["']?usage|unknown (?:command|subcommand) ["']?usage/i.test(combinedDiag)) {
        return {
          status: 'unavailable',
          checkedAt: Date.now(),
          windows: [],
          unavailable: {
            reason: 'old_cli',
            message: `Update the Antigravity CLI to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to view quota limits.`,
          },
        };
      }
      if (/\b(?:please sign in|not logged in|not signed in|sign.?in required|not authenticated|unauthenticated)\b/i.test(combinedDiag)) {
        return {
          status: 'unavailable',
          checkedAt: Date.now(),
          windows: [],
          unavailable: {
            reason: 'auth_required',
            message: 'Sign in with Google Antigravity CLI credentials to load live quota windows.',
          },
        };
      }
      return {
        status: 'unavailable',
        checkedAt: Date.now(),
        windows: [],
        unavailable: {
          reason: 'probe_failed',
          message: 'Antigravity CLI exited before returning usage data.',
        },
      };
    }
    const parsed = extractUsageJson(result.stdout);
    if (!parsed) {
      return {
        status: 'unavailable',
        checkedAt: Date.now(),
        windows: [],
        unavailable: {
          reason: 'probe_failed',
          message: 'Antigravity did not return valid usage JSON.',
        },
      };
    }
    return parseAntigravityUsagePayload(parsed, Date.now());
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return {
      status: 'unavailable',
      checkedAt: Date.now(),
      windows: [],
      unavailable: {
        reason: 'probe_failed',
        message:
          error instanceof Error && error.message
            ? error.message
            : 'Could not query Antigravity quota limits.',
      },
    };
  }
}
