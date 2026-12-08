import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AntigravityAccount, AntigravityState } from '../../antigravity-contract';
import { getEterxDataDir } from '../storage-paths';
import { CLI_VERSION, isLocalCliExecutable } from '../native-provider/cli';
import { antigravityBinaryName } from './installation';

const LEGACY_PROFILE = 'legacy';
const APP_DATA = 'antigravity-acp';
export const ANTIGRAVITY_AGENT = 'eterx';
const root = () => path.join(getEterxDataDir(), 'antigravity');
const settings = () => path.join(root(), 'connection.json');
export const setupWorkspace = () => path.join(root(), 'setup');
export const binDir = () => path.join(root(), 'runtime');
export const binary = (externalPath?: string) => externalPath || path.join(binDir(), antigravityBinaryName);

const profile = (id: string) => id === LEGACY_PROFILE ? path.join(root(), 'profile') : path.join(root(), 'profiles', id);
const profileData = (id: string) => path.join(profile(id), APP_DATA);
export const nativeProfileArgs = (id: string) => ['--gemini-dir', profile(id), '--app-data-dir', APP_DATA];
export const nativeProfileHome = profile;
export const nativeProfileData = profileData;
export const NO_MEDIA: AntigravityState['capabilities'] = { image: false, audio: false, embeddedContext: false };

export type SavedAccount = Pick<AntigravityAccount, 'id' | 'label' | 'connected'> &
  Pick<AntigravityState, 'models' | 'capabilities'>;
export type SavedAntigravity = { version: string | null; binaryPath?: string; activeAccountId: string | null; accounts: SavedAccount[] };

export function newAntigravityAccount(id: string, label: string): SavedAccount {
  return { id, label, connected: false, models: [], capabilities: NO_MEDIA };
}

export function isAntigravityAccountId(value: unknown): value is string {
  return typeof value === 'string' && (value === LEGACY_PROFILE || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value));
}

/** Check only that the native profile owns a credential file. Google reads and refreshes its contents. */
export function hasProfileSignIn(id: string): boolean {
  return ['antigravity-oauth-token', 'acp_token.json'].some(filename => {
    try {
      const file = lstatSync(path.join(profileData(id), filename));
      return file.isFile() && file.size > 0;
    } catch { return false; }
  });
}

export function readAntigravityProfiles(): SavedAntigravity {
  try {
    const saved = JSON.parse(readFileSync(settings(), 'utf8'));
    const binaryPath = typeof saved?.binaryPath === 'string' && path.isAbsolute(saved.binaryPath) ? saved.binaryPath : undefined;
    const version = typeof saved?.version === 'string' && CLI_VERSION.test(saved.version) && isLocalCliExecutable(binary(binaryPath)) ? saved.version : null;
    // Keep existing single-account profiles in place during migration.
    const accounts: unknown[] = Array.isArray(saved?.accounts) ? saved.accounts
      : saved?.connected || hasProfileSignIn(LEGACY_PROFILE) ? [{ ...saved, id: LEGACY_PROFILE, label: 'Google account' }] : [];
    const profiles = new Map<string, SavedAccount>();
    for (const value of accounts) {
      const account = value as Partial<SavedAccount> | null;
      if (!isAntigravityAccountId(account?.id) || profiles.has(account.id)) continue;
      const next = newAntigravityAccount(account.id, typeof account.label === 'string' && account.label.trim() ? account.label.slice(0, 80) : 'Google account');
      if (account.connected === true && hasProfileSignIn(account.id)) {
        next.connected = true;
        next.models = Array.isArray(account.models) ? account.models : [];
        next.capabilities = account.capabilities || NO_MEDIA;
      }
      profiles.set(account.id, next);
    }
    const list = [...profiles.values()];
    const active = Array.isArray(saved?.accounts)
      ? list.find(account => account.id === saved.activeAccountId)
      : list.find(account => account.connected);
    return { version, binaryPath, activeAccountId: active?.id ?? null, accounts: list };
  } catch { return { version: null, activeAccountId: null, accounts: [] }; }
}

async function replaceFile(filename: string, contents: string) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
    await rename(temporary, filename);
  } finally { await unlink(temporary).catch(() => undefined); }
}

async function readManagedFile(filename: string) {
  return readFile(filename, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
}

export async function writeAntigravityProfiles(saved: SavedAntigravity) {
  await mkdir(root(), { recursive: true, mode: 0o700 });
  await replaceFile(settings(), JSON.stringify(saved));
}

export const antigravityMcpSchemas = (id: string) => path.join(profileData(id), 'mcp', ANTIGRAVITY_AGENT);

export async function prepareAntigravityProfile(id: string) {
  const directory = profileData(id);
  await Promise.all([mkdir(directory, { recursive: true, mode: 0o700 }), mkdir(setupWorkspace(), { recursive: true, mode: 0o700 })]);
  const filename = path.join(directory, 'settings.json');
  const previous = await readManagedFile(filename);
  let saved: Record<string, unknown> = {};
  try {
    const parsed = previous ? JSON.parse(previous) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rest = { ...parsed } as Record<string, unknown>;
      // Remove legacy EterX permission/agent overrides that blocked workspace reads and MCP tools.
      delete rest.agentMode;
      delete rest.toolPermission;
      delete rest.allowNonWorkspaceAccess;
      delete rest.permissions;
      saved = rest;
    }
  } catch { /* Recover the app-managed settings. */ }
  const contents = JSON.stringify({ ...saved, auth: { type: 'oauth-personal' } });
  if (contents !== previous) await replaceFile(filename, contents);
}

/**
 * agy preloads session MCP servers asynchronously after `session/new`, writing schema
 * files under `antigravity-acp/mcp/<server>/`. Wait briefly before the first prompt.
 */
export async function waitForAntigravityMcpReady(
  id: string,
  spawnedAt: number,
  signal: AbortSignal,
  timeoutMs = 5_000,
): Promise<boolean> {
  const mcpDir = antigravityMcpSchemas(id);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (signal.aborted) return false;
    const info = await stat(mcpDir).catch(() => null);
    if (info && info.mtimeMs >= spawnedAt - 50) return true;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, 100);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  return false;
}

const STALE_SESSION_MS = 24 * 60 * 60_000;

async function pruneStaleTurnWorkspaces(sessionsDir: string) {
  const entries = await readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
  const cutoff = Date.now() - STALE_SESSION_MS;
  await Promise.allSettled(entries.map(async entry => {
    if (!entry.isDirectory() || !entry.name.startsWith('turn-')) return;
    const target = path.join(sessionsDir, entry.name);
    const info = await stat(target).catch(() => null);
    if (info && info.mtimeMs < cutoff) await rm(target, { recursive: true, force: true, maxRetries: 2 });
  }));
}

export async function prepareAntigravityTurnWorkspace(preferredWorkspace?: string) {
  const sessions = path.join(root(), 'sessions');
  await mkdir(sessions, { recursive: true, mode: 0o700 });
  void pruneStaleTurnWorkspaces(sessions);

  if (preferredWorkspace && path.isAbsolute(preferredWorkspace)) {
    const info = await stat(preferredWorkspace).catch(() => null);
    if (info?.isDirectory()) {
      return {
        cwd: path.resolve(preferredWorkspace),
        isolated: false,
        dispose: async () => undefined,
      };
    }
  }

  // Fallback isolated directory for non-workspace auxiliary prompts; do not write a custom
  // `.agents/agents/eterx/agent.md` restricting `tools`, which strips MCP tools on agy 1.5+.
  const cwd = await mkdtemp(path.join(sessions, 'turn-'));
  const dispose = () => rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  return { cwd, isolated: true, dispose };
}

export function antigravityUsageFile(id: string, sessionId: string) {
  return /^[a-z\d_-]{1,100}$/i.test(sessionId) ? path.join(profileData(id), 'conversations', `${sessionId}.db`) : undefined;
}
