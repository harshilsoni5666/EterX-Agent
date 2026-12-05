'use client';

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { usePresence } from 'framer-motion';
import { Blocks, FolderOpen, GitBranch, GitFork, Globe, Lightbulb, Loader2, Maximize2, Minimize2, PanelRightClose, Plus, TerminalSquare, X } from 'lucide-react';
import { openPlanInWorkspace, WorkspacePlan } from './task-plan-card';
import { planViewKey, type TaskTrackerState } from '../../lib/task-plan-trace';
import { addWorkspaceFolder, addWorkspaceTab, closeWorkspaceTab, DEFAULT_WORKSPACE_WIDTH_RATIO, openWorkbenchView, updateWorkspace, useSideWorkspace, type WorkspaceKind } from '../../lib/side-workspace-store';
import { openTerminalDock, useChatTerminalControls } from '../../lib/chat-terminal-store';
import { ChatTerminalDock } from './chat-terminal-dock';
import type { SideChatActions, SideChatSession } from './workspace-side-chat';
import type { ChatHistoryStatus } from './chat-history-notice';
import type { LiveChatLedger } from '../../lib/live-chat-ledger';
import type { BrowserCapture } from './workspace-browser';
import { WorkspaceFileIcon, WorkspaceSiteIcon } from './workspace-file-icon';
import { FileCodeCorner, MessagesCircle } from './workspace-icons';
import { WorkspaceFiles } from './workspace-files';
import { WorkspaceBrowser } from './workspace-browser';
import { WorkspaceSideChat as SideChat } from './workspace-side-chat';
import { WorkspaceSubAgents, type WorkspaceSubAgentsProps } from './workspace-sub-agents';
import { WorkspaceReview } from './workspace-review';
import { useGitPreferences } from '../../lib/git/client';
import type { DevelopmentWorkspaceActions } from '../../lib/development/worktree-context';
import { WorkspaceTurnChanges } from './turn-changes';
import { collectWorkspaceReviewFiles, isWorkspaceReviewTrace } from '../../lib/workspace-review-data';
import { useTraceSelection } from '../../lib/use-trace-selection';
import { useWorkspaceRoots } from '../../lib/use-workspace-roots';
import { useWorkspaceScrollBoundary } from './use-workspace-scroll-boundary';
import { revealInWorkspaceScroller } from './workspace-scroll';
import { useAppVisibility } from '../../lib/app-visibility';
import { useWorkbenchActivity } from '../../lib/workbench/use-activity';
import { useWorkspacePaneVisible, WorkspacePaneVisibleContext } from '../ui/workspace-pane-visibility';

const workspaceChoices = [
  { kind: 'plan', title: 'Plan', icon: Lightbulb, key: 'P' },
  { kind: 'chat', title: 'Side chat', icon: MessagesCircle, key: 'S' },
  { kind: 'subagents', title: 'Sub-Agents', icon: GitFork, key: 'A' },
  { kind: 'files', title: 'Files', icon: FolderOpen, key: 'F' },
  { kind: 'review', title: 'Review', icon: FileCodeCorner, key: 'R' },
  { kind: 'git', title: 'Git', icon: GitBranch, key: 'G' },
  { kind: 'terminal', title: 'Terminal', icon: TerminalSquare, key: 'T' },
  { kind: 'browser', title: 'Browser', icon: Globe, key: 'B' },
  { kind: 'workbench', title: 'Workbench', icon: Blocks, key: 'W' },
] as const;
const name = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path;
const Files = memo(WorkspaceFiles);
const Browser = memo(WorkspaceBrowser);
const Review = memo(WorkspaceReview);
const Workbench = dynamic(() => import('./workspace-workbench').then(module => module.WorkspaceWorkbench), {
  ssr: false,
  loading: () => <div className="eterx-workspace-empty"><Loader2 size={22} className="animate-spin" /><p>Opening workbench…</p></div>,
});
const Git = dynamic(() => import('./workspace-git').then(module => module.WorkspaceGit), {
  ssr: false,
  loading: () => <div className="eterx-workspace-empty"><Loader2 size={22} className="animate-spin" /><p>Opening Git…</p></div>,
});
const emptyFolders: string[] = [];
const resolveTabTitle = (tab: { kind: WorkspaceKind; chatId?: string; title: string }, chats: SideChatSession[]) =>
  tab.kind === 'chat' && tab.chatId ? chats.find(chat => chat.id === tab.chatId)?.title || tab.title : tab.title;

export function SideWorkspace({ owner, mainChatId, workspacePath, traceLogs, plan, planRunning, chats, liveChatLedger, runningChats, historyStatus, retryHistory, actions, agentNavigation, onCapture, onOpenConnections, restoreTriggerFocus, development }: { owner: string; mainChatId: string | null; workspacePath?: string | null; traceLogs: any[]; plan: TaskTrackerState | null; planRunning: boolean; chats: SideChatSession[]; liveChatLedger?: LiveChatLedger; runningChats: Set<string>; historyStatus: ChatHistoryStatus; retryHistory: () => void; actions: SideChatActions; agentNavigation: WorkspaceSubAgentsProps; onCapture: (capture: BrowserCapture, tabId: string) => Promise<void>; onOpenConnections: () => void; restoreTriggerFocus: () => void; development: DevelopmentWorkspaceActions }) {
  const state = useSideWorkspace(owner);
  const [present, safeToRemove] = usePresence();
  const gitPreferences = useGitPreferences();
  const gitEnabled = gitPreferences.ready && gitPreferences.gitIntegration && gitPreferences.gitWorkspaceEnabled;
  const planAvailable = Boolean(mainChatId && plan);
  const appVisible = useAppVisibility();
  const paneVisible = useWorkspacePaneVisible() && present;
  const { snapshot: activity } = useWorkbenchActivity(mainChatId, appVisible && paneVisible);
  const workbenchTab = state.tabs.find(tab => tab.kind === 'workbench');
  const initialWorkbenchView = activity.targets.length ? 'services'
    : activity.deviceId || activity.machine ? 'devices'
    : activity.tasks.length ? 'runs' : undefined;
  const workbenchAvailable = Boolean(initialWorkbenchView || workbenchTab?.workbenchWindow);
  const workbenchDeviceMode = activity.deviceId ? 'devices' : 'windows';
  const choices = useMemo(() => workspaceChoices.filter(choice =>
    (choice.kind !== 'git' || gitEnabled) && (choice.kind !== 'plan' || planAvailable),
  ), [gitEnabled, planAvailable]);
  const menuChoices = choices.filter(choice => choice.kind !== 'workbench' || workbenchAvailable);
  const reviewLogs = useTraceSelection(traceLogs, isWorkspaceReviewTrace);
  const reviewFiles = useMemo(() => collectWorkspaceReviewFiles(reviewLogs, owner, workspacePath), [reviewLogs, owner, workspacePath]);
  const openedPaths = useMemo(() => state.tabs.filter(tab => tab.kind === 'files' && tab.path).map(tab => tab.path!), [state.tabs]);
  const folderState = useWorkspaceRoots(owner, workspacePath, traceLogs, openedPaths, state.folders || emptyFolders);
  const addFolder = useCallback((path: string) => addWorkspaceFolder(owner, path), [owner]);
  const captureRef = useRef(onCapture);
  captureRef.current = onCapture;
  const capture = useCallback((value: BrowserCapture, tabId: string) => captureRef.current(value, tabId), []);
  const terminal = useChatTerminalControls(owner);
  const [menu, setMenu] = useState(false);
  const [nativeMenu, setNativeMenu] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const restoreFocus = useRef(false);
  const [containerWidth, setContainerWidth] = useState(1000);
  const maxWorkspaceWidth = containerWidth - Math.min(320, containerWidth * .45);
  const minWorkspaceWidth = Math.min(260, containerWidth * .45);
  const workspaceWidth = `${state.widthRatio * 100}%`;
  useLayoutEffect(() => {
    const parent = panel.current?.parentElement;
    if (!parent) return;
    const measure = () => { if (parent.clientWidth) setContainerWidth(parent.clientWidth); };
    const observer = new ResizeObserver(measure); observer.observe(parent); measure();
    return () => observer.disconnect();
  }, []);
  useWorkspaceScrollBoundary(panel);
  const strip = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; start: number; width: number; scale: number; next: number; moved: boolean; frame: number }>(undefined);
  const active = state.tabs.find(tab => tab.id === state.activeId);
  useLayoutEffect(() => {
    const parent = panel.current?.parentElement;
    if (!parent) return;
    parent.style.setProperty('--eterx-side-workspace-width', workspaceWidth);
    return () => { parent.style.removeProperty('--eterx-side-workspace-width'); };
  }, [workspaceWidth]);
  useLayoutEffect(() => {
    const workspace = panel.current;
    const parent = workspace?.parentElement;
    if (!workspace || !parent) return;
    if (present) {
      parent.style.removeProperty('--eterx-side-pane-drag-width');
      delete workspace.dataset.closeReady;
      return;
    }
    if (drag.current) {
      cancelAnimationFrame(drag.current.frame);
      drag.current = undefined;
      delete workspace.dataset.workspaceResizing;
    }
    if (restoreFocus.current) {
      restoreFocus.current = false;
      restoreTriggerFocus();
    }
    // Keep the pane mounted until the same transition that releases the chat ends.
    const closing = parent.getAnimations().find(animation =>
      'transitionProperty' in animation && animation.transitionProperty === '--eterx-side-pane-progress');
    if (!closing) { safeToRemove?.(); return; }
    let cancelled = false;
    const remove = () => { if (!cancelled) safeToRemove?.(); };
    void closing.finished.then(remove, remove);
    return () => { cancelled = true; };
  }, [present, restoreTriggerFocus, safeToRemove]);
  useLayoutEffect(() => {
    const parent = panel.current?.parentElement;
    return () => { parent?.style.removeProperty('--eterx-side-pane-drag-width'); };
  }, []);
  const closeWorkspace = () => {
    restoreFocus.current = Boolean(panel.current?.contains(document.activeElement));
    updateWorkspace(owner, { open: false });
  };
  const resolveTerminalRoot = useCallback(async (): Promise<string | undefined> => {
    try { return await (window as any).electronAPI?.workspaceFolderRoot?.({ candidates: folderState.roots }); }
    catch { return undefined; }
  }, [folderState.roots]);
  const openTerminal = useCallback(() => {
    openTerminalDock(owner, 'right', workspacePath || resolveTerminalRoot);
  }, [owner, workspacePath, resolveTerminalRoot]);
  const choose = useCallback((kind: WorkspaceKind) => {
    setMenu(false);
    if (kind === 'plan') {
      if (mainChatId && plan) openPlanInWorkspace(owner, mainChatId, plan);
      return;
    }
    if (kind === 'workbench' && !workbenchTab) {
      if (mainChatId) openWorkbenchView(owner, mainChatId, initialWorkbenchView, { mode: workbenchDeviceMode });
      return;
    }
    addWorkspaceTab(owner, kind);
    if (kind === 'terminal') openTerminal();
  }, [owner, mainChatId, plan, workbenchTab, initialWorkbenchView, workbenchDeviceMode, openTerminal]);
  const toggleMenu = async () => {
    if (menu) { setMenu(false); return; }
    const api = (window as any).electronAPI;
    if (active?.kind === 'browser' && api?.workspaceBrowserMenu) {
      const rect = menuRef.current?.getBoundingClientRect();
      if (!rect) return;
      setNativeMenu(true); setMenu(true);
      try {
        const kind = await api.workspaceBrowserMenu(active.id, { x: rect.left, y: rect.bottom + 5, gitEnabled, planAvailable, workbenchAvailable });
        if (menuChoices.some(choice => choice.kind === kind)) choose(kind as WorkspaceKind);
      } catch { /* A closed or restarting browser can dismiss its menu. */ }
      finally { setMenu(false); setNativeMenu(false); }
    } else { setNativeMenu(false); setMenu(true); }
  };
  useEffect(() => {
    if (!menu || nativeMenu) return;
    const close = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(false); };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [menu, nativeMenu]);
  const tabLabelsKey = useMemo(() => state.tabs.map(tab => {
    const label = resolveTabTitle(tab, chats);
    const spinning = tab.kind === 'chat' && tab.chatId && runningChats.has(tab.chatId) ? '1' : '0';
    return `${tab.id}:${label}:${spinning}`;
  }).join('\0'), [state.tabs, chats, runningChats]);
  useLayoutEffect(() => {
    const rail = strip.current;
    if (!rail) return;
    let cancelled = false;
    const sync = () => {
      if (cancelled) return;
      rail.dataset.fadeLeft = String(rail.scrollLeft > 2);
      rail.dataset.fadeRight = String(rail.scrollWidth - rail.clientWidth - rail.scrollLeft > 2);
      for (const title of rail.querySelectorAll<HTMLElement>('[role="tab"] > span:not(.eterx-workspace-file-badge)')) title.dataset.overflow = String(title.scrollWidth > title.clientWidth);
    };
    const observer = new ResizeObserver(sync); observer.observe(rail);
    for (const child of rail.children) observer.observe(child);
    for (const title of rail.querySelectorAll<HTMLElement>('[role="tab"] > span:not(.eterx-workspace-file-badge)')) observer.observe(title);
    rail.addEventListener('scroll', sync, { passive: true }); sync();
    void document.fonts?.ready?.then(sync);
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || rail.scrollWidth <= rail.clientWidth) return;
      event.stopPropagation();
      // Horizontal trackpad/Shift-wheel gestures are already native. Mapping
      // them a second time makes tabs move twice as far as the gesture.
      if (event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      event.preventDefault();
      rail.scrollBy({ left: event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rail.clientWidth : 1), behavior: 'auto' });
    };
    rail.addEventListener('wheel', wheel, { passive: false });
    return () => { cancelled = true; observer.disconnect(); rail.removeEventListener('scroll', sync); rail.removeEventListener('wheel', wheel); };
  }, [state.tabs, state.activeId, tabLabelsKey]);
  useEffect(() => {
    const rail = strip.current;
    const selected = rail?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (rail && selected) revealInWorkspaceScroller(rail, selected);
  }, [state.tabs, state.activeId]);
  useEffect(() => {
    if (!present) return;
    const key = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.altKey || event.repeat) return;
      const choice = choices.find(choice => choice.key.toLowerCase() === event.key.toLowerCase());
      if (choice) { event.preventDefault(); choose(choice.kind); }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [choices, choose, present]);
  useEffect(() => () => { if (drag.current) cancelAnimationFrame(drag.current.frame); }, []);
  const finish = (cancel = false) => {
    const movement = drag.current;
    const workspace = panel.current;
    const parent = workspace?.parentElement;
    if (!movement || !workspace || !parent) return;
    cancelAnimationFrame(movement.frame); drag.current = undefined;
    delete workspace.dataset.workspaceResizing;
    const parentWidth = parent.clientWidth;
    const min = Math.min(260, parentWidth * .45);
    const max = parentWidth - Math.min(320, parentWidth * .45);
    if (!cancel && movement.moved && movement.next < Math.min(100, min / 2)) {
      parent.style.setProperty('--eterx-side-pane-drag-width', `${movement.next}px`);
      workspace.dataset.closeReady = 'true';
      closeWorkspace();
      return;
    }
    delete workspace.dataset.closeReady;
    parent.style.removeProperty('--eterx-side-pane-drag-width');
    if (!cancel && movement.moved && parentWidth) {
      updateWorkspace(owner, { widthRatio: Math.max(min, Math.min(max, movement.next)) / parentWidth });
    }
  };
  const openFile = useCallback((path: string, root?: string) => {
    if (!workspacePath && !path && root) addWorkspaceFolder(owner, root);
    return addWorkspaceTab(owner, 'files', { path, root, title: path ? name(path) : 'Files' });
  }, [owner, workspacePath]);
  useLayoutEffect(() => {
    const workspace = panel.current;
    const add = menuRef.current;
    const toolbar = add?.parentElement;
    if (!menu || nativeMenu || !workspace || !add || !toolbar) return;
    const positionMenu = () => {
      const bounds = workspace.getBoundingClientRect();
      const anchor = add.getBoundingClientRect();
      const left = Math.max(8, Math.min(bounds.width - 240, anchor.left - bounds.left));
      const bottom = Math.min(bounds.bottom, window.innerHeight);
      const height = Math.max(0, bottom - toolbar.getBoundingClientRect().bottom - 6);
      workspace.style.setProperty('--workspace-menu-left', `${left}px`);
      workspace.style.setProperty('--workspace-menu-height', `${height}px`);
    };
    positionMenu();
    const observer = new ResizeObserver(positionMenu);
    observer.observe(workspace);
    observer.observe(toolbar);
    add.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    return () => {
      observer.disconnect();
      workspace.style.removeProperty('--workspace-menu-left');
      workspace.style.removeProperty('--workspace-menu-height');
    };
  }, [menu, nativeMenu]);
  return <aside ref={panel} id="eterx-side-workspace" className="eterx-side-workspace" data-expanded={state.expanded}
    aria-label="Side workspace" inert={!present || undefined} aria-hidden={!present || undefined}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      closeWorkspace();
    }}>
    <div className="eterx-workspace-resize" role="separator" aria-label="Resize side workspace" aria-controls="eterx-side-workspace" aria-orientation="vertical" aria-valuemin={Math.round(minWorkspaceWidth)} aria-valuemax={Math.round(maxWorkspaceWidth)} aria-valuenow={Math.round(Math.max(minWorkspaceWidth, Math.min(maxWorkspaceWidth, containerWidth * state.widthRatio)))} title="Drag to resize. Double-click to restore the default split." tabIndex={0}
      onDoubleClick={() => updateWorkspace(owner, { widthRatio: DEFAULT_WORKSPACE_WIDTH_RATIO, expanded: false })}
      onKeyDown={event => {
        if (event.key === 'Escape' && drag.current) {
          event.preventDefault(); event.stopPropagation();
          const { pointerId } = drag.current;
          finish(true);
          if (event.currentTarget.hasPointerCapture(pointerId)) event.currentTarget.releasePointerCapture(pointerId);
          return;
        }
        if (!['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        const parent = panel.current?.parentElement?.clientWidth;
        if (!parent) return;
        const max = parent - Math.min(320, parent * .45), min = Math.min(260, parent * .45);
        const size = event.key === 'Home' ? min : event.key === 'End' ? max : Math.max(min, Math.min(max, (panel.current?.clientWidth || parent * state.widthRatio) + (event.key === 'ArrowLeft' ? 32 : -32)));
        updateWorkspace(owner, { widthRatio: size / parent });
      }}
      onPointerDown={event => {
        const workspace = panel.current;
        const parent = workspace?.parentElement;
        if (event.button !== 0 || !workspace || !parent || drag.current) return;
        const split = getComputedStyle(parent);
        if (Number(split.getPropertyValue('--eterx-side-pane-progress')) < 1 ||
          Number(split.getPropertyValue('--eterx-side-pane-expansion')) > 0) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        const width = workspace.offsetWidth;
        const scale = workspace.getBoundingClientRect().width / width || 1;
        drag.current = { pointerId: event.pointerId, start: event.clientX, width, scale, next: width, moved: false, frame: 0 };
        workspace.dataset.workspaceResizing = 'true';
      }}
      onPointerMove={event => {
        const movement = drag.current;
        const parentWidth = panel.current?.parentElement?.clientWidth;
        if (!movement || movement.pointerId !== event.pointerId || !parentWidth) return;
        const delta = (movement.start - event.clientX) / movement.scale;
        if (!movement.moved && Math.abs(delta) < 1) return;
        movement.moved = true;
        const max = parentWidth - Math.min(320, parentWidth * .45);
        movement.next = Math.max(0, Math.min(max, movement.width + delta));
        if (!movement.frame) movement.frame = requestAnimationFrame(() => {
          movement.frame = 0;
          if (!panel.current) return;
          panel.current.parentElement?.style.setProperty('--eterx-side-pane-drag-width', `${movement.next}px`);
          panel.current.dataset.closeReady = String(movement.next < Math.min(100, Math.min(260, parentWidth * .45) / 2));
        });
      }}
      onPointerUp={event => {
        if (drag.current?.pointerId !== event.pointerId) return;
        finish();
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onPointerCancel={event => { if (drag.current?.pointerId === event.pointerId) finish(true); }}
      onLostPointerCapture={event => { if (drag.current?.pointerId === event.pointerId) finish(true); }} />
    <div className="eterx-workspace-toolbar" data-empty={!state.tabs.length}>
      
      <div ref={strip} className="eterx-workspace-tabs" role="tablist" aria-label="Workspace tabs">
        {state.tabs.map(tab => { const Icon = (tab.kind === 'changes' ? FileCodeCorner : workspaceChoices.find(choice => choice.kind === tab.kind)?.icon || FileCodeCorner); const title = resolveTabTitle(tab, chats); return <div key={tab.id} className={`eterx-workspace-tab ${state.activeId === tab.id ? 'is-active' : ''}`}><button role="tab" tabIndex={state.activeId === tab.id ? 0 : -1} aria-selected={state.activeId === tab.id} onClick={() => updateWorkspace(owner, { activeId: tab.id })} onKeyDown={event => { const index = state.tabs.indexOf(tab); if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? state.tabs.length - 1 : (index + (event.key === 'ArrowLeft' ? -1 : 1) + state.tabs.length) % state.tabs.length; updateWorkspace(owner, { activeId: state.tabs[next].id }); strip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus(); } }}><>{tab.kind === 'browser' ? <WorkspaceSiteIcon url={tab.favicon} /> : tab.kind === 'files' ? <WorkspaceFileIcon path={tab.path} /> : <Icon size={15} />}</><span>{title}</span>{tab.kind === 'chat' && tab.chatId && runningChats.has(tab.chatId) && <Loader2 size={13} className="animate-spin" />}</button><button aria-label={`Close ${title}`} onClick={() => closeWorkspaceTab(owner, tab.id)}><X size={13} /></button></div>; })}
      </div>
      {state.tabs.length > 0 && <div ref={menuRef} className="eterx-workspace-add">
        <button type="button" aria-label="Add workspace tab" aria-haspopup="menu" aria-expanded={menu} onClick={() => void toggleMenu()}><Plus size={18} /></button>
        {menu && !nativeMenu && <div className="eterx-workspace-add-menu" role="menu" aria-label="Add workspace tab" onBlur={event => {
          if (!menuRef.current?.contains(event.relatedTarget)) setMenu(false);
        }} onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            setMenu(false);
            menuRef.current?.querySelector('button')?.focus();
          } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
            const index = items.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
              : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
            items[next]?.focus();
          }
        }}>
          {menuChoices.map(({ kind, icon: Icon, title }) => <button
            type="button" role="menuitem" tabIndex={-1} key={kind} onClick={() => {
              choose(kind);
              menuRef.current?.querySelector('button')?.focus();
            }}
          >
            <Icon size={16} aria-hidden="true" />
            <span>{title}</span>
          </button>)}
        </div>}
      </div>}
      <button aria-label={state.expanded ? 'Restore split view' : 'Expand workspace'} onClick={() => updateWorkspace(owner, { expanded: !state.expanded })}>{state.expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
      <button aria-label="Hide workspace" title="Hide workspace" onClick={closeWorkspace}><PanelRightClose size={16} /></button>
    </div>
    <div className="eterx-workspace-content" role="tabpanel">
      <WorkspacePaneVisibleContext.Provider value={paneVisible}>
      {!active ? <div className="eterx-workspace-launcher eterx-scrollbar">
          <div className="eterx-workspace-launcher-grid">
            {menuChoices.map(({ kind, icon: Icon, title }) => <button type="button" key={kind} onClick={() => choose(kind)}>
              <span className="eterx-workspace-launcher-icon"><Icon size={20} aria-hidden="true" /></span>
              <span><strong>{title}</strong></span>
            </button>)}
          </div>
        </div>
        : active.kind === 'terminal' ? terminal.open && terminal.placement === 'right' ? <ChatTerminalDock chatId={owner} cwd={workspacePath} resolveCwd={resolveTerminalRoot} embedded /> : <div className="eterx-workspace-empty"><TerminalSquare size={32} /><h3>Your terminal sessions</h3><p>{terminal.open ? 'The terminal is currently docked below the chat.' : 'Open your local shell in this workspace.'}</p><button onClick={openTerminal}>Open terminal here</button></div>
        : active.kind === 'plan' ? <WorkspacePlan key={active.id} tab={active} owner={owner} ledger={liveChatLedger}
            running={active.planChatId && active.planChatId !== owner ? runningChats.has(active.planChatId)
              : planRunning && Boolean(plan && (!active.plan || planViewKey(active.plan) === planViewKey(plan)))}
            logs={active.planChatId && active.planChatId !== owner ? chats.find(chat => chat.id === active.planChatId)?.traceLogs || [] : traceLogs} />
        : active.kind === 'browser' ? <Browser key={active.id} owner={owner} tab={active} occluded={menu && !nativeMenu} onCapture={capture} />
        : active.kind === 'subagents' ? <WorkspaceSubAgents key={active.id} {...agentNavigation} onSelect={agentId => { agentNavigation.onSelect(agentId); if (state.expanded) updateWorkspace(owner, { expanded: false }); }} />
        : active.kind === 'chat' ? <SideChat key={active.id} owner={owner} tab={active} chats={chats} liveChatLedger={liveChatLedger} mainChatId={mainChatId} runningChats={runningChats} historyStatus={historyStatus} retryHistory={retryHistory} actions={actions} /> : null}
      {state.tabs.filter(tab => tab.kind === 'files' || tab.kind === 'review' || tab.kind === 'changes' || tab.kind === 'git').map(tab => <div key={tab.id} className="eterx-workspace-retained-panel" hidden={tab.id !== state.activeId}>
        {tab.kind === 'git' ? <Git development={development} owner={owner} chatId={mainChatId} tab={tab} isActive={tab.id === state.activeId} workspacePath={workspacePath} roots={folderState.roots} rootsLoading={folderState.loading} rootError={folderState.error} onAddFolder={addFolder} onOpenFile={openFile} /> : tab.kind === 'changes' ? <WorkspaceTurnChanges key={tab.changes?.id || tab.id} owner={owner} tab={tab} isActive={tab.id === state.activeId} /> : tab.kind === 'files' ? <Files owner={owner} tab={tab} isActive={tab.id === state.activeId} workspacePath={workspacePath} roots={folderState.roots} rootsLoading={folderState.loading} rootError={folderState.error} onAddFolder={addFolder} onOpenFile={openFile} />
          : <Review owner={owner} tab={tab} isActive={tab.id === state.activeId} files={reviewFiles} workspacePath={workspacePath} roots={folderState.roots} rootsLoading={folderState.loading} rootError={folderState.error} onAddFolder={addFolder} onOpenFile={openFile} />}
      </div>)}
      {state.tabs.filter(tab => tab.kind === 'workbench').map(tab => <div key={tab.id} className="eterx-workspace-retained-panel" hidden={tab.id !== state.activeId}>
        <Workbench owner={owner} chatId={tab.workbenchChatId || mainChatId} tab={tab}
          workspacePath={tab.workbenchChatId && tab.workbenchChatId !== mainChatId ? chats.find(chat => chat.id === tab.workbenchChatId)?.workspacePath : workspacePath}
          isActive={tab.id === state.activeId} onOpenConnections={onOpenConnections} />
      </div>)}
      </WorkspacePaneVisibleContext.Provider>
    </div>
  </aside>;
}
