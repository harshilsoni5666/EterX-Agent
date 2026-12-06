import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import appPackage from '../../../package.json';
import { getEterxDataDir } from '../agent/storage-paths';
import bundledRates from '../usage/bundled-rates.json';
import { logTelemetryVolume } from './diagnostics';
import { openOutbox } from './outbox';
import { readPostHogConfig, sendToPostHog, type CaptureReceipt } from './posthog';
import { resolveTelemetryEnabled } from './preference';
import {
  BATCH_LIMIT, DAY_MS, catalogModel, defaultUsageRoute, isObject, isTelemetryVersion, normalizeDimensions,
  normalizeMeasurements, normalizeProperties, restrictModelProperties,
  type DimensionInput, type Dimensions, type Measurements, type TelemetryEvent, type TelemetryEventName,
  type PropertyInput, type SubscriptionTelemetryProvider, type TelemetryProperties,
} from './protocol';

type Scope = {
  dimensions: Dimensions;
  properties?: TelemetryProperties;
  turnId?: string;
  turnFeature?: Dimensions['feature'];
  providerRoute?: { provider: string; route: 'api' | 'subscription' };
};
type Outcome = NonNullable<Dimensions['outcome']>;
type Feature = NonNullable<Dimensions['feature']>;
type Store = ReturnType<typeof openOutbox>;
type StoreWrite = (store: Store) => void;
type DesktopRecord = {
  name: TelemetryEventName;
  key: string;
  at: number;
  properties: PropertyInput;
  dimensions?: DimensionInput;
  measurements?: Measurements;
};
const TICK_MS = 5_000;
const HEARTBEAT_MS = 2 * 60 * 60_000;
const INVENTORY_MS = 10 * 60_000;
const MAINTENANCE_MS = 5 * 60_000;
const CATCH_UP_MS = 1_250;
const MAX_DEFERRED_WRITES = 2_048;
const globalState = globalThis as typeof globalThis & {
  __eterxProductTelemetry?: {
    scope: AsyncLocalStorage<Scope>;
    bootId: string;
    store?: Store;
    timer?: ReturnType<typeof setInterval>;
    inFlight?: AbortController;
    heartbeatAt: number;
    maintenanceAt: number;
    retryStorageAt: number;
    postHog?: ReturnType<typeof readPostHogConfig>;
    configReadAt: number;
    nextDeliveryWarning: number;
    preference: { checkedAt: number; signature?: string; enabled: boolean };
    nextInventoryAt?: number;
    releaseObserved?: boolean;
    deferredWrites?: StoreWrite[];
  };
};
const state = globalState.__eterxProductTelemetry ??= {
  scope: new AsyncLocalStorage<Scope>(), bootId: randomUUID(),
  heartbeatAt: 0, maintenanceAt: 0, retryStorageAt: 0, configReadAt: 0, nextDeliveryWarning: 0,
  preference: { checkedAt: 0, enabled: false },
};

const publicModels = bundledRates.providers as Record<string, Record<string, unknown>>;
const isDesktopRuntime = () => Boolean(process.env.ETERX_DESKTOP_PARENT_PID || process.env.ETERX_DESKTOP_DEV === '1');
const observedAccounts = new Map<string, number>();

function enabled(refresh = false): boolean {
  const policy = process.env.ETERX_TELEMETRY_ENABLED?.trim().toLowerCase();
  if (policy === 'false' || policy === 'true') return policy === 'true';
  const now = Date.now();
  if (!refresh && now - state.preference.checkedAt < 1_000) return state.preference.enabled;
  try {
    const settingsDir = path.join(getEterxDataDir(), 'settings');
    const files = ['preferences.json', 'preferences.backup.json'].flatMap(name => {
      const file = path.join(settingsDir, name);
      const stat = statSync(file, { throwIfNoEntry: false });
      return stat ? [{ file, signature: [name, stat.ino, stat.mtimeMs, stat.size].join(':') }] : [];
    });
    if (!files.length) {
      state.preference = { checkedAt: now, enabled: isDesktopRuntime() };
      return state.preference.enabled;
    }
    const signature = files.map(file => file.signature).join('|');
    if (signature !== state.preference.signature) {
      let preferences: unknown;
      for (const { file } of files) {
        try {
          preferences = JSON.parse(readFileSync(file, 'utf8'));
          if (isObject(preferences)) break;
        } catch { /* A corrupt primary file can have a valid backup. */ }
      }
      const rawSettings = isObject(preferences) ? preferences.eterx_settings : null;
      const settings: unknown = rawSettings === undefined ? {} : typeof rawSettings === 'string' ? JSON.parse(rawSettings) : null;
      state.preference = { checkedAt: now, signature, enabled: isObject(settings) && resolveTelemetryEnabled(settings.telemetry, isDesktopRuntime()) };
    }
  } catch {
    state.preference = { checkedAt: now, enabled: false };
  }
  state.preference.checkedAt = now;
  return state.preference.enabled;
}

function localStore() {
  return state.store ??= openOutbox();
}

function withStore<T>(operation: (store: Store) => T): T | undefined {
  if (state.retryStorageAt > Date.now()) return;
  try { return operation(localStore()); } catch {
    state.retryStorageAt = Date.now() + 5_000;
    console.warn('[Telemetry] Local outbox is temporarily unavailable.');
  }
}

// A short local lock should delay incoming measurements rather than dropping them.
// The desktop handoff uses its own durable spool and acknowledges only committed writes.
function deferStoreWrite(write: StoreWrite) {
  const pending = state.deferredWrites ??= [];
  if (pending.length >= MAX_DEFERRED_WRITES) return false;
  pending.push(write);
  return true;
}

function writeToStore(write: StoreWrite): boolean {
  if (!state.deferredWrites?.length && withStore(store => { write(store); return true; })) return true;
  deferStoreWrite(write);
  return false;
}

function flushDeferredWrites(store: Store) {
  const pending = state.deferredWrites;
  if (!pending?.length) return;
  let saved = 0;
  try {
    for (; saved < Math.min(pending.length, 256); saved++) pending[saved](store);
  } finally {
    pending.splice(0, saved);
  }
}

function runtimeContext() {
  const version = process.env.ETERX_APP_VERSION || appPackage.version;
  const desktop = isDesktopRuntime();
  const platform = ['darwin', 'win32', 'linux'].includes(process.platform) ? process.platform : 'other';
  const serverOs = platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : platform;
  const arch = ['arm64', 'x64', 'ia32', 'arm'].includes(process.arch) ? process.arch : 'other';
  const dimensions = normalizeDimensions({
    platform, arch, version, runtime: desktop ? 'desktop' : 'server',
    channel: process.env.NODE_ENV !== 'production' ? 'development' : version.includes('-') ? 'preview' : 'stable',
  });
  return { dimensions, properties: { serverArch: arch, serverOs, serverAppVersion: appPackage.version,
    appCoreVersion: process.env.ETERX_APP_CORE_VERSION || appPackage.version } };
}

const idNamespaces: Partial<Record<TelemetryEventName, string>> = {
  'client.turn.requested': 'turn.requested',
  'provider.turn.completed': 'turn.finished',
  'provider.request.completed': 'model.request',
};

function eventId(token: string, name: TelemetryEventName, localKey?: string) {
  const namespace = idNamespaces[name] ?? name;
  return localKey ? createHmac('sha256', token).update(JSON.stringify([namespace, localKey])).digest('hex').slice(0, 32)
    : randomUUID().replaceAll('-', '');
}

function localReference(token: string, kind: string, key: string): string {
  return createHmac('sha256', token).update(JSON.stringify([kind, key])).digest('hex').slice(0, 32);
}

function makeEvent(
  token: string, name: TelemetryEventName, dimensions: Dimensions, measurements?: Measurements,
  properties?: PropertyInput, localKey?: string, at = Date.now(),
): TelemetryEvent {
  const runtime = runtimeContext();
  const safe = restrictModelProperties(normalizeProperties({
    ...runtime.properties, ...properties, provider: dimensions.provider ?? properties?.provider,
    model: dimensions.model ?? properties?.model,
    clientAppVersion: properties?.clientAppVersion ?? (properties?.clientType === 'desktop' ? runtime.dimensions.version : undefined),
  }), publicModels);
  return { id: eventId(token, name, localKey), at, name, dimensions: { ...runtime.dimensions, ...dimensions, model: safe.model },
    measurements: measurements && normalizeMeasurements(measurements), properties: safe, receivedAt: Date.now() };
}

export function recordTelemetry(
  name: TelemetryEventName, properties: PropertyInput = {},
  options: {
    dimensions?: DimensionInput; measurements?: Measurements; key?: string; at?: number;
    turnId?: string; usage?: 'main' | 'child';
  } = {},
): boolean {
  if (!enabled()) return true;
  initializeTelemetry();
  const scope = state.scope.getStore();
  const dimensions = normalizeDimensions({ origin: scope?.dimensions.origin, ...(options.dimensions ?? scope?.dimensions) });
  const at = options.at ?? Date.now();
  return writeToStore(store => {
    store.record(
      makeEvent(store.token, name, dimensions, options.measurements, { ...scope?.properties, ...properties }, options.key, at),
      options.turnId ?? scope?.turnId, options.usage,
    );
  });
}

export function recordDesktopTelemetryBatch(records: DesktopRecord[]): boolean {
  if (!records.length || !enabled(true)) return true;
  initializeTelemetry();
  return withStore(store => {
    store.recordDesktopBatch(records.map(item => makeEvent(
      store.token, item.name, normalizeDimensions(item.dimensions ?? {}), item.measurements,
      item.properties, item.key, item.at,
    )));
    return true;
  }) === true;
}

export function withTelemetryScope<T>(dimensions: DimensionInput, run: () => T, properties?: PropertyInput): T {
  const parent = state.scope.getStore();
  return state.scope.run({
    ...parent, dimensions: normalizeDimensions({ ...parent?.dimensions, ...dimensions }),
    properties: properties ? { ...parent?.properties, ...normalizeProperties(properties) } : parent?.properties,
  }, run);
}

export function withProviderConnection<T>(provider: string, route: 'api' | 'subscription', run: () => T): T {
  const parent = state.scope.getStore();
  return state.scope.run({ dimensions: {}, ...parent, providerRoute: { provider, route } }, run);
}

function connectionRoute(provider: unknown, scope = state.scope.getStore()) {
  const resolved = scope?.providerRoute;
  return resolved && resolved.provider === provider ? resolved.route : defaultUsageRoute(provider);
}

type ObservedState = 'app.theme.observed' | 'app.workspace_view.observed' | 'subscription.accounts.observed';

// Emit the latest value on a change and one snapshot per UTC day. The outbox
// owns the comparison so restarts and duplicate windows don't inflate counts.
export function observeTelemetryState(
  name: ObservedState, identity: string, value: string, properties: PropertyInput,
  reportUnchanged = true,
) {
  if (!enabled()) return;
  initializeTelemetry();
  const at = Date.now();
  writeToStore(store => store.observe(name + ':' + identity, value, at, () =>
    makeEvent(store.token, name, {}, undefined, properties, undefined, at), reportUnchanged));
}

export function observeSubscriptionConnections(provider: SubscriptionTelemetryProvider, subscription: number, api = 0) {
  observeTelemetryState('subscription.accounts.observed', provider, JSON.stringify([subscription, api]), {
    provider, subscriptionConnections: subscription, apiConnections: api,
  }, subscription > 0 || api > 0);
}

export function observeSubscriptionAccountUse(provider: SubscriptionTelemetryProvider, localAccountId: string) {
  if (!enabled() || !localAccountId) return;
  initializeTelemetry();
  const at = Date.now();
  const day = Math.floor(at / DAY_MS);
  writeToStore(store => {
    const subscriptionAccountRef = localReference(store.token, 'subscription-account', JSON.stringify([provider, localAccountId]));
    if (observedAccounts.get(subscriptionAccountRef) === day) return;
    store.record(makeEvent(store.token, 'subscription.account.used', { provider, usageRoute: 'subscription' }, undefined,
      { subscriptionAccountRef }, JSON.stringify([day, subscriptionAccountRef]), at));
    if (observedAccounts.size >= 256) observedAccounts.clear();
    observedAccounts.set(subscriptionAccountRef, day);
  });
}

export function publicTelemetryModel(provider: unknown, model: unknown) {
  return catalogModel(publicModels, provider, model);
}

export function observeTelemetryClient(properties: PropertyInput, localSession: string) {
  recordTelemetry('client.connected', properties, { key: JSON.stringify([state.bootId, localSession]) });
}

export function refreshTelemetryPreference() {
  if (!enabled(true)) {
    state.inFlight?.abort();
    state.deferredWrites = [];
  }
}

export function observeLocalInstallation(counts: { threadCount: number; projectCount: number }) {
  if (runtimeContext().dimensions.runtime !== 'desktop') return;
  recordTelemetry('install.owner_observed', { ...counts, observedBy: 'chat_store', ownerSource: 'local_profile' }, {
    key: new Date().toISOString().slice(0, 10),
  });
}

export async function measureMcpInvocation<T>(
  tool: NonNullable<Dimensions['tool']>, operation: () => Promise<T>, failed: (value: T) => boolean = () => false,
): Promise<T> {
  const started = performance.now();
  const scope = state.scope.getStore();
  const callerOrigin = scope?.dimensions.origin === 'gateway' ? 'gateway'
    : scope?.dimensions.role === 'main' || scope?.dimensions.role === 'child' ? 'agent' : 'user';
  let outcome: 'success' | 'error' = 'error';
  let errorCode: Dimensions['error'];
  try {
    const result = await operation();
    outcome = failed(result) ? 'error' : 'success';
    if (outcome === 'error') errorCode = 'upstream';
    return result;
  } catch (error) {
    errorCode = providerErrorCategory(error);
    throw error;
  } finally {
    const durationMs = Math.round(performance.now() - started);
    recordTelemetry('mcp.tool.invoked', {
      tool, outcome, errorCode, callerOrigin, callerDepth: scope?.properties?.callerDepth ?? (scope ? 0 : undefined),
      callerProvider: scope?.dimensions.provider, callerModel: scope?.dimensions.model,
    }, { measurements: { durationMs, durationReports: 1 } });
  }
}

export function beginTelemetryTurn(localKey: string, input: DimensionInput, details: PropertyInput = {}, chatId?: string) {
  const dimensions = normalizeDimensions({
    ...input, role: 'main', usageRoute: connectionRoute(input.provider), model: catalogModel(publicModels, input.provider, input.model),
  });
  const parent = state.scope.getStore();
  const origin = dimensions.origin;
  const properties = normalizeProperties({
    ...parent?.properties,
    clientType: origin === 'gateway' ? 'gateway' : origin && origin !== 'interactive' ? 'automation' : parent?.properties?.clientType,
    surface: origin === 'gateway' ? 'gateway' : origin && origin !== 'interactive' ? 'background' : parent?.properties?.surface,
    createdBy: origin === 'proxy' ? 'agent' : origin === 'scheduled' || origin === 'background' ? 'system' : 'user',
    creationSource: origin === 'scheduled' ? 'scheduler' : origin === 'gateway' ? 'gateway' : origin === 'proxy' ? 'proxy'
      : dimensions.feature === 'builder' ? 'builder' : 'composer',
    scheduled: origin === 'scheduled', subagent: false, reportVersion: 1, ...details,
  });
  let turnId: string | undefined;
  if (enabled()) {
    initializeTelemetry();
    const at = Date.now();
    const begin = (store: Store) => {
      const chatRef = chatId && localReference(store.token, 'chat', chatId);
      const requested = makeEvent(store.token, 'client.turn.requested', dimensions, undefined, { ...properties, chatRef }, localKey, at);
      return store.beginTurn(requested, eventId(store.token, 'provider.turn.completed', localKey)) ? requested.id : null;
    };
    const started = state.deferredWrites?.length ? undefined : withStore(begin);
    if (started) turnId = started;
    else if (started === undefined && state.store && deferStoreWrite(begin)) {
      turnId = eventId(state.store.token, 'client.turn.requested', localKey);
    }
  }
  return {
    run<T>(operation: () => T): T {
      return state.scope.run({ dimensions, properties, turnId, turnFeature: dimensions.feature, providerRoute: parent?.providerRoute }, operation);
    },
    finish(outcome: 'succeeded' | 'failed' | 'cancelled', at?: number) {
      const id = turnId;
      if (!id) return;
      if (!enabled()) {
        withStore(store => store.discardTurn(id));
        return;
      }
      const finishedAt = at ?? Date.now();
      writeToStore(store => {
        const volume = store.finishTurn(id, outcome, finishedAt);
        if (volume) logTelemetryVolume(volume);
      });
    },
    hasSession() {
      const id = turnId;
      return Boolean(id && withStore(store => store.hasSession(id)));
    },
  };
}

export function updateTelemetryTurn(properties: PropertyInput, counts: Measurements = {}) {
  const id = state.scope.getStore()?.turnId;
  if (id && enabled()) writeToStore(store => store.updateTurn(id, normalizeProperties(properties), normalizeMeasurements(counts)));
}

export function recordProviderDispatch(provider: string, model: string, serviceTier?: unknown) {
  const scope = state.scope.getStore();
  if (!scope?.turnId || scope.dimensions.role !== 'main' || scope.dimensions.feature !== scope.turnFeature || !enabled()) return;
  const id = scope.turnId;
  const dimensions = normalizeDimensions({
    ...scope.dimensions, provider, model: publicTelemetryModel(provider, model), serviceTier, usageRoute: connectionRoute(provider, scope),
  });
  const at = Date.now();
  writeToStore(store => store.dispatchTurn(id,
    makeEvent(store.token, 'provider.turn.sent', dimensions, undefined, scope.properties, id, at),
    makeEvent(store.token, 'provider.session.started', dimensions, { sessionCount: 1 }, scope.properties, id, at),
    eventId(store.token, 'provider.session.stopped', id),
  ));
}

export function providerErrorCategory(error: unknown): Dimensions['error'] {
  const details = isObject(error) ? error : {};
  const value = details.status ?? details.statusCode;
  const status = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'authentication';
  if (status === 408 || status === 504 || details.name === 'TimeoutError' || details.name === 'APIConnectionTimeoutError') return 'timeout';
  if (status >= 500 && status <= 599) return 'upstream';
  if (status >= 400 && status <= 499) return 'invalid_request';
  if (details.name === 'APIConnectionError' || details.code === 'ECONNRESET' || details.code === 'ECONNREFUSED') return 'network';
  return 'unknown';
}

export function recordProviderRequest(input: {
  id: string;
  provider: string;
  model: string;
  observedModel?: string;
  serviceTier?: unknown;
  at?: number;
  outcome: Outcome;
  error?: Dimensions['error'];
  feature?: Feature;
  measurements: Measurements;
}) {
  const scope = state.scope.getStore();
  const provider = normalizeDimensions({ provider: input.provider }).provider ?? 'unknown';
  const feature = input.feature ?? scope?.dimensions.feature;
  const role = scope?.dimensions.role === 'main' && feature !== scope.turnFeature
    ? 'auxiliary' : scope?.dimensions.role ?? 'auxiliary';
  const requestKind = feature ?? 'generation';
  const dimensions = normalizeDimensions({
    ...scope?.dimensions, provider, model: catalogModel(publicModels, provider, input.model), role,
    feature, outcome: input.outcome, error: input.error, serviceTier: input.serviceTier, requestKind, usageRoute: connectionRoute(provider, scope),
  });
  const usageReported = (input.measurements.usageReports ?? 0) > 0;
  const roleInTurn = role === 'child' ? 'child' : role === 'main' && feature === scope?.turnFeature ? 'main' : undefined;
  return recordTelemetry('provider.request.completed', {
    observedModel: input.observedModel, terminalStatus: input.outcome === 'succeeded' ? 'completed' : input.outcome,
    segment: role === 'child' ? 'child' : feature ?? role, usageScope: role === 'child' ? 'child' : 'request',
    usageReported, reportVersion: 1,
    usageStatus: !usageReported ? 'missing' : input.measurements.inputReports && input.measurements.outputReports ? 'reported' : 'partial',
    durationSeconds: input.measurements.durationMs === undefined ? undefined : Math.round(input.measurements.durationMs / 1000),
  }, {
    dimensions, measurements: normalizeMeasurements({
      ...input.measurements, requests: 1, durationReports: Number(input.measurements.durationMs !== undefined),
    }),
    key: input.id, at: input.at, turnId: roleInTurn ? scope?.turnId : undefined, usage: roleInTurn,
  });
}

export async function measureFeature<T>(
  feature: Feature, operation: () => Promise<T>,
  summarize: (value: T) => { success?: boolean; pending?: boolean; provider?: unknown; model?: unknown } = () => ({}),
  signal?: AbortSignal,
): Promise<T> {
  const start = performance.now();
  const parent = state.scope.getStore()?.dimensions;
  const role = parent?.role === 'child' ? 'child' : 'auxiliary';
  let outcome: Outcome = 'failed';
  let provider: unknown;
  let model: unknown;
  try {
    const value = await withTelemetryScope({ feature, role }, operation);
    const summary = summarize(value);
    provider = summary.provider === 'xai' ? 'grok' : summary.provider === 'google' ? 'gemini' : summary.provider;
    model = catalogModel(publicModels, provider, summary.model);
    outcome = summary.pending ? 'pending' : summary.success === false ? 'failed' : 'succeeded';
    return value;
  } catch (error) {
    if (signal?.aborted) outcome = 'cancelled';
    throw error;
  } finally {
    const dimensions = normalizeDimensions({ ...parent, role, feature, outcome, provider, model });
    recordTelemetry('feature.used', {}, {
      dimensions, measurements: { durationMs: Math.round(performance.now() - start), durationReports: 1 },
    });
  }
}

function retryDelay(failures: number, retryAfter?: string, pause = false) {
  const ceiling = Math.min(300_000, 2_000 * 2 ** Math.min(failures, 8));
  const delay = Math.max(pause ? 60_000 : 0, Math.round(ceiling * (0.5 + Math.random() * 0.5)));
  if (!retryAfter) return delay;
  const requested = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1_000 : Date.parse(retryAfter) - Date.now();
  return Number.isFinite(requested) ? Math.max(delay, Math.min(requested, 86_400_000)) : delay;
}

async function tick() {
  const allowed = enabled(true);
  observePackagedRelease(allowed);
  if (!allowed) {
    state.inFlight?.abort();
    state.deferredWrites = [];
    return;
  }
  if (state.inFlight) return;
  const now = Date.now();
  if (isDesktopRuntime() && now >= (state.nextInventoryAt ?? 0)) {
    state.nextInventoryAt = now + INVENTORY_MS + Math.random() * 30_000;
    void import('./subscription-inventory').then(({ observeSubscriptionInventory }) => observeSubscriptionInventory()).catch(() => {});
  }
  if (now - state.configReadAt >= 60_000) {
    state.configReadAt = now;
    state.postHog = readPostHogConfig();
  }
  const config = state.postHog;
  const batch = withStore(store => {
    flushDeferredWrites(store);
    if (now >= state.maintenanceAt) {
      for (const volume of store.recoverTurns()) logTelemetryVolume(volume);
      const { expired, evicted } = store.prune(now);
      if (expired || evicted) logTelemetryVolume({ kind: 'retention', expiredEvents: expired, evictedEvents: evicted });
      state.maintenanceAt = now + MAINTENANCE_MS;
    }
    store.flushDueRollups(now);
    heartbeat(store, now);
    const leased = config ? store.acquire(now) : undefined;
    return leased ? { ...leased, token: store.token } : undefined;
  });
  if (!config || !batch) return;

  const controller = new AbortController();
  state.inFlight = controller;
  let result: CaptureReceipt;
  try {
    result = await sendToPostHog(config, batch, AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]));
  } catch {
    result = { settled: [], dropped: 0, attemptedEvents: 0, jsonBodyBytes: 0, gzipBodyBytes: 0, failure: 'transport' };
  }
  state.inFlight = undefined;
  const requestFailure = result.failure && result.failure !== 'partial_receipt';
  const failures = requestFailure ? Math.min(batch.failures + 1, 20) : 0;
  const nowAfter = Date.now();
  const remaining = result.settled.length < batch.events.length;
  const paused = ['http_400', 'http_401', 'http_402', 'http_403', 'http_415', 'invalid_receipt'].includes(result.failure ?? '');
  const externalDelay = requestFailure || result.retryAfter ? retryDelay(failures, result.retryAfter, paused) : 0;
  const retryAt = nowAfter + (remaining ? Math.max(externalDelay, retryDelay(batch.attempts)) : 0);
  const catchUp = !requestFailure && batch.events.length === BATCH_LIMIT;
  const cooldownAt = nowAfter + (externalDelay || (catchUp ? CATCH_UP_MS : 0));
  withStore(store => store.release(batch, result.settled, retryAt, cooldownAt, failures));
  if (!controller.signal.aborted) logTelemetryVolume({
    kind: 'delivery', attempt: batch.attempts, attemptedEvents: result.attemptedEvents,
    acknowledgedEvents: result.settled.length - result.dropped, droppedEvents: result.dropped + batch.unreadable,
    retryEvents: batch.events.length - result.settled.length, jsonBodyBytes: result.jsonBodyBytes,
    gzipBodyBytes: result.gzipBodyBytes, failure: result.failure,
  });
  if ((result.failure || result.dropped || batch.unreadable) && nowAfter >= state.nextDeliveryWarning && !controller.signal.aborted) {
    state.nextDeliveryWarning = nowAfter + 60_000;
    console.warn('[Telemetry] PostHog delivery status:', result.failure ?? 'events_rejected', result.dropped + batch.unreadable);
  }
  if (catchUp) setTimeout(() => void tick(), CATCH_UP_MS + Math.random() * 750).unref();
}

function heartbeat(store: ReturnType<typeof openOutbox>, now: number) {
  if (now < state.heartbeatAt) return;
  store.record(makeEvent(store.token, 'server.boot.heartbeat', {}, undefined, { boot: state.heartbeatAt === 0 }));
  state.heartbeatAt = now + HEARTBEAT_MS + Math.random() * 3 * 60_000;
}

function observePackagedRelease(reporting: boolean) {
  if (state.releaseObserved || process.env.ETERX_DESKTOP_RELEASE_TRACKING !== '1' || !isDesktopRuntime()) return;
  const version = process.env.ETERX_APP_VERSION;
  if (!isTelemetryVersion(version)) return;
  let initial: unknown;
  try {
    initial = JSON.parse(readFileSync(path.join(getEterxDataDir(), 'desktop-profile-origin.json'), 'utf8'));
  } catch { return; }
  if (!isObject(initial) || !isTelemetryVersion(initial.version) || typeof initial.firstLaunch !== 'boolean'
      || typeof initial.at !== 'number' || !Number.isSafeInteger(initial.at) || initial.at <= 0 || initial.at > Date.now()) return;
  const origin = { version: initial.version, firstLaunch: initial.firstLaunch, at: initial.at,
    previousVersion: isTelemetryVersion(initial.previousVersion) ? initial.previousVersion : undefined };
  state.releaseObserved = withStore(store => {
    store.observeRelease(version, origin, (name, previousAppVersion, at) =>
      makeEvent(store.token, name, {}, undefined, {
        clientType: 'desktop', surface: 'desktop', observedBy: 'app_runtime', previousAppVersion,
      }, undefined, at), reporting);
    return true;
  });
}

export function initializeTelemetry() {
  if (state.timer || process.env.NEXT_PHASE === 'phase-production-build') return;
  state.timer = setInterval(() => void tick(), TICK_MS + Math.random() * 3_000);
  state.timer.unref();
  const allowed = enabled();
  observePackagedRelease(allowed);
  if (allowed) withStore(store => heartbeat(store, Date.now()));
}
