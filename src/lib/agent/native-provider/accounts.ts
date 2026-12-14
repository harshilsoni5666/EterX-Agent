import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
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
import { initializeCodexBridge } from '../codex-subscription-runtime';
import { isConcreteModelId } from '../model-selector-store';
import { getEterxDataDir } from '../storage-paths';
import { cleanCliPath, findProviderCli, isLocalCliExecutable } from './cli';
import { cursorAdapter } from './cursor';
import { grokBuildAdapter } from './grok';
import { claudeCodeAdapter } from './claude';
import { probeClaudeOAuthUsageLimits } from '../../usage/claude-limits';
import { installNativeCli, managedNativeCli, nativeCliNames, readNativeCliRelease, supportsNativeCliDownload } from './installation';
import { NativeProviderSetupError, type NativeAdapter, type NativeInspection, type NativeProfile } from './types';

type Account = Pick<NativeProfile, 'id' | 'label' | 'method' | 'claudeConfigDir'> & {
  connected: boolean; models: NativeProviderModel[]; limits?: NativeUsageWindow[]; limitsUpdatedAt?: number;
};
type Saved = { binaryPath: string; activeAccountId: string | null; accounts: Account[] };
type Action = { activity: NonNullable<NativeProviderStatus['activity']>; accountId?: string; controller: AbortController;
  authorizationUrl?: string; deviceCode?: string };
type LiveAccount = { leases: number; turns: number; lastTurn?: { model: string; input: number | null; output: number | null };
  limits?: NativeUsageWindow[]; limitsUpdatedAt?: number; limit?: NativeLimitObservation };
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

function read(provider: NativeProvider): Saved {
  const defaults: Saved = { binaryPath: '', activeAccountId: null, accounts: [] };
  try {
    const value: Partial<Saved> = JSON.parse(readFileSync(path.join(directory(provider), 'accounts.json'), 'utf8'));
    const rawAccounts = Array.isArray(value.accounts) ? value.accounts.filter(account => {
      if (!isNativeProviderAccountId(account?.id) || typeof account.label !== 'string' || !Array.isArray(account.models)) return false;
      if (account.method !== 'browser' && !(provider === 'cursor' && account.method === 'api-key')) return false;
      const configDir = account.claudeConfigDir;
      return configDir === undefined || (provider === 'claude-code' &&
        (configDir === null || (typeof configDir === 'string' && path.isAbsolute(configDir))));
    }) : [];
    const accounts = rawAccounts.map(account => ({
      ...account,
      models: account.models.map(model =>
        model?.thinking ? { ...model, thinking: withNativeThinkingParameter(provider, model.thinking) } : model,
      ),
    }));
    return {
      binaryPath: typeof value.binaryPath === 'string' && path.isAbsolute(value.binaryPath) ? value.binaryPath : '',
      activeAccountId: activeAccountId(provider, accounts, value.activeAccountId),
      accounts,
    };
  } catch { return defaults; }
}

function entry(runtime: Runtime, provider: NativeProvider) {
  let result = runtime.entries.get(provider);
  if (!result) {
    result = { saved: read(provider), version: provider === 'cursor' ? '1.5.0' : null, cliChecked: provider === 'cursor', live: new Map() };
    runtime.entries.set(provider, result);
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
  const temporary = path.join(dir, randomUUID() + '.tmp');
  try {
    writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path.join(dir, 'accounts.json'));
  } finally { try { unlinkSync(temporary); } catch { /* Rename removes the temporary file. */ } }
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
  if (!result) { result = { leases: 0, turns: 0 }; entry.live.set(id, result); }
  return result;
}
const running = (item?: LiveAccount) => item ? Math.max(item.leases, item.turns) : 0;

function buildSnapshot(runtime: Runtime): NativeProviderSnapshot {
  const providers = {} as NativeProviderSnapshot['providers'];
  for (const provider of NATIVE_PROVIDERS) {
    const { saved, version, cliChecked, cliRelease, live, action, error } = entry(runtime, provider);
    providers[provider] = {
      version, binaryPath: saved.binaryPath, cliChecked, activity: action?.activity ?? null, error,
      canInstallCli: provider !== 'cursor' && supportsNativeCliDownload,
      cliUpdateVersion: availableCliUpdate(version, cliRelease?.latest),
      authorizationUrl: action?.authorizationUrl, deviceCode: action?.deviceCode,
      activeAccountId: saved.activeAccountId,
      models: availableModels(provider, saved),
      accounts: saved.accounts.map(({ id, label, connected, method, claudeConfigDir, limits, limitsUpdatedAt }) => {
        const current = live.get(id);
        return { id, label, connected, method, ...(claudeConfigDir !== undefined && { linkedCli: true }),
          runningTurns: running(current), lastTurn: current?.lastTurn, limit: current?.limit,
          limits: current?.limits ?? limits, limitsUpdatedAt: current?.limitsUpdatedAt ?? limitsUpdatedAt };
      }),
    };
  }
  return { revision: revision(runtime), usageRevision: runtime.usageRevision, providers };
}

function checkNativeCliRelease(runtime: Runtime, provider: NativeCliProvider) {
  const store = entry(runtime, provider);
  const { saved, version } = store;
  if (!supportsNativeCliDownload || store.action || (!saved.binaryPath && !saved.accounts.some(account => account.connected))) return;
  const poll = store.cliRelease ??= {};
  const isCurrent = (expectedVersion: string | null) =>
    !store.action && store.saved.binaryPath === saved.binaryPath && store.version === expectedVersion;

  pollCliRelease(poll, async signal => {
    const cli = await findProviderCli(nativeCliNames[provider], saved.binaryPath, signal);
    if (!isCurrent(version)) { poll.nextCheck = 0; return; }
    if (!cli && isLocalCliExecutable(saved.binaryPath)) throw new Error('Could not check the installed CLI version.');
    const installed = cli?.version ?? null;
    if (store.version !== installed || !store.cliChecked) {
      store.version = installed;
      store.cliChecked = true;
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

async function watch(runtime: Runtime, after: string | undefined, signal: AbortSignal) {
  for (const provider of NATIVE_PROVIDERS) if (provider !== 'cursor') checkNativeCliRelease(runtime, provider);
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
  return { ...account, connected: true, models, limits: inspection.limits ?? account.limits,
    limitsUpdatedAt: inspection.limits ? Date.now() : account.limitsUpdatedAt };
}

const disconnect = (account: Account): Account => ({ ...account, connected: false, models: [], limits: undefined, limitsUpdatedAt: undefined });
const errorText = (provider: NativeProvider, error: unknown, fallback: string) =>
  error instanceof NativeProviderSetupError ? error.message : info(provider).name + ' ' + fallback;

export async function nativeProviderAction(request: NativeProviderRequest, requestSignal: AbortSignal) {
  const runtime = state();
  if (request.action === 'watch') return watch(runtime, request.revision, requestSignal);
  const provider = request.provider;
  if (!provider) throw new NativeProviderSetupError('Select a provider.');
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
  if ((changesRuntime || requested === 'clear' || requested === 'sign-out') && hasRunningTurns()) {
    throw new NativeProviderSetupError('Wait for this provider’s active turns to finish.');
  }
  if (requested === 'sign-out' && !account) throw new NativeProviderSetupError('Select an account to sign out.');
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
  const action: Action = { activity,
    accountId: target?.id, controller: new AbortController() };
  const timeout = AbortSignal.timeout(installing ? 10 * 60_000 : requested === 'sign-in' ? 5 * 60_000 : requested === 'clear' ? 60_000 : 40_000);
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
        const cli = cliName ? await findProviderCli(cliName, store.saved.binaryPath, signal) : null;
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
          updateAccount(runtime, provider, inspectAccount({ ...target, method: request.apiKey ? 'api-key' : 'browser' }, inspection), true);
        } else if (linkCli || target.connected) {
          const inspection = await adapter.inspect(profile, signal);
          signal.throwIfAborted();
          updateAccount(runtime, provider, inspectAccount(target, inspection), linkCli);
          const current = live(store, target.id);
          current.limits = undefined;
          current.limitsUpdatedAt = undefined;
        }
      } else {
        const accounts = requested === 'clear' ? store.saved.accounts : target ? [target] : [];
        for (const item of accounts) {
          signal.throwIfAborted();
          const linked = item.claudeConfigDir !== undefined;
          if (!linked) await adapter.signOut(asProfile(provider, item, store.saved.binaryPath), signal);
          store.live.delete(item.id);
          if (linked) {
            const remaining = store.saved.accounts.filter(account => account.id !== item.id);
            save(runtime, provider, { ...store.saved, accounts: remaining,
              activeAccountId: activeAccountId(provider, remaining, store.saved.activeAccountId) });
          } else {
            updateAccount(runtime, provider, disconnect(item));
          }
        }
        if (requested === 'clear') save(runtime, provider, { ...store.saved, accounts: [], activeAccountId: null });
      }
    } catch (error) {
      if (action.controller.signal.aborted) return;
      if ((requested === 'refresh' || linkCli) && target?.connected && adapter.isAuthError?.(error)) {
        updateAccount(runtime, provider, disconnect(target));
      }
      store.error = errorText(provider, error, installing ? 'could not be downloaded. Try again.'
        : timeout.aborted ? 'did not respond in time. Try again.' : 'could not complete this action. Try again.');
    } finally {
      store.action = undefined;
      if (cliName && !store.error && (store.saved.binaryPath !== saved.binaryPath || store.version !== previousVersion)) {
        (store.cliRelease ??= {}).nextCheck = 0;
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
  const id = availableAccounts(provider, store.saved).find(usable)?.id;
  if (!id) return runtime.scope.run({ provider, model, id: null }, run);
  const current = live(store, id);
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
    current.turns++;
    publish(runtime);
    const route = account.method === 'api-key' ? 'api' : 'subscription';
    try {
      return await withProviderConnection(provider, route, () =>
        run(adapter, asProfile(provider, account, store.saved.binaryPath), account.models));
    }
    catch (error) {
      if (adapter.isAuthError?.(error)) {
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

export async function refreshNativeUsageLimits(signal?: AbortSignal) {
  const runtime = state();
  const claudeStore = entry(runtime, 'claude-code');
  const connected = claudeStore.saved.accounts.filter(account => account.connected);
  await Promise.all(
    connected.map(async account => {
      const configDir =
        account.claudeConfigDir === undefined
          ? profileDirectory('claude-code', account.id)
          : account.claudeConfigDir;
      const limits = await probeClaudeOAuthUsageLimits(configDir, signal);
      if (!limits?.length) return;
      const current = live(claudeStore, account.id);
      current.limits = limits;
      current.limitsUpdatedAt = Date.now();
      runtime.usageRevision++;
      publish(runtime);
    }),
  );
  return buildSnapshot(runtime);
}

export function recordNativeUsage(provider: NativeProvider, id: string, model: string, usage: unknown, limits?: NativeUsageWindow[], primary = true) {
  const runtime = state();
  const account = live(entry(runtime, provider), id);
  if (primary) {
    const measured = readModelUsage(usage ?? {});
    account.lastTurn = { model, input: measured.inputMeasured ? measured.promptTokens : null,
      output: measured.outputMeasured ? measured.outputTokens : null };
  }
  if (limits?.length) {
    account.limits = limits;
    account.limitsUpdatedAt = Date.now();
  }
  runtime.usageRevision++;
  publish(runtime);
}
