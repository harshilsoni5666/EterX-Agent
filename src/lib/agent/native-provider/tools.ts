import { AsyncResource } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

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
export type NativeMcp = { url: string; authorization: string; toolNames: string[]; dispose(): void };

/** A per-turn MCP endpoint for CLI providers. It is never exposed to the app's
 * public HTTP server and the provider receives only this turn's tool list. */
export async function openNativeMcp(tools: NativeMcpTool[], signal: AbortSignal): Promise<NativeMcp | undefined> {
  if (!tools.length) return undefined;
  signal.throwIfAborted();
  const authorization = 'Bearer ' + randomBytes(32).toString('base64url');
  const index = new Map(tools.map(tool => [tool.name, tool]));
  // The incoming HTTP request does not own the chat's approval scope.
  const execute = AsyncResource.bind((tool: NativeMcpTool, args: unknown) => tool.execute(args));
  const server = createServer(async (request, response) => {
    function reply(status: number, body?: unknown) {
      if (response.destroyed) return;
      response.writeHead(status, { 'Cache-Control': 'no-store', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    }
    if (signal.aborted || request.url !== '/mcp' || request.headers.authorization !== authorization || request.headers.origin) {
      reply(403);
      return;
    }
    if (request.method !== 'POST') { reply(405); return; }
    let bytes = 0;
    const parts: Buffer[] = [];
    try {
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 512 * 1024) { reply(413); return; }
        parts.push(chunk);
      }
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
      else if (rpc.method === 'tools/list') respond({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      else if (rpc.method === 'tools/call') {
        const tool = index.get(rpc.params?.name);
        if (!tool) { reply(200, { jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: 'Unknown EterX tool.' } }); return; }
        try {
          signal.throwIfAborted();
          const result = await execute(tool, rpc.params?.arguments ?? {});
          respond(typeof result === 'string' ? { content: [{ type: 'text', text: result }] } : result);
        } catch {
          respond({ isError: true, content: [{ type: 'text', text: 'The EterX tool could not complete.' }] });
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
  return { url: 'http://127.0.0.1:' + port + '/mcp', authorization, toolNames: [...index.keys()], dispose };
}

export const acpNativeMcp = (bridge: NativeMcp) =>
  ({ type: 'http' as const, name: 'eterx', url: bridge.url, headers: [{ name: 'Authorization', value: bridge.authorization }] });
