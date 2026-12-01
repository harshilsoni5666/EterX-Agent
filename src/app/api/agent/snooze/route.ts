import { NextRequest, NextResponse } from 'next/server';
import { MAX_THREAD_SNOOZE_MS, setThreadRunWakeTime } from '@/lib/agent/thread-snooze';
import {
  attachAgentApiSessionCookie,
  getOrCreateAgentApiSession,
  isSafeChatId,
  isSafeRunId,
  jsonError,
  rejectCrossOrigin,
  requireChatOwner,
} from '../_shared';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const originError = rejectCrossOrigin(req);
  if (originError) return originError;
  const session = getOrCreateAgentApiSession(req);
  const respond = (response: NextResponse) => attachAgentApiSessionCookie(response, session);
  const body = await req.json().catch(() => null);
  if (!isSafeChatId(body?.chatId) || !isSafeRunId(body?.runId)) {
    return respond(jsonError('A valid chat and run are required.', 400));
  }
  const ownerError = requireChatOwner(body.chatId, session.sessionId);
  if (ownerError) return respond(ownerError);

  const now = Date.now();
  const wakeAt = body.wakeAt;
  if (wakeAt !== null && (!Number.isSafeInteger(wakeAt) || wakeAt <= now || wakeAt > now + MAX_THREAD_SNOOZE_MS)) {
    return respond(jsonError('Choose a snooze time within the next eight days.', 400));
  }
  if (!setThreadRunWakeTime(body.chatId, body.runId, wakeAt)) {
    return respond(jsonError('This agent run is no longer available. Check the chat for its latest status.', 409));
  }
  return respond(NextResponse.json({ success: true }));
}
