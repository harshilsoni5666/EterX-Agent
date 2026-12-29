import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { providerCliEnvironment } from './cli';
import { forceKillCliTree, spawnProviderProcess, waitForProviderExit } from './owned-process';
import { NativeProviderSetupError, type NativeTurn } from './types';
import { PLAN_KEY_ENV, type CodexTransport } from './codex-transport';

type Params = Record<string, any>;
type Pending = {
  method: string;
  resolve(value: any): void;
  reject(reason: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

const MAX_FRAME = 100 * 1024 * 1024;
export const MCP_TOKEN_ENV = 'ETERX_TURN_MCP_TOKEN';

export class CodexRequestError extends NativeProviderSetupError {
  constructor(method: string, readonly code: number, readonly info?: string) {
    // RPC errors can echo instructions, login URLs or tool arguments.
    super('Codex rejected ' + method + ' (' + code + '). Check the CLI version and the selected account.');
  }
}

/** One isolated app-server per live conversation. Electron owns the subscription. */
export class CodexAppServer {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private readonly exited: Promise<void>;
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  private readonly pending = new Map<number, Pending>();
  private sequence = 0;
  private readonly fragments: string[] = [];
  private pendingChars = 0;
  onNotification?: (method: string, params: Params) => void;
  onRequest?: (method: string, params: Params) => Promise<unknown> | unknown;
  beforeAbort?: () => void;

  static async open(executable: string, turn: NativeTurn, plan: CodexTransport) {
    const home = path.join(turn.cwd, '.codex-home');
    await mkdir(home, { mode: 0o700 });
    turn.signal.throwIfAborted();
    const client = new CodexAppServer(executable, home, turn.conversation?.signal ?? turn.signal, turn, plan);
    try {
      await client.request('initialize', {
        clientInfo: { name: 'eterx', title: 'EterX', version: '1.0.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      client.write({ method: 'initialized' });
      return client;
    } catch (error) {
      await client.dispose();
      throw error;
    }
  }

  private constructor(executable: string, home: string, private readonly parent: AbortSignal, turn: NativeTurn, plan: CodexTransport) {
    const { cwd, mcp } = turn;
    const env = { ...providerCliEnvironment(), CODEX_HOME: home, NO_COLOR: '1', [PLAN_KEY_ENV]: plan.token,
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
      ...(mcp && { [MCP_TOKEN_ENV]: mcp.authorization.slice('Bearer '.length) }) };
    const catalog = plan.hasCatalog ? ',model_catalog_url="' + plan.url + '/models"' : '';
    const overrides = [
      'thread_unload_delay_secs=360', 'cli_auth_credentials_store="ephemeral"',
      'model_provider="eterx"',
      'model_providers.eterx={name="EterX ChatGPT",base_url="' + plan.url + '"' + catalog +
        ',wire_api="responses",env_key="' + PLAN_KEY_ENV + '",requires_openai_auth=false,supports_websockets=false,request_max_retries=0,stream_max_retries=0}',
      'features.api_key_model_discovery=' + plan.hasCatalog,
      'features.multi_agent=false', 'features.multi_agent_v2=false', 'agents.enabled=false',
      'features.shell_tool=false', 'features.unified_exec=false', 'features.apps=false',
      'features.code_mode.enabled=false', 'features.skill_mcp_dependency_install=false',
      'features.enable_request_compression=false', 'web_search="disabled"',
      'shell_environment_policy.inherit="none"', 'sandbox_mode="read-only"',
    ];
    this.child = spawnProviderProcess(() => spawn(executable, ['app-server', ...overrides.flatMap(option => ['-c', option])], {
      cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'ignore'],
    }));
    const disconnected = () => this.close(new NativeProviderSetupError('Codex app-server disconnected. Check the CLI installation and reconnect if needed.'));
    this.exited = new Promise(resolve => this.child.once('close', () => resolve()));
    this.child.on('error', disconnected);
    this.child.once('close', disconnected);
    this.child.stdout.once('end', disconnected);
    this.child.stdin.on('error', disconnected);
    this.child.stdout.on('error', disconnected);
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (data: string) => {
      if (this.signal.aborted) return;
      try {
        // Attachments and tool output can span thousands of pipe reads.
        // Scan only new bytes and join a fragmented frame once.
        let offset = 0;
        while (offset < data.length) {
          const end = data.indexOf('\n', offset);
          const part = data.slice(offset, end === -1 ? data.length : end);
          if (this.pendingChars + part.length > MAX_FRAME) throw new Error();
          if (end === -1) {
            this.fragments.push(part);
            this.pendingChars += part.length;
            break;
          }
          let line = part;
          if (this.fragments.length) {
            this.fragments.push(part);
            line = this.fragments.join('');
            this.fragments.length = 0;
            this.pendingChars = 0;
          }
          offset = end + 1;
          if (line.trim()) this.receive(JSON.parse(line));
          if (this.signal.aborted) return;
        }
      } catch (error) {
        this.close(error instanceof NativeProviderSetupError ? error
          : new NativeProviderSetupError('Codex returned an invalid app-server message.'));
      }
    });
    parent.addEventListener('abort', this.abort, { once: true });
    if (parent.aborted) this.abort();
  }

  private write(message: object) {
    this.signal.throwIfAborted();
    const line = JSON.stringify(message);
    if (line.length > MAX_FRAME) throw new NativeProviderSetupError('This Codex request is too large. Reduce the attachments or conversation size.');
    this.child.stdin.write(line + '\n');
  }

  request<T = Params>(method: string, params: object | null, timeoutMs = 15_000): Promise<T> {
    if (this.signal.aborted) return Promise.reject(this.signal.reason);
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new NativeProviderSetupError('Codex timed out during ' + method + '.'));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { method, resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private receive(message: Params) {
    const { method, id, params } = message;
    if (typeof method === 'string') {
      if (id == null) this.onNotification?.(method, params ?? {});
      else if (typeof id === 'number' || typeof id === 'string') {
        // Do not block notifications, steering or Stop behind a user question.
        void this.answer(id, method, params ?? {}).catch(() => this.close());
      }
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) return; // Late reply after an RPC deadline.
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error) {
      const info = message.error.data?.codexErrorInfo;
      pending.reject(new CodexRequestError(pending.method, Number(message.error.code),
        typeof info === 'string' ? info : undefined));
    } else pending.resolve(message.result);
  }

  private async answer(id: string | number, method: string, params: Params) {
    let result: unknown;
    try { result = await this.onRequest?.(method, params); }
    catch { /* Reject unhandled requests without leaking local errors. */ }
    if (this.signal.aborted) return;
    this.write(result === undefined
      ? { id, error: { code: -32601, message: 'Request unavailable in EterX.' } }
      : { id, result });
  }

  private abort = () => {
    // Give turn/interrupt a chance to reach stdin
    // synchronously, before closing the pipe. No wait for a stuck request.
    try { this.beforeAbort?.(); }
    finally { this.close(this.parent.reason); }
  };

  async dispose() {
    this.close();
    // Windows keeps the private working directory locked until process exit.
    // Bound the wait even if the child fails to respond to termination.
    await waitForProviderExit(this.exited);
  }

  private close(reason: Error = new Error('Codex app-server closed.')) {
    if (this.signal.aborted) return;
    this.parent.removeEventListener('abort', this.abort);
    this.lifetime.abort(reason);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    this.pending.clear();
    this.fragments.length = 0;
    this.pendingChars = 0;
    this.onNotification = this.onRequest = this.beforeAbort = undefined;
    this.child.stdin.end();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const timer = setTimeout(() => forceKillCliTree(this.child), 1_000);
      timer.unref();
      this.child.once('close', () => clearTimeout(timer));
    }
  }
}
