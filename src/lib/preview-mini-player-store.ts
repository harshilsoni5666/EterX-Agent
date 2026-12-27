import { useEffect, useSyncExternalStore } from 'react';
import { useAppVisibility } from './app-visibility';
import type { DiscoveredLocalServer, PreviewEvent, PreviewPointerState, PreviewSessionSnapshot } from './preview/contracts';

export interface PreviewMiniPlayerGeometry { x: number; y: number; width: number; height: number }
type DefaultPreviewRuntime = 'auto' | 'desktop' | 'server';
interface PreviewState {
  chatId: string;
  sessions: PreviewSessionSnapshot[];
  servers: DiscoveredLocalServer[];
  activePreviewId: string | null;
  miniPlayerOpen: boolean;
  miniPlayerGeometry: PreviewMiniPlayerGeometry | null;
  autoShowFloatingPreview: boolean;
  defaultPreviewRuntime: DefaultPreviewRuntime;
  sidePanelOpen: boolean;
  recentPointers: Record<string, PreviewPointerState>;
}

const geometryKey = 'eterx.preview.miniPlayer.geometry.v1';
const floatingKey = 'eterx.preview.autoShowFloatingPreview.v1';
const runtimeKey = 'eterx.preview.defaultRuntime';
const readSetting = (key: string) => {
  try { return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null; }
  catch { return null; }
};
const writeSetting = (key: string, value: string) => {
  try { window.localStorage.setItem(key, value); } catch {}
};

function initialGeometry(): PreviewMiniPlayerGeometry | null {
  try {
    const saved = JSON.parse(readSetting(geometryKey) || 'null');
    if (saved && [saved.x, saved.y, saved.width, saved.height].every(Number.isFinite)) return saved;
  } catch {}
  return null;
}

const empty: PreviewState = {
  chatId: '', sessions: [], servers: [], activePreviewId: null, miniPlayerOpen: false,
  miniPlayerGeometry: null, autoShowFloatingPreview: true, defaultPreviewRuntime: 'auto',
  sidePanelOpen: false, recentPointers: {},
};

class PreviewMiniPlayerStore {
  private state: PreviewState = empty;
  private revision = -1;
  private initialized = false;
  private dismissed = new Set<string>();
  private listeners = new Set<() => void>();

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<PreviewState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  initialize(): void {
    if (this.initialized || typeof window === 'undefined') return;
    this.initialized = true;
    const runtime = readSetting(runtimeKey);
    this.update({
      miniPlayerGeometry: initialGeometry(),
      autoShowFloatingPreview: readSetting(floatingKey) !== 'false',
      defaultPreviewRuntime: runtime === 'desktop' || runtime === 'server' ? runtime : 'auto',
    });
  }

  activateChat(chatId: string, sidePanelOpen: boolean): void {
    this.initialize();
    if (this.state.chatId === chatId) return;
    this.revision = -1;
    this.dismissed.clear();
    this.update({ chatId, sidePanelOpen, sessions: [], servers: [], activePreviewId: null, miniPlayerOpen: false, recentPointers: {} });
  }

  setSidePanelOpen(open: boolean, activeTabId?: string): void {
    if (this.state.sidePanelOpen === open) return;
    const shouldFloat = !open && this.state.autoShowFloatingPreview && activeTabId &&
      !this.dismissed.has(activeTabId) && this.state.sessions.some(session => session.id === activeTabId && session.url !== 'about:blank');
    this.update({
      sidePanelOpen: open,
      ...(shouldFloat ? { activePreviewId: activeTabId, miniPlayerOpen: true } : {}),
    });
  }

  setAutoShowFloatingPreview(value: boolean): void {
    writeSetting(floatingKey, String(value));
    this.update({ autoShowFloatingPreview: value });
  }

  setDefaultPreviewRuntime(value: DefaultPreviewRuntime): void {
    writeSetting(runtimeKey, value);
    this.update({ defaultPreviewRuntime: value });
  }

  setMiniPlayerGeometry(geometry: PreviewMiniPlayerGeometry, persist = false): void {
    if (persist) writeSetting(geometryKey, JSON.stringify(geometry));
    const previous = this.state.miniPlayerGeometry;
    if (previous && geometry.x === previous.x && geometry.y === previous.y &&
      geometry.width === previous.width && geometry.height === previous.height) return;
    this.update({ miniPlayerGeometry: geometry });
  }

  openMiniPlayer(id: string): void {
    if (!this.state.sessions.some(session => session.id === id)) return;
    this.dismissed.delete(id);
    this.update({ activePreviewId: id, miniPlayerOpen: true });
  }

  closeMiniPlayer(dismiss = true): void {
    if (dismiss && this.state.activePreviewId) this.dismissed.add(this.state.activePreviewId);
    this.update({ miniPlayerOpen: false });
  }

  setServers(chatId: string, servers: DiscoveredLocalServer[]): void {
    if (this.state.chatId === chatId) this.update({ servers });
  }

  upsertSession(session: PreviewSessionSnapshot): void {
    if (session.chatId !== this.state.chatId) return;
    const current = this.state.sessions.find(item => item.id === session.id);
    if (current && current.lastUpdatedAt > session.lastUpdatedAt) return;
    const sessions = current
      ? this.state.sessions.map(item => item.id === session.id ? session : item)
      : [session, ...this.state.sessions];
    this.update({ sessions });
  }

  applyPreviewEvent(event: PreviewEvent): void {
    const { chatId, sessions, activePreviewId, recentPointers } = this.state;
    if (event.type === 'snapshot') {
      this.revision = event.revision;
      const matching = event.sessions.filter(session => session.chatId === chatId);
      const current = matching.find(session => session.id === activePreviewId);
      this.update({
        sessions: matching, activePreviewId: current?.id ?? null, recentPointers: {},
        miniPlayerOpen: Boolean(current && this.state.miniPlayerOpen),
      });
      return;
    }
    if (event.revision <= this.revision || ('session' in event ? event.session.chatId : event.chatId) !== chatId) return;
    this.revision = event.revision;
    if (event.type === 'closed') {
      this.dismissed.delete(event.sessionId);
      const pointers = { ...recentPointers };
      delete pointers[event.sessionId];
      this.update({
        sessions: sessions.filter(session => session.id !== event.sessionId),
        ...(event.sessionId === activePreviewId ? { activePreviewId: null, miniPlayerOpen: false } : {}),
        recentPointers: pointers,
      });
    } else if (event.type === 'pointer') {
      this.update({ recentPointers: { ...recentPointers, [event.sessionId]: event.pointer } });
    } else if (event.type === 'control') {
      const pointers = { ...recentPointers };
      delete pointers[event.sessionId];
      this.update({ recentPointers: pointers, sessions: sessions.map(session =>
        session.id === event.sessionId ? { ...session, lastPointer: undefined, control: event.control } : session) });
    } else {
      this.upsertSession(event.session);
      const reveal = event.type === 'reveal' || (event.type === 'opened' && event.reveal);
      if (reveal && this.state.autoShowFloatingPreview && !this.state.sidePanelOpen && !this.dismissed.has(event.session.id)) {
        this.openMiniPlayer(event.session.id);
      }
    }
  }
}

export const previewMiniPlayerStore = new PreviewMiniPlayerStore();
export function usePreviewState() {
  return useSyncExternalStore(previewMiniPlayerStore.subscribe, previewMiniPlayerStore.getSnapshot, () => empty);
}

/** Select an existing reference or primitive so pointer movement and window
 * geometry don't invalidate unrelated panels and every preview in history. */
export function usePreviewSelector<T>(select: (state: PreviewState) => T): T {
  return useSyncExternalStore(
    previewMiniPlayerStore.subscribe,
    () => select(previewMiniPlayerStore.getSnapshot()),
    () => select(empty),
  );
}

const serverStreams = new Map<string, { source: EventSource; consumers: number }>();

/** Both visible lists share one subscription. The server stops scanning
 * when the last consumer goes away, including on minimize. */
export function useLocalServerDiscovery(chatId: string, enabled: boolean) {
  const visible = useAppVisibility();
  useEffect(() => {
    if (!enabled || !visible || !chatId) return;
    let stream = serverStreams.get(chatId);
    if (!stream) {
      const source = new EventSource('/api/preview/ports?' + new URLSearchParams({ chatId, stream: '1' }));
      stream = { source, consumers: 0 };
      serverStreams.set(chatId, stream);
      source.onmessage = message => {
        if (serverStreams.get(chatId)?.source !== source) return;
        try {
          const payload = JSON.parse(message.data);
          if (Array.isArray(payload.servers)) previewMiniPlayerStore.setServers(chatId, payload.servers);
        } catch { /* Wait for the next valid list. */ }
      };
    }
    const active = stream;
    active.consumers++;
    return () => {
      if (--active.consumers === 0) {
        active.source.close();
        serverStreams.delete(chatId);
      }
    };
  }, [chatId, enabled, visible]);
}
