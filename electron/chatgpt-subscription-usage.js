const { Transform } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');

const MAX_EVENT_LENGTH = 1024 * 1024;
const MAX_ERROR_LENGTH = 64 * 1024;

function parseNumberHeader(headers, name) {
  const raw = headers?.get?.(name);
  if (raw === null || raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function parseResetMs(value, nowMs = Date.now()) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function formatPlanLabel(raw) {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  if (!clean) return undefined;
  switch (clean) {
    case 'free': return 'Free';
    case 'go': return 'Go';
    case 'plus': return 'Plus';
    case 'pro': return 'Pro 200';
    case 'prolite': return 'Pro 100';
    case 'promax': return 'Pro 500';
    case 'team': return 'Team';
    case 'business':
    case 'self_serve_business_usage_based': return 'Business';
    case 'enterprise':
    case 'ent26':
    case 'enterprise_cbp_usage_based': return 'Enterprise';
    case 'edu': return 'Edu';
    case 'edu_plus': return 'Edu Plus';
    case 'edu_pro': return 'Edu Pro';
    case 'unknown': return 'ChatGPT Subscription';
    default: return clean.charAt(0).toUpperCase() + clean.slice(1);
  }
}

function usageWindowsFromHeaders(headers, nowMs = Date.now()) {
  if (!headers || typeof headers.get !== 'function') return null;
  const windows = [];
  const planType = headers.get('x-codex-plan-type');
  const extract = (id, prefix, fallbackKind, fallbackLabel, fallbackMins) => {
    const used = parseNumberHeader(headers, `${prefix}-used-percent`);
    if (used === undefined) return;
    const windowMins = parseNumberHeader(headers, `${prefix}-window-minutes`) ?? fallbackMins;
    const resetAtHeader = parseResetMs(headers.get(`${prefix}-reset-at`), nowMs);
    const resetAfterSecs = parseNumberHeader(headers, `${prefix}-reset-after-seconds`);
    const resetsAt = resetAtHeader
      ?? (resetAfterSecs !== undefined && resetAfterSecs > 0 ? nowMs + Math.round(resetAfterSecs * 1000) : undefined);
    const kind = windowMins >= 30 * 24 * 60 ? 'monthly' : windowMins >= 7 * 24 * 60 ? 'weekly' : fallbackKind;
    const label = kind === 'monthly' ? 'Monthly' : kind === 'weekly' ? 'Weekly' : fallbackLabel;
    windows.push({
      id,
      kind,
      label,
      usedPercent: Math.round(Math.min(100, Math.max(0, used)) * 10) / 10,
      windowDurationMins: windowMins,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  };
  const isMonthly = typeof planType === 'string' && ['free', 'go'].includes(planType.trim().toLowerCase());
  extract('primary', 'x-codex-primary', isMonthly ? 'monthly' : 'session', isMonthly ? 'Monthly' : 'Session', isMonthly ? 30 * 24 * 60 : 5 * 60);
  extract('secondary', 'x-codex-secondary', 'weekly', 'Weekly', 7 * 24 * 60);

  if (windows.length === 0) {
    const remReq = parseNumberHeader(headers, 'x-ratelimit-remaining-requests');
    const limReq = parseNumberHeader(headers, 'x-ratelimit-limit-requests');
    if (remReq !== undefined && limReq !== undefined && limReq > 0) {
      const used = Math.min(100, Math.max(0, ((limReq - remReq) / limReq) * 100));
      windows.push({
        id: 'requests',
        kind: 'session',
        label: 'Request quota',
        usedPercent: Math.round(used * 10) / 10,
      });
    }
  }

  const planLabel = formatPlanLabel(planType);
  if (windows.length === 0 && !planLabel) return null;
  return { windows, planLabel };
}

function resetAtFromError(payload, nowMs = Date.now()) {
  const candidates = [
    payload?.response?.error?.resets_at,
    payload?.error?.resets_at,
    payload?.detail?.resets_at,
    payload?.resets_at,
  ];
  for (const value of candidates) {
    const parsed = parseResetMs(value, nowMs);
    if (parsed !== undefined && parsed > nowMs) return parsed;
  }
  const secondsCandidates = [
    payload?.response?.error?.resets_in_seconds,
    payload?.error?.resets_in_seconds,
    payload?.detail?.resets_in_seconds,
    payload?.resets_in_seconds,
  ];
  for (const value of secondsCandidates) {
    const secs = Number(value);
    if (Number.isFinite(secs) && secs > 0) return nowMs + Math.round(secs * 1000);
  }
  return undefined;
}

function usageFromError(payload) {
  const code = payload?.response?.error?.code
    ?? payload?.error?.code ?? payload?.detail?.code ?? payload?.code
    ?? (typeof payload?.error === 'string' ? payload.error : undefined);
  switch (code) {
    case 'subscription_sharing_usage_limit_exceeded':
    case 'subscription_sharing_workplace_individual_usage_limit_exceeded':
      return 'plan-limit';
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
    case 'subscription_sharing_v2_user_unavailable':
      return 'unavailable';
    case 'subscription_sharing_user_not_eligible':
    case 'subscription_sharing_v2_user_not_eligible':
    case 'subscription_sharing_v2_client_not_enabled':
    case 'subscription_sharing_v2_route_not_supported':
    case 'subscription_sharing_route_not_supported':
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context':
      return 'ineligible';
    default: {
      const msg = String(payload?.response?.error?.message ?? payload?.error?.message ?? payload?.detail?.message ?? '');
      if (/has reached their Subscription Sharing usage limit/i.test(msg)) return 'plan-limit';
      return null;
    }
  }
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function usageFromEvent(frame) {
  const event = /^event: ?([^\r\n]+)$/m.exec(frame)?.[1];
  if (event === 'response.completed') return { status: 'completed' };
  if (event && event !== 'response.failed' && event !== 'error' && event !== 'message') return null;
  if (frame.length > MAX_EVENT_LENGTH) return null;

  const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).replace(/^ /, '')).join('\n');
  const payload = parseJson(data);
  if (payload?.type === 'response.completed') return { status: 'completed' };
  const status = usageFromError(payload);
  if (!status) return null;
  const resetsAt = resetAtFromError(payload);
  return { status, ...(resetsAt !== undefined ? { resetsAt } : {}) };
}

function observeEvents(report) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let discardFrame = false;
  let reported = false;

  // Observe terminal events without rewriting the stream or retaining model output.
  return new Transform({
    transform(chunk, _encoding, done) {
      if (!reported) {
        buffer += decoder.write(chunk);
        let offset = 0;
        for (const match of buffer.matchAll(/\r?\n\r?\n/g)) {
          const outcome = discardFrame ? null : usageFromEvent(buffer.slice(offset, match.index));
          offset = match.index + match[0].length;
          discardFrame = false;
          if (outcome?.status) {
            reported = true;
            report(outcome.status, outcome);
            break;
          }
        }
        buffer = reported ? '' : buffer.slice(offset);
        if (buffer.length > MAX_EVENT_LENGTH) {
          discardFrame = true;
          buffer = buffer.slice(-3);
        }
      }
      done(null, chunk);
    },
    flush(done) {
      if (!reported && !discardFrame) {
        buffer += decoder.end();
        if (buffer.trim()) {
          const outcome = usageFromEvent(buffer);
          if (outcome?.status) {
            reported = true;
            report(outcome.status, outcome);
          }
        }
      }
      done();
    },
  });
}

function observeError(report, fallback) {
  const chunks = [];
  let length = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      length += chunk.length;
      if (length <= MAX_ERROR_LENGTH) chunks.push(chunk);
      done(null, chunk);
    },
    flush(done) {
      const payload = length <= MAX_ERROR_LENGTH
        ? parseJson(Buffer.concat(chunks).toString('utf8'))
        : null;
      const status = (payload ? usageFromError(payload) : null) ?? fallback;
      const resetsAt = payload ? resetAtFromError(payload) : undefined;
      if (status) report(status, resetsAt !== undefined ? { resetsAt } : undefined);
      done();
    },
  });
}

function observeChatGptUsage(response, report) {
  const contentType = response.headers.get('content-type')?.split(';')[0].trim();
  if (response.ok && contentType === 'text/event-stream') return observeEvents(report);
  const fallback = response.status === 429 ? 'rate-limited' : null;
  if (!response.ok && response.body && contentType && /(?:\/|\+)json$/i.test(contentType)) {
    return observeError(report, fallback);
  }
  if (fallback) report(fallback);
  return null;
}

module.exports = { observeChatGptUsage, usageWindowsFromHeaders, formatPlanLabel };
