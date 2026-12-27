import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  CHATGPT_USAGE_URL,
  clampPercent,
  sortProviderWindows,
  type ProviderResetCredits,
  type ProviderUsageLimitsSnapshot,
  type ProviderUsageWindow,
  type ProviderUsageWindowKind,
} from './provider-limits';

export { CHATGPT_USAGE_URL };
const WHAM_BASE_URL = 'https://chatgpt.com/backend-api/wham';
const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;
const CACHE_TTL_MS = 20_000;
const HTTP_TIMEOUT_MS = 8_000;
const APP_SERVER_TIMEOUT_MS = 6_500;

export interface CodexRateLimitWindowInput {
  usedPercent?: number | null;
  used_percent?: number | null;
  resetsAt?: number | null;
  reset_at?: number | null;
  reset_after_seconds?: number | null;
  windowDurationMins?: number | null;
  limit_window_seconds?: number | null;
}

export interface CodexCliUsageSnapshot {
  source: 'wham' | 'app-server' | 'none';
  accountId: string | null;
  email: string | null;
  planLabel?: string;
  ordinaryUsageAllowed?: boolean;
  spendControlReached?: boolean;
  rateLimitReachedType?: string | null;
  limits: ProviderUsageLimitsSnapshot;
}

interface CodexAuthFileData {
  accessToken: string;
  accountId: string | null;
  email: string | null;
  planType: string | null;
}

interface CachedCliProbe {
  expiresAt: number;
  value: CodexCliUsageSnapshot;
}

const probeGlobals = globalThis as typeof globalThis & {
  __eterxCodexLimitsCache?: Map<string, CachedCliProbe>;
  __eterxCodexLimitsInFlight?: Map<string, Promise<CodexCliUsageSnapshot>>;
};
const getCodexLimitsCache = () => probeGlobals.__eterxCodexLimitsCache ??= new Map();
const getCodexLimitsInFlight = () => probeGlobals.__eterxCodexLimitsInFlight ??= new Map();

export function formatChatGptPlanLabel(planType: string | null | undefined): string | undefined {
  if (!planType || typeof planType !== 'string') return undefined;
  const clean = planType.trim().toLowerCase();
  if (!clean) return undefined;
  switch (clean) {
    case 'free':
      return 'Free';
    case 'go':
      return 'Go';
    case 'plus':
      return 'Plus';
    case 'pro':
      return 'Pro 200';
    case 'prolite':
      return 'Pro 100';
    case 'promax':
      return 'Pro 500';
    case 'team':
      return 'Team';
    case 'business':
    case 'self_serve_business_usage_based':
      return 'Business';
    case 'enterprise':
    case 'ent26':
    case 'enterprise_cbp_usage_based':
      return 'Enterprise';
    case 'edu':
      return 'Edu';
    case 'edu_plus':
      return 'Edu Plus';
    case 'edu_pro':
      return 'Edu Pro';
    case 'unknown':
      return 'ChatGPT Subscription';
    default:
      return clean.charAt(0).toUpperCase() + clean.slice(1);
  }
}

function normalizeEpochMs(value: unknown): number | undefined {
  if (typeof value === 'string' && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) value = asNumber;
    else {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    }
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
}

function kindForDuration(mins: number): ProviderUsageWindowKind {
  if (mins >= MONTH_MINS) return 'monthly';
  if (mins >= WEEK_MINS) return 'weekly';
  return 'session';
}

function labelForKind(kind: ProviderUsageWindowKind): string {
  return kind === 'session' ? 'Session' : kind === 'weekly' ? 'Weekly' : 'Monthly';
}

function resolveWindow(
  id: string,
  raw: CodexRateLimitWindowInput | null | undefined,
  fallbackMins: number,
  nowMs: number,
): ProviderUsageWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const usedRaw = typeof raw.usedPercent === 'number' ? raw.usedPercent : raw.used_percent;
  if (typeof usedRaw !== 'number' || !Number.isFinite(usedRaw)) return null;

  const mins =
    typeof raw.windowDurationMins === 'number' && Number.isFinite(raw.windowDurationMins) && raw.windowDurationMins > 0
      ? Math.round(raw.windowDurationMins)
      : typeof raw.limit_window_seconds === 'number' && Number.isFinite(raw.limit_window_seconds) && raw.limit_window_seconds > 0
        ? Math.round(raw.limit_window_seconds / 60)
        : fallbackMins;

  const resetsAt =
    normalizeEpochMs(raw.resetsAt ?? raw.reset_at) ??
    (typeof raw.reset_after_seconds === 'number' && Number.isFinite(raw.reset_after_seconds) && raw.reset_after_seconds > 0
      ? nowMs + Math.round(raw.reset_after_seconds * 1000)
      : undefined);

  const kind = kindForDuration(mins);
  return {
    id,
    kind,
    label: labelForKind(kind),
    usedPercent: clampPercent(usedRaw),
    windowDurationMins: mins,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function parseJwtPayload(token: string | undefined): Record<string, any> | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const normalized = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const padLength = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLength);
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as Record<string, any>;
  } catch {
    return null;
  }
}

export function normalizeResetCredits(
  rawCredits: any,
  nowMs = Date.now(),
): ProviderResetCredits | undefined {
  if (!rawCredits) return undefined;
  const list = Array.isArray(rawCredits)
    ? rawCredits
    : Array.isArray(rawCredits?.credits)
      ? rawCredits.credits
      : [];
  const available = list
    .filter((entry: any) => {
      if (!entry || typeof entry !== 'object') return false;
      if (entry.status && entry.status !== 'available') return false;
      if (entry.reset_type && entry.reset_type !== 'codex_rate_limits') return false;
      const exp = normalizeEpochMs(entry.expires_at ?? entry.expiresAt);
      return exp === undefined || exp > nowMs;
    })
    .sort((a: any, b: any) => {
      const expA = normalizeEpochMs(a.expires_at ?? a.expiresAt) ?? Number.MAX_SAFE_INTEGER;
      const expB = normalizeEpochMs(b.expires_at ?? b.expiresAt) ?? Number.MAX_SAFE_INTEGER;
      return expA - expB;
    });

  const rawCount = list.length > 0
    ? available.length
    : (typeof rawCredits?.availableCount === 'number' && Number.isFinite(rawCredits.availableCount)
      ? rawCredits.availableCount
      : 0);
  if (rawCount <= 0 && available.length === 0) return { availableCount: 0 };
  const next = available[0];
  const nextExpiresAt = next ? normalizeEpochMs(next.expires_at ?? next.expiresAt) : undefined;
  return {
    availableCount: Math.max(0, Math.trunc(rawCount)),
    ...(typeof next?.id === 'string' && next.id ? { nextCreditId: next.id } : {}),
    ...(nextExpiresAt !== undefined ? { nextExpiresAt } : {}),
  };
}

export function buildCodexLimitsSnapshot(input: {
  planType?: string | null;
  primary?: CodexRateLimitWindowInput | null;
  secondary?: CodexRateLimitWindowInput | null;
  individualLimit?: { remainingPercent?: number | null; resetsAt?: number | null } | null;
  resetCredits?: ProviderResetCredits;
  checkedAt?: number;
}): ProviderUsageLimitsSnapshot {
  const checkedAt = input.checkedAt ?? Date.now();
  const planLower = typeof input.planType === 'string' ? input.planType.trim().toLowerCase() : '';
  const isMonthlyPlan = planLower === 'free' || planLower === 'go';
  const windows: ProviderUsageWindow[] = [];

  const primary = resolveWindow('primary', input.primary, isMonthlyPlan ? MONTH_MINS : SESSION_MINS, checkedAt);
  if (primary) windows.push(primary);
  const secondary = resolveWindow('secondary', input.secondary, WEEK_MINS, checkedAt);
  if (secondary) windows.push(secondary);

  const ind = input.individualLimit;
  if (ind && typeof ind.remainingPercent === 'number' && Number.isFinite(ind.remainingPercent)) {
    const resetsAt = normalizeEpochMs(ind.resetsAt);
    windows.push({
      id: 'individual',
      kind: 'monthly',
      label: 'Monthly credit limit',
      usedPercent: clampPercent(100 - ind.remainingPercent),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }

  const sorted = sortProviderWindows('codex', windows);
  const planLabel = formatChatGptPlanLabel(input.planType);
  if (sorted.length === 0) {
    return {
      status: 'unavailable',
      checkedAt,
      windows: [],
      ...(planLabel ? { planLabel } : {}),
      ...(input.resetCredits ? { resetCredits: input.resetCredits } : {}),
      externalUsage: { label: 'ChatGPT usage', url: CHATGPT_USAGE_URL },
      unavailable: {
        reason: 'unsupported',
        message: 'Live allowance percentages are unavailable for this session.',
        externalUsage: { label: 'ChatGPT usage', url: CHATGPT_USAGE_URL },
      },
    };
  }

  return {
    status: 'ready',
    checkedAt,
    windows: sorted,
    ...(planLabel ? { planLabel } : {}),
    ...(input.resetCredits ? { resetCredits: input.resetCredits } : {}),
    externalUsage: { label: 'ChatGPT usage', url: CHATGPT_USAGE_URL },
  };
}

export function resolveCodexAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  const codexHome = env.CODEX_HOME?.trim();
  const baseDir = codexHome ? path.resolve(codexHome) : path.join(homedir(), '.codex');
  return path.join(baseDir, 'auth.json');
}

async function readLocalCodexAuth(env: NodeJS.ProcessEnv = process.env): Promise<CodexAuthFileData | null> {
  try {
    const raw = JSON.parse(await readFile(resolveCodexAuthPath(env), 'utf8')) as Record<string, any>;
    const tokens = raw?.tokens;
    const accessToken = typeof tokens?.access_token === 'string' ? tokens.access_token.trim() : '';
    if (!accessToken) return null;
    const claims = parseJwtPayload(tokens?.id_token);
    const authClaim =
      claims && typeof claims['https://api.openai.com/auth'] === 'object'
        ? (claims['https://api.openai.com/auth'] as Record<string, any>)
        : {};
    const accountId =
      (typeof tokens?.account_id === 'string' && tokens.account_id.trim()) ||
      (typeof authClaim?.chatgpt_account_id === 'string' && authClaim.chatgpt_account_id.trim()) ||
      null;
    const email = typeof claims?.email === 'string' && claims.email.trim() ? claims.email.trim() : null;
    const planType =
      (typeof authClaim?.chatgpt_plan_type === 'string' && authClaim.chatgpt_plan_type.trim()) ||
      (typeof authClaim?.plan_type === 'string' && authClaim.plan_type.trim()) ||
      null;
    return { accessToken, accountId, email, planType };
  } catch {
    return null;
  }
}

async function probeWhamUsage(auth: CodexAuthFileData, signal?: AbortSignal): Promise<CodexCliUsageSnapshot | null> {
  const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.accessToken}`,
    'Content-Type': 'application/json',
    'OpenAI-Beta': 'codex-1',
    Originator: 'Codex Desktop',
    ...(auth.accountId ? { 'Chatgpt-Account-Id': auth.accountId } : {}),
  };

  // Probe usage and reset credits in parallel to cut wall-clock latency in half.
  const [usageRes, creditsOutcome] = await Promise.allSettled([
    fetch(`${WHAM_BASE_URL}/usage`, { method: 'GET', headers, signal: combined, cache: 'no-store' }),
    fetch(`${WHAM_BASE_URL}/rate-limit-reset-credits`, { method: 'GET', headers, signal: combined, cache: 'no-store' }),
  ]);
  if (usageRes.status !== 'fulfilled') throw usageRes.reason;
  const usageResponse = usageRes.value;
  if (!usageResponse.ok) {
    if (usageResponse.status === 401 || usageResponse.status === 403) return null;
    throw new Error(`ChatGPT usage endpoint returned HTTP ${usageResponse.status}`);
  }

  const usageJson = (await usageResponse.json()) as Record<string, any>;
  let creditsRaw = usageJson.rate_limit_reset_credits;
  if (!creditsRaw && creditsOutcome.status === 'fulfilled' && creditsOutcome.value.ok) {
    creditsRaw = await creditsOutcome.value.json().catch(() => undefined);
  } else if (creditsOutcome.status === 'fulfilled') {
    await creditsOutcome.value.body?.cancel().catch(() => undefined);
  }

  const nowMs = Date.now();
  const planType =
    (typeof usageJson.plan_type === 'string' && usageJson.plan_type.trim()) || auth.planType;
  const resetCredits = normalizeResetCredits(creditsRaw, nowMs);
  const limits = buildCodexLimitsSnapshot({
    planType,
    primary: usageJson.rate_limit?.primary_window ?? null,
    secondary: usageJson.rate_limit?.secondary_window ?? null,
    resetCredits,
    checkedAt: nowMs,
  });

  return {
    source: 'wham',
    accountId:
      (typeof usageJson.account_id === 'string' && usageJson.account_id.trim()) || auth.accountId,
    email: (typeof usageJson.email === 'string' && usageJson.email.trim()) || auth.email,
    planLabel: formatChatGptPlanLabel(planType),
    ordinaryUsageAllowed:
      typeof usageJson.ordinary_usage_allowed === 'boolean'
        ? usageJson.ordinary_usage_allowed
        : undefined,
    spendControlReached:
      typeof usageJson.spend_control?.reached === 'boolean'
        ? usageJson.spend_control.reached
        : undefined,
    rateLimitReachedType:
      typeof usageJson.rate_limit_reached_type === 'string' ? usageJson.rate_limit_reached_type : null,
    limits,
  };
}

function killCodexChildTree(child: ReturnType<typeof spawn> | null) {
  if (!child) return;
  if (process.platform === 'win32' && child.pid) {
    const root = process.env.SystemRoot || process.env.windir;
    const taskkill = root ? path.join(root, 'System32', 'taskkill.exe') : 'taskkill.exe';
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3_000 }, error => {
      if (error) { try { child.kill(); } catch { /* ignore */ } }
    });
    return;
  }
  try { child.kill(); } catch { /* ignore */ }
}

function readViaCodexAppServer(signal?: AbortSignal, fallbackEmail?: string | null): Promise<CodexCliUsageSnapshot | null> {
  return new Promise(resolve => {
    let settled = false;
    let buffer = '';
    let child: ReturnType<typeof spawn> | null = null;

    const finish = (value: CodexCliUsageSnapshot | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      killCodexChildTree(child);
      resolve(value);
    };

    const onAbort = () => finish(null);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(null), APP_SERVER_TIMEOUT_MS);

    const probeEnv: NodeJS.ProcessEnv = { ...process.env, MISE_OFFLINE: '1' };
    delete probeEnv.OPENAI_API_KEY;
    delete probeEnv.OPENAI_BASE_URL;
    delete probeEnv.ACCESS_TOKEN;

    try {
      child = spawn('codex', ['app-server'], {
        env: probeEnv,
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: process.platform === 'win32',
        windowsHide: true,
      });
    } catch {
      finish(null);
      return;
    }

    child.stdin?.on('error', () => finish(null));
    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));
    child.stdout?.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg: any;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (msg.id === 1 && !msg.error) {
          child?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
          child?.stdin?.write(
            JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: null }) + '\n',
          );
        } else if (msg.id === 2) {
          const rateLimits = msg.result?.rateLimitsByLimitId?.codex ?? msg.result?.rateLimits;
          if (msg.error || !rateLimits || (rateLimits.limitId && rateLimits.limitId !== 'codex')) {
            finish(null);
            return;
          }
          const nowMs = Date.now();
          const resetCredits = normalizeResetCredits(msg.result.rateLimitResetCredits, nowMs);
          const limits = buildCodexLimitsSnapshot({
            planType: rateLimits.planType,
            primary: rateLimits.primary,
            secondary: rateLimits.secondary,
            individualLimit: rateLimits.individualLimit,
            resetCredits,
            checkedAt: nowMs,
          });
          finish({
            source: 'app-server',
            accountId: typeof msg.result.accountId === 'string' ? msg.result.accountId : null,
            email: fallbackEmail ?? null,
            planLabel: formatChatGptPlanLabel(rateLimits.planType),
            ordinaryUsageAllowed:
              typeof msg.result.ordinaryUsageAllowed === 'boolean'
                ? msg.result.ordinaryUsageAllowed
                : undefined,
            spendControlReached:
              typeof rateLimits.spendControlReached === 'boolean'
                ? rateLimits.spendControlReached
                : undefined,
            rateLimitReachedType:
              typeof rateLimits.rateLimitReachedType === 'string'
                ? rateLimits.rateLimitReachedType
                : null,
            limits,
          });
          return;
        }
      }
    });

    try {
      child.stdin?.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'eterx-usage-probe', version: '1.0' }, capabilities: null },
        }) + '\n',
      );
    } catch {
      finish(null);
    }
  });
}

function codexCacheKey(authPath: string, auth: CodexAuthFileData | null): string {
  const identity = auth
    ? createHash('sha256').update(`${auth.accountId ?? ''}\0${auth.email ?? ''}\0${auth.accessToken}`).digest('hex').slice(0, 16)
    : 'none';
  return `${process.platform === 'win32' ? authPath.toLowerCase() : authPath}:${identity}`;
}

function isJwtExpired(token: string, nowMs: number): boolean {
  const payload = parseJwtPayload(token);
  return typeof payload?.exp === 'number' && Number.isFinite(payload.exp) && payload.exp * 1000 <= nowMs;
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export async function readLocalCodexUsageLimits(options?: {
  force?: boolean;
  signal?: AbortSignal;
}): Promise<CodexCliUsageSnapshot> {
  const authPath = resolveCodexAuthPath();
  const auth = await readLocalCodexAuth();
  const key = codexCacheKey(authPath, auth);
  const cache = getCodexLimitsCache();
  const inFlight = getCodexLimitsInFlight();
  const now = Date.now();
  const cached = cache.get(key);
  if (!options?.force && cached && cached.expiresAt > now) {
    return cached.value;
  }
  const existing = inFlight.get(key);
  if (existing && !options?.force) {
    return waitWithSignal(existing, options?.signal);
  }

  let task: Promise<CodexCliUsageSnapshot> | undefined;
  task = (async (): Promise<CodexCliUsageSnapshot> => {
    if (auth && !isJwtExpired(auth.accessToken, Date.now())) {
      try {
        const direct = await probeWhamUsage(auth);
        if (direct) {
          if (inFlight.get(key) === task) cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value: direct });
          return direct;
        }
      } catch {
        // Fall through to app-server probe.
      }
    }

    const fromAppServer = await readViaCodexAppServer(undefined, auth?.email);
    if (fromAppServer) {
      if (inFlight.get(key) === task) cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value: fromAppServer });
      return fromAppServer;
    }

    const empty: CodexCliUsageSnapshot = {
      source: 'none',
      accountId: auth?.accountId ?? null,
      email: auth?.email ?? null,
      planLabel: formatChatGptPlanLabel(auth?.planType),
      limits: {
        status: 'unavailable',
        checkedAt: Date.now(),
        windows: [],
        externalUsage: { label: 'ChatGPT usage', url: CHATGPT_USAGE_URL },
        unavailable: {
          reason: auth ? 'probe_failed' : 'auth_required',
          message: auth
            ? 'Could not reach ChatGPT allowance limits right now.'
            : 'Open ChatGPT usage settings to inspect plan limits.',
          externalUsage: { label: 'ChatGPT usage', url: CHATGPT_USAGE_URL },
        },
      },
    };
    if (inFlight.get(key) === task) cache.set(key, { expiresAt: Date.now() + 5_000, value: empty });
    return empty;
  })().finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  });

  inFlight.set(key, task);
  return waitWithSignal(task, options?.signal);
}

export function matchesCodexAccount(
  account: { id?: string | null; email?: string | null; accountId?: string | null },
  cli: Pick<CodexCliUsageSnapshot, 'accountId' | 'email'>,
  totalConnectedAccounts = 1,
): boolean {
  if (!cli.accountId && !cli.email) return false;
  const acctWorkspaceId = String(account.accountId ?? '').trim();
  const acctId = String(account.id ?? '').trim();
  const colonWorkspaceId = acctId.includes(':') ? acctId.split(':').pop()?.trim() : '';
  const candidateWorkspaceId = acctWorkspaceId || colonWorkspaceId;
  if (cli.accountId && candidateWorkspaceId) {
    return candidateWorkspaceId === cli.accountId.trim();
  }
  const acctEmail = String(account.email ?? '').trim().toLowerCase();
  const cliEmail = String(cli.email ?? '').trim().toLowerCase();
  if (acctEmail && cliEmail) return acctEmail === cliEmail;
  if (!acctEmail && !cliEmail && totalConnectedAccounts === 1) return true;
  return false;
}
