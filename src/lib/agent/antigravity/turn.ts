import { createHash } from 'node:crypto';
import { open, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { meterModelResponse } from '../../usage/ledger';
import { observeSubscriptionAccountUse } from '../../telemetry/runtime';
import { normalizeAttachmentMime } from '../attachment-pipeline';
import type { MainAgentThinkingLevel } from '../model-routing';
import { waitForNative } from '../native-provider/shared';
import { acpNativeMcp, openNativeMcp, type NativeMcpTool } from '../native-provider/tools';
import { NativeProviderTurnFailure } from '../native-provider/types';
import type { ProjectContext } from '../schemas';
import { schemaUsageDescription } from '../tools/registry';
import { getRuntimeWorkspaceRoot } from '../workspace/path_resolver';
import type { AcpReadTextFile } from './acp';
import { recordAntigravityUsage, withAntigravitySession } from './provider';
import { ANTIGRAVITY_AGENT, antigravityUsageFile, prepareAntigravityTurnWorkspace } from './profiles';
import { modelThinking, selectSessionModel, setSessionMode, thinkingOption } from './session-config';
import { antigravityStepIndex, readAntigravityTurnError, readAntigravityTurnUsage } from './usage';

type Attachment = { name?: string; path?: string; mimeType: string; data?: string; inlineData?: { data?: string } | string };
type History = { role: string; text: string };
type Trace = (event: Record<string, unknown>) => void;
type Turn = {
  chatId?: string;
  model: string;
  prompt: string;
  instruction: string;
  runtimeContext?: string;
  history?: History[];
  attachments?: Attachment[];
  thinking?: MainAgentThinkingLevel;
  signal?: AbortSignal;
  onPromptAccepted?: () => void;
  onText?: (text: string) => void;
  onThought?: (text: string) => void;
  onContextUsage?: Trace;
  auxiliary?: boolean;
  agent?: {
    context: ProjectContext;
    trace?: Trace;
    tools?: (signal: AbortSignal) => NativeMcpTool[];
    hasPendingInput?: () => boolean;
  };
};

type Content = Record<string, unknown>;
const CANCELLED = { outcome: { outcome: 'cancelled' } };
const CONTINUE = 'Continue the current request using the conversation and any EterX tool results already available. Finish any remaining work and continue any interrupted answer from where it stopped. Avoid repeating completed actions.';
const IMAGE_MIME = /^image\/(?:png|jpeg|webp|bmp)$/;
const AUDIO_MIME = /^audio\/(?:aac|flac|mp3|mpeg|mp4|m4a|x-m4a|ogg|wav|x-wav|webm)$/;
const TEXT_MIME = /^(?:text\/|application\/(?:json|ld\+json|javascript|typescript|xml|yaml|x-yaml|x-sh)$)/;
const TEXT_EXT = /\.(?:md|txt|jsonl|toml|csv|tsv|tsx?|jsx?|mjs|cjs|html|css|py|go|rs|java|kt|sh|ps1|sql|log|diff|patch)$/i;

export class AntigravityTurnFailure extends NativeProviderTurnFailure {}

function antigravityInputSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(antigravityInputSchema);
  if (!value || typeof value !== 'object') return value;
  const schema = { ...value } as Record<string, unknown>;
  for (const key of ['properties', 'definitions', '$defs', 'dependentSchemas']) {
    const fields = schema[key];
    if (fields && typeof fields === 'object') {
      schema[key] = Object.fromEntries(Object.entries(fields).map(([name, child]) => [name, antigravityInputSchema(child)]));
    }
  }
  for (const key of ['items', 'prefixItems', 'contains', 'additionalProperties', 'propertyNames', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else']) {
    if (Object.hasOwn(schema, key)) schema[key] = antigravityInputSchema(schema[key]);
  }
  // Antigravity compiles JSON Schema patterns with Go's regexp engine. Keep
  // JavaScript patterns as guidance while EterX validates the original schema.
  if (typeof schema.pattern === 'string') {
    schema.description = schemaUsageDescription({ description: schema.description, pattern: schema.pattern });
    delete schema.pattern;
  }
  return schema;
}

function turnFailure(stopReason: unknown, diagnostic: string | undefined) {
  if (stopReason === 'refusal' || /\bQUOTA_EXHAUSTED\b/.test(diagnostic ?? '')) {
    return 'The active Google account reached its Antigravity quota.';
  }
  if (diagnostic === undefined) return undefined;
  if (/\bSUBSCRIPTION_REQUIRED\b/.test(diagnostic)) return 'The active Google account does not have access to this Antigravity model.';
  if (/\bRESOURCE_EXHAUSTED\b/.test(diagnostic)) return 'Antigravity is rate limiting requests for the active Google account.';
  if (/violation of terms of service/i.test(diagnostic)) return 'Google reported that Antigravity access is disabled for this account.';
  if (/failed to construct executor|unknown component/i.test(diagnostic)) {
    return 'Antigravity could not load the EterX agent. Update the runtime in Settings → Subscription.';
  }
  return 'Antigravity stopped before completing the response.';
}

function attachmentKind(name: string, mime: string) {
  if (IMAGE_MIME.test(mime)) return 'image';
  if (AUDIO_MIME.test(mime)) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  if (TEXT_MIME.test(mime) || TEXT_EXT.test(name)) return 'text';
  return 'unsupported';
}

async function attachmentBlocks(files: Attachment[], capabilities: any, canReadFiles: boolean): Promise<Content[]> {
  const blocks: Content[] = [];
  const mib = 1024 * 1024;
  let total = 0;
  for (const file of files) {
    const name = file.name || path.basename(file.path || 'attachment');
    const mimeType = normalizeAttachmentMime(name, file.mimeType);
    const kind = attachmentKind(name, mimeType);
    const limit = (kind === 'image' ? 10 : kind === 'audio' ? 20 : kind === 'text' ? 1 : 50) * mib;
    const supported = kind === 'image' || kind === 'audio' ? capabilities?.[kind] === true
      : kind !== 'unsupported' && capabilities?.embeddedContext === true;
    const location = file.path && path.isAbsolute(file.path) ? file.path : null;
    if (!supported) {
      if (canReadFiles && location && kind === 'unsupported' && !/^(?:image|audio|video)\//.test(mimeType)) {
        blocks.push({ type: 'text', text: `Attached file ${JSON.stringify(name)} is at ${JSON.stringify(location)}.` });
        continue;
      }
      throw new Error(`Antigravity does not accept ${name} as a native input for this session.`);
    }
    const inline = typeof file.inlineData === 'string' ? file.inlineData : file.inlineData?.data;
    const data = (file.data || inline || '').replace(/^data:[^,]+,/, '');
    if (!data && !location) throw new Error(`Antigravity could not read the attachment ${name}.`);
    const size = data ? Buffer.byteLength(data, 'base64') : (await stat(location!)).size;
    if (size > limit || total + size > 50 * mib) throw new Error(`The attachment ${name} exceeds Antigravity’s input size limit.`);
    total += size;
    const uri = location ? pathToFileURL(location).href : `file:///attachment/${encodeURIComponent(name)}`;
    let bytes: Buffer;
    if (data) bytes = Buffer.from(data, 'base64');
    else {
      const handle = await open(location!, 'r');
      try {
        if (!(await handle.stat()).isFile()) throw new Error(`Antigravity could not read the attachment ${name}.`);
        const buffer = Buffer.alloc(size + 1);
        const { bytesRead } = await handle.read({ buffer });
        if (bytesRead > size) throw new Error(`The attachment ${name} changed while it was being read.`);
        bytes = buffer.subarray(0, bytesRead);
      } finally { await handle.close(); }
    }
    if (kind === 'image' || kind === 'audio') blocks.push({ type: kind, mimeType, data: bytes.toString('base64') });
    else if (kind === 'pdf') blocks.push({ type: 'resource', resource: { uri, mimeType, blob: bytes.toString('base64') } });
    else {
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
      blocks.push({ type: 'resource', resource: { uri, mimeType, text: new TextDecoder(encoding, { fatal: true }).decode(bytes) } });
    }
  }
  return blocks;
}

function measuredUsage(response: any) {
  const raw = response?.usage ?? response?._meta?.usage ?? response?._meta?.antigravity?.usage;
  if (!raw || typeof raw !== 'object') return undefined;
  const counts: Record<string, unknown> = {
    prompt_tokens: raw.inputTokens ?? raw.promptTokens ?? raw.input_tokens,
    completion_tokens: raw.outputTokens ?? raw.completionTokens ?? raw.output_tokens,
    total_tokens: raw.totalTokens ?? raw.total_tokens,
    cached_tokens: raw.cachedReadTokens ?? raw.cacheReadTokens ?? raw.cachedInputTokens,
    cache_write_tokens: raw.cachedWriteTokens ?? raw.cacheWriteTokens,
    reasoning_tokens: raw.thoughtTokens ?? raw.reasoningTokens,
  };
  const usage = Object.fromEntries(Object.entries(counts).filter(([, value]) => typeof value === 'number' && Number.isFinite(value) && value >= 0));
  return Object.keys(usage).length ? usage : undefined;
}

function permission(params: any, schemaDirectory: string, tools: ReadonlyMap<string, NativeMcpTool>, signal: AbortSignal) {
  if (signal.aborted) return CANCELLED;
  const call = params?.toolCall;
  const raw = call?.rawInput;
  const title = typeof call?.title === 'string' ? call.title : '';
  const name = raw?.ServerName === ANTIGRAVITY_AGENT ? raw.ToolName
    : raw?.server === ANTIGRAVITY_AGENT && call?._meta?.is_mcp_tool_call === true ? raw.tool
      : /^Run(?:ning)? mcp_eterx_([a-zA-Z0-9_.-]+)\??$/.exec(title)?.[1];
  const schemaRead = /^Run(?:ning)? client_view_file\??$/.test(title) &&
    readToolSchema(schemaDirectory, { path: call.locations?.[0]?.path ?? raw?.absolute_path }, tools);
  // The MCP server checks the live EterX controls for every invocation.
  const kind = schemaRead || (typeof name === 'string' && tools.has(name)) ? 'allow_once' : 'reject_once';
  const option = Array.isArray(params?.options) && params.options.find((entry: any) => entry?.kind === kind && typeof entry.optionId === 'string');
  return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : CANCELLED;
}

function readToolSchema(directory: string, request: AcpReadTextFile, tools: ReadonlyMap<string, NativeMcpTool>) {
  if (typeof request.path !== 'string' || !path.isAbsolute(request.path)) return;
  const filename = path.relative(directory, request.path);
  if (!filename.endsWith('.json')) return;
  const tool = tools.get(filename.slice(0, -5));
  if (!tool) return;
  const text = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema }, null, 2);
  const { line, limit } = request;
  if (line == null && limit == null) return { content: text };
  if ((line != null && (!Number.isSafeInteger(line) || line < 1)) || (limit != null && (!Number.isSafeInteger(limit) || limit < 1))) return;
  const start = (line ?? 1) - 1;
  return { content: text.split('\n').slice(start, limit == null ? undefined : start + limit).join('\n') };
}

export async function runAntigravityTurn(turn: Turn) {
  const controller = new AbortController();
  const signal = turn.signal ? AbortSignal.any([turn.signal, controller.signal]) : controller.signal;
  const context = turn.agent?.context;
  let runtimeWorkspace: Awaited<ReturnType<typeof prepareAntigravityTurnWorkspace>> | undefined;
  try {
    signal.throwIfAborted();
    if (context) {
      const workspace = getRuntimeWorkspaceRoot(context);
      const selection = context as ProjectContext & { workspacePath?: string; workspaceRoot?: string; paths?: unknown[] };
      if (selection.workspacePath || selection.workspaceRoot || selection.paths?.length) {
        if (!(await stat(workspace).catch(() => null))?.isDirectory()) throw new Error(`The selected EterX workspace is unavailable: ${workspace}`);
      } else await mkdir(workspace, { recursive: true, mode: 0o700 });
    }
    let text = '';
    let promptStarted = false;
    let promptAccepted = false;
    let toolActivity = 0;
    let toolActivityAtLastText = 0;
    const completedTools = new Set<string>();
    const pendingTools = new Set<ReturnType<NativeMcpTool['execute']>>();
    const acceptPrompt = () => {
      if (!promptStarted || promptAccepted || signal.aborted) return;
      promptAccepted = true;
      turn.onPromptAccepted?.();
    };
    const hasPendingInput = () => Boolean(context?.askUserInbox?.hasWork || turn.agent?.hasPendingInput?.());
    const definitions = (turn.agent?.tools?.(signal) ?? []).map(tool => ({
      ...tool,
      inputSchema: antigravityInputSchema(tool.inputSchema) as NativeMcpTool['inputSchema'],
      async execute(args: unknown) {
        acceptPrompt();
        const pending = tool.execute(args);
        pendingTools.add(pending);
        try {
          const result = await pending;
          if (typeof result === 'string' || !result.isError) {
            const key = createHash('sha256').update(tool.name).update('\0').update(JSON.stringify(args) ?? '').digest('hex');
            completedTools.add(key);
          }
          return result;
        } finally {
          toolActivity++;
          pendingTools.delete(pending);
        }
      },
    }));
    const tools = new Map(definitions.map(tool => [tool.name, tool]));
    const instruction = [turn.instruction, tools.size
      ? 'Use the eterx MCP server for tool calls. Treat the provider working directory as runtime storage. EterX tools already know the selected workspace.'
      : 'Answer from the conversation and supplied attachments. This request has no EterX tools.'].join('\n\n');
    runtimeWorkspace = await prepareAntigravityTurnWorkspace(instruction, tools.size > 0);
    const bridge = await openNativeMcp(definitions, signal);
    return await withAntigravitySession({
      cwd: runtimeWorkspace.cwd, signal,
      turn: {
        systemPromptAppend: bridge ? 'Call the exposed EterX tools directly, or use call_mcp_tool with ServerName="eterx", ToolName and Arguments.' : undefined,
        mcpServers: bridge ? [acpNativeMcp(bridge)] : [],
        readToolSchema: (directory, request) => readToolSchema(directory, request, tools),
        onPermission: (params, directory) => permission(params, directory, tools, signal),
      },
      onUpdate(update) {
        if (!promptStarted || signal.aborted) return;
        const delta = update?.content?.type === 'text' ? String(update.content.text || '') : '';
        switch (update.sessionUpdate) {
          case 'agent_message_chunk':
            acceptPrompt();
            if (delta.trim()) toolActivityAtLastText = toolActivity;
            if (delta) {
              text += delta;
              turn.onText?.(delta);
            }
            break;
          case 'agent_thought_chunk': acceptPrompt(); if (delta) turn.onThought?.(delta); break;
          case 'tool_call':
            acceptPrompt();
            toolActivity++;
            break;
          case 'usage_update': {
            const { used, size } = update;
            if (Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(size) && size > 0) {
              turn.onContextUsage?.({ type: 'context_usage', provider: 'antigravity', model: turn.model,
                usedTokens: used, contextWindow: size, modelContextWindow: size, providerCalibrationApplied: true, timestamp: Date.now() });
            }
            break;
          }
        }
      },
    }, async (client, { accountId, info, session }) => {
      await setSessionMode(client, session, 'default');
      const current = await selectSessionModel(client, session, turn.model);
      const thinking = thinkingOption(current);
      const effort = turn.thinking && modelThinking(current, turn.model)?.wireValues?.[turn.thinking];
      if (thinking && effort && effort !== thinking.currentValue) {
        await client.request('session/set_config_option', { sessionId: client.sessionId, configId: thinking.id, value: effort });
      }
      const history = turn.history?.length ? `Earlier messages for context\n${JSON.stringify(turn.history)}\n\n` : '';
      const runtime = turn.runtimeContext ? `[RUNTIME CONTEXT UPDATE: run-context - REFERENCE DATA]\n${turn.runtimeContext}\n[END RUNTIME CONTEXT UPDATE: run-context]\n\n` : '';
      const prompt: Content[] = [{ type: 'text', text: `${history}${runtime}Current request\n${turn.prompt}` }];
      prompt.push(...await attachmentBlocks(turn.attachments || [], info.agentCapabilities?.promptCapabilities, Boolean(bridge)));
      const { response: usage, usageId } = await meterModelResponse('antigravity', turn.model, async () => {
        const file = antigravityUsageFile(accountId, client.sessionId);
        let nextPrompt = prompt;
        let usage: ReturnType<typeof measuredUsage>;
        let previousStep = -1;
        let continued = false;
        let continuedWithoutProgress = false;
        promptStarted = true;

        for (;;) {
          signal.throwIfAborted();
          previousStep = file ? antigravityStepIndex(file) : -1;
          const workBeforePrompt = completedTools.size;
          const textBeforePrompt = text.length;
          const result = await client.prompt(nextPrompt, 15 * 60_000, { onAccepted: acceptPrompt });
          if (result.stopReason === 'cancelled') throw new Error('CANCELLED_BY_USER');
          signal.throwIfAborted();
          if (pendingTools.size) await waitForNative(Promise.allSettled(pendingTools), signal);

          const wireMessage = result.error && typeof result.error === 'object' && 'message' in result.error
            ? result.error.message : result.error;
          const diagnostic = typeof wireMessage === 'string' ? wireMessage : undefined;
          const failure = turnFailure(result.stopReason,
            (file ? readAntigravityTurnError(file, previousStep) : undefined) ?? diagnostic);
          if (failure || result.error != null) {
            throw new AntigravityTurnFailure(failure ?? 'Antigravity stopped before completing the response.');
          }
          usage = measuredUsage(result) ?? usage;

          const reachedLimit = result.stopReason === 'max_turn_requests' || result.stopReason === 'max_tokens';
          if (!reachedLimit && result.stopReason !== 'end_turn') {
            throw new AntigravityTurnFailure('Antigravity stopped before completing the response.');
          }
          if (hasPendingInput()) break;
          if (!reachedLimit && toolActivity === toolActivityAtLastText && text.slice(textBeforePrompt).trim()) break;

          // The live session already contains completed tool results. Only send
          // another prompt while work advances or once to recover an idle turn.
          const progressed = completedTools.size > workBeforePrompt;
          if (!progressed && continuedWithoutProgress) {
            throw new AntigravityTurnFailure('Antigravity stopped before completing the response.');
          }
          continuedWithoutProgress = !progressed;
          continued = true;
          nextPrompt = [{ type: 'text', text: CONTINUE }];
        }

        promptStarted = false;
        const usageFile = !usage || continued ? file : undefined;
        if (usageFile && info.agentCapabilities?.sessionCapabilities?.close != null) {
          await client.request('session/close', { sessionId: client.sessionId }, 2_000).catch(() => undefined);
        }
        signal.throwIfAborted();
        const failure = turnFailure(undefined, file ? readAntigravityTurnError(file, previousStep) : undefined);
        if (failure) throw new AntigravityTurnFailure(failure);
        return (usageFile ? readAntigravityTurnUsage(usageFile) : undefined) ?? usage;
      }, usage => ({ usage }), signal);
      observeSubscriptionAccountUse('antigravity', accountId);
      recordAntigravityUsage(accountId, turn.model, usage, !turn.auxiliary);
      return { text: text.trim(), usage: usage ? { ...usage, eterxUsageId: usageId } : undefined };
    });
  } finally {
    controller.abort();
    await runtimeWorkspace?.dispose();
  }
}
