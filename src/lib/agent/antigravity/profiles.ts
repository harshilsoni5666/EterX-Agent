import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat, unlink } from 'node:fs/promises';
import { createNativeTurnWorkspace } from '../native-provider/turn-workspace';
import path from 'node:path';
import type { AntigravityAccount, AntigravityState } from '../../antigravity-contract';
import { normalizeAccountEmail, normalizePlanLabel } from '../../subscription-account-label';
import type { ProviderUsageLimitsSnapshot } from '../../usage/provider-limits';
import { archiveCorruptFileSync, readDurableJsonSync, writeDurableJsonAsync } from '../durable-json-store';
import { getEterxDataDir } from '../storage-paths';
import { isConcreteModelId } from '../model-selector-store';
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
  Pick<AntigravityState, 'models' | 'capabilities'> & {
    email?: string;
    planLabel?: string;
    limits?: ProviderUsageLimitsSnapshot | null;
    checkedAt?: number;
  };
export type SavedAntigravity = { version: string | null; binaryPath?: string; activeAccountId: string | null; accounts: SavedAccount[] };

export function newAntigravityAccount(id: string, label: string): SavedAccount {
  return { id, label, connected: false, models: [], capabilities: NO_MEDIA };
}

export function isAntigravityAccountId(value: unknown): value is string {
  return typeof value === 'string' && (value === LEGACY_PROFILE || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value));
}

const TOKEN_FILENAMES = ['antigravity-oauth-token', 'acp_token.json'] as const;

function profileTokenPaths(id: string): string[] {
  const data = profileData(id);
  return [
    ...TOKEN_FILENAMES.map(filename => path.join(data, filename)),
    ...TOKEN_FILENAMES.map(filename => path.join(data, 'antigravity-cli', filename)),
  ];
}

/** Check only that the native profile owns a credential file. Google reads and refreshes its contents. */
export function hasProfileSignIn(id: string): boolean {
  return profileTokenPaths(id).some(filePath => {
    try {
      const file = lstatSync(filePath);
      return file.isFile() && file.size > 0;
    } catch { return false; }
  });
}

export async function clearProfileTokens(id: string) {
  const usageToken = path.join(profile(id), 'usage-home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  await Promise.allSettled([...profileTokenPaths(id), usageToken].map(filePath => unlink(filePath).catch(() => undefined)));
}

export async function deleteAntigravityProfileData(id: string) {
  await clearProfileTokens(id);
  if (id !== LEGACY_PROFILE && isAntigravityAccountId(id)) {
    await rm(profile(id), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
  }
}

function discoverOrphanedProfiles(): SavedAccount[] {
  const discovered: SavedAccount[] = [];
  if (hasProfileSignIn(LEGACY_PROFILE)) {
    discovered.push({ ...newAntigravityAccount(LEGACY_PROFILE, 'Google account'), connected: true });
  }
  const profilesRoot = path.join(root(), 'profiles');
  try {
    for (const entry of readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isAntigravityAccountId(entry.name) || entry.name === LEGACY_PROFILE) continue;
      if (hasProfileSignIn(entry.name)) {
        discovered.push({
          ...newAntigravityAccount(entry.name, `Google account ${discovered.length + 1}`),
          connected: true,
        });
      }
    }
  } catch {
    // Profiles root may not exist yet.
  }
  return discovered;
}

export function readAntigravityProfiles(): SavedAntigravity {
  const result = readDurableJsonSync(settings(), value => Boolean(value && typeof value === 'object' && !Array.isArray(value)));
  if (result.status === 'ok') {
    const saved = result.data as Record<string, any>;
    if (result.recoveredFromBackup) {
      archiveCorruptFileSync(settings());
    }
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
      const email = normalizeAccountEmail(account.email);
      if (email) next.email = email;
      if (account.connected === true && hasProfileSignIn(account.id)) {
        next.connected = true;
        const planLabel = normalizePlanLabel(account.planLabel);
        if (planLabel) next.planLabel = planLabel;
        next.models = Array.isArray(account.models) ? account.models.filter(model => isConcreteModelId(model?.id)) : [];
        next.capabilities = account.capabilities || NO_MEDIA;
        if (account.limits && typeof account.limits === 'object'
          && (account.limits.status === 'ready' || account.limits.status === 'unavailable')
          && Array.isArray(account.limits.windows)
          && typeof account.limits.checkedAt === 'number' && Number.isFinite(account.limits.checkedAt)) {
          next.limits = account.limits;
        }
        if (typeof account.checkedAt === 'number' && Number.isFinite(account.checkedAt)) {
          next.checkedAt = account.checkedAt;
        }
      }
      profiles.set(account.id, next);
    }
    const list = [...profiles.values()];
    const active = Array.isArray(saved?.accounts)
      ? list.find(account => account.id === saved.activeAccountId)
      : list.find(account => account.connected);
    const normalized: SavedAntigravity = { version, binaryPath, activeAccountId: active?.id ?? null, accounts: list };
    if (result.recoveredFromBackup) {
      void writeAntigravityProfiles(normalized).catch(() => undefined);
    }
    return normalized;
  }

  if (result.status === 'unreadable') {
    archiveCorruptFileSync(settings());
  }
  const orphaned = discoverOrphanedProfiles();
  return {
    version: null,
    activeAccountId: orphaned[0]?.id ?? null,
    accounts: orphaned,
  };
}

async function replaceFile(filename: string, contents: string, updateBackup = true) {
  await writeDurableJsonAsync(filename, contents, { updateBackup });
}

async function readManagedFile(filename: string) {
  return readFile(filename, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
}

export async function writeAntigravityProfiles(saved: SavedAntigravity) {
  await mkdir(root(), { recursive: true, mode: 0o700 });
  await replaceFile(settings(), JSON.stringify(saved), true);
}

export const antigravityMcpSchemas = (id: string) => path.join(profileData(id), 'mcp', ANTIGRAVITY_AGENT);

export async function prepareAntigravityProfile(id: string) {
  const directory = profileData(id);
  await Promise.all([mkdir(directory, { recursive: true, mode: 0o700 }), mkdir(setupWorkspace(), { recursive: true, mode: 0o700 })]);
  if (process.platform !== 'win32') {
    await chmod(directory, 0o700).catch(() => undefined);
  }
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
  if (contents !== previous) await replaceFile(filename, contents, false);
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
    // agy can overwrite schema files in place without updating the parent directory mtime.
    if (info?.isDirectory()) {
      const files = await readdir(mcpDir).catch(() => []);
      for (const name of files.slice(0, 8)) {
        const entry = await stat(path.join(mcpDir, name)).catch(() => null);
        if (entry && entry.mtimeMs >= spawnedAt - 50) return true;
      }
    }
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
const PRUNE_INTERVAL_MS = 60 * 60_000;
const MAX_PRUNE_TRACKED_DIRS = 32;
const lastTurnWorkspacePruneByDir = new Map<string, number>();

async function pruneStaleTurnWorkspaces(sessionsDir: string) {
  const dirKey = path.resolve(sessionsDir);
  const now = Date.now();
  const lastPrunedAt = lastTurnWorkspacePruneByDir.get(dirKey) ?? 0;
  if (now - lastPrunedAt < PRUNE_INTERVAL_MS) return;
  lastTurnWorkspacePruneByDir.delete(dirKey);
  lastTurnWorkspacePruneByDir.set(dirKey, now);
  if (lastTurnWorkspacePruneByDir.size > MAX_PRUNE_TRACKED_DIRS) {
    const oldest = lastTurnWorkspacePruneByDir.keys().next().value;
    if (oldest !== undefined) lastTurnWorkspacePruneByDir.delete(oldest);
  }
  const entries = await readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
  const cutoff = now - STALE_SESSION_MS;
  await Promise.allSettled(entries.map(async entry => {
    if (!entry.isDirectory() || !entry.name.startsWith('turn-')) return;
    const target = path.join(sessionsDir, entry.name);
    const info = await stat(target).catch(() => null);
    if (info && info.mtimeMs < cutoff) await rm(target, { recursive: true, force: true, maxRetries: 2 });
  }));
}

export async function removeAntigravitySessionFiles(id: string, sessionId: string) {
  if (!/^[a-z\d_-]{1,100}$/i.test(sessionId)) return;
  const data = profileData(id);
  const targets = [
    path.join(data, 'conversations', `${sessionId}.db`),
    path.join(data, 'conversations', `${sessionId}.db-wal`),
    path.join(data, 'conversations', `${sessionId}.db-shm`),
    path.join(data, 'conversations', `${sessionId}.db-journal`),
    path.join(data, 'conversations', `${sessionId}.meta`),
    path.join(data, 'brain', sessionId),
    path.join(data, 'annotations', `${sessionId}.pbtxt`),
  ];
  await Promise.allSettled(targets.map(target =>
    rm(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }).catch(() => undefined)));
}

export async function prepareAntigravityTurnWorkspace(preferredWorkspace?: string, chatId?: string) {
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
  const cwd = await createNativeTurnWorkspace(sessions, chatId);
  const dispose = () => rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
  return { cwd, isolated: true, dispose };
}

export function antigravityUsageFile(id: string, sessionId: string) {
  return /^[a-z\d_-]{1,100}$/i.test(sessionId) ? path.join(profileData(id), 'conversations', `${sessionId}.db`) : undefined;
}
