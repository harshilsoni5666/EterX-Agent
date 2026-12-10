import type { NextRequest } from 'next/server';
import { AGENT_SESSION_COOKIE, isSafeAgentSessionId } from '../../../lib/agent-api-session-cookie';
import { PreviewOwnershipError, PreviewUnavailableError } from '../../../lib/preview/contracts';
import { getPreviewManager } from '../../../lib/preview/manager';
import { getServerBrowserService } from '../../../lib/preview/server-browser';
import { isSafeChatId, jsonError, rejectCrossOrigin, requireChatOwner } from '../agent/_shared';

export function previewRequestOwner(req: NextRequest) {
  const rejected = rejectCrossOrigin(req);
  if (rejected) return { error: rejected };
  const fetchSite = req.headers.get('sec-fetch-site');
  if (fetchSite === 'cross-site' || (fetchSite === 'same-site' && !req.headers.has('origin'))) {
    return { error: jsonError('Open the preview from EterX.', 403) };
  }
  const owner = req.cookies.get(AGENT_SESSION_COOKIE)?.value;
  if (!isSafeAgentSessionId(owner)) return { error: jsonError('Open the preview from EterX.', 401) };
  return { owner };
}

export function previewChatAccess(owner: string, chatId: unknown) {
  return isSafeChatId(chatId) ? requireChatOwner(chatId, owner) : jsonError('A valid chat ID is required.', 400);
}

export function browserSessionFor(owner: string, previewId: string) {
  const session = getPreviewManager().getSession(previewId);
  if (!session) return { error: jsonError('Browser preview tab not found.', 404) };
  const rejected = previewChatAccess(owner, session.chatId);
  return rejected ? { error: rejected } : { session };
}

export function previewApiError(error: unknown) {
  return jsonError(error instanceof Error ? error.message : String(error),
    error instanceof PreviewOwnershipError ? 409 : error instanceof PreviewUnavailableError ? 503 : 400);
}

export async function runPreviewUserCommand<T>(
  previewId: string,
  viewerId: string | undefined,
  operation: (tab: Awaited<ReturnType<ReturnType<typeof getServerBrowserService>['getReadyTab']>>) => Promise<T>,
) {
  const manager = getPreviewManager();
  const tab = await getServerBrowserService().getReadyTab(previewId);
  return tab.runCommand(async () => {
    const current = manager.control.get(previewId);
    if (current.owner === 'agent') throw new PreviewOwnershipError('Take control in the preview to use the browser toolbar.');
    if (current.owner === 'human') manager.control.assertViewer(previewId, viewerId || '');
    return operation(tab);
  });
}
