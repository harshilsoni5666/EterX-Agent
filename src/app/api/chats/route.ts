import { NextRequest, NextResponse } from 'next/server';
import { commitChatChanges, copyStoredChat, forkStoredChat, prepareStoredChat, loadChatDetail, openChatHistory, sliceChatTraceWindow } from '../../../lib/chat-store';
import { chatJsonBlocks, readChatBody } from '../../../lib/chat-json';
import { isDesktopRemoteRequest, notifyDesktopWork } from '../../../lib/agent/desktop-runtime-events';
import { attachAgentApiSessionCookie, getOrCreateAgentApiSession, isSafeChatId, rejectCrossOrigin, requireChatOwner } from '../agent/_shared';
import { telemetryClientContext } from '../../../lib/telemetry/client-context';
import { observeLocalInstallation, withTelemetryScope } from '../../../lib/telemetry/runtime';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const noStoreHeaders = { 'Cache-Control': 'no-cache, no-store, must-revalidate' };

// Phones do not share the desktop's BroadcastChannel. Only send the
// committed revision so the desktop can request its normal history delta.
function publishRemoteRevision(req: NextRequest, revision: unknown) {
  if (typeof revision === 'number' && Number.isFinite(revision) && revision > 0 && isDesktopRemoteRequest(req)) {
    notifyDesktopWork('chats', revision);
  }
}

// Retain the existing JSON API. NextResponse.json would stringify the entire
// result before writing a byte, even when the database was read row by row.
function chatResponse(envelope: Record<string, any>, close?: () => void) {
  const encoder = new TextEncoder();
  const blocks = chatJsonBlocks(envelope);
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    try { blocks.return(undefined); } finally { close?.(); }
  };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      try {
        const next = blocks.next();
        if (next.done) {
          finish();
          controller.close();
        } else controller.enqueue(encoder.encode(next.value));
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    cancel: finish,
  });
  return new NextResponse(stream, { headers: { ...noStoreHeaders, 'Content-Type': 'application/json; charset=utf-8' } });
}

export async function POST(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  try {
    const body = await readChatBody(req.body).catch(() => null);
    if (body?.action === 'rewind-preview' || body?.action === 'rewind') {
      if (!isSafeChatId(body.id) || typeof body.messageKey !== 'string' || !body.messageKey ||
          !Number.isSafeInteger(body.rewindVersion) || (body.action === 'rewind' &&
            (typeof body.restoreFiles !== 'boolean' || typeof body.token !== 'string' || !/^[a-f0-9]{64}$/.test(body.token)))) {
        return NextResponse.json({ error: 'Select a saved user message to rewind.' }, { status: 400 });
      }
      const session = getOrCreateAgentApiSession(req);
      const denied = requireChatOwner(body.id, session.sessionId);
      if (denied) return attachAgentApiSessionCookie(denied, session);
      try {
        const { rewindChat } = await import('./rewind');
        const result = await rewindChat(body);
        if ('savedAt' in result) publishRemoteRevision(req, result.savedAt);
        return attachAgentApiSessionCookie(chatResponse(result), session);
      } catch (error: any) {
        const message = error?.code ? 'Could not access the saved chat or files. Reopen the chat and try again.'
          : error?.message || 'Could not rewind this conversation.';
        return attachAgentApiSessionCookie(NextResponse.json({ error: message }, { status: 409, headers: noStoreHeaders }), session);
      }
    }
    if (body?.action === 'fork') {
      const mode = body.mode;
      const targetKey = typeof body.targetKey === 'string' ? body.targetKey.trim() : '';
      if (
        !isSafeChatId(body.id) ||
        (mode !== 'through-answer' && mode !== 'before-message') ||
        !targetKey
      ) {
        return NextResponse.json({ error: 'Select a valid turn to fork.' }, { status: 400, headers: noStoreHeaders });
      }
      if (body.chat !== undefined && (!body.chat || body.chat.id !== body.id || !Array.isArray(body.chat.traceLogs))) {
        return NextResponse.json({ error: 'The conversation snapshot does not match the selected chat.' }, { status: 400, headers: noStoreHeaders });
      }
      if (body.requestId !== undefined && (typeof body.requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.requestId))) {
        return NextResponse.json({ error: 'Invalid fork request.' }, { status: 400, headers: noStoreHeaders });
      }
      const session = getOrCreateAgentApiSession(req);
      const denied = requireChatOwner(body.id, session.sessionId);
      if (denied) return attachAgentApiSessionCookie(denied, session);
      try {
        const result = await withTelemetryScope(
          {},
          () => forkStoredChat(body.id, { mode, key: targetKey }, body.chat, body.requestId),
          telemetryClientContext(req),
        );
        publishRemoteRevision(req, result.savedAt);
        return attachAgentApiSessionCookie(chatResponse(result), session);
      } catch (error: any) {
        return attachAgentApiSessionCookie(
          NextResponse.json({ error: error?.message || 'Unable to fork this conversation.' }, { status: 409, headers: noStoreHeaders }),
          session,
        );
      }
    }
    if (!body || !['copy', 'prepare'].includes(body.action) || typeof body.id !== 'string' || !body.id.trim()) {
      return NextResponse.json({ error: 'A chat ID and supported action are required.' }, { status: 400, headers: noStoreHeaders });
    }
    if (body.chat !== undefined && (!body.chat || body.chat.id !== body.id || !Array.isArray(body.chat.traceLogs))) {
      return NextResponse.json({ error: 'The conversation snapshot does not match the selected chat.' }, { status: 400, headers: noStoreHeaders });
    }
    if (body.requestId !== undefined && (typeof body.requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.requestId))) {
      return NextResponse.json({ error: 'Invalid copy request.' }, { status: 400, headers: noStoreHeaders });
    }
    const result = await withTelemetryScope({}, () => body.action === 'copy'
      ? copyStoredChat(body.id, body.chat, body.requestId)
      : prepareStoredChat(body.id, body.chat), telemetryClientContext(req));
    publishRemoteRevision(req, result.savedAt);
    return chatResponse(result);
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || 'Unable to save this conversation.' }, { status: 500, headers: noStoreHeaders });
  }
}

export async function GET(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  try {
    const chatId = req.nextUrl.searchParams.get('id')?.trim();
    if (chatId) {
      const { chat, recovered } = await loadChatDetail(chatId);
      if (!chat) return NextResponse.json({ chat: null }, { headers: noStoreHeaders });
      const limitParam = req.nextUrl.searchParams.get('limit');
      const beforeParam = req.nextUrl.searchParams.get('before');
      const compactParam = req.nextUrl.searchParams.get('compact') === '1';
      if (limitParam !== null || beforeParam !== null || compactParam) {
        const windowed = sliceChatTraceWindow(chat, {
          limit: limitParam !== null ? Number(limitParam) : undefined,
          before: beforeParam !== null ? Number(beforeParam) : undefined,
          compact: compactParam,
        });
        return chatResponse({ ...windowed, recovered });
      }
      return chatResponse({ chat, recovered });
    }
    const knownRevision = req.nextUrl.searchParams.get('knownRevision');
    const revision = Number(knownRevision);
    const wantsDelta = req.nextUrl.searchParams.get('delta') === '1' && Number.isFinite(revision) && revision > 0;
    const summary = req.nextUrl.searchParams.get('summary') === '1';
    const sidebar = summary && req.nextUrl.searchParams.get('sidebar') === '1';
    const context = telemetryClientContext(req);
    const history = await openChatHistory(Number.isFinite(revision) && revision > 0 ? revision : undefined, {
      summary, sidebar, delta: wantsDelta,
    });
    if (history.unchanged) {
      history.close();
      return new NextResponse(null, { status: 204, headers: noStoreHeaders });
    }
    function* conversations() {
      const observe = context.clientType === 'desktop' && !history.metadata.chatIds;
      const workspaces = new Set<string>();
      let threadCount = 0;
      for (const chat of history.chats) {
        threadCount++;
        if (observe && typeof chat.workspacePath === 'string' && chat.workspacePath.trim()) {
          const root = chat.workspacePath.trim().replace(/[\\/]+$/, '');
          workspaces.add(process.platform === 'win32' ? root.toLowerCase() : root);
        }
        yield chat;
      }
      if (observe) withTelemetryScope({}, () => observeLocalInstallation({
        threadCount, projectCount: workspaces.size,
      }), context);
    }
    return chatResponse({ ...history.metadata, chats: conversations() }, history.close);
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || 'Unable to load chats' }, { status: 500, headers: noStoreHeaders });
  }
}

export async function PUT(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  try {
    const body = await readChatBody(req.body).catch(() => null);
    if (!body || !Array.isArray(body.chats)) {
      return NextResponse.json({ error: 'chats must be an array' }, { status: 400, headers: noStoreHeaders });
    }
    const savedAt = Number(body.savedAt);
    if (!Number.isFinite(savedAt) || savedAt <= 0) {
      return NextResponse.json({ error: 'savedAt must be a positive number' }, { status: 400, headers: noStoreHeaders });
    }
    if (body.partial === true && (
      !Array.isArray(body.chatIds)
      || (body.deletedChatIds !== undefined && !Array.isArray(body.deletedChatIds))
    )) {
      return NextResponse.json({ error: 'Partial updates require chatIds and an optional deletedChatIds array' }, { status: 400, headers: noStoreHeaders });
    }
    const baseRevision = body.baseRevision;
    if (baseRevision !== undefined && (!Number.isFinite(baseRevision) || baseRevision < 0 || body.partial !== true)) {
      return NextResponse.json({ error: 'baseRevision must be a non-negative number on a partial update' }, { status: 400, headers: noStoreHeaders });
    }
    const mutationId = typeof body.mutationId === 'string' ? body.mutationId.trim().slice(0, 200) : '';
    const receipt = await withTelemetryScope({}, () => commitChatChanges({
      chats: body.chats, savedAt, mutationId, requestBytes: Number(req.headers.get('content-length')),
      ...(body.partial === true ? { chatIds: body.chatIds, deletedChatIds: body.deletedChatIds, baseRevision } : {}),
    }), telemetryClientContext(req));
    if (receipt.applied) publishRemoteRevision(req, receipt.savedAt);
    return NextResponse.json({ ok: true, ...receipt }, { headers: noStoreHeaders });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || 'Unable to save chats' }, { status: 500, headers: noStoreHeaders });
  }
}
