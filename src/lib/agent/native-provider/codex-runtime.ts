import path from 'node:path';
import { discardNativeSessions } from './conversation';
import type { CodexCliStatus, NativeProviderRequest } from '../../native-provider-contract';
import { availableCliUpdate, isNewerCliVersion } from '../cli-download';
import { pollCliRelease, type CliReleasePoll } from '../cli-release-poll';
import { readDurableJsonSync, writeDurableJsonSync } from '../durable-json-store';
import { getEterxDataDir } from '../storage-paths';
import { waitForSubscriptionHandoff } from '../subscription-handoff';
import { readCodexConnectionCount } from '../codex-subscription-runtime';
import { cleanCliPath, findProviderCli, isLocalCliExecutable } from './cli';
import { waitForNative } from './shared';
import { canInstallCodex, installCodex, managedCodexPath, readCodexRelease } from './codex-installation';
import { NativeProviderSetupError } from './types';

type Settings = Pick<CodexCliStatus, 'mode' | 'binaryPath'>;
type Runtime = {
  saved: Settings;
  version: string | null;
  checkedAt: number;
  connectionCheckedAt?: number;
  release: CliReleasePoll;
  publish?: () => void;
  error?: string;
  retryAfter?: number;
  action?: {
    activity: NonNullable<CodexCliStatus['activity']>;
    controller: AbortController;
    download?: CodexCliStatus['download'];
    finished?: Promise<void>;
  };
  sessions: Map<AbortController, { model: string; finished: Promise<void> }>;
};
const globals = globalThis as typeof globalThis & { __eterxCodexRuntime?: Runtime };
const root = () => path.join(getEterxDataDir(), 'native-providers', 'codex');
const settingsFile = () => path.join(root(), 'runtime.json');

function runtime(): Runtime {
  if (globals.__eterxCodexRuntime) return globals.__eterxCodexRuntime;
  const result = readDurableJsonSync(settingsFile());
  const saved = result.status === 'ok' ? result.data as Partial<Settings> : undefined;
  return globals.__eterxCodexRuntime = {
    saved: {
      mode: saved?.mode === 'http' ? 'http' : 'auto',
      binaryPath: typeof saved?.binaryPath === 'string' && path.isAbsolute(saved.binaryPath) ? saved.binaryPath : '',
    },
    checkedAt: 0, version: null, release: {}, sessions: new Map(),
  };
}

function save(store: Runtime, settings: Settings) {
  writeDurableJsonSync(settingsFile(), JSON.stringify(settings));
  store.saved = settings;
}

export function codexCliSnapshot(): CodexCliStatus {
  const store = runtime();
  return {
    ...store.saved, version: store.version, cliChecked: Boolean(store.checkedAt),
    canInstallCli: canInstallCodex, cliUpdateVersion: availableCliUpdate(store.version, store.release.latest),
    activity: store.action?.activity ?? null, error: store.error,
    download: store.action?.download, runningTurns: store.sessions.size,
  };
}

export function watchCodexCli(publish: () => void) {
  const store = runtime();
  store.publish = publish;
  if (!store.checkedAt && !store.action) {
    if (store.saved.binaryPath) {
      void startAction(store, false);
      return;
    }
    if (store.saved.mode === 'auto' && (store.connectionCheckedAt ?? 0) <= Date.now()) {
      store.connectionCheckedAt = Date.now() + 2 * 60_000;
      void readCodexConnectionCount().then(count => {
        if (typeof count !== 'number') return;
        store.connectionCheckedAt = Infinity;
        if (count > 0 && !store.checkedAt && !store.action && !store.saved.binaryPath && store.saved.mode === 'auto') {
          void startAction(store, false);
        }
      }).catch(() => undefined);
    }
  }
  if (!canInstallCodex || !store.version || store.action) return;
  pollCliRelease(store.release, async signal => {
    const current = store.saved.binaryPath;
    const [installed, latest] = await Promise.all([
      findProviderCli('codex', current, signal), readCodexRelease(signal),
    ]);
    if (store.action || current !== store.saved.binaryPath) return;
    if (!installed && isLocalCliExecutable(current)) throw new Error('Could not check the installed Codex CLI version.');
    store.release.latest = latest.version;
    store.version = installed?.version ?? null;
    store.checkedAt = Date.now();
    publish();
  });
}

async function detect(store: Runtime, manual: string | undefined, signal: AbortSignal) {
  const configured = manual ?? store.saved.binaryPath;
  const managed = managedCodexPath(root());
  let cli = configured ? await findProviderCli('codex', configured, signal) : null;
  if (!manual) {
    if (!cli && configured !== managed) cli = await findProviderCli('codex', managed, signal);
    cli ??= await findProviderCli('codex', '', signal);
  }
  signal.throwIfAborted();
  if (manual && !cli) throw new NativeProviderSetupError('Choose an official Codex executable with app-server support.');
  if (cli && cli.path !== store.saved.binaryPath) save(store, { ...store.saved, binaryPath: cli.path });
  store.version = cli?.version ?? null;
}

function startAction(store: Runtime, installing: boolean, manual?: string) {
  const action: NonNullable<Runtime['action']> = {
    controller: new AbortController(), activity: installing ? 'installing' : 'checking-cli',
    ...(installing && { download: { phase: 'checking', downloadedBytes: 0, totalBytes: null, percent: null } }),
  };
  store.action = action;
  store.error = undefined;
  store.retryAfter = undefined;
  const signal = AbortSignal.any([action.controller.signal, AbortSignal.timeout(installing ? 25 * 60_000 : 45_000)]);
  action.finished = (async () => {
    try {
      if (!installing) return await detect(store, manual, signal);
      const release = await readCodexRelease(AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      if (store.version && isNewerCliVersion(store.version, release.version)) {
        throw new NativeProviderSetupError('Your Codex CLI is newer than the published release.');
      }
      await installCodex(root(), release, signal, progress => {
        action.download = progress;
        store.publish?.();
      });
      save(store, { ...store.saved, binaryPath: managedCodexPath(root()) });
      store.version = store.release.latest = release.version;
    } catch (error) {
      if (!action.controller.signal.aborted) {
        store.error = error instanceof NativeProviderSetupError ? error.message
          : installing ? 'Could not download or verify Codex. Retry or choose an installed executable.'
            : 'Could not check the Codex installation. Try Find CLI again.';
      }
    } finally {
      store.action = undefined;
      store.checkedAt = Date.now();
      store.release.nextCheck = 0;
      store.publish?.();
    }
  })();
  store.publish?.();
  return action.finished;
}

export function codexCliAction(request: NativeProviderRequest, publish: () => void) {
  const store = runtime();
  store.publish = publish;
  if (request.action === 'cancel') {
    if (store.action?.activity === 'installing') store.action.controller.abort();
    return;
  }
  // The settings panel and the desktop watcher may discover the same CLI
  // concurrently. Both should observe the single in-progress lookup.
  if (request.action === 'detect' && store.action?.activity === 'checking-cli') return;
  if (store.action || store.sessions.size) throw new NativeProviderSetupError('Wait for current Codex CLI work to finish.');
  discardNativeSessions('codex');
  if (request.action === 'switch' && (request.codexMode === 'auto' || request.codexMode === 'http')) {
    save(store, { ...store.saved, mode: request.codexMode });
    store.retryAfter = undefined;
    store.error = undefined;
    publish();
    return;
  }
  if (request.action === 'install' && canInstallCodex) return void startAction(store, true);
  if (request.action === 'detect') return void startAction(store, false);
  if (request.action === 'binary') {
    const file = cleanCliPath(request.binaryPath ?? '');
    if (path.isAbsolute(file)) return void startAction(store, false, file);
  }
  throw new NativeProviderSetupError('Choose a valid Codex CLI action or executable path.');
}

export function activeCodexSessions() {
  return [...runtime().sessions.values()];
}

export async function interruptCodexSessions() {
  discardNativeSessions('codex');
  const sessions = [...runtime().sessions];
  for (const [controller] of sessions) controller.abort(new Error('CANCELLED_BY_USER'));
  await Promise.all(sessions.map(([, session]) => session.finished));
}

/** Pin the executable for a whole run. Account switching is independent and
 * is coordinated by the existing desktop bridge at model request boundaries. */
export async function acquireCodexRuntime(model: string, signal?: AbortSignal) {
  const store = runtime();
  signal?.throwIfAborted();
  if (store.saved.mode === 'http' || store.action?.activity === 'installing') return;
  if (store.retryAfter && Date.now() < store.retryAfter) return;
  const detect = !store.checkedAt || Boolean(store.retryAfter) || (store.version
    ? !isLocalCliExecutable(store.saved.binaryPath) : Date.now() - store.checkedAt > 60_000);
  const pending = store.action?.finished ?? (detect && !store.action ? startAction(store, false) : undefined);
  if (pending) await (signal ? waitForNative(pending, signal) : pending);
  await waitForSubscriptionHandoff(signal);
  signal?.throwIfAborted();
  if (!store.version || store.action || store.saved.mode !== 'auto') return;
  const controller = new AbortController();
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  store.sessions.set(controller, { model, finished });
  store.publish?.();
  return {
    binaryPath: store.saved.binaryPath,
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    startupFailed() {
      store.retryAfter = Date.now() + 60_000;
      store.error = 'Codex CLI could not start with EterX tools. Using Direct for now. Try Find CLI or update Codex.';
    },
    release() {
      store.sessions.delete(controller);
      finish();
      store.publish?.();
    },
  };
}
