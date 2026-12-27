'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowUpLeft, Folder, Loader2, Search } from 'lucide-react';
import { MessagesCircle } from './workspace-icons';
import { PremiumEdit } from '../ui/premium-icons';
import { ChatFeed, type ChatFeedHandle } from './chat-feed';
import { ChatHistoryNotice, type ChatHistoryStatus } from './chat-history-notice';
import { ChatInput, type ChatInputProps } from '../layout/chat-input';
import type { MainAgentMode, MainAgentThinkingLevel } from '../../lib/agent/model-routing';
import { updateWorkspaceTab, type WorkspaceTab } from '../../lib/side-workspace-store';
import { FilePanelReveal } from '../../contexts/FilePanelContext';
import { Tooltip } from '../ui/tooltip';
import { useWorkspacePaneVisible } from '../ui/workspace-pane-visibility';
import { isAppVisible } from '../../lib/app-visibility';
import { readChatContextUsage } from '../../lib/chat-context-usage';
import { measureContextHistory } from '../../lib/context-usage-meter';
import { summarizeChatUsage } from '../../lib/chat-command-state';
import { selectMainContextLogs, traceBelongsToUsageChat } from '../../lib/chat-usage-scope';
import { MODEL_PROVIDER_MODE, parseModelEntryKey } from '../../lib/agent/model-selector-store';
import type { ImportedComposerModelSource } from '../../lib/imports/composer-defaults';
import { FOLDER_STORAGE_READY_EVENT } from '../../lib/client-storage';
import { useLocalDictation } from '../../lib/use-local-dictation';
import { useLiveChat, type LiveChatLedger } from '../../lib/live-chat-ledger';
import { normalizeChatAgentSelection } from '../../lib/chat-agent-selection';
import { isFeedTurnBoundary } from '../../lib/chat-feed-lifecycle';
import type { PlanImplementation } from '../../lib/task-plan-trace';
import { PlanPanelOwner } from './task-plan-card';
import { useChatMedia, useChatMediaRevision } from './chat-media';
import type { ProxyAgentControlState } from './proxy-agent-controls';
import { WorkspaceProxyControls, type WorkspaceProxyRequest } from './workspace-proxy-controls';
import type { ProxyManagerSnapshot } from '../../lib/proxy-chat-client';
import { ChatLimitRecoveryBannerSlot } from './chat-limit-recovery-controller';
export type SideChatSession = { id: string; title: string; traceLogs: any[]; rewindVersion?: number; summaryOnly?: boolean; workspacePath?: string | null; workspaceSelectionUpdatedAt?: number; modelSelection?: string; updatedAt: number; isFavorite?: boolean };
export type SideChatSettings = { modelSelection: string; selectedAgent: { agentId: string | null; agentName: string; chatMode?: boolean }; thinkingLevel: MainAgentThinkingLevel; agentMode: MainAgentMode; fastMode?: boolean; modelSource?: ImportedComposerModelSource; importedSignature?: string; workspacePath: string | null; runLocation: 'local' | 'sandbox' | 'worktree' };
export type SideChatDraft = { text: string; attachments: any[]; pinnedItems: any[]; settings: SideChatSettings };
type SideChatControls = Pick<ChatInputProps,
  'chatInstructions' | 'onCancelChatInstruction' |
  'queuedFollowUps' | 'onSendQueuedFollowUp' | 'onRemoveQueuedFollowUp' |
  'onOpenAgents' | 'onOpenProjects' | 'onOpenAgentBuilder' | 'onOpenPet' | 'onOpenSettingsTab' |
  'onPlanModeChange' | 'onSwarmModeChange' | 'onCompact' | 'compacting' |
  'isNetworkPaused' | 'onNetworkPausedAction' | 'proxyEnabled' | 'onProxyToggle' |
  'liveState' | 'hasBackgroundLiveSession' | 'liveError' | 'onLiveStop' | 'onLiveSendText' |
  'liveOutputText' | 'liveInputText' | 'liveVolumeStore' | 'liveMicVolume' | 'liveModelVolume' | 'liveActiveTool' |
  'isMicMuted' | 'onToggleMicMute' | 'isSpeakerMuted' | 'onToggleSpeakerMute'
>;
export type SideChatActions = {
  rewind?: (messageKey: string, id: string) => void;
  hydrate: (id: string) => Promise<void>;
  getHistoryStatus: (id: string) => ChatHistoryStatus;
  draft: (id: string) => SideChatDraft;
  saveDraft: (id: string, draft: SideChatDraft, persist?: boolean) => void;
  controls: (id: string, settings: SideChatSettings) => SideChatControls;
  proxyControls: (id: string, settings: SideChatSettings) => ProxyAgentControlState;
  loadProxy: (id: string) => Promise<ProxyManagerSnapshot>;
  syncProxyModel: (id: string) => Promise<void>;
  sendProxy: (id: string, request: WorkspaceProxyRequest, onProgress: (event: { text?: string }) => void) => Promise<void>;
  refreshProxyRun: (id: string) => Promise<void>;
  workspace: (id: string, path: string | null, runLocation: SideChatSettings['runLocation']) => void;
  openMain: (id: string) => void;
  send: (id: string, text: string, attachments: any[], settings: SideChatSettings, pinnedItems: any[], planImplementation?: PlanImplementation) => Promise<boolean | void>;
  stop: (id: string) => Promise<boolean>;
  answer: (id: string, timestamp: number, answer: string | null, responseKey?: string) => void;
  read: (id: string) => void;
  startLive?: (id: string, settings: SideChatSettings) => void;
};
const emptyLogs: any[] = [];
const ignore = () => {};

const Conversation = memo(function Conversation({ id, tabId, workspaceOwner, chat, running, actions, autoFocusRequest = 0 }: { id: string; tabId: string; workspaceOwner: string; chat?: SideChatSession; running: boolean; actions: SideChatActions; autoFocusRequest?: number }) {
  const actionsRef = useRef(actions); actionsRef.current = actions;
  const initial = useRef<SideChatDraft | null>(null);
  if (!initial.current) initial.current = actions.draft(id);
  const latest = useRef(initial.current);
  const edited = useRef(false);
  const alive = useRef(true);
  const [text, setTextState] = useState(initial.current.text);
  const textRef = useRef(initial.current.text);
  const [textRevision, setTextRevision] = useState(0);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [attachments, setAttachmentsState] = useState<any[]>(initial.current.attachments);
  const [pinnedItems, setPinnedItemsState] = useState<any[]>(initial.current.pinnedItems);
  const [settings, setSettingsState] = useState(initial.current.settings);
  const saveDraft = useCallback((draft: SideChatDraft, persist = true) => {
    edited.current = true;
    latest.current = draft;
    actionsRef.current.saveDraft(id, draft, persist);
  }, [id]);
  const setText = useCallback((value: string | ((previous: string) => string)) => {
    if (draftTimer.current !== null) clearTimeout(draftTimer.current);
    draftTimer.current = null;
    const current = alive.current ? latest.current : actionsRef.current.draft(id);
    const next = typeof value === 'function' ? value(current.text) : value;
    textRef.current = next;
    saveDraft({ ...current, text: next });
    if (alive.current) {
      setTextState(next);
      setTextRevision(revision => revision + 1);
    }
  }, [id, saveDraft]);
  const setAttachments = useCallback((value: any[] | ((previous: any[]) => any[])) => {
    const current = alive.current ? latest.current : actionsRef.current.draft(id);
    const next = typeof value === 'function' ? value(current.attachments) : value;
    saveDraft({ ...current, attachments: next });
    if (alive.current) setAttachmentsState(next);
  }, [id, saveDraft]);
  const setPinnedItems = useCallback((value: any[] | ((previous: any[]) => any[])) => {
    const current = alive.current ? latest.current : actionsRef.current.draft(id);
    const next = typeof value === 'function' ? value(current.pinnedItems) : value;
    saveDraft({ ...current, pinnedItems: next });
    if (alive.current) setPinnedItemsState(next);
  }, [id, saveDraft]);
  const updateSettings = useCallback((patch: Partial<SideChatSettings>) => {
    const current = alive.current ? latest.current : actionsRef.current.draft(id);
    const next = { ...current.settings, ...patch };
    saveDraft({ ...current, settings: next });
    if (alive.current) setSettingsState(next);
  }, [id, saveDraft]);
  const restoreDraft = useCallback(() => {
    if (!alive.current) return;
    const draft = actionsRef.current.draft(id);
    if (edited.current) {
      if (latest.current.settings.modelSource === 'user') return;
      const prev = latest.current.settings;
      if (
        prev.modelSelection === draft.settings.modelSelection
        && prev.thinkingLevel === draft.settings.thinkingLevel
        && prev.fastMode === draft.settings.fastMode
        && prev.agentMode === draft.settings.agentMode
        && prev.modelSource === draft.settings.modelSource
        && prev.importedSignature === draft.settings.importedSignature
      ) return;
      const nextSettings = {
        ...prev,
        modelSelection: draft.settings.modelSelection,
        thinkingLevel: draft.settings.thinkingLevel,
        fastMode: draft.settings.fastMode,
        agentMode: draft.settings.agentMode,
        modelSource: draft.settings.modelSource,
        importedSignature: draft.settings.importedSignature,
      };
      latest.current = { ...latest.current, settings: nextSettings };
      setSettingsState(nextSettings);
      return;
    }
    latest.current = draft;
    textRef.current = draft.text;
    setTextState(draft.text);
    setTextRevision(revision => revision + 1);
    setAttachmentsState(draft.attachments);
    setPinnedItemsState(draft.pinnedItems);
    setSettingsState(draft.settings);
  }, [id]);
  const workspaceRevision = chat?.workspaceSelectionUpdatedAt;
  useEffect(() => {
    if (!workspaceRevision) return;
    const { workspacePath, runLocation } = actionsRef.current.draft(id).settings;
    const draft = latest.current;
    if (draft.settings.workspacePath === workspacePath && draft.settings.runLocation === runLocation) return;
    const nextSettings = { ...draft.settings, workspacePath, runLocation };
    latest.current = { ...draft, settings: nextSettings };
    setSettingsState(nextSettings);
  }, [id, workspaceRevision]);
  const [error, setError] = useState('');
  const hasChat = Boolean(chat);
  const ownedLogs = useMemo(() => chat?.summaryOnly ? emptyLogs : (chat?.traceLogs || emptyLogs).filter(log =>
    traceBelongsToUsageChat(log, id)
  ), [chat?.traceLogs, chat?.summaryOnly, id]);
  const historyStatus = hasChat && (!running || chat?.summaryOnly) && ownedLogs.length === 0 ? actions.getHistoryStatus(id) : 'ready';
  const historyLoading = historyStatus === 'loading' || Boolean(chat?.summaryOnly && historyStatus !== 'unavailable');
  const paneVisible = useWorkspacePaneVisible();
  const [sending, setSending] = useState(false);
  const [showBottom, setShowBottom] = useState(false);
  const handleFeedScroll = useCallback((node: HTMLDivElement) => {
    setShowBottom(node.scrollHeight - node.scrollTop - node.clientHeight > 100);
  }, []);
  const chatFeedRef = useRef<ChatFeedHandle>(null);
  const rewind = useCallback((messageKey: string) => {
    if (draftTimer.current !== null) {
      clearTimeout(draftTimer.current);
      draftTimer.current = null;
      actionsRef.current.saveDraft(id, latest.current);
    }
    actionsRef.current.rewind?.(messageKey, id);
  }, [id]);
  const submitLock = useRef(false);
  const submitSequence = useRef(0);
  const publishDraft = useCallback((value: string) => {
    textRef.current = value;
    // Publish the owner immediately for Send/navigation, without rerendering
    // the main chat or serializing every draft on each keystroke.
    saveDraft({ ...latest.current, text: value }, false);
    if (draftTimer.current !== null) clearTimeout(draftTimer.current);
    // Keep keystrokes local to the textarea; the feed and context meter only
    // need a draft snapshot after typing pauses. Send reads the ref immediately.
    draftTimer.current = setTimeout(() => {
      draftTimer.current = null;
      setTextState(textRef.current);
      actionsRef.current.saveDraft(id, latest.current);
    }, 180);
  }, [id, saveDraft]);
  const dictation = useLocalDictation({
    getOwner: () => paneVisible ? id : null,
    getText: () => textRef.current,
    onText: value => {
      publishDraft(value);
      setTextState(value);
      setTextRevision(revision => revision + 1);
    },
    onError: setError,
  });
  const updateTextDraft = useCallback((value: string) => {
    dictation.reset(value);
    publishDraft(value);
  }, [dictation.reset, publishDraft]);
  const answerQuestion = useCallback((timestamp: number, answer: string | null, responseKey?: string) => {
    actionsRef.current.answer(id, timestamp, answer, responseKey);
  }, [id]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (draftTimer.current !== null) {
        clearTimeout(draftTimer.current);
        draftTimer.current = null;
        actionsRef.current.saveDraft(id, latest.current);
      }
    };
  }, [id]);
  const reloadHistory = useCallback(() => {
    void actionsRef.current.hydrate(id).then(restoreDraft);
  }, [id, restoreDraft]);
  useEffect(() => {
    if (!hasChat) return;
    reloadHistory();
    actionsRef.current.read(id);
  }, [id, hasChat, reloadHistory]);
  useEffect(() => { if (running) { submitLock.current = false; setSending(false); } }, [running]);
  const submit = () => {
    const current = { ...latest.current, text: textRef.current };
    if (dictation.phase === 'finishing' || historyLoading || submitLock.current || (!current.text.trim() && !current.attachments.length)) return;
    dictation.stop();
    const sequence = ++submitSequence.current;
    submitLock.current = true; setSending(true); setError(''); setText(''); setAttachments([]);
    void actionsRef.current.send(id, current.text, current.attachments, current.settings, current.pinnedItems).then(accepted => {
      if (accepted === false) throw new Error('Message was not accepted. Your draft has been restored.');
    }).catch(error => {
      setText(value => value || current.text);
      setAttachments(value => value.length ? value : current.attachments);
      if (alive.current) setError(String(error.message || error));
    }).finally(() => { if (sequence === submitSequence.current) { submitLock.current = false; if (alive.current) setSending(false); } });
  };
  const [contextSettingsRevision, setContextSettingsRevision] = useState(0);
  useEffect(() => {
    const refreshSettings = () => { restoreDraft(); setContextSettingsRevision(revision => revision + 1); };
    const refreshFocus = () => { restoreDraft(); };
    const events = ['eterx-settings-updated', FOLDER_STORAGE_READY_EVENT, 'eterx-folder-storage-updated'];
    events.forEach(event => window.addEventListener(event, refreshSettings));
    window.addEventListener('focus', refreshFocus);
    return () => {
      events.forEach(event => window.removeEventListener(event, refreshSettings));
      window.removeEventListener('focus', refreshFocus);
    };
  }, [restoreDraft]);
  const controls = actions.controls(id, settings);
  const proxyControls = actions.proxyControls(id, settings);
  const [proxyConnectionError, setProxyConnectionError] = useState('');
  const [proxyConnectionRevision, setProxyConnectionRevision] = useState(0);
  const proxyDiscoveredChatRef = useRef<string | null>(null);
  const proxyDiscoveredEnabledRef = useRef<boolean | null>(null);
  const proxyConnectKeyRef = useRef<{ id: string; modelSelection: string; revision: number } | null>(null);
  useEffect(() => {
    if (!paneVisible) return;
    let cancelled = false;
    let connecting = false;
    const isInitialDiscovery = proxyDiscoveredChatRef.current !== id;
    const lastKey = proxyConnectKeyRef.current;
    const modelChanged = lastKey?.id === id && lastKey.modelSelection !== settings.modelSelection;
    const revisionChanged = lastKey?.id === id && lastKey.revision !== proxyConnectionRevision;
    const needsSync = isInitialDiscovery || revisionChanged || (proxyControls.enabled && (modelChanged || proxyDiscoveredEnabledRef.current !== true));
    proxyConnectKeyRef.current = { id, modelSelection: settings.modelSelection, revision: proxyConnectionRevision };
    const connect = async (force = false) => {
      if (cancelled || connecting || (!force && !isAppVisible())) return;
      connecting = true;
      try {
        const snapshot = await actionsRef.current.loadProxy(id);
        if (cancelled) return;
        proxyDiscoveredChatRef.current = id;
        proxyDiscoveredEnabledRef.current = snapshot.control?.enabled === true;
        await actionsRef.current.syncProxyModel(id);
        if (cancelled) return;
        if (snapshot.context?.run?.runId || snapshot.context?.run?.status === 'running') {
          await actionsRef.current.refreshProxyRun(id);
        }
        if (!cancelled) setProxyConnectionError('');
      } catch (failure) {
        if (!cancelled && proxyControls.enabled) {
          setProxyConnectionError(failure instanceof Error ? failure.message : 'Could not connect to Proxy.');
        }
      } finally { connecting = false; }
    };
    if (needsSync) void connect(isInitialDiscovery);
    const refresh = () => {
      if (proxyControls.enabled) void connect();
    };
    const refreshStorage = () => { void connect(); };
    const events = ['focus', 'eterx-settings-updated'];
    events.forEach(event => window.addEventListener(event, refresh));
    window.addEventListener(FOLDER_STORAGE_READY_EVENT, refreshStorage);
    return () => {
      cancelled = true;
      events.forEach(event => window.removeEventListener(event, refresh));
      window.removeEventListener(FOLDER_STORAGE_READY_EVENT, refreshStorage);
    };
  }, [id, settings.modelSelection, proxyConnectionRevision, proxyControls.enabled, paneVisible]);
  const taskTracker = useMemo(() => {
    let earlierTurn = false;
    for (let index = ownedLogs.length - 1; index >= 0; index--) {
      const log = ownedLogs[index];
      if (log?.type === 'task_plan' && !log.subAgentId && !log.subAgentChatId && !log.auxiliaryRuntime) {
        if (earlierTurn && log.status !== 'proposed') return null;
        return { ...log, steps: Array.isArray(log.steps) ? log.steps : [] };
      }
      if (isFeedTurnBoundary(log)) earlierTurn = true;
    }
    return null;
  }, [ownedLogs]);
  const attachmentRevision = useChatMediaRevision(ownedLogs, controls.queuedFollowUps);
  const { items: chatMedia } = useChatMedia(chat ? id : null, attachmentRevision, false);
  const chatUsage = useMemo(() => summarizeChatUsage(ownedLogs), [ownedLogs]);
  const contextLogs = useMemo(() => selectMainContextLogs(ownedLogs, id), [ownedLogs, id]);
  const contextHistory = useMemo(() => measureContextHistory(contextLogs), [contextLogs]);
  const contextUsage = useMemo(() => {
    if (!ownedLogs.length) return null;
    return readChatContextUsage({
      logs: contextLogs,
      history: contextHistory,
      chatId: id,
      draft: text,
      chatInstructions: controls.chatInstructions,
      selectedModel: parseModelEntryKey(settings.modelSelection),
      running,
    });
  }, [ownedLogs, contextLogs, contextHistory, controls.chatInstructions, id, running, settings.modelSelection, text, contextSettingsRevision]);
  const scrollBottom = () => chatFeedRef.current?.scrollToLatest();
  const selectWorkspace = (workspacePath: string | null, runLocation: SideChatSettings['runLocation']) => {
    actionsRef.current.workspace(id, workspacePath, runLocation);
    updateSettings({ workspacePath, runLocation });
  };
  const startLive = () => {
    dictation.stop();
    if (actionsRef.current.startLive) actionsRef.current.startLive(id, latest.current.settings);
    else actionsRef.current.openMain(id);
  };
  return <FilePanelReveal value={() => actions.openMain(id)}><div className="eterx-conversation-layout eterx-workspace-side-layout">
    {proxyControls.enabled && <WorkspaceProxyControls key={id} chatId={id} controls={proxyControls} load={() => actionsRef.current.loadProxy(id)} send={(request, onProgress) => actionsRef.current.sendProxy(id, request, onProgress)} refreshRun={() => actionsRef.current.refreshProxyRun(id)}
      onVoiceSettings={controls.onOpenSettingsTab && (() => controls.onOpenSettingsTab?.('voice'))} />}
    <div className="eterx-workspace-side-conversation eterx-conversation-pane">
    {historyStatus === 'unavailable' && (
      <ChatHistoryNotice status={historyStatus} conversation onRetry={reloadHistory} className="shrink-0 px-3.5 py-2 text-[var(--ws-muted)]" />
    )}
    {proxyControls.enabled && proxyConnectionError && <div className="eterx-workspace-inline-error" role="alert">{proxyConnectionError}<button onClick={() => setProxyConnectionRevision(revision => revision + 1)}>Retry Proxy connection</button></div>}
    {error && <div className="eterx-workspace-inline-error" role="alert">{error}</div>}
    <ChatFeed ref={chatFeedRef} workspaceOwner={workspaceOwner} scrollContainerId={`side-chat-${tabId}`} traceLogs={ownedLogs} chatId={id}
      isThinking={running || sending} setSidebarOpen={ignore} sidebarOpen={false} onScrollPositionChange={handleFeedScroll}
      isCompressed workspacePath={settings.workspacePath} onEditUserMessage={setText} onRewind={actions.rewind ? rewind : undefined}
      rewindDisabled={!!controls.compacting} onAnswerAskUser={answerQuestion} media={chatMedia} liveState={controls.liveState}
      isConversationLoading={historyLoading} conversationLoadingLabel="Loading conversation…" modelSelection={settings.modelSelection} />
    <ChatInput
      {...controls}
      compacting={Boolean(controls.compacting || contextUsage?.compactionInProgress)}
      inputValue={text}
      inputValueRevision={textRevision}
      onInputValueChange={updateTextDraft}
      setInputValue={setText}
      isThinking={running || sending}
      canStop={running}
      dictation={dictation}
      toggleSpeech={() => void dictation.toggle()}
      showVoiceControls
      showComposerControls
      allowModelSelectionWhileThinking
      contextUsage={contextUsage}
      chatUsage={chatUsage}
      taskTracker={taskTracker}
      onImplementPlan={historyLoading || sending || running ? undefined : reference => actions.send(id, 'Please implement the plan.', [], latest.current.settings, latest.current.pinnedItems, reference)}
      chatTitle={chat?.title || 'New side chat'}
      onLiveStart={startLive}
      handleSend={submit}
      handleSteer={submit}
      handleStop={() => actions.stop(id)}
      attachments={attachments}
      setAttachments={setAttachments}
      pinnedItems={pinnedItems}
      setPinnedItems={setPinnedItems}
      chatMedia={chatMedia}
      greeting=""
      traceLogsLength={Math.max(1, ownedLogs.length)}
      activeChatId={id}
      isCompressed
      modelSelectionScope="surface"
      chatModelSelection={settings.modelSelection}
      onModelSelectionChange={modelSelection => {
        const entry = parseModelEntryKey(modelSelection);
        updateSettings({ modelSelection, modelSource: 'user', agentMode: entry ? MODEL_PROVIDER_MODE[entry.provider] : latest.current.settings.agentMode });
      }}
      fastMode={settings.fastMode}
      onFastModeChange={fastMode => updateSettings({ fastMode, ...(fastMode !== undefined ? { modelSource: 'user' } : {}) })}
      selectedAgent={settings.selectedAgent.agentId}
      selectedAgentName={settings.selectedAgent.agentName}
      chatMode={settings.selectedAgent.chatMode}
      onAgentChange={(agentId, agentName, chatMode) => updateSettings({ selectedAgent: normalizeChatAgentSelection({ agentId, agentName, chatMode }) })}
      thinkingLevel={settings.thinkingLevel}
      onThinkingLevelChange={(thinkingLevel, userInitiated) => updateSettings({ thinkingLevel, ...(userInitiated ? { modelSource: 'user' } : {}) })}
      agentMode={settings.agentMode}
      onModeChange={agentMode => updateSettings({ agentMode })}
      workspacePath={settings.workspacePath}
      workspaceOwnerId={id}
      onWorkspaceChange={selectWorkspace}
      runLocation={settings.runLocation}
      onProxyToggle={async () => {
        try { await controls.onProxyToggle?.(); }
        catch (error) { if (alive.current) setError(error instanceof Error ? error.message : String(error)); }
        finally { if (alive.current) setContextSettingsRevision(revision => revision + 1); }
      }}
      showScrollBottom={showBottom}
      onScrollToBottom={scrollBottom}
      topBanner={
        <ChatLimitRecoveryBannerSlot
          chatId={id}
          onManageSubscription={provider => controls.onOpenSettingsTab?.('subscription', provider)}
          onManageApiKeys={() => controls.onOpenSettingsTab?.('api')}
        />
      }
      autoFocusRequest={autoFocusRequest}
    />
  </div></div></FilePanelReveal>;
});

export function WorkspaceSideChat({ owner, tab, chats, liveChatLedger, mainChatId, runningChats, historyStatus, retryHistory, actions }: {
  owner: string;
  tab: WorkspaceTab;
  chats: SideChatSession[];
  liveChatLedger?: LiveChatLedger;
  mainChatId: string | null;
  runningChats: Set<string>;
  historyStatus: ChatHistoryStatus;
  retryHistory: () => void;
  actions: SideChatActions;
}) {
  const [search, setSearch] = useState('');
  const [autoFocusSelection, setAutoFocusSelection] = useState({ chatId: '', request: 0 });
  const history = tab.chatHistory || (tab.chatId ? ['', tab.chatId] : ['']);
  const position = tab.chatPosition ?? history.length - 1;
  const liveChat = useLiveChat(liveChatLedger, tab.chatId || '');
  const current = liveChatLedger ? liveChat : chats.find(chat => chat.id === tab.chatId);
  const selected = tab.chatId && tab.chatId !== mainChatId ? tab.chatId : null;
  const query = search.trim().toLowerCase();
  const matchingChats = selected ? [] : chats.filter(chat => chat.id !== mainChatId && chat.title.toLowerCase().includes(query));
  const select = (id: string) => {
    const nextHistory = [...history.slice(0, position + 1), id];
    updateWorkspaceTab(owner, tab.id, { chatId: id || undefined, title: id ? chats.find(item => item.id === id)?.title || 'New side chat' : 'Side chat', chatHistory: nextHistory, chatPosition: nextHistory.length - 1 });
    if (id) setAutoFocusSelection(previous => ({ chatId: id, request: previous.request + 1 }));
  };
  const navigate = (offset: number) => {
    const next = position + offset;
    if (next < 0 || next >= history.length) return;
    const id = history[next];
    updateWorkspaceTab(owner, tab.id, { chatId: id || undefined, title: id ? chats.find(chat => chat.id === id)?.title || 'New side chat' : 'Side chat', chatHistory: history, chatPosition: next });
    if (id) setAutoFocusSelection(previous => ({ chatId: id, request: previous.request + 1 }));
  };
  return <div className="eterx-workspace-side-chat">
    <div className="eterx-workspace-chat-navigation">
      <button aria-label="Back in side chat" disabled={position <= 0} onClick={() => navigate(-1)}><ArrowLeft size={16} /></button>
      <button aria-label="Forward in side chat" disabled={position >= history.length - 1} onClick={() => navigate(1)}><ArrowRight size={16} /></button>
      <button className="eterx-workspace-chat-title" onClick={() => selected && select('')}><MessagesCircle size={15} /><span>{selected ? current?.title || 'New side chat' : 'Conversations'}</span>{selected && runningChats.has(selected) && <Loader2 size={14} className="animate-spin" />}</button>
      <Tooltip text="New side chat"><button aria-label="New side chat" onClick={() => select(crypto.randomUUID())}><PremiumEdit className="w-4 h-4 text-current" strokeWidth={1.8} /></button></Tooltip>
      {selected && current && <Tooltip text="Open in main chat"><button aria-label="Open conversation in main chat" onClick={() => actions.openMain(selected)}><ArrowUpLeft size={17} /></button></Tooltip>}
    </div>
    {selected ? <PlanPanelOwner.Provider value={owner}><Conversation key={JSON.stringify([selected, current?.rewindVersion])} id={selected} tabId={tab.id} workspaceOwner={selected} chat={current} running={runningChats.has(selected)} actions={actions} autoFocusRequest={autoFocusSelection.chatId === selected ? autoFocusSelection.request : current?.rewindVersion || 0} /></PlanPanelOwner.Provider> : <div className="eterx-workspace-chat-picker">
      <div className="eterx-workspace-search"><Search size={16} /><input aria-label="Search conversations" placeholder="Find a conversation…" value={search} onChange={event => setSearch(event.target.value)} /></div>
      <div className="eterx-workspace-chat-list eterx-scrollbar">
        {matchingChats.map(chat => (
          <button key={chat.id} onClick={() => select(chat.id)} className="eterx-workspace-chat-row">
            <MessagesCircle size={17} /><span><strong>{chat.title}</strong></span>
            {chat.workspacePath && <span className="eterx-workspace-chat-folder" title={chat.workspacePath}><Folder size={12} /><span>{chat.workspacePath.split(/[\\/]/).filter(Boolean).pop()}</span></span>}
            {runningChats.has(chat.id) ? <Loader2 size={15} className="motion-safe:animate-spin" /> : <span className="eterx-workspace-chat-time">{new Date(chat.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>}
          </button>
        ))}
        {matchingChats.length === 0 && (historyStatus !== 'ready' ? (
          <ChatHistoryNotice status={historyStatus} onRetry={retryHistory} className="justify-center px-3 py-6 text-[var(--ws-muted)]" />
        ) : (
          <div className="eterx-workspace-empty"><p>No conversations found.</p><button onClick={() => select(crypto.randomUUID())}>Start a side chat</button></div>
        ))}
      </div>
    </div>}
  </div>;
}
