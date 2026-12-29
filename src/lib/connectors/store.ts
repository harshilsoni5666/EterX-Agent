import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getEterxDataDir, getEterxWorkspaceDir } from '../agent/storage-paths';

export type ConnectorKind = 'rest' | 'oauth' | 'native';
export type ConnectorIdentity = { name: string; handle: string };

export type ConnectorRecord = {
  id: string;
  kind: ConnectorKind;
  connected: boolean;
  baseUrl?: string;
  healthPath?: string;
  identity?: ConnectorIdentity;
  authHeader?: string;
  tokenPrefix?: string;
  credentials?: Record<string, string>;
  metadata?: Record<string, unknown>;
  connectedAt?: number;
  lastCheckedAt?: number;
  lastError?: string;
};

export type McpServerRecord = {
  id: string;
  name: string;
  transport: 'stdio' | 'streamable-http';
  endpoint?: string;
  command?: string;
  cwd?: string;
  args?: string[];
  headers?: Record<string, string>;
  env?: Record<string, string>;
  enabled: boolean;
  connectedAt?: number;
  lastCheckedAt?: number;
  lastError?: string;
};

type ConnectorStoreData = {
  version: 2;
  connectors: Record<string, ConnectorRecord>;
  mcpServers: Record<string, McpServerRecord>;
};

const ENCRYPTED_FILE = '.connectors.enc.json';
const ENCRYPTED_BACKUP_FILE = '.connectors.backup.enc.json';
const LEGACY_FILE = '.connectors.json';

function storePath(fileName: string): string {
  return path.join(getEterxDataDir(), 'settings', fileName);
}

function oldWorkspaceStorePath(fileName: string): string {
  return path.join(getEterxWorkspaceDir(), fileName);
}

function encryptionKey(): Buffer {
  // Packaged Electron supplies a random key protected by safeStorage. The
  // deterministic fallback keeps source/dev installs portable; users should
  // set ETERX_CONNECTOR_SECRET when running a shared server in production.
  const configured = String(process.env.ETERX_CONNECTOR_SECRET || '').trim();
  const fallback = `${process.env.ETERX_DATA_DIR || getEterxWorkspaceDir()}:eterx-connector-store-v2`;
  return crypto.createHash('sha256').update(configured || fallback).digest();
}

function emptyStore(): ConnectorStoreData {
  return { version: 2, connectors: {}, mcpServers: {} };
}

function normalizeLegacy(raw: unknown): ConnectorStoreData {
  const result = emptyStore();
  if (!raw || typeof raw !== 'object') return result;
  for (const [id, value] of Object.entries(raw as Record<string, any>)) {
    if (!value || typeof value !== 'object') continue;
    const credentials: Record<string, string> = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && /token|secret|password|key|credential/i.test(key)) credentials[key] = item;
    }
    result.connectors[id] = {
      id,
      kind: id === 'slack' ? 'oauth' : 'rest',
      connected: value.connected === true,
      baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : undefined,
      credentials,
      metadata: Object.fromEntries(Object.entries(value).filter(([key]) => !credentials[key] && !['connected', 'baseUrl'].includes(key))),
      connectedAt: typeof value.connectedAt === 'number' ? value.connectedAt : undefined,
    };
  }
  return result;
}

function encrypt(data: ConnectorStoreData): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return JSON.stringify({ version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64') });
}

function decrypt(raw: string, key: Buffer): ConnectorStoreData {
  const envelope = JSON.parse(raw);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(envelope.iv), 'base64'));
  decipher.setAuthTag(Buffer.from(String(envelope.tag), 'base64'));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(String(envelope.data), 'base64')), decipher.final()]).toString('utf8');
  const parsed = JSON.parse(plaintext);
  return {
    ...emptyStore(),
    ...(parsed && typeof parsed === 'object' ? parsed : {}),
    connectors: parsed?.connectors && typeof parsed.connectors === 'object' ? parsed.connectors : {},
    mcpServers: parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {},
  };
}

// One entry per encrypted source. Keep failed reads separate from missing
// files, so an unavailable key can never replace the store with empty data.
type StoreCacheEntry = {
  stamp: string;
  keyId: string;
  data: ConnectorStoreData | null;
  expiry?: ReturnType<typeof setTimeout>;
};
const storeCache = new Map<string, StoreCacheEntry>();
const readFailures = new Map<string, { keyId: string; retryAt: number; attempts: number }>();

function invalidate(source: string) {
  clearTimeout(storeCache.get(source)?.expiry);
  storeCache.delete(source);
  readFailures.delete(source);
}

function readEncrypted(source: string, key: Buffer, keyId: string): ConnectorStoreData | null | undefined {
  const stat = fs.statSync(source, { bigint: true, throwIfNoEntry: false });
  if (!stat) {
    invalidate(source);
    return undefined;
  }
  const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  const cached = storeCache.get(source);
  if (cached && cached.stamp === stamp && cached.keyId === keyId) return cached.data;
  invalidate(source);
  // The caller backs off transient I/O failures independently per source.
  const raw = fs.readFileSync(source, 'utf8');
  const entry: StoreCacheEntry = { stamp, keyId, data: null };
  try {
    entry.data = decrypt(raw, key);
  } catch {
    console.warn('[connectors] Could not unlock the encrypted store. The original file has been retained.');
  }
  if (storeCache.size >= 3) invalidate(storeCache.keys().next().value!);
  storeCache.set(source, entry);
  if (entry.data) {
    // Bound the lifetime of decrypted records even if there are no more reads.
    entry.expiry = setTimeout(() => invalidate(source), 30_000);
    entry.expiry.unref?.();
  }
  return entry.data;
}

function readStore(forWrite = false): ConnectorStoreData {
  const key = encryptionKey();
  const keyId = crypto.createHash('sha256').update(key).digest('hex');
  const encryptedSources = [
    storePath(ENCRYPTED_FILE),
    storePath(ENCRYPTED_BACKUP_FILE),
    oldWorkspaceStorePath(ENCRYPTED_FILE),
  ];
  let unavailable = false;
  for (const [index, source] of encryptedSources.entries()) {
    const failure = readFailures.get(source);
    if (!forWrite && failure?.keyId === keyId && performance.now() < failure.retryAt) {
      unavailable = true;
      continue;
    }
    try {
      const data = readEncrypted(source, key, keyId);
      readFailures.delete(source);
      if (data === undefined) continue;
      if (!data) { unavailable = true; continue; }
      if (index === 2 && !unavailable && !forWrite) writeStore(data);
      if (index === 2 && unavailable && forWrite) break;
      // Mutations replace or remove whole records. Copy the two indexes,
      // leaving untouched credential objects private and shared.
      return forWrite ? { ...data, connectors: { ...data.connectors }, mcpServers: { ...data.mcpServers } } : data;
    } catch (error) {
      unavailable = true;
      // A locked disk or unavailable profile must not produce one sync
      // read and log line for every agent. Explicit edits always retry.
      const attempts = failure?.keyId === keyId ? Math.min(failure.attempts + 1, 7) : 1;
      if (readFailures.size >= 3 && !readFailures.has(source)) readFailures.delete(readFailures.keys().next().value!);
      readFailures.set(source, { keyId, attempts, retryAt: performance.now() + Math.min(30_000, 500 * 2 ** (attempts - 1)) });
      if (attempts === 1) console.warn('[connectors] encrypted store could not be read:', error instanceof Error ? error.message : error);
    }
  }
  if (unavailable) {
    if (forWrite) throw new Error('EterX could not unlock your saved connections. Restore access before changing connections.');
    return emptyStore();
  }
  for (const source of [storePath(LEGACY_FILE), oldWorkspaceStorePath(LEGACY_FILE)]) {
    try {
      if (!fs.existsSync(source)) continue;
      const data = normalizeLegacy(JSON.parse(fs.readFileSync(source, 'utf8')));
      writeStore(data);
      try { fs.rmSync(source, { force: true }); } catch { }
      return data;
    } catch (error) {
      if (forWrite) throw error;
      console.warn('[connectors] legacy store could not be read:', error instanceof Error ? error.message : error);
    }
  }
  return emptyStore();
}

function writeStore(data: ConnectorStoreData): void {
  const target = storePath(ENCRYPTED_FILE);
  const backup = storePath(ENCRYPTED_BACKUP_FILE);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const stagedBackup = `${temporary}.backup`;
  try {
    fs.writeFileSync(temporary, encrypt(data), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const key = encryptionKey();
    const keyId = crypto.createHash('sha256').update(key).digest('hex');
    const previous = readEncrypted(target, key, keyId);
    if (previous) {
      fs.copyFileSync(target, stagedBackup, fs.constants.COPYFILE_EXCL);
      fs.renameSync(stagedBackup, backup);
      invalidate(backup);
    } else if (previous === null) {
      if (!readEncrypted(backup, key, keyId)) throw new Error('Could not safely update the encrypted connector store.');
      // The backup is the last usable copy. Preserve it and the inaccessible
      // primary during recovery, in case its original key becomes available.
      fs.copyFileSync(target, `${target}.recovery-${crypto.randomUUID()}`, fs.constants.COPYFILE_EXCL);
    }
    fs.renameSync(temporary, target);
    invalidate(target);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { }
    try { fs.rmSync(stagedBackup, { force: true }); } catch { }
    throw error;
  }
}

export function listConnectorRecords(): ConnectorRecord[] {
  return structuredClone(Object.values(readStore().connectors));
}

export function getConnectorRecord(id: string): ConnectorRecord | null {
  const records = readStore().connectors;
  return Object.hasOwn(records, id) ? structuredClone(records[id]) : null;
}

export function getConnectorRecords<K extends string>(ids: readonly K[]): Record<K, ConnectorRecord | null> {
  const records = readStore().connectors;
  return structuredClone(Object.fromEntries(ids.map(id =>
    [id, Object.hasOwn(records, id) ? records[id] : null],
  ))) as Record<K, ConnectorRecord | null>;
}

export class ConnectorProfileChangedError extends Error {
  constructor() {
    super('The connection changed during verification. Refresh and try again.');
  }
}

function saveRecord<T extends ConnectorRecord | McpServerRecord>(
  records: Record<string, T>, record: T, expected?: T | null,
) {
  const id = record.id.trim();
  if (!id || id === '__proto__') throw new Error('Invalid connection identifier.');
  // A network check may finish after another window disconnected this
  // account. Compare against the same snapshot that will be written.
  const current = Object.hasOwn(records, id) ? records[id] : null;
  if (expected !== undefined && JSON.stringify(current) !== JSON.stringify(expected)) {
    throw new ConnectorProfileChangedError();
  }
  const next = { ...record, id };
  records[id] = next;
  return next;
}

export function saveConnectorRecord(record: ConnectorRecord, expected?: ConnectorRecord | null): ConnectorRecord {
  const data = readStore(true);
  const saved = saveRecord(data.connectors, record, expected);
  writeStore(data);
  return saved;
}

export function removeConnectorRecord(id: string): boolean {
  const data = readStore(true);
  const existed = Object.hasOwn(data.connectors, id);
  delete data.connectors[String(id)];
  if (existed) writeStore(data);
  return existed;
}

export function listMcpServerRecords(): McpServerRecord[] {
  return structuredClone(Object.values(readStore().mcpServers));
}

export function getMcpServerRecord(id: string): McpServerRecord | null {
  const records = readStore().mcpServers;
  return Object.hasOwn(records, id) ? structuredClone(records[id]) : null;
}

export function saveMcpServerRecord(record: McpServerRecord, expected?: McpServerRecord | null): McpServerRecord {
  const data = readStore(true);
  const saved = saveRecord(data.mcpServers, record, expected);
  writeStore(data);
  return saved;
}

export function removeMcpServerRecord(id: string): boolean {
  const data = readStore(true);
  const existed = Object.hasOwn(data.mcpServers, id);
  delete data.mcpServers[String(id)];
  if (existed) writeStore(data);
  return existed;
}

export function redactConnector(record: ConnectorRecord | McpServerRecord): Record<string, unknown> {
  const value: Record<string, unknown> = { ...record };
  delete value.credentials;
  delete value.headers;
  delete value.env;
  if (typeof value.baseUrl === 'string') {
    try {
      const url = new URL(value.baseUrl);
      url.username = '';
      url.password = '';
      url.search = '';
      url.hash = '';
      value.baseUrl = url.href.replace(/\/$/, '');
    } catch { delete value.baseUrl; }
  }
  if (value.metadata && typeof value.metadata === 'object' && !Array.isArray(value.metadata)) {
    value.metadata = Object.fromEntries(
      Object.entries(value.metadata as Record<string, unknown>)
        .filter(([key]) => !/token|secret|password|api.?key|authorization|cookie|credential/i.test(key)),
    );
  }
  return value;
}
