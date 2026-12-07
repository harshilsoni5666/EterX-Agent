import { NextRequest, NextResponse } from 'next/server';
import { copyStoredChat, prepareStoredChat, loadChatById, loadChatHistory, patchChatSnapshot, saveChatSnapshot } from '../../../lib/chat-store';
import { rejectCrossOrigin } from '../agent/_shared';
import { telemetryClientContext } from '../../../lib/telemetry/client-context';
import { observeLocalInstallation, withTelemetryScope } from '../../../lib/telemetry/runtime';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const noStoreHeaders = { 'Cache-Control': 'no-cache, no-store, must-revalidate' };

export async function POST(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  try {
    const body = await req.json().catch(() => null);
    if (!['copy', 'prepare'].includes(body?.action) || typeof body.id !== 'string' || !body.id.trim()) {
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
    return NextResponse.json(result, { headers: noStoreHeaders });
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
      const chat = await loadChatById(chatId, true);
      return NextResponse.json({ chat }, { headers: noStoreHeaders });
    }
    const knownRevision = req.nextUrl.searchParams.get('knownRevision');
    const revision = Number(knownRevision);
    const wantsDelta = req.nextUrl.searchParams.get('delta') === '1' && Number.isFinite(revision) && revision > 0;
    const summary = req.nextUrl.searchParams.get('summary') === '1';
    const { snapshot, update } = await loadChatHistory(wantsDelta ? revision : undefined, { summary });
    if (snapshot.savedAt > 0 && knownRevision === String(snapshot.savedAt)) {
      return new NextResponse(null, { status: 204, headers: noStoreHeaders });
    }
    const context = telemetryClientContext(req);
    if (context.clientType === 'desktop') {
      const workspaces = new Set<string>();
      for (const chat of snapshot.chats as Array<{ workspacePath?: unknown }>) {
        if (typeof chat.workspacePath !== 'string' || !chat.workspacePath.trim()) continue;
        const root = chat.workspacePath.trim().replace(/[\\/]+$/, '');
        workspaces.add(process.platform === 'win32' ? root.toLowerCase() : root);
      }
      withTelemetryScope({}, () => observeLocalInstallation({
        threadCount: snapshot.chats.length, projectCount: workspaces.size,
      }), context);
    }
    return NextResponse.json(update, { headers: noStoreHeaders });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || 'Unable to load chats' }, { status: 500, headers: noStoreHeaders });
  }
}

export async function PUT(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  try {
    const body = await req.json().catch(() => null);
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
    const snapshot = await withTelemetryScope({}, () => body.partial === true && Array.isArray(body.chatIds)
      ? patchChatSnapshot(body.chats, body.chatIds, savedAt, body.deletedChatIds, mutationId, baseRevision)
      : saveChatSnapshot(body.chats, savedAt, mutationId), telemetryClientContext(req));
    return NextResponse.json({ ok: true, applied: snapshot.applied, savedAt: snapshot.savedAt }, { headers: noStoreHeaders });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message || 'Unable to save chats' }, { status: 500, headers: noStoreHeaders });
  }
}
