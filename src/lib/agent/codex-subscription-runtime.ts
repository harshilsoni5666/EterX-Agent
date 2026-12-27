import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { OpenAI } from './model-clients';
import { MODEL_REQUEST_TIMEOUT_MS } from './model-request-policy';
import { isConcreteModelId } from './model-selector-store';
import { observeSubscriptionAccountUse } from '../telemetry/runtime';

type Bridge = { address: string; key: string } | null;
const runtime = globalThis as typeof globalThis & { __eterxCodexBridge?: Bridge };

/** Capture the private connection before any workspace subprocess inherits env. */
export function initializeCodexBridge(): Bridge {
  if (runtime.__eterxCodexBridge === undefined) {
    const address = process.env.ETERX_CODEX_BRIDGE_ADDRESS;
    const key = process.env.ETERX_CODEX_BRIDGE_KEY;
    delete process.env.ETERX_CODEX_BRIDGE_ADDRESS;
    delete process.env.ETERX_CODEX_BRIDGE_KEY;
    runtime.__eterxCodexBridge = address && key ? { address, key } : null;
  }
  return runtime.__eterxCodexBridge;
}

export function isTrustedDesktopSubscriptionRequest(request: Request): boolean {
  const key = initializeCodexBridge()?.key;
  const supplied = request.headers.get('x-eterx-subscription-control');
  if (!key || !supplied) return false;
  const expected = Buffer.from(key);
  const received = Buffer.from(supplied);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

async function readBridgeJson(path: '/v1/models' | '/v1/catalog' | '/v1/connection-count' | '/v1/codex-session', signal?: AbortSignal): Promise<unknown> {
  const bridge = initializeCodexBridge();
  if (!bridge || signal?.aborted) return undefined;
  const deadline = AbortSignal.timeout(2500);
  return new Promise(resolve => {
    const request = http.get({ socketPath: bridge.address, path,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      headers: { 'x-eterx-codex-bridge': bridge.key },
    }, response => {
      let data = '';
      let overflow = false;
      response.setEncoding('utf8');
      const maxBytes = (path === '/v1/codex-session' ? 24 : 2) * 1024 * 1024;
      response.on('data', chunk => {
        if (overflow) return;
        if (data.length + chunk.length > maxBytes) {
          overflow = true;
          data = '';
          return;
        }
        data += chunk;
      });
      response.on('error', () => resolve(undefined));
      response.on('end', () => {
        if (overflow) { resolve(undefined); return; }
        try {
          resolve(response.statusCode === 200 ? JSON.parse(data) : undefined);
        } catch { resolve(undefined); }
      });
    });
    request.on('error', () => resolve(undefined));
  });
}

export interface CodexSubscriptionCatalogModel {
  id: string;
  label: string;
  defaultEffort: string | null;
  efforts: string[];
  imageInput: boolean | null;
  fast?: boolean;
}

export interface CodexSubscriptionCatalog {
  status: string;
  catalogReady: boolean;
  catalogError: string | null;
  activeAccountId: string | null;
  models: CodexSubscriptionCatalogModel[];
}

export async function readCodexSubscriptionModelIds(signal?: AbortSignal): Promise<string[]> {
  const models = await readBridgeJson('/v1/models', signal);
  return Array.isArray(models) ? models.filter(id => typeof id === 'string' && isConcreteModelId(id)) : [];
}

export async function readCodexSubscriptionCatalog(signal?: AbortSignal): Promise<CodexSubscriptionCatalog | null> {
  const raw = await readBridgeJson('/v1/catalog', signal);
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const models: CodexSubscriptionCatalogModel[] = Array.isArray(record.models)
    ? record.models.flatMap((entry): CodexSubscriptionCatalogModel[] => {
        if (!entry || typeof entry !== 'object') return [];
        const item = entry as Record<string, unknown>;
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        if (!id || !isConcreteModelId(id)) return [];
        const efforts = Array.isArray(item.efforts)
          ? item.efforts.filter((effort): effort is string => typeof effort === 'string' && effort.trim().length > 0)
          : [];
        return [{
          id,
          label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : id,
          defaultEffort: typeof item.defaultEffort === 'string' && item.defaultEffort.trim() ? item.defaultEffort.trim() : null,
          efforts,
          imageInput: typeof item.imageInput === 'boolean' ? item.imageInput : null,
          ...(typeof item.fast === 'boolean' ? { fast: item.fast } : {}),
        }];
      })
    : [];
  return {
    status: typeof record.status === 'string' ? record.status : 'disconnected',
    catalogReady: Boolean(record.catalogReady),
    catalogError: typeof record.catalogError === 'string' ? record.catalogError : null,
    activeAccountId: typeof record.activeAccountId === 'string' ? record.activeAccountId : null,
    models,
  };
}

export async function readCodexConnectionCount() {
  const count = await readBridgeJson('/v1/connection-count');
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

export async function openCodexSubscriptionSession(model: string, signal?: AbortSignal) {
  const bridge = initializeCodexBridge();
  if (!bridge) return;
  const raw = await readBridgeJson('/v1/codex-session', signal) as {
    accountId: string; connectionId: string; models: CodexSubscriptionCatalogModel[];
    modelCatalog?: { models: unknown[] };
  } | undefined;
  signal?.throwIfAborted();
  if (!raw?.accountId || !raw.connectionId || !Array.isArray(raw.models)) return;
  const selected = raw.models.find(entry => entry.id === model);
  if (!selected) return;
  let switched = false;
  let accountId = raw.accountId;
  return { get accountId() { return accountId; }, connectionId: raw.connectionId, model: selected, catalog: raw.modelCatalog,
    changedConnection: () => switched,
    fetch: bridgeFetch(bridge, raw.connectionId, id => {
      switched = true;
      if (id) accountId = id;
    }) };
}

function bridgeFetch(bridge: NonNullable<Bridge>, initialConnection?: string, onSwitch?: (id?: string) => void): typeof fetch {
  // Pin a client to the first account it uses, including across tool rounds.
  let connection: string | undefined = initialConnection;
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== 'https://api.openai.com/v1/responses' || request.method !== 'POST') {
      throw new Error('ChatGPT plan usage supports the Responses endpoint.');
    }
    const body = Buffer.from(await request.arrayBuffer());
    const fastProfile = request.headers.get('x-eterx-codex-fast-profile');
    return new Promise<Response>((resolve, reject) => {
      const local = http.request({
        socketPath: bridge.address,
        path: '/v1/responses',
        method: 'POST',
        signal: request.signal,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          'x-eterx-codex-bridge': bridge.key,
          ...(onSwitch && { 'x-eterx-codex-native': '1' }),
          ...(connection ? { 'x-eterx-codex-connection': connection } : {}),
          ...(fastProfile ? { 'x-eterx-codex-fast-profile': fastProfile } : {}),
        },
      }, response => {
        const status = response.statusCode || 503;
        const current = response.headers['x-eterx-codex-connection'];
        // The private bridge only returns a new ID after an approved handoff.
        if (typeof current === 'string') {
          const profile = response.headers['x-eterx-codex-profile'];
          if (connection && connection !== current) onSwitch?.(typeof profile === 'string' ? profile : undefined);
          connection = current;
        }
        const account = response.headers['x-eterx-local-account'];
        if (status >= 200 && status < 300 && typeof account === 'string' && /^[a-f0-9]{64}$/.test(account)) {
          observeSubscriptionAccountUse('codex', account);
        }
        const headers = new Headers();
        for (const name of [
          'content-type', 'retry-after', 'retry-after-ms', 'x-request-id',
          'x-codex-primary-reset-at', 'x-codex-primary-reset-after-seconds',
          'x-codex-secondary-reset-at', 'x-codex-secondary-reset-after-seconds',
        ]) {
          const value = response.headers[name];
          if (typeof value === 'string') headers.set(name, value);
        }
        if (status === 204 || status === 304) {
          response.resume();
          resolve(new Response(null, { status, headers }));
          return;
        }
        const stream = Readable.toWeb(response) as ReadableStream<Uint8Array>;
        resolve(new Response(stream, { status, headers }));
      });
      local.once('error', reject);
      local.end(body);
    });
  };
}

export function createCodexSubscriptionClient(timeout = MODEL_REQUEST_TIMEOUT_MS): OpenAI {
  const bridge = initializeCodexBridge();
  if (!bridge) {
    throw new Error('ChatGPT plan usage is available in the EterX desktop app. Open Settings → Subscription to connect.');
  }
  return new OpenAI({
    apiKey: 'desktop-subscription',
    baseURL: 'https://api.openai.com/v1',
    timeout,
    maxRetries: 0,
    fetch: bridgeFetch(bridge),
  });
}
