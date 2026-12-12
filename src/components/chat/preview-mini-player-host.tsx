'use client';

import { useEffect, useLayoutEffect, useRef } from 'react';
import { previewMiniPlayerStore, usePreviewState } from '../../lib/preview-mini-player-store';
import type { DiscoveredLocalServer, PreviewEvent, PreviewSessionSnapshot } from '../../lib/preview/contracts';
import {
  ensureAgentPreviewWorkspaceTab, forgetPreviewWorkspaceTab, resolveWorkspaceOwner, setWorkspaceOpenState, useSideWorkspace,
} from '../../lib/side-workspace-store';
import { PreviewMiniPlayer } from './preview-mini-player';

export function PreviewMiniPlayerHost({
  chatId, workspaceOwner, workPanelOpen,
}: {
  chatId: string;
  workspaceOwner: string;
  workPanelOpen: boolean;
}) {
  const workspace = useSideWorkspace(workspaceOwner);
  const { chatId: activeChat } = usePreviewState();
  const current = useRef(workspace);
  current.current = workspace;
  const activeTab = workspace.tabs.find(tab => tab.id === workspace.activeId);
  const lastOpenTab = useRef<string | undefined>(undefined);

  useLayoutEffect(() => {
    lastOpenTab.current = undefined;
    previewMiniPlayerStore.activateChat(chatId, current.current.open);
  }, [chatId]);

  useLayoutEffect(() => {
    const showingBrowser = workspace.open && activeTab?.kind === 'browser';
    // Keep the floating tab available alongside files, terminals and other workspace tools.
    previewMiniPlayerStore.setSidePanelOpen(showingBrowser, lastOpenTab.current);
    lastOpenTab.current = showingBrowser ? activeTab.previewId : undefined;
  }, [workspace.open, activeTab]);

  useEffect(() => {
    const source = new EventSource('/api/preview/events?' + new URLSearchParams({ chatId }));
    const sync = (session: PreviewSessionSnapshot, focusTab: boolean, add: boolean) => {
      ensureAgentPreviewWorkspaceTab(workspaceOwner, {
        previewId: session.id, url: session.url, title: session.title, favicon: session.faviconUrl,
        runtime: session.runtime, openedBy: session.openedBy, focusTab: focusTab && current.current.open, add,
      });
    };
    let firstSnapshot = true;
    source.onmessage = message => {
      if (previewMiniPlayerStore.getSnapshot().chatId !== chatId || resolveWorkspaceOwner(workspaceOwner) !== workspaceOwner) return;
      try {
        const event = JSON.parse(message.data) as PreviewEvent;
        previewMiniPlayerStore.applyPreviewEvent(event);
        if (event.type === 'snapshot') {
          const ids = new Set(event.sessions.map(session => session.id));
          for (const tab of current.current.tabs) {
            if (tab.openedBy === 'agent' && tab.previewId && !ids.has(tab.previewId)) {
              forgetPreviewWorkspaceTab(workspaceOwner, tab.previewId);
            }
          }
          for (const session of [...event.sessions].reverse()) {
            sync(session, false, session.openedBy === 'agent' || Boolean(session.openerId));
          }
          if (firstSnapshot) {
            firstSnapshot = false;
            const revealed = event.sessions.find(session => session.revealed &&
              session.openedBy === 'agent' && session.control.owner === 'agent');
            const snapshot = previewMiniPlayerStore.getSnapshot();
            if (revealed && !current.current.open && snapshot.autoShowFloatingPreview) {
              previewMiniPlayerStore.openMiniPlayer(revealed.id);
            }
          }
        } else if (event.type === 'closed') {
          forgetPreviewWorkspaceTab(workspaceOwner, event.sessionId);
        } else if ('session' in event) {
          const reveal = event.type === 'reveal' || (event.type === 'opened' && event.reveal);
          const add = event.session.openedBy === 'agent' || Boolean(event.session.openerId) || event.type === 'reveal';
          sync(event.session, reveal, add);
        }
      } catch { /* Ignore malformed event packets. */ }
    };
    return () => source.close();
  }, [chatId, workspaceOwner]);

  useEffect(() => {
    if (!workspace.open && !workPanelOpen) return;
    const source = new EventSource('/api/preview/ports?' + new URLSearchParams({ chatId, stream: '1' }));
    source.onmessage = message => {
      try {
        const payload = JSON.parse(message.data) as { servers: DiscoveredLocalServer[] };
        if (Array.isArray(payload.servers)) previewMiniPlayerStore.setServers(chatId, payload.servers);
      } catch {}
    };
    return () => source.close();
  }, [chatId, workspace.open, workPanelOpen]);

  useEffect(() => {
    const bridge = (window as any).electronAPI;
    return bridge?.onWorkspaceBrowserEvent?.((event: { id: string; pipClosed?: boolean }) => {
      const state = previewMiniPlayerStore.getSnapshot();
      if (event.pipClosed && !state.sidePanelOpen && state.activePreviewId === event.id &&
        !state.miniPlayerOpen && state.chatId === chatId) previewMiniPlayerStore.openMiniPlayer(event.id);
    });
  }, [chatId]);

  if (activeChat !== chatId) return null;
  return <PreviewMiniPlayer onOpenInSidePanel={session => {
    ensureAgentPreviewWorkspaceTab(workspaceOwner, {
      previewId: session.id, url: session.url, title: session.title, favicon: session.faviconUrl,
      runtime: session.runtime, openedBy: session.openedBy, focusTab: true,
    });
    previewMiniPlayerStore.closeMiniPlayer(false);
    setWorkspaceOpenState(workspaceOwner, true);
  }} />;
}
