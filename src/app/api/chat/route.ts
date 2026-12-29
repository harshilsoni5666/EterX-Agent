import { NextRequest, NextResponse } from 'next/server';
import { agentRegistry } from '../../../lib/agent/agent-registry';
import { isDesktopRemoteRequest } from '../../../lib/agent/desktop-runtime-events';
import { loadConversationScope } from '../../../lib/chat-store';
import { telemetryClientContext } from '../../../lib/telemetry/client-context';
import { withTelemetryScope } from '../../../lib/telemetry/runtime';
import { normalizeMainAgentMode, normalizeModelThinkingCapabilities, normalizeThinkingLevelForModel } from '../../../lib/agent/model-routing';
import {
  buildAgentBuilderPinnedContext,
  buildAgentFlowPinnedContext,
  buildCustomAgentPinnedContext,
  getAgentBuilderMode,
  getAgentIdFromBuilderChatId,
  isAgentBuilderChatId,
  loadCustomAgentProfile,
  readAgentFlowProfile,
} from '../../../lib/agent/builder-agent';
import { buildScopedRuntimeSettings } from '../../../lib/agent/runtime-api-keys';
import { hydrateServerRuntimeSettings } from '../../../lib/agent/server-runtime-hydration';
import {
  attachAgentApiSessionCookie,
  cleanContextText,
  cleanString,
  getOrCreateAgentApiSession,
  isSafeAgentId,
  isSafeChatId,
  isSafeRunId,
  jsonError,
  normalizeHistory,
  normalizeMediaAttachments,
  readJsonObject,
  rejectCrossOrigin,
  requireChatOwner,
} from '../agent/_shared';
import { isModelProvider } from '../../../lib/agent/model-selector-store';
import { assertProviderAvailable, ProviderUnavailableError } from '../../../lib/app-presentation/posthog';
import { resolveChatMediaForRequest } from '../../../lib/chat-media-store';
import { formatUnknownError } from '../../../lib/agent/error-format';
import { getCodingMode } from '../../../lib/code/coding-modes';
import { isChatPermissionMode, normalizeChatPermissionMode } from '../../../lib/chat-permissions';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300; // Agent reasoning can take time

// Ensure tools are bootstrapped into the registry
import '../../../lib/agent/tools/index'; 

/**
 * POST /api/chat — SSE stream that delegates to AgentRegistry
 * 
 * BACKWARD COMPATIBLE: The frontend still sends the same request.
 * But now internally it:
 * 1. Starts the agent via AgentRegistry (fire-and-forget)
 * 2. Polls the registry's trace buffer and streams events via SSE
 * 3. If the SSE connection drops, the agent KEEPS RUNNING
 * 4. Frontend can reconnect via /api/agent/poll
 * 
 * This is the bridge between old SSE-based UI and new registry-based backend.
 */
export async function POST(req: NextRequest) {
  const remoteOrigin = isDesktopRemoteRequest(req);
  const desktopAdmissionEpoch = agentRegistry.getDesktopAdmissionEpoch();
  hydrateServerRuntimeSettings();
  let session: ReturnType<typeof getOrCreateAgentApiSession> | null = null;
  try {
    const originError = rejectCrossOrigin(req);
    if (originError) return originError;
    session = getOrCreateAgentApiSession(req);

    const { 
      prompt: rawPrompt, 
      history = [], 
      mediaAttachments = [], 
      userId = 'default_user', 
      projectId = 'default_project', 
      mode = 'think', 
      selectedModel = null,
      strictModelSelection = false,
      thinkingLevel = 'low',
      modelThinkingCapability = null,
      modelWireCapabilities = [],
      pinnedContext = null, 
      userName = 'Developer',
      runLocation = 'local',
      rewindVersion,
      permissionMode,
      customAgentId = null,
      customAgentName = null,
      runId,
    } = await readJsonObject(req);
    const prompt = cleanContextText(rawPrompt).trim();
    const safeMediaAttachments = normalizeMediaAttachments(mediaAttachments);
    const chatId = projectId;

    if (!isSafeChatId(chatId) || (!prompt && safeMediaAttachments.length === 0)) {
      return attachAgentApiSessionCookie(
        jsonError('Valid projectId and either a prompt or attachment are required', 400),
        session,
      );
    }

    const ownerError = requireChatOwner(chatId, session.sessionId);
    if (ownerError) {
      return attachAgentApiSessionCookie(ownerError, session);
    }
    if (permissionMode !== undefined && !isChatPermissionMode(permissionMode)) {
      return attachAgentApiSessionCookie(jsonError('Invalid chat permission mode.', 400), session);
    }

    const safeMode = normalizeMainAgentMode(mode);
    const safeUserId = cleanString(userId, 120) || 'default_user';
    const safeUserName = cleanString(userName, 120) || 'Developer';
    const safePinnedContext = pinnedContext && typeof pinnedContext === 'object' && !Array.isArray(pinnedContext)
      ? pinnedContext
      : {};
    const runtimeSettings = buildScopedRuntimeSettings();
    const requestedModelProvider = selectedModel && typeof selectedModel === 'object'
      ? String((selectedModel as any).provider || '').trim()
      : '';
    if (isModelProvider(requestedModelProvider)) {
      try { await assertProviderAvailable(requestedModelProvider); }
      catch (error) {
        if (error instanceof ProviderUnavailableError) return attachAgentApiSessionCookie(jsonError(error.message, 503), session);
        throw error;
      }
    }
    const requestedModelName = selectedModel && typeof selectedModel === 'object'
      ? String((selectedModel as any).modelId || (selectedModel as any).modelName || '').trim()
      : '';
    const hasValidSelectedModel = isModelProvider(requestedModelProvider) && requestedModelName.length > 0;
    if (!hasValidSelectedModel) {
      return attachAgentApiSessionCookie(
        jsonError('No concrete model is selected. Add a live provider model in Settings, then select it for this chat.', 400),
        session,
      );
    }
    const exactModelName = requestedModelName.slice(0, 200);
    const safeModelWireCapabilities = Array.isArray(modelWireCapabilities)
      ? Array.from(new Set(modelWireCapabilities.map((value: unknown) => String(value || '').trim()).filter(Boolean))).slice(0, 100)
      : [];
    const safeModelThinkingCapability = normalizeModelThinkingCapabilities(modelThinkingCapability);
    const safeThinkingLevel = normalizeThinkingLevelForModel(
      thinkingLevel,
      requestedModelProvider,
      exactModelName,
      safeModelThinkingCapability,
    );
    const isBuilderChat = isAgentBuilderChatId(chatId);
    const builderAgentId = isBuilderChat ? getAgentIdFromBuilderChatId(chatId) : '';
    const selectedRuntimeId = typeof customAgentId === 'string' ? customAgentId.trim() : '';
    const codingMode = !isBuilderChat && getCodingMode(selectedRuntimeId || safePinnedContext.agentProfile);
    const isCustomAgentRun = !isBuilderChat && !codingMode && selectedRuntimeId.length > 0;
    let effectivePinnedContext: Record<string, any> = {
      ...(isBuilderChat ? buildAgentBuilderPinnedContext(chatId, safePinnedContext) : safePinnedContext),
      thinkingLevel: safeThinkingLevel,
      ...(exactModelName ? {
        selectedModelName: exactModelName,
        selectedModelProvider: requestedModelProvider,
        // An exact selector entry is authoritative even if an older client
        // omitted the strict flag. Never silently replace the user's model.
        strictModelSelection: strictModelSelection === true || hasValidSelectedModel,
      } : {}),
      ...(safeModelThinkingCapability ? { modelThinkingCapability: safeModelThinkingCapability } : {}),
      ...(safeModelWireCapabilities.length > 0 ? { modelWireCapabilities: safeModelWireCapabilities } : {}),
      agentSessionId: session.sessionId,
      permissionMode: normalizeChatPermissionMode(permissionMode),
      runLocation: typeof runLocation === 'string' ? runLocation : 'local',
    };
    if (codingMode) {
      effectivePinnedContext.agentRuntime = 'main_coding_agent';
      effectivePinnedContext.agentProfile = codingMode.profile;
      effectivePinnedContext.agentId = codingMode.id;
      effectivePinnedContext.agentName = codingMode.label;
      delete effectivePinnedContext.customAgentId;
      delete effectivePinnedContext.customAgentName;
      delete effectivePinnedContext._customAgentProfile;
    }
    // Apply custom agent context — this makes the orchestrator load the profile
    // and Agent.ts inject the custom agent's identity into the system prompt.
    if (isCustomAgentRun) {
      if (!isSafeAgentId(selectedRuntimeId)) {
        return attachAgentApiSessionCookie(jsonError('The selected agent or flow ID is invalid.', 400), session);
      }

      const flow = await readAgentFlowProfile(selectedRuntimeId);
      if (flow.status === 'ready' && flow.steps.length > 0) {
        effectivePinnedContext = buildAgentFlowPinnedContext(flow.flowId, flow.name, effectivePinnedContext);
      } else {
        const profile = await loadCustomAgentProfile(selectedRuntimeId);
        if (!profile) {
          return attachAgentApiSessionCookie(
            jsonError('This custom agent is not ready yet. Open it in Agent Builder and finish setup first.', 409),
            session,
          );
        }
        effectivePinnedContext = buildCustomAgentPinnedContext(
          profile.agentId,
          profile.name || (typeof customAgentName === 'string' ? customAgentName : profile.agentId),
          effectivePinnedContext,
        );
      }
    }
    if (runId !== undefined && !isSafeRunId(runId)) {
      return attachAgentApiSessionCookie(jsonError('runId must be a valid identifier when provided', 400), session);
    }
    // Register the originals only after all validation passes so rejected
    // requests never write orphan attachments to disk.
    const chatMediaAttachments = await resolveChatMediaForRequest(
      chatId,
      prompt,
      safeMediaAttachments,
    );
    const promptWithAttachmentFallback = prompt || 'Please review the attached file or media and help me with it.';
    // The builder identity is already carried by the pinned runtime context.
    // Keep the user turn itself human-readable so the registry cannot echo an
    // internal routing envelope back into the visible chat transcript.
    const effectivePrompt = promptWithAttachmentFallback;
    const effectiveMode = isBuilderChat ? getAgentBuilderMode(safeMode) : safeMode;

    // A stopped run may still be unwinding tools and releasing its key. Wait for
    // that run-scoped cleanup so its successor cannot be affected by stale finalizers.
    await agentRegistry.waitForStoppedRunToSettle(chatId, 2000);
    if (rewindVersion !== undefined) {
      try { await loadConversationScope(chatId, rewindVersion); }
      catch { return attachAgentApiSessionCookie(jsonError('Reload the chat before sending. Its history has changed.', 409), session); }
    }

    // Start the agent via the registry (fire-and-forget, non-blocking)
    const startResult = withTelemetryScope({}, () => agentRegistry.startAgent(
      chatId,
      effectivePrompt,
      normalizeHistory(history),
      effectiveMode,
      safeUserId,
      effectivePinnedContext,
      chatMediaAttachments,
      safeUserName,
      runtimeSettings.preferredGeminiApiKey,
      runtimeSettings,
      runId,
      desktopAdmissionEpoch,
    ), telemetryClientContext(req));

    if (startResult.status === 'no_keys') {
      return attachAgentApiSessionCookie(jsonError('All API keys are in use. Try again shortly.', 503, startResult), session);
    }
    if (startResult.status === 'already_running') {
      return attachAgentApiSessionCookie(jsonError(startResult.message, 409, startResult), session);
    }
    if (startResult.status === 'cancelled') {
      return attachAgentApiSessionCookie(jsonError(startResult.message, 409, startResult), session);
    }

    // The desktop UI has a reconnectable, run-aware poller and does not consume
    // SSE trace payloads. Let it release this request immediately instead of
    // allocating another 100ms interval and long-lived connection per chat.
    // SSE remains the default for backward-compatible API clients.
    if (/\brespond-async\b/i.test(req.headers.get('prefer') || '')) {
      return attachAgentApiSessionCookie(
        NextResponse.json(startResult, {
          status: 202,
          headers: { 'Preference-Applied': 'respond-async' },
        }),
        session,
      );
    }

    // Stream the admitted run only. A queued successor gets its own cursor.
    const encoder = new TextEncoder();
    const lifetime = new AbortController();
    let lastIndex = -1;
    let batch: ReturnType<typeof agentRegistry.getTraces> | undefined;
    let traceIndex = 0;
    let version = 0;
    const heartbeat = remoteOrigin ? encoder.encode(': keep-alive\n\n') : null;
    let lastWriteAt = Date.now();
    let finish: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        finish = () => {
          if (lifetime.signal.aborted) return;
          req.signal.removeEventListener('abort', finish);
          lifetime.abort();
          batch = undefined;
          try { controller.close(); } catch { /* Already cancelled by the reader. */ }
        };
        if (req.signal.aborted) finish();
        else req.signal.addEventListener('abort', finish, { once: true });
      },
      async pull(controller) {
        const send = (event: unknown) => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          if (heartbeat) lastWriteAt = Date.now();
        };
        try {
          while (!lifetime.signal.aborted) {
            if (!batch) {
              version = agentRegistry.getTraceChangeVersion(chatId);
              batch = agentRegistry.getTraces(chatId, lastIndex, startResult.runId);
              traceIndex = 0;
            }
            while (traceIndex < batch.traces.length) {
              send({ type: 'trace', data: batch.traces[traceIndex++] });
              // Resume this batch on demand if the client is slow.
              if ((controller.desiredSize ?? 0) <= 0) return;
            }
            const result = batch;
            batch = undefined;
            if (result.maxIndex >= 0) lastIndex = result.maxIndex;
            if (result.status === 'running') {
              // Keep a quiet model turn or an approval wait connected through
              // the remote tunnel. SSE comments do not advance the trace cursor.
              if (heartbeat && Date.now() - lastWriteAt >= 15_000) {
                controller.enqueue(heartbeat.slice());
                lastWriteAt = Date.now();
                if ((controller.desiredSize ?? 0) <= 0) return;
              }
              await agentRegistry.waitForTraceChange(
                chatId, lastIndex, 7000, lifetime.signal, startResult.runId,
                result.status, result.successorRunId, version,
              );
              continue;
            }
            if (result.status === 'completed') {
              send({ type: 'done', data: {
                success: true, finalAnswer: result.finalAnswer, taskId: chatId,
                executionTimeMs: result.completedAt ? result.completedAt - (result.startedAt || 0) : 0,
                artifactsGenerated: [],
              } });
            } else if (result.status === 'failed') {
              const errorText = result.error || 'Agent failed';
              send({ type: 'error', error: errorText, data: errorText });
            } else if (result.status === 'stopped') {
              send({ type: 'done', data: {
                success: false, finalAnswer: result.finalAnswer || 'Stopped by user.',
                status: 'stopped', taskId: chatId, executionTimeMs: 0, artifactsGenerated: [],
              } });
            }
            finish();
            return;
          }
        } catch {
          // Disconnecting this response must leave the registry run intact.
          finish();
        }
      },
      cancel() { finish(); },
    }, { highWaterMark: 256 * 1024, size: chunk => chunk.byteLength });

    return attachAgentApiSessionCookie(new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'Content-Encoding': 'identity',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no', // Disable nginx/proxy buffering
      },
    }), session);
  } catch (error: any) {
    console.error('API Error:', error);
    const response = NextResponse.json(
      { error: 'Internal Agent Error', details: formatUnknownError(error, 'Agent request failed') },
      { status: 500 }
    );
    return session ? attachAgentApiSessionCookie(response, session) : response;
  }
}
