import fs from 'node:fs';
import path from 'node:path';
import { openApplicationDatabase } from './imports/sqlite-reader';
import { parseChatJson, traceBlocks } from './chat-json';

export interface SqliteChatMeta {
  version: number;
  savedAt: number;
  lastMutationId?: string;
  sourceSignature?: string;
}

export interface StreamedSnapshotResult extends SqliteChatMeta {
  chats: unknown[];
}

export interface SqliteChatRowInput {
  chat: any;
  summary: any;
  position: number;
  changedAt: number;
  /** Only a header changed. Keep this many existing payload traces verbatim. */
  retainedTraceCount?: number;
}

type SqliteDb = ReturnType<typeof openApplicationDatabase>;
type SidebarProjection = (chat: any) => any;

export async function streamReadSnapshotFile(
  filePath: string,
  onChat?: (rawChat: unknown) => void,
): Promise<StreamedSnapshotResult> {
  const stream = fs.createReadStream(filePath, { highWaterMark: 512 * 1024 });
  const raw = await parseChatJson(stream as AsyncIterable<Buffer>, onChat);
  if (!Array.isArray(raw.chats)) throw new SyntaxError('Missing chat list in snapshot');
  return {
    version: Number.isFinite(raw.version) ? raw.version : 1,
    savedAt: Number.isFinite(raw.savedAt) ? Math.max(0, raw.savedAt) : 0,
    ...(typeof raw.lastMutationId === 'string' && raw.lastMutationId
      ? { lastMutationId: raw.lastMutationId.slice(0, 200) } : {}),
    chats: raw.chats,
  };
}

function initChatSchema(db: SqliteDb): void {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA journal_size_limit = 16777216;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      position INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      changed_at INTEGER NOT NULL,
      summary_json TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chats_changed_at_idx ON chats(changed_at);
    CREATE TABLE IF NOT EXISTS chat_blocks (
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      seq INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (chat_id, kind, seq)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS chat_order (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      position INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_order_position ON chat_order(position);
  `);
  // Upgrade the original SQLite layout without copying its transcript blobs.
  // Moving a chat to the front should only touch small index rows.
  db.exec(`INSERT OR IGNORE INTO chat_order(chat_id, position)
    SELECT id, position FROM chats WHERE id NOT IN (SELECT chat_id FROM chat_order)`);
}

function readMetaFromDb(db: SqliteDb): SqliteChatMeta {
  const map = new Map<string, string>();
  for (const row of db.prepare('SELECT key, value FROM meta').all()) map.set(String(row.key), String(row.value));
  const version = Number(map.get('version'));
  const savedAt = Number(map.get('savedAt'));
  if (!Number.isFinite(version) || version <= 0 || !Number.isFinite(savedAt) || savedAt < 0) {
    throw new Error('Missing or invalid SQLite chat revision. Chat history was left unchanged.');
  }
  const lastMutationId = map.get('lastMutationId');
  const sourceSignature = map.get('sourceSignature');
  return { version, savedAt, ...(lastMutationId ? { lastMutationId } : {}), ...(sourceSignature ? { sourceSignature } : {}) };
}

function writeMetaToDb(db: SqliteDb, meta: SqliteChatMeta): void {
  const upsert = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  upsert.run('version', String(meta.version));
  upsert.run('savedAt', String(meta.savedAt));
  upsert.run('lastMutationId', meta.lastMutationId ?? '');
  if (meta.sourceSignature !== undefined) upsert.run('sourceSignature', meta.sourceSignature);
}

function orderedIds(db: SqliteDb): string[] {
  return db.prepare('SELECT chat_id FROM chat_order ORDER BY position').all().map(row => String(row.chat_id));
}

// Original SQLite rows contain an array. Segmented rows contain its exact
// length instead, so a missing block cannot silently turn into a shorter chat.
function decodeChat(db: SqliteDb, id: string, raw: string, kind: 'summary' | 'payload', sidebar?: SidebarProjection): any {
  const chat = JSON.parse(raw);
  if (chat?.id !== id) throw new Error('Mismatched SQLite chat record.');
  if (Array.isArray(chat.logs)) delete chat.logs;
  if (Array.isArray(chat.messages)) delete chat.messages;
  if (Array.isArray(chat.traceLogs)) return sidebar ? sidebar(chat) : chat;
  const count = chat.traceLogs;
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid SQLite chat trace count.');
  const preview = chat._sidebarTraces;
  delete chat._sidebarTraces;
  if (sidebar && Array.isArray(preview)) return { ...chat, traceLogs: preview };
  const logs: any[] = [];
  let seq = 0;
  if (count > 0) {
    const statement = db.prepare('SELECT seq, data FROM chat_blocks WHERE chat_id = ? AND kind = ? ORDER BY seq');
    for (const row of statement.iterate(id, kind)) {
      if (row.seq !== seq++) throw new Error('Missing SQLite chat block.');
      const entries = JSON.parse(row.data);
      if (!Array.isArray(entries)) throw new Error('Invalid SQLite chat block.');
      for (const entry of entries) logs.push(entry);
    }
  }
  if (logs.length !== count) throw new Error('Incomplete SQLite chat transcript.');
  chat.traceLogs = logs;
  return sidebar ? sidebar(chat) : chat;
}

function readById(db: SqliteDb, id: string): any | null {
  // Keep this cursor open until the last block is decoded. The implicit
  // read transaction then sees the same revision for the header and blocks.
  for (const row of db.prepare('SELECT payload_json FROM chats WHERE id = ?').iterate(id)) {
    return decodeChat(db, id, row.payload_json, 'payload');
  }
  return null;
}

function* readChats(db: SqliteDb, summary: boolean, since?: number, sidebar?: SidebarProjection): Generator<any> {
  const kind = summary ? 'summary' : 'payload';
  // Keep large JSON values out of the sort on a reconnect. The open
  // history transaction pins the same snapshot for IDs, headers and blocks.
  if (since !== undefined) {
    const changed = db.prepare(`
      SELECT c.id FROM chats c INDEXED BY chats_changed_at_idx
      CROSS JOIN chat_order o ON o.chat_id = c.id
      WHERE c.changed_at > ? ORDER BY o.position
    `);
    const header = db.prepare(`SELECT ${kind}_json AS data FROM chats WHERE id = ?`);
    for (const row of changed.iterate(since)) {
      const current = header.get(row.id);
      if (!current) throw new Error('Missing SQLite chat header.');
      yield decodeChat(db, row.id, current.data, kind, summary ? sidebar : undefined);
    }
    return;
  }
  const query = db.prepare(`
    SELECT c.id, c.${kind}_json AS data FROM chat_order o INDEXED BY chat_order_position
    CROSS JOIN chats c ON c.id = o.chat_id ORDER BY o.position
  `);
  for (const row of query.iterate()) {
    yield decodeChat(db, row.id, row.data, kind, summary ? sidebar : undefined);
  }
}

function rowWriter(db: SqliteDb, sidebar?: SidebarProjection) {
  const save = db.prepare(`
    INSERT INTO chats (id, position, updated_at, changed_at, summary_json, payload_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET position = excluded.position, updated_at = excluded.updated_at,
      changed_at = excluded.changed_at, summary_json = excluded.summary_json, payload_json = excluded.payload_json
  `);
  const position = db.prepare(`
    INSERT INTO chat_order (chat_id, position) VALUES (?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET position = excluded.position WHERE position <> excluded.position
  `);
  const putBlock = db.prepare(`
    INSERT INTO chat_blocks (chat_id, kind, seq, data) VALUES (?, ?, ?, ?)
    ON CONFLICT(chat_id, kind, seq) DO UPDATE SET data = excluded.data WHERE data <> excluded.data
  `);
  const trim = db.prepare('DELETE FROM chat_blocks WHERE chat_id = ? AND kind = ? AND seq >= ?');
  function replaceBlocks(id: string, kind: string, blocks: Iterable<string>) {
    let seq = 0;
    for (const block of blocks) putBlock.run(id, kind, seq++, block);
    trim.run(id, kind, seq);
  }
  function previewTraces(summary: any) {
    if (!sidebar) return undefined;
    const logs = sidebar(summary).traceLogs;
    const blocks = traceBlocks(logs);
    const first = blocks.next();
    // An exceptionally long list of pending questions must not recreate a
    // transcript-sized header. In that case project the stored blocks on read.
    return (first.value?.length ?? 0) <= 128 * 1024 && blocks.next().done ? logs : undefined;
  }

  return {
    position,
    write({ chat, summary, position: index, changedAt, retainedTraceCount }: SqliteChatRowInput) {
      const { id, traceLogs } = chat;
      const payloadJson = JSON.stringify({ ...chat, traceLogs: retainedTraceCount ?? traceLogs.length });
      if (retainedTraceCount !== undefined) {
        // Metadata-only edits retain the full usage history as well as the
        // payload. The summary header may already refer to separate blocks.
        save.run(id, index, chat.updatedAt, changedAt, JSON.stringify(summary), payloadJson);
        position.run(id, index);
        return;
      }
      // Keep small summaries inline for a single indexed sidebar query. Large
      // usage histories get the same block representation as full transcripts.
      const blocks = traceBlocks(summary.traceLogs);
      const first = blocks.next();
      const second = blocks.next();
      const inline = second.done && (first.value?.length ?? 0) <= 16 * 1024;
      const summaryJson = inline
        ? JSON.stringify(summary)
        : JSON.stringify({ ...summary, traceLogs: summary.traceLogs.length, _sidebarTraces: previewTraces(summary) });
      save.run(id, index, Number.isFinite(chat.updatedAt) ? chat.updatedAt : 0, changedAt, summaryJson, payloadJson);
      position.run(id, index);
      replaceBlocks(id, 'payload', traceBlocks(traceLogs));
      function* summaryBlocks() {
        if (!first.done) yield first.value;
        if (!second.done) yield second.value;
        yield* blocks;
      }
      replaceBlocks(id, 'summary', inline ? [] : summaryBlocks());
    },
  };
}

export class SqliteChatStore {
  private db: SqliteDb | null = null;
  constructor(readonly filePath: string, private readonly sidebar?: SidebarProjection) {}

  private open(): SqliteDb {
    if (this.db) return this.db;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const db = openApplicationDatabase(this.filePath);
    try {
      initChatSchema(db);
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  exists(): boolean {
    try { return fs.statSync(this.filePath).isFile(); }
    catch (error: any) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  initialized(): boolean {
    const db = this.open();
    if (db.prepare('SELECT 1 FROM meta LIMIT 1').get()) {
      readMetaFromDb(db);
      return true;
    }
    if (db.prepare('SELECT 1 FROM chats LIMIT 1').get()) {
      throw new Error('Chat database has transcripts but no revision. Refusing to replace it.');
    }
    return false;
  }

  getMeta(): SqliteChatMeta {
    return readMetaFromDb(this.open());
  }

  fileSignature(): string {
    const part = (p: string) => {
      try {
        const s = fs.statSync(p);
        return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
      } catch {
        return 'missing';
      }
    };
    return `sqlite:${part(this.filePath)}|${part(this.filePath + '-wal')}`;
  }

  listIds(): string[] {
    return orderedIds(this.open());
  }

  listTitles(): string[] {
    const titles: string[] = [];
    for (const row of this.open().prepare('SELECT summary_json FROM chats').iterate()) {
      titles.push(JSON.parse(row.summary_json).title);
    }
    return titles;
  }

  /** Keep revision, membership and rows on one SQLite snapshot. An HTTP stream
   * can wait on backpressure without holding the writer's connection open. */
  openHistory(summary: boolean, knownRevision?: number, allowDelta = false, sidebar = false) {
    const db = openApplicationDatabase(this.filePath);
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON; BEGIN');
      const meta = readMetaFromDb(db);
      const unchanged = knownRevision === meta.savedAt && meta.savedAt > 0;
      const since = allowDelta && knownRevision !== undefined && knownRevision < meta.savedAt ? knownRevision : undefined;
      return {
        meta,
        unchanged,
        chatIds: since === undefined ? undefined : orderedIds(db),
        chats: unchanged ? [] : readChats(db, summary, since, sidebar ? this.sidebar : undefined),
        loadById: (id: string) => readById(db, id),
        close: () => db.close(),
      };
    } catch (error) {
      db.close();
      throw error;
    }
  }

  loadById(chatId: string): any | null {
    return readById(this.open(), chatId);
  }

  loadMetadata(chatId: string): any | null {
    const row = this.open().prepare('SELECT summary_json FROM chats WHERE id = ?').get(chatId);
    if (!row) return null;
    const { traceLogs: _traces, summaryOnly: _summary, _sidebarTraces: _preview, logs: _logs, messages: _messages, ...metadata } = JSON.parse(row.summary_json);
    if (metadata.id !== chatId) throw new Error('Mismatched SQLite chat metadata.');
    return metadata;
  }

  /** A rename or favorite toggle can reuse all existing transcript blocks. */
  loadForEdit(chatId: string, metadataOnly: boolean): { chat: any; summary?: any; retainedTraceCount?: number } {
    if (!metadataOnly) return { chat: this.loadById(chatId) };
    const db = this.open();
    const row = db.prepare('SELECT payload_json, summary_json FROM chats WHERE id = ?').get(chatId);
    if (!row) return { chat: null };
    const chat = JSON.parse(row.payload_json);
    if (chat.id !== chatId) throw new Error('Mismatched SQLite chat record.');
    if (Array.isArray(chat.logs)) delete chat.logs;
    if (Array.isArray(chat.messages)) delete chat.messages;
    if (Array.isArray(chat.traceLogs)) return { chat };
    if (!Number.isSafeInteger(chat.traceLogs) || chat.traceLogs < 0) throw new Error('Invalid SQLite chat trace count.');
    const summary = JSON.parse(row.summary_json);
    if (summary.id !== chatId || (!Array.isArray(summary.traceLogs) &&
      (!Number.isSafeInteger(summary.traceLogs) || summary.traceLogs < 0))) throw new Error('Invalid SQLite chat summary.');
    return { chat: { ...chat, traceLogs: [] }, summary, retainedTraceCount: chat.traceLogs };
  }

  /** BEGIN IMMEDIATE covers the revision comparison too. A second process
   * cannot win a read/merge race and silently overwrite the first commit. */
  applyMutation(input: {
    expectedRevision: number;
    meta: SqliteChatMeta;
    upserts: Iterable<SqliteChatRowInput>;
    deletedIds?: Iterable<string>;
    orderedIds?: string[];
    previousIds?: string[];
  }): boolean {
    const db = this.open();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (readMetaFromDb(db).savedAt !== input.expectedRevision) {
        db.exec('ROLLBACK');
        return false;
      }
      const writer = rowWriter(db, this.sidebar);
      const remove = db.prepare('DELETE FROM chats WHERE id = ?');
      for (const id of input.deletedIds ?? []) remove.run(id);
      for (const row of input.upserts) writer.write(row);
      input.orderedIds?.forEach((id, index) => {
        if (input.previousIds?.[index] !== id) writer.position.run(id, index);
      });
      writeMetaToDb(db, input.meta);
      db.exec('COMMIT');
      return true;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { }
      throw error;
    }
  }

  /** The committed meta row is the initialization marker, not the file's
   * existence. A crash rolls back the import, leaving the JSON untouched.
   * Recheck under the writer lock in case another process just finished. */
  async initialize(
    read: (write: (row: SqliteChatRowInput) => void) => Promise<SqliteChatMeta | null>,
  ): Promise<boolean> {
    const db = this.open();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (this.initialized()) {
        db.exec('ROLLBACK');
        return true;
      }
      const writer = rowWriter(db, this.sidebar);
      let count = 0;
      const meta = await read(row => {
        writer.write(row);
        count = Math.max(count, row.position + 1);
      });
      if (!meta) {
        db.exec('ROLLBACK');
        return false;
      }
      if (db.prepare('SELECT COUNT(*) AS count FROM chats').get()?.count !== count) {
        throw new Error('Incomplete SQLite chat migration.');
      }
      // Legacy envelopes may put savedAt after the array of chats.
      db.prepare('UPDATE chats SET changed_at = ? WHERE changed_at <> ?').run(meta.savedAt, meta.savedAt);
      writeMetaToDb(db, meta);
      db.exec('COMMIT');
      return true;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { }
      throw error;
    }
  }
}
