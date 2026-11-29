import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { getEterxDataDir } from '../agent/storage-paths';
import { openApplicationDatabase } from '../imports/sqlite-reader';
import { captureAnalyticsBatch, readPostHogConfig, type PostHogCaptureEvent } from '../telemetry/posthog';
import { formatEventId, isObject } from '../telemetry/protocol';
import { FEEDBACK_EVENT, FEEDBACK_IMAGE_EVENT, FEEDBACK_IMAGE_PART_SIZE, FEEDBACK_SCHEMA, feedbackImagePart, type FeedbackStatus } from './protocol';

export type FeedbackDraft = {
  id: string;
  version: string;
  platform: 'win32' | 'darwin' | 'linux' | 'other';
  description: string;
  images: { base64: string; length: number; sha256: string }[];
};

type Job = { id: string; at: number; body: string; mask: number; attempts: number; lease: string };
type Outcome = { status: FeedbackStatus; mask: number; attempts: number; next: number };
const dbFile = () => path.join(getEterxDataDir(), 'feedback', 'outbox.sqlite');
const state = (globalThis as typeof globalThis & { __eterxFeedbackDelivery?: {
  store?: ReturnType<typeof openFeedbackStore>;
  timer?: ReturnType<typeof setTimeout>;
  wakesAt?: number;
  sending?: boolean;
} }).__eterxFeedbackDelivery ??= {};

function openFeedbackStore() {
  const file = dbFile();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = openApplicationDatabase(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, body TEXT, status TEXT NOT NULL DEFAULT 'queued',
      mask INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, next INTEGER NOT NULL,
      lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS feedback_due ON reports(status, next);
    CREATE INDEX IF NOT EXISTS feedback_created ON reports(at);`);
  const byId = db.prepare('SELECT status FROM reports WHERE id = ?');
  const recent = db.prepare('SELECT count(*) AS count FROM reports WHERE at >= ?');
  const queued = db.prepare("SELECT count(*) AS count FROM reports WHERE status = 'queued'");
  const purge = db.prepare("DELETE FROM reports WHERE status != 'queued' AND at < ?");
  const insert = db.prepare('INSERT INTO reports (id, at, body, next) VALUES (?, ?, ?, ?)');
  const due = db.prepare("SELECT id, at, body, mask, attempts FROM reports WHERE status = 'queued' AND next <= ? AND lease_until <= ? ORDER BY next, at LIMIT 1");
  const reserve = db.prepare("UPDATE reports SET lease = ?, lease_until = ? WHERE id = ?");
  const settle = db.prepare(`UPDATE reports SET status = ?, mask = ?, attempts = ?, next = ?, lease = NULL, lease_until = 0,
    body = CASE WHEN ? = 'queued' THEN body ELSE NULL END WHERE id = ? AND lease = ?`);
  const next = db.prepare("SELECT min(max(next, lease_until)) AS due FROM reports WHERE status = 'queued'");

  function transaction<T>(operation: () => T) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = operation();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    status(id: string): FeedbackStatus | undefined {
      const value = byId.get(id)?.status;
      return value === 'queued' || value === 'sent' || value === 'failed' ? value : undefined;
    },
    save(draft: FeedbackDraft): FeedbackStatus | 'limit' {
      return transaction(() => {
        const existing = this.status(draft.id);
        if (existing) return existing;
        const now = Date.now();
        purge.run(now - 30 * 86_400_000);
        if (Number(queued.get()?.count) >= 20 || Number(recent.get(now - 10 * 60_000)?.count) >= 8) return 'limit';
        insert.run(draft.id, now, JSON.stringify(draft), now);
        return 'queued';
      });
    },
    claim(now: number): Job | undefined {
      return transaction(() => {
        const row = due.get(now, now) as Omit<Job, 'lease'> | undefined;
        if (!row) return;
        const lease = randomUUID();
        reserve.run(lease, now + 60_000, row.id);
        return { ...row, lease };
      });
    },
    settle(job: Job, outcome: Outcome) {
      settle.run(outcome.status, outcome.mask, outcome.attempts, outcome.next, outcome.status, job.id, job.lease);
    },
    nextAt(): number | undefined {
      const value = next.get()?.due;
      return typeof value === 'number' ? value : undefined;
    },
  };
}

const store = () => state.store ??= openFeedbackStore();

function stableId(job: Job, item: string) {
  const bytes = createHash('sha256').update(JSON.stringify([job.id, item])).digest().subarray(0, 16);
  bytes.writeUIntBE(job.at, 0, 6);
  bytes[6] = (bytes[6] & 15) | 112;
  bytes[8] = (bytes[8] & 63) | 128;
  return formatEventId(bytes.toString('hex'));
}

function captureEvent(job: Job, draft: FeedbackDraft, index?: number): PostHogCaptureEvent {
  const common = { feedbackSchema: FEEDBACK_SCHEMA, reportId: job.id, reportedAt: job.at, $geoip_disable: true };
  let properties: Record<string, unknown>;
  if (index === undefined) {
    properties = { ...common, description: draft.description, appVersion: draft.version, platform: draft.platform,
      screenshotCount: draft.images.length };
  } else {
    const image = draft.images[index];
    properties = { ...common, imageIndex: index, imageLength: image.length, imageSha256: image.sha256 };
    for (let offset = 0, part = 0; offset < image.base64.length; offset += FEEDBACK_IMAGE_PART_SIZE, part++) {
      properties[feedbackImagePart(part)] = image.base64.slice(offset, offset + FEEDBACK_IMAGE_PART_SIZE);
    }
  }
  return {
    uuid: stableId(job, index === undefined ? 'report' : 'image:' + index),
    event: index === undefined ? FEEDBACK_EVENT : FEEDBACK_IMAGE_EVENT,
    distinct_id: 'feedback:' + job.id,
    timestamp: new Date(job.at).toISOString(),
    options: { process_person_profile: false, disable_skew_correction: true },
    properties,
  };
}

function retry(job: Job, mask: number, hint?: string): Outcome {
  const attempts = job.attempts + 1;
  const now = Date.now();
  const after = hint && /^\d+$/.test(hint) ? Number(hint) * 1_000 : Date.parse(hint ?? '') - now;
  const backoff = Math.min(5 * 60_000, 4_000 * 2 ** Math.min(attempts - 1, 8));
  const wait = Math.max(Math.round(backoff * (0.8 + Math.random() * 0.4)),
    Number.isFinite(after) ? Math.min(after, 86_400_000) : 0);
  return { status: 'queued', mask, attempts, next: now + wait };
}

async function send(job: Job): Promise<Outcome> {
  const config = readPostHogConfig();
  if (!config) return retry(job, job.mask);
  const draft = JSON.parse(job.body) as FeedbackDraft;
  const missing = draft.images.flatMap((_, index) => job.mask & (1 << index) ? [] : [index]);
  const events = missing.length ? missing.map(index => captureEvent(job, draft, index)) : [captureEvent(job, draft)];
  const receipt = await captureAnalyticsBatch(config, {
    requestId: stableId(job, missing.length ? 'request:images' : 'request:report'),
    attempts: job.attempts + 1, events,
  }, AbortSignal.timeout(15_000), 'eterx-feedback/1.0.0');
  const failed: Outcome = { status: 'failed', mask: job.mask, attempts: 0, next: 0 };
  if (receipt.failure && /^http_4\d\d$/.test(receipt.failure) &&
      !['http_404', 'http_408', 'http_429'].includes(receipt.failure)) return failed;
  let mask = job.mask;
  let accepted = 0;
  for (const [position, event] of events.entries()) {
    const result = receipt.results?.[event.uuid];
    if (!isObject(result)) continue;
    if (result.result === 'drop') return failed;
    if (result.result !== 'ok' && result.result !== 'warning') continue;
    accepted++;
    if (missing.length) mask |= 1 << missing[position];
  }
  if (accepted < events.length) return retry(job, mask, receipt.retryAfter);
  // Publish the inbox row only after every screenshot is acknowledged.
  return { status: missing.length ? 'queued' : 'sent', mask, attempts: 0, next: Date.now() };
}

function wake(at: number) {
  if (state.sending || (state.wakesAt !== undefined && at >= state.wakesAt)) return;
  clearTimeout(state.timer);
  state.wakesAt = at;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    state.wakesAt = undefined;
    void deliver();
  }, Math.max(10, at - Date.now()));
  state.timer.unref();
}

async function deliver() {
  if (state.sending) return;
  state.sending = true;
  let next: number | undefined;
  try {
    const queue = store();
    const job = queue.claim(Date.now());
    if (job) {
      const outcome = await send(job).catch(() => retry(job, job.mask));
      queue.settle(job, outcome);
    }
    next = queue.nextAt();
  } catch {
    next = Date.now() + 30_000;
  } finally {
    state.sending = false;
    if (next !== undefined) wake(next);
  }
}

export function initializeFeedbackDelivery() {
  if (process.env.NEXT_PHASE !== 'phase-production-build' && existsSync(dbFile())) wake(Date.now());
}

export function enqueueFeedback(draft: FeedbackDraft) {
  const status = store().save(draft);
  if (status === 'queued') wake(Date.now());
  return status;
}

export function feedbackStatus(id: string) {
  return existsSync(dbFile()) ? store().status(id) : undefined;
}
