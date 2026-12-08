import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { AntigravityDownloadProgress, AntigravityRequest, AntigravityState, AntigravityTurnUsage } from '../../antigravity-contract';
import { readModelUsage } from '../../model-usage';
import { observeSubscriptionConnections } from '../../telemetry/runtime';
import {
  remainingPercent,
  type ProviderLimitObservation,
  type ProviderUsageLimitsSnapshot,
} from '../../usage/provider-limits';
import { availableCliUpdate, isNewerCliVersion } from '../cli-download';
import { pollCliRelease, type CliReleasePoll } from '../cli-release-poll';
import { initializeCodexBridge } from '../codex-subscription-runtime';
import { cleanCliPath, findProviderCli, isLocalCliExecutable } from '../native-provider/cli';
import { AntigravityAcpClient, AntigravityRpcError, type AcpHttpMcpServer, type AcpReadTextFile } from './acp';
import { installAntigravity, readAntigravityCliRelease, supportsAntigravity } from './installation';
import { probeAntigravityUsageLimits } from './limits';
import {
  antigravityMcpSchemas, binDir, binary, hasProfileSignIn, nativeProfileArgs, nativeProfileData, nativeProfileHome, newAntigravityAccount, NO_MEDIA,
  prepareAntigravityProfile, readAntigravityProfiles, setupWorkspace, writeAntigravityProfiles,
  type SavedAccount, type SavedAntigravity,
} from './profiles';
import { modelOption, modelThinking, resolveOfferedAntigravityModel, selectSessionModel, sessionModels, thinkingOption } from './session-config';

const CALLBACK = 'https://antigravity.google/oauth-callback';
export const MINIMUM_ANTIGRAVITY_VERSION = '1.5.1';

export function isSupportedAntigravityCliVersion(version: string | null | undefined): boolean {
  return typeof version === 'string' && version.length > 0 && !isNewerCliVersion(MINIMUM_ANTIGRAVITY_VERSION, version);
}
const CHILD_ENV = /^(?:PATH|PATHEXT|HOME|USER|USERNAME|USERPROFILE|LOGNAME|APPDATA|LOCALAPPDATA|PROGRAMDATA|SYSTEMROOT|WINDIR|COMSPEC|TMP|TEMP|TMPDIR|LANG|LANGUAGE|LC_.+|XDG_.+|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|CURL_CA_BUNDLE)$/i;
const LINUX_CA_BUNDLES = [
  '/etc/ssl/certs/ca-bundle.crt',
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/cert.pem',
];

function linuxCaBundle(): string | undefined {
  if (process.platform !== 'linux') return undefined;
  return [process.env.NIX_SSL_CERT_FILE, ...LINUX_CA_BUNDLES].find(candidate => candidate && existsSync(candidate));
}

type Operation = {
  activity: NonNullable<AntigravityState['activity']>;
  accountId: string | null;
  controller: AbortController;
  download?: AntigravityDownloadProgress;
  login?: { child: ChildProcessWithoutNullStreams; state: string; url: string; submitted: boolean };
};
type AccountRuntime = {
  turns: number;
  leases: number;
  lastTurn?: AntigravityTurnUsage;
  limits?: ProviderUsageLimitsSnapshot | null;
  limit?: ProviderLimitObservation | null;
  limitsProbeAt?: number;
  limitsInFlight?: Promise<ProviderUsageLimitsSnapshot | null>;
};
type Runtime = {
  saved: SavedAntigravity;
  cliChecked: boolean;
  cliRelease?: CliReleasePoll;
  accounts: Map<string, AccountRuntime>;
  operation?: Operation;
  error: string | null;
  epoch: string;
  revision: number;
  usageRevision: number;
  listeners: Set<() => void>;
  scope: AsyncLocalStorage<{ accountId: string }>;
  writes: Promise<void>;
};
const globals = globalThis as typeof globalThis & { __eterxAntigravityProvider?: Runtime };

function runtime(): Runtime {
  return globals.__eterxAntigravityProvider ??= {
    saved: readAntigravityProfiles(), cliChecked: false, accounts: new Map(), error: null, epoch: randomUUID(),
    revision: 0, usageRevision: 0, listeners: new Set(), scope: new AsyncLocalStorage(), writes: Promise.resolve(),
  };
}

function accountRuntime(store: Runtime, id: string): AccountRuntime {
  const existing = store.accounts.get(id);
  if (existing) return existing;
  const account = { turns: 0, leases: 0 };
  store.accounts.set(id, account);
  return account;
}

const activeAccount = ({ saved }: Runtime) => saved.accounts.find(account => account.id === saved.activeAccountId && account.connected);
const revision = (store: Runtime) => `${store.epoch}:${store.revision}`;
const runningTurns = (account: AccountRuntime | undefined) => account ? Math.max(account.turns, account.leases) : 0;
const changingRuntime = (operation: Operation | undefined) => operation?.activity === 'installing' || operation?.activity === 'checking-cli';
const signingOut = (operation: Operation | undefined, id: string) => operation && (operation.accountId === id || operation.accountId === null) &&
  (operation.activity === 'signing-out' || operation.activity === 'removing');

function publish(store: Runtime) {
  store.revision++;
  for (const listener of store.listeners) listener();
}

function publicState(store: Runtime): AntigravityState {
  const { saved, operation } = store;
  const active = saved.version ? activeAccount(store) : undefined;
  return {
    revision: revision(store), usageRevision: `${store.epoch}:${store.usageRevision}`,
    supported: supportsAntigravity, version: saved.version, connected: Boolean(active), activeAccountId: active?.id ?? null,
    binaryPath: saved.version ? binary(saved.binaryPath) : saved.binaryPath ?? '', cliChecked: store.cliChecked || Boolean(saved.version),
    managedCli: Boolean(saved.version && !saved.binaryPath),
    cliUpdateVersion: availableCliUpdate(saved.version, store.cliRelease?.latest),
    models: active?.models.map(model => ({ ...model, capabilities: active.capabilities })) ?? [],
    capabilities: active?.capabilities ?? NO_MEDIA,
    activity: operation?.activity ?? null, activityAccountId: operation?.accountId ?? null,
    download: operation?.download ?? null,
    authorizationUrl: operation?.login && !operation.login.submitted ? operation.login.url : null,
    error: store.error,
    accounts: saved.accounts.map(({ id, label, connected }) => {
      const live = store.accounts.get(id);
      return {
        id, label, connected, runningTurns: runningTurns(live), lastTurn: live?.lastTurn ?? null,
        limits: live?.limits ?? null,
        limit: live?.limit ?? null,
      };
    }),
  };
}

function waitForChange(store: Runtime, after: string | undefined, signal: AbortSignal) {
  if (after !== revision(store) || signal.aborted) return;
  return new Promise<void>(resolve => {
    function done() {
      clearTimeout(timeout);
      signal.removeEventListener('abort', done);
      store.listeners.delete(done);
      resolve();
    }
    const timeout = setTimeout(done, 20_000);
    timeout.unref();
    store.listeners.add(done);
    signal.addEventListener('abort', done, { once: true });
  });
}

function save(store: Runtime, update: (saved: SavedAntigravity) => SavedAntigravity) {
  const write = store.writes.then(async () => {
    const next = update(store.saved);
    if (next === store.saved) return;
    if (next.activeAccountId && !next.accounts.some(account => account.id === next.activeAccountId)) next.activeAccountId = null;
    await writeAntigravityProfiles(next);
    store.saved = next;
    observeSubscriptionConnections('antigravity', next.accounts.filter(account => account.connected).length);
    publish(store);
  });
  store.writes = write.catch(() => undefined);
  return write;
}

function checkAntigravityCliRelease(store: Runtime) {
  const { version, binaryPath } = store.saved;
  if (!supportsAntigravity || !version || store.operation) return;
  const poll = store.cliRelease ??= {};
  const isCurrent = (expectedVersion: string | null) =>
    !store.operation && store.saved.binaryPath === binaryPath && store.saved.version === expectedVersion;

  pollCliRelease(poll, async signal => {
    const executable = binary(binaryPath);
    const installed = binaryPath
      ? (await findProviderCli('antigravity', executable, signal))?.version ?? null
      : isLocalCliExecutable(executable) ? version : null;
    if (!isCurrent(version)) { poll.nextCheck = 0; return; }
    if (!installed && isLocalCliExecutable(executable)) throw new Error('Could not check this Antigravity installation.');
    if (installed !== version) {
      await save(store, saved => isCurrent(version) ? { ...saved, version: installed } : saved);
    }
    if (!installed) return;
    const release = await readAntigravityCliRelease(signal);
    if (!isCurrent(installed)) { poll.nextCheck = 0; return; }
    if (poll.latest !== release.version) {
      poll.latest = release.version;
      publish(store);
    }
  });
}

function saveAccount(store: Runtime, id: string, patch: Partial<SavedAccount>, signal?: AbortSignal) {
  return save(store, saved => {
    if (signal?.aborted || !saved.accounts.some(account => account.id === id)) return saved;
    return { ...saved,
      accounts: saved.accounts.map(account => account.id === id ? { ...account, ...patch } : account) };
  });
}

function env(id: string): NodeJS.ProcessEnv {
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => CHILD_ENV.test(key)));
  const sslCertFile = base.SSL_CERT_FILE ?? linuxCaBundle();
  return {
    ...base,
    ...(sslCertFile ? { SSL_CERT_FILE: sslCertFile } : {}),
    NODE_ENV: process.env.NODE_ENV,
    GEMINI_HOME: nativeProfileHome(id),
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    PYTHONUNBUFFERED: '1',
    // Older CLI releases use SSH detection to select profile-local storage.
    SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
  };
}

function requireProfileSignIn(id: string) {
  if (!hasProfileSignIn(id)) throw new AntigravityRpcError(-32000, 'Connect this account with the Antigravity sign-in flow.');
}

const authRequired = (error: unknown) => error instanceof AntigravityRpcError && (
  error.code === -32000 || /no browser is available|authentication required|not authenticated|sign.?in required/i.test(error.message)
);

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.name === 'TimeoutError') {
    return 'The Antigravity operation timed out. Check your connection and try again.';
  }
  return error instanceof Error && error.message
    ? error.message.replace(/https:\/\/accounts\.google\.com\/\S+/gi, '[Google sign-in link]').slice(0, 450)
    : fallback;
}

type TurnSetup = {
  systemPromptAppend?: string;
  mcpServers: AcpHttpMcpServer[];
  additionalDirectories?: string[];
  readToolSchema: (directory: string, request: AcpReadTextFile) => Promise<{ content: string } | undefined> | { content: string } | undefined;
  onPermission: (params: any, schemaDirectory: string) => unknown;
};
type SessionOptions = Pick<ConstructorParameters<typeof AntigravityAcpClient>[0], 'cwd' | 'signal' | 'onUpdate'>;

function createClient(store: Runtime, id: string, { turn, ...options }: SessionOptions & { turn?: TurnSetup }) {
  // Each EterX session owns one dedicated ACP client process; omitting `--process-per-session`
  // avoids spawning a router + duplicate 1 GB PyInstaller worker for authenticate/session.
  // Avoid passing a custom `--agent` profile here so agy 1.5+ attaches EterX's MCP server tools.
  return new AntigravityAcpClient({ ...options, command: binary(store.saved.binaryPath),
    args: ['acp', ...nativeProfileArgs(id)],
    env: env(id),
    onReadTextFile: turn && (async (request: AcpReadTextFile) => turn.readToolSchema(antigravityMcpSchemas(id), request)),
    onPermission: turn && (async params => turn.onPermission(params, antigravityMcpSchemas(id))),
  });
}

async function authenticate(client: AntigravityAcpClient, id: string) {
  requireProfileSignIn(id);
  const info = await client.initialize();
  await client.request('authenticate', { methodId: 'oauth-personal' });
  return info;
}

async function openClient(client: AntigravityAcpClient, id: string, turn: TurnSetup) {
  const info = await authenticate(client, id);
  const rawVersion = typeof info.agentInfo?.version === 'string'
    ? info.agentInfo.version.trim().replace(/^(?:v|agy_acp_server_)/i, '')
    : null;
  if (rawVersion && isNewerCliVersion(MINIMUM_ANTIGRAVITY_VERSION, rawVersion)) {
    throw new Error('Update the Antigravity runtime in Settings → Subscription to use EterX tools.');
  }
  const appended = info.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
  const supportsAdditionalDirectories = info.agentCapabilities?.sessionCapabilities?.additionalDirectories != null;
  const spawnedAt = Date.now();
  // Antigravity 1.5.22+ omits `mcpCapabilities` in `initialize` yet accepts HTTP MCP servers in `session/new`.
  const session = await client.newSession({
    mcpServers: turn.mcpServers,
    additionalDirectories: supportsAdditionalDirectories ? turn.additionalDirectories : undefined,
    meta: appended && turn.systemPromptAppend
      ? { antigravity: { systemPrompt: { append: turn.systemPromptAppend } } }
      : undefined,
  });
  return { accountId: id, info, session, appended, spawnedAt };
}

export { openClient as openAntigravityClient };

async function probeAccountUsage(
  store: Runtime,
  id: string,
  options?: { force?: boolean; signal?: AbortSignal },
): Promise<ProviderUsageLimitsSnapshot | null> {
  const savedAccount = store.saved.accounts.find(account => account.id === id);
  if (!savedAccount?.connected || !store.saved.version || !hasProfileSignIn(id)) return null;
  const live = accountRuntime(store, id);
  const now = Date.now();
  if (!options?.force && live.limits && now - (live.limitsProbeAt ?? 0) < 30_000) {
    return live.limits;
  }
  if (live.limitsInFlight) return live.limitsInFlight;

  let task: Promise<ProviderUsageLimitsSnapshot | null> | undefined;
  task = (async () => {
    try {
      const limits = await probeAntigravityUsageLimits({
        binaryPath: binary(store.saved.binaryPath),
        cliVersion: store.saved.version,
        profileDir: nativeProfileHome(id),
        appDataDir: nativeProfileData(id),
        signal: options?.signal,
      });
      if (!store.saved.accounts.some(account => account.id === id && account.connected)) return null;
      live.limits = limits;
      live.limitsProbeAt = Date.now();
      if (
        limits.status === 'ready' &&
        limits.windows.some(window => remainingPercent(window.usedPercent) > 0) &&
        (!live.limit?.retryAt || live.limit.retryAt <= live.limitsProbeAt)
      ) {
        live.limit = undefined;
      }
      store.usageRevision++;
      publish(store);
      return limits;
    } catch {
      return null;
    } finally {
      if (live.limitsInFlight === task) live.limitsInFlight = undefined;
    }
  })();

  live.limitsInFlight = task;
  return task;
}

export async function probeConnectedAntigravityUsage(
  force = false,
  accountId?: string,
  signal?: AbortSignal,
) {
  const store = runtime();
  const targets = store.saved.accounts.filter(
    account => account.connected && (!accountId || account.id === accountId),
  );
  await Promise.all(targets.map(account => probeAccountUsage(store, account.id, { force, signal })));
  return publicState(store);
}

async function probe(store: Runtime, id: string, cancellation: AbortSignal) {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(120_000)]);
  await prepareAntigravityProfile(id);
  requireProfileSignIn(id);
  const client = createClient(store, id, { cwd: setupWorkspace(), signal });
  try {
    const info = await authenticate(client, id);
    signal.throwIfAborted();
    if (!store.saved.accounts.find(account => account.id === id)?.connected) await saveAccount(store, id, { connected: true }, signal);
    const session = await client.newSession();
    const models = sessionModels(session);
    if (!models.length) throw new Error('Google did not offer any models for this Antigravity account.');
    if (thinkingOption(session) || modelOption(session)) {
      // The config describes the active model; each selection supplies its own list.
      for (const model of models) {
        signal.throwIfAborted();
        try {
          const selected = await selectSessionModel(client, session, model.id, false);
          model.thinking = modelThinking(selected, model.id);
        } catch (error) {
          if (!(error instanceof AntigravityRpcError) || authRequired(error)) throw error;
        }
      }
    }
    const media = info.agentCapabilities?.promptCapabilities;
    signal.throwIfAborted();
    await saveAccount(store, id, { connected: true, models, capabilities: {
      image: media?.image === true, audio: media?.audio === true, embeddedContext: media?.embeddedContext === true,
    } }, signal);
    void probeAccountUsage(store, id, { force: true });
  } finally {
    await client.dispose();
  }
}

function authorization(line: string): URL | null {
  const candidate = line.match(/https:\/\/accounts\.google\.com\/[^\s<>]+/)?.[0];
  if (!candidate || candidate.length > 8192) return null;
  const url = URL.parse(candidate);
  if (url?.origin !== 'https://accounts.google.com' || !['/o/oauth2/auth', '/o/oauth2/v2/auth'].includes(url.pathname) ||
      url.username || url.password || url.hash || url.searchParams.get('redirect_uri') !== CALLBACK ||
      url.searchParams.get('response_type') !== 'code' || !url.searchParams.get('state')) return null;
  return url;
}

async function signIn(store: Runtime, id: string, operation: Operation) {
  await prepareAntigravityProfile(id);
  const signal = AbortSignal.any([operation.controller.signal, AbortSignal.timeout(10 * 60_000)]);
  signal.throwIfAborted();
  // Strip X11/Wayland display vars so `--login` always prints the OAuth URL cleanly instead of probing a local browser.
  const loginEnv = env(id);
  delete loginEnv.DISPLAY;
  delete loginEnv.WAYLAND_DISPLAY;
  const child = spawn(binary(store.saved.binaryPath), ['acp', ...nativeProfileArgs(id), '--login'], { cwd: setupWorkspace(), env: loginEnv, signal, windowsHide: true });
  let stderrTail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    const text = String(chunk);
    stderrTail = `${stderrTail}${text}`.slice(-4096);
    if (signal.aborted || operation.login) return;
    for (const part of text.split(/\r?\n/)) {
      const url = authorization(part);
      if (!url) continue;
      operation.login = { child, state: url.searchParams.get('state')!, url: url.href, submitted: false };
      publish(store);
      return;
    }
  });
  child.stdin.on('error', () => undefined);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    if (signal.aborted || operation.login) return;
    const url = authorization(line);
    if (!url) return;
    operation.login = { child, state: url.searchParams.get('state')!, url: url.href, submitted: false };
    publish(store);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', () => reject(new Error('Could not start Google sign-in.')));
      child.once('close', code => {
        if (code === 0) return resolve();
        if (/AF_INET6|enforce_kernel_ipv6_support/i.test(stderrTail)) {
          return reject(new Error('Antigravity requires IPv6 loopback support (AF_INET6) enabled in the OS kernel.'));
        }
        reject(new Error('Google sign-in did not complete. Start sign-in again.'));
      });
    });
    signal.throwIfAborted();
    if (!hasProfileSignIn(id)) throw new Error('Antigravity did not save an isolated Google sign-in. Try connecting this account again.');
  } finally {
    lines.close();
    operation.login = undefined;
    publish(store);
  }
  await probe(store, id, signal);
}

function submitCode(store: Runtime, raw: unknown) {
  const login = store.operation?.login;
  if (!login || login.submitted || !login.child.stdin.writable) throw new Error('There is no pending Antigravity sign-in.');
  const value = typeof raw === 'string' ? raw.trim() : '';
  const url = value.length <= 8192 && value.startsWith('https://') && !/\s/.test(value) ? URL.parse(value) : null;
  const code = url && `${url.origin}${url.pathname}` === CALLBACK && !url.username && !url.password && !url.hash &&
      url.searchParams.get('state') === login.state ? url.searchParams.get('code') : value;
  if (!code || !/^[\w./~-]{1,2048}$/.test(code)) throw new Error('Paste the code from the Antigravity sign-in page.');
  login.submitted = true;
  login.child.stdin.end(`${code}\n`);
  publish(store);
}

async function markDisconnected(store: Runtime, id: string) {
  const live = accountRuntime(store, id);
  live.lastTurn = undefined;
  live.limits = undefined;
  live.limit = undefined;
  live.limitsProbeAt = undefined;
  await save(store, saved => {
    const accounts = saved.accounts.map(account => account.id !== id ? account : {
      ...account, connected: false, models: [], capabilities: NO_MEDIA,
    });
    return { ...saved, accounts, activeAccountId: saved.activeAccountId === id ? null : saved.activeAccountId };
  });
}

async function logout(store: Runtime, id: string, signal: AbortSignal) {
  if (!hasProfileSignIn(id)) return;
  await prepareAntigravityProfile(id);
  const client = createClient(store, id, { cwd: setupWorkspace(), signal });
  try {
    const info = await client.initialize();
    if (!info.agentCapabilities?.auth?.logout) throw new Error('This Antigravity runtime does not offer native sign-out.');
    await client.request('logout', {});
  } finally {
    await client.dispose();
  }
}

const operationLabels = {
  detect: 'checking-cli', binary: 'checking-cli', install: 'installing',
  'sign-in': 'signing-in', refresh: 'refreshing', 'refresh-usage': 'refreshing', 'sign-out': 'signing-out', switch: 'switching', remove: 'removing',
  'disconnect-all': 'signing-out',
} as const;

export async function antigravityAction(request: AntigravityRequest, requestSignal: AbortSignal): Promise<AntigravityState> {
  const store = runtime();
  const { action, accountId, label, code } = request;
  if (action === 'state' || action === 'watch') {
    checkAntigravityCliRelease(store);
    if (store.saved.version) {
      for (const account of store.saved.accounts) {
        if (account.connected && !store.accounts.get(account.id)?.limitsProbeAt) {
          void probeAccountUsage(store, account.id);
        }
      }
    }
    if (action === 'watch') await waitForChange(store, request.revision, requestSignal);
    return publicState(store);
  }
  if (action === 'refresh-usage') {
    if (!supportsAntigravity) throw new Error('Antigravity is unavailable on this desktop platform.');
    if (!store.saved.version) return publicState(store);
    return probeConnectedAntigravityUsage(true, accountId, requestSignal);
  }
  if (action === 'cancel') {
    if (store.operation?.activity === 'signing-in' || store.operation?.activity === 'installing') store.operation.controller.abort();
    return publicState(store);
  }
  if (action === 'submit-code') {
    if (accountId !== store.operation?.accountId) throw new Error('This Antigravity sign-in has ended.');
    submitCode(store, code);
    return publicState(store);
  }
  const accounts = store.saved.accounts;
  const reset = action === 'disconnect-all';
  const runtimeAction = action === 'install' || action === 'detect' || action === 'binary';
  if (reset && !accounts.some(account => account.connected || hasProfileSignIn(account.id))) return publicState(store);
  if (!supportsAntigravity) throw new Error('Antigravity is unavailable on this desktop platform.');
  if (!runtimeAction && !store.saved.version) throw new Error('Find or install the Antigravity CLI before continuing.');

  const account = accountId ? accounts.find(item => item.id === accountId) : activeAccount(store);
  if (store.operation) throw new Error('Another Antigravity account action is in progress.');
  if (runtimeAction && accounts.some(item => runningTurns(store.accounts.get(item.id)))) {
    throw new Error('Wait for Antigravity turns to finish before checking or changing the runtime.');
  }
  const signingIn = action === 'sign-in';
  const target = reset || runtimeAction ? undefined : signingIn && !accountId
    ? newAntigravityAccount(randomUUID(), label?.trim() || `Google account ${accounts.length + 1}`)
    : account;
  if (!runtimeAction && !reset && !target) throw new Error('This Antigravity account is unavailable.');
  if (signingIn && target?.connected) return publicState(store);
  if ((action === 'switch' || action === 'refresh') && !target?.connected) throw new Error('Sign in to this Antigravity account first.');
  if (action === 'switch' && target?.id === store.saved.activeAccountId) return publicState(store);
  const affected = reset ? accounts : target ? [target] : [];
  if ((reset || action === 'sign-out' || action === 'remove') && affected.some(item => runningTurns(store.accounts.get(item.id)))) {
    throw new Error('Wait for this account’s Antigravity turns to finish before signing out or removing it.');
  }

  const operation: Operation = {
    activity: operationLabels[action],
    accountId: target?.id ?? null,
    controller: new AbortController(),
    ...(action === 'install'
      ? { download: { phase: 'checking', downloadedBytes: 0, totalBytes: null, percent: null } }
      : {}),
  };
  const { signal } = operation.controller;
  const previous = store.saved;
  store.operation = operation;
  store.error = null;
  publish(store);
  void (async () => {
    try {
      if (action === 'install') {
        const release = await readAntigravityCliRelease(AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
        if (previous.version && previous.version !== release.version && !isNewerCliVersion(release.version, previous.version)) {
          throw new Error('The installed Antigravity CLI is newer than the published release.');
        }
        operation.download = {
          phase: 'downloading',
          downloadedBytes: 0,
          totalBytes: release.size ?? null,
          percent: release.size ? 0 : null,
        };
        publish(store);
        await installAntigravity(binDir(), release, AbortSignal.any([signal, AbortSignal.timeout(25 * 60_000)]), {
          onProgress(progress) {
            if (signal.aborted || store.operation !== operation) return;
            operation.download = progress;
            publish(store);
          },
        });
        await save(store, saved => ({ ...saved, version: release.version, binaryPath: undefined }));
        store.cliChecked = true;
        if (release.version) {
          for (const item of store.saved.accounts) {
            if (item.connected) void probeAccountUsage(store, item.id, { force: true });
          }
        }
        (store.cliRelease ??= {}).latest = release.version;
      } else if (action === 'detect' || action === 'binary') {
        const checking = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
        const manual = cleanCliPath(request.binaryPath || '');
        if (action === 'binary' && !path.isAbsolute(manual)) throw new Error('Enter an absolute path to the Antigravity CLI.');
        const configured = action === 'binary' ? manual : binary(store.saved.binaryPath);
        let cli = await findProviderCli('antigravity', configured, checking);
        let unsupportedVersion: string | undefined;
        const acceptSupported = (candidate: typeof cli) => {
          if (!candidate) return null;
          if (!isSupportedAntigravityCliVersion(candidate.version)) {
            unsupportedVersion ??= candidate.version;
            return null;
          }
          return candidate;
        };
        cli = acceptSupported(cli);
        if (action === 'detect') {
          if (!cli && store.saved.binaryPath) cli = acceptSupported(await findProviderCli('antigravity', binary(), checking));
          cli ??= acceptSupported(await findProviderCli('antigravity', '', checking));
        }
        checking.throwIfAborted();
        if (!cli && unsupportedVersion) {
          throw new Error(`Antigravity CLI ${unsupportedVersion} is unsupported. Update to ${MINIMUM_ANTIGRAVITY_VERSION} or newer in Settings → Subscription.`);
        }
        if (!cli && action === 'binary') throw new Error('This executable does not support Antigravity sign-in. Choose another path or install the CLI.');
        await save(store, saved => {
          const version = cli?.version ?? null;
          const binaryPath = cli ? (cli.path === binary() ? undefined : cli.path) : saved.binaryPath;
          return version === saved.version && binaryPath === saved.binaryPath ? saved : { ...saved, version, binaryPath };
        });
        store.cliChecked = true;
        if (cli?.version) {
          for (const item of store.saved.accounts) {
            if (item.connected) void probeAccountUsage(store, item.id, { force: true });
          }
        }
      } else if (reset) {
        let failure: unknown;
        for (const { id } of accounts) {
          try {
            await logout(store, id, signal);
            await markDisconnected(store, id);
          } catch (error) { failure ??= error; }
        }
        if (failure) throw failure;
      } else if (target) {
        const { id } = target;
        switch (action) {
          case 'sign-in':
            if (!accountId) await save(store, saved => ({ ...saved, accounts: [...saved.accounts, target] }));
            await signIn(store, id, operation);
            await save(store, saved => ({ ...saved, activeAccountId: id }));
            break;
          case 'switch':
            requireProfileSignIn(id);
            if (!target.models.length) await probe(store, id, signal);
            await save(store, saved => ({ ...saved, activeAccountId: id }));
            break;
          case 'refresh':
            await probe(store, id, signal);
            break;
          case 'sign-out':
            await logout(store, id, signal);
            await markDisconnected(store, id);
            break;
          case 'remove':
            await logout(store, id, signal);
            await save(store, saved => ({ ...saved, accounts: saved.accounts.filter(item => item.id !== id) }));
            store.accounts.delete(id);
            break;
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (target && authRequired(error)) {
        await markDisconnected(store, target.id).catch(() => undefined);
        store.error = 'Reconnect this Antigravity account with Google.';
      } else store.error = errorMessage(error, 'Antigravity could not complete the operation.');
    } finally {
      store.operation = undefined;
      if (runtimeAction && !store.error && (store.saved.version !== previous.version || store.saved.binaryPath !== previous.binaryPath)) {
        (store.cliRelease ??= {}).nextCheck = 0;
      }
      publish(store);
    }
  })();
  return publicState(store);
}

export function recordAntigravityUsage(accountId: string, model: string, usage: unknown, primary = true) {
  const store = runtime();
  const live = accountRuntime(store, accountId);
  if (primary) {
    const metrics = readModelUsage(usage ?? {});
    live.lastTurn = {
      model, completedAt: Date.now(), inputTokens: metrics.inputMeasured ? metrics.promptTokens : null,
      outputTokens: metrics.outputMeasured ? metrics.outputTokens : null,
    };
  }
  store.usageRevision++;
  publish(store);
  if (primary) void probeAccountUsage(store, accountId);
}

export function recordAntigravityLimit(
  accountId: string,
  limit: Omit<ProviderLimitObservation, 'observedAt'>,
) {
  const store = runtime();
  const live = accountRuntime(store, accountId);
  live.limit = { ...limit, observedAt: Date.now() };
  store.usageRevision++;
  publish(store);
  void probeAccountUsage(store, accountId, { force: true });
}

/** Keep the same profile across a turn's compaction, provider calls, and retries. */
export function antigravityOffersModel(model: string) {
  const store = runtime();
  return Boolean(store.saved.version && resolveOfferedAntigravityModel(turnAccount(store)?.models ?? [], model));
}

export function antigravityModelList() {
  const store = runtime();
  return store.saved.version ? turnAccount(store)?.models.map(model => ({ provider: 'antigravity' as const, model: model.id })) ?? [] : [];
}

function turnAccount(store: Runtime) {
  const scope = store.scope.getStore();
  return scope ? store.saved.accounts.find(account => account.id === scope.accountId && account.connected) : activeAccount(store);
}

export async function runWithAntigravityAccount<T>(run: () => Promise<T>, model?: string): Promise<T> {
  const store = runtime();
  if (changingRuntime(store.operation)) throw new Error('Wait for Antigravity to finish checking or installing the CLI.');
  const account = turnAccount(store);
  if (!store.saved.version || !account || signingOut(store.operation, account.id)) {
    throw new Error('Select a connected Antigravity account in Settings → Subscription.');
  }
  if (model && !resolveOfferedAntigravityModel(account.models, model)) {
    throw new Error('This model is unavailable on the active Antigravity account. Select an available model or switch accounts in Settings → Subscription.');
  }
  if (store.scope.getStore()) return run();
  const live = accountRuntime(store, account.id);
  live.leases++;
  publish(store);
  try { return await store.scope.run({ accountId: account.id }, run); }
  finally {
    live.leases--;
    publish(store);
  }
}

export async function withAntigravitySession<T>(options: SessionOptions & { turn: TurnSetup },
  run: (client: AntigravityAcpClient, setup: Awaited<ReturnType<typeof openClient>>) => Promise<T>): Promise<T> {
  const store = runtime();
  if (!initializeCodexBridge()) throw new Error('Connect Antigravity in EterX desktop under Settings → Subscription.');
  if (changingRuntime(store.operation)) throw new Error('Wait for Antigravity to finish checking or installing the CLI.');
  const account = turnAccount(store);
  if (!account || !store.saved.version || signingOut(store.operation, account.id)) {
    throw new Error('Sign in to Antigravity in Settings → Subscription before sending a message.');
  }
  // A running turn keeps the profile it opened, even if new turns use a different account.
  const live = accountRuntime(store, account.id);
  live.turns++;
  publish(store);
  let client: AntigravityAcpClient | undefined;
  try {
    requireProfileSignIn(account.id);
    await prepareAntigravityProfile(account.id);
    client = createClient(store, account.id, options);
    const setup = await openClient(client, account.id, options.turn);
    return await run(client, setup);
  } catch (error) {
    if (authRequired(error)) {
      await markDisconnected(store, account.id).catch(() => undefined);
      throw new Error('Antigravity needs a fresh Google sign-in. Reconnect in Settings → Subscription.');
    }
    throw error;
  } finally {
    await client?.dispose();
    live.turns--;
    publish(store);
  }
}
