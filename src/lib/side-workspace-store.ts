'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { compactWorkspaceRoots } from './workspace-paths';
import { planViewKey, type TaskTrackerState } from './task-plan-trace';
import type { TurnChanges } from './turn-changes';
import { recordBrowserHistory } from './browser-history';
import { localWorkbenchUrl, type WorkbenchDeviceMode, type WorkbenchView } from './workbench/contracts';

export type WorkspaceKind = 'plan' | 'review' | 'changes' | 'terminal' | 'browser' | 'files' | 'chat' | 'subagents' | 'git' | 'workbench';
export type WorkspaceReviewState = { scope: 'chat' | 'working' | 'branch'; selected: string; filter: string; expanded: boolean; split: boolean; showTree: boolean; root: string; wrap?: boolean; loadFull?: boolean; richPreview?: boolean; ignoreWhitespace?: boolean; wordHighlights?: 'enabled' | 'disabled'; viewed?: string[]; hideViewed?: boolean; compactFolders?: boolean; baseRefs?: Record<string, string> };
export type WorkspaceTab = { id: string; kind: WorkspaceKind; title: string; plan?: TaskTrackerState; planChatId?: string; url?: string; favicon?: string; browserNavigation?: { url: string }; path?: string; root?: string; chatId?: string; chatHistory?: string[]; chatPosition?: number; review?: WorkspaceReviewState; reviewPathRequest?: number; treeWidth?: number; changes?: TurnChanges; git?: { root: string; view: import('./git/types').GitView; drafts: Record<string, string> }; gitNavigation?: { view: import('./git/types').GitView; focusCommit?: boolean; item?: import('./development/links').DevelopmentLink }; workbenchView?: WorkbenchView; workbenchUrl?: string; workbenchTaskId?: string; workbenchChatId?: string; workbenchDeviceMode?: WorkbenchDeviceMode; workbenchWindow?: string; developmentPreview?: boolean; previewDevice?: 'desktop' | 'phone' | 'tablet'; previewLandscape?: boolean };
// Keep the user's split relative to the workspace after the sidebar is laid
// out. Pixel widths become stale when the sidebar or window changes size.
type WorkspaceState = { open: boolean; widthRatio: number; expanded: boolean; tabs: WorkspaceTab[]; activeId: string | null; folders?: string[] };
export const DEFAULT_WORKSPACE_WIDTH_RATIO = 0.65;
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
    if (event.openUrl) { addWorkspaceTab(owner, 'browser', { url: event.openUrl }); return; }
    if (!event.url || event.url === 'about:blank') return;
    let hostname = event.url; try { hostname = new URL(event.url).hostname; } catch {}
    updateWorkspaceTab(owner, event.id, { url: event.url, title: event.title || hostname, favicon: event.favicon });
    if (read(owner).tabs.find(tab => tab.id === event.id)?.developmentPreview) return;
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
const titles: Record<WorkspaceKind, string> = { plan: 'Plan', review: 'Review', changes: 'Changes', terminal: 'Terminal', browser: 'New browser', files: 'Files', chat: 'Side chat', subagents: 'Sub-Agents', git: 'Git', workbench: 'Workbench' };
function subscribe(owner: string, fn: () => void) {
  const set = listeners.get(owner) || new Set();
  listeners.set(owner, set); set.add(fn);
  return () => { set.delete(fn); if (!set.size) listeners.delete(owner); };
}
function normalizeWorkspaceTabs(next: WorkspaceState): WorkspaceState {
  const chatTabs = new Map<string, string>();
  for (const tab of next.tabs) if (tab.kind === 'chat' && tab.chatId && (!chatTabs.has(tab.chatId) || tab.id === next.activeId)) chatTabs.set(tab.chatId, tab.id);
  const unique = next.tabs.filter(tab => tab.kind !== 'chat' || !tab.chatId || chatTabs.get(tab.chatId) === tab.id);
  const workbenchIndex = unique.findIndex(tab => tab.kind === 'workbench');
  if (workbenchIndex >= 0 && workbenchIndex < unique.findLastIndex(tab => tab.kind !== 'workbench')) {
    return { ...next, tabs: [...unique.filter(tab => tab.kind !== 'workbench'), ...unique.filter(tab => tab.kind === 'workbench')] };
  }
  return unique.length === next.tabs.length ? next : { ...next, tabs: unique };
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
const emptyControls = { open: false, expanded: false, sideChatId: null as string | null };
const controls = new Map<string, typeof emptyControls>();
export function useSideWorkspaceControls(owner: string) {
  return useSyncExternalStore(useCallback(fn => subscribe(owner, fn), [owner]), () => {
    const state = read(owner);
    const active = state.tabs.find(tab => tab.id === state.activeId);
    const sideChatId = state.open && active?.kind === 'chat' ? active.chatId || null : null;
    const expanded = state.open && state.expanded;
    const previous = controls.get(owner) || emptyControls;
    if (previous.open === state.open && previous.expanded === expanded && previous.sideChatId === sideChatId) return previous;
    const next = { open: state.open, expanded, sideChatId }; controls.set(owner, next); return next;
  }, () => emptyControls);
}
export function toggleWorkspace(owner: string) { updateWorkspace(owner, { open: !read(owner).open }); }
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
    || state.tabs.find(tab => tab.kind === kind && (kind === 'terminal' || kind === 'review' || kind === 'changes' || kind === 'files' || kind === 'subagents' || kind === 'git' || kind === 'workbench'));
  if (existing) {
    const requestedReview = kind === 'review' && (details.path || details.review) ? { reviewPathRequest: (existing.reviewPathRequest || 0) + 1, ...(details.review ? { review: details.review } : existing.review ? { review: { ...existing.review, selected: details.path!, scope: 'chat' as const, filter: '', hideViewed: false } } : {}) } : {};
    updateWorkspace(owner, { open: true, activeId: existing.id, tabs: state.tabs.map(tab => tab.id === existing.id ? { ...tab, ...details, ...requestedReview, id: tab.id, kind, title: details.title || tab.title } : tab) });
    return existing.id;
  }
  const placeholder = state.tabs.find(tab => tab.kind === kind && ((kind === 'files' && !tab.path) || (kind === 'browser' && !tab.url && !details.url) || (kind === 'chat' && !tab.chatId)));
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
  const matching = browsers.find(tab => !tab.developmentPreview && tab.url === destination.href);
  if (matching) { updateWorkspace(owner, { open: true, activeId: matching.id }); return matching.id; }
  const current = browsers.find(tab => tab.id === state.activeId && !tab.developmentPreview) || (browsers.length >= 12 ? browsers.findLast(tab => !tab.developmentPreview) : undefined);
  if (!current && browsers.length >= 12) return;
  if (!current) return addWorkspaceTab(owner, 'browser', { ...details, url: destination.href });
  updateWorkspace(owner, { open: true, activeId: current.id, tabs: state.tabs.map(tab => tab.id === current.id
    ? { ...tab, ...details, url: destination.href, browserNavigation: { url: destination.href } } : tab) });
  return current.id;
}
export function openDevelopmentPreview(owner: string, value: string, label?: string) {
  const url = localWorkbenchUrl(value);
  const state = read(owner);
  const browsers = state.tabs.filter(tab => tab.kind === 'browser');
  const matching = browsers.find(tab => tab.developmentPreview && (tab.workbenchUrl === url.href || tab.url === url.href));
  if (matching) {
    updateWorkspace(owner, { open: true, activeId: matching.id });
    return matching.id;
  }
  if (browsers.length >= 12) throw new Error('Close a browser tab before opening another preview.');
  return addWorkspaceTab(owner, 'browser', { url: url.href, workbenchUrl: url.href, developmentPreview: true, title: label || url.host });
}
export function activeDevelopmentPreview(owner: string) {
  const state = read(owner);
  return state.open ? state.tabs.find(tab => tab.id === state.activeId && tab.kind === 'browser' && tab.developmentPreview) : undefined;
}
export function openWorkbenchView(owner: string, chatId: string, view?: WorkbenchView, target: { url?: string; taskId?: string; mode?: WorkbenchDeviceMode } = {}) {
  const current = read(owner).tabs.find(tab => tab.kind === 'workbench');
  const sameChat = !current?.workbenchChatId || current.workbenchChatId === chatId;
  if (!view && sameChat && current) return addWorkspaceTab(owner, 'workbench', { workbenchChatId: chatId });
  return addWorkspaceTab(owner, 'workbench', {
    workbenchChatId: chatId,
    workbenchView: view || 'services',
    workbenchTaskId: view === 'runs' ? target.taskId : sameChat ? current?.workbenchTaskId : undefined,
    workbenchUrl: target.url,
    workbenchDeviceMode: view === 'devices' ? target.mode || 'devices' : sameChat ? current?.workbenchDeviceMode : undefined,
    workbenchWindow: sameChat ? current?.workbenchWindow : undefined,
  });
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
export function closeWorkspaceTab(owner: string, id: string) {
  recordedBrowserPages.delete(id);
  const state = read(owner);
  const index = state.tabs.findIndex(tab => tab.id === id);
  if (state.tabs[index]?.kind === 'browser') void (window as any).electronAPI?.workspaceBrowserClose(id).catch(() => {});
  const tabs = state.tabs.filter(tab => tab.id !== id);
  updateWorkspace(owner, { tabs, activeId: state.activeId === id ? tabs[Math.min(index, tabs.length - 1)]?.id || null : state.activeId });
  releaseBrowserEvents();
}
export function transferWorkspace(from: string, to: string) {
  from = resolveWorkspaceOwner(from); to = resolveWorkspaceOwner(to);
  if (from === to) return;
  const state = states.get(from);
  transferredOwners.set(from, to);
  if (!state) return;
  const target = states.get(to);
  states.delete(from); controls.delete(from);
  states.set(to, normalizeWorkspaceTabs(target ? { ...state, ...target, open: state.open || target.open, tabs: [...state.tabs, ...target.tabs.filter(tab => !state.tabs.some(item => item.id === tab.id))], activeId: target.activeId || state.activeId, folders: compactWorkspaceRoots([...(state.folders || []), ...(target.folders || [])]) } : state));
  listeners.get(from)?.forEach(fn => fn()); listeners.get(to)?.forEach(fn => fn());
}
export function disposeWorkspace(owner: string) {
  owner = resolveWorkspaceOwner(owner);
  disposedOwners.add(owner);
  read(owner).tabs.forEach(tab => { recordedBrowserPages.delete(tab.id); if (tab.kind === 'browser') void (window as any).electronAPI?.workspaceBrowserClose(tab.id).catch(() => {}); });
  states.delete(owner); controls.delete(owner); listeners.get(owner)?.forEach(fn => fn());
  releaseBrowserEvents();
}
export function workspaceTabOwner(id: string) {
  for (const [owner, state] of states) if (state.tabs.some(tab => tab.id === id)) return owner;
  return null;
}
