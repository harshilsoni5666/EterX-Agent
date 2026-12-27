import { NextRequest, NextResponse } from 'next/server';
import { attachAgentApiSessionCookie, getOrCreateAgentApiSession, isSafeChatId, rejectCrossOrigin, requireChatOwner } from '../../agent/_shared';
import { deviceCommand } from '../../../../lib/devices/commands';
import { devices } from '../../../../lib/devices/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'no-store, no-transform', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' };
const reply = (error: string, status = 400) => NextResponse.json({ error }, { status, headers });

export async function POST(request: NextRequest) {
  const rejected = rejectCrossOrigin(request);
  if (rejected) return rejected;
  const host = request.headers.get('host') || '';
  const site = request.headers.get('sec-fetch-site');
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host) ||
    (site && site !== 'same-origin') || request.headers.get('x-eterx-device') !== '1' ||
    !request.headers.get('content-type')?.startsWith('application/json')) {
    return reply('Device sessions require a local EterX window.', 403);
  }
  if (Number(request.headers.get('content-length')) > 32_768) return reply('Device request too large.', 413);
  const body = await request.json().catch(() => null);
  if (!isSafeChatId(body?.chatId)) return reply('Invalid chat.');
  const session = getOrCreateAgentApiSession(request);
  const denied = requireChatOwner(body.chatId, session.sessionId);
  if (denied) return denied;
  const respond = (result: NextResponse) => attachAgentApiSessionCookie(result, session);
  try {
    if (body.action === 'transfer') {
      if (!isSafeChatId(body.from) || !body.from.startsWith('terminal-draft-') || body.from === body.chatId) return reply('Invalid draft.');
      const forbidden = requireChatOwner(body.from, session.sessionId);
      if (forbidden) return forbidden;
      devices.transfer(body.from, body.chatId);
      return respond(NextResponse.json({ transferred: true }, { headers }));
    }
    if (body.action === 'release') {
      devices.release(body.chatId);
      return respond(NextResponse.json({ closed: true }, { headers }));
    }
    const parsed = deviceCommand.safeParse(body);
    if (!parsed.success) return respond(reply(parsed.error.issues[0]?.message || 'Invalid device command.'));
    const result = await devices.execute(body.chatId, parsed.data, false, request.signal);
    if (result instanceof ReadableStream || result instanceof Uint8Array) {
      return respond(new NextResponse(result, { headers: {
        ...headers, 'Content-Type': result instanceof Uint8Array ? 'image/png' : 'application/octet-stream',
        'X-Accel-Buffering': 'no',
      } }));
    }
    return respond(NextResponse.json(result, { headers }));
  } catch (error) {
    return respond(reply(error instanceof Error ? error.message : 'Device operation failed.', 409));
  }
}
