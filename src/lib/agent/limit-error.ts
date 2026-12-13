export type ProviderLimitClass = 'usage_limit' | 'rate_limit';

export interface ProviderLimitDetails {
  class: ProviderLimitClass;
  code: string;
  provider: string;
  accountId?: string;
  resetAt?: number | null;
}

const HARD_QUOTA_CODES = new Set([
  'subscription_sharing_usage_limit_exceeded',
  'insufficient_quota',
  'billing_hard_limit_reached',
  'quota_exhausted',
]);

const NON_LIMIT_PATTERN =
  /\b(?:cancelled_by_user|stopped by user|authentication_failed|invalid_api_key|api key not valid|context_length_exceeded|maximum context length|prompt is too long)\b/i;

const USAGE_LIMIT_PATTERN =
  /\b(?:subscription_sharing_usage_limit_exceeded|insufficient_quota|billing_hard_limit_reached|QUOTA_EXHAUSTED|usage[_\s-]?limit)\b|exceeded your current quota|quota exceeded|reached (?:its|your) .*?\bquota\b|weekly limit|session limit|plan limit/i;

const RATE_LIMIT_PATTERN =
  /\b(?:RESOURCE_EXHAUSTED|rate[_\s-]?limit(?:_exceeded|_reached)?|429|too many requests)\b|limited this request|rate limiting requests|rate limit/i;

function readHeader(error: any, name: string): string | undefined {
  const candidates = [error?.headers, error?.response?.headers];
  for (const headers of candidates) {
    if (!headers) continue;
    if (typeof headers.get === 'function') {
      const value = headers.get(name);
      if (value !== null && value !== undefined && String(value).trim() !== '') {
        return String(value).trim();
      }
    }
    if (typeof headers === 'object') {
      const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
      if (entry && entry[1] !== null && entry[1] !== undefined && String(entry[1]).trim() !== '') {
        return Array.isArray(entry[1]) ? String(entry[1][0]).trim() : String(entry[1]).trim();
      }
    }
  }
  return undefined;
}

function normalizeResetEpoch(value: unknown, nowMs: number): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? Math.round(value * 1000) : Math.round(value);
    return ms > nowMs - 60_000 ? ms : undefined;
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      const ms = numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
      return ms > nowMs - 60_000 ? ms : undefined;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > nowMs - 60_000) return parsed;
  }
  return undefined;
}

function parseRelativeDurationMs(raw: string): number | undefined {
  const match = raw.match(/^([0-9]+(?:\.[0-9]+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|day|days?)$/i);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const unit = match[2]!.toLowerCase();
  if (unit.startsWith('ms') || unit.startsWith('milli')) return Math.round(value);
  if (unit.startsWith('s')) return Math.round(value * 1000);
  if (unit.startsWith('m')) return Math.round(value * 60_000);
  if (unit.startsWith('h')) return Math.round(value * 3_600_000);
  if (unit.startsWith('d')) return Math.round(value * 86_400_000);
  return undefined;
}

/** Extract the provider's suggested reset timestamp from error payloads, headers, or text. */
export function parseProviderRetryResetAt(error: any, nowMs = Date.now()): number | undefined {
  if (!error || typeof error !== 'object') return undefined;

  const bodyResetCandidates = [
    error?.error?.resets_at,
    error?.resets_at,
    error?.response?.error?.resets_at,
    error?.response?.data?.error?.resets_at,
    error?.retryAt,
  ];
  for (const candidate of bodyResetCandidates) {
    const normalized = normalizeResetEpoch(candidate, nowMs);
    if (normalized !== undefined) return normalized;
  }

  const bodySecondsCandidates = [
    error?.error?.resets_in_seconds,
    error?.resets_in_seconds,
    error?.response?.error?.resets_in_seconds,
    error?.response?.data?.error?.resets_in_seconds,
  ];
  for (const candidate of bodySecondsCandidates) {
    const secs = Number(candidate);
    if (Number.isFinite(secs) && secs > 0) return nowMs + Math.round(secs * 1000);
  }

  const retryMsRaw = readHeader(error, 'retry-after-ms');
  if (retryMsRaw) {
    const ms = Number(retryMsRaw);
    if (Number.isFinite(ms) && ms > 0) return nowMs + Math.round(ms);
  }

  const retryAfterRaw = readHeader(error, 'retry-after');
  if (retryAfterRaw) {
    const secs = Number(retryAfterRaw);
    if (Number.isFinite(secs) && secs > 0) return nowMs + Math.round(secs * 1000);
    const dateMs = Date.parse(retryAfterRaw);
    if (Number.isFinite(dateMs) && dateMs > nowMs) return dateMs;
  }

  for (const headerName of ['x-codex-primary-reset-at', 'x-codex-secondary-reset-at', 'anthropic-ratelimit-requests-reset', 'anthropic-ratelimit-tokens-reset', 'x-ratelimit-reset']) {
    const raw = readHeader(error, headerName);
    if (!raw) continue;
    const normalized = normalizeResetEpoch(raw, nowMs);
    if (normalized !== undefined && normalized > nowMs) return normalized;
  }

  for (const headerName of ['x-codex-primary-reset-after-seconds', 'x-codex-secondary-reset-after-seconds']) {
    const raw = readHeader(error, headerName);
    if (!raw) continue;
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs > 0) return nowMs + Math.round(secs * 1000);
  }

  for (const headerName of ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens']) {
    const raw = readHeader(error, headerName);
    if (!raw) continue;
    const ms = parseRelativeDurationMs(raw);
    if (ms !== undefined && ms > 0) return nowMs + ms;
  }

  const message = String(error?.message || error?.error?.message || '');
  const delayMatch =
    message.match(/(?:resets?|try again|please retry|retry)\s+(?:in|after)\s+([0-9]+(?:\.[0-9]+)?\s*(?:ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|day|days?))/i) ??
    message.match(/retryDelay[^0-9]*([0-9]+(?:\.[0-9]+)?\s*(?:ms|s))/i);
  if (delayMatch?.[1]) {
    const ms = parseRelativeDurationMs(delayMatch[1]);
    if (ms !== undefined && ms > 0) return nowMs + ms;
  }

  return undefined;
}

/** Classify a provider error into structured usage/rate-limit metadata when applicable. */
export function classifyProviderLimitError(
  error: unknown,
  provider: string,
  nowMs = Date.now(),
): ProviderLimitDetails | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as any;
  const existing = record.limitDetails as Partial<ProviderLimitDetails> | undefined;
  if (existing && (existing.class === 'usage_limit' || existing.class === 'rate_limit')) {
    return {
      class: existing.class,
      code: String(existing.code || existing.class),
      provider: String(existing.provider || provider || 'provider'),
      ...(existing.accountId ? { accountId: String(existing.accountId) } : {}),
      ...(typeof existing.resetAt === 'number' && Number.isFinite(existing.resetAt) ? { resetAt: existing.resetAt } : {}),
    };
  }

  const status = Number(record.status ?? record.statusCode ?? record.response?.status ?? 0);
  if (status === 401 || status === 400 || status === 404 || status === 413 || status === 422) return undefined;

  const code = String(
    record.code ??
    record.error?.code ??
    record.response?.data?.error?.code ??
    record.cause?.code ??
    '',
  ).trim();
  const message = [
    record.message,
    record.error?.message,
    record.response?.data?.error?.message,
    record.cause?.message,
  ]
    .map(part => String(part || '').trim())
    .filter(Boolean)
    .join(' ');

  if (message && NON_LIMIT_PATTERN.test(message)) return undefined;

  const normalizedCode = code.toLowerCase();
  const isUsage =
    HARD_QUOTA_CODES.has(normalizedCode) ||
    USAGE_LIMIT_PATTERN.test(message);
  const isRate =
    !isUsage &&
    (status === 429 ||
      normalizedCode === 'rate_limit_exceeded' ||
      normalizedCode === 'rate_limited' ||
      normalizedCode === 'resource_exhausted' ||
      RATE_LIMIT_PATTERN.test(message));

  if (!isUsage && !isRate) return undefined;

  const resetAt = parseProviderRetryResetAt(record, nowMs);
  return {
    class: isUsage ? 'usage_limit' : 'rate_limit',
    code: code || (isUsage ? 'usage_limit' : 'rate_limit_exceeded'),
    provider: String(provider || 'provider').trim() || 'provider',
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

/** Attach structured `limitDetails` onto a thrown provider error without hiding its original properties. */
export function attachLimitDetailsToError(
  error: unknown,
  provider: string,
  nowMs = Date.now(),
): unknown {
  const details = classifyProviderLimitError(error, provider, nowMs);
  if (!details || !error || typeof error !== 'object') return error;
  const record = error as Record<string, unknown>;
  if (Object.isExtensible(record)) {
    record.limitDetails = details;
    return error;
  }
  const message = String((error as any)?.message || 'Rate limit reached.');
  return Object.assign(new Error(message, { cause: error }), error, { limitDetails: details });
}
