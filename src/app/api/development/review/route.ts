import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { attachAgentApiSessionCookie, getOrCreateAgentApiSession, isSafeChatId, rejectCrossOrigin, requireChatOwner } from '../../agent/_shared';
import { scopeSchema } from '@/lib/development/protocol';
import { reviewPullRequest } from '@/lib/development/review';
import { DevelopmentError, errorMessage } from '@/lib/development/server';
import { ConnectorApiError } from '@/lib/connectors/runtime';
import { GitError } from '@/lib/git/server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

const reviewRequest = z.object({
  chatId: z.string().refine(isSafeChatId), scope: scopeSchema, id: z.string().regex(/^[1-9]\d{0,15}$/),
  head: z.string().regex(/^[a-f0-9]{40,64}$/i), base: z.string().trim().min(1).max(240),
  targetKey: z.string().min(1).max(2048), modelSelection: z.string().min(1).max(280),
});

const runtimeState = globalThis as typeof globalThis & { __eterxPullReviews?: Set<string> };
const running = runtimeState.__eterxPullReviews ||= new Set<string>();

export async function POST(request: NextRequest) {
  const rejected = rejectCrossOrigin(request);
  if (rejected) return rejected;
  const session = getOrCreateAgentApiSession(request);
  const reply = (data: unknown, status = 200) => attachAgentApiSessionCookie(
    NextResponse.json(data, { status, headers: { 'Cache-Control': 'no-store' } }), session,
  );
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return reply({ error: 'Expected JSON.' }, 415);
  const raw = await request.text();
  if (raw.length > 24_000) return reply({ error: 'This review request is too large.' }, 413);
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return reply({ error: 'Invalid review request.' }, 400); }
  const parsed = reviewRequest.safeParse(value);
  if (!parsed.success) return reply({ error: 'Select a chat model and a valid pull request revision.' }, 400);
  const ownerError = requireChatOwner(parsed.data.chatId, session.sessionId);
  if (ownerError) return attachAgentApiSessionCookie(ownerError, session);
  const key = JSON.stringify([parsed.data.chatId, parsed.data.targetKey, parsed.data.id]);
  if (running.has(key)) return reply({ error: 'A reviewer is already running for this request.' }, 409);
  running.add(key);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(240_000)]);
  try { return reply(await reviewPullRequest(parsed.data, signal)); }
  catch (error) {
    if (signal.aborted) return reply({ error: 'The review stopped before it could finish.' }, 408);
    const status = error instanceof DevelopmentError || error instanceof GitError || error instanceof ConnectorApiError ? error.status : 502;
    return reply({ error: errorMessage(error) }, status);
  } finally { running.delete(key); }
}
