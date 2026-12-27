import { randomUUID } from 'node:crypto';
import { AsyncResource } from 'node:async_hooks';
import { normalizeAdvertisedThinkingLevel } from '../model-routing';
import type { CodexSession } from './codex';
import { CodexAppServer, CodexRequestError, MCP_TOKEN_ENV } from './codex-client';
import { answerCodexRequest, codexOutput } from './codex-events';
import { openCodexTransport, type CodexInput, type CodexTransport } from './codex-transport';
import { CONTINUE_NATIVE_TASK, waitForNative } from './shared';
import {
  NativeProviderSetupError, NativeProviderTurnFailure,
  type NativeSteerPayload, type NativeSteerResult, type NativeTurn,
} from './types';

type Wire = Record<string, any>;
export class CodexStartupFailure extends NativeProviderSetupError {}
type Prompt = {
  id: string;
  ended: boolean;
  pending: Map<string, NativeSteerPayload>;
  userItems: Set<string>;
  finish: (result: Wire) => void;
  unregister?: (() => void) | void;
};

function turnFailure(session: CodexSession, transport: CodexTransport, error?: Wire) {
  const info = error?.codexErrorInfo ?? error?.info;
  const http = transport.failure();
  if (http?.status === 401 || info === 'unauthorized') {
    return new NativeProviderSetupError('Reconnect your ChatGPT account in Settings → Subscription → Codex.');
  }
  if (http?.status === 409) return new NativeProviderTurnFailure('The ChatGPT account changed. Start a new request.');
  const planLimit = http?.planLimit || info === 'usageLimitExceeded' || info === 'sessionBudgetExceeded' ||
    (typeof error?.message === 'string' && /subscription_sharing_usage_limit_exceeded|usage limit/i.test(error.message));
  if (planLimit || info === 'rateLimitExceeded' || http?.status === 429) {
    return new NativeProviderTurnFailure(planLimit ? 'ChatGPT plan limit reached.' : 'ChatGPT request rate limited.', {
      class: planLimit ? 'usage_limit' : 'rate_limit', provider: 'codex', accountId: session.plan.accountId,
      code: planLimit ? 'subscription_sharing_usage_limit_exceeded' : 'rate_limit', resetAt: http?.retryAt ?? null,
    });
  }
  if (info === 'contextWindowExceeded') return new NativeProviderTurnFailure('Codex context window exceeded. Compact the conversation and try again.');
  if (info === 'modelNotFound') return new NativeProviderTurnFailure('Refresh the ChatGPT account’s available models and select a supported model.');
  return new NativeProviderTurnFailure('Codex could not complete the turn' + (http ? ' (HTTP ' + http.status + ')' : '') + '. Check your connection or update the CLI.');
}

/** Serialize preparation and writes, including image reads. The RPC reply is
 * independent so a slow steer cannot hold up Stop or the next correction. */
function wireSteering(client: CodexAppServer, threadId: string, prompt: Prompt, transport: CodexTransport, turn: NativeTurn) {
  let writes = Promise.resolve();
  prompt.unregister = turn.registerSteerHandler?.(steer => {
    const send = writes.then(async () => {
      if (prompt.ended || client.signal.aborted) return;
      const input = await transport.input(steer.text, steer.attachments);
      if (prompt.ended || client.signal.aborted) return;
      const clientUserMessageId = randomUUID();
      if (steer.beginDelivery && !steer.beginDelivery()) return;
      prompt.pending.set(clientUserMessageId, steer);
      // Codex may emit item/started before acknowledging turn/steer.
      const reply = client.request('turn/steer', {
        threadId, expectedTurnId: prompt.id, clientUserMessageId, input,
      }).then<NativeSteerResult>(result => {
        if (result?.turnId === prompt.id) return 'accepted';
        prompt.pending.delete(clientUserMessageId);
        return 'declined';
      }).catch((error): NativeSteerResult => {
        // A timeout is ambiguous. Keep matching echoes until turn/completed.
        if (error instanceof CodexRequestError) {
          prompt.pending.delete(clientUserMessageId);
          return 'declined';
        }
        return 'accepted';
      });
      return { reply };
    });
    writes = send.then(() => undefined, () => undefined);
    return send.then(value => value?.reply ?? 'declined' as const, () => 'declined' as const);
  });
}

type LiveCodex = { transport: CodexTransport; client: CodexAppServer; threadId?: string };

async function driveThread(session: CodexSession, turn: NativeTurn, live: LiveCodex) {
  const { transport, client } = live;
  const { mcp } = turn;
  const output = codexOutput(turn);
  const effort = turn.thinking && session.plan.model.efforts.find(raw => normalizeAdvertisedThinkingLevel(raw) === turn.thinking);
  let threadId = live.threadId ?? '';
  let active: Prompt | undefined;
  let starting: Promise<Wire> | undefined;
  let startingId = '';
  let interrupted = false;
  const early: Array<[string, Wire]> = [];
  const interrupt = () => {
    const turnId = active?.id || startingId;
    if (interrupted || !turnId || !threadId || active?.ended || client.signal.aborted) return;
    interrupted = true;
    void client.request('turn/interrupt', { threadId, turnId }, 2_000).catch(() => undefined);
  };
  client.beforeAbort = interrupt;
  const unregisterInterrupt = turn.registerInterruptHandler?.(interrupt);
  const settle = (prompt: Prompt, result: Wire) => {
    if (prompt.ended) return;
    prompt.ended = true;
    session.toolsActive = false;
    prompt.unregister?.();
    for (const steer of prompt.pending.values()) {
      // Only a recorded userMessage proves delivery. Unread input remains
      // available to Agent.nextTurn or the registry's durable follow-up queue.
      if (!turn.signal.aborted) turn.onSteerStatus?.(steer.id, 'declined');
    }
    prompt.pending.clear();
    prompt.finish(result);
  };
  const event = (method: string, params: Wire) => {
    if (!threadId || params.threadId !== threadId || turn.signal.aborted) return;
    if (starting) {
      if (method === 'turn/started') startingId = params.turn?.id || '';
      early.push([method, params]);
      return;
    }
    const prompt = active;
    if (!prompt || prompt.ended || (params.turnId ?? params.turn?.id) !== prompt.id) return;
    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item;
      if (item?.type === 'userMessage') {
        if (typeof item.id !== 'string' || prompt.userItems.has(item.id)) return;
        prompt.userItems.add(item.id);
        let id = item.clientId;
        // Older servers can omit clientId. Match only a complete, verbatim
        // text-only steer within this turn, once per distinct user item.
        if (id == null && item.content?.length === 1 && item.content[0]?.type === 'text') {
          id = [...prompt.pending].find(([, steer]) =>
            !steer.attachments?.length && steer.text === item.content[0].text)?.[0];
        }
        const steer = prompt.pending.get(id);
        if (steer) {
          prompt.pending.delete(id);
          output.boundary();
          turn.onSteerStatus?.(steer.id, 'completed');
        }
        return;
      }
    }
    if (method === 'turn/completed') {
      // Some CLI versions include the final items only on completion.
      if (Array.isArray(params.turn.items)) {
        for (const item of params.turn.items) event('item/completed', { threadId, turnId: prompt.id, item });
      }
      settle(prompt, params.turn);
    } else if (method === 'error' && params.willRetry === false) {
      settle(prompt, { status: 'failed', error: params.error });
    } else output.event(method, params);
  };
  client.onNotification = AsyncResource.bind(event);
  client.onRequest = AsyncResource.bind(async (method: string, params: Wire) => {
    // One stdout frame can contain both turn/start and a tool request.
    // Wait for the corresponding turn ID before authorizing any action.
    if (starting) await starting;
    return answerCodexRequest(turn, method, params,
      !turn.signal.aborted && Boolean(threadId) && params.threadId === threadId &&
      Boolean(active && !active.ended && params.turnId === active.id));
  });
  try {
    if (!threadId) {
      const thread = await client.request('thread/start', {
        model: turn.model.id, modelProvider: 'eterx', allowProviderModelFallback: false,
        cwd: turn.cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'untrusted',
        developerInstructions: turn.systemPrompt,
        config: { mcp_servers: mcp ? {
          eterx: {
            url: mcp.url, bearer_token_env_var: MCP_TOKEN_ENV, enabled: true, required: true,
            enabled_tools: mcp.toolNames, default_tools_approval_mode: 'approve',
            // Keep nested schemas intact for EterX editing, delegation and form tools.
            tool_input_schema_max_bytes: 262144, startup_timeout_sec: 15, tool_timeout_sec: 86_400,
          },
        } : {} },
      }, 45_000);
      threadId = thread?.thread?.id;
      if (!threadId || (thread.modelProvider && thread.modelProvider !== 'eterx')) {
        throw new NativeProviderSetupError('Codex did not start the selected EterX ChatGPT session.');
      }
      if (mcp && !await waitForNative(mcp.waitForToolsList(15_000), client.signal)) {
        throw new NativeProviderSetupError('Codex did not connect to the EterX workspace tools. Update Codex or use Direct mode.');
      }
      live.threadId = threadId;
    }

    async function runPrompt(input: CodexInput[]) {
      client.signal.throwIfAborted();
      startingId = '';
      session.started = true;
      session.toolsActive = true;
      starting = client.request('turn/start', {
        threadId, input, clientUserMessageId: randomUUID(), model: turn.model.id, effort,
      }, 30_000);
      const { turn: started } = await starting;
      if (!started?.id) throw new NativeProviderTurnFailure('Codex did not return a turn ID.');
      let finish!: (result: Wire) => void;
      const completed = new Promise<Wire>(resolve => { finish = resolve; });
      const prompt: Prompt = { id: started.id, pending: new Map(), userItems: new Set(), ended: false, finish };
      active = prompt;
      starting = undefined;
      startingId = '';
      turn.onPromptAccepted?.();
      for (const [method, params] of early.splice(0)) event(method, params);
      if (!prompt.ended && ['completed', 'failed', 'interrupted'].includes(started.status)) {
        event('turn/completed', { threadId, turn: started });
      }
      if (!prompt.ended) wireSteering(client, threadId, prompt, transport, turn);
      const result = await waitForNative(completed, client.signal);
      active = undefined;
      if (result.status === 'interrupted') throw new NativeProviderTurnFailure('The Codex turn was interrupted.');
      if (result.status !== 'completed') throw turnFailure(session, transport, result.error);
    }

    let input: CodexInput[];
    try {
      input = await transport.input(turn.prompt, turn.files);
    } catch (error) {
      turn.signal.throwIfAborted();
      throw new NativeProviderTurnFailure(error instanceof NativeProviderSetupError
        ? error.message : 'Codex could not read an attachment. Check that the file is available and within the size limit.');
    }
    await runPrompt(input);
    while (await turn.continueIfIncomplete()) {
      await runPrompt(await transport.input(CONTINUE_NATIVE_TASK));
    }
    const result = output.result();
    return { text: result.text, usage: transport.turnUsage(result.usage) };
  } catch (error) {
    if (error instanceof CodexRequestError && (error.info || transport.failure())) {
      throw turnFailure(session, transport, error);
    }
    throw error;
  } finally {
    if (active && !active.ended) {
      interrupt();
      settle(active, { status: 'interrupted' });
    }
    unregisterInterrupt?.();
    session.toolsActive = false;
    client.onNotification = client.onRequest = client.beforeAbort = undefined;
  }
}

function retainCodex(value: LiveCodex) {
  return {
    value,
    alive: () => Boolean(value.threadId && !value.client.signal.aborted),
    async dispose() { value.transport.close(); await value.client.dispose(); },
  };
}

export async function runCodexTurn(session: CodexSession, turn: NativeTurn) {
  const conversation = turn.conversation;
  let live = conversation?.session.connection?.value as LiveCodex | undefined;
  try {
    if (live) live.transport.attach(session.plan, turn);
    else {
      const transport = await openCodexTransport(session.plan, turn);
      try {
        live = { transport, client: await CodexAppServer.open(session.binaryPath, turn, transport) };
      } catch (error) {
        transport.close();
        throw error;
      }
      if (conversation) conversation.session.connection = retainCodex(live);
    }
    return await driveThread(session, turn, live);
  } catch (error) {
    if (session.started || turn.signal.aborted || error instanceof NativeProviderTurnFailure) throw error;
    const now = Date.now();
    turn.onTrace?.({
      type: 'work_note', noteId: 'codex-start-' + randomUUID(), timestamp: now, startTime: now, endTime: now,
      status: 'completed', streamState: 'closed', isDelta: false, isStreaming: false,
      text: 'Codex CLI could not start. Continuing through the direct ChatGPT connection.',
    });
    throw new CodexStartupFailure('Codex could not initialize the EterX session.', { cause: error });
  } finally {
    live?.transport.detach();
    if (session.plan.changedConnection?.()) conversation?.invalidate();
    if (!conversation && live) await retainCodex(live).dispose();
  }
}
