import type { DevelopmentLink } from './links';
import type { DevelopmentScope, DevelopmentTarget, DevelopmentView } from './types';

export type DevelopmentLinkRequest = {
  item?: DevelopmentLink;
  request: number;
};

export function advanceDevelopmentLink(
  previous: DevelopmentLinkRequest | undefined,
  item?: DevelopmentLink,
): DevelopmentLinkRequest {
  if (item) {
    return { item, request: (previous?.request ?? 0) + 1 };
  }
  if (previous?.item) {
    return { request: previous.request + 1 };
  }
  return previous ?? { request: 0 };
}

export function clearDevelopmentLinkIfPresent(
  previous: DevelopmentLinkRequest | undefined,
): DevelopmentLinkRequest {
  if (!previous?.item) {
    return previous ?? { request: 0 };
  }
  return { request: previous.request + 1 };
}

export function developmentScopeResetKey(
  chatId: string | null,
  defaultFolder: string | null,
): string {
  return JSON.stringify([chatId ?? '', defaultFolder ?? '']);
}

export function developmentWorkspaceKey(
  scope: DevelopmentScope,
  target: Pick<DevelopmentTarget, 'key' | 'connectionVersion'>,
  chatId: string | null,
  scopeKey = '',
): string {
  return JSON.stringify([
    scopeKey,
    chatId ?? '',
    scope.root,
    scope.remote,
    scope.tracker ?? '',
    scope.project ?? '',
    target.key,
    target.connectionVersion,
  ]);
}

export function shouldClearDevelopmentLinkOnNavigate(
  currentView: string,
  nextView: DevelopmentView,
  currentLink?: DevelopmentLink,
): boolean {
  if (!currentLink) return false;
  return currentView !== nextView;
}
