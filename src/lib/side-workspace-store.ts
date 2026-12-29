'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { compactWorkspaceRoots } from './workspace-paths';
import { planViewKey, type TaskTrackerState } from './task-plan-trace';
import type { TurnChanges } from './turn-changes';
import { recordBrowserHistory } from './browser-history';
import { transferReviewComments } from './review-comments-store';
import { transferCitations } from './citations-store';
import { releaseDevice, transferDevice } from './devices/client';
import type { DeviceNotice } from './devices/contracts';

export type WorkspaceKind = 'plan' | 'review' | 'changes' | 'terminal' | 'browser' | 'device' | 'files' | 'chat' | 'subagents' | 'git';
export type WorkspaceReviewState = { scope: 'chat' | 'working' | 'branch' | 'commit'; selected: string; filter: string; expanded: boolean; split: boolean; showTree: boolean; root: string; wrap?: boolean; loadFull?: boolean; richPreview?: boolean; ignoreWhitespace?: boolean; wordHighlights?: 'enabled' | 'disabled'; viewed?: string[]; hideViewed?: boolean; hideTests?: boolean; compactFolders?: boolean; baseRefs?: Record<string, string>; commitSha?: string; collapsedFiles?: string[] };
export type WorkspaceTab = { id: string; kind: WorkspaceKind; title: string; plan?: TaskTrackerState; planChatId?: string; url?: string; favicon?: string; previewId?: string; browserRuntime?: 'desktop' | 'server'; browserProfile?: string; browserIncognito?: boolean; openedBy?: 'user' | 'agent'; browserNavigation?: { url: string }; path?: string; root?: string; chatId?: string; chatHistory?: string[]; chatPosition?: number; review?: WorkspaceReviewState; reviewPathRequest?: number; treeWidth?: number; changes?: TurnChanges; git?: { root: string; view: import('./git/types').GitView; drafts: Record<string, string> }; gitNavigation?: { view: import('./git/types').GitView; focusCommit?: boolean; item?: import('./development/links').DevelopmentLink } };
// Keep the user's split relative to the workspace after the sidebar is laid
// out. Pixel widths become stale when the sidebar or window changes size.
type WorkspaceState = { open: boolean; widthRatio: number; expanded: boolean; tabs: WorkspaceTab[]; activeId: string | null; folders?: string[] };
export const DEFAULT_WORKSPACE_WIDTH_RATIO = 0.47;
const empty: WorkspaceState = { open: false, widthRatio: DEFAULT_WORKSPACE_WIDTH_RATIO, expanded: false, tabs: [], activeId: null };
const states = new Map<string, WorkspaceState>();
const transferredOwners = new Map<string, string>();
const disposedOwners = new Set<string>();
export function resolveWorkspaceOwner(owner: string): string {
  return transferredOwners.has(owner) ? resolveWorkspaceOwner(transferredOwners.get(owner)!) : owner;
}
const listeners = new Map<string, Set<() => void>>();
let browserEventsStop: (() => void) | undefined;
const recordedBrowserPages = new Map<string, string>();
function observeBrowserTabs() {
  const api = typeof window === 'undefined' ? undefined : (window as any).electronAPI;
  if (browserEventsStop || !api?.onWorkspaceBrowserEvent) return;
  browserEventsStop = api.onWorkspaceBrowserEvent((event: { id: string; url?: string; title?: string; favicon?: string; openUrl?: string; loading?: boolean; error?: string }) => {
    const owner = workspaceTabOwner(event.id);
    if (!owner) return;
    if (event.openUrl) { addWorkspaceTab(owner, 'browser', { url: event.openUrl, browserRuntime: 'desktop' }); return; }
    if (!event.url || event.url === 'about:blank') return;
    let hostname = event.url; try { hostname = new URL(event.url).hostname; } catch {}
    updateWorkspaceTab(owner, event.id, { url: event.url, title: event.title || hostname, favicon: event.favicon });
    const signature = JSON.stringify([event.url, event.title, event.favicon]);
    if (event.loading === false && !event.error && /^https?:\/\//i.test(event.url) && recordedBrowserPages.get(event.id) !== signature) {
      recordedBrowserPages.set(event.id, signature);
      void recordBrowserHistory({ url: event.url, title: event.title || hostname, favicon: event.favicon, visitedAt: Date.now() });
    }
  });
}
function releaseBrowserEvents() {
  if ([...states.values()].some(state => state.tabs.some(tab => tab.kind === 'browser'))) return;
  browserEventsStop?.(); browserEventsStop = undefined;
}
const read = (owner: string) => states.get(resolveWorkspaceOwner(owner)) || empty;
const titles: Record<WorkspaceKind, string> = { plan: 'Plan', review: 'Review', changes: 'Changes', terminal: 'Terminal', browser: 'New browser', device: 'Device', files: 'Files', chat: 'Side chat', subagents: 'Sub-Agents', git: 'Git' };
const deviceNotices = new Map<string, DeviceNotice>();
export function revealAgentDevice(chat: string, notice: DeviceNotice) {
  if (!notice?.id || deviceNotices.get(chat)?.id === notice.id || disposedOwners.has(chat)) return;
  deviceNotices.set(chat, notice);
  addWorkspaceTab(chat, 'device', { openedBy: 'agent' });
}
export const lastDeviceNotice = (chat: string) => deviceNotices.get(chat);
function subscribe(owner: string, fn: () => void) {
  const key = resolveWorkspaceOwner(owner);
  const set = listeners.get(key) || new Set();
  listeners.set(key, set); set.add(fn);
  return () => {
    set.delete(fn);
    if (!set.size && listeners.get(key) === set) listeners.delete(key);
    const currentKey = resolveWorkspaceOwner(owner);
    if (currentKey !== key) {
      const currentSet = listeners.get(currentKey);
      currentSet?.delete(fn);
      if (currentSet && !currentSet.size) listeners.delete(currentKey);
    }
  };
}
function normalizeWorkspaceTabs(next: WorkspaceState): WorkspaceState {
  const chatTabs = new Map<string, string>();
  for (const tab of next.tabs) if (tab.kind === 'chat' && tab.chatId && (!chatTabs.has(tab.chatId) || tab.id === next.activeId)) chatTabs.set(tab.chatId, tab.id);
  const unique = next.tabs.filter(tab => tab.kind !== 'chat' || !tab.chatId || chatTabs.get(tab.chatId) === tab.id);
  if (unique.length === next.tabs.length) return next;
  let activeId = next.activeId;
  if (activeId && !unique.some(tab => tab.id === activeId)) {
    const removed = next.tabs.find(tab => tab.id === activeId);
    activeId = (removed?.kind === 'chat' && removed.chatId ? chatTabs.get(removed.chatId) : undefined) || unique[0]?.id || null;
  }
  return { ...next, tabs: unique, activeId };
}
export function updateWorkspace(owner: string, patch: Partial<WorkspaceState>) {
  owner = resolveWorkspaceOwner(owner);
  if (disposedOwners.has(owner)) return;
  const previous = read(owner);
  const next = normalizeWorkspaceTabs({ ...previous, ...patch });
  if (next.tabs === previous.tabs && Object.entries(patch).every(([key, value]) => previous[key as keyof WorkspaceState] === value)) return;
  states.set(owner, next);
  listeners.get(owner)?.forEach(fn => fn());
}
export function addWorkspaceFolder(owner: string, path: string) {
  updateWorkspace(owner, { folders: compactWorkspaceRoots([...(read(owner).folders || []), path]) });
}
export function useSideWorkspace(owner: string) {
  return useSyncExternalStore(useCallback(fn => subscribe(owner, fn), [owner]), () => read(owner), () => empty);
}
const emptyControls = { open: false, expanded: false, widthRatio: DEFAULT_WORKSPACE_WIDTH_RATIO, sideChatId: null as string | null };
const controls = new Map<string, typeof emptyControls>();
export function useSideWorkspaceControls(owner: string) {
  return useSyncExternalStore(useCallback(fn => subscribe(owner, fn), [owner]), () => {
    const state = read(owner);
    const active = state.tabs.find(tab => tab.id === state.activeId);
    const sideChatId = state.open && active?.kind === 'chat' ? active.chatId || null : null;
    const expanded = state.open && state.expanded;
    const widthRatio = state.widthRatio;
    const previous = controls.get(owner) || emptyControls;
    if (previous.open === state.open && previous.expanded === expanded && previous.widthRatio === widthRatio && previous.sideChatId === sideChatId) return previous;
    const next = { open: state.open, expanded, widthRatio, sideChatId }; controls.set(owner, next); return next;
  }, () => emptyControls);
}
export function toggleWorkspace(owner: string) { updateWorkspace(owner, { open: !read(owner).open }); }
export function setWorkspaceOpenState(owner: string, open: boolean) { updateWorkspace(owner, { open }); }
export function ensureAgentPreviewWorkspaceTab(
  owner: string,
  details: {
    previewId: string;
    url: string;
    title?: string;
    favicon?: string;
    runtime?: 'desktop' | 'server';
    openedBy?: 'user' | 'agent';
    focusTab?: boolean;
    add?: boolean;
  },
): string | undefined {
  const state = read(owner);
  const existing = state.tabs.find(tab => tab.kind === 'browser' &&
    (tab.previewId === details.previewId || tab.id === details.previewId));
  if (!existing && details.add === false) return undefined;
  const id = existing?.id ?? details.previewId;
  const patch = {
    url: details.url === 'about:blank' ? '' : details.url,
    title: details.title || 'Browser',
    favicon: details.favicon,
    previewId: details.previewId,
    browserRuntime: details.runtime || 'server',
    openedBy: details.openedBy ?? existing?.openedBy ?? 'agent',
  } as const;
  if (existing && (!details.focusTab || state.activeId === id) &&
      Object.entries(patch).every(([key, value]) => existing[key as keyof WorkspaceTab] === value)) return id;
  const next = existing ? { ...existing, ...patch } : { id, kind: 'browser' as const, ...patch };
  if (!existing) observeBrowserTabs();
  updateWorkspace(owner, {
    tabs: existing ? state.tabs.map(tab => tab.id === id ? next : tab) : [...state.tabs, next],
    ...((details.focusTab || !state.activeId) ? { activeId: id } : {}),
  });
  return id;
}

export function forgetPreviewWorkspaceTab(owner: string, id: string) {
  const tab = read(owner).tabs.find(item => item.previewId === id);
  if (tab) closeWorkspaceTab(owner, tab.id, false);
}
export function addWorkspaceTab(owner: string, kind: WorkspaceKind, details: Partial<WorkspaceTab> = {}) {
  if (kind === 'browser') observeBrowserTabs();
  const state = read(owner);
  const openChat = kind === 'chat' && details.chatId ? state.tabs.find(tab => tab.kind === 'chat' && tab.chatId === details.chatId) : undefined;
  if (openChat) { updateWorkspace(owner, { open: true, activeId: openChat.id }); return openChat.id; }
  // Files is a reusable explorer. Selecting a different file updates its preview
  // instead of accumulating a tab for every click in the tree.
  const selectedPlan = kind === 'plan' && state.tabs.find(tab => tab.kind === 'plan' &&
    (tab.planChatId || owner) === (details.planChatId || owner) &&
    (tab.plan ? planViewKey(tab.plan) : '') === (details.plan ? planViewKey(details.plan) : ''));
  const existing = selectedPlan || (kind === 'files' ? state.tabs.find(tab => tab.id === state.activeId && tab.kind === 'files') : undefined)
    || state.tabs.find(tab => tab.kind === kind && (kind === 'device' || kind === 'terminal' || kind === 'review' || kind === 'changes' || kind === 'files' || kind === 'subagents' || kind === 'git'));
  if (existing) {
    const requestedReview = kind === 'review' && (details.path || details.review) ? { reviewPathRequest: (existing.reviewPathRequest || 0) + 1, ...(details.review ? { review: details.review } : existing.review ? { review: { ...existing.review, selected: details.path!, scope: 'chat' as const, filter: '', hideViewed: false } } : {}) } : {};
    updateWorkspace(owner, { open: true, activeId: existing.id, tabs: state.tabs.map(tab => tab.id === existing.id ? { ...tab, ...details, ...requestedReview, id: tab.id, kind, title: details.title || tab.title } : tab) });
    return existing.id;
  }
  const placeholder = state.tabs.find(tab => tab.kind === kind && ((kind === 'files' && !tab.path) || (kind === 'chat' && !tab.chatId)));
  if (placeholder) {
    updateWorkspace(owner, { open: true, activeId: placeholder.id, tabs: state.tabs.map(tab => tab.id === placeholder.id ? { ...tab, ...details, title: details.title || tab.title } : tab) });
    return placeholder.id;
  }
  const tab = { ...details, id: crypto.randomUUID(), kind, title: details.title || titles[kind] };
  updateWorkspace(owner, { open: true, tabs: [...state.tabs, tab], activeId: tab.id });
  return tab.id;
}
/** Source clicks focus an existing page or navigate the active browser immediately. */
export function openWorkspaceBrowser(owner: string, url: string, details: { title?: string; favicon?: string } = {}) {
  const destination = new URL(url);
  if (!['http:', 'https:'].includes(destination.protocol) || destination.username || destination.password) return;
  const state = read(owner);
  const browsers = state.tabs.filter(tab => tab.kind === 'browser');
  const matching = browsers.find(tab => tab.url === destination.href);
  if (matching) { updateWorkspace(owner, { open: true, activeId: matching.id }); return matching.id; }
  const current = browsers.find(tab => tab.id === state.activeId) || (browsers.length >= 12 ? browsers[browsers.length - 1] : undefined);
  if (!current && browsers.length >= 12) return;
  if (!current) return addWorkspaceTab(owner, 'browser', { ...details, url: destination.href });
  updateWorkspace(owner, { open: true, activeId: current.id, tabs: state.tabs.map(tab => tab.id === current.id
    ? { ...tab, ...details, url: destination.href, browserNavigation: { url: destination.href } } : tab) });
  return current.id;
}
export function updateWorkspaceTab(owner: string, id: string, patch: Partial<WorkspaceTab>) {
  const state = read(owner);
  const previous = state.tabs.find(tab => tab.id === id);
  const openChat = previous?.kind === 'chat' && patch.chatId ? state.tabs.find(tab => tab.id !== id && tab.kind === 'chat' && tab.chatId === patch.chatId) : undefined;
  // Selecting a conversation already open elsewhere focuses that tab and
  // preserves the current tab's conversation/history (including Back/Forward).
  if (openChat) { updateWorkspace(owner, { open: true, activeId: openChat.id }); return; }
  if (!previous || Object.entries(patch).every(([key, value]) => previous[key as keyof WorkspaceTab] === value)) return;
  updateWorkspace(owner, { tabs: state.tabs.map(tab => tab.id === id ? { ...tab, ...patch } : tab) });
}
export function openWorkspaceReview(owner: string, patch: Partial<WorkspaceReviewState>) {
  const existing = read(owner).tabs.find(tab => tab.kind === 'review');
  const review: WorkspaceReviewState = {
    scope: 'working', selected: '', filter: '', expanded: false, split: false, showTree: true, root: '',
    ...existing?.review, ...(patch.selected ? { hideViewed: false } : {}), ...patch,
  };
  return addWorkspaceTab(owner, 'review', { review });
}
export function openWorkspaceGit(owner: string, root: string, view: import('./git/types').GitView, focusCommit = false) {
  return addWorkspaceTab(owner, 'git', { root, gitNavigation: { view, focusCommit } });
}
export function openWorkspaceDevelopment(owner: string, item: import('./development/links').DevelopmentLink) {
  const view = item.item.kind === 'issue' ? 'issues' : 'pull-requests';
  return addWorkspaceTab(owner, 'git', { root: item.scope.root, gitNavigation: { view, item } });
}
export function closeWorkspaceTab(owner: string, id: string, closePreview = true) {
  recordedBrowserPages.delete(id);
  const state = read(owner);
  const index = state.tabs.findIndex(tab => tab.id === id);
  const closedTab = state.tabs[index];
  if (index < 0) return;
  if (closedTab?.kind === 'device') releaseDevice(resolveWorkspaceOwner(owner));
  if (closedTab?.kind === 'browser' && closePreview) {
    void (globalThis as any).window?.electronAPI?.workspaceBrowserClose?.(id).catch(() => {});
    const previewId = closedTab.previewId;
    if (previewId && typeof window !== 'undefined') {
      void fetch('/api/preview/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'close', previewId }),
      }).catch(() => {});
    }
  }
  const tabs = state.tabs.filter(tab => tab.id !== id);
  const closingLastTab = tabs.length === 0;
  updateWorkspace(owner, {
    tabs,
    activeId: state.activeId === id ? tabs[Math.min(index, tabs.length - 1)]?.id || null : state.activeId,
    ...(closingLastTab ? { open: false, expanded: false } : {}),
  });
  releaseBrowserEvents();
}
const previewTransfers = new Map<string, Promise<void>>();

export async function waitForWorkspacePreviewTransfer(owner: string): Promise<void> {
  await previewTransfers.get(resolveWorkspaceOwner(owner));
}

export function transferWorkspace(from: string, to: string) {
  from = resolveWorkspaceOwner(from); to = resolveWorkspaceOwner(to);
  if (from === to) return;
  transferReviewComments(from, to);
  transferCitations(from, to);
  const state = states.get(from);
  transferredOwners.set(from, to);
  if (!state) return;
  if (typeof window !== 'undefined' && from.startsWith('terminal-draft-') && state.tabs.some(tab => tab.kind === 'device')) {
    transferDevice(from, to);
  }
  if (typeof window !== 'undefined' && from.startsWith('terminal-draft-') &&
    state.tabs.some(tab => tab.kind === 'browser' && tab.previewId)) {
    const pending = fetch('/api/preview/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'transferDraft', fromChatId: from, chatId: to }),
    }).then(() => undefined, () => undefined).finally(() => {
      if (previewTransfers.get(to) === pending) previewTransfers.delete(to);
    });
    previewTransfers.set(to, pending);
  }
  const target = states.get(to);
  states.delete(from); controls.delete(from);
  states.set(to, normalizeWorkspaceTabs(target ? { ...state, ...target, open: state.open || target.open, tabs: [...state.tabs, ...target.tabs.filter(tab => !state.tabs.some(item => item.id === tab.id))], activeId: target.activeId || state.activeId, folders: compactWorkspaceRoots([...(state.folders || []), ...(target.folders || [])]) } : state));
  const fromListeners = listeners.get(from);
  const toListeners = listeners.get(to);
  if (fromListeners?.size) {
    const merged = toListeners || new Set<() => void>();
    for (const fn of fromListeners) merged.add(fn);
    listeners.set(to, merged);
    listeners.delete(from);
    merged.forEach(fn => fn());
  } else {
    toListeners?.forEach(fn => fn());
  }
}
export function disposeWorkspace(owner: string) {
  owner = resolveWorkspaceOwner(owner);
  deviceNotices.delete(owner);
  for (const tab of read(owner).tabs) {
    if (tab.kind === 'device') releaseDevice(owner);
    recordedBrowserPages.delete(tab.id);
    if (tab.kind === 'browser') {
      void (globalThis as any).window?.electronAPI?.workspaceBrowserClose?.(tab.id).catch(() => {});
      if (tab.previewId && typeof window !== 'undefined') {
        void fetch('/api/preview/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'close', previewId: tab.previewId }),
        }).catch(() => {});
      }
    }
  }
  disposedOwners.add(owner);
  states.delete(owner); controls.delete(owner); listeners.get(owner)?.forEach(fn => fn());
  releaseBrowserEvents();
}
export function workspaceTabOwner(id: string) {
  for (const [owner, state] of states) if (state.tabs.some(tab => tab.id === id)) return owner;
  return null;
}
