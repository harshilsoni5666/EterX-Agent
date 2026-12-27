import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

const RETRYABLE_FS_CODES = new Set(['EACCES', 'EBUSY', 'EPERM', 'EAGAIN']);
const SYNC_RETRY_DELAYS_MS = [50, 100, 200] as const;
const ASYNC_RETRY_DELAYS_MS = [60, 120, 240, 480] as const;
const STALE_TEMP_MS = 5 * 60_000;
const MAX_RECOVERY_ARCHIVES = 5;

function errorCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as NodeJS.ErrnoException).code)
    : '';
}

function isRetryableFsError(error: unknown): boolean {
  return RETRYABLE_FS_CODES.has(errorCode(error));
}

function sleepSync(ms: number) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Fallback backoff when SharedArrayBuffer is unavailable.
    }
  }
}

async function sleepAsync(ms: number) {
  await new Promise<void>(resolve => setTimeout(resolve, ms));
}

function isSymlinkSync(filePath: string): boolean {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

async function isSymlinkAsync(filePath: string): Promise<boolean> {
  try {
    return (await lstat(filePath)).isSymbolicLink();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

function isExistingRegularFileSync(filePath: string): boolean {
  try {
    const info = lstatSync(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function isExistingRegularFileAsync(filePath: string): Promise<boolean> {
  try {
    const info = await lstat(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function readUtf8WithRetrySync(filePath: string): string {
  if (isSymlinkSync(filePath)) {
    throw Object.assign(new Error('Refusing to follow a symlinked settings file.'), { code: 'ELOOP' });
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return readFileSync(filePath, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || !isRetryableFsError(error) || attempt >= SYNC_RETRY_DELAYS_MS.length) {
        throw error;
      }
      sleepSync(SYNC_RETRY_DELAYS_MS[attempt]!);
    }
  }
}

function renameWithRetrySync(from: string, to: string) {
  if (isSymlinkSync(to)) {
    throw Object.assign(new Error('Refusing to overwrite a symlinked settings file.'), { code: 'ELOOP' });
  }
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (!isRetryableFsError(error) || attempt >= SYNC_RETRY_DELAYS_MS.length) throw error;
      sleepSync(SYNC_RETRY_DELAYS_MS[attempt]!);
    }
  }
}

async function renameWithRetryAsync(from: string, to: string) {
  if (await isSymlinkAsync(to)) {
    throw Object.assign(new Error('Refusing to overwrite a symlinked settings file.'), { code: 'ELOOP' });
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!isRetryableFsError(error) || attempt >= ASYNC_RETRY_DELAYS_MS.length) throw error;
      await sleepAsync(ASYNC_RETRY_DELAYS_MS[attempt]!);
    }
  }
}

function writeFileDurableSync(filePath: string, contents: string | Buffer) {
  const fd = openSync(filePath, 'wx', 0o600);
  try {
    writeFileSync(fd, contents);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function writeFileDurableAsync(filePath: string, contents: string | Buffer) {
  const handle = await open(filePath, 'wx', 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function cleanupStaleTempFilesSync(directory: string, baseName: string) {
  try {
    const cutoff = Date.now() - STALE_TEMP_MS;
    const prefix = `${baseName}.`;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.tmp')) continue;
      const candidate = path.join(directory, entry.name);
      try {
        const info = lstatSync(candidate);
        if (info.isFile() && info.mtimeMs < cutoff) unlinkSync(candidate);
      } catch {
        // Ignore stale temp cleanup errors.
      }
    }
  } catch {
    // Directory may not exist yet or cannot be enumerated.
  }
}

async function cleanupStaleTempFilesAsync(directory: string, baseName: string) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const cutoff = Date.now() - STALE_TEMP_MS;
  const prefix = `${baseName}.`;
  await Promise.allSettled(entries.map(async entry => {
    if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.tmp')) return;
    const candidate = path.join(directory, entry.name);
    const info = await lstat(candidate).catch(() => null);
    if (info?.isFile() && info.mtimeMs < cutoff) await unlink(candidate).catch(() => undefined);
  }));
}

function pruneRecoveryArchivesSync(directory: string, baseName: string) {
  try {
    const prefix = `${baseName}.recovery-`;
    const archives: Array<{ path: string; mtimeMs: number }> = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.bak')) continue;
      const candidate = path.join(directory, entry.name);
      try {
        const info = lstatSync(candidate);
        if (info.isFile()) archives.push({ path: candidate, mtimeMs: info.mtimeMs });
      } catch {
        // Ignore unreadable archive metadata.
      }
    }
    archives.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of archives.slice(MAX_RECOVERY_ARCHIVES)) {
      try { unlinkSync(item.path); } catch { /* ignore */ }
    }
  } catch {
    // Ignore archive pruning failures.
  }
}

export function archiveCorruptFileSync(filePath: string): boolean {
  try {
    if (!isExistingRegularFileSync(filePath)) return false;
    const archive = `${filePath}.recovery-${Date.now()}-${randomUUID().slice(0, 8)}.bak`;
    renameWithRetrySync(filePath, archive);
    pruneRecoveryArchivesSync(path.dirname(filePath), path.basename(filePath));
    return true;
  } catch {
    return false;
  }
}

export type DurableJsonReadResult =
  | { status: 'ok'; data: unknown; recoveredFromBackup: boolean }
  | { status: 'missing' }
  | { status: 'unreadable'; hasBackup: boolean };

export function readDurableJsonSync(
  filePath: string,
  validate?: (value: unknown) => boolean,
): DurableJsonReadResult {
  const backupPath = `${filePath}.backup`;
  const attempt = (target: string): 'missing' | 'invalid' | { data: unknown } => {
    try {
      const raw = readUtf8WithRetrySync(target);
      if (!raw.trim()) return 'invalid';
      const parsed = JSON.parse(raw);
      if (validate && !validate(parsed)) return 'invalid';
      return { data: parsed };
    } catch (error) {
      return errorCode(error) === 'ENOENT' ? 'missing' : 'invalid';
    }
  };

  const primary = attempt(filePath);
  if (typeof primary === 'object') {
    return { status: 'ok', data: primary.data, recoveredFromBackup: false };
  }

  const backup = attempt(backupPath);
  if (typeof backup === 'object') {
    return { status: 'ok', data: backup.data, recoveredFromBackup: true };
  }

  if (primary === 'missing' && backup === 'missing') {
    return { status: 'missing' };
  }

  return { status: 'unreadable', hasBackup: backup !== 'missing' };
}

export function writeDurableJsonSync(
  filePath: string,
  contents: string,
  options?: { updateBackup?: boolean },
) {
  const updateBackup = options?.updateBackup !== false;
  const directory = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const backupPath = `${filePath}.backup`;
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const backupTempPath = `${backupPath}.${randomUUID()}.tmp`;

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  cleanupStaleTempFilesSync(directory, baseName);

  try {
    writeFileDurableSync(tempPath, contents);
    if (updateBackup && isExistingRegularFileSync(filePath)) {
      try {
        const previous = readUtf8WithRetrySync(filePath);
        if (previous.trim()) {
          writeFileDurableSync(backupTempPath, previous);
          renameWithRetrySync(backupTempPath, backupPath);
          if (process.platform !== 'win32') {
            try { chmodSync(backupPath, 0o600); } catch { /* ignore */ }
          }
        }
      } catch {
        // Backup refresh must not block a valid primary save.
      }
    }
    renameWithRetrySync(tempPath, filePath);
    if (process.platform !== 'win32') {
      try { chmodSync(filePath, 0o600); } catch { /* ignore */ }
    }
  } finally {
    try { unlinkSync(tempPath); } catch { /* rename removes temp */ }
    try { unlinkSync(backupTempPath); } catch { /* rename removes temp */ }
  }
}

export async function writeDurableJsonAsync(
  filePath: string,
  contents: string,
  options?: { updateBackup?: boolean },
) {
  const updateBackup = options?.updateBackup !== false;
  const directory = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const backupPath = `${filePath}.backup`;
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const backupTempPath = `${backupPath}.${randomUUID()}.tmp`;

  await mkdir(directory, { recursive: true, mode: 0o700 });
  await cleanupStaleTempFilesAsync(directory, baseName);

  try {
    await writeFileDurableAsync(tempPath, contents);
    if (updateBackup && await isExistingRegularFileAsync(filePath)) {
      try {
        if (!(await isSymlinkAsync(filePath))) {
          const previous = await readFile(filePath, 'utf8');
          if (previous.trim()) {
            await writeFileDurableAsync(backupTempPath, previous);
            await renameWithRetryAsync(backupTempPath, backupPath);
            if (process.platform !== 'win32') await chmod(backupPath, 0o600).catch(() => undefined);
          }
        }
      } catch {
        // Backup refresh must not block a valid primary save.
      }
    }
    await renameWithRetryAsync(tempPath, filePath);
    if (process.platform !== 'win32') await chmod(filePath, 0o600).catch(() => undefined);
  } finally {
    await unlink(tempPath).catch(() => undefined);
    await unlink(backupTempPath).catch(() => undefined);
  }
}
