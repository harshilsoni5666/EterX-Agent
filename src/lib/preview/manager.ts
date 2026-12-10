import { randomUUID } from 'crypto';
import {
  PREVIEW_VIEWPORT_PRESETS,
  PreviewColorScheme,
  PreviewControlState,
  PreviewEvent,
  PreviewPointerState,
  PreviewRuntime,
  PreviewUnavailableError,
  PreviewSessionSnapshot,
  PreviewViewportSetting,
} from './contracts';
import { SessionControlRegistry } from './session-control';

export type PreviewEventListener = (event: PreviewEvent) => void;

export interface CreatePreviewSessionInput {
  id?: string;
  chatId?: string;
  url?: string;
  title?: string;
  runtime?: PreviewRuntime;
  viewport?: Partial<PreviewViewportSetting>;
  zoom?: number;
  colorScheme?: PreviewColorScheme;
  profileName?: string;
  incognito?: boolean;
  openedBy?: 'user' | 'agent';
  sourceTool?: string;
  openerId?: string;
  agentSessionId?: string | null;
  reveal?: boolean;
}

const DEFAULT_VIEWPORT: PreviewViewportSetting = {
  ...PREVIEW_VIEWPORT_PRESETS.desktop,
  preset: 'desktop',
};

/**
 * In-memory preview session registry with ordered events and chat-scoped snapshots.
 */
export class PreviewManager {
  private readonly sessions = new Map<string, PreviewSessionSnapshot>();
  readonly control = new SessionControlRegistry();
  private readonly listeners = new Set<PreviewEventListener>();
  private revision = 0;

  getRevision(): number {
    return this.revision;
  }

  subscribe(listener: PreviewEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: PreviewEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never break other listeners if one subscriber drops
      }
    }
  }

  private nextRevision(): number {
    this.revision += 1;
    return this.revision;
  }

  listSessions(chatId?: string): PreviewSessionSnapshot[] {
    const all = [...this.sessions.values()];
    const filtered = chatId
      ? all.filter((session) => session.chatId === chatId)
      : all;
    return filtered.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);
  }

  getSession(previewId: string): PreviewSessionSnapshot | null {
    return this.sessions.get(previewId) ?? null;
  }

  createOrGetSession(input: CreatePreviewSessionInput): PreviewSessionSnapshot {
    if (input.id) {
      const existing = this.sessions.get(input.id);
      if (existing) return existing;
    }

    if (this.sessions.size >= 32 || this.listSessions(input.chatId || 'default').length >= 12) {
      throw new PreviewUnavailableError('Too many browser tabs are open. Close a preview tab and try again.');
    }
    const id = input.id || randomUUID();
    const owner = input.openedBy === 'agent' && input.agentSessionId ? 'agent' : 'unclaimed';
    const controlState = this.control.init(id, owner, input.agentSessionId ?? null);

    const snapshot: PreviewSessionSnapshot = {
      id,
      chatId: input.chatId || 'default',
      title: input.title || 'New Browser Tab',
      url: input.url || 'about:blank',
      runtime: input.runtime || 'server',
      navStatus: input.url && input.url !== 'about:blank' ? 'loading' : 'idle',
      canGoBack: false,
      canGoForward: false,
      viewport: {
        ...DEFAULT_VIEWPORT,
        ...(input.viewport || {}),
      },
      zoom: typeof input.zoom === 'number' ? input.zoom : 1,
      colorScheme: input.colorScheme || 'system',
      control: controlState,
      profileName: input.profileName || 'default',
      incognito: Boolean(input.incognito),
      recording: false,
      lastUpdatedAt: Date.now(),
      openedBy: input.openedBy || 'user',
      revealed: input.reveal ?? input.openedBy === 'agent',
      sourceTool: input.sourceTool,
      openerId: input.openerId,
      agentSessionId: input.agentSessionId ?? null,
    };

    this.sessions.set(id, snapshot);
    const rev = this.nextRevision();
    this.emit({
      type: 'opened',
      revision: rev,
      session: snapshot,
      reveal: Boolean(snapshot.revealed),
    });
    return snapshot;
  }

  updateSession(
    previewId: string,
    patch: Partial<Omit<PreviewSessionSnapshot, 'id' | 'chatId' | 'control'>>,
    eventType: 'updated' | 'navigated' | 'resized' | 'failed' = 'updated',
  ): PreviewSessionSnapshot | null {
    const existing = this.sessions.get(previewId);
    if (!existing) return null;

    const updated: PreviewSessionSnapshot = {
      ...existing,
      ...patch,
      id: existing.id,
      control: this.control.get(previewId),
      lastUpdatedAt: Date.now(),
    };

    this.sessions.set(previewId, updated);
    const rev = this.nextRevision();

    if (eventType === 'failed') {
      this.emit({
        type: 'failed',
        revision: rev,
        session: updated,
        error: updated.errorMessage || 'Navigation failed',
      });
    } else {
      this.emit({
        type: eventType,
        revision: rev,
        session: updated,
      });
    }

    return updated;
  }

  setControl(previewId: string, controlState: PreviewControlState): PreviewSessionSnapshot | null {
    const existing = this.sessions.get(previewId);
    if (!existing) return null;
    if (existing.control === controlState) return existing;

    const updated: PreviewSessionSnapshot = {
      ...existing,
      control: controlState,
      lastPointer: undefined,
      lastUpdatedAt: Date.now(),
    };
    this.sessions.set(previewId, updated);
    const rev = this.nextRevision();
    this.emit({
      type: 'control',
      revision: rev,
      sessionId: previewId,
      chatId: updated.chatId,
      control: controlState,
    });
    return updated;
  }

  emitPointer(previewId: string, pointer: PreviewPointerState): void {
    const existing = this.sessions.get(previewId);
    if (!existing) return;
    const updated: PreviewSessionSnapshot = {
      ...existing,
      lastPointer: pointer,
      lastUpdatedAt: Date.now(),
    };
    this.sessions.set(previewId, updated);
    const rev = this.nextRevision();
    this.emit({
      type: 'pointer',
      revision: rev,
      sessionId: previewId,
      chatId: existing.chatId,
      pointer,
    });
  }

  emitReveal(previewId: string, reason = 'agent interaction'): void {
    const existing = this.sessions.get(previewId);
    if (!existing) return;
    const session = { ...existing, revealed: true };
    this.sessions.set(previewId, session);
    const rev = this.nextRevision();
    this.emit({
      type: 'reveal',
      revision: rev,
      session,
      reason,
    });
  }

  transferDraft(fromChatId: string, toChatId: string): void {
    const tabs = this.listSessions(fromChatId);
    if (tabs.length + this.listSessions(toChatId).length > 12) {
      throw new PreviewUnavailableError('Close unused browser tabs before moving this workspace.');
    }
    for (const current of tabs) {
      const session = { ...current, chatId: toChatId };
      this.sessions.set(session.id, session);
      this.emit({ type: 'closed', revision: this.nextRevision(), sessionId: session.id, chatId: fromChatId });
      this.emit({ type: 'opened', revision: this.nextRevision(), session, reveal: false });
    }
  }

  closeSession(previewId: string): boolean {
    const existing = this.sessions.get(previewId);
    if (!existing) return false;
    this.sessions.delete(previewId);
    this.control.delete(previewId);
    const rev = this.nextRevision();
    this.emit({
      type: 'closed',
      revision: rev,
      sessionId: previewId,
      chatId: existing.chatId,
    });
    return true;
  }
}

const globalForPreview = globalThis as typeof globalThis & {
  __eterxPreviewManager?: PreviewManager;
};

export function getPreviewManager(): PreviewManager {
  if (!globalForPreview.__eterxPreviewManager) {
    globalForPreview.__eterxPreviewManager = new PreviewManager();
  }
  return globalForPreview.__eterxPreviewManager;
}
