import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { signalProviderProcess, spawnProviderProcess } from '../agent/native-provider/owned-process';
import { URL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { existsSync } from 'node:fs';
import path from 'node:path';
import appPackage from '../../../package.json';
import { measureMcpInvocation } from '../telemetry/runtime';
import {
  ConnectorRecord,
  getConnectorRecord,
  getMcpServerRecord,
  listMcpServerRecords,
  redactConnector,
  type ConnectorIdentity,
  type McpServerRecord,
} from './store';

type JsonRpcResponse = { id?: string | number; result?: any; error?: { message?: string; code?: number } };
const ETERX_CLIENT_VERSION = String(appPackage.version || '0.0.0');

const DEFAULT_CONNECTOR_ENDPOINTS: Record<string, { baseUrl: string; healthPath: string; authHeader?: string; tokenPrefix?: string }> = {
  github: { baseUrl: 'https://api.github.com', healthPath: '/user', tokenPrefix: 'Bearer' },
  gitlab: { baseUrl: 'https://gitlab.com/api/v4', healthPath: '/user', tokenPrefix: 'Bearer' },
  discord: { baseUrl: 'https://discord.com/api/v10', healthPath: '/users/@me', tokenPrefix: 'Bot' },
  jira: { baseUrl: '', healthPath: '/rest/api/3/myself', authHeader: 'Authorization', tokenPrefix: 'Basic' },
  linear: { baseUrl: 'https://api.linear.app', healthPath: '/graphql', tokenPrefix: 'Bearer' },
  notion: { baseUrl: 'https://api.notion.com/v1', healthPath: '/users/me', tokenPrefix: 'Bearer' },
  airtable: { baseUrl: 'https://api.airtable.com/v0', healthPath: '', tokenPrefix: 'Bearer' },
  stripe: { baseUrl: 'https://api.stripe.com/v1', healthPath: '/balance', tokenPrefix: 'Bearer' },
  shopify: { baseUrl: '', healthPath: '/admin/api/2024-10/shop.json', authHeader: 'X-Shopify-Access-Token' },
  hubspot: { baseUrl: 'https://api.hubapi.com', healthPath: '/crm/v3/objects/contacts?limit=1', tokenPrefix: 'Bearer' },
  homeassistant: { baseUrl: '', healthPath: '/api/', authHeader: 'Authorization', tokenPrefix: 'Bearer' },
  telegram: { baseUrl: 'https://api.telegram.org', healthPath: '', tokenPrefix: 'Bearer' },
  whatsapp: { baseUrl: 'https://graph.facebook.com', healthPath: '', tokenPrefix: 'Bearer' },
};

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function connectorRequestSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(30_000);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function assertSafeUrl(value: string, baseUrl?: string): URL {
  // Leading-slash tool paths are relative to the configured API root. Dropping
  // /api/v4 or /v1 here made valid saved connections call the wrong endpoint.
  const base = baseUrl ? new URL(baseUrl) : null;
  const basePath = base?.pathname.replace(/\/$/, '') || '';
  const alreadyRooted = base && value.startsWith('/') && basePath && (value === basePath || value.startsWith(`${basePath}/`) || value.startsWith(`${basePath}?`));
  const parsed = alreadyRooted
    ? new URL(value, baseUrl)
    : baseUrl && !/^https?:\/\//i.test(value)
      ? new URL(value.replace(/^\/+/, ''), `${baseUrl.replace(/\/$/, '')}/`)
      : new URL(value, baseUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Connector URLs must use HTTP or HTTPS.');
  if (parsed.username || parsed.password) throw new Error('Use the credential fields instead of credentials in a URL.');
  if (baseUrl) {
    const base = new URL(baseUrl);
    if (parsed.origin !== base.origin) throw new Error('Connector requests must stay on the configured API origin.');
  }
  return parsed;
}

function connectorDefaults(id: string): { baseUrl: string; healthPath: string; authHeader?: string; tokenPrefix?: string } {
  return DEFAULT_CONNECTOR_ENDPOINTS[id] || { baseUrl: '', healthPath: '', authHeader: 'Authorization', tokenPrefix: 'Bearer' };
}

function connectorBaseUrl(record: ConnectorRecord): string {
  return String(record.baseUrl || connectorDefaults(record.id).baseUrl || '').replace(/\/$/, '');
}

function authHeaders(record: ConnectorRecord): Record<string, string> {
  const credentials = record.credentials || {};
  if (record.id === 'jira' && credentials.email && credentials.apiToken) {
    return { Authorization: `Basic ${Buffer.from(`${credentials.email}:${credentials.apiToken}`).toString('base64')}` };
  }
  const token = credentials.token
    || credentials.apiKey
    || credentials.accessToken
    || credentials.botToken
    || credentials.authToken
    || credentials.apiToken
    || credentials.bearerToken
    || credentials.channelAccessToken
    || credentials.credential
    || '';
  const defaults = connectorDefaults(record.id);
  const header = record.authHeader || defaults.authHeader || (token ? 'Authorization' : '');
  if (!token || !header) return {};
  const prefix = record.tokenPrefix ?? defaults.tokenPrefix;
  return { [header]: prefix ? `${prefix} ${token}` : token };
}

function redactCredentialValues(message: string, record: ConnectorRecord, limit = 1000): string {
  let redacted = String(message || 'Connector request failed.');
  const secrets = Object.values(record.credentials || {})
    .map(value => String(value || '').trim())
    .filter(value => value.length >= 4)
    .sort((left, right) => right.length - left.length);
  for (const secret of secrets) redacted = redacted.split(secret).join('[redacted]');
  return redacted.slice(0, limit);
}

function parseBody(response: Response, raw: string): unknown {
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('json')) {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  return raw;
}

type ConnectorApiInput = { method?: string; path?: string; query?: Record<string, string | number | boolean>; body?: unknown; headers?: Record<string, string> };

export class ConnectorApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

export async function callConnectorApi(
  connectorId: string,
  input: ConnectorApiInput,
  options: { allowUnverified?: boolean; signal?: AbortSignal } = {},
) {
  const record = getConnectorRecord(connectorId);
  if (!record || (!record.connected && !options.allowUnverified)) throw new Error(`Connector ${connectorId} is not connected.`);
  return requestConnectorApi(record, input, options.signal);
}

export async function requestConnectorApi(record: ConnectorRecord, input: ConnectorApiInput, signal?: AbortSignal) {
  const baseUrl = connectorBaseUrl(record);
  if (!baseUrl) throw new Error(`Connector ${record.id} needs an API base URL before the agent can call it.`);
  const url = assertSafeUrl(String(input.path || '/'), baseUrl);
  for (const [key, value] of Object.entries(input.query || {})) url.searchParams.set(key, String(value));
  const method = String(input.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error(`Unsupported connector method: ${method}`);
  const headers: Record<string, string> = { accept: 'application/json, text/plain, */*', ...authHeaders(record), ...(input.headers || {}) };
  const hasBody = input.body !== undefined && input.body !== null && method !== 'GET';
  if (hasBody && !headers['content-type']) headers['content-type'] = 'application/json';
  const response = await fetch(url, {
    method,
    headers,
    redirect: 'error',
    body: hasBody ? (typeof input.body === 'string' ? input.body : JSON.stringify(input.body)) : undefined,
    signal: connectorRequestSignal(signal),
  });
  const raw = await response.text();
  const data = parseBody(response, raw);
  if (!response.ok) {
    const message = typeof data === 'object' && data ? (data as any).message || (data as any).error : data;
    throw new ConnectorApiError(redactCredentialValues(`${record.id} API returned ${response.status}: ${String(message || raw || response.statusText).slice(0, 500)}`, record), response.status);
  }
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    data,
  };
}

export async function requestConnectorLog(record: ConnectorRecord, pathname: string, signal?: AbortSignal) {
  const baseUrl = connectorBaseUrl(record);
  const initial = assertSafeUrl(pathname, baseUrl);
  const deadline = connectorRequestSignal(signal);
  const limit = 256 * 1024;
  let url = initial;
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(url, {
      headers: { accept: 'text/plain, application/octet-stream, */*', ...(url.origin === initial.origin ? authHeaders(record) : {}) },
      redirect: 'manual', signal: deadline,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) break;
      const next = new URL(location, url);
      const githubStorage = record.id === 'github' && next.protocol === 'https:' && !next.port &&
        (next.hostname.endsWith('.actions.githubusercontent.com') || next.hostname.endsWith('.blob.core.windows.net') || next.hostname === 'objects.githubusercontent.com');
      if (next.username || next.password || (next.origin !== initial.origin && !githubStorage)) {
        throw new ConnectorApiError('Open the job on the provider to view its log.', 422);
      }
      url = next;
      continue;
    }
    if (!response.ok || !response.body || /text\/html/i.test(response.headers.get('content-type') || '')) {
      await response.body?.cancel();
      throw new ConnectorApiError(`The provider could not return this job log (${response.status}).`, response.ok ? 422 : response.status);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let body = '';
    let bytes = 0;
    let truncated = false;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const remaining = limit - bytes;
        if (chunk.value.length > remaining) {
          body += decoder.decode(chunk.value.subarray(0, remaining), { stream: true });
          truncated = true;
          await reader.cancel();
          break;
        }
        body += decoder.decode(chunk.value, { stream: true });
        bytes += chunk.value.length;
      }
      body += decoder.decode();
    } finally { reader.releaseLock(); }
    return { text: body ? redactCredentialValues(stripVTControlCharacters(body), record, limit) : '', truncated };
  }
  throw new ConnectorApiError('Open the job on the provider to view its log.', 422);
}

export async function testConnectorRecord(record: ConnectorRecord, signal?: AbortSignal): Promise<{ ok: boolean; status: number; message: string; identity?: ConnectorIdentity }> {
  const baseUrl = connectorBaseUrl(record);
  if (!baseUrl) return { ok: false, status: 0, message: 'An API base URL is required for this connector.' };
  const defaults = connectorDefaults(record.id);
  let healthPath = String(record.healthPath || defaults.healthPath || '/');
  // Token-in-path APIs are supported without ever returning the expanded URL.
  if (record.id === 'telegram' && (record.credentials?.botToken || record.credentials?.token)) {
    healthPath = `/bot${record.credentials.botToken || record.credentials.token}/getMe`;
  }
  if (record.id === 'whatsapp' && record.credentials?.phoneNumberId) {
    healthPath = `/${record.credentials.phoneNumberId}`;
  }
  try {
    const result = await requestConnectorApi(record, record.id === 'linear'
      ? { method: 'POST', path: healthPath, body: { query: '{ viewer { id name email } }' } }
      : { method: 'GET', path: healthPath }, signal);
    if (record.id === 'linear' && !asObject(asObject(result.data).data).viewer) {
      return { ok: false, status: 422, message: 'Linear could not verify this account. Check the API credential and endpoint.' };
    }
    const type = result.headers['content-type'] || '';
    if (/text\/html/i.test(type) || (typeof result.data === 'string' && /^\s*(?:<!doctype html|<html)/i.test(result.data))) return { ok: false, status: result.status, message: 'The endpoint returned a web page. Use an authenticated API identity endpoint.' };
    const payload = asObject(result.data);
    if (payload.ok === false || payload.success === false || payload.error || (Array.isArray(payload.errors) ? payload.errors.length > 0 : payload.errors)) return { ok: false, status: result.status, message: 'The API rejected the request. Review the credential and identity endpoint.' };
    const profile = record.id === 'linear' ? asObject(asObject(payload.data).viewer) : payload;
    const name = profile.name || profile.displayName || profile.login || profile.username;
    const handle = profile.login || profile.username || profile.email || profile.emailAddress;
    const identity = ['github', 'gitlab', 'jira', 'linear'].includes(record.id) && (typeof name === 'string' || typeof handle === 'string')
      ? {
        name: typeof name === 'string' && name ? redactCredentialValues(name, record, 160) : '',
        handle: typeof handle === 'string' && handle ? redactCredentialValues(handle, record, 160) : '',
      } : undefined;
    return { ok: true, status: result.status, message: 'Connection verified.', identity };
  } catch (error) {
    signal?.throwIfAborted();
    return {
      ok: false,
      status: 0,
      message: redactCredentialValues(error instanceof Error ? error.message : String(error), record),
    };
  }
}

function jsonRpcError(response: JsonRpcResponse): never {
  throw new Error(response.error?.message || `MCP request failed (${response.error?.code || 'unknown'}).`);
}

function findRpcPayload(raw: string, id: string): JsonRpcResponse | null {
  try {
    const parsed = JSON.parse(raw);
    return String(parsed?.id) === id ? parsed : null;
  } catch { /* Some servers send newline-separated notifications first. */ }
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const candidate = line.startsWith('data:') ? line.slice(5).trim() : line;
    try {
      const parsed = JSON.parse(candidate);
      if (String(parsed?.id) === id) return parsed;
    } catch { /* stream keep-alive or non-JSON output */ }
  }
  return null;
}

async function readMcpEvents(body: ReadableStream<Uint8Array>, id: string): Promise<JsonRpcResponse | null> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const lineParts: string[] = [];
  const data: string[] = [];
  let size = 0;
  try {
    for (;;) {
      const packet = await reader.read();
      // Flush both a trailing UTF-8 fragment and an unterminated final event.
      const chunk = packet.done ? decoder.decode() + '\n\n' : decoder.decode(packet.value, { stream: true });
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf('\n', start);
        const end = newline < 0 ? chunk.length : newline;
        size += end - start;
        if (size > 8 * 1024 * 1024) throw new Error('MCP response exceeded the supported size.');
        const part = chunk.slice(start, end);
        if (newline < 0) {
          lineParts.push(part);
          break;
        }
        let line = lineParts.length ? lineParts.join('') + part : part;
        lineParts.length = 0;
        start = newline + 1;
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        if (line) continue;
        size = 0;
        if (!data.length) continue;
        try {
          const candidate = JSON.parse(data.join('\n'));
          if (String(candidate?.id) === id) return candidate;
        } catch { /* Keep-alive or unrelated event. */ }
        data.length = 0;
      }
      if (packet.done) return null;
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

async function httpMcpRpc(
  server: NonNullable<ReturnType<typeof getMcpServerRecord>>,
  method: string,
  params: Record<string, unknown>,
  { sessionId, protocolVersion, signal }: { sessionId?: string; protocolVersion?: string; signal?: AbortSignal },
): Promise<{ result: any; sessionId?: string }> {
  if (!server?.endpoint) throw new Error('MCP server endpoint is missing.');
  const id = cryptoRandomId();
  const notification = method === 'notifications/initialized';
  const response = await fetch(assertSafeUrl(server.endpoint), {
    method: 'POST',
    redirect: 'error',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...(server.headers || {}), ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}), ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id }), method, params }),
    signal: connectorRequestSignal(signal),
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`MCP server returned HTTP ${response.status}.`); }
  if (notification) { await response.body?.cancel(); return { result: null }; }
  const payload = response.headers.get('content-type')?.includes('text/event-stream') && response.body
    ? await readMcpEvents(response.body, id)
    : findRpcPayload(await response.text(), id);
  if (!payload) throw new Error('MCP server returned no JSON-RPC response.');
  if (payload.error) jsonRpcError(payload);
  return { result: payload.result, sessionId: response.headers.get('mcp-session-id') || undefined };
}

function cryptoRandomId(): string {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function stdioLaunch(server: NonNullable<ReturnType<typeof getMcpServerRecord>>) {
  let command = server.command || '';
  const args = [...(server.args || [])];
  if (process.platform !== 'win32') return { command, args };
  const name = path.basename(command).replace(/\.cmd$/i, '').toLowerCase();
  if (name === 'npx' || name === 'npm') {
    const directories = [path.dirname(command), path.dirname(process.execPath), ...(process.env.PATH || '').split(path.delimiter)];
    const cli = directories.map(directory => path.join(directory.replace(/^"|"$/g, ''), 'node_modules', 'npm', 'bin', `${name}-cli.js`)).find(candidate => existsSync(candidate));
    if (!cli) throw new Error('Could not locate the npm runtime. Install Node.js or use node.exe with the MCP server script as its first argument.');
    return { command: process.execPath, args: [cli, ...args] };
  }
  if (/\.(cmd|bat)$/i.test(command)) throw new Error('Use the executable or node.exe script behind this Windows command file. Shell command files are not supported as MCP transports.');
  return { command, args };
}

async function stdioMcpRpc(
  server: NonNullable<ReturnType<typeof getMcpServerRecord>>,
  requests: Array<{ id: string; method: string; params?: Record<string, unknown> }>,
  signal?: AbortSignal,
): Promise<JsonRpcResponse[]> {
  signal?.throwIfAborted();
  if (!server?.command) throw new Error('stdio MCP server command is missing.');
  const launch = stdioLaunch(server);
  const child = spawnProviderProcess(() => spawn(launch.command, launch.args, {
    shell: false, windowsHide: true, cwd: server.cwd || undefined,
    env: { ...process.env, ...(server.env || {}),
      ...(launch.command === process.execPath && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
  }));
  const expected = new Set(requests.map(request => request.id));
  const responses = new Map<string, JsonRpcResponse>();
  const fragments: string[] = [];
  let pendingChars = 0;
  let initialized = false;
  try {
    await new Promise<void>((resolve, reject) => {
      let finished = false;
      const finish = (reason?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (reason) reject(reason);
        else resolve();
      };
      const fail = (reason: Error) => finish(reason);
      const abort = () => fail(signal?.reason instanceof Error ? signal.reason : new Error('MCP request cancelled.'));
      const timer = setTimeout(() => fail(new Error('MCP stdio server timed out.')), 30000);
      child.stdin.on('error', fail);
      child.stdout.on('error', fail);
      child.stderr.on('error', fail);
      child.on('error', fail);
      child.on('close', code => { if (responses.size !== expected.size) fail(new Error(`MCP stdio server exited before responding (${code ?? 'unknown'}).`)); });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) return abort();
      // Drain stderr without persisting arbitrary server output or credentials.
      child.stderr.resume();
      child.stdout.setEncoding('utf8');
      const consume = (chunk: string) => {
        // Parse each byte once, even when a large tool response arrives in
        // thousands of pipe fragments. Keep the limit per JSON-RPC record.
        let start = 0;
        while (!finished && start < chunk.length) {
          const newline = chunk.indexOf('\n', start);
          const end = newline < 0 ? chunk.length : newline;
          pendingChars += end - start;
          if (pendingChars > 8 * 1024 * 1024) return fail(new Error('MCP response exceeded the supported size.'));
          const part = chunk.slice(start, end);
          if (newline < 0) { fragments.push(part); return; }
          const line = fragments.length ? fragments.join('') + part : part;
          fragments.length = 0;
          pendingChars = 0;
          start = newline + 1;
          let payload: JsonRpcResponse;
          try { payload = JSON.parse(line); } catch { continue; }
          if (!payload || !expected.has(String(payload.id))) continue;
          responses.set(String(payload.id), payload);
          if (String(payload.id) === requests[0].id && !initialized) {
            if (payload.error) { fail(new Error(payload.error.message || 'MCP initialization failed.')); return; }
            if (!['2025-06-18', '2025-03-26', '2024-11-05'].includes(payload.result?.protocolVersion)) { fail(new Error('The MCP server selected an unsupported protocol version.')); return; }
            initialized = true;
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
            for (const request of requests.slice(1)) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...request })}\n`);
          }
          if (responses.size === expected.size) finish();
        }
      };
      child.stdout.on('data', consume);
      child.stdout.once('end', () => { if (pendingChars) consume('\n'); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...requests[0] })}\n`);
    });
    return requests.map(request => responses.get(request.id)!).filter(Boolean);
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      signalProviderProcess(child, 'SIGTERM');
      const force = setTimeout(() => signalProviderProcess(child, 'SIGKILL'), 1000);
      force.unref();
      child.once('exit', () => clearTimeout(force));
    }
  }
}

function requireMcpServer(serverId: string, allowDisabled = false): McpServerRecord {
  const server = getMcpServerRecord(serverId);
  if (!server || (!server.enabled && !allowDisabled)) throw new Error(`MCP server ${serverId} is not enabled.`);
  return server;
}

async function mcpRpc(server: McpServerRecord, method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  signal?.throwIfAborted();
  try {
    if (server.transport === 'stdio') {
      const initializeId = cryptoRandomId();
      const requestId = cryptoRandomId();
      const responses = await stdioMcpRpc(server, [
        { id: initializeId, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'eterx-agent', version: ETERX_CLIENT_VERSION } } },
        { id: requestId, method, params },
      ], signal);
      const response = responses.find(item => String(item.id) === requestId);
      if (!response) throw new Error('MCP stdio server returned no response.');
      if (response.error) jsonRpcError(response);
      return response.result;
    }
    const initialize = await httpMcpRpc(server, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'eterx-agent', version: ETERX_CLIENT_VERSION } }, { signal });
    const version = String(initialize.result?.protocolVersion || '');
    if (!['2025-06-18', '2025-03-26'].includes(version)) throw new Error('The MCP server selected an unsupported HTTP protocol version.');
    const session = { sessionId: initialize.sessionId, protocolVersion: version, signal };
    await httpMcpRpc(server, 'notifications/initialized', {}, session);
    const response = await httpMcpRpc(server, method, params, session);
    return response.result;
  } catch (reason) {
    signal?.throwIfAborted();
    let message = reason instanceof Error ? reason.message : String(reason);
    const secrets = [...Object.values(server.headers || {}), ...Object.values(server.env || {})];
    for (const value of secrets) {
      for (const secret of [value, value.replace(/^(?:Bearer|Basic|Bot)\s+/i, '')]) if (secret.length >= 4) message = message.split(secret).join('[redacted]');
    }
    throw new Error(message.slice(0, 1000));
  }
}

export async function listMcpServerTools(server: McpServerRecord, signal?: AbortSignal): Promise<any> {
  const result = await mcpRpc(server, 'tools/list', {}, signal);
  if (!Array.isArray(result?.tools)) throw new Error('The MCP server returned an invalid tools list.');
  return result;
}

type PendingToolList = { controller: AbortController; result: Promise<any>; readers: number };
const pendingToolLists = new Map<string, PendingToolList>();

export async function listConnectedMcpTools(serverId: string, options: { allowDisabled?: boolean; signal?: AbortSignal } = {}): Promise<any> {
  const { signal } = options;
  signal?.throwIfAborted();
  // Resolve permissions on every call. Only concurrent, identical discovery
  // reads share a transport. No completed list, credential or tool execution
  // is cached by server name across configuration changes.
  const server = requireMcpServer(serverId, options.allowDisabled);
  const key = createHash('sha256').update(JSON.stringify(server)).digest('hex');
  let entry = pendingToolLists.get(key);
  if (!entry) {
    const controller = new AbortController();
    const result = listMcpServerTools(server, controller.signal).finally(() => {
      if (pendingToolLists.get(key)?.controller === controller) pendingToolLists.delete(key);
    });
    entry = { controller, result, readers: 0 };
    pendingToolLists.set(key, entry);
  }
  const job = entry;
  job.readers++;
  let onAbort: (() => void) | undefined;
  try {
    const result = signal ? await new Promise<any>((resolve, reject) => {
      onAbort = () => reject(signal.reason ?? new Error('MCP discovery cancelled.'));
      signal.addEventListener('abort', onAbort, { once: true });
      job.result.then(resolve, reject);
      if (signal.aborted) onAbort();
    }) : await job.result;
    signal?.throwIfAborted();
    return job.readers > 1 ? structuredClone(result) : result;
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    if (--job.readers === 0 && pendingToolLists.get(key) === job) {
      pendingToolLists.delete(key);
      job.controller.abort();
    }
  }
}

export async function callConnectedMcpTool(serverId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  return measureMcpInvocation('external_mcp', async () => {
    const result = await mcpRpc(requireMcpServer(serverId), 'tools/call', { name, arguments: args }, signal);
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('The MCP server returned an invalid tool result.');
    return result;
  }, result => result.isError === true);
}

export function listConnectorRuntimeStatus(): Array<Record<string, unknown>> {
  return listMcpServerRecords().map(redactConnector);
}

export { DEFAULT_CONNECTOR_ENDPOINTS, WRITE_METHODS, authHeaders, connectorBaseUrl };
