import fs from 'fs-extra';
import path from 'path';
import { getEterxWorkspaceDir } from './storage-paths';
import { serializedToolLength } from './provider-prompt-cache';

const DEFAULT_MAX_TRACE_BYTES = 64 * 1024 * 1024;
const DEFAULT_TRACE_ARCHIVES = 3;
const MAX_PENDING_TRACE_CHARS = 4 * 1024 * 1024;
const TRACE_WRITE_BATCH_CHARS = 256 * 1024;
interface PendingTraceWrite { target: string; jsonLine: string; readable: string; chars: number }
type TraceWriter = {
  pending: PendingTraceWrite[];
  chars: number;
  active: boolean;
  dropped: number;
  sizes?: Map<string, { bytes: number; refreshAt: number }>;
};
// Keep file rotation and appends serialized across API bundles and reloads.
const traceGlobal = globalThis as typeof globalThis & { __eterxTraceWriter?: TraceWriter };
const writer: TraceWriter = traceGlobal.__eterxTraceWriter ??= {
  pending: [], chars: 0, active: false, dropped: 0,
};
const sizes = writer.sizes ??= new Map<string, { bytes: number; refreshAt: number }>();

async function appendTraceBatch(target: string, body: string): Promise<void> {
  const incoming = Buffer.byteLength(body);
  const state = await rotateTraceIfNeeded(target, incoming);
  try {
    try {
      await fs.appendFile(target, body, 'utf8');
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
      await fs.ensureDir(path.dirname(target));
      await fs.appendFile(target, body, 'utf8');
      state.bytes = 0;
    }
    state.bytes += incoming;
  } catch (error) {
    sizes.delete(target);
    throw error;
  }
}

async function drainTraceWrites(): Promise<void> {
  const pendingTraceWrites = writer.pending;
  try {
    while (pendingTraceWrites.length) {
      const first = pendingTraceWrites[0];
      const json: string[] = [];
      const readable: string[] = [];
      let chars = 0;
      // Rotation and writes remain serialized, but a busy group of agents
      // shares directory/stat/append work instead of adding one promise and
      // several filesystem operations per token to an unbounded queue.
      let consumed = 0;
      while (consumed < pendingTraceWrites.length && pendingTraceWrites[consumed].target === first.target && chars < TRACE_WRITE_BATCH_CHARS) {
        const record = pendingTraceWrites[consumed++];
        chars += record.chars;
        json.push(record.jsonLine);
        if (record.readable) readable.push(record.readable);
      }
      pendingTraceWrites.splice(0, consumed);
      writer.chars -= chars;
      if (writer.dropped) {
        json.unshift(`${JSON.stringify({ ts: new Date().toISOString(), kind: 'trace_backpressure', omittedRecords: writer.dropped })}\n`);
        writer.dropped = 0;
      }
      try {
        await appendTraceBatch(first.target, json.join(''));
        if (readable.length) {
          const readableTarget = first.target.replace(/(?:\.jsonl)?$/i, '-readable.md');
          await appendTraceBatch(readableTarget, readable.join(''));
        }
      } catch { /* Diagnostics must never block agent execution or its durable transcript. */ }
    }
  } finally {
    writer.active = false;
  }
}

/**
 * Local JSONL trace sink for debugging every live run.
 * ETERX_TRACE_FILE can override the default project-local path.
 * It is deliberately fire-and-forget and never affects the agent loop.
 */
export function writeRuntimeTrace(kind: string, data: Record<string, unknown>): void {
  if (writer.chars >= MAX_PENDING_TRACE_CHARS || writer.pending.length >= 4096) {
    writer.dropped++;
    return;
  }
  try {
    enqueueTrace(kind, data);
  } catch {
    // A malformed diagnostic payload must not interrupt a live response.
    writer.dropped++;
  }
}

function enqueueTrace(kind: string, data: Record<string, unknown>) {
  const target = String(process.env.ETERX_TRACE_FILE || getEterxWorkspaceDir('logs', 'syn-live.jsonl')).trim();
  const traceData = kind === 'model_request'
    ? redact(process.env.ETERX_TRACE_FULL_PAYLOAD === '1' ? data : summarizeModelRequest(data), false)
    : redact(data, true);
  const record = {
    ts: new Date().toISOString(),
    kind,
    ...traceData,
  };
  const resolvedTarget = path.resolve(target);
  const jsonLine = `${JSON.stringify(record)}\n`;
  const readable = process.env.ETERX_TRACE_READABLE === '1' ? formatReadableRecord(record) : '';

  const chars = jsonLine.length + readable.length;
  if (writer.chars + chars > MAX_PENDING_TRACE_CHARS) {
    writer.dropped++;
    return;
  }
  writer.pending.push({ target: resolvedTarget, jsonLine, readable, chars });
  writer.chars += chars;
  if (writer.active) return;
  writer.active = true;
  // Gather synchronous bursts before the first filesystem operation.
  setImmediate(() => { void drainTraceWrites(); });
}

function summarizeModelRequest(data: Record<string, unknown>): Record<string, unknown> {
  const request = data.request && typeof data.request === 'object'
    ? data.request as Record<string, unknown>
    : data;
  const messages = Array.isArray(request.messages)
    ? request.messages
    : Array.isArray(request.contents)
      ? request.contents
      : Array.isArray(data.contents)
        ? data.contents
        : [];
  const tools = Array.isArray(request.tools)
    ? request.tools
    : Array.isArray(data.tools)
      ? data.tools
      : [];
  const system = request.systemInstruction ?? request.system ?? data.systemInstruction ?? data.system ?? '';
  const scalarKeys = [
    'provider', 'model', 'projectId', 'chatId', 'interaction', 'cacheActive',
    'cachedContent', 'stream', 'toolCount', 'requestId', 'runId',
  ];
  const identity = Object.fromEntries(scalarKeys
    .filter(key => ['string', 'number', 'boolean'].includes(typeof data[key]))
    .map(key => [key, data[key]]));
  const messageStats = requestStats(messages);

  return {
    ...identity,
    fullPayloadCaptured: false,
    requestSummary: {
      requestKeys: Object.keys(request).sort(),
      messageCount: messages.length,
      toolCount: tools.length || Number(data.toolCount) || 0,
      messageTextChars: messageStats.chars,
      systemChars: requestStats(system).chars,
      toolSchemaChars: estimateJsonChars(tools),
      attachmentParts: messageStats.attachments,
    },
  };
}

function requestStats(value: unknown) {
  const seen = new WeakSet<object>();
  const totals = { chars: 0, attachments: 0 };
  const visit = (item: unknown) => {
    if (typeof item === 'string') {
      totals.chars += item.length;
      return;
    }
    if (!item || typeof item !== 'object' || seen.has(item) || ArrayBuffer.isView(item)) return;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    const record = item as Record<string, unknown>;
    if (record.inlineData || record.fileData || record.image_url || record.input_audio) totals.attachments++;
    for (const key in record) {
      if (Object.prototype.hasOwnProperty.call(record, key)) visit(record[key]);
    }
  };
  visit(value);
  return totals;
}

function estimateJsonChars(value: unknown[]): number {
  try {
    return serializedToolLength(value);
  } catch {
    return 0;
  }
}

async function rotateTraceIfNeeded(target: string, incomingBytes: number) {
  const configuredMax = Number(process.env.ETERX_TRACE_MAX_BYTES);
  const maxBytes = Number.isFinite(configuredMax)
    ? Math.max(1024 * 1024, Math.floor(configuredMax))
    : DEFAULT_MAX_TRACE_BYTES;
  const configuredArchives = Number(process.env.ETERX_TRACE_ARCHIVES);
  const archiveCount = Number.isFinite(configuredArchives)
    ? Math.max(1, Math.min(10, Math.floor(configuredArchives)))
    : DEFAULT_TRACE_ARCHIVES;
  // The shared writer serializes appends. Refresh our byte count only to
  // detect external changes or confirm rotation at the size boundary.
  const now = performance.now();
  const cached = sizes.get(target);
  if (cached && cached.refreshAt > now && cached.bytes + incomingBytes <= maxBytes) return cached;
  const current = await fs.stat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  const state = { bytes: current?.size ?? 0, refreshAt: now + 10_000 };
  if (state.bytes && state.bytes + incomingBytes > maxBytes) {
    // Same-directory renames replace old archives without a copy or a
    // recursive removal if an unrelated directory occupies an archive name.
    for (let index = archiveCount - 1; index >= 0; index--) {
      const from = index ? `${target}.${index}` : target;
      const entry = await fs.lstat(from).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (entry?.isFile()) await fs.rename(from, `${target}.${index + 1}`);
    }
    state.bytes = 0;
  }
  if (sizes.size >= 4) sizes.delete(sizes.keys().next().value!);
  sizes.set(target, state);
  return state;
}

function formatReadableRecord(record: Record<string, any>): string {
  const title = String(record.kind || 'runtime_event').replace(/_/g, ' ').toUpperCase();
  const lines = [`\n## ${title} — ${record.ts}\n`];

  if (record.kind === 'model_request') {
    lines.push(`Provider: **${record.provider || 'unknown'}**  `);
    lines.push(`Model: **${record.model || 'unknown'}**\n`);
    lines.push('### Request metrics\n```json\n');
    lines.push(JSON.stringify(record.requestSummary || record.request || {}, null, 2));
    lines.push('\n```\n');
  } else if (record.kind === 'agent_trace') {
    const event = record.event || {};
    lines.push(`Event: **${event.type || 'unknown'}**  `);
    if (event.toolName || event.tool) lines.push(`Tool: **${event.toolName || event.tool}**  `);
    lines.push('\n### Returned / runtime output\n```json\n');
    lines.push(JSON.stringify(event, null, 2));
    lines.push('\n```\n');
  } else if (record.kind === 'synapse_injection') {
    lines.push('### Context injected into the model\n```text\n');
    lines.push(String(record.renderedContext || '(no Synapse context injected)'));
    lines.push('\n```\n');
    lines.push(`State: **${record.state}**, confidence: **${record.confidence}**, selected records: **${record.decisionSurface?.finalCount ?? 0}**\n`);
  } else {
    lines.push('```json\n', JSON.stringify(record, null, 2), '\n```\n');
  }

  return lines.join('');
}

function redact(value: unknown, bounded: boolean, depth = 0): any {
  if (typeof value === 'string') {
    const text = bounded && value.length > 16_000
      ? `${value.slice(0, 12_000)}\n...[${value.length - 14_000} trace chars omitted]...\n${value.slice(-2_000)}`
      : value;
    return text
      .replace(/(AIza[0-9A-Za-z_-]{20,})/g, '[REDACTED_GOOGLE_KEY]')
      .replace(/(sk-[A-Za-z0-9_-]{20,})/g, '[REDACTED_API_KEY]')
      .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED_TOKEN]');
  }
  if (bounded && depth >= 10) return '[TRACE_DEPTH_LIMIT]';
  if (Array.isArray(value)) {
    const length = bounded ? Math.min(100, value.length) : value.length;
    const result = new Array(length);
    for (let index = 0; index < length; index++) result[index] = redact(value[index], bounded, depth + 1);
    if (length < value.length) result.push(`[${value.length - length} trace items omitted]`);
    return result;
  }
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = Object.create(null);
    let count = 0;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (bounded && count++ >= 120) break;
      result[key] = /^(?:api[-_]?key|authorization|access[-_]?token|refresh[-_]?token|secret|password|credential)$/i.test(key)
        ? '[REDACTED_SECRET]'
        : redact((value as Record<string, unknown>)[key], bounded, depth + 1);
    }
    return result;
  }
  return value;
}
