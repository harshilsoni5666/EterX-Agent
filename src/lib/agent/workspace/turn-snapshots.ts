import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getChatWorkspacePaths, getEterxDataDir, getEterxWorkspaceDir } from '../storage-paths';
import { managedWorkspaces } from './managed';
import { mainUserTurn } from '../../chat-rewind';

// A snapshot is a per-run undo record, never a checkout of the user's project.
// Record shell and provider edits as well as edits made through our own tools.
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const directory = (chatId: string) => path.join(getEterxDataDir(), 'turn-snapshots', digest(chatId));
const ignored = new Set(['.git', '.svn', '.hg', 'node_modules', '.next', '.turbo', '.cache', '__pycache__', '.venv']);
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 16_000;
const MAX_TURNS = 40;
const unavailable = 'No complete file snapshot is available for these turns.';
const changed = 'A file changed outside the recorded turns. Keep your changes to avoid overwriting newer work.';
const shared = 'File restore needs a private chat workspace, scratch workspace or EterX worktree.';
type State = { hash: string; mode: number } | null;
type Change = { name: string; before: State; after: State };
type Workspace = { root: string };
type Plan = Workspace & { chatId: string; changes: Array<Change & { source: string }> };
const same = (a: State, b: State) => a?.hash === b?.hash && a?.mode === b?.mode;
const within = (parent: string, file: string) => {
  const relative = path.relative(parent, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
};

function ownedWorkspace(chatId: string, selected?: string | null): Workspace | null {
  const home = getChatWorkspacePaths(chatId).workspace;
  const root = path.resolve(selected || home);
  if (!path.relative(home, root)) return { root };
  const record = managedWorkspaces.findByPath(root);
  if (!record || record.chatId !== chatId || record.status !== 'ready' || path.relative(record.path, root)) return null;
  return { root };
}

async function assertRoot(root: string) {
  const storage = getEterxWorkspaceDir();
  const real = await fs.realpath(storage);
  if (!within(storage, root) || path.relative(await fs.realpath(root), path.resolve(real, path.relative(storage, root)))) {
    throw new Error(shared);
  }
}

function segments(name: string) {
  const parts = name.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part) ||
      ignored.has(part.toLowerCase()) || (process.platform === 'win32' && /[. ]$/.test(part)))) throw new Error(unavailable);
  return parts;
}

async function readFile(file: string) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX_BYTES) throw new Error(unavailable);
  const bytes = await fs.readFile(file);
  const end = await fs.lstat(file);
  if (end.ino !== info.ino || end.ctimeMs !== info.ctimeMs || bytes.length !== info.size) throw new Error(changed);
  return { bytes, state: { hash: digest(bytes), mode: info.mode & 0o777 } };
}

async function capture(root: string, backup?: string) {
  await assertRoot(root);
  const files = new Map<string, State>();
  const deadline = Date.now() + 6_000;
  let count = 0;
  let total = 0;
  const visit = async (folder: string, prefix: string) => {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      if (++count > MAX_ENTRIES || Date.now() > deadline) throw new Error(unavailable);
      if (prefix && entry.name.toLowerCase() === '.git') throw new Error(unavailable);
      if (ignored.has(entry.name.toLowerCase()) || /^\.eterx-undo-[0-9a-f-]{36}$/.test(entry.name)) continue;
      const name = prefix + entry.name;
      segments(name);
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (!(await fs.lstat(file)).isDirectory()) throw new Error(unavailable);
        await visit(file, name + '/');
      } else {
        if (!entry.isFile()) throw new Error(unavailable);
        const { bytes, state } = await readFile(file);
        total += bytes.length;
        if (total > MAX_BYTES) throw new Error(unavailable);
        files.set(name, state);
        if (backup) await fs.writeFile(path.join(backup, digest(name)), bytes, { mode: 0o600, flag: 'wx' });
      }
    }
  };
  await visit(root, '');
  return files;
}

async function prune(chatId: string) {
  const base = directory(chatId);
  const records = await fs.readdir(base, { withFileTypes: true });
  // A process exit may leave a partially populated baseline. It never
  // qualifies for restore, and should not retain private working files.
  for (const item of records) {
    if (!item.isDirectory() || !/^\.capturing-[0-9a-f-]{36}$/.test(item.name)) continue;
    const folder = path.join(base, item.name);
    if ((await fs.stat(folder)).mtimeMs < Date.now() - 86_400_000) await fs.rm(folder, { recursive: true, force: true });
  }
  const saved = await Promise.all(records.filter(item => item.isDirectory() && /^[a-f0-9]{64}$/.test(item.name))
    .map(async item => {
      const folder = path.join(base, item.name);
      return { folder, time: (await fs.stat(folder)).mtimeMs };
    }));
  for (const old of saved.sort((a, b) => b.time - a.time).slice(MAX_TURNS)) {
    await fs.rm(old.folder, { recursive: true, force: true });
  }
}

export async function removeTurnSnapshots(chatId: string, runs?: string[]) {
  const base = directory(chatId);
  if (!runs) return fs.rm(base, { recursive: true, force: true });
  for (const run of new Set(runs)) await fs.rm(path.join(base, digest(run)), { recursive: true, force: true });
}

// Snapshot failures only disable file rewind. Never fail or delay settlement
// indefinitely because a workspace is inaccessible or too large.
export async function beginTurnSnapshot(chatId: string, runId: string, selected: string) {
  const base = directory(chatId);
  const temp = path.join(base, '.capturing-' + randomUUID());
  const discard = () => fs.rm(temp, { recursive: true, force: true }).catch(() => {});
  try {
    const workspace = ownedWorkspace(chatId, selected);
    if (!workspace || !runId) return;
    const { root } = workspace;
    await fs.mkdir(temp, { recursive: true, mode: 0o700 });
    const before = await capture(root, temp);
    return async () => {
      try {
        const after = await capture(root);
        const changes: Change[] = [];
        for (const name of new Set([...before.keys(), ...after.keys()])) {
          const from = before.get(name) ?? null;
          const to = after.get(name) ?? null;
          if (!same(from, to)) changes.push({ name, before: from, after: to });
          else if (from) await fs.unlink(path.join(temp, digest(name)));
        }
        await fs.writeFile(path.join(temp, 'changes.json'), JSON.stringify({ root, changes }), { flag: 'wx', mode: 0o600 });
        await fs.rename(temp, path.join(base, digest(runId)));
        await prune(chatId);
      } catch { await discard(); }
    };
  } catch { await discard(); }
}

export async function assertUnshared(root: string, otherWorkspaces: string[]) {
  for (const selected of new Set(otherWorkspaces)) {
    const other = path.resolve(selected);
    if (within(root, other) || within(other, root)) throw new Error(shared);
    const canonical = await fs.realpath(other).catch(() => null);
    if (canonical && (within(root, canonical) || within(canonical, root))) throw new Error(shared);
  }
}

// Only walk actual directories. In particular, a replacement junction must
// never redirect a restore into a different project.
async function currentFile(root: string, name: string, created?: string[]) {
  const parts = segments(name);
  let file = root;
  for (let i = 0; i < parts.length; i++) {
    file = path.join(file, parts[i]);
    if (i === parts.length - 1) break;
    try {
      if (!(await fs.lstat(file)).isDirectory()) throw new Error(changed);
    } catch (error: any) {
      if (error.code !== 'ENOENT') throw error;
      if (!created) return { file: path.join(root, ...parts), state: null };
      await fs.mkdir(file);
      created.push(file);
    }
  }
  try { return { file, state: (await readFile(file)).state }; }
  catch (error: any) {
    if (error.code === 'ENOENT') return { file, state: null };
    throw error;
  }
}

export async function planTurnRestore(chat: { id: string; workspacePath?: string | null }, removed: any[]): Promise<Plan> {
  const workspace = ownedWorkspace(chat.id, chat.workspacePath);
  if (!workspace) throw new Error(shared);
  const { root } = workspace;
  await assertRoot(root);
  const combined = new Map<string, Plan['changes'][number]>();
  const seen = new Set<string>();
  for (const log of removed.filter(mainUserTurn)) {
    if (log.type === 'steering_received' || (log.runId && log.turnId && log.turnId !== log.runId)) {
      if (log === removed[0] || !seen.has(log.runId)) throw new Error('Files can only be restored from the start of a run.');
      continue;
    }
    if (log.chatMode === true) continue; // Direct chat has no workspace tools.
    const run = log.runId;
    if (!run || seen.has(run)) throw new Error(unavailable);
    seen.add(run);
    const source = path.join(directory(chat.id), digest(run));
    const saved = JSON.parse(await fs.readFile(path.join(source, 'changes.json'), 'utf8'));
    if (saved.root !== root || !Array.isArray(saved.changes)) throw new Error(unavailable);
    for (const item of saved.changes as Change[]) {
      segments(item.name);
      const previous = combined.get(item.name);
      if (previous && !same(previous.after, item.before)) throw new Error(changed);
      combined.set(item.name, previous ? { ...previous, after: item.after } : { ...item, source });
    }
  }
  const changes = [...combined.values()].filter(item => !same(item.before, item.after));
  if (changes.length) {
    const unlock = managedWorkspaces.acquireRestoreLock(root, chat.id);
    unlock();
  }
  for (const item of changes) {
    if (!same((await currentFile(root, item.name)).state, item.after)) throw new Error(changed);
    if (item.before && digest(await fs.readFile(path.join(item.source, digest(item.name)))) !== item.before.hash) {
      throw new Error(unavailable);
    }
  }
  return { ...workspace, chatId: chat.id, changes };
}

export async function restoreTurnFiles<T>(plan: Plan, commit: () => Promise<T>): Promise<T> {
  const { root, chatId, changes } = plan;
  const release = managedWorkspaces.acquireRestoreLock(root, chatId);
  const applied: Array<{ name: string; file: string; backup?: string; written?: State; inode?: number }> = [];
  const created: string[] = [];
  try {
    await assertRoot(root);
    for (const item of changes) {
      const bytes = item.before ? await fs.readFile(path.join(item.source, digest(item.name))) : null;
      if (bytes && digest(bytes) !== item.before?.hash) throw new Error(unavailable);
      const { file, state } = await currentFile(root, item.name, item.before ? created : undefined);
      if (!same(state, item.after)) throw new Error(changed);
      const entry: typeof applied[number] = { name: item.name, file };
      applied.push(entry);
      if (state) {
        const backup = path.join(path.dirname(file), '.eterx-undo-' + randomUUID());
        await fs.rename(file, backup);
        entry.backup = backup;
        if (!same((await readFile(backup)).state, state)) throw new Error(changed);
      }
      if (bytes && item.before) {
        const handle = await fs.open(file, 'wx', item.before.mode);
        try {
          entry.inode = (await handle.stat()).ino;
          await handle.writeFile(bytes);
          await handle.chmod(item.before.mode);
          entry.written = item.before;
        } finally { await handle.close(); }
      }
    }
    await assertRoot(root);
    for (const item of applied) {
      if (!same((await currentFile(root, item.name)).state, item.written ?? null)) throw new Error(changed);
    }
    const result = await commit();
    for (const item of applied) if (item.backup) await fs.unlink(item.backup).catch(() => {});
    return result;
  } catch (error) {
    let failed = false;
    for (const item of applied.reverse()) {
      if (!item.backup && item.inode === undefined) continue;
      try {
        await assertRoot(root);
        const { state } = await currentFile(root, item.name);
        if (state) {
          if (item.inode === undefined || (await fs.lstat(item.file)).ino !== item.inode ||
              (item.written && !same(item.written, state))) throw new Error(changed);
          await fs.unlink(item.file);
        }
        if (item.backup) {
          await fs.copyFile(item.backup, item.file, constants.COPYFILE_EXCL);
          await fs.unlink(item.backup);
        }
      } catch { failed = true; }
    }
    for (const folder of created.reverse()) await fs.rmdir(folder).catch(() => {});
    if (failed) throw new Error('Some files could not be put back. Look for the original copies beside them as .eterx-undo-* files.');
    throw error;
  } finally { release(); }
}
