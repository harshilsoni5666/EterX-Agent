import { createHash } from 'node:crypto';
import { open, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { meterModelResponse } from '../../usage/ledger';
import { observeSubscriptionAccountUse } from '../../telemetry/runtime';
import { normalizeAttachmentMime } from '../attachment-pipeline';
import type { MainAgentThinkingLevel } from '../model-routing';
import { waitForNative } from '../native-provider/shared';
import { acpNativeMcp, openNativeMcp, type NativeMcpTool } from '../native-provider/tools';
import { NativeProviderTurnFailure, type NativeTurnFailureLimit } from '../native-provider/types';
import { allowsPlanningTool, planModeForContext } from '../plan-mode';
import type { ProjectContext } from '../schemas';
import { schemaUsageDescription } from '../tools/registry';
import { getRuntimeWorkspaceRoot, hasRuntimeWorkspaceContext } from '../workspace/path_resolver';
import {
  canReadAntigravityClientFile,
  readAntigravityClientTextFile,
  readAntigravityToolSchema,
} from './client-files';
import { recordAntigravityLimit, recordAntigravityUsage, withAntigravitySession } from './provider';
import { ANTIGRAVITY_AGENT, antigravityUsageFile, prepareAntigravityTurnWorkspace, waitForAntigravityMcpReady } from './profiles';
import { modelThinking, selectSessionModel, selectSessionThinking, setSessionMode } from './session-config';
import {
  antigravityStepIndex,
  parseAntigravityDiagnostic,
  readAntigravityTurnOutcome,
  readAntigravityTurnUsage,
  type AntigravityParsedDiagnostic,
} from './usage';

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
  onToolActivity?: () => void;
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

export { canReadAntigravityClientFile, readAntigravityClientTextFile, readAntigravityToolSchema };

export const ANTIGRAVITY_CORE_TOOLS = [
  'workspace_workbench',
  'workspace_edit_file',
  'workspace_run_command',
  'spawn_sub_agent',
  'ask_user',
  'web_search',
  'task_decomposer',
  'task_checkpoint',
  'context_memory',
  'agent_builder_get_profile',
  'agent_builder_list_capabilities',
  'agent_builder_save_profile',
  'agent_builder_attach_main_tool',
  'agent_builder_remove_tool',
  'agent_builder_run_quality_check',
  'agent_builder_finalize',
] as const;

function buildAntigravityGuidance(input: {
  tools: ReadonlyMap<string, NativeMcpTool>;
  exposedToolNames: readonly string[];
  workspaceCwd: string;
  isolatedWorkspace: boolean;
  additionalDirectories: readonly string[];
}): string {
  if (!input.tools.size) {
    return 'Answer from the conversation and supplied attachments. This request has no EterX tools.';
  }
  const hasDeferred = input.exposedToolNames.includes('tool_search') && input.exposedToolNames.includes('tool_call');
  const directTools = input.exposedToolNames.filter(name => name !== 'tool_search' && name !== 'tool_call');
  const directSet = new Set<string>(directTools);
  const deferredNames = [...input.tools.keys()].filter(name => !directSet.has(name));

  const lines = [
    input.isolatedWorkspace
      ? `You are running inside an isolated scratch working directory (${input.workspaceCwd}) because no workspace folder is selected.`
      : `Your active EterX workspace root is ${input.workspaceCwd}.${input.additionalDirectories.length ? ` Additional workspace roots: ${input.additionalDirectories.join(', ')}.` : ''}`,
    'Inspect workspace files with `client_view_file` or EterX workspace tools rooted at that workspace.',
    'For workspace edits, terminal commands, builds, browser work, or sub-agents, use EterX MCP tools (`workspace_edit_file`, `workspace_run_command`, `workspace_workbench`, `spawn_sub_agent`, etc.) whenever attached; built-in host write or shell tools (`run_command`, `write_to_file`, `replace_file_content`, `multi_replace_file_content`) are denied by the EterX host.',
    'Never fabricate file contents, tool outputs, command results, or test outcomes; report exact errors or denials directly.',
  ];
  if (directTools.length) {
    const prefix = hasDeferred ? 'Core EterX tools' : 'EterX tools';
    lines.push(`${prefix} attached directly on the \`${ANTIGRAVITY_AGENT}\` MCP server (${directTools.length}): ${directTools.join(', ')}. Call them directly with their exact schemas.`);
  }
  if (hasDeferred && deferredNames.length) {
    lines.push(
      `Remaining EterX tools (${deferredNames.length}) are exposed on the \`${ANTIGRAVITY_AGENT}\` MCP server via \`tool_search\` and \`tool_call\`.`,
      'Call `tool_search` first to inspect exact tool names and parameter schemas, then invoke them via `tool_call({ name, arguments })`.',
      `Additional EterX tools discoverable via \`tool_search\`: ${deferredNames.join(', ')}.`,
    );
  }
  return lines.join('\n\n');
}

const UPPERCASE_SCHEMA_TYPES = new Set(['OBJECT', 'STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY', 'NULL']);

export function antigravityInputSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(antigravityInputSchema);
  if (!value || typeof value !== 'object') return value;
  const schema: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === '$schema' || key === '$id' || key === 'definitions' || key === '$defs' || key === 'dependentRequired' || key === 'propertyNames') {
      continue;
    }
    schema[key] = entry;
  }
  if (typeof schema.type === 'string' && UPPERCASE_SCHEMA_TYPES.has(schema.type)) {
    schema.type = schema.type.toLowerCase();
  }
  // Draft-4 boolean exclusive bounds violate Draft 2020-12 metaschema expected by Go jsonschema.
  if (typeof schema.exclusiveMinimum === 'boolean') {
    if (schema.exclusiveMinimum === true && typeof schema.minimum === 'number') {
      schema.exclusiveMinimum = schema.minimum;
      delete schema.minimum;
    } else {
      delete schema.exclusiveMinimum;
    }
  }
  if (typeof schema.exclusiveMaximum === 'boolean') {
    if (schema.exclusiveMaximum === true && typeof schema.maximum === 'number') {
      schema.exclusiveMaximum = schema.maximum;
      delete schema.maximum;
    } else {
      delete schema.exclusiveMaximum;
    }
  }
  for (const key of ['properties', 'patternProperties', 'dependentSchemas']) {
    const fields = schema[key];
    if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
      schema[key] = Object.fromEntries(Object.entries(fields).map(([name, child]) => [name, antigravityInputSchema(child)]));
    }
  }
  for (const key of ['items', 'prefixItems', 'contains', 'additionalProperties', 'unevaluatedProperties', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else']) {
    if (Object.hasOwn(schema, key) && schema[key] !== null && typeof schema[key] === 'object') {
      schema[key] = antigravityInputSchema(schema[key]);
    }
  }
  // Antigravity compiles JSON Schema patterns with Go's RE2 engine against Draft 2020-12.
  // Keep JS patterns as human guidance while EterX validates the full Zod schema at execution.
  if (typeof schema.pattern === 'string') {
    schema.description = schemaUsageDescription({ description: schema.description, pattern: schema.pattern });
    delete schema.pattern;
  }
  return schema;
}

export function createAntigravityResponseTracker(options: {
  onText?: (delta: string) => void;
  onToolActivity?: () => void;
}) {
  let answerText = '';
  let promptSegmentAdded = false;
  let toolActivity = 0;
  let toolActivityAtLastText = 0;

  return {
    beginPrompt() {
      promptSegmentAdded = false;
    },
    beginToolActivity() {
      toolActivity++;
      answerText = '';
      promptSegmentAdded = false;
      options.onToolActivity?.();
    },
    noteToolActivity() {
      toolActivity++;
    },
    recordText(delta: string) {
      if (delta.trim()) {
        toolActivityAtLastText = toolActivity;
        promptSegmentAdded = true;
      }
      if (delta) {
        answerText += delta;
        options.onText?.(delta);
      }
    },
    promptTextAdded() {
      return promptSegmentAdded;
    },
    toolActivityChangedSinceLastText() {
      return toolActivity !== toolActivityAtLastText;
    },
    finalText() {
      return answerText.trim();
    },
  };
}

export function parseAntigravityResetTimestamp(
  details: AntigravityParsedDiagnostic | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!details) return undefined;
  if (details.resetAt) {
    const parsed = Date.parse(details.resetAt);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (details.resetDelay) {
    let totalMs = 0;
    let matched = false;
    for (const part of details.resetDelay.matchAll(/(\d+(?:\.\d+)?)\s*(d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/gi)) {
      const value = Number(part[1]);
      if (!Number.isFinite(value) || value < 0) continue;
      matched = true;
      const unit = part[2]!.toLowerCase();
      if (unit.startsWith('d')) totalMs += value * 86_400_000;
      else if (unit.startsWith('h')) totalMs += value * 3_600_000;
      else if (unit.startsWith('m')) totalMs += value * 60_000;
      else if (unit.startsWith('s')) totalMs += value * 1_000;
    }
    if (matched && totalMs > 0) return Math.round(nowMs + totalMs);
  }
  return undefined;
}

export function antigravityLimitFailureDetails(
  accountId: string,
  stopReason: unknown,
  diagnostic: string | undefined,
  parsed?: AntigravityParsedDiagnostic,
): NativeTurnFailureLimit | undefined {
  const details = parsed ?? (diagnostic ? parseAntigravityDiagnostic(diagnostic) : undefined);
  const resetAt = parseAntigravityResetTimestamp(details);
  if (stopReason === 'refusal' || /\bQUOTA_EXHAUSTED\b/.test(diagnostic ?? '')) {
    return {
      class: 'usage_limit',
      code: 'QUOTA_EXHAUSTED',
      provider: 'antigravity',
      accountId,
      ...(resetAt !== undefined ? { resetAt } : {}),
    };
  }
  if (/\bRESOURCE_EXHAUSTED\b/.test(diagnostic ?? '')) {
    return {
      class: 'rate_limit',
      code: 'RESOURCE_EXHAUSTED',
      provider: 'antigravity',
      accountId,
      ...(resetAt !== undefined ? { resetAt } : {}),
    };
  }
  return undefined;
}

export function antigravityTurnFailure(
  stopReason: unknown,
  diagnostic: string | undefined,
  parsed?: AntigravityParsedDiagnostic,
) {
  const details = parsed ?? (diagnostic ? parseAntigravityDiagnostic(diagnostic) : undefined);
  if (stopReason === 'refusal' || /\bQUOTA_EXHAUSTED\b/.test(diagnostic ?? '')) {
    const resetSuffix = details?.resetDelay
      ? ` (resets in ${details.resetDelay})`
      : details?.resetAt
        ? ` (resets at ${details.resetAt})`
        : '';
    return `The active Google account reached its Antigravity quota${resetSuffix}.`;
  }
  if (diagnostic === undefined) return undefined;
  if (details?.validationRequired) {
    return details.verificationUrl
      ? `Google requires account verification before using Antigravity. Complete verification at ${details.verificationUrl} and try again.`
      : 'Google requires account verification before using Antigravity. Reconnect or verify your Google account and try again.';
  }
  if (details?.invalidThinkingSignature) {
    return 'Antigravity rejected the session thinking signature. Retry the turn or adjust the thinking level.';
  }
  if (/\bSUBSCRIPTION_REQUIRED\b/.test(diagnostic)) return 'The active Google account does not have access to this Antigravity model.';
  if (/\bRESOURCE_EXHAUSTED\b/.test(diagnostic)) return 'Antigravity is rate limiting requests for the active Google account.';
  if (details?.tlsError) {
    return 'Antigravity could not verify the HTTPS certificate. Check your system certificates, proxy/VPN, or SSL_CERT_FILE setting.';
  }
  if (details?.http404) {
    return 'Antigravity could not reach the selected model endpoint (HTTP 404). Try another model or retry.';
  }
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
      if (bytes.includes(0)) throw new Error(`Antigravity cannot read binary content in text attachment ${name}.`);
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
      const offset = encoding === 'utf-8' && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3
        : encoding !== 'utf-8' ? 2 : 0;
      blocks.push({ type: 'resource', resource: { uri, mimeType, text: new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(offset)) } });
    }
  }
  return blocks;
}

export function antigravityMeasuredUsage(response: any) {
  const raw = response?.usage ?? response?._meta?.usage ?? response?._meta?.antigravity?.usage;
  if (!raw || typeof raw !== 'object') return undefined;
  const cachedRead = raw.cachedReadTokens ?? raw.cacheReadTokens ?? raw.cachedInputTokens;
  const cachedWrite = raw.cachedWriteTokens ?? raw.cacheWriteTokens;
  // ACP `usage.inputTokens` for Gemini excludes cached reads; add them so prompt_tokens reflects total prompt context.
  const baseInput = raw.inputTokens ?? raw.promptTokens ?? raw.input_tokens;
  const combinedInput = typeof raw.inputTokens === 'number' && raw.promptTokens == null && raw.prompt_tokens == null
    ? raw.inputTokens
      + (typeof cachedRead === 'number' && Number.isFinite(cachedRead) && cachedRead >= 0 ? cachedRead : 0)
      + (typeof cachedWrite === 'number' && Number.isFinite(cachedWrite) && cachedWrite >= 0 ? cachedWrite : 0)
    : baseInput;
  const counts: Record<string, unknown> = {
    prompt_tokens: combinedInput,
    completion_tokens: raw.outputTokens ?? raw.completionTokens ?? raw.output_tokens,
    total_tokens: raw.totalTokens ?? raw.total_tokens,
    cached_tokens: cachedRead,
    cache_write_tokens: cachedWrite,
    reasoning_tokens: raw.thoughtTokens ?? raw.reasoningTokens,
  };
  const usage = Object.fromEntries(Object.entries(counts).filter(([, value]) => typeof value === 'number' && Number.isFinite(value) && value >= 0));
  return Object.keys(usage).length ? usage : undefined;
}

export type AntigravityPermissionScope = {
  cwd?: string | null;
  allowedRoots?: readonly string[];
  allowedFiles?: readonly string[];
  planMode?: boolean;
};

function unwrapMcpTarget(name: string, raw: any): { targetName: string; targetArgs?: Record<string, unknown> } {
  if (!raw || typeof raw !== 'object') {
    return { targetName: name, targetArgs: undefined };
  }
  const nested = raw.Arguments && typeof raw.Arguments === 'object' ? raw.Arguments
    : raw.arguments && typeof raw.arguments === 'object' ? raw.arguments
      : raw;
  if (name !== 'tool_call') {
    return { targetName: name, targetArgs: nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : raw };
  }
  const targetName = typeof nested?.name === 'string' ? nested.name.trim() : name;
  let targetArgs = nested?.arguments;
  if (typeof targetArgs === 'string') {
    try { targetArgs = JSON.parse(targetArgs); } catch { targetArgs = undefined; }
  }
  return {
    targetName,
    targetArgs: targetArgs && typeof targetArgs === 'object' && !Array.isArray(targetArgs) ? targetArgs : undefined,
  };
}

function resolveAntigravityMcpToolName(call: any, tools: ReadonlyMap<string, NativeMcpTool>): string | undefined {
  const raw = call?.rawInput;
  const meta = call?._meta;
  const mcpMeta = meta?.mcp;
  const title = typeof call?.title === 'string' ? call.title.trim() : '';
  const server = raw?.ServerName ?? raw?.serverName ?? raw?.server
    ?? meta?.serverName ?? meta?.server ?? mcpMeta?.serverName ?? mcpMeta?.server;
  const rawTool = raw?.ToolName ?? raw?.toolName ?? raw?.tool
    ?? meta?.toolName ?? meta?.tool ?? mcpMeta?.toolName ?? mcpMeta?.tool;
  if (server === ANTIGRAVITY_AGENT && typeof rawTool === 'string' && rawTool.trim()) {
    return rawTool.trim();
  }
  const titleMcpMatch = /\bmcp_eterx_([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)/i.exec(title)
    ?? /^(?:Run(?:ning)?|Call(?:ing)?|MCP Tool(?::|\s)+)\s*eterx[/:]([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)/i.exec(title);
  if (titleMcpMatch?.[1]) {
    return titleMcpMatch[1];
  }
  if (/^MCP Tool\b/i.test(title) && !server) {
    const directTitleMatch = /^MCP Tool(?::|\s)+([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)/i.exec(title)?.[1];
    if (directTitleMatch && (tools.has(directTitleMatch) || directTitleMatch === 'tool_search' || directTitleMatch === 'tool_call')) {
      return directTitleMatch;
    }
  }
  const callId = typeof call?.toolCallId === 'string' ? call.toolCallId.trim() : '';
  const callIdCandidate = /^(?:call_)?mcp_eterx_([a-zA-Z0-9_]+)/i.exec(callId)?.[1];
  if (callIdCandidate && (tools.has(callIdCandidate) || callIdCandidate === 'tool_search' || callIdCandidate === 'tool_call')) {
    return callIdCandidate;
  }
  return undefined;
}

function extractAntigravityRequestedPath(call: any): unknown {
  const raw = call?.rawInput;
  const nested = raw?.Arguments && typeof raw.Arguments === 'object' ? raw.Arguments
    : raw?.arguments && typeof raw.arguments === 'object' ? raw.arguments
      : undefined;
  const pickPath = (source: any) => source?.absolute_path
    ?? source?.AbsolutePath
    ?? source?.target_file
    ?? source?.TargetFile
    ?? source?.file_path
    ?? source?.filePath
    ?? source?.FilePath
    ?? source?.directory_path
    ?? source?.DirectoryPath
    ?? source?.directoryPath
    ?? source?.search_directory
    ?? source?.SearchDirectory
    ?? source?.search_path
    ?? source?.SearchPath
    ?? source?.path
    ?? source?.uri
    ?? source?.file;
  return call?.locations?.[0]?.path
    ?? call?.locations?.[0]?.uri
    ?? pickPath(raw)
    ?? pickPath(nested);
}

export function isAntigravityPermissionRejected(params: any, decision: any): boolean {
  if (decision?.outcome?.outcome === 'cancelled') return true;
  if (decision?.outcome?.outcome !== 'selected' || !Array.isArray(params?.options)) return false;
  const chosen = params.options.find((entry: any) => entry?.optionId === decision.outcome.optionId);
  return typeof chosen?.kind === 'string' && chosen.kind.startsWith('reject');
}

function normalizeReadKey(targetPath: string, cwd?: string | null): string {
  let cleanPath = targetPath.trim();
  if (/^file:\/\//i.test(cleanPath)) {
    try { cleanPath = fileURLToPath(cleanPath); } catch { /* Keep raw value if malformed. */ }
  }
  const resolved = path.isAbsolute(cleanPath) ? path.resolve(cleanPath)
    : cwd ? path.resolve(cwd, cleanPath) : path.resolve(cleanPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function evaluateAntigravityPromptContinuation(input: {
  stopReason: unknown;
  hasPendingInput: boolean;
  promptTextAdded: boolean;
  toolActivityChangedSinceLastText: boolean;
  progressed: boolean;
  hadRejection: boolean;
  hadFailedTool: boolean;
  continuedWithoutProgress: boolean;
  canRecoverRejection?: boolean;
}): { action: 'break' | 'continue'; nextContinuedWithoutProgress: boolean } {
  const reachedLimit = input.stopReason === 'max_turn_requests' || input.stopReason === 'max_tokens';
  if (!reachedLimit && input.stopReason !== 'end_turn') {
    throw new AntigravityTurnFailure('Antigravity stopped before completing the response.');
  }
  if (input.hasPendingInput) {
    return { action: 'break', nextContinuedWithoutProgress: input.continuedWithoutProgress };
  }
  if (!reachedLimit && !input.toolActivityChangedSinceLastText && input.promptTextAdded) {
    return { action: 'break', nextContinuedWithoutProgress: input.continuedWithoutProgress };
  }
  // Never fire a synthetic continuation immediately after a permission denial or
  // failed tool call when no productive work completed during the prompt, unless
  // an initial disallowed built-in call can be redirected once to EterX MCP tools.
  if (!reachedLimit && !input.progressed && (input.hadRejection || input.hadFailedTool)) {
    if (input.promptTextAdded) {
      return { action: 'break', nextContinuedWithoutProgress: input.continuedWithoutProgress };
    }
    if (input.hadRejection && input.canRecoverRejection && !input.continuedWithoutProgress) {
      return { action: 'continue', nextContinuedWithoutProgress: true };
    }
    throw new AntigravityTurnFailure(
      input.hadRejection
        ? 'Antigravity stopped because a requested tool permission was denied.'
        : 'Antigravity stopped after a tool execution failure.',
    );
  }
  if (!input.progressed && input.continuedWithoutProgress) {
    throw new AntigravityTurnFailure('Antigravity stopped before completing the response.');
  }
  return { action: 'continue', nextContinuedWithoutProgress: !input.progressed };
}

export function antigravityPermission(
  params: any,
  schemaDirectory: string,
  tools: ReadonlyMap<string, NativeMcpTool>,
  signal: AbortSignal,
  scope?: AntigravityPermissionScope,
) {
  if (signal.aborted) return CANCELLED;
  const call = params?.toolCall;
  const raw = call?.rawInput;
  const title = typeof call?.title === 'string' ? call.title.trim() : '';
  const name = resolveAntigravityMcpToolName(call, tools);
  const requestedPath = extractAntigravityRequestedPath(call);
  const isReadTitle = /^(?:(?:Run(?:ning)?|View(?:ing)?|Read(?:ing)?)\s+)?(?:client_view_file(?:_outline)?|client_view_code_item|view_file(?:_outline)?|view_code_item|read_file)\b/i.test(title);
  const isSearchTitle = /^(?:(?:Run(?:ning)?|Search(?:ing)?|List(?:ing)?|Find(?:ing)?)\s+)?(?:client_(?:list_dir|find_by_name|grep_search)|list_dir|find_by_name|grep_search)\b/i.test(title);
  const isReadRequest = !name && (isReadTitle || call?.kind === 'read');
  const isSearchRequest = !name && (isSearchTitle || call?.kind === 'search');
  const workspaceReadEnabled = tools.size === 0
    || tools.has('workspace_run_command')
    || tools.has('workspace_edit_file')
    || tools.has('workspace_workbench');
  const effectiveSearchPath = requestedPath === undefined && isSearchRequest && workspaceReadEnabled && scope?.cwd && scope.allowedRoots?.length
    ? scope.cwd
    : requestedPath;
  const allowedRead = (isReadRequest || isSearchRequest) && canReadAntigravityClientFile({
    cwd: workspaceReadEnabled ? scope?.cwd : undefined,
    allowedRoots: workspaceReadEnabled ? (scope?.allowedRoots ?? []) : [],
    allowedFiles: scope?.allowedFiles,
    schemaDirectory,
    requestPath: isSearchRequest ? effectiveSearchPath : requestedPath,
    tools,
  });
  // The MCP server enforces live EterX controls for every invocation.
  let allowedMcpTool = typeof name === 'string' && (tools.has(name) || ((name === 'tool_search' || name === 'tool_call') && tools.size > 0));
  if (allowedMcpTool && scope?.planMode && typeof name === 'string' && name !== 'tool_search') {
    const { targetName, targetArgs } = unwrapMcpTarget(name, raw);
    if (targetName === 'tool_call' || targetName === 'tool_search' || !tools.has(targetName) || !allowsPlanningTool(targetName, targetArgs)) {
      allowedMcpTool = false;
    }
  }
  const allowed = allowedRead || allowedMcpTool;
  const kind = allowed ? 'allow_once' : 'reject_once';
  const fallbackPrefix = allowed ? 'allow' : 'reject';
  const option = Array.isArray(params?.options) && (
    params.options.find((entry: any) => entry?.kind === kind && typeof entry.optionId === 'string')
    ?? params.options.find((entry: any) => typeof entry?.kind === 'string' && entry.kind.startsWith(fallbackPrefix) && typeof entry.optionId === 'string')
  );
  return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : CANCELLED;
}

function extractSessionUpdateText(update: any): string {
  const content = update?.content;
  if (Array.isArray(content)) {
    return content
      .map(block => (block?.type === 'text' ? block.text : block?.type === 'thinking' ? block.thinking : ''))
      .filter((part): part is string => typeof part === 'string')
      .join('');
  }
  if (content && typeof content === 'object') {
    if (content.type === 'text' && typeof content.text === 'string') return content.text;
    if (content.type === 'thinking' && typeof content.thinking === 'string') return content.thinking;
  }
  return typeof update?.text === 'string' ? update.text : '';
}

export async function runAntigravityTurn(turn: Turn) {
  const controller = new AbortController();
  const signal = turn.signal ? AbortSignal.any([turn.signal, controller.signal]) : controller.signal;
  const context = turn.agent?.context;
  let runtimeWorkspace: Awaited<ReturnType<typeof prepareAntigravityTurnWorkspace>> | undefined;
  try {
    signal.throwIfAborted();
    let selectedWorkspace: string | undefined;
    const extraDirectories: string[] = [];
    if (context) {
      const workspace = getRuntimeWorkspaceRoot(context);
      const selection = context as ProjectContext & {
        workspacePath?: string;
        workspaceRoot?: string;
        scratchRoot?: string;
        paths?: unknown[];
        allowedPaths?: unknown[];
      };
      if (selection.workspacePath || selection.workspaceRoot || selection.paths?.length) {
        if (!(await stat(workspace).catch(() => null))?.isDirectory()) throw new Error(`The selected EterX workspace is unavailable: ${workspace}`);
      } else await mkdir(workspace, { recursive: true, mode: 0o700 });
      if (hasRuntimeWorkspaceContext(context)) selectedWorkspace = workspace;
      const candidateDirectories = [
        ...(Array.isArray(selection.paths) ? selection.paths : []),
        ...(Array.isArray(selection.allowedPaths) ? selection.allowedPaths : []),
        ...(typeof selection.scratchRoot === 'string' && selection.scratchRoot.trim() ? [selection.scratchRoot] : []),
      ];
      const workspaceKey = process.platform === 'win32' ? path.resolve(workspace).toLowerCase() : path.resolve(workspace);
      for (const candidate of candidateDirectories) {
        if (typeof candidate !== 'string' || !candidate.trim()) continue;
        const resolved = path.resolve(candidate);
        if ((process.platform === 'win32' ? resolved.toLowerCase() === workspaceKey : resolved === workspaceKey)) continue;
        const info = await stat(resolved).catch(() => null);
        if (info?.isDirectory() && !extraDirectories.includes(resolved)) extraDirectories.push(resolved);
      }
    }
    const tracker = createAntigravityResponseTracker({
      onText: turn.onText,
      onToolActivity: turn.onToolActivity,
    });
    let promptStarted = false;
    let promptAccepted = false;
    let completedClientReads = 0;
    let rejectedPermissions = 0;
    let rejectedNonMcpPermissions = 0;
    const rejectedToolLabels = new Set<string>();
    let failedToolCalls = 0;
    const planMode = context ? planModeForContext(context) : false;
    const servedClientReadPaths = new Set<string>();
    const completedTools = new Set<string>();
    const pendingTools = new Set<ReturnType<NativeMcpTool['execute']>>();
    const acceptPrompt = () => {
      if (!promptStarted || promptAccepted || signal.aborted) return;
      promptAccepted = true;
      turn.onPromptAccepted?.();
    };
    const hasPendingInput = () => Boolean(context?.askUserInbox?.hasWork || turn.agent?.hasPendingInput?.());
    const definitions = (turn.agent?.tools?.(signal) ?? []).map(tool => {
      const sanitizedSchema = antigravityInputSchema(tool.inputSchema ?? { type: 'object', properties: {} }) as NativeMcpTool['inputSchema'];
      const rawSchema = sanitizedSchema && typeof sanitizedSchema === 'object' ? sanitizedSchema : { type: 'object', properties: {} };
      return {
        ...tool,
        inputSchema: rawSchema,
        async execute(args: unknown) {
          acceptPrompt();
          tracker.beginToolActivity();
          let cleanArgs = args;
          if (cleanArgs && typeof cleanArgs === 'object' && !Array.isArray(cleanArgs)) {
            const record = cleanArgs as Record<string, unknown>;
            const declaredProps = rawSchema?.properties;
            if (Object.hasOwn(record, 'toolSummary') && (!declaredProps || !Object.hasOwn(declaredProps, 'toolSummary'))) {
              const { toolSummary: _ignored, ...rest } = record;
              cleanArgs = rest;
            }
          }
          const pending = tool.execute(cleanArgs);
          pendingTools.add(pending);
          try {
            const result = await pending;
            if (typeof result === 'string' || !result.isError) {
              const key = createHash('sha256').update(tool.name).update('\0').update(JSON.stringify(cleanArgs) ?? '').digest('hex');
              completedTools.add(key);
            } else {
              failedToolCalls++;
            }
            return result;
          } finally {
            tracker.noteToolActivity();
            pendingTools.delete(pending);
          }
        },
      };
    });
    const tools = new Map(definitions.map(tool => [tool.name, tool]));
    runtimeWorkspace = await prepareAntigravityTurnWorkspace(selectedWorkspace);
    const allowedAttachmentFiles = (turn.attachments || [])
      .map(file => (file.path && path.isAbsolute(file.path) ? path.resolve(file.path) : ''))
      .filter(Boolean);
    const allowedRoots = Array.from(new Set([runtimeWorkspace.cwd, ...extraDirectories].map(dir => path.resolve(dir))));
    const permissionScope: AntigravityPermissionScope = {
      cwd: runtimeWorkspace.cwd,
      allowedRoots,
      allowedFiles: allowedAttachmentFiles,
      planMode,
    };
    const bridge = await openNativeMcp(definitions, signal, {
      exposure: 'deferred-proxy',
      maxProxySchemaBytes: 24_000,
      directToolNames: ANTIGRAVITY_CORE_TOOLS,
      autoDirectLimit: 10,
    });
    const guidance = buildAntigravityGuidance({
      tools,
      exposedToolNames: bridge?.toolNames ?? [],
      workspaceCwd: runtimeWorkspace.cwd,
      isolatedWorkspace: runtimeWorkspace.isolated,
      additionalDirectories: extraDirectories,
    });
    const fullInstruction = [turn.instruction, guidance].filter(Boolean).join('\n\n');
    return await withAntigravitySession({
      cwd: runtimeWorkspace.cwd, signal,
      turn: {
        systemPromptAppend: fullInstruction || undefined,
        mcpServers: bridge ? [acpNativeMcp(bridge)] : [],
        additionalDirectories: extraDirectories,
        readToolSchema: async (directory, request) => {
          const result = await readAntigravityClientTextFile({
            cwd: runtimeWorkspace!.cwd,
            allowedRoots,
            allowedFiles: allowedAttachmentFiles,
            schemaDirectory: directory,
            request,
            tools,
          });
          if (result !== undefined && !signal.aborted) {
            if (typeof request.path === 'string' && request.path.trim()) {
              servedClientReadPaths.add(normalizeReadKey(request.path, runtimeWorkspace!.cwd));
            }
            if (promptStarted) {
              acceptPrompt();
              completedClientReads++;
              tracker.beginToolActivity();
            }
          }
          return result;
        },
        onPermission: (params, directory) => {
          const decision = antigravityPermission(params, directory, tools, signal, permissionScope);
          if (promptStarted && !signal.aborted && isAntigravityPermissionRejected(params, decision)) {
            rejectedPermissions++;
            const call = params?.toolCall;
            if (!resolveAntigravityMcpToolName(call, tools)) {
              rejectedNonMcpPermissions++;
            }
            const rawTitle = typeof call?.title === 'string' ? call.title.trim() : '';
            if (rawTitle) rejectedToolLabels.add(rawTitle.slice(0, 80));
            tracker.beginToolActivity();
          }
          return decision;
        },
      },
      onUpdate(update) {
        if (!promptStarted || signal.aborted) return;
        const delta = extractSessionUpdateText(update);
        switch (update.sessionUpdate) {
          case 'agent_message_chunk':
            acceptPrompt();
            tracker.recordText(delta);
            break;
          case 'agent_thought_chunk': acceptPrompt(); if (delta) turn.onThought?.(delta); break;
          case 'tool_call':
            acceptPrompt();
            tracker.beginToolActivity();
            break;
          case 'tool_call_update': {
            acceptPrompt();
            if (update.status === 'failed' || update.status === 'cancelled') {
              const title = typeof update.title === 'string' ? update.title : '';
              const target = extractAntigravityRequestedPath(update);
              const repairedRead = /client_view_file/i.test(title) && typeof target === 'string'
                && servedClientReadPaths.has(normalizeReadKey(target, runtimeWorkspace!.cwd));
              if (!repairedRead) {
                failedToolCalls++;
                tracker.noteToolActivity();
              }
            }
            break;
          }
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
    }, async (client, { accountId, info, session, appended, spawnedAt }) => {
      await setSessionMode(client, session, planMode ? 'plan' : 'default');
      const current = await selectSessionModel(client, session, turn.model);
      await selectSessionThinking(client, current, turn.model, turn.thinking);
      if (bridge) {
        await Promise.allSettled([
          bridge.waitForToolsList(5_000),
          waitForAntigravityMcpReady(accountId, spawnedAt, signal, 1_500),
        ]);
      }
      const history = turn.history?.length ? `Earlier messages for context\n${JSON.stringify(turn.history)}\n\n` : '';
      const runtime = turn.runtimeContext ? `[RUNTIME CONTEXT UPDATE: run-context - REFERENCE DATA]\n${turn.runtimeContext}\n[END RUNTIME CONTEXT UPDATE: run-context]\n\n` : '';
      const promptFallback = !appended && fullInstruction ? `${fullInstruction}\n\n` : '';
      const prompt: Content[] = [{ type: 'text', text: `${promptFallback}${history}${runtime}Current request\n${turn.prompt}` }];
      prompt.push(...await attachmentBlocks(turn.attachments || [], info.agentCapabilities?.promptCapabilities, Boolean(bridge)));
      const { response: usage, usageId } = await meterModelResponse('antigravity', turn.model, async () => {
        const file = antigravityUsageFile(accountId, client.sessionId);
        let nextPrompt = prompt;
        let usage: ReturnType<typeof antigravityMeasuredUsage>;
        let previousStep = -1;
        let continued = false;
        let continuedWithoutProgress = false;
        let retriedHttp404 = false;
        let retriedRejection = false;
        promptStarted = true;

        for (;;) {
          signal.throwIfAborted();
          previousStep = file ? antigravityStepIndex(file) : -1;
          const workBeforePrompt = completedTools.size;
          const readsBeforePrompt = completedClientReads;
          const rejectionsBeforePrompt = rejectedPermissions;
          const nonMcpRejectionsBeforePrompt = rejectedNonMcpPermissions;
          const failuresBeforePrompt = failedToolCalls;
          rejectedToolLabels.clear();
          tracker.beginPrompt();
          const result = await client.prompt(nextPrompt, 15 * 60_000, { onAccepted: acceptPrompt });
          if (result.stopReason === 'cancelled') throw new Error('CANCELLED_BY_USER');
          signal.throwIfAborted();
          if (pendingTools.size) await waitForNative(Promise.allSettled(pendingTools), signal);

          const wireMessage = result.error && typeof result.error === 'object' && 'message' in result.error
            ? result.error.message : result.error;
          const diagnostic = typeof wireMessage === 'string' ? wireMessage : undefined;
          const outcome = file ? readAntigravityTurnOutcome(file, previousStep) : undefined;
          const effectiveDiagnostic = outcome?.errorPayload ?? diagnostic;
          const parsedDiagnostic = effectiveDiagnostic ? parseAntigravityDiagnostic(effectiveDiagnostic) : undefined;
          if (parsedDiagnostic?.http404 && outcome?.reachedModel && !retriedHttp404 && result.stopReason !== 'refusal') {
            retriedHttp404 = true;
            continued = true;
            nextPrompt = [{ type: 'text', text: CONTINUE }];
            continue;
          }
          const failure = antigravityTurnFailure(result.stopReason, effectiveDiagnostic, parsedDiagnostic);
          if (failure || result.error != null) {
            const limitDetails = antigravityLimitFailureDetails(accountId, result.stopReason, effectiveDiagnostic, parsedDiagnostic);
            if (limitDetails) {
              recordAntigravityLimit(accountId, {
                kind: limitDetails.class === 'usage_limit' ? 'plan' : 'request',
                code: limitDetails.code,
                retryAt: limitDetails.resetAt ?? undefined,
                message: failure,
              });
            }
            throw new AntigravityTurnFailure(failure ?? 'Antigravity stopped before completing the response.', limitDetails);
          }
          usage = antigravityMeasuredUsage(result) ?? usage;

          const hadNonMcpRejection = rejectedNonMcpPermissions > nonMcpRejectionsBeforePrompt;
          const canRecoverRejection = !retriedRejection && hadNonMcpRejection && Boolean(bridge && tools.size > 0);
          const decision = evaluateAntigravityPromptContinuation({
            stopReason: result.stopReason,
            hasPendingInput: hasPendingInput(),
            promptTextAdded: tracker.promptTextAdded(),
            toolActivityChangedSinceLastText: tracker.toolActivityChangedSinceLastText(),
            progressed: completedTools.size > workBeforePrompt || completedClientReads > readsBeforePrompt,
            hadRejection: rejectedPermissions > rejectionsBeforePrompt,
            hadFailedTool: failedToolCalls > failuresBeforePrompt,
            continuedWithoutProgress,
            canRecoverRejection,
          });
          continuedWithoutProgress = decision.nextContinuedWithoutProgress;
          if (decision.action === 'break') break;
          continued = true;
          if (rejectedPermissions > rejectionsBeforePrompt && canRecoverRejection) {
            retriedRejection = true;
            const deniedList = [...rejectedToolLabels].join(', ') || 'that client tool';
            const eterxAlternatives = bridge!.toolNames.filter(item => item !== 'tool_call').join(', ');
            nextPrompt = [{
              type: 'text',
              text: `${deniedList} is denied by the EterX host. Retry this step using EterX MCP tools (${eterxAlternatives}) or \`client_view_file\` on files inside ${runtimeWorkspace!.cwd}, and do not call disabled built-in host tools.`,
            }];
            continue;
          }
          nextPrompt = [{ type: 'text', text: CONTINUE }];
        }

        promptStarted = false;
        const usageFile = !usage || continued ? file : undefined;
        if (usageFile && info.agentCapabilities?.sessionCapabilities?.close != null) {
          await client.request('session/close', { sessionId: client.sessionId }, 2_000).catch(() => undefined);
        }
        signal.throwIfAborted();
        const postOutcome = file ? readAntigravityTurnOutcome(file, previousStep) : undefined;
        const failure = antigravityTurnFailure(undefined, postOutcome?.errorPayload, postOutcome);
        if (failure) {
          const limitDetails = antigravityLimitFailureDetails(accountId, undefined, postOutcome?.errorPayload, postOutcome);
          if (limitDetails) {
            recordAntigravityLimit(accountId, {
              kind: limitDetails.class === 'usage_limit' ? 'plan' : 'request',
              code: limitDetails.code,
              retryAt: limitDetails.resetAt ?? undefined,
              message: failure,
            });
          }
          throw new AntigravityTurnFailure(failure, limitDetails);
        }
        return (usageFile ? readAntigravityTurnUsage(usageFile) : undefined) ?? usage;
      }, usage => ({ usage }), signal);
      observeSubscriptionAccountUse('antigravity', accountId);
      recordAntigravityUsage(accountId, turn.model, usage, !turn.auxiliary);
      const finalText = tracker.finalText();
      if (!finalText && !hasPendingInput()) {
        throw new AntigravityTurnFailure('Antigravity completed the turn without a text response.');
      }
      return { text: finalText, usage: usage ? { ...usage, eterxUsageId: usageId } : undefined };
    });
  } finally {
    controller.abort();
    await runtimeWorkspace?.dispose();
  }
}
