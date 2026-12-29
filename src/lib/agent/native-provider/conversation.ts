import { createHash } from 'node:crypto';
import { getAgentConversationScope } from '../context-scope';
import type { ProjectContext } from '../schemas';
import type { NativeMcp, NativeMcpTool } from './tools';
import type { NativeCounts } from './usage';

type Message = { role: string; text: string };
type Request = {
  chatId?: string;
  model: string;
  prompt: string;
  historyPrompt?: string;
  history?: Message[];
  auxiliary?: boolean;
  attachments?: unknown[];
  thinking?: string;
  instruction: string;
  staticInstruction?: string;
  agent?: { context: ProjectContext };
};
type Connection = {
  value: unknown;
  dispose(): void | Promise<void>;
  alive?(): boolean;
};
type Workspace = { cwd: string; isolated: boolean; dispose(): Promise<void> };
type Session = {
  provider: string;
  accountId: string;
  chat: string;
  fingerprint: string;
  lifetime: AbortController;
  connection?: Connection;
  workspace?: Workspace;
  mcp?: NativeMcp;
  totals?: NativeCounts;
  observations?: Map<string, string>;
  closing?: Promise<void>;
};
type Idle = { session: Session; transcripts: string[]; expires: number; timer: ReturnType<typeof setTimeout> };

// Keep at most one idle CLI per provider, and two overall. Some ACP runtimes
// are large. Running turns never compete for a slot or share a process.
const IDLE_MS = 5 * 60_000;
type Owner = { chat: string; provider: string; accountId: string };
const globals = globalThis as typeof globalThis & {
  __eterxNativeConversations?: { idle: Map<string, Idle>; owners: Map<string, Owner> };
  __eterxActiveNativeConversations?: Set<Session>;
  __eterxClosingNativeConversations?: Set<Promise<void>>;
};
// Server routes for account settings, chat deletion and turns can be bundled
// separately. They must see the same idle clients and invalidations.
const { idle, owners } = globals.__eterxNativeConversations ??= {
  idle: new Map<string, Idle>(), owners: new Map<string, Owner>(),
};
const active = globals.__eterxActiveNativeConversations ??= new Set<Session>();
const closing = globals.__eterxClosingNativeConversations ??= new Set<Promise<void>>();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function transcript(history: Message[], hash = createHash('sha256')) {
  for (const { role, text } of history) {
    hash.update(JSON.stringify([role === 'model' ? 'assistant' : role, text.replace(/\r\n/g, '\n')])).update('\n');
  }
  return hash;
}

function close(session: Session) {
  if (session.closing) return session.closing;
  const cleanup = Promise.resolve().then(async () => {
    session.lifetime.abort();
    try { await session.connection?.dispose(); } catch { /* The CLI may already have exited. */ }
    await session.workspace?.dispose().catch(() => undefined);
  }).finally(() => { closing.delete(cleanup); });
  closing.add(cleanup);
  session.closing = cleanup;
  return cleanup;
}

/** A tray close leaves ongoing channels/schedules alone. On full exit, let
 * providers finish their own cancellation and release the working directory
 * before Electron stops the bundled server. */
export async function releaseDesktopProviders(fullQuit: boolean) {
  for (const key of idle.keys()) evict(key);
  if (!fullQuit) return;
  owners.clear();
  const pending = Array.from(active);
  for (const session of pending) session.lifetime.abort();
  for (const session of pending) {
    if (session.connection) void close(session);
  }
  if (!closing.size) return;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled([...closing]),
      new Promise<void>(resolve => { deadline = setTimeout(resolve, 2500); deadline.unref?.(); }),
    ]);
  } finally { clearTimeout(deadline); }
}

function evict(key: string) {
  const entry = idle.get(key);
  if (!entry) return;
  idle.delete(key);
  clearTimeout(entry.timer);
  void close(entry.session);
}

export function discardNativeSessions(provider: string, accountId?: string) {
  // A running turn may finish on the old account. Do not retain it afterwards.
  for (const [key, owner] of owners) {
    if (owner.provider === provider && (!accountId || owner.accountId === accountId)) owners.delete(key);
  }
  for (const [key, { session }] of idle) {
    if (session.provider === provider && (!accountId || session.accountId === accountId)) evict(key);
  }
}

export function discardChatNativeSessions(chatId: string) {
  const chat = digest(chatId);
  for (const [key, owner] of owners) if (owner.chat === chat) owners.delete(key);
  for (const [key, { session }] of idle) if (session.chat === chat) evict(key);
}

function park(key: string, session: Session, expected: string[]) {
  for (const [id, entry] of idle) if (entry.session.provider === session.provider) evict(id);
  for (const oldest of idle.keys()) {
    if (idle.size < 2) break;
    evict(oldest);
  }
  const timer = setTimeout(() => {
    if (idle.get(key)?.session === session) evict(key);
  }, IDLE_MS);
  timer.unref();
  idle.set(key, { session, transcripts: expected, expires: Date.now() + IDLE_MS, timer });
}

/** Only a complete, exact continuation can use a provider's private tool
 * history. Never compare by message count, last prompt or prefix alone. */
export function beginNativeConversation(
  provider: string, accountId: string, turn: Request, signal: AbortSignal,
  tools: NativeMcpTool[], configuration: unknown,
) {
  signal.throwIfAborted();
  const context = turn.agent?.context as (ProjectContext & {
    disableSessionPersistence?: boolean; workspacePath?: string; workspaceRoot?: string;
    paths?: unknown[]; allowedPaths?: unknown[]; scratchRoot?: string;
    userId?: string; agentSessionId?: string; isSubAgent?: boolean; memoryScopeId?: string;
    workingContextRequest?: { runtimeText: string; visibleText: string };
  }) | undefined;
  const chat = digest(turn.chatId ?? '');
  const key = turn.chatId && !turn.auxiliary && turn.history
    ? digest([chat, context ? getAgentConversationScope(context) : null, Boolean(context?.isSubAgent)]) : undefined;
  const owner = { chat, provider, accountId };
  let eligible = Boolean(key && accountId && !turn.attachments?.length && !context?.disableSessionPersistence
    && (!context?.isSubAgent || context.memoryScopeId)
    && process.env.ETERX_DISABLE_CONTEXT_CACHE !== '1');
  const fingerprint = eligible ? digest([
    provider, accountId, turn.model, turn.thinking, turn.instruction, turn.staticInstruction,
    context?.userId, context?.agentSessionId,
    context?.workspacePath, context?.workspaceRoot, context?.paths, context?.allowedPaths, context?.scratchRoot,
    tools.map(({ name, description, inputSchema }) => [name, description, inputSchema]), configuration,
  ]) : '';
  const history = eligible && turn.history ? transcript(turn.history) : undefined;
  if (key) owners.set(key, owner);
  const entry = key ? idle.get(key) : undefined;
  if (entry && key) {
    clearTimeout(entry.timer);
    idle.delete(key);
  }
  const reused = Boolean(history && entry && entry.expires > Date.now() &&
    entry.session.fingerprint === fingerprint && entry.transcripts.includes(history.copy().digest('hex')) &&
    !entry.session.lifetime.signal.aborted && entry.session.connection?.alive?.() !== false);
  if (entry && !reused) void close(entry.session);
  const session: Session = reused ? entry!.session : {
    provider, accountId, chat, fingerprint, lifetime: new AbortController(),
  };
  active.add(session);
  // The caller's turn controller also fires during normal cleanup. Detach
  // it before parking, and attach only the new owner's signal next time.
  const abort = () => session.lifetime.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  let expected: string[] | undefined;
  return {
    session, reused, signal: session.lifetime.signal,
    cacheKey: eligible ? 'eterx-' + digest([provider, accountId, key, turn.model]).slice(0, 40) : undefined,
    get eligible() { return eligible; },
    invalidate() { eligible = false; },
    complete(answer: string) {
      if (!eligible || !history || !answer.trim()) return;
      // The registry wraps the live prompt with pinned workspace and request
      // markers. Next turn's UI history contains the admitted user text.
      // Never strip markers by guessing from content supplied by the user.
      const admitted = context?.workingContextRequest;
      const visible = admitted?.runtimeText === turn.prompt && typeof admitted.visibleText === 'string'
        ? admitted.visibleText : turn.historyPrompt;
      // A restored checkpoint can contain the full provider carrier, while
      // a plain chat history has the visible request. Hash both exact forms.
      const forms = visible && visible !== turn.prompt ? [visible, turn.prompt] : [turn.prompt];
      expected = forms.map(text => transcript([
        { role: 'user', text }, { role: 'assistant', text: answer },
      ], history.copy()).digest('hex'));
    },
    async release() {
      active.delete(session);
      signal.removeEventListener('abort', abort);
      session.mcp?.detach();
      const owned = key !== undefined && owners.get(key) === owner;
      if (key && owned) owners.delete(key);
      if (key && owned && eligible && expected && !signal.aborted && !session.lifetime.signal.aborted &&
        session.connection && session.connection.alive?.() !== false) {
        park(key, session, expected);
      } else await close(session);
    },
  };
}

export type NativeConversation = ReturnType<typeof beginNativeConversation>;
