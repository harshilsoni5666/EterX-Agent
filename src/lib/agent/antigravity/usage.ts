import { lstatSync } from 'node:fs';
import path from 'node:path';
import { openReadonlyDatabase } from '../../imports/sqlite-reader';

type Fields = Map<number, Array<number | Uint8Array>>;

function decodeFields(bytes: Uint8Array): Fields {
  let cursor = 0;
  const fields: Fields = new Map();
  const varint = (): bigint => {
    let value = BigInt(0);
    for (let shift = BigInt(0); shift < BigInt(70); shift += BigInt(7)) {
      const byte = bytes[cursor++];
      if (byte === undefined) throw new Error('Truncated Antigravity usage varint.');
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return value;
    }
    throw new Error('Invalid Antigravity usage metadata.');
  };
  const safeNumber = (v: bigint): number => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  };
  while (cursor < bytes.length) {
    const tag = varint();
    const field = Number(tag >> BigInt(3));
    const wire = Number(tag & BigInt(7));
    if (!field || !Number.isSafeInteger(field)) throw new Error('Invalid Antigravity usage field.');
    let value: number | Uint8Array;
    if (wire === 0) value = safeNumber(varint());
    else if (wire === 2 || wire === 1 || wire === 5) {
      const size = wire === 2 ? safeNumber(varint()) : wire === 1 ? 8 : 4;
      if (size > bytes.length - cursor) throw new Error('Truncated Antigravity usage field.');
      value = bytes.subarray(cursor, cursor + size);
      cursor += size;
      if (wire !== 2) continue;
    } else throw new Error('Unknown Antigravity usage encoding.');
    const previous = fields.get(field);
    if (previous) previous.push(value);
    else fields.set(field, [value]);
  }
  return fields;
}

const counts = (fields: Fields, field: number): number => {
  const value = fields.get(field)?.[0];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
};

function message(fields: Fields, field: number) {
  const bytes = fields.get(field)?.[0];
  return bytes instanceof Uint8Array ? decodeFields(bytes) : undefined;
}

function readSessionLog<T>(file: string, read: (db: ReturnType<typeof openReadonlyDatabase>) => T): T | undefined {
  let db: ReturnType<typeof openReadonlyDatabase> | undefined;
  try {
    const parent = lstatSync(path.dirname(file));
    if (!parent.isDirectory() || parent.isSymbolicLink()) return undefined;
    const before = lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink()) return undefined;
    db = openReadonlyDatabase(file);
    try { db.exec?.('PRAGMA busy_timeout = 100'); } catch { /* ignore on older builds */ }
    const after = lstatSync(file);
    if (after.dev !== before.dev || after.ino !== before.ino) return undefined;
    return read(db);
  } catch { return undefined; }
  finally { try { db?.close(); } catch { /* The native log is advisory. */ } }
}

export function antigravityStepIndex(file: string): number {
  return readSessionLog(file, db => {
    const index = db.prepare('SELECT MAX(idx) AS idx FROM steps').get()?.idx;
    return typeof index === 'number' ? index : -1;
  }) ?? -1;
}

export type AntigravityParsedDiagnostic = {
  resetAt?: string;
  resetDelay?: string;
  verificationUrl?: string;
  invalidThinkingSignature: boolean;
  validationRequired: boolean;
  http404: boolean;
  tlsError: boolean;
};

export type AntigravityTurnOutcome = AntigravityParsedDiagnostic & {
  errorPayload?: string;
  reachedModel: boolean;
};

function safeGoogleVerificationUrl(text: string): string | undefined {
  const matches = text.match(/https:\/\/[a-zA-Z0-9.-]+\/[^\s"'<>\\)\uFFFD\x00-\x1f]+/g);
  if (!matches) return undefined;
  for (const raw of matches) {
    const trimmed = raw.replace(/[.,;!?]+$/, '');
    if (trimmed.length > 300 || /(?:access_token|refresh_token|client_secret)=/i.test(trimmed)) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' && (parsed.hostname === 'google.com' || parsed.hostname.endsWith('.google.com'))) {
        return parsed.href;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export function parseAntigravityDiagnostic(payload: string): AntigravityParsedDiagnostic {
  const labeledReset = /(?:quota[_ ]?reset[_ ]?time(?:stamp)?|reset[_ ]?at|reset[_ ]?time)\W*(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/i.exec(payload)?.[1];
  const fallbackReset = /\b(?:QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED)\b/.test(payload)
    ? /(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/.exec(payload)?.[1]
    : undefined;
  const resetCandidate = labeledReset ?? fallbackReset;
  const resetAt = resetCandidate && Number.isFinite(Date.parse(resetCandidate)) ? resetCandidate : undefined;
  const resetDelay = /(?:quota[_ ]?reset[_ ]?delay|retry[_ ]?delay|retry[_ ]?after|resets?\s+(?:in|after))\W*((?:\d+(?:\.\d+)?\s*(?:days?|hours?|minutes?|seconds?|mins?|secs?|hrs?|ms|us|µs|μs|ns|[dhms])\s*)+)/i
    .exec(payload)?.[1]?.trim();

  return {
    resetAt,
    resetDelay,
    verificationUrl: /\bVALIDATION_REQUIRED\b|account\s+validation\s+required/i.test(payload)
      ? safeGoogleVerificationUrl(payload)
      : undefined,
    invalidThinkingSignature: /\bINVALID_THINKING_SIGNATURE\b|invalid(?:ated)?\s+(?:thought|thinking)\s+signature|corrupted\s+thought/i.test(payload),
    validationRequired: /\bVALIDATION_REQUIRED\b|account\s+validation\s+required/i.test(payload),
    http404: /\b(?:HTTP|status(?:_code)?)\s*[:=]?\s*404\b|"code"\s*:\s*404\b|Requested entity was not found/i.test(payload),
    tlsError: /unable to verify|self[- ]signed certificate|unable to get local issuer certificate|x509:|certificate verify failed|UNABLE_TO_VERIFY_LEAF_SIGNATURE/i.test(payload),
  };
}

// Check only the terminal step for an error so recovered turns do not false-fail,
// while scanning the full turn range for reachedModel evidence.
export function readAntigravityTurnOutcome(file: string, after: number): AntigravityTurnOutcome | undefined {
  return readSessionLog(file, db => {
    const modelRow = db.prepare(
      'SELECT 1 AS hit FROM steps WHERE idx > CAST(? AS INTEGER) AND step_type = 15 LIMIT 1',
    ).get(String(after));
    const reachedModel = Boolean(modelRow?.hit);
    const lastRow = db.prepare(
      `SELECT step_type AS type,
       CASE WHEN step_type = 17 THEN substr(step_payload, 1, 16384) END AS payload
       FROM steps WHERE idx > CAST(? AS INTEGER) ORDER BY idx DESC LIMIT 1`,
    ).get(String(after));
    const errorPayload = lastRow?.type === 17
      ? (lastRow.payload instanceof Uint8Array ? new TextDecoder().decode(lastRow.payload) : '')
      : undefined;
    const parsed = errorPayload ? parseAntigravityDiagnostic(errorPayload) : undefined;
    return {
      errorPayload,
      reachedModel,
      resetAt: parsed?.resetAt,
      resetDelay: parsed?.resetDelay,
      verificationUrl: parsed?.verificationUrl,
      invalidThinkingSignature: parsed?.invalidThinkingSignature ?? false,
      validationRequired: parsed?.validationRequired ?? false,
      http404: parsed?.http404 ?? false,
      tlsError: parsed?.tlsError ?? false,
    };
  });
}

// The runtime can stream a service diagnostic as text and still return end_turn.
export function readAntigravityTurnError(file: string, after: number): string | undefined {
  return readAntigravityTurnOutcome(file, after)?.errorPayload;
}

// Reused sessions append metadata to two different tables. Take both cursors
// before dispatch. If a CLI lacks rowids, use only its indexed steps.
export function antigravityUsageBoundary(file: string) {
  return readSessionLog(file, db => {
    const step = db.prepare('SELECT MAX(idx) AS n FROM steps').get()?.n;
    let generation: number | undefined;
    try {
      const value = db.prepare('SELECT MAX(rowid) AS n FROM gen_metadata').get()?.n;
      if (value === null) generation = 0;
      else if (typeof value === 'number' && Number.isSafeInteger(value)) generation = value;
    } catch { /* The generation table is optional. */ }
    if (typeof step === 'number' && Number.isSafeInteger(step)) return { step, generation };
  });
}

// Older ACP responses omit turn token counts. Read just the numeric usage
// fields recorded by the native runtime for this EterX-created conversation.
export function readAntigravityTurnUsage(file: string, after?: ReturnType<typeof antigravityUsageBoundary>) {
  return readSessionLog(file, db => {
    const inTx = (() => {
      try { if (db.exec) { db.exec('BEGIN'); return true; } return false; } catch { return false; }
    })();
    try {
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
      const sources = [
        { table: 'gen_metadata', query: 'SELECT hex(data) AS metadata FROM gen_metadata WHERE length(data) BETWEEN 1 AND 8388608', generated: true },
        { table: 'steps', query: 'SELECT hex(metadata) AS metadata FROM steps WHERE length(metadata) BETWEEN 1 AND 8388608', generated: false },
      ];
      let input = 0;
      let cached = 0;
      let written = 0;
      let reportedRead = false;
      let reportedWrite = false;
      let output = 0;
      let reasoning = 0;
      const seen = new Set<string>();
      for (const source of sources) {
        if (!tables.has(source.table)) continue;
        const cursor = source.generated ? after?.generation : after?.step;
        if (after && cursor === undefined) continue;
        const rows = cursor === undefined ? db.prepare(source.query).iterate()
          : db.prepare(source.query + (source.generated ? ' AND rowid' : ' AND idx') + ' > CAST(? AS INTEGER)').iterate(String(cursor));
        for (const row of rows) {
          const root = decodeFields(Buffer.from(row.metadata, 'hex'));
          const metadata = source.generated ? message(root, 1) : root;
          if (!metadata) continue;
          const usages = [message(metadata, source.generated ? 4 : 9)];
          for (const retry of metadata.get(source.generated ? 17 : 28) || []) {
            if (retry instanceof Uint8Array) usages.push(message(decodeFields(retry), 2));
          }
          for (const usage of usages) {
            if (!usage) continue;
            const identities = [7, 11, 12].flatMap(field => {
              const id = usage.get(field)?.[0];
              return id instanceof Uint8Array && id.length ? [`${field}:${Buffer.from(id).toString('base64')}`] : [];
            });
            const duplicate = identities.some(id => seen.has(id));
            for (const id of identities) seen.add(id);
            if (duplicate) continue;
            const read = counts(usage, 5);
            const write = counts(usage, 4);
            reportedRead ||= usage.has(5);
            reportedWrite ||= usage.has(4);
            const thought = counts(usage, 9);
            const rowOutput = Math.max(counts(usage, 3), thought + counts(usage, 10));
            input += counts(usage, 2) + read + write;
            cached += read;
            written += write;
            output += rowOutput;
            reasoning += Math.min(thought, rowOutput);
          }
        }
      }
      if (input || output) return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output,
        ...(reportedRead ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
        ...(reportedWrite ? { cache_write_tokens: written } : {}),
        completion_tokens_details: { reasoning_tokens: reasoning } };
      return undefined;
    } finally {
      if (inTx) { try { db.exec?.('ROLLBACK'); } catch { /* ignore */ } }
    }
  });
}
