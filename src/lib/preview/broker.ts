import {
  type BrowserNavigationTarget,
  type PreviewSessionSnapshot,
  PREVIEW_VIEWPORT_PRESETS,
  PreviewUnavailableError,
  resolveNavigationTargetUrl,
} from './contracts';
import { getPreviewManager } from './manager';
import { getServerBrowserService } from './server-browser';
import type { ServerBrowserPage } from './server-browser-page';

export interface PreviewAgentScope {
  chatId: string;
  agentSessionId: string;
}

export function previewAgentScope(context: {
  ownerChatId?: string;
  chatId?: string;
  projectId?: string;
  agentId?: string;
  subAgentId?: string;
  subAgentChatId?: string;
  subAgentTurnId?: string;
  runId?: string;
  turnId?: string;
}): PreviewAgentScope {
  const chatId = context.ownerChatId || context.chatId || context.projectId;
  if (!chatId) throw new PreviewUnavailableError('A chat is required to use the shared browser preview.');
  const instance = context.subAgentId || context.subAgentChatId || context.agentId || 'main';
  const run = context.subAgentTurnId || context.runId || context.turnId || 'current';
  return { chatId, agentSessionId: JSON.stringify([instance, run]) };
}

export class PreviewAutomationBroker {
  private readonly leases = new Map<string, string>();

  private leaseKey({ chatId, agentSessionId }: PreviewAgentScope): string {
    return JSON.stringify([chatId, agentSessionId]);
  }

  async openOrReuseForAgent(opts: PreviewAgentScope & {
    target?: BrowserNavigationTarget;
    previewId?: string;
    reuseExistingTab?: boolean;
    viewportPreset?: keyof typeof PREVIEW_VIEWPORT_PRESETS;
    profileName?: string;
    incognito?: boolean;
    open?: boolean;
    signal?: AbortSignal;
  }): Promise<{ session: PreviewSessionSnapshot; pageWrapper: ServerBrowserPage }> {
    const manager = getPreviewManager();
    const browser = getServerBrowserService();
    const key = this.leaseKey(opts);
    let existing = opts.previewId ? manager.getSession(opts.previewId) : null;
    if (opts.previewId && (!existing || existing.chatId !== opts.chatId || existing.runtime !== 'server')) {
      throw new PreviewUnavailableError('This preview tab is unavailable in the current chat.');
    }
    if (!opts.target && !existing) throw new PreviewUnavailableError('Pass a URL, localhost port or existing previewId.');
    const url = opts.target ? resolveNavigationTargetUrl(opts.target) : undefined;
    if (!existing && opts.reuseExistingTab !== false) {
      const candidate = this.leases.get(key);
      const isMain = opts.agentSessionId.startsWith('["main",');
      const available = manager.listSessions(opts.chatId).filter(session =>
        session.runtime === 'server' && session.openedBy === 'agent' && session.control.owner !== 'human' &&
        (session.control.owner === 'unclaimed' || session.control.agentSessionId === opts.agentSessionId) &&
        (opts.profileName === undefined || session.profileName === opts.profileName) &&
        (opts.incognito === undefined || session.incognito === opts.incognito)
      );
      existing = available.find(session => session.url === url)
        ?? available.find(session => session.id === candidate)
        ?? available.find(session => session.control.agentSessionId === opts.agentSessionId)
        ?? (isMain ? available.find(session => session.agentSessionId?.startsWith('["main",')) : null)
        ?? null;
    }

    const control = existing ? this.claim(existing.id, opts.agentSessionId) : undefined;
    const viewport = opts.viewportPreset
      ? { ...PREVIEW_VIEWPORT_PRESETS[opts.viewportPreset], preset: opts.viewportPreset }
      : undefined;
    const result = await browser.openOrEnsureTab({
      previewId: existing?.id,
      chatId: opts.chatId,
      url,
      viewport,
      profileName: opts.profileName,
      incognito: opts.incognito,
      openedBy: 'agent',
      sourceTool: 'preview_open',
      agentSessionId: opts.agentSessionId,
      reveal: opts.open !== false,
      guard: id => {
        opts.signal?.throwIfAborted();
        manager.control.assertAgentGeneration(id, opts.agentSessionId, control?.generation);
      },
      signal: opts.signal,
    });
    this.leases.set(key, result.session.id);
    if (existing && opts.open !== false) manager.emitReveal(existing.id, 'agent opened preview');
    return result;
  }

  private claim(id: string, agentSessionId: string) {
    const manager = getPreviewManager();
    const previous = manager.control.get(id);
    const control = manager.control.claimForAgent(id, agentSessionId);
    if (control !== previous) {
      // Release, takeover and navigation already invalidate old refs. A snapshot taken
      // on an idle tab must still be actionable when this agent first claims it.
      manager.setControl(id, control);
    }
    return control;
  }

  async resolveAgentTab(opts: PreviewAgentScope & { previewId?: string; requireWritable?: boolean; agentOpenedOnly?: boolean; signal?: AbortSignal }) {
    const manager = getPreviewManager();
    const browser = getServerBrowserService();
    const key = this.leaseKey(opts);
    const id = opts.previewId || this.leases.get(key);
    const session = id ? manager.getSession(id) : null;
    if (!session || session.chatId !== opts.chatId || session.runtime !== 'server') {
      throw new PreviewUnavailableError('No matching preview tab is open in this chat. Call preview_open or use a tab from preview_status.');
    }
    if (opts.agentOpenedOnly && session.openedBy !== 'agent') {
      throw new PreviewUnavailableError('Close tabs you opened for this task.');
    }
    const pageWrapper = await browser.getReadyTab(session.id);
    opts.signal?.throwIfAborted();
    const control = opts.requireWritable === false ? undefined : this.claim(session.id, opts.agentSessionId);
    this.leases.set(key, session.id);
    const takeover = control ? manager.control.signal(session.id) : undefined;
    const signal = takeover && opts.signal ? AbortSignal.any([takeover, opts.signal]) : takeover ?? opts.signal;
    const guard = () => {
      signal?.throwIfAborted();
      if (control) manager.control.assertAgentGeneration(session.id, opts.agentSessionId, control.generation);
    };
    return {
      session,
      pageWrapper,
      guard,
      signal,
      run: <T>(operation: () => Promise<T>) => pageWrapper.runCommand(() => {
        guard();
        return operation();
      }),
    };
  }

  releaseAgentTurn(scope: PreviewAgentScope): void {
    const manager = getPreviewManager();
    this.leases.delete(this.leaseKey(scope));
    for (const session of manager.listSessions(scope.chatId)) {
      const next = manager.control.releaseAgent(session.id, scope.agentSessionId);
      if (!next) continue;
      getServerBrowserService().invalidateReferences(session.id);
      manager.setControl(session.id, next);
    }
  }
}

const state = globalThis as typeof globalThis & { __eterxPreviewBroker?: PreviewAutomationBroker };

export function getPreviewAutomationBroker(): PreviewAutomationBroker {
  return state.__eterxPreviewBroker ??= new PreviewAutomationBroker();
}

export function finishPreviewAgentTurn(context: Parameters<typeof previewAgentScope>[0]): void {
  if (state.__eterxPreviewBroker && (context.ownerChatId || context.chatId || context.projectId)) {
    state.__eterxPreviewBroker.releaseAgentTurn(previewAgentScope(context));
  }
}
