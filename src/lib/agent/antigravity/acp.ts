import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { forceKillCliTree, spawnProviderProcess, waitForProviderExit } from '../native-provider/owned-process';
import { homedir } from 'node:os';
import { AsyncResource } from 'node:async_hooks';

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
  promptId?: string;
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

// Keep inbound frames bounded even for a stalled or malformed provider.

const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
const MAX_EARLY_UPDATES = 32;
const ANTIGRAVITY_PROMPT_STEERING_MIN_VERSION = [1, 5, 0] as const;

function parseAgentSemver(version: unknown): readonly [number, number, number] | undefined {
  if (typeof version !== 'string') return undefined;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== minimum[i]) return actual[i] > minimum[i];
  }
  return true;
}

export class AntigravityAcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, Pending>();
  private readonly earlyUpdates: Array<{ sessionId: string; update: any; meta?: any }> = [];
  private nextId = 1;
  private closed: Error | null = null;
  private activePrompt?: ActivePrompt;
  private agentInfo?: { name?: string; title?: string; version?: string };
  private stderrTail = '';
  private stdoutLineBuffer = '';
  private stdoutLineOverflow = false;
  private authBannerSeen = false;
  private cancelTimer?: ReturnType<typeof setTimeout>;
  sessionId = '';
  configOptions?: any[];
  private get name() { return this.options.name || 'Antigravity'; }

  get available() {
    return !this.closed && !this.activePrompt && this.child.exitCode === null &&
      this.child.signalCode === null && this.child.stdin.writable;
  }

  // An ACP process may outlive the turn which launched it. No file access,
  // permission grants or updates are routed while it is parked.
  setTurnHandlers(handlers?: Pick<ClientOptions, 'onUpdate' | 'onPromptComplete' | 'onReadTextFile' | 'onPermission'>) {
    this.options.onUpdate = handlers?.onUpdate && AsyncResource.bind(handlers.onUpdate);
    this.options.onPromptComplete = handlers?.onPromptComplete && AsyncResource.bind(handlers.onPromptComplete);
    this.options.onReadTextFile = handlers?.onReadTextFile && AsyncResource.bind(handlers.onReadTextFile);
    this.options.onPermission = handlers?.onPermission && AsyncResource.bind(handlers.onPermission);
  }

  constructor(private readonly options: ClientOptions) {
    options.signal.throwIfAborted();
    this.child = spawnProviderProcess(() => spawn(options.command, options.args, {
      cwd: options.cwd, env: options.env, windowsHide: true, detached: process.platform !== 'win32',
    }));
    this.exited = new Promise(resolve => {
      this.child.once('exit', () => resolve());
      this.child.once('error', () => resolve());
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => {
      const next = `${this.stderrTail}${String(chunk)}`;
      this.stderrTail = next.length <= MAX_STDERR_TAIL ? next : next.slice(-MAX_STDERR_TAIL);
      if (!this.authBannerSeen && /no browser is available|open the following link to authenticate/i.test(this.stderrTail)) {
        this.authBannerSeen = true;
        this.close(new AntigravityRpcError(-32000, `${this.name} requires Google sign-in. Reconnect in Settings → Subscription.`));
      }
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => this.onStdoutChunk(String(chunk)));
    this.child.stdout.on('error', () => this.close(new Error(this.name + ' stopped sending responses.')));
    this.child.stderr.on('error', () => { /* A closed diagnostic pipe cannot end a healthy prompt. */ });
    this.child.stdin.on('error', () => this.close(new Error(this.name + ' stopped accepting requests.')));
    this.child.on('error', () => this.close(new Error('Could not start ' + this.name + '.')));
    this.child.on('close', code => {
      if (this.stdoutLineBuffer && !this.stdoutLineOverflow) {
        const trailing = this.stdoutLineBuffer;
        this.stdoutLineBuffer = '';
        this.read(trailing);
      }
      if (this.closed) return;
      if (this.authBannerSeen) {
        this.close(new AntigravityRpcError(-32000, `${this.name} requires Google sign-in. Reconnect in Settings → Subscription.`));
        return;
      }
      const cleanStderr = sanitizeStderrTail(this.stderrTail);
      this.close(new Error(diagnoseStderrFailure(this.name, cleanStderr, code)));
    });
    options.signal.addEventListener('abort', this.abort, { once: true });
    if (options.signal.aborted) this.abort();
  }

  private onStdoutChunk(chunk: string) {
    if (this.closed) return;
    let remaining = chunk;
    while (!this.closed && remaining.length > 0) {
      const newline = remaining.indexOf('\n');
      if (newline === -1) {
        if (this.stdoutLineOverflow) return;
        if (this.stdoutLineBuffer.length + remaining.length > MAX_STDOUT_LINE_BYTES) {
          this.stdoutLineBuffer = '';
          this.stdoutLineOverflow = true;
          return;
        }
        this.stdoutLineBuffer += remaining;
        return;
      }
      const part = remaining.slice(0, newline);
      remaining = remaining.slice(newline + 1);
      if (this.stdoutLineOverflow) {
        this.stdoutLineOverflow = false;
        this.stdoutLineBuffer = '';
        continue;
      }
      const line = `${this.stdoutLineBuffer}${part}`;
      this.stdoutLineBuffer = '';
      if (line.length <= MAX_STDOUT_LINE_BYTES) this.read(line);
    }
  }

  private abort = () => {
    const reason = this.options.signal.reason instanceof Error ? this.options.signal.reason : new Error('CANCELLED_BY_USER');
    if (this.sessionId && this.activePrompt && !this.closed) {
      this.cancelPrompt();
      if (!this.cancelTimer) {
        this.cancelTimer = setTimeout(() => {
          this.cancelTimer = undefined;
          this.close(reason);
        }, 500);
        this.cancelTimer.unref?.();
      }
      return;
    }
    this.close(reason);
  };

  public cancelPrompt() {
    if (this.sessionId && !this.closed) this.write({ method: 'session/cancel',
      params: { sessionId: this.sessionId, _meta: this.options.cancelMeta } });
  }

  public isPromptStarted(): boolean {
    return Boolean(this.activePrompt?.started && !this.activePrompt.terminal && !this.closed);
  }

  public supportsPromptSteering(): boolean {
    const parsed = parseAgentSemver(this.agentInfo?.version);
    // `agy acp` 1.5.0+ accepts mid-turn `session/prompt` as live steer; 1.4 queues it.
    return parsed === undefined || isVersionAtLeast(parsed, ANTIGRAVITY_PROMPT_STEERING_MIN_VERSION);
  }

  private write(message: Record<string, unknown>) {
    if (!this.closed && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private flushEarlyUpdates(sessionId: string) {
    if (!this.earlyUpdates.length) return;
    const queued = this.earlyUpdates.splice(0, this.earlyUpdates.length);
    for (const item of queued) {
      if (item.sessionId !== sessionId) continue;
      if (item.update.sessionUpdate === 'config_option_update' && Array.isArray(item.update.configOptions)) {
        this.configOptions = item.update.configOptions;
      }
      this.options.onUpdate?.(item.update, item.meta);
      this.updatePrompt(item.update);
    }
  }

  private read(line: string) {
    if (this.closed) return;
    const trimmed = line.trimStart();
    if (!trimmed.startsWith('{')) {
      if (/open the following link to authenticate|no browser is available/i.test(trimmed)) {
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
        if (!this.sessionId && typeof msgSessionId === 'string' && params?.update && this.earlyUpdates.length < MAX_EARLY_UPDATES) {
          this.earlyUpdates.push({ sessionId: msgSessionId, update: params.update, meta: params._meta });
        } else if (forSession && params.update) {
          const kind = params.update.sessionUpdate;
          const prompt = this.activePrompt;
          const promptId = params._meta?.promptId ?? params.update._meta?.promptId ?? params.update.promptId ?? params.update.prompt_id;
          // One process can serve consecutive prompts. A previous prompt's
          // idle message must never close its successor or replay its work.
          if (kind !== 'config_option_update' && prompt?.promptId && promptId && prompt.promptId !== promptId) return;
          if (prompt?.terminal && ['state_update', 'tool_call', 'tool_call_update',
            'agent_message_chunk', 'agent_thought_chunk'].includes(kind)) return;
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
      if (update.stopReason || update.stop_reason || update.error) {
        // A terminal notification can be the only completion the CLI sends.
        // Prefer a full RPC receipt delivered in the same batch.
        prompt.terminal = result;
        queueMicrotask(() => {
          if (this.activePrompt === prompt) this.completePrompt(result);
        });
      } else {
        prompt.terminal = result;
        prompt.finish(result);
      }
    } else if ((update.sessionUpdate === 'state_update' && (update.state === 'running' || update.state === 'requires_action')) ||
      ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
      prompt.started = true;
    }
  }

  async prompt(prompt: Record<string, unknown>[], timeout: number, { onAccepted, meta }: PromptOptions = {}): Promise<AcpPromptResult> {
    if (this.activePrompt) throw new Error(this.name + ' is already processing a prompt.');
    let finish!: ActivePrompt['finish'];
    const completion = new Promise<AcpPromptResult | Error>(resolve => { finish = resolve; });
    const active: ActivePrompt = {
      started: false, finish, promptId: typeof meta?.promptId === 'string' ? meta.promptId : undefined,
    };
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
      if (this.cancelTimer) { clearTimeout(this.cancelTimer); this.cancelTimer = undefined; }
      this.activePrompt = undefined;
    }
  }

  /**
   * Mid-turn steering via `session/prompt` (mirrors T3 Code's AntigravityAdapter
   * `steersWithPrompt`). Only fires after the active prompt has started so early
   * startup ordering stays intact; falls back cleanly on RPC error.
   */
  async steerPrompt(prompt: Record<string, unknown>[], meta?: Record<string, unknown>): Promise<'accepted' | 'declined'> {
    if (!this.supportsPromptSteering() || !this.sessionId || !this.isPromptStarted()) {
      return 'declined';
    }
    try {
      const reply = await this.request<AcpPromptResult>('session/prompt', {
        sessionId: this.sessionId,
        prompt,
        ...(meta && { _meta: meta }),
      }, 15_000, { isSteer: true });
      const stopReason = reply?.stopReason ?? reply?.stop_reason;
      if (reply?.error != null || stopReason === 'cancelled') return 'declined';
      return 'accepted';
    } catch {
      return 'declined';
    }
  }

  request<T = any>(
    method: string,
    params: Record<string, unknown>,
    timeout = 90_000,
    options?: { isSteer?: boolean },
  ): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const isSteer = options?.isSteer === true;
    const id = this.nextId++;
    if (!isSteer && method === 'session/prompt' && this.activePrompt && this.activePrompt.requestId === undefined) {
      this.activePrompt.requestId = id;
    }
    return new Promise<T>((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        this.pending.delete(id);
      };
      const timer = setTimeout(() => {
        const error = new Error(`${this.name} did not respond to ${method} in time.`);
        // A timed-out mid-turn steer must NEVER cancel or close the healthy main prompt.
        if (isSteer) {
          settle();
          reject(error);
          return;
        }
        // A timed-out prompt may still own tools or a permission request.
        if (method === 'session/prompt') this.cancelPrompt();
        this.close(error);
      }, timeout);
      timer.unref();
      this.pending.set(id, {
        resolve: result => {
          settle();
          // Same-read session/update frames can follow session/prompt or session/new immediately.
          if (!isSteer && method === 'session/prompt' && this.activePrompt) {
            this.activePrompt.started = true;
            if (result?.stopReason || result?.stop_reason || result?.error) this.activePrompt.terminal ??= result;
          }
          if ((method === 'session/new' || method === 'session/resume' || method === 'session/load')
              && typeof result?.sessionId === 'string' && result.sessionId) {
            this.sessionId = result.sessionId;
            if (Array.isArray(result.configOptions)) this.configOptions = result.configOptions;
            this.flushEarlyUpdates(result.sessionId);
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
    const clientCapabilities = {
      fs: { readTextFile: Boolean(this.options.onReadTextFile), writeTextFile: false },
      terminal: false,
      session: { notices: {}, compaction: {}, tokenUsage: {} },
    };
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
    if (agentInfo && typeof agentInfo === 'object') {
      this.agentInfo = {
        ...(typeof agentInfo.name === 'string' ? { name: agentInfo.name } : {}),
        ...(typeof agentInfo.title === 'string' ? { title: agentInfo.title } : {}),
        ...(typeof agentInfo.version === 'string' ? { version: agentInfo.version } : {}),
      };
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

  async resumeSession(sessionId: string, { mcpServers = [], additionalDirectories, meta }: {
    mcpServers?: AcpHttpMcpServer[];
    additionalDirectories?: string[];
    meta?: Record<string, unknown>;
  } = {}) {
    const session = await this.request('session/resume', {
      sessionId,
      cwd: this.options.cwd,
      mcpServers,
      ...(additionalDirectories?.length ? { additionalDirectories } : {}),
      ...(meta && { _meta: meta }),
    });
    const resolvedId = typeof session?.sessionId === 'string' && session.sessionId ? session.sessionId : sessionId;
    this.sessionId = resolvedId;
    if (Array.isArray(session?.configOptions)) this.configOptions = session.configOptions;
    this.flushEarlyUpdates(resolvedId);
    return { ...session, sessionId: resolvedId };
  }

  async loadSession(sessionId: string, { mcpServers = [], additionalDirectories, meta }: {
    mcpServers?: AcpHttpMcpServer[];
    additionalDirectories?: string[];
    meta?: Record<string, unknown>;
  } = {}) {
    const session = await this.request('session/load', {
      sessionId,
      cwd: this.options.cwd,
      mcpServers,
      ...(additionalDirectories?.length ? { additionalDirectories } : {}),
      ...(meta && { _meta: meta }),
    });
    const resolvedId = typeof session?.sessionId === 'string' && session.sessionId ? session.sessionId : sessionId;
    this.sessionId = resolvedId;
    if (Array.isArray(session?.configOptions)) this.configOptions = session.configOptions;
    this.flushEarlyUpdates(resolvedId);
    return { ...session, sessionId: resolvedId };
  }

  async closeSession(timeout = 2_000) {
    if (!this.sessionId || this.closed) return;
    await this.request('session/close', { sessionId: this.sessionId }, timeout).catch(() => undefined);
  }

  close(error = new Error(this.name + ' closed the session.')) {
    if (this.closed) return;
    this.closed = error;
    if (this.cancelTimer) { clearTimeout(this.cancelTimer); this.cancelTimer = undefined; }
    this.options.signal.removeEventListener('abort', this.abort);
    this.activePrompt?.finish(error);
    for (const call of this.pending.values()) call.reject(error);
    this.earlyUpdates.length = 0;
    this.stdoutLineBuffer = '';
    this.stderrTail = '';
    this.setTurnHandlers();
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.stdin.end();
    const terminate = setTimeout(() => forceKillCliTree(this.child), 250);
    terminate.unref();
    this.child.once('close', () => clearTimeout(terminate));
  }

  async dispose() {
    this.close();
    await waitForProviderExit(this.exited);
  }
}
