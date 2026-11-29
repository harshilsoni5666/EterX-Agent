import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export class AntigravityRpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

type Pending = { resolve: (result: any) => void; reject: (error: Error) => void };
export type AcpPromptResult = {
  stopReason?: string | null;
  stop_reason?: string | null;
  usage?: unknown;
  error?: unknown;
  _meta?: Record<string, unknown>;
};
type ActivePrompt = {
  started: boolean;
  requestId?: number;
  terminal?: AcpPromptResult;
  finish(result: AcpPromptResult | Error): void;
};
type PromptOptions = { onAccepted?: () => void; meta?: Record<string, unknown> };
export type AcpReadTextFile = { path: string; line?: number; limit?: number };
export type AcpHttpMcpServer = { type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> };
type ClientOptions = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  name?: string;
  initializeMeta?: Record<string, unknown>;
  cancelMeta?: Record<string, unknown>;
  onUpdate?: (update: any, meta?: any) => void;
  onPromptComplete?: (method: string, params: any) => AcpPromptResult | undefined;
  onPermission?: (params: any) => Promise<unknown>;
  onReadTextFile?: (params: AcpReadTextFile) => { content: string } | undefined;
};

const CANCELLED = { outcome: { outcome: 'cancelled' } };

export class AntigravityAcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closed: Error | null = null;
  private activePrompt?: ActivePrompt;
  sessionId = '';
  private get name() { return this.options.name || 'Antigravity'; }

  constructor(private readonly options: ClientOptions) {
    options.signal.throwIfAborted();
    this.child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env, windowsHide: true });
    this.exited = new Promise(resolve => {
      this.child.once('exit', () => resolve());
      this.child.once('error', () => resolve());
    });
    this.child.stderr.resume();
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on('line', line => this.read(line));
    this.child.stdin.on('error', () => this.close(new Error(this.name + ' stopped accepting requests.')));
    this.child.on('error', () => this.close(new Error('Could not start ' + this.name + '.')));
    this.child.on('close', () => this.close(new Error(this.name + ' exited before responding.')));
    options.signal.addEventListener('abort', this.abort, { once: true });
  }

  private abort = () => {
    this.cancelPrompt();
    this.close(this.options.signal.reason instanceof Error ? this.options.signal.reason : new Error('CANCELLED_BY_USER'));
  };

  private cancelPrompt() {
    if (this.sessionId && !this.closed) this.write({ method: 'session/cancel',
      params: { sessionId: this.sessionId, _meta: this.options.cancelMeta } });
  }

  private write(message: Record<string, unknown>) {
    if (!this.closed && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private read(line: string) {
    if (this.closed || !line.trimStart().startsWith('{')) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.jsonrpc !== '2.0') return;
    if (typeof message.method === 'string') {
      const params = message.params;
      const forSession = this.sessionId && params?.sessionId === this.sessionId;
      if (message.method === 'session/update') {
        if (forSession && params.update) {
          this.options.onUpdate?.(params.update, params._meta);
          this.updatePrompt(params.update);
        }
      } else if (message.id != null) {
        const id = message.id;
        if (message.method === 'session/request_permission') {
          const handler = forSession ? this.options.onPermission : undefined;
          void Promise.resolve().then(() => handler?.(params) ?? CANCELLED).then(
            result => this.write({ id, result }),
            () => this.write({ id, result: CANCELLED }),
          );
        } else if (message.method === 'fs/read_text_file' && forSession && this.options.onReadTextFile) {
          const result = this.options.onReadTextFile(params);
          if (result) this.write({ id, result });
          else this.write({ id, error: { code: -32602, message: 'Use the EterX workspace tools to read files.' } });
        } else {
          this.write({ id, error: { code: -32601, message: 'This ACP client does not provide that capability.' } });
        }
      }
      if (forSession && message.id == null && this.activePrompt) {
        const result = this.options.onPromptComplete?.(message.method, params);
        if (result) this.completePrompt(result);
      }
      return;
    }
    const call = this.pending.get(message.id);
    if (!call) return;
    if (message.error) {
      call.reject(new AntigravityRpcError(Number(message.error.code), String(message.error.message || this.name + ' request failed.')));
    } else {
      call.resolve(message.result);
    }
  }

  private completePrompt(result: AcpPromptResult) {
    const prompt = this.activePrompt;
    if (!prompt) return;
    prompt.terminal = result;
    prompt.finish(result);
    // A provider-specific completion can be authoritative even when its RPC
    // reply is delayed or missing. Release that request's timeout as well.
    if (prompt.requestId !== undefined) this.pending.get(prompt.requestId)?.resolve(result);
  }

  private updatePrompt(update: any) {
    const prompt = this.activePrompt;
    if (!prompt || prompt.terminal) return;
    if (update.sessionUpdate === 'state_update' && update.state === 'idle') {
      // A just-opened session can announce idle before any work has started.
      if (!prompt.started && !update.stopReason && !update.stop_reason && !update.error) return;
      const result: AcpPromptResult = {
        stopReason: update.stopReason ?? update.stop_reason ?? 'end_turn',
        usage: update.usage,
        error: update.error,
        _meta: update._meta,
      };
      prompt.terminal = result;
      prompt.finish(result);
    } else if ((update.sessionUpdate === 'state_update' && (update.state === 'running' || update.state === 'requires_action')) ||
      ['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(update.sessionUpdate)) {
      prompt.started = true;
    }
  }

  async prompt(prompt: Record<string, unknown>[], timeout: number, { onAccepted, meta }: PromptOptions = {}): Promise<AcpPromptResult> {
    if (this.activePrompt) throw new Error(this.name + ' is already processing a prompt.');
    let finish!: ActivePrompt['finish'];
    const completion = new Promise<AcpPromptResult | Error>(resolve => { finish = resolve; });
    const active: ActivePrompt = { started: false, finish };
    this.activePrompt = active;
    const start = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await this.request<AcpPromptResult>('session/prompt', {
        sessionId: this.sessionId, prompt, ...(meta && { _meta: meta }),
      }, timeout);
      const stopReason = reply?.stopReason ?? reply?.stop_reason;
      if (stopReason !== 'cancelled' && reply?.error == null) onAccepted?.();
      // Legacy ACP replies at end of turn. An acceptance-only reply leaves
      // the tool server and the process alive until the foreground work is idle.
      if (stopReason || reply?.error != null) {
        return {
          ...active.terminal, ...reply, stopReason,
          usage: reply?.usage ?? active.terminal?.usage,
          error: reply?.error ?? active.terminal?.error,
          _meta: { ...active.terminal?._meta, ...reply?._meta },
        };
      }
      if (!active.terminal) {
        timer = setTimeout(() => {
          this.cancelPrompt();
          this.close(new Error(this.name + ' did not finish the prompt in time.'));
        }, Math.max(0, timeout - (Date.now() - start)));
        timer.unref();
      }
      const finished = await completion;
      if (finished instanceof Error) throw finished;
      const result = active.terminal ?? finished;
      return { ...reply, ...result, usage: result.usage ?? reply?.usage, _meta: { ...reply?._meta, ...result._meta } };
    } finally {
      if (timer) clearTimeout(timer);
      this.activePrompt = undefined;
    }
  }

  request<T = any>(method: string, params: Record<string, unknown>, timeout = 90_000): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    if (method === 'session/prompt' && this.activePrompt) this.activePrompt.requestId = id;
    return new Promise<T>((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        this.pending.delete(id);
      };
      const timer = setTimeout(() => {
        const error = new Error(`${this.name} did not respond to ${method} in time.`);
        // A timed-out prompt may still own tools or a permission request.
        if (method === 'session/prompt') this.cancelPrompt();
        this.close(error);
      }, timeout);
      timer.unref();
      this.pending.set(id, {
        resolve: result => {
          settle();
          // The acceptance and idle messages can arrive in the same read.
          if (method === 'session/prompt' && this.activePrompt) this.activePrompt.started = true;
          resolve(result);
        },
        reject: error => { settle(); reject(error); },
      });
      this.write({ id, method, params });
    });
  }

  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'eterx', title: 'EterX', version: '1.0.0' },
      clientCapabilities: { fs: { readTextFile: Boolean(this.options.onReadTextFile), writeTextFile: false }, terminal: false },
      _meta: this.options.initializeMeta,
    });
    // Some Antigravity releases report version 2 but use the version 1 wire shape.
    if (result?.protocolVersion !== 1 &&
      !(result?.protocolVersion === 2 && (result.agentInfo || result.agentCapabilities))) {
      throw new Error(this.name + ' did not negotiate a compatible ACP protocol.');
    }
    return result;
  }

  async newSession({ mcpServers = [], meta }: {
    mcpServers?: AcpHttpMcpServer[];
    meta?: Record<string, unknown>;
  } = {}) {
    const session = await this.request('session/new', {
      cwd: this.options.cwd, mcpServers,
      ...(meta && { _meta: meta }),
    });
    if (typeof session?.sessionId !== 'string' || !session.sessionId) throw new Error(this.name + ' did not open a session.');
    this.sessionId = session.sessionId;
    return session;
  }

  close(error = new Error(this.name + ' closed the session.')) {
    if (this.closed) return;
    this.closed = error;
    this.options.signal.removeEventListener('abort', this.abort);
    this.activePrompt?.finish(error);
    for (const call of this.pending.values()) call.reject(error);
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill(), 1_000);
    terminate.unref();
    this.child.once('close', () => clearTimeout(terminate));
  }

  async dispose() {
    this.close();
    await this.exited;
  }
}
