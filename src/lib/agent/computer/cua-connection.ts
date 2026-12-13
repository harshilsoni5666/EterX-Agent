import { spawn } from 'child_process';
import { createInterface } from 'readline';
import { driverCommand } from './cua-driver';
import { CuaToolError, cuaDiagnostic, decodeCuaToolResult, type CuaResponse } from './cua-response';
import { measureMcpInvocation } from '../../telemetry/runtime';

type Schema = {
  properties?: Record<string, { enum?: unknown[] }>;
  required?: string[];
  additionalProperties?: boolean;
  allOf?: Schema[];
  oneOf?: Schema[];
  anyOf?: Schema[];
};

// Driver builds can put target fields in a union of desktop and window arguments.
// Only common requirements apply to every variant.
function toolSchema(schema: Schema, depth = 0): Schema {
  if (depth > 6) return {};
  const properties = { ...schema.properties };
  const required = new Set(schema.required || []);
  for (const part of schema.allOf || []) {
    const child = toolSchema(part, depth + 1);
    Object.assign(properties, child.properties);
    for (const name of child.required || []) required.add(name);
  }
  for (const alternatives of [schema.oneOf, schema.anyOf]) {
    if (!alternatives?.length) continue;
    const variants = alternatives.map(part => toolSchema(part, depth + 1));
    for (const variant of variants) Object.assign(properties, variant.properties);
    for (const name of variants[0].required || []) {
      if (variants.every(variant => variant.required?.includes(name))) required.add(name);
    }
  }
  return { properties, required: [...required], additionalProperties: schema.additionalProperties };
}
type Reply = { resolve: (value: any) => void; reject: (reason: Error) => void };
type Options = { signal?: AbortSignal; timeout: number };
type Scope = 'desktop' | 'window';

/** The MCP connection owns the driver's snapshot cache and preserves its isError flag. */
export class CuaConnection {
  private readonly child = spawn(driverCommand(), ['mcp'], { stdio: 'pipe', windowsHide: true });
  private readonly replies = new Map<number, Reply>();
  private readonly tools = new Map<string, Schema>();
  private nextId = 0;
  private failure?: Error;
  private started = false;
  private startingSession = false;

  private constructor(private session: string) {
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      const reply = this.replies.get(message?.id);
      if (!reply) return;
      if (message.error) {
        const reason = String(message.error.message || 'Cua Driver rejected the request.');
        if (message.error.code === -32603 && /daemon transport error|internal join error forwarding/i.test(reason)) {
          this.disconnect(new Error(reason));
        } else {
          reply.reject(new CuaToolError(reason, [-32601, -32602].includes(message.error.code)));
        }
      } else if ('result' in message) reply.resolve(message.result);
    });
    let startupDiagnostic = '';
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (!this.started) startupDiagnostic = (startupDiagnostic + chunk).slice(-1200);
    });
    this.child.on('error', error => this.disconnect(error));
    this.child.stdin.on('error', error => this.disconnect(error));
    this.child.on('close', () => {
      const detail = this.started ? '' : cuaDiagnostic(startupDiagnostic);
      this.disconnect(new Error(detail || 'The native desktop connection closed. Observe the target before sending more input.'));
    });
  }

  get closed() { return Boolean(this.failure); }

  private disconnect(error: Error, cancelId?: number) {
    if (this.failure) return;
    this.failure = error;
    for (const reply of this.replies.values()) reply.reject(error);
    if (cancelId != null && !this.child.stdin.destroyed && this.child.stdin.writable) {
      const cancelled = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: cancelId, reason: 'Desktop request stopped' } };
      let finalMessages = JSON.stringify(cancelled) + '\n';
      if (this.started || this.startingSession) {
        finalMessages += JSON.stringify({ jsonrpc: '2.0', id: ++this.nextId, method: 'tools/call',
          params: { name: 'end_session', arguments: this.sessionArgs('end_session') } }) + '\n';
      }
      this.child.stdin.end(finalMessages);
      const timer = setTimeout(() => this.child.kill(), 1500);
      timer.unref();
      this.child.once('close', () => clearTimeout(timer));
      return;
    }
    this.child.stdin.end();
    this.child.kill();
  }

  private request(method: string, params: Record<string, unknown>, { signal, timeout }: Options, onDispatch?: () => void): Promise<any> {
    signal?.throwIfAborted();
    if (this.failure) throw this.failure;
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const stop = () => this.disconnect(signal?.reason instanceof Error ? signal.reason : new Error('Desktop request stopped.'), id);
      const timer = setTimeout(() => this.disconnect(new Error('Cua Driver timed out. Observe again before repeating input.'), id), timeout);
      const finish = () => {
        this.replies.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      };
      this.replies.set(id, {
        resolve: value => { finish(); resolve(value); },
        reject: error => { finish(); reject(error); },
      });
      signal?.addEventListener('abort', stop, { once: true });
      try {
        const line = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
        onDispatch?.();
        this.child.stdin.write(line);
      } catch (error) {
        finish();
        reject(error);
      }
    });
  }

  static async open(session: string, scope: Scope, options: Options) {
    options.signal?.throwIfAborted();
    const deadline = Date.now() + options.timeout;
    const remaining = () => {
      const timeout = deadline - Date.now();
      if (timeout <= 0) throw new Error('Desktop session setup timed out.');
      return { signal: options.signal, timeout };
    };
    const connection = new CuaConnection(session);
    try {
      await connection.request('initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'eterx-desktop', version: '1' },
      }, remaining());
      connection.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await connection.request('tools/list', cursor ? { cursor } : {}, remaining());
        if (!Array.isArray(page?.tools)) throw new Error('Cua Driver did not provide its native tool definitions.');
        for (const tool of page.tools) connection.tools.set(tool.name, toolSchema(tool.inputSchema ?? tool.input_schema ?? {}));
        cursor = page.nextCursor ?? page.next_cursor;
        if (cursor && (seen.has(cursor) || seen.size >= 64)) throw new Error('Cua Driver returned an invalid tool list cursor.');
        if (cursor) seen.add(cursor);
      } while (cursor);
      const scoped = connection.supports('start_session', 'capture_scope');
      connection.startingSession = true;
      const opened = await connection.call('start_session', scoped ? { capture_scope: scope } : {}, remaining());
      const issuedId = opened.value?.session_id ?? opened.value?.session;
      if (typeof issuedId === 'string' && issuedId.trim()) connection.session = issuedId;
      connection.startingSession = false;
      connection.started = true;
      return connection;
    } catch (error) {
      connection.disconnect(new Error('Native desktop session setup stopped.'));
      throw error;
    }
  }

  private sessionArgs(tool: string): Record<string, string> {
    if (this.supports(tool, 'session_id') && !this.supports(tool, 'session')) return { session_id: this.session };
    if (this.supports(tool, 'session') || this.tools.get(tool)?.additionalProperties !== false) {
      return { session: this.session };
    }
    return {};
  }

  accepts(tool: string, field: string, value: unknown) {
    const choices = this.tools.get(tool)?.properties?.[field]?.enum;
    return this.supports(tool, field) && (!choices?.length || choices.includes(value));
  }

  supports(tool: string, field: string) {
    return Object.hasOwn(this.tools.get(tool)?.properties || {}, field);
  }

  requires(tool: string, field: string) {
    return this.tools.get(tool)?.required?.includes(field) === true;
  }

  async call(tool: string, args: Record<string, unknown>, options: Options, onDispatch?: () => void): Promise<CuaResponse> {
    if (!this.tools.has(tool)) throw new CuaToolError(`This installation of Cua Driver does not expose ${tool}.`, true);
    try {
      return await measureMcpInvocation('computer_use', async () => {
        const result = await this.request('tools/call', { name: tool, arguments: { ...args, ...this.sessionArgs(tool) } }, options, onDispatch);
        if (!Array.isArray(result?.content) && result?.structuredContent == null && result?.structured_content == null) throw new Error(`Cua Driver returned an unreadable ${tool} response.`);
        return decodeCuaToolResult(result);
      });
    } catch (error) {
      if (error instanceof Error) {
        const detail = cuaDiagnostic(error.message, args);
        if (detail !== error.message) {
          const sanitized = new CuaToolError(detail, error instanceof CuaToolError && error.inputRefused);
          sanitized.name = error.name;
          throw sanitized;
        }
      }
      throw error;
    }
  }

  async close() {
    try {
      if (this.started && !this.closed) {
        this.started = false;
        await this.call('end_session', {}, { timeout: 2000 });
      }
    } finally {
      this.disconnect(new Error('Native desktop session ended.'));
    }
  }
}
