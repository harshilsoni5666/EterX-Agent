import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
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
  onReadTextFile?: (params: AcpReadTextFile) => Promise<{ content: string } | undefined> | { content: string } | undefined;
};

const CANCELLED = { outcome: { outcome: 'cancelled' } };
const MAX_STDERR_TAIL = 4_096;

function sanitizeStderrTail(text: string): string {
  let clean = text.replaceAll('\0', '');
  for (const home of new Set([process.env.HOME, process.env.USERPROFILE, homedir()].filter((v): v is string => Boolean(v && v.length > 1)))) {
    clean = clean.split(home).join('~');
  }
  return clean
    .replace(/https?:\/\/accounts\.google\.com[^\s]*/gi, '[sign-in-url]')
    .replace(/\bBearer\s+[A-Za-z0-9._\-+=/]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}|AIza[0-9A-Za-z\-_]{20,})\b/g, '[redacted]')
    .trim();
}

function diagnoseStderrFailure(name: string, stderr: string, code: number | null): string {
  if (/AF_INET6|enforce_kernel_ipv6_support/i.test(stderr)) {
    return `${name} requires IPv6 loopback support (AF_INET6) enabled in the OS kernel.`;
  }
  if (/page-size\.cc|Compile-time page size does not match/i.test(stderr)) {
    return `${name} cannot start on this Linux kernel page size (expected 4 KiB pages).`;
  }
  if (/no browser is available|authentication required|not authenticated|you are not logged in|sign.?in required/i.test(stderr)) {
    return `${name} requires Google sign-in. Reconnect in Settings → Subscription.`;
  }
  if (/\bEPERM\b|Operation not permitted/i.test(stderr)) {
    return `${name} was denied file access (EPERM). Check desktop file permissions and retry.`;
  }
  return code !== null && code !== 0 ? `${name} exited unexpectedly (status ${code}).` : `${name} exited before responding.`;
}

function killProcessTree(child: ChildProcessWithoutNullStreams) {
  if (process.platform === 'win32' && child.pid) {
    const systemRoot = process.env.SystemRoot || process.env.windir;
    const taskkill = systemRoot ? path.join(systemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, error => {
      if (error) {
        try { child.kill(); } catch { /* ignore */ }
      }
    });
    return;
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
}

export class AntigravityAcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closed: Error | null = null;
  private activePrompt?: ActivePrompt;
  private stderrTail = '';
  private authBannerSeen = false;
  sessionId = '';
  configOptions?: any[];
  private get name() { return this.options.name || 'Antigravity'; }

  constructor(private readonly options: ClientOptions) {
    options.signal.throwIfAborted();
    this.child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env, windowsHide: true });
    this.exited = new Promise(resolve => {
      this.child.once('exit', () => resolve());
      this.child.once('error', () => resolve());
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => {
      const next = `${this.stderrTail}${String(chunk)}`;
      this.stderrTail = next.length <= MAX_STDERR_TAIL ? next : next.slice(-MAX_STDERR_TAIL);
      if (/no browser is available|open the following link to authenticate/i.test(String(chunk))) {
        this.authBannerSeen = true;
      }
    });
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on('line', line => this.read(line));
    this.child.stdin.on('error', () => this.close(new Error(this.name + ' stopped accepting requests.')));
    this.child.on('error', () => this.close(new Error('Could not start ' + this.name + '.')));
    this.child.on('close', code => {
      if (this.closed) return;
      if (this.authBannerSeen) {
        this.close(new AntigravityRpcError(-32000, `${this.name} requires Google sign-in. Reconnect in Settings → Subscription.`));
        return;
      }
      const cleanStderr = sanitizeStderrTail(this.stderrTail);
      this.close(new Error(diagnoseStderrFailure(this.name, cleanStderr, code)));
    });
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
    if (this.closed) return;
    const trimmed = line.trimStart();
    if (!trimmed.startsWith('{')) {
      if (/open the following link to authenticate|no browser is available|not authenticated|authentication required/i.test(trimmed)) {
        this.authBannerSeen = true;
        this.close(new AntigravityRpcError(-32000, `${this.name} requires Google sign-in. Reconnect in Settings → Subscription.`));
      }
      return;
    }
    let message;
    try { message = JSON.parse(trimmed); } catch { return; }
    if (message?.jsonrpc !== '2.0') return;
    if (typeof message.method === 'string') {
      const params = message.params;
      const msgSessionId = params?.sessionId ?? params?.session_id;
      const forSession = Boolean(this.sessionId && msgSessionId === this.sessionId);
      if (message.method === 'session/update') {
        if (forSession && params.update) {
          if (params.update.sessionUpdate === 'config_option_update' && Array.isArray(params.update.configOptions)) {
            this.configOptions = params.update.configOptions;
          }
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
          const readFile = this.options.onReadTextFile;
          void Promise.resolve().then(() => readFile(params)).then(
            result => {
              if (result) this.write({ id, result });
              else this.write({ id, error: { code: -32602, message: 'Path is outside the workspace or unreadable as UTF-8 text.' } });
            },
            () => this.write({ id, error: { code: -32602, message: 'Could not read requested workspace file.' } }),
          );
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
          // Same-read session/update frames can follow session/prompt or session/new immediately.
          if (method === 'session/prompt' && this.activePrompt) this.activePrompt.started = true;
          if (method === 'session/new' && typeof result?.sessionId === 'string' && result.sessionId) {
            this.sessionId = result.sessionId;
            if (Array.isArray(result.configOptions)) this.configOptions = result.configOptions;
          }
          resolve(result);
        },
        reject: error => { settle(); reject(error); },
      });
      this.write({ id, method, params });
    });
  }

  async initialize() {
    const clientInfo = { name: 'eterx', title: 'EterX', version: '1.0.0' };
    const clientCapabilities = { fs: { readTextFile: Boolean(this.options.onReadTextFile), writeTextFile: false }, terminal: false };
    // Send both v1 and v2 capability shapes so Antigravity 1.5+ and future v2 servers negotiate cleanly.
    const raw = await this.request('initialize', {
      protocolVersion: 2,
      clientInfo,
      clientCapabilities,
      info: clientInfo,
      capabilities: clientCapabilities,
      _meta: this.options.initializeMeta,
    });
    const agentInfo = raw?.agentInfo ?? raw?.info;
    const agentCapabilities = raw?.agentCapabilities ?? raw?.capabilities;
    if ((raw?.protocolVersion !== 1 && raw?.protocolVersion !== 2) || (!agentInfo && !agentCapabilities)) {
      throw new Error(this.name + ' did not negotiate a compatible ACP protocol.');
    }
    return { ...raw, agentInfo, agentCapabilities };
  }

  async newSession({ mcpServers = [], additionalDirectories, meta }: {
    mcpServers?: AcpHttpMcpServer[];
    additionalDirectories?: string[];
    meta?: Record<string, unknown>;
  } = {}) {
    const session = await this.request('session/new', {
      cwd: this.options.cwd,
      mcpServers,
      ...(additionalDirectories?.length ? { additionalDirectories } : {}),
      ...(meta && { _meta: meta }),
    });
    if (typeof session?.sessionId !== 'string' || !session.sessionId) throw new Error(this.name + ' did not open a session.');
    if (!this.configOptions && Array.isArray(session.configOptions)) this.configOptions = session.configOptions;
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
    const terminate = setTimeout(() => killProcessTree(this.child), 1_000);
    terminate.unref();
    this.child.once('close', () => clearTimeout(terminate));
  }

  async dispose() {
    this.close();
    await this.exited;
  }
}
