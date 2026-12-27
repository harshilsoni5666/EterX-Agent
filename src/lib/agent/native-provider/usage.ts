import { sanitizedCounts } from './shared';

export type NativeCounts = Record<string, number>;
export type NativeContextReporter = (used?: number, size?: number, usage?: NativeCounts, scope?: 'turn' | 'request') => void;

function count(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) continue;
    const number = Number(value);
    if (Number.isSafeInteger(number) && number >= 0) return number;
  }
}

/** ACP token_usage and cumulativeUsage include cache reads in inputTokens.
 * Legacy Antigravity prompt replies report fresh input separately. A native
 * Gemini promptTokenCount or a gateway prompt_tokens is always inclusive. */
export function acpTokenCounts(raw: any, legacyAntigravity = false): NativeCounts | undefined {
  if (!raw || typeof raw !== 'object') return;
  const read = count(raw.cachedReadTokens, raw.cacheReadTokens, raw.cacheReadInputTokens, raw.cachedInputTokens, raw.cached_tokens,
    raw.cachedContentTokenCount, raw.cache_read_input_tokens, raw.cached_read_tokens, raw.cached_input_tokens,
    raw.prompt_tokens_details?.cached_tokens, raw.prompt_token_details?.cached_tokens,
    raw.input_tokens_details?.cached_tokens, raw.input_token_details?.cached_tokens,
    raw.cache_read_tokens, raw.cachedTokens, raw.inputTokensDetails?.cachedTokens);
  const shortWrite = count(raw.cache_creation?.ephemeral_5m_input_tokens);
  const longWrite = count(raw.cache_creation?.ephemeral_1h_input_tokens);
  const write = count(raw.cachedWriteTokens, raw.cacheWriteTokens, raw.cacheCreationTokens, raw.cacheCreationInputTokens, raw.cache_write_tokens,
    raw.cache_creation_input_tokens, raw.cached_write_tokens, raw.prompt_tokens_details?.cache_write_tokens,
    raw.input_tokens_details?.cache_write_tokens, raw.input_token_details?.cache_write_tokens,
    shortWrite !== undefined || longWrite !== undefined ? (shortWrite ?? 0) + (longWrite ?? 0) : undefined);
  const inclusive = count(raw.prompt_tokens, raw.promptTokens, raw.promptTokenCount, raw.totalInputTokens);
  const input = count(raw.inputTokens, raw.input_tokens);
  const thought = count(raw.thoughtTokens, raw.reasoningTokens, raw.thinkingTokens, raw.thoughtsTokenCount, raw.reasoning_tokens,
    raw.output_tokens_details?.reasoning_tokens, raw.completion_tokens_details?.reasoning_tokens);
  const visible = count(raw.candidatesTokenCount);
  const output = count(raw.outputTokens, raw.completionTokens, raw.output_tokens, raw.completion_tokens)
    ?? (visible === undefined ? undefined : visible + (thought ?? 0));
  const total = count(raw.totalTokens, raw.total_tokens, raw.totalTokenCount);
  let prompt = inclusive ?? input;
  if (inclusive === undefined && input !== undefined) {
    if (raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null || longWrite !== undefined || shortWrite !== undefined
      || raw.cacheReadInputTokens != null || raw.cacheCreationInputTokens != null) {
      prompt = input + (read ?? 0) + (write ?? 0);
    } else if (legacyAntigravity && raw.inputTokens != null) {
      // Some newer servers also return an inclusive legacy count. When a
      // complete total disambiguates the two, use the provider's arithmetic.
      prompt = output !== undefined && total === input + output
        ? input
        : output !== undefined && total === input + (read ?? 0) + output
          ? input + (read ?? 0)
          : input + (read ?? 0) + (write ?? 0);
    }
  }
  if (prompt === undefined && total !== undefined && output !== undefined && total >= output) prompt = total - output;
  return sanitizedCounts({
    prompt_tokens: prompt, completion_tokens: output, total_tokens: total,
    cached_tokens: read,
    cacheWriteLongTokens: longWrite,
    cache_write_tokens: write !== undefined && prompt !== undefined
      ? Math.min(write, Math.max(0, prompt - (read ?? 0))) : write,
    reasoning_tokens: thought,
  });
}

function totalOf(row: NativeCounts): number | undefined {
  return row.total_tokens ?? (row.prompt_tokens !== undefined && row.completion_tokens !== undefined
    ? row.prompt_tokens + row.completion_tokens : undefined);
}

/** Combine alternate reports of the same calls only when their inputs match. */
export function mergeNativeTotals(preferred?: NativeCounts, fallback?: NativeCounts): NativeCounts | undefined {
  if (!preferred || !fallback) return preferred ?? fallback;
  const sameInput = preferred.prompt_tokens !== undefined ? preferred.prompt_tokens === fallback.prompt_tokens
    : preferred.total_tokens !== undefined && preferred.total_tokens === totalOf(fallback);
  if (!sameInput) return preferred;
  const merged = { ...fallback, ...preferred };
  if (preferred.cache_measured_input_tokens !== undefined && fallback.cached_tokens !== undefined &&
    (fallback.cache_measured_input_tokens ?? fallback.prompt_tokens) > preferred.cache_measured_input_tokens) {
    merged.cached_tokens = fallback.cached_tokens;
    if (fallback.cache_measured_input_tokens === undefined) delete merged.cache_measured_input_tokens;
    else merged.cache_measured_input_tokens = fallback.cache_measured_input_tokens;
  } else if (preferred.cached_tokens !== undefined && preferred.cache_measured_input_tokens === undefined) {
    delete merged.cache_measured_input_tokens;
  }
  return merged;
}

/** Keep the measured denominator with partial cache reports. A call with no
 * cache details contributes to input totals, never to the cache miss count. */
export function sumNativeCalls(before?: NativeCounts, next?: NativeCounts): NativeCounts | undefined {
  if (!before || !next) return before ?? next;
  const total: NativeCounts = {};
  for (const key of Object.keys(before)) {
    if (next[key] !== undefined) total[key] = before[key] + next[key];
  }
  const a = totalOf(before), b = totalOf(next);
  if (a !== undefined && b !== undefined) total.total_tokens = a + b;
  if (total.prompt_tokens !== undefined && (before.cached_tokens !== undefined || next.cached_tokens !== undefined)) {
    const covered = (row: NativeCounts) => row.cached_tokens === undefined ? 0 : row.cache_measured_input_tokens ?? row.prompt_tokens;
    const measured = covered(before) + covered(next);
    total.cached_tokens = Math.min(measured, (before.cached_tokens ?? 0) + (next.cached_tokens ?? 0));
    if (measured < total.prompt_tokens) total.cache_measured_input_tokens = measured;
  }
  if (before.cache_write_tokens !== undefined || next.cache_write_tokens !== undefined) {
    total.cache_write_tokens = (before.cache_write_tokens ?? 0) + (next.cache_write_tokens ?? 0);
  }
  return total;
}

/** Subtract only comparable session counters. Missing baselines, resets, or
 * a stale final snapshot must fall back to the current prompt's own usage. */
export function nativeTurnDelta(current?: NativeCounts, previous?: NativeCounts): NativeCounts | undefined {
  if (!current || !previous) return;
  const delta: NativeCounts = {};
  for (const [key, value] of Object.entries(current)) {
    if (previous[key] === undefined) continue;
    if (value < previous[key]) return;
    delta[key] = value - previous[key];
  }
  if (!(delta.prompt_tokens > 0 || delta.total_tokens > 0)) return;
  if (delta.cache_measured_input_tokens > delta.prompt_tokens) delete delta.cache_measured_input_tokens;
  if (delta.cached_tokens > (delta.cache_measured_input_tokens ?? delta.prompt_tokens)) delete delta.cached_tokens;
  if (delta.cache_write_tokens > delta.prompt_tokens - (delta.cached_tokens ?? 0)) delete delta.cache_write_tokens;
  return delta;
}

/** Never add a session total to its constituent calls or to a legacy reply.
 * Context occupancy is absolute, token spend is scoped to this EterX turn. */
export function createAcpUsageTracker(onContext: NativeContextReporter) {
  let cumulative: NativeCounts | undefined;
  let resumed = false;
  let baseline: NativeCounts | undefined;
  let snapshot: NativeCounts | undefined;
  let calls: NativeCounts | undefined;
  let promptCalls: NativeCounts | undefined;
  let used: number | undefined, size: number | undefined;
  let latest: NativeCounts | undefined;
  return {
    resume(previous?: NativeCounts) { resumed = true; baseline = previous; },
    snapshot() {
      // A session update can precede the final call's receipt. Carrying that
      // stale baseline forward would charge the last call again next turn.
      const latestTotal = calls && totalOf(calls);
      const sessionTotal = cumulative && totalOf(cumulative);
      if (latestTotal !== undefined && sessionTotal !== undefined && latestTotal > sessionTotal) return;
      if (calls && cumulative && calls.prompt_tokens > cumulative.prompt_tokens) return;
      return snapshot;
    },
    update(update: any) {
      if (update?.sessionUpdate === 'token_usage') {
        const usage = acpTokenCounts(update.usage ?? update.tokenUsage ?? update);
        if (!usage) return;
        promptCalls = sumNativeCalls(promptCalls, usage);
        latest = usage;
        // A token update may cover internal calls. Never use its total for
        // the context gauge. Only usage_update.used measures that window.
        onContext(used, size, latest, 'request');
      } else if (update?.sessionUpdate === 'usage_update') {
        if (update.used !== undefined) used = count(update.used);
        if (update.size !== undefined) size = count(update.size);
        if (update.cumulativeUsage !== undefined) {
          snapshot = mergeNativeTotals(acpTokenCounts(update.cumulativeUsage), snapshot);
          cumulative = resumed ? nativeTurnDelta(snapshot, baseline) : snapshot;
        }
        if (update.used !== undefined || update.size !== undefined || update.cumulativeUsage !== undefined) {
          onContext(used, size, latest ?? cumulative, latest ? 'request' : 'turn');
        }
      }
    },
    finishPrompt(legacy?: NativeCounts) {
      calls = sumNativeCalls(calls, mergeNativeTotals(promptCalls, legacy));
      promptCalls = undefined;
    },
    totals() {
      const combined = sumNativeCalls(calls, promptCalls);
      if (!combined || !cumulative) return cumulative ?? combined;
      // Some clients deliver a final delta after their last session update.
      const callsTotal = totalOf(combined), sessionTotal = totalOf(cumulative);
      if (callsTotal !== undefined && sessionTotal !== undefined && callsTotal > sessionTotal) return combined;
      if (combined.prompt_tokens > cumulative.prompt_tokens) return combined;
      return mergeNativeTotals(cumulative, combined);
    },
  };
}
