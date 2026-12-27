import { AsyncLocalStorage } from 'node:async_hooks';
import { discardNativeSessions } from './conversation';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { readModelUsage } from '../../model-usage';
import { observeSubscriptionConnections, withProviderConnection } from '../../telemetry/runtime';
import {
  NATIVE_PROVIDERS, NATIVE_PROVIDER_INFO, type NativeCliProvider, type NativeProvider, type NativeProviderModel, type NativeProviderRequest,
  type NativeLimitSignal, type NativeLimitObservation, type NativeProviderSnapshot, type NativeProviderStatus, type NativeUsageWindow,
  withNativeThinkingParameter,
} from '../../native-provider-contract';
import { availableCliUpdate, isNewerCliVersion } from '../cli-download';
import { pollCliRelease, type CliReleasePoll } from '../cli-release-poll';
import { archiveCorruptFileSync, readDurableJsonSync, writeDurableJsonSync } from '../durable-json-store';
import { catalogRefreshed, pollSubscriptionCatalog, type CatalogPoll } from '../subscription-catalog-poll';
import { initializeCodexBridge } from '../codex-subscription-runtime';
import { isConcreteModelId } from '../model-selector-store';
import { getEterxDataDir } from '../storage-paths';
import { cleanCliPath, findProviderCli, isLocalCliExecutable } from './cli';
import { cursorAdapter } from './cursor';
import { grokBuildAdapter } from './grok';
import { claudeCodeAdapter } from './claude';
import { codexCliAction, codexCliSnapshot, watchCodexCli } from './codex-runtime';
import { probeClaudeOAuthUsageLimits } from '../../usage/claude-limits';
import { installNativeCli, managedNativeCli, nativeCliNames, readNativeCliRelease, supportsNativeCliDownload } from './installation';
import { NativeProviderSetupError, type NativeAdapter, type NativeInspection, type NativeProfile } from './types';
import { normalizeAccountEmail, normalizePlanLabel } from '../../subscription-account-label';

type Account = Pick<NativeProfile, 'id' | 'label' | 'method' | 'claudeConfigDir'> & {
  email?: string; planLabel?: string;
  connected: boolean; models: NativeProviderModel[]; limits?: NativeUsageWindow[]; limitsUpdatedAt?: number;
};
type Saved = { binaryPath: string; activeAccountId: string | null; accounts: Account[] };
type Action = { activity: NonNullable<NativeProviderStatus['activity']>; accountId?: string; controller: AbortController;
  authorizationUrl?: string; deviceCode?: string };
type LiveAccount = { leases: number; turns: number; lastTurn?: { model: string; input: number | null; output: number | null };
  catalog?: CatalogPoll;
  limits?: NativeUsageWindow[]; limitsUpdatedAt?: number; limitsEventAt?: number; limitsProbeAt?: number;
  limitsInFlight?: Promise<void>; limitsPendingForce?: boolean; limit?: NativeLimitObservation;
  identityEpoch: number; identityProbeAt?: number; identityInFlight?: Promise<void> };
type Entry = { saved: Saved; version: string | null; cliChecked: boolean; cliRelease?: CliReleasePoll;
  live: Map<string, LiveAccount>; action?: Action; error?: string };
type AccountScope = { provider: NativeProvider; model?: string; id: string | null };
type Runtime = {
  epoch: string; revision: number; usageRevision: number;
  entries: Map<NativeProvider, Entry>;
  subscribers: Set<() => void>;
  scope: AsyncLocalStorage<AccountScope>;
};

const adapters: Record<NativeProvider, NativeAdapter> = {
  cursor: cursorAdapter, 'grok-build': grokBuildAdapter, 'claude-code': claudeCodeAdapter,
};
const globalState = globalThis as typeof globalThis & { __eterxNativeProviders?: Runtime };
const state = (): Runtime => globalState.__eterxNativeProviders ??= {
  epoch: randomUUID(), revision: 0, usageRevision: 0, entries: new Map(), subscribers: new Set(), scope: new AsyncLocalStorage(),
};
const directory = (provider: NativeProvider) => path.join(getEterxDataDir(), 'native-providers', provider);
const profileDirectory = (provider: NativeProvider, id: string) => path.join(directory(provider), 'profiles', id);
const info = (provider: NativeProvider) => NATIVE_PROVIDER_INFO[provider];
const revision = (runtime: Runtime) => runtime.epoch + ':' + runtime.revision;
export const isNativeProviderAccountId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);

function activeAccountId(provider: NativeProvider, accounts: Account[], selected: string | null | undefined) {
  return accounts.find(account => account.id === selected && account.connected)?.id ??
    (provider === 'claude-code' ? null : accounts.find(account => account.connected)?.id ?? null);
}

function availableAccounts(provider: NativeProvider, saved: Saved, scope?: AccountScope) {
  const selected = scope?.provider === provider ? scope.id : saved.activeAccountId;
  return saved.accounts.filter(account => account.connected && (provider !== 'claude-code' || account.id === selected));
}

function availableModels(provider: NativeProvider, saved: Saved, scope?: AccountScope) {
  const models = new Map<string, NativeProviderModel>();
  for (const account of availableAccounts(provider, saved, scope)) {
    for (const model of account.models) if (!models.has(model.id)) models.set(model.id, model);
  }
  return [...models.values()];
}

function read(provider: NativeProvider): { saved: Saved; initialError?: string; needsRepairSave?: boolean } {
  const defaults: Saved = { binaryPath: '', activeAccountId: null, accounts: [] };
  const filePath = path.join(directory(provider), 'accounts.json');
  const result = readDurableJsonSync(filePath, candidate => Boolean(candidate && typeof candidate === 'object' && !Array.isArray(candidate)));
  if (result.status === 'missing') return { saved: defaults };
  if (result.status === 'unreadable') {
    archiveCorruptFileSync(filePath);
    return {
      saved: defaults,
      initialError: `Saved ${info(provider).name} account metadata could not be read and was archived. Reconnect your accounts.`,
    };
  }
  const value = result.data as Partial<Saved>;
  const seen = new Set<string>();
  const rawAccounts = Array.isArray(value.accounts) ? value.accounts.filter(account => {
    if (!isNativeProviderAccountId(account?.id) || seen.has(account.id) || typeof account.label !== 'string' || !Array.isArray(account.models)) return false;
    if (account.method !== 'browser' && !(provider === 'cursor' && account.method === 'api-key')) return false;
    const configDir = account.claudeConfigDir;
    if (configDir !== undefined && !(provider === 'claude-code' && (configDir === null || (typeof configDir === 'string' && path.isAbsolute(configDir))))) {
      return false;
    }
    seen.add(account.id);
    return true;
  }) : [];
  const accounts = rawAccounts.map(account => {
    const connected = account.connected === true;
    const email = normalizeAccountEmail(account.email);
    const planLabel = connected ? normalizePlanLabel(account.planLabel) : undefined;
    return {
      ...account,
      label: account.label.trim().slice(0, 80) || `${info(provider).auth} account`,
      ...(email ? { email } : { email: undefined }),
      ...(planLabel ? { planLabel } : { planLabel: undefined }),
      connected,
      models: account.models.filter(model => isConcreteModelId(model?.id)).map(model =>
        model?.thinking ? { ...model, thinking: withNativeThinkingParameter(provider, model.thinking) } : model,
      ),
      limits: Array.isArray(account.limits) ? account.limits.filter(limit =>
        limit && typeof limit.label === 'string' && typeof limit.usedPercent === 'number' && Number.isFinite(limit.usedPercent)) : undefined,
      limitsUpdatedAt: typeof account.limitsUpdatedAt === 'number' && Number.isFinite(account.limitsUpdatedAt)
        ? account.limitsUpdatedAt : undefined,
    };
  });
  const saved: Saved = {
    binaryPath: typeof value.binaryPath === 'string' && path.isAbsolute(value.binaryPath) ? value.binaryPath : '',
    activeAccountId: activeAccountId(provider, accounts, value.activeAccountId),
    accounts,
  };
  if (result.recoveredFromBackup) {
    archiveCorruptFileSync(filePath);
    return { saved, needsRepairSave: true };
  }
  return { saved };
}

function clearLocalProfileCredentials(provider: NativeProvider, id: string, removeDirectory: boolean) {
  const dir = profileDirectory(provider, id);
  if (removeDirectory) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* ignore */ }
    return;
  }
  const files = provider === 'cursor'
    ? ['authorization.json']
    : provider === 'claude-code'
      ? ['.credentials.json', 'credentials.json']
      : ['auth.json', 'credentials.json', 'token.json'];
  for (const name of files) {
    try { unlinkSync(path.join(dir, name)); } catch { /* ignore */ }
  }
}

function entry(runtime: Runtime, provider: NativeProvider) {
  let result = runtime.entries.get(provider);
  if (!result) {
    const loaded = read(provider);
    result = {
      saved: loaded.saved,
      version: provider === 'cursor' ? '1.5.0' : null,
      cliChecked: provider === 'cursor',
      live: new Map(),
      ...(loaded.initialError ? { error: loaded.initialError } : {}),
    };
    runtime.entries.set(provider, result);
    if (loaded.needsRepairSave) {
      try {
        writeDurableJsonSync(path.join(directory(provider), 'accounts.json'), JSON.stringify(loaded.saved), { updateBackup: false });
      } catch {
        // Keep the recovered in-memory snapshot usable even if repair write is temporarily locked.
      }
    }
  }
  return result;
}

function publish(runtime: Runtime) {
  runtime.revision++;
  for (const subscriber of runtime.subscribers) subscriber();
}

function observeAccounts(provider: NativeProvider, saved: Saved) {
  const accounts = saved.accounts.filter(account => account.connected === true);
  observeSubscriptionConnections(provider, accounts.filter(account => account.method === 'browser').length,
    accounts.filter(account => account.method === 'api-key').length);
}

export function observeNativeProviderAccounts() {
  for (const provider of NATIVE_PROVIDERS) observeAccounts(provider, entry(state(), provider).saved);
}

/** Return the current persisted native-provider snapshot without probing remote endpoints. */
export function readNativeProviderSnapshot(): NativeProviderSnapshot {
  return buildSnapshot(state());
}

function save(runtime: Runtime, provider: NativeProvider, next: Saved) {
  const dir = directory(provider);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeDurableJsonSync(path.join(dir, 'accounts.json'), JSON.stringify(next));
  for (const previous of entry(runtime, provider).saved.accounts) {
    const current = next.accounts.find(item => item.id === previous.id);
    if (!current?.connected || (previous.email && current.email && previous.email !== current.email)) {
      discardNativeSessions(provider, previous.id);
    }
  }
  entry(runtime, provider).saved = next;
  observeAccounts(provider, next);
  publish(runtime);
}

function updateAccount(runtime: Runtime, provider: NativeProvider, account: Account, activate = false) {
  const saved = entry(runtime, provider).saved;
  const exists = saved.accounts.some(item => item.id === account.id);
  const accounts = exists ? saved.accounts.map(item => item.id === account.id ? account : item) : [...saved.accounts, account];
  const active = activate ? account.id : activeAccountId(provider, accounts, saved.activeAccountId);
  save(runtime, provider, { ...saved, accounts, activeAccountId: active });
}

function live(entry: Entry, id: string) {
  let result = entry.live.get(id);
  if (!result) { result = { leases: 0, turns: 0, identityEpoch: 0 }; entry.live.set(id, result); }
  return result;
}
const running = (item?: LiveAccount) => item ? Math.max(item.leases, item.turns) : 0;

function buildSnapshot(runtime: Runtime): NativeProviderSnapshot {
  const providers = {} as NativeProviderSnapshot['providers'];
  for (const provider of NATIVE_PROVIDERS) {
    const { saved, version, cliChecked, cliRelease, live, action, error } = entry(runtime, provider);
    const models = availableModels(provider, saved);
    providers[provider] = {
      version, binaryPath: saved.binaryPath, cliChecked, activity: action?.activity ?? null, error,
      canInstallCli: provider !== 'cursor' && supportsNativeCliDownload,
      cliUpdateVersion: availableCliUpdate(version, cliRelease?.latest),
      authorizationUrl: action?.authorizationUrl, deviceCode: action?.deviceCode,
      activeAccountId: saved.activeAccountId,
      models,
      catalogPending: !models.length && availableAccounts(provider, saved).some(account => {
        const poll = live.get(account.id)?.catalog;
        return Boolean(poll?.controller && !poll.failures);
      }),
      accounts: saved.accounts.map(({ id, label, email, planLabel, connected, method, claudeConfigDir, limits, limitsUpdatedAt }) => {
        const current = live.get(id);
        return { id, label, email: email ?? null, planLabel: connected ? (planLabel ?? null) : null, connected, method,
          ...(claudeConfigDir !== undefined && { linkedCli: true }),
          runningTurns: running(current), lastTurn: current?.lastTurn, limit: current?.limit,
          limits: current?.limits ?? limits, limitsUpdatedAt: current?.limitsUpdatedAt ?? limitsUpdatedAt };
      }),
    };
  }
  return { revision: revision(runtime), usageRevision: runtime.usageRevision, providers, codexCli: codexCliSnapshot() };
}

function checkNativeCliRelease(runtime: Runtime, provider: NativeCliProvider) {
  const store = entry(runtime, provider);
  const { saved, version } = store;
  if (!supportsNativeCliDownload || store.action || (!saved.binaryPath && !saved.accounts.some(account => account.connected))) return;
  const poll = store.cliRelease ??= {};
  let expectedBinaryPath = saved.binaryPath;
  const isCurrent = (expectedVersion: string | null) =>
    !store.action && store.saved.binaryPath === expectedBinaryPath && store.version === expectedVersion;

  pollCliRelease(poll, async signal => {
    const cli = await findProviderCli(nativeCliNames[provider], expectedBinaryPath, signal);
    if (!isCurrent(version)) { poll.nextCheck = 0; return; }
    if (!cli && isLocalCliExecutable(expectedBinaryPath)) throw new Error('Could not check the installed CLI version.');
    const installed = cli?.version ?? null;
    if (store.version !== installed || !store.cliChecked || (cli && !store.saved.binaryPath)) {
      store.version = installed;
      store.cliChecked = true;
      if (cli && !store.saved.binaryPath && !store.action) {
        save(runtime, provider, { ...store.saved, binaryPath: cli.path });
        expectedBinaryPath = cli.path;
      }
      publish(runtime);
    }
    if (!installed) return;
    const release = await readNativeCliRelease(provider, signal);
    if (!isCurrent(installed)) { poll.nextCheck = 0; return; }
    if (poll.latest !== release.version) {
      poll.latest = release.version;
      publish(runtime);
    }
  });
}

function mergeNativeUsageWindows(
  existing: readonly NativeUsageWindow[] | undefined,
  incoming: readonly NativeUsageWindow[],
): NativeUsageWindow[] {
  if (!existing?.length) return [...incoming];
  const merged = new Map<string, NativeUsageWindow>();
  const keyOf = (window: NativeUsageWindow) => (window.id || window.label).trim().toLowerCase();
  for (const window of existing) merged.set(keyOf(window), window);
  for (const window of incoming) merged.set(keyOf(window), window);
  return [...merged.values()];
}

function clearRecoveredNativeLimit(current: LiveAccount, windows: readonly NativeUsageWindow[], now: number) {
  if (!current.limit) return;
  if (current.limit.retryAt && current.limit.retryAt > now) return;
  const matching = current.limit.code
    ? windows.find(window => window.id === current.limit?.code)
    : undefined;
  const globalWindows = windows.filter(window => !window.id?.startsWith('scoped:'));
  const target = globalWindows.length ? globalWindows : windows;
  const recovered = matching
    ? matching.usedPercent < 100
    : (current.limit.retryAt ? target.every(window => window.usedPercent < 100) : false);
  if (recovered) current.limit = undefined;
}

const CLAUDE_LIMITS_REFRESH_MS = 5 * 60_000;
const NATIVE_IDENTITY_REFRESH_MS = 15 * 60_000;
const NATIVE_IDENTITY_RETRY_MS = 2 * 60_000;

function shouldProbeNativeIdentity(provider: NativeProvider, account: Account, current: LiveAccount | undefined, now: number): boolean {
  if (!account.connected || !adapters[provider].readIdentity || current?.identityInFlight) return false;
  const lastProbe = current?.identityProbeAt ?? 0;
  if (!lastProbe) return true;
  const missing = provider === 'cursor' ? !account.email : (!account.email || !account.planLabel);
  return now - lastProbe >= (missing ? NATIVE_IDENTITY_RETRY_MS : NATIVE_IDENTITY_REFRESH_MS);
}

function refreshMissingNativeIdentity(runtime: Runtime, provider: NativeProvider) {
  const store = entry(runtime, provider);
  const adapter = adapters[provider];
  if (store.action || !adapter.readIdentity) return;
  const now = Date.now();
  for (const account of store.saved.accounts) {
    if (!shouldProbeNativeIdentity(provider, account, store.live.get(account.id), now)) continue;
    const current = live(store, account.id);
    const epoch = current.identityEpoch;
    const profile = asProfile(provider, account, store.saved.binaryPath);
    let task: Promise<void> | undefined;
    task = (async () => {
      try {
        const identity = await adapter.readIdentity!(profile, AbortSignal.timeout(12_000));
        if (current.identityEpoch !== epoch) return;
        const latest = entry(runtime, provider).saved.accounts.find(item => item.id === account.id && item.connected);
        if (!latest) return;
        current.identityProbeAt = Date.now();
        const nextEmail = normalizeAccountEmail(identity.email) ?? latest.email;
        const nextPlan = normalizePlanLabel(identity.planLabel) ?? latest.planLabel;
        if (nextEmail !== latest.email || nextPlan !== latest.planLabel) {
          updateAccount(runtime, provider, {
            ...latest,
            ...(nextEmail ? { email: nextEmail } : {}),
            ...(nextPlan ? { planLabel: nextPlan } : {}),
          });
        }
      } catch {
        if (current.identityEpoch === epoch) current.identityProbeAt = Date.now();
      } finally {
        if (current.identityInFlight === task) current.identityInFlight = undefined;
      }
    })();
    current.identityInFlight = task;
  }
}

function shouldAutoProbeClaudeLimits(account: Account, current: LiveAccount | undefined, now: number): boolean {
  if (!account.connected || account.method === 'api-key') return false;
  if (current?.limitsInFlight) return false;
  const lastProbe = current?.limitsProbeAt ?? 0;
  const windows = current?.limits ?? account.limits;
  if (!windows?.length) return now - lastProbe >= CLAUDE_LIMITS_REFRESH_MS;
  if (now - lastProbe >= CLAUDE_LIMITS_REFRESH_MS) return true;
  return windows.some(
    window => typeof window.resetsAt === 'number' && window.resetsAt > 0 && window.resetsAt <= now && lastProbe < window.resetsAt + 1_000,
  );
}

function refreshIdleModels(runtime: Runtime, provider: NativeProvider) {
  const store = entry(runtime, provider);
  const { binaryPath } = store.saved;
  if (store.action || (provider !== 'cursor' && !isLocalCliExecutable(binaryPath))) return;
  const accounts = availableAccounts(provider, store.saved);
  // Some providers pool several logins. Don't launch several copies of the
  // same CLI at once, and only inspect accounts that can supply models.
  if (accounts.some(account => store.live.get(account.id)?.catalog?.controller)) return;
  for (const account of accounts) {
    const current = live(store, account.id);
    if (running(current)) continue;
    const initial = !current.catalog?.failures && !accounts.some(item => item.models.length);
    const started = pollSubscriptionCatalog(current.catalog ??= {}, 40_000, async signal => {
      const profile = asProfile(provider, account, binaryPath);
      const result = await adapters[provider].inspect(profile, signal, { modelsOnly: true });
      signal.throwIfAborted();
      if (store.action || running(current) || store.saved.binaryPath !== binaryPath ||
          !availableAccounts(provider, store.saved).some(item => item.id === account.id)) return;
      const next = inspectAccount(account, result);
      if (!next.models.length) throw new Error('No models returned by the provider.');
      if (JSON.stringify(account.models) !== JSON.stringify(next.models) ||
          account.email !== next.email ||
          account.planLabel !== next.planLabel) {
        updateAccount(runtime, provider, next);
      }
    }, initial ? () => publish(runtime) : undefined);
    if (started) return;
  }
}

async function watch(runtime: Runtime, after: string | undefined, signal: AbortSignal, refreshCatalog?: boolean) {
  watchCodexCli(() => publish(runtime));
  for (const provider of NATIVE_PROVIDERS) {
    if (provider !== 'cursor') checkNativeCliRelease(runtime, provider);
    if (refreshCatalog) refreshIdleModels(runtime, provider);
    refreshMissingNativeIdentity(runtime, provider);
  }
  const claudeStore = entry(runtime, 'claude-code');
  const now = Date.now();
  for (const account of claudeStore.saved.accounts) {
    if (shouldAutoProbeClaudeLimits(account, claudeStore.live.get(account.id), now)) {
      void refreshNativeUsageLimits(undefined, { accountId: account.id });
    }
  }
  if (after === revision(runtime) && !signal.aborted) await new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      runtime.subscribers.delete(finish);
      resolve();
    };
    const timer = setTimeout(finish, 20_000);
    timer.unref();
    signal.addEventListener('abort', finish, { once: true });
    runtime.subscribers.add(finish);
    if (signal.aborted) finish();
  });
  return buildSnapshot(runtime);
}

const asProfile = (provider: NativeProvider, account: Account, binaryPath: string): NativeProfile => ({
  id: account.id, label: account.label, method: account.method, directory: profileDirectory(provider, account.id), binaryPath,
  claudeConfigDir: account.claudeConfigDir,
});

function inspectAccount(account: Account, inspection: NativeInspection): Account {
  const models = [...new Map(inspection.models.filter(model => isConcreteModelId(model.id) && model.id.length <= 220)
    .map(model => [model.id, { ...model, label: String(model.label || model.id).slice(0, 160) }])).values()].slice(0, 200);
  const email = normalizeAccountEmail(inspection.email) ?? account.email;
  const planLabel = normalizePlanLabel(inspection.planLabel) ?? account.planLabel;
  return {
    ...account,
    connected: true,
    ...(email ? { email } : {}),
    ...(planLabel ? { planLabel } : {}),
    models,
    limits: inspection.limits ?? account.limits,
    limitsUpdatedAt: inspection.limits ? Date.now() : account.limitsUpdatedAt,
  };
}

const disconnect = (account: Account): Account => ({
  ...account, connected: false, planLabel: undefined, models: [], limits: undefined, limitsUpdatedAt: undefined,
});
const errorText = (provider: NativeProvider, error: unknown, fallback: string) =>
  error instanceof NativeProviderSetupError ? error.message : info(provider).name + ' ' + fallback;

export async function nativeProviderAction(request: NativeProviderRequest, requestSignal: AbortSignal) {
  const runtime = state();
  if (request.action === 'watch') return watch(runtime, request.revision, requestSignal, request.refreshCatalog);
  const provider = request.provider;
  if (!provider) throw new NativeProviderSetupError('Select a provider.');
  // A quota read must never start a catalog inspection, cancel a provider
  // action, or fall back to a different login if this one was removed.
  if (request.action === 'refresh-usage') {
    const id = request.accountId;
    if (provider !== 'claude-code' || !id || !entry(runtime, provider).saved.accounts.some(
      item => item.id === id && item.connected && item.method === 'browser',
    )) throw new NativeProviderSetupError('Select a connected Claude Code account.');
    return refreshNativeUsageLimits(requestSignal, { accountId: id, force: true });
  }
  if (provider === 'codex') {
    codexCliAction(request, () => publish(runtime));
    return buildSnapshot(runtime);
  }
  const store = entry(runtime, provider);
  const adapter = adapters[provider];
  const { saved } = store;
  const account = saved.accounts.find(item => item.id === (request.accountId || saved.activeAccountId));
  if (request.action === 'cancel') {
    if (store.action?.activity === 'sign-in' || store.action?.activity === 'installing') store.action.controller.abort();
    return buildSnapshot(runtime);
  }
  if (store.action) throw new NativeProviderSetupError('Wait for the current provider action to finish.');
  if (request.accountId && !account) throw new NativeProviderSetupError('This provider account is unavailable.');
  if (request.action === 'switch') {
    if (!account?.connected) throw new NativeProviderSetupError('Connect this account first.');
    if (account.id === saved.activeAccountId) return buildSnapshot(runtime);
    for (const current of store.live.values()) current.catalog?.controller?.abort();
    discardNativeSessions(provider);
    store.error = undefined;
    save(runtime, provider, { ...saved, activeAccountId: account.id });
    return buildSnapshot(runtime);
  }
  const requested = request.action;
  const cliName = provider !== 'cursor' ? nativeCliNames[provider] : null;
  const installing = requested === 'install';
  const changesRuntime = requested === 'binary' || requested === 'detect' || installing;
  if (changesRuntime && !cliName) throw new NativeProviderSetupError('Cursor’s runtime is included with EterX.');
  if (installing && !supportsNativeCliDownload) throw new NativeProviderSetupError('Use the provider’s official installation guide on this platform.');
  const linkCli = requested === 'link-cli';
  if (linkCli && (provider !== 'claude-code' || (request.accountId && account?.claudeConfigDir === undefined))) {
    throw new NativeProviderSetupError('Select an existing Claude Code CLI login.');
  }
  const protectedAccounts = requested === 'clear' || changesRuntime ? saved.accounts : account ? [account] : [];
  const hasRunningTurns = () => protectedAccounts.some(item => running(store.live.get(item.id)));
  if ((changesRuntime || requested === 'clear' || requested === 'sign-out' || requested === 'remove' || requested === 'refresh') && hasRunningTurns()) {
    throw new NativeProviderSetupError('Wait for this provider’s active turns to finish.');
  }
  if ((requested === 'sign-out' || requested === 'remove') && !account) {
    throw new NativeProviderSetupError(requested === 'remove' ? 'Select an account to remove.' : 'Select an account to sign out.');
  }
  if (requested === 'sign-in' && request.apiKey && provider !== 'cursor') throw new NativeProviderSetupError('Use this provider’s own sign-in.');
  const target = requested === 'sign-in' ? (request.accountId ? account! : {
    id: randomUUID(), label: request.label?.trim() || info(provider).auth + ' account ' + (saved.accounts.length + 1),
    connected: false, method: request.apiKey ? 'api-key' as const : 'browser' as const, models: [],
  }) : linkCli ? linkedClaudeAccount(saved, request.accountId ? account : undefined) : account;
  if (requested === 'sign-in' && target?.connected) throw new NativeProviderSetupError('This account is already connected.');
  if (requested === 'sign-in' && target?.claudeConfigDir !== undefined) {
    throw new NativeProviderSetupError('Sign in through the installed Claude Code CLI, then connect it here.');
  }
  const activity = installing ? 'installing' : changesRuntime ? 'checking-cli' : linkCli ? 'refresh' : requested;
  for (const current of store.live.values()) current.catalog?.controller?.abort();
  if (changesRuntime || requested === 'clear') discardNativeSessions(provider);
  else if (target && requested !== 'refresh') discardNativeSessions(provider, target.id);
  const action: Action = { activity,
    accountId: target?.id, controller: new AbortController() };
  const timeout = AbortSignal.timeout(
    installing ? 10 * 60_000
      : requested === 'sign-in' ? 5 * 60_000
        : (requested === 'clear' || requested === 'refresh' || linkCli) ? 60_000
          : 40_000,
  );
  const signal = AbortSignal.any([action.controller.signal, timeout]);
  const previousVersion = store.version;
  store.action = action;
  store.error = undefined;
  publish(runtime);
  void (async () => {
    try {
      if (installing && provider !== 'cursor') {
        const executable = managedNativeCli(provider, directory(provider));
        const release = await readNativeCliRelease(provider, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
        const configured = saved.binaryPath || executable;
        let cli = await findProviderCli(nativeCliNames[provider], configured, signal);
        if (!cli && configured !== executable) cli = await findProviderCli(nativeCliNames[provider], executable, signal);
        signal.throwIfAborted();
        if (!cli || isNewerCliVersion(release.version, cli.version)) {
          await installNativeCli(provider, executable, release, signal);
          cli = { path: executable, version: release.version };
        }
        if (cli.path !== saved.binaryPath) save(runtime, provider, { ...store.saved, binaryPath: cli.path });
        store.version = cli.version;
        store.cliChecked = true;
        (store.cliRelease ??= {}).latest = release.version;
      } else if (changesRuntime && provider !== 'cursor') {
        const cliName = nativeCliNames[provider];
        const manual = requested === 'binary' ? cleanCliPath(request.binaryPath || '') : '';
        if (manual && !path.isAbsolute(manual)) {
          throw new NativeProviderSetupError('Enter an absolute path to the installed CLI executable.');
        }
        const configured = requested === 'detect' ? saved.binaryPath : manual;
        const managed = managedNativeCli(provider, directory(provider));
        let cli = configured ? await findProviderCli(cliName, configured, signal) : null;
        if (!cli && !manual) {
          if (configured !== managed) cli = await findProviderCli(cliName, managed, signal);
          cli ??= await findProviderCli(cliName, '', signal);
        }
        signal.throwIfAborted();
        if (!cli && manual) throw new NativeProviderSetupError('This path did not start the ' + info(provider).name + ' CLI.');
        if (cli && cli.path !== saved.binaryPath) {
          if (hasRunningTurns()) throw new NativeProviderSetupError('Wait for this provider’s active turns to finish.');
          save(runtime, provider, { ...store.saved, binaryPath: cli.path });
        }
        store.version = cli?.version ?? null;
        store.cliChecked = true;
      } else if (requested === 'refresh' || requested === 'sign-in' || linkCli) {
        let cli = cliName ? await findProviderCli(cliName, store.saved.binaryPath, signal) : null;
        if (cliName && !cli && provider !== 'cursor') {
          const managed = managedNativeCli(provider, directory(provider));
          if (store.saved.binaryPath !== managed) cli = await findProviderCli(cliName, managed, signal);
          cli ??= await findProviderCli(cliName, '', signal);
        }
        signal.throwIfAborted();
        if (cliName) {
          store.version = cli?.version ?? null;
          store.cliChecked = true;
          if (cli && cli.path !== store.saved.binaryPath) {
            save(runtime, provider, { ...store.saved, binaryPath: cli.path });
          }
        }
        if (!store.version) {
          if (requested === 'sign-in' || linkCli) throw new NativeProviderSetupError('Install the provider’s CLI before connecting an account.');
          return;
        }
        if (!target) return;
        const profile = asProfile(provider, target, store.saved.binaryPath);
        mkdirSync(profile.directory, { recursive: true, mode: 0o700 });
        if (requested === 'sign-in') {
          if (!request.accountId) updateAccount(runtime, provider, target);
          const inspection = await adapter.signIn(profile, { signal, apiKey: request.apiKey,
            authorize(url, deviceCode) {
              if (signal.aborted || store.action !== action || (action.authorizationUrl === url && action.deviceCode === deviceCode)) return;
              action.authorizationUrl = url;
              action.deviceCode = deviceCode;
              publish(runtime);
            } });
          signal.throwIfAborted();
          const savedAccount = inspectAccount({ ...target, method: request.apiKey ? 'api-key' : 'browser' }, inspection);
          const current = live(store, target.id);
          current.identityEpoch++;
          current.identityProbeAt = undefined;
          updateAccount(runtime, provider, savedAccount, !store.saved.activeAccountId);
          if (inspection.models.length) catalogRefreshed(current.catalog ??= {});
        } else if (linkCli || target.connected) {
          const limitsUpdatedBefore = live(store, target.id).limitsUpdatedAt ?? 0;
          const inspection = await adapter.inspect(profile, signal);
          signal.throwIfAborted();
          const nextInspection = inspection.models.length || !target.models.length
            ? inspection
            : { ...inspection, models: target.models };
          const current = live(store, target.id);
          current.identityEpoch++;
          current.identityProbeAt = undefined;
          updateAccount(runtime, provider, inspectAccount(target, nextInspection), linkCli && !store.saved.activeAccountId);
          if (inspection.models.length) catalogRefreshed(current.catalog ??= {});
          if (inspection.limits?.length && (current.limitsUpdatedAt ?? 0) <= limitsUpdatedBefore) {
            current.limits = undefined;
            current.limitsUpdatedAt = undefined;
          }
        }
      } else {
        const accounts = requested === 'clear' ? [...store.saved.accounts] : target ? [target] : [];
        let logoutWarning = false;
        for (const item of accounts) {
          signal.throwIfAborted();
          const linked = item.claudeConfigDir !== undefined;
          const removeProfileDir = requested === 'remove' || requested === 'clear';
          if (!linked) {
            try {
              await adapter.signOut(asProfile(provider, item, store.saved.binaryPath), AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
            } catch {
              logoutWarning = true;
            }
            clearLocalProfileCredentials(provider, item.id, removeProfileDir);
          }
          store.live.delete(item.id);
          if (linked || requested === 'remove') {
            const remaining = store.saved.accounts.filter(account => account.id !== item.id);
            save(runtime, provider, { ...store.saved, accounts: remaining,
              activeAccountId: activeAccountId(provider, remaining, store.saved.activeAccountId) });
          } else {
            updateAccount(runtime, provider, disconnect(item));
          }
        }
        if (requested === 'clear') save(runtime, provider, { ...store.saved, accounts: [], activeAccountId: null });
        if (logoutWarning && requested !== 'remove') {
          store.error = `Signed out locally in EterX. ${info(provider).name} didn’t confirm remote sign-out.`;
        }
      }
    } catch (error) {
      if (action.controller.signal.aborted) {
        if (requested === 'sign-in' && !request.accountId && target && !target.connected && !store.saved.accounts.some(item => item.id === target.id && item.connected)) {
          clearLocalProfileCredentials(provider, target.id, true);
          const remaining = store.saved.accounts.filter(item => item.id !== target.id);
          if (remaining.length !== store.saved.accounts.length) {
            save(runtime, provider, { ...store.saved, accounts: remaining,
              activeAccountId: activeAccountId(provider, remaining, store.saved.activeAccountId) });
          }
          store.live.delete(target.id);
        }
        return;
      }
      if ((requested === 'refresh' || linkCli) && target?.connected && adapter.isAuthError?.(error)) {
        updateAccount(runtime, provider, disconnect(target));
      }
      store.error = errorText(provider, error, installing ? 'could not be downloaded. Try again.'
        : timeout.aborted ? 'did not respond in time. Try again.' : 'could not complete this action. Try again.');
    } finally {
      store.action = undefined;
      if (cliName && !store.error && (store.saved.binaryPath !== saved.binaryPath || store.version !== previousVersion)) {
        (store.cliRelease ??= {}).nextCheck = 0;
        if (changesRuntime) for (const current of store.live.values()) current.catalog = undefined;
      }
      publish(runtime);
    }
  })();
  return buildSnapshot(runtime);
}

function linkedClaudeAccount(saved: Saved, account?: Account): Account {
  if (account) return account;
  const inherited = process.env.CLAUDE_CONFIG_DIR?.trim();
  const claudeConfigDir = inherited ? path.resolve(inherited) : null;
  return saved.accounts.find(item => item.claudeConfigDir === claudeConfigDir) ?? {
    id: randomUUID(), label: 'Existing CLI login', method: 'browser', claudeConfigDir, connected: false, models: [],
  };
}

/** Keep the selected credential fixed through compaction and generation. */
export function nativeProviderOffersModel(provider: NativeProvider, model: string) {
  const runtime = state();
  return availableAccounts(provider, entry(runtime, provider).saved, runtime.scope.getStore())
    .some(account => account.models.some(item => item.id === model));
}

export function nativeProviderModelList() {
  const runtime = state();
  const scope = runtime.scope.getStore();
  return NATIVE_PROVIDERS.flatMap(provider => availableModels(provider, entry(runtime, provider).saved, scope)
    .map(model => ({ provider, model: model.id })));
}

export async function runWithNativeAccount<T>(provider: NativeProvider, model: string | undefined, run: () => Promise<T>): Promise<T> {
  const runtime = state();
  const store = entry(runtime, provider);
  if (store.action?.activity === 'installing') throw new NativeProviderSetupError('Wait for the ' + info(provider).name + ' download to finish.');
  const pinned = runtime.scope.getStore();
  if (pinned?.provider === provider && (pinned.model === model || provider === 'claude-code')) return run();
  const matches = (account: Account) => account.connected && (!model || account.models.some(item => item.id === model));
  const usable = (account: Account) => matches(account) &&
    store.action?.activity !== 'clear' && (store.action?.activity !== 'sign-out' || store.action.accountId !== account.id);
  if (pinned?.provider === provider && store.saved.accounts.some(account => account.id === pinned.id && matches(account))) return run();
  // Cursor and Grok pool models across logins. Prefer the selected account
  // when it offers this model, without moving a turn that is already pinned.
  const accounts = availableAccounts(provider, store.saved);
  const id = (accounts.find(item => item.id === store.saved.activeAccountId && usable(item)) ?? accounts.find(usable))?.id;
  if (!id) return runtime.scope.run({ provider, model, id: null }, run);
  const current = live(store, id);
  current.catalog?.controller?.abort();
  current.leases++;
  publish(runtime);
  try { return await runtime.scope.run({ provider, model, id }, run); }
  finally { current.leases--; publish(runtime); }
}

export async function withNativeProfile<T>(provider: NativeProvider, model: string,
  run: (adapter: NativeAdapter, profile: NativeProfile, models: NativeProviderModel[]) => Promise<T>): Promise<T> {
  if (!initializeCodexBridge()) throw new NativeProviderSetupError('Open EterX desktop to use ' + info(provider).name + '.');
  return runWithNativeAccount(provider, model, async () => {
    const runtime = state();
    const store = entry(runtime, provider);
    const account = store.saved.accounts.find(item => item.id === runtime.scope.getStore()?.id && item.connected);
    if (!account) throw new NativeProviderSetupError(provider === 'claude-code'
      ? 'Select a Claude Code account that offers this model in Settings → Subscription.'
      : 'Connect a ' + info(provider).name + ' account that offers this model in Settings → Subscription.');
    const adapter = adapters[provider];
    const current = live(store, account.id);
    current.catalog?.controller?.abort();
    current.turns++;
    publish(runtime);
    const route = account.method === 'api-key' ? 'api' : 'subscription';
    try {
      return await withProviderConnection(provider, route, () =>
        run(adapter, asProfile(provider, account, store.saved.binaryPath), account.models));
    }
    catch (error) {
      if (adapter.isAuthError?.(error)) {
        discardNativeSessions(provider, account.id);
        updateAccount(runtime, provider, disconnect(account));
        throw new NativeProviderSetupError('Reconnect ' + info(provider).name + ' in Settings → Subscription.');
      }
      const limit = adapter.limitFromError?.(error);
      if (limit) recordNativeLimit(provider, account.id, limit);
      throw error;
    } finally { current.turns--; publish(runtime); }
  });
}

export function recordNativeLimit(provider: NativeProvider, id: string, limit: NativeLimitSignal) {
  const runtime = state();
  const store = entry(runtime, provider);
  if (!store.saved.accounts.some(account => account.id === id && account.connected && account.method === 'browser')) return;
  const current = live(store, id);
  const observedAt = Date.now();
  const retryAt = typeof limit.retryAt === 'number' && Number.isFinite(limit.retryAt) &&
    limit.retryAt > observedAt && limit.retryAt < 8.64e15 ? limit.retryAt : undefined;
  // A burst throttle does not replace a still active plan limit.
  if (limit.kind === 'request' && current.limit?.kind === 'plan' &&
    (current.limit.retryAt ?? current.limit.observedAt + 15 * 60_000) > observedAt) return;
  current.limit = { kind: limit.kind, ...(limit.code ? { code: limit.code } : {}), retryAt, observedAt };
  publish(runtime);
}

function awaitNativeSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function persistLimitsIfChanged(runtime: Runtime, provider: NativeProvider, id: string, limits: NativeUsageWindow[], updatedAt: number) {
  const store = entry(runtime, provider);
  const existing = store.saved.accounts.find(account => account.id === id);
  if (!existing) return;
  if (JSON.stringify(existing.limits) === JSON.stringify(limits)) return;
  updateAccount(runtime, provider, { ...existing, limits, limitsUpdatedAt: updatedAt });
}

export async function refreshNativeUsageLimits(
  signal?: AbortSignal,
  options?: { accountId?: string; force?: boolean },
) {
  const runtime = state();
  const claudeStore = entry(runtime, 'claude-code');
  const connected = claudeStore.saved.accounts.filter(
    account => account.connected && account.method !== 'api-key' && (!options?.accountId || account.id === options.accountId),
  );
  await Promise.all(
    connected.map(async account => {
      const current = live(claudeStore, account.id);
      const now = Date.now();
      const existingLimits = current.limits ?? account.limits;
      if (!options?.force && existingLimits?.length && now - (current.limitsProbeAt ?? account.limitsUpdatedAt ?? 0) < 60_000) return;
      if (current.limitsInFlight) {
        await awaitNativeSignal(current.limitsInFlight, signal).catch(() => undefined);
        return;
      }
      const configDir =
        account.claudeConfigDir === undefined
          ? profileDirectory('claude-code', account.id)
          : account.claudeConfigDir;
      const probeStartedAt = Date.now();
      const identityEpoch = current.identityEpoch;
      let task: Promise<void> | undefined;
      task = (async () => {
        try {
          // Detach from caller signal so one aborted HTTP request cannot cancel other waiters.
          const limits = await probeClaudeOAuthUsageLimits(configDir);
          if (claudeStore.live.get(account.id) !== current || current.identityEpoch !== identityEpoch ||
              !claudeStore.saved.accounts.some(item => item.id === account.id && item.connected)) return;
          const updatedAt = Date.now();
          current.limitsProbeAt = updatedAt;
          if (!limits?.length) return;
          const liveEventNewer = (current.limitsEventAt ?? 0) > probeStartedAt;
          if (liveEventNewer && current.limits?.length) {
            // Preserve in-turn rate_limit_event readings emitted after this probe started.
            current.limits = mergeNativeUsageWindows(limits, current.limits);
          } else {
            current.limits = limits;
          }
          current.limitsUpdatedAt = updatedAt;
          clearRecoveredNativeLimit(current, current.limits, updatedAt);
          runtime.usageRevision++;
          publish(runtime);
          persistLimitsIfChanged(runtime, 'claude-code', account.id, current.limits, updatedAt);
        } catch {
          current.limitsProbeAt = Date.now();
        } finally {
          if (current.limitsInFlight === task) current.limitsInFlight = undefined;
        }
      })();
      current.limitsInFlight = task;
      await awaitNativeSignal(task, signal).catch(() => undefined);
    }),
  );
  return buildSnapshot(runtime);
}

export function recordNativeLimits(provider: NativeProvider, id: string, limits: NativeUsageWindow[]) {
  if (!limits.length) return;
  const runtime = state();
  const store = entry(runtime, provider);
  if (!store.saved.accounts.some(account => account.id === id && account.connected && account.method === 'browser')) return;
  const current = live(store, id);
  const now = Date.now();
  const base = current.limits ?? store.saved.accounts.find(account => account.id === id)?.limits;
  const merged = mergeNativeUsageWindows(base, limits);
  const changed = JSON.stringify(base) !== JSON.stringify(merged);
  current.limits = merged;
  current.limitsUpdatedAt = now;
  current.limitsEventAt = now;
  clearRecoveredNativeLimit(current, current.limits, now);
  if (changed) {
    runtime.usageRevision++;
    publish(runtime);
    persistLimitsIfChanged(runtime, provider, id, merged, now);
  }
}

export function recordNativeUsage(provider: NativeProvider, id: string, model: string, usage: unknown, limits?: NativeUsageWindow[], primary = true) {
  const runtime = state();
  const store = entry(runtime, provider);
  const account = live(store, id);
  if (primary) {
    const measured = readModelUsage(usage ?? {});
    account.lastTurn = { model, input: measured.inputMeasured ? measured.promptTokens : null,
      output: measured.outputMeasured ? measured.outputTokens : null };
  }
  if (limits?.length) {
    const now = Date.now();
    const base = account.limits ?? store.saved.accounts.find(item => item.id === id)?.limits;
    account.limits = mergeNativeUsageWindows(base, limits);
    account.limitsUpdatedAt = now;
    account.limitsEventAt = now;
    clearRecoveredNativeLimit(account, account.limits, now);
    persistLimitsIfChanged(runtime, provider, id, account.limits, now);
  }
  runtime.usageRevision++;
  publish(runtime);
}
