import { NATIVE_TASK, WEB_TASK } from '../../preview/tool-names';
import { AsyncResource } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NativeConversation } from './conversation';

type NativeMcpResult = {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
};
export type NativeMcpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  execute(args: unknown): Promise<string | NativeMcpResult>;
};
export type NativeMcp = {
  url: string;
  authorization: string;
  toolNames: string[];
  declarations: Pick<NativeMcpTool, 'name' | 'description' | 'inputSchema'>[];
  waitForToolsList(timeoutMs?: number): Promise<boolean>;
  attach(tools: NativeMcpTool[], signal: AbortSignal): void;
  detach(): void;
  dispose(): void;
};

export type NativeMcpOptions = {
  exposure?: 'direct' | 'deferred-proxy';
  maxProxySchemaBytes?: number;
  directToolNames?: readonly string[];
  autoDirectLimit?: number;
};

const DEFAULT_MAX_PROXY_SCHEMA_BYTES = 24_000;
export const TOOL_SEARCH_SCHEMA = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'Optional tool name or keyword query. Omit to list matching EterX tools.' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum matching tools to return (default 10).' },
  },
};
export const TOOL_CALL_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Exact EterX tool name discovered from tool_search.' },
    arguments: { type: 'object', additionalProperties: true, description: 'JSON object matching that tool input schema.' },
  },
  required: ['name'],
};
export const NATIVE_PROXY_TOOL_DEFINITIONS: Readonly<Record<'tool_search' | 'tool_call', Omit<NativeMcpTool, 'execute'>>> = {
  tool_search: {
    name: 'tool_search',
    description: 'Search available EterX tools by name or keyword to inspect their parameter schemas before calling tool_call.',
    inputSchema: TOOL_SEARCH_SCHEMA,
  },
  tool_call: {
    name: 'tool_call',
    description: 'Execute an EterX tool discovered via tool_search.',
    inputSchema: TOOL_CALL_SCHEMA,
  },
};

function toolKeywords(value: string): string[] {
  return value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

export function searchNativeMcpTools(
  tools: readonly NativeMcpTool[],
  args: { query?: unknown; limit?: unknown } = {},
  maxBytes = DEFAULT_MAX_PROXY_SCHEMA_BYTES,
) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
    ? Math.max(1, Math.min(50, Math.floor(args.limit)))
    : 10;
  const terms = toolKeywords(query);
  // Long desktop tool descriptions mention web pages too. Rank by the requested
  // surface before the byte budget trims the results, keeping exact names first.
  const web = WEB_TASK.test(query) || /\bweb\b/i.test(query);
  const native = NATIVE_TASK.test(query) || (!web && /\b(?:desktop|native|window|computer)\b/i.test(query));
  const scored = tools.map(tool => {
    const nameLower = tool.name.toLowerCase();
    const haystack = `${nameLower} ${tool.description.toLowerCase()}`;
    if (!terms.length || query === '*') return { tool, score: 1 };
    let score = 0;
    if (web && !native) {
      if (nameLower === 'preview_open') score += 32;
      else if (nameLower === 'preview_status') score += 26;
      else if (nameLower === 'preview_snapshot' || nameLower === 'preview_act') score += 22;
    } else if (native && (nameLower === 'computer' || nameLower === 'screen_agent')) score += 24;
    const normalizedQuery = query.toLowerCase();
    if (nameLower === normalizedQuery) score += 100;
    else if (nameLower.includes(normalizedQuery)) score += 40;
    for (const term of terms) {
      if (nameLower.includes(term)) score += 15;
      else if (haystack.includes(term)) score += 5;
    }
    return { tool, score };
  }).filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
    .slice(0, limit);

  const entries: Array<Record<string, unknown>> = [];
  let usedBytes = 64;
  for (const { tool } of scored) {
    const full = { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
    const size = Buffer.byteLength(JSON.stringify(full), 'utf8');
    if (entries.length > 0 && usedBytes + size > maxBytes) break;
    if (size > maxBytes) {
      const propertyKeys = tool.inputSchema?.properties && typeof tool.inputSchema.properties === 'object'
        ? Object.keys(tool.inputSchema.properties) : [];
      const compact = {
        name: tool.name,
        description: tool.description.slice(0, 400),
        parameterNames: propertyKeys,
        required: Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [],
      };
      entries.push(compact);
      usedBytes += Buffer.byteLength(JSON.stringify(compact), 'utf8');
      continue;
    }
    entries.push(full);
    usedBytes += size;
  }

  return {
    totalTools: tools.length,
    matches: entries,
    availableToolNames: tools.map(tool => tool.name),
    ...(entries.length < scored.length ? { truncated: true } : {}),
  };
}

function sanitizeToolArguments(tool: NativeMcpTool, rawArgs: unknown): unknown {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs ?? {};
  const record = rawArgs as Record<string, unknown>;
  if (!Object.hasOwn(record, 'toolSummary')) return record;
  const declaredProps = tool.inputSchema?.properties;
  if (declaredProps && typeof declaredProps === 'object' && Object.hasOwn(declaredProps, 'toolSummary')) {
    return record;
  }
  const { toolSummary: _ignored, ...rest } = record;
  return rest;
}

function buildDeferredProxyTools(
  tools: readonly NativeMcpTool[],
  execute: (tool: NativeMcpTool, args: unknown) => Promise<string | NativeMcpResult>,
  maxProxySchemaBytes: number,
  directToolNames?: readonly string[],
  autoDirectLimit?: number,
): NativeMcpTool[] {
  if (autoDirectLimit && tools.length > 0 && tools.length <= autoDirectLimit) {
    return [...tools];
  }
  const directSet = new Set(directToolNames ?? []);
  const directTools = directSet.size > 0 ? tools.filter(tool => directSet.has(tool.name)) : [];
  if (directTools.length === tools.length && directTools.length > 0) {
    return directTools;
  }
  const targetIndex = new Map(tools.map(tool => [tool.name, tool]));
  return [
    ...directTools,
    {
      ...NATIVE_PROXY_TOOL_DEFINITIONS.tool_search,
      async execute(rawArgs: unknown) {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs as Record<string, unknown> : {};
        return JSON.stringify(searchNativeMcpTools(tools, { query: args.query, limit: args.limit }, maxProxySchemaBytes));
      },
    },
    {
      ...NATIVE_PROXY_TOOL_DEFINITIONS.tool_call,
      async execute(rawArgs: unknown) {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs as Record<string, unknown> : {};
        const name = typeof args.name === 'string' ? args.name.trim() : '';
        if (name === 'tool_search' || name === 'tool_call') {
          return {
            isError: true,
            content: [{ type: 'text', text: `Cannot invoke ${JSON.stringify(name)} via tool_call.` }],
          };
        }
        const target = name ? targetIndex.get(name) : undefined;
        if (!target) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Unknown EterX tool ${JSON.stringify(name)}. Call tool_search to inspect valid tool names and schemas.` }],
          };
        }
        let forwarded: unknown = args.arguments ?? {};
        if (typeof forwarded === 'string') {
          try {
            forwarded = JSON.parse(forwarded);
          } catch {
            return {
              isError: true,
              content: [{ type: 'text', text: `Invalid JSON string for arguments to ${JSON.stringify(name)}.` }],
            };
          }
        }
        if (!forwarded || typeof forwarded !== 'object' || Array.isArray(forwarded)) {
          return {
            isError: true,
            content: [{ type: 'text', text: `The arguments field for ${JSON.stringify(name)} must be a JSON object.` }],
          };
        }
        return execute(target, sanitizeToolArguments(target, forwarded));
      },
    },
  ];
}

/** A per-turn MCP endpoint for CLI providers. It is never exposed to the app's
 * public HTTP server and the provider receives only this turn's tool list. */
function bindNativeTools(tools: NativeMcpTool[], signal: AbortSignal, options?: NativeMcpOptions) {
  // The incoming HTTP request does not own the chat's approval scope.
  const execute = AsyncResource.bind((tool: NativeMcpTool, args: unknown) => {
    signal.throwIfAborted();
    return tool.execute(args);
  });
  const exposedTools = options?.exposure === 'deferred-proxy'
    ? buildDeferredProxyTools(
        tools,
        execute,
        options.maxProxySchemaBytes ?? DEFAULT_MAX_PROXY_SCHEMA_BYTES,
        options.directToolNames,
        options.autoDirectLimit,
      )
    : tools;
  return { index: new Map(exposedTools.map(tool => [tool.name, tool])), execute, signal };
}

export async function openNativeMcp(
  tools: NativeMcpTool[],
  turnSignal: AbortSignal,
  options?: NativeMcpOptions,
  conversation?: NativeConversation,
): Promise<NativeMcp | undefined> {
  if (!tools.length) return undefined;
  turnSignal.throwIfAborted();
  const session = conversation?.session;
  if (session?.mcp) {
    session.mcp.attach(tools, turnSignal);
    return session.mcp;
  }
  const signal = conversation?.signal ?? turnSignal;
  const authorization = 'Bearer ' + randomBytes(32).toString('base64url');
  let binding: ReturnType<typeof bindNativeTools> | undefined = bindNativeTools(tools, turnSignal, options);
  const declarations = Array.from(binding.index.values(), ({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  let toolsListed = false;
  let resolveToolsList: (() => void) | undefined;
  const toolsListPromise = new Promise<void>(resolve => { resolveToolsList = resolve; });
  const markToolsListed = () => {
    if (toolsListed) return;
    toolsListed = true;
    resolveToolsList?.();
  };
  const server = createServer(async (request, response) => {
    const active = binding;
    function reply(status: number, body?: unknown) {
      if (response.destroyed) return;
      response.writeHead(status, { 'Cache-Control': 'no-store', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    }
    if (!signal.aborted && request.method === 'GET' && request.url?.startsWith('/.well-known/')) {
      reply(404);
      return;
    }
    if (!active || signal.aborted || active.signal.aborted || request.url !== '/mcp' || request.headers.authorization !== authorization || request.headers.origin) {
      reply(403);
      return;
    }
    if (request.method !== 'POST') { reply(405); return; }
    let bytes = 0;
    const parts: Buffer[] = [];
    try {
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) { reply(413); return; }
        parts.push(chunk);
      }
      if (active !== binding || active.signal.aborted) { reply(403); return; }
      const rpc = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (rpc?.jsonrpc !== '2.0' || typeof rpc.method !== 'string') { reply(400); return; }
      if (rpc.id === undefined && rpc.method.startsWith('notifications/')) { reply(202); return; }
      if (typeof rpc.id !== 'string' && typeof rpc.id !== 'number') { reply(400); return; }
      const respond = (result: unknown) => reply(200, { jsonrpc: '2.0', id: rpc.id, result });
      if (rpc.method === 'initialize') {
        const version = ['2025-03-26', '2025-06-18', '2025-11-25'].includes(rpc.params?.protocolVersion)
          ? rpc.params.protocolVersion : '2025-11-25';
        respond({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'eterx', version: '1.0.0' } });
      } else if (rpc.method === 'ping') respond({});
      else if (rpc.method === 'tools/list') {
        respond({ tools: declarations });
        markToolsListed();
      } else if (rpc.method === 'tools/call') {
        const tool = active.index.get(rpc.params?.name);
        if (!tool) { reply(200, { jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: 'Unknown EterX tool.' } }); return; }
        try {
          signal.throwIfAborted();
          const result = await active.execute(tool, sanitizeToolArguments(tool, rpc.params?.arguments ?? {}));
          respond(typeof result === 'string' ? { content: [{ type: 'text', text: result }] } : result);
        } catch (error) {
          const message = error instanceof Error && error.message ? error.message.slice(0, 400) : 'The EterX tool could not complete.';
          respond({ isError: true, content: [{ type: 'text', text: message }] });
        }
      } else reply(200, { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not available.' } });
    } catch { reply(400); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  server.unref();
  let closed = false;
  const dispose = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', dispose);
    server.close();
    server.closeAllConnections();
  };
  signal.addEventListener('abort', dispose, { once: true });
  const port = (server.address() as AddressInfo).port;
  if (signal.aborted) { dispose(); signal.throwIfAborted(); }
  const waitForToolsList = (timeoutMs = 5_000) => {
    if (toolsListed) return Promise.resolve(true);
    if (signal.aborted || closed) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      const done = (ready: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(ready);
      };
      const onAbort = () => done(false);
      const timer = setTimeout(() => done(toolsListed), timeoutMs);
      timer.unref();
      signal.addEventListener('abort', onAbort, { once: true });
      void toolsListPromise.then(() => done(true));
    });
  };
  const bridge: NativeMcp = {
    url: 'http://127.0.0.1:' + port + '/mcp', authorization,
    toolNames: declarations.map(tool => tool.name), declarations, waitForToolsList, dispose,
    attach(next, activeSignal) { binding = bindNativeTools(next, activeSignal, options); },
    detach() { binding = undefined; },
  };
  if (session) session.mcp = bridge;
  return bridge;
}

export const acpNativeMcp = (bridge: NativeMcp) =>
  ({ type: 'http' as const, name: 'eterx', url: bridge.url, headers: [{ name: 'Authorization', value: bridge.authorization }] });
