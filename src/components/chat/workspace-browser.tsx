'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  CircleUserRound,
  CodeXml,
  Cookie,
  Laptop,
  LockKeyhole,
  Minus,
  Moon,
  Plus,
  Sun,
  SunMoon,
  ZoomIn,
  ArrowUpRight,
  Check,
  Crosshair,
  ExternalLink,
  Globe,
  Loader2,
  Monitor,
  MoreHorizontal,
  PictureInPicture2,
  Radio,
  RotateCw,
  ScanLine,
  Search,
  Smartphone,
  Square,
  Tablet,
  Video,
  X,
} from 'lucide-react';
import { addWorkspaceTab, setWorkspaceOpenState, updateWorkspaceTab, waitForWorkspacePreviewTransfer, type WorkspaceTab } from '../../lib/side-workspace-store';
import { Tooltip } from '../ui/tooltip';
import { useWorkspacePaneVisible } from '../ui/workspace-pane-visibility';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';
import {
  BROWSER_HISTORY_KEY,
  clearBrowserHistory,
  loadBrowserHistory,
  readBrowserHistory,
  recordBrowserHistory,
  type BrowserHistoryItem,
} from '../../lib/browser-history';
import { FOLDER_STORAGE_READY_EVENT } from '../../lib/client-storage';
import { previewMiniPlayerStore, useLocalServerDiscovery, usePreviewSelector } from '../../lib/preview-mini-player-store';
import {
  PREVIEW_VIEWPORT_PRESETS,
  type PreviewColorScheme,
  type DiscoveredLocalServer,
  type PreviewRuntime,
  type PreviewSessionSnapshot,
  type PreviewViewportPreset,
} from '../../lib/preview/contracts';
import { PreviewEmptyState } from './preview-empty-state';
import { previewDownloadUrl, previewJson } from '../../lib/preview-client';
import { ServerBrowserSurface, type PreviewAnnotation } from './server-browser-surface';

type BrowserState = {
  url: string;
  title: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  zoom?: number;
  colorScheme?: PreviewColorScheme;
  preset?: PreviewViewportPreset;
  error: string;
};

export type BrowserCapture = { filePath: string; filename: string; dataUrl: string; url: string; annotation?: string };

const initial: BrowserState = { url: '', title: '', loading: false, canGoBack: false, canGoForward: false, error: '' };

function address(value: string) {
  const input = value.trim();
  if (/^https?:\/\//i.test(input)) return input;
  if (/^:\d{1,5}(?:[/?#]|$)/.test(input)) return 'http://localhost' + input;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(input)) return `http://${input}`;
  if (/^[^\s/:]+\.[^\s/]+(?::\d+)?(?:\/.*)?$/.test(input)) return `https://${input}`;
  if (/^[a-z][\w+.-]*:/i.test(input)) throw new Error('Use an HTTP or HTTPS address.');
  return `https://www.google.com/search?q=${encodeURIComponent(input)}`;
}

export function BrowserFavicon({ url }: { url?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [url]);
  return url && /^https?:\/\//i.test(url) && !failed ? (
    <img className="eterx-workspace-favicon" src={url} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
  ) : (
    <Globe size={16} />
  );
}

export function WorkspaceBrowser({
  owner,
  tab,
  occluded,
  onCapture,
}: {
  owner: string;
  tab: WorkspaceTab;
  occluded: boolean;
  onCapture: (capture: BrowserCapture, tabId: string) => Promise<void>;
}) {
  const workspaceVisible = useWorkspacePaneVisible();
  const api = typeof window !== 'undefined' ? (window as any).electronAPI : undefined;
  const hasDesktopRuntime = Boolean(api?.workspaceBrowserCreate);

  const previewChat = usePreviewSelector(snapshot => snapshot.chatId);
  const defaultRuntime = usePreviewSelector(snapshot => snapshot.defaultPreviewRuntime);
  const runtime: PreviewRuntime = hasDesktopRuntime &&
    (tab.browserRuntime === 'desktop' || (!tab.browserRuntime && defaultRuntime !== 'server'))
    ? 'desktop' : 'server';
  const serverSessionId = runtime === 'server' && tab.previewId ? tab.previewId : 'srv_' + tab.id;
  const serverSession = usePreviewSelector(snapshot => snapshot.chatId === owner
    ? snapshot.sessions.find(session => session.id === serverSessionId) : undefined);
  const serverPointer = usePreviewSelector(snapshot => snapshot.recentPointers[serverSessionId]);
  const servers = usePreviewSelector(snapshot => snapshot.chatId === owner ? snapshot.servers : undefined);
  const viewerId = useRef<string | undefined>(undefined);

  const [state, setState] = useState<BrowserState>(initial);
  const [value, setValue] = useState(tab.url || '');
  const [ready, setReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const lastURL = useRef('');
  const lastRequestedUrl = useRef('');
  const lastHistoryUrl = useRef('');
  const nativeRegistered = useRef('');
  const viewport = useRef<HTMLDivElement>(null);
  const viewportFlags = useRef({ url: '', error: '', overlay: false });
  const scheduleViewport = useRef<() => void>(undefined);
  const frameReady = useRef<(revision: number) => void>(undefined);
  const [pageFrame, setPageFrame] = useState<{ source: string; revision: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [history, setHistory] = useState<BrowserHistoryItem[]>([]);
  const [suggestions, setSuggestions] = useState(false);
  const [keywords, setKeywords] = useState<string[]>([]);
  const [selectedSuggestion, setSelectedSuggestion] = useState(-1);
  const [capturing, setCapturing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [captureError, setCaptureError] = useState('');
  const [pickingElement, setPickingElement] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const optionsRef = useRef<HTMLDivElement>(null);
  const [changing, setChanging] = useState(false);
  const [section, setSection] = useState<'main' | 'device' | 'profiles' | 'clear'>('main');
  const [confirmOrigin, setConfirmOrigin] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!moreOpen) { setConfirmOrigin(''); setSection('main'); return; }
    const outside = (event: PointerEvent) => {
      if (!optionsRef.current?.contains(event.target as Node)) setMoreOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
    };
  }, [moreOpen]);
  useLayoutEffect(() => {
    if (!moreOpen) return;
    const menu = optionsRef.current?.querySelector<HTMLElement>('.eterx-browser-more-menu');
    if (!menu) return;
    menu.scrollTop = 0;
    const initialFocus = menu.querySelector('input') || menu.querySelector<HTMLElement>('button:enabled');
    initialFocus?.focus({ preventScroll: true });
  }, [moreOpen, section]);
  useEffect(() => { if (occluded || !workspaceVisible) { setMoreOpen(false); setSuggestions(false); } }, [occluded, workspaceVisible]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 3500);
    return () => clearTimeout(timer);
  }, [notice]);
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [profile, setProfile] = useState('');
  const [serverOpening, setServerOpening] = useState(false);
  const [serverError, setServerError] = useState('');
  const showingLocalServers = runtime === 'server'
    ? !serverSession || serverSession.url === 'about:blank' || !!serverError || !!state.error
    : !!state.error || !state.url;
  useLocalServerDiscovery(owner, workspaceVisible && showingLocalServers);
  const [zoom, setZoom] = useState(serverSession?.zoom ?? 1);
  const [colorScheme, setColorScheme] = useState<PreviewColorScheme>(serverSession?.colorScheme ?? 'system');
  const [viewportPreset, setViewportPreset] = useState<PreviewViewportPreset>(
    serverSession?.viewport.preset ?? 'desktop',
  );
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    let disposed = false;
    const refresh = () => {
      if (!disposed) setHistory(readBrowserHistory());
    };
    const changed = (event: Event) => {
      if ((event as CustomEvent).detail?.key === BROWSER_HISTORY_KEY) refresh();
    };
    void loadBrowserHistory().then(refresh);
    window.addEventListener('eterx-folder-storage-updated', changed);
    window.addEventListener(FOLDER_STORAGE_READY_EVENT, refresh);
    return () => {
      disposed = true;
      window.removeEventListener('eterx-folder-storage-updated', changed);
      window.removeEventListener(FOLDER_STORAGE_READY_EVENT, refresh);
    };
  }, []);

  useEffect(() => {
    if (runtime === 'desktop') {
      if (state.zoom !== undefined) setZoom(state.zoom);
      if (state.colorScheme) setColorScheme(state.colorScheme);
      if (state.preset) setViewportPreset(state.preset);
      return;
    }
    setReady(true);
    if (!serverSession) return;
    const url = serverSession.url === 'about:blank' ? '' : serverSession.url;
    setState({
      url, title: serverSession.title, favicon: serverSession.faviconUrl,
      loading: serverSession.navStatus === 'loading', canGoBack: serverSession.canGoBack,
      canGoForward: serverSession.canGoForward, error: serverSession.errorMessage || '',
    });
    setZoom(serverSession.zoom);
    setColorScheme(serverSession.colorScheme);
    setViewportPreset(serverSession.viewport.preset);
    if (lastURL.current !== url) {
      lastURL.current = url;
      if (document.activeElement !== input.current && url) setValue(url);
    }
    if (!serverSession.incognito && serverSession.navStatus === 'ready' && /^https?:\/\//i.test(url) && lastHistoryUrl.current !== url) {
      lastHistoryUrl.current = url;
      void recordBrowserHistory({ url, title: serverSession.title, favicon: serverSession.faviconUrl, visitedAt: Date.now() });
    }
  }, [runtime, serverSession, state.zoom, state.preset, state.colorScheme]);

  useEffect(() => {
    if (runtime !== 'server' || serverSession || !tab.url || tab.browserNavigation || previewChat !== owner) return;
    // Links opened in an existing browser tab carry their own navigation request.
    if (!lastURL.current) {
      lastURL.current = tab.url;
      void command('navigate', tab.url);
    }
  }, [runtime, serverSession?.id, tab.id, tab.url, tab.browserNavigation, owner, previewChat]);

  // Desktop Electron WebContentsView lifecycle
  useEffect(() => {
    if (runtime !== 'desktop') {
      api?.workspaceBrowserBounds?.(tab.id, null);
      return;
    }
    setReady(false);
    if (!api?.workspaceBrowserCreate) return;
    let disposed = false;
    const receive = (event: BrowserState & { id: string; openUrl?: string; focusAddress?: boolean }) => {
      if (event.id !== tab.id || disposed) return;
      if (event.openUrl) return;
      if (event.focusAddress) {
        input.current?.focus();
        input.current?.select();
        return;
      }
      if (typeof event.url !== 'string') return;
      setState((previous) =>
        Object.keys(event).every((key) => key === 'id' || event[key as keyof BrowserState] === previous[key as keyof BrowserState])
          ? previous
          : event,
      );
      if (event.url && /^https?:\/\//i.test(event.url)) {
        if (lastURL.current !== event.url) {
          lastURL.current = event.url;
          if (document.activeElement !== input.current) setValue(event.url);
        }
        if (!event.loading && !event.error) {
          const signature = JSON.stringify([event.url, event.title, event.favicon, owner]);
          if (nativeRegistered.current !== signature) {
            nativeRegistered.current = signature;
            void registerDesktop(event).catch(() => { nativeRegistered.current = ''; });
          }
        }
      }
    };
    const unsubscribe = api.onWorkspaceBrowserEvent(receive);
    // A WebContentsView can only belong to one window. Dock it before reporting bounds.
    void api.workspaceBrowserPipClose?.(tab.id).catch(() => {});
    api
      .workspaceBrowserCreate(tab.id, document.documentElement.dataset.theme)
      .then(async (current: BrowserState) => {
        if (disposed) return;
        receive({ ...current, id: tab.id });
        setReady(true);
        if (tab.url && (!current.url || current.url === 'about:blank')) {
          await api.workspaceBrowserCommand(tab.id, 'navigate', address(tab.url));
        }
      })
      .catch((error: Error) => {
        if (!disposed) setState({ ...initial, error: String(error.message || error) });
      });
    return () => {
      disposed = true;
      unsubscribe();
      api.workspaceBrowserBounds(tab.id, null);
      clearTimeout(copiedTimer.current);
    };
  }, [runtime, tab.id, owner, attempt, api]);

  useEffect(() => {
    if (!ready || !tab.browserNavigation) return;
    const request = tab.browserNavigation;
    const url = request.url;
    setValue(url);
    setState((previous) => ({ ...previous, url, loading: true, error: '' }));
    updateWorkspaceTab(owner, tab.id, { browserNavigation: undefined });
    void command('navigate', address(url));
  }, [ready, tab.id, tab.browserNavigation, owner]);

  useEffect(() => {
    if (!ready || !suggestions || !value.trim() || value === state.url) {
      setKeywords([]);
      return;
    }
    if (runtime !== 'desktop' || !api?.workspaceBrowserSuggest) {
      setKeywords([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void api.workspaceBrowserSuggest(tab.id, value).then((items: string[]) => {
        if (!cancelled) setKeywords(items || []);
      }).catch(() => {});
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [value, suggestions, ready, tab.id, runtime, api, state.url]);

  const hasSuggestions =
    suggestions &&
    (keywords.length > 0 ||
      history.some(
        (item) =>
          !value ||
          value === state.url ||
          (item.title + ' ' + item.url).toLowerCase().includes(value.toLowerCase()),
      ));

  viewportFlags.current = { url: state.url, error: state.error, overlay: occluded || moreOpen || hasSuggestions };

  useLayoutEffect(() => {
    if (runtime !== 'desktop' || !ready || !workspaceVisible || !viewport.current || !api?.workspaceBrowserBounds) return;
    let disposed = false;
    let overlayVisible = false;
    const modalSelector = 'dialog[open][aria-modal="true"]';
    let modalOpen = Boolean(document.querySelector(modalSelector));
    let previewLoaded = false;
    let previousBounds = '';
    let captureRevision = 0;
    let previewTimer: ReturnType<typeof setTimeout> | undefined;
    let frame = 0;
    const schedule = () => {
      if (disposed || frame) return;
      frame = requestAnimationFrame(apply);
    };
    const apply = () => {
      frame = 0;
      if (disposed || !viewport.current) return;
      const flags = viewportFlags.current;
      const overlay = Boolean(flags.overlay && flags.url && !flags.error);
      if (overlay && !overlayVisible) {
        overlayVisible = true;
        previewLoaded = false;
        const revision = ++captureRevision;
        clearTimeout(previewTimer);
        previewTimer = setTimeout(() => {
          if (revision === captureRevision) {
            previewLoaded = true;
            schedule();
          }
        }, 120);
        void api.workspaceBrowserPreview(tab.id).then((source: string | null) => {
          if (disposed || revision !== captureRevision) return;
          if (source) setPageFrame({ source, revision });
          else {
            clearTimeout(previewTimer);
            previewLoaded = true;
            schedule();
          }
        }).catch(() => {
          if (!disposed && revision === captureRevision) {
            clearTimeout(previewTimer);
            previewLoaded = true;
            schedule();
          }
        });
      } else if (!overlay && overlayVisible) {
        overlayVisible = false;
        previewLoaded = false;
        captureRevision++;
        clearTimeout(previewTimer);
        setPageFrame(null);
      }
      // The native browser view sits above Chromium's dialog top layer.
      const blocked = !isAppVisible() || (overlay && previewLoaded) || modalOpen;
      const rect = viewport.current?.getBoundingClientRect();
      const bounds =
        !blocked && flags.url && !flags.error && rect
          ? { x: rect.x + 1, y: rect.y, width: Math.max(0, rect.width - 2), height: rect.height }
          : null;
      const signature = JSON.stringify(bounds);
      if (signature !== previousBounds) {
        previousBounds = signature;
        api.workspaceBrowserBounds(tab.id, bounds);
      }
    };
    frameReady.current = (revision) => {
      if (revision === captureRevision) {
        clearTimeout(previewTimer);
        previewLoaded = true;
        schedule();
      }
    };
    scheduleViewport.current = schedule;
    const resize = new ResizeObserver(schedule);
    resize.observe(viewport.current);
    const hasDialogElement = (node: Node) =>
      node instanceof Element && (node.tagName === 'DIALOG' || node.getElementsByTagName('dialog').length > 0);
    const mutations = new MutationObserver((records) => {
      let relevant = false;
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (hasDialogElement(node)) { relevant = true; break; }
        }
        if (relevant) break;
        if (modalOpen) {
          for (const node of record.removedNodes) {
            if (hasDialogElement(node)) { relevant = true; break; }
          }
          if (relevant) break;
        }
      }
      if (!relevant) return;
      const nextModalOpen = Boolean(document.querySelector(modalSelector));
      if (nextModalOpen !== modalOpen) {
        modalOpen = nextModalOpen;
        schedule();
      }
    });
    mutations.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    const unsubscribeVisibility = subscribeAppVisibility(schedule);
    schedule();
    return () => {
      disposed = true;
      captureRevision++;
      cancelAnimationFrame(frame);
      clearTimeout(previewTimer);
      resize.disconnect();
      mutations.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      unsubscribeVisibility();
      scheduleViewport.current = undefined;
      frameReady.current = undefined;
      api.workspaceBrowserBounds(tab.id, null);
    };
  }, [runtime, ready, tab.id, workspaceVisible, api]);

  useLayoutEffect(() => {
    scheduleViewport.current?.();
  }, [state.url, state.error, occluded, moreOpen, hasSuggestions]);

  const callServerApi = <T,>(payload: Record<string, unknown>) => previewJson<T>('/api/preview/sessions', {
    previewId: serverSessionId, chatId: owner, viewerId: viewerId.current, ...payload,
  });

  const registerDesktop = async (browser: BrowserState) => {
    await waitForWorkspacePreviewTransfer(owner);
    const { session } = await previewJson<{ session: PreviewSessionSnapshot }>('/api/preview/sessions', {
      action: 'registerDesktopSession', chatId: owner, previewId: tab.id, url: browser.url,
      title: browser.title.slice(0, 256), faviconUrl: browser.favicon || undefined,
    });
    updateWorkspaceTab(owner, tab.id, { previewId: tab.id, browserRuntime: 'desktop' });
    previewMiniPlayerStore.upsertSession(session);
  };

  const command = async (action: string, payload?: string | number | boolean | object | null) => {
    if (runtime === 'server') {
      try {
        if (action === 'navigate') {
          setServerOpening(true);
          setServerError('');
          await waitForWorkspacePreviewTransfer(owner);
          const existing = previewMiniPlayerStore.getSnapshot().sessions.find(session => session.id === serverSessionId);
          const openPage = async () => {
            const { session } = await callServerApi<{ session: PreviewSessionSnapshot }>({
              action: 'open', url: payload, zoom, colorScheme,
              viewportPreset: viewportPreset === 'custom' ? undefined : viewportPreset,
              profileName: tab.browserProfile, incognito: tab.browserIncognito,
            });
            previewMiniPlayerStore.upsertSession(session);
          };
          if (!existing) {
            updateWorkspaceTab(owner, tab.id, { previewId: serverSessionId, browserRuntime: 'server' });
            await openPage();
          } else {
            try {
              await callServerApi({ action: 'navigate', url: payload });
            } catch (error) {
              if (existing.navStatus !== 'error' || existing.control.owner !== 'unclaimed') throw error;
              await openPage();
            }
          }
        } else if (action === 'back') await callServerApi({ action: 'goBack' });
        else if (action === 'forward') await callServerApi({ action: 'goForward' });
        else if (action === 'reload') await callServerApi({ action: 'reload', hard: payload === true });
        else if (action === 'stop') await callServerApi({ action: 'stop' });
        else if (action === 'find') {
          const result = await callServerApi<{ found: boolean }>({ action: 'find', text: payload });
          setCaptureError(result.found ? '' : 'No matching text on this page.');
        }
      } catch (error) {
        if (action === 'navigate' && !serverSession) setServerError((error as Error).message);
        else setCaptureError((error as Error).message);
      } finally {
        if (action === 'navigate') setServerOpening(false);
      }
      return;
    }

    try {
      const result = await api.workspaceBrowserCommand(tab.id, action, payload);
      if (result) setState(result);
    } catch (error) {
      setCaptureError((error as Error).message);
    }
  };

  const navigate = (entry = value) => {
    if (!entry.trim() || !ready) return;
    setCaptureError('');
    setSuggestions(false);
    input.current?.blur();
    try {
      const url = address(entry);
      lastRequestedUrl.current = url;
      setValue(url);
      void command('navigate', url);
    } catch (error) {
      setState((previous) => ({ ...previous, error: String((error as Error).message || error) }));
    }
  };

  const historyMatches = history
    .filter((item) => !value || value === state.url || `${item.title} ${item.url}`.toLowerCase().includes(value.toLowerCase()))
    .slice(0, 5);
  const suggestionLabels = new Set<string>();
  const entries = [
    ...historyMatches.map((item) => ({ text: item.url, label: item.title || item.url, favicon: item.favicon, history: true })),
    ...keywords.map((keyword) => ({ text: keyword, label: keyword, favicon: undefined, history: false })),
  ]
    .filter((entry) => {
      const key = entry.label.toLowerCase().replace(/\s*[-–—]\s*google search$/i, '').trim();
      if (suggestionLabels.has(key)) return false;
      suggestionLabels.add(key);
      return true;
    })
    .slice(0, 8);

  const capture = async () => {
    if (capturing || !ready || !state.url) return;
    setCapturing(true);
    setCaptureError('');
    try {
      if (runtime === 'server') {
        const res = await callServerApi<{ dataUrl: string }>({ action: 'capture' });
        await onCapture({ filePath: '', filename: 'preview.png', dataUrl: res.dataUrl, url: state.url }, tab.id);
      } else {
        const result = await api.workspaceBrowserCapture(tab.id);
        await onCapture(result, tab.id);
      }
      setCopied(true);
      clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(false), 2200);
    } catch (error) {
      setCaptureError(String((error as Error).message || error));
    } finally {
      setCapturing(false);
    }
  };

  const toggleRecording = async () => {
    if (runtime !== 'server' || !serverSession) return;
    try {
      const result = await callServerApi<{ recording?: { downloadId: string; filename: string } }>({
        action: serverSession.recording ? 'recordingStop' : 'recordingStart',
      });
      if (result.recording) {
        const link = document.createElement('a');
        link.href = previewDownloadUrl(serverSessionId, result.recording.downloadId);
        link.download = result.recording.filename;
        link.click();
      }
    } catch (error) {
      setCaptureError(String((error as Error).message || error));
    }
  };

  const pickElement = async () => {
    if (runtime === 'server') {
      setPickingElement(previous => !previous);
      return;
    }
    if (!api?.workspaceBrowserPickElement || pickingElement) return;
    setPickingElement(true);
    try {
      const picked = await api.workspaceBrowserPickElement(tab.id);
      if (picked?.dataUrl) await onCapture(picked, tab.id);
    } catch (error) {
      setCaptureError((error as Error).message);
    } finally {
      setPickingElement(false);
    }
  };

  const annotateRegion = async (selection: PreviewAnnotation) => {
    setPickingElement(false);
    try {
      const result = await callServerApi<{ dataUrl: string; annotation: string }>({ action: 'annotate', ...selection });
      await onCapture({ filePath: '', filename: 'preview-selection.png', url: state.url, ...result }, tab.id);
    } catch (error) {
      setCaptureError((error as Error).message);
    }
  };

  const floatToMiniPlayer = async () => {
    try {
      if (runtime === 'desktop') await registerDesktop(state);
      previewMiniPlayerStore.openMiniPlayer(runtime === 'desktop' ? tab.id : serverSessionId);
      setWorkspaceOpenState(owner, false);
    } catch (error) {
      setCaptureError((error as Error).message);
    }
  };

  const openInRuntime = (next: PreviewRuntime, configuration?: Partial<WorkspaceTab>) => {
    if (!state.url && !configuration) {
      updateWorkspaceTab(owner, tab.id, { browserRuntime: next, previewId: undefined });
    } else {
      addWorkspaceTab(owner, 'browser', {
        url: state.url || undefined, browserRuntime: next, ...configuration,
      });
    }
    setMoreOpen(false);
  };

  const devices = [
    ['desktop', 'Desktop', Monitor], ['laptop', 'Laptop', Laptop],
    ['tablet', 'Tablet', Tablet], ['mobile', 'Mobile', Smartphone],
  ] as const;
  const deviceName = devices.find(([key]) => key === viewportPreset)?.[1] || 'Custom';
  const agentBusy = runtime === 'server' && serverSession?.control.owner === 'agent';
  const changeSetting = async (action: 'deviceMetrics' | 'colorScheme' | 'zoom' | 'clearSiteData',
    value: string | number) => {
    if (changing) return;
    setChanging(true);
    setCaptureError('');
    try {
      const preset = value as keyof typeof PREVIEW_VIEWPORT_PRESETS;
      if (runtime === 'desktop') {
        const payload = action === 'deviceMetrics'
          ? preset === 'desktop' ? null : { ...PREVIEW_VIEWPORT_PRESETS[preset], preset }
          : value;
        const result = await api.workspaceBrowserCommand(tab.id, action, payload);
        setState(result);
      } else if (serverSession) {
        const request = action === 'deviceMetrics' ? { action: 'resize', preset }
          : action === 'zoom' ? { action: 'setZoom', zoom: value }
          : action === 'colorScheme' ? { action: 'setColorScheme', colorScheme: value }
          : { action, origin: value };
        const { session } = await callServerApi<{ session: PreviewSessionSnapshot }>(request);
        previewMiniPlayerStore.upsertSession(session);
      } else {
        // Apply preferences selected on the new-tab screen during initial navigation.
        if (action === 'deviceMetrics') setViewportPreset(preset);
        if (action === 'zoom') setZoom(Number(value));
        if (action === 'colorScheme') setColorScheme(value as PreviewColorScheme);
      }
      if (action === 'clearSiteData') setNotice('Cleared cookies and site data for ' + value);
      if (action !== 'zoom' || runtime === 'desktop') setMoreOpen(false);
    } catch (error) {
      setMoreOpen(false);
      setCaptureError((error as Error).message);
    } finally {
      setChanging(false);
    }
  };

  const handleStopLocalServer = async (server: DiscoveredLocalServer) => {
    try {
      await previewJson('/api/preview/ports', {
        action: 'stop', chatId: owner, port: server.port, pid: server.pid, host: server.host,
      });
    } catch (error) {
      setCaptureError((error as Error).message);
    }
  };

  return (
    <div className="eterx-workspace-browser">
      <form
        className="eterx-workspace-address"
        onSubmit={(event) => {
          event.preventDefault();
          navigate(selectedSuggestion >= 0 ? entries[selectedSuggestion]?.text || value : value);
        }}
      >
        <button type="button" aria-label="Back" disabled={!state.canGoBack} onClick={() => void command('back')}>
          <ArrowLeft size={16} />
        </button>
        <button type="button" aria-label="Forward" disabled={!state.canGoForward} onClick={() => void command('forward')}>
          <ArrowRight size={16} />
        </button>
        <Tooltip side="top" text={state.loading ? 'Stop loading' : 'Reload'}>
          <button
            type="button"
            aria-label={state.loading ? 'Stop loading' : 'Reload'}
            disabled={!ready || !state.url}
            onClick={() => void command(state.loading ? 'stop' : 'reload')}
          >
            {state.loading ? <X size={16} /> : <RotateCw size={16} />}
          </button>
        </Tooltip>

        <div className="eterx-workspace-url">
          <BrowserFavicon url={state.favicon} />
          <input
            ref={input}
            role="combobox"
            aria-expanded={suggestions && entries.length > 0}
            aria-controls={`browser-suggestions-${tab.id}`}
            aria-autocomplete="list"
            aria-activedescendant={selectedSuggestion >= 0 ? `browser-suggestion-${tab.id}-${selectedSuggestion}` : undefined}
            aria-label="Search or enter a URL"
            placeholder="Search, enter URL, or localhost:3000"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setSuggestions(true);
              setSelectedSuggestion(-1);
            }}
            onFocus={(event) => {
              event.currentTarget.select();
              setSuggestions(true);
            }}
            onBlur={() => setSuggestions(false)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                if (suggestions) { event.preventDefault(); event.stopPropagation(); }
                setSuggestions(false);
                setSelectedSuggestion(-1);
              } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                setSuggestions(true);
                setSelectedSuggestion((index) =>
                  Math.max(-1, Math.min(entries.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))),
                );
              }
            }}
          />
          <button disabled={!ready} aria-label="Go">
            <ArrowUpRight size={16} />
          </button>

          {suggestions && entries.length > 0 && (
            <div className="eterx-workspace-suggestions" id={`browser-suggestions-${tab.id}`} role="listbox">
              {entries.map((entry, index) => (
                <button
                  id={`browser-suggestion-${tab.id}-${index}`}
                  role="option"
                  aria-selected={selectedSuggestion === index}
                  type="button"
                  key={entry.text}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => navigate(entry.text)}
                >
                  {entry.history ? <BrowserFavicon url={entry.favicon} /> : <Search size={14} />}
                  <span>{entry.label}</span>
                </button>
              ))}
              <button
                type="button"
                className="eterx-workspace-clear-history"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  clearBrowserHistory();
                  setHistory([]);
                }}
              >
                Clear browsing history
              </button>
            </div>
          )}
        </div>

        <Tooltip side="top" text={copied ? 'Attached to chat' : 'Capture page'}>
          <button
            type="button"
            disabled={!ready || !state.url || capturing}
            aria-label={copied ? 'Attached to chat' : 'Capture page and attach to chat'}
            onClick={() => void capture()}
          >
            {capturing ? <Loader2 size={17} className="animate-spin" /> : copied ? <Check size={17} /> : <ScanLine size={18} strokeWidth={1.7} />}
          </button>
        </Tooltip>

        {runtime === 'server' && (
          <Tooltip side="top" text={serverSession?.recording ? 'Stop recording' : 'Record preview'}>
            <button
              type="button"
              disabled={!serverSession}
              aria-label={serverSession?.recording ? 'Stop recording' : 'Start recording'}
              onClick={() => void toggleRecording()}
              className={serverSession?.recording ? 'text-rose-400' : undefined}
            >
              {serverSession?.recording ? <Square size={15} /> : <Video size={16} />}
            </button>
          </Tooltip>
        )}

        <Tooltip side="top" text={pickingElement ? 'Click an element or drag to select an area' : 'Annotate the page'}>
          <button type="button" disabled={!ready || !state.url || Boolean(state.error)}
            aria-pressed={pickingElement} aria-label="Annotate the page" onClick={() => void pickElement()}>
            <Crosshair size={16} />
          </button>
        </Tooltip>

        <Tooltip side="top" text="Float preview">
          <button
            type="button"
            disabled={!state.url}
            aria-label="Float preview window"
            onClick={() => void floatToMiniPlayer()}
          >
            <PictureInPicture2 size={16} />
          </button>
        </Tooltip>

        <div ref={optionsRef} className="relative" onKeyDown={event => {
          if (event.key === 'Escape' && moreOpen) {
            event.preventDefault();
            event.stopPropagation();
            setMoreOpen(false);
            optionsRef.current?.querySelector('button')?.focus();
          }
        }}>
          <Tooltip side="top" text="Browser options" disabled={moreOpen}>
            <button
              type="button"
              aria-label="Browser preview options" aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <MoreHorizontal size={16} />
            </button>
          </Tooltip>

          {moreOpen && (
            <div className="eterx-browser-more-menu" role="group" aria-label="Browser options"
              onBlur={event => {
                if (event.relatedTarget && !optionsRef.current?.contains(event.relatedTarget)) setMoreOpen(false);
              }}
              onKeyDown={event => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                if (event.target instanceof HTMLInputElement) return;
                event.preventDefault();
                const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, a[href], input'));
                const index = items.indexOf(document.activeElement as HTMLElement);
                items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
              }}>
              {section !== 'main' && <>
                <button type="button" className="option" onClick={() => setSection('main')}>
                  <ArrowLeft />{section === 'device' ? 'Device size' : section === 'profiles' ? 'Browser profiles' : 'Clear site data'}
                </button>
                <hr />
              </>}
              {section === 'device' && devices.map(([preset, label, Icon]) => {
                const { width, height } = PREVIEW_VIEWPORT_PRESETS[preset];
                return <button type="button" className="option" key={preset} aria-pressed={viewportPreset === preset}
                  disabled={changing || agentBusy || Boolean(serverSession?.recording)}
                  onClick={() => void changeSetting('deviceMetrics', preset)}>
                  <Icon />{label}
                  <small>{runtime === 'desktop' && preset === 'desktop' ? 'Fit panel' : <>{width} &times; {height}</>}</small>
                  {viewportPreset === preset ? <Check /> : <span className="check-space" />}
                </button>;
              })}
              {section === 'profiles' && <>
                <p>Reuse sign-ins and site data in a named profile for this chat.</p>
                <div className="eterx-browser-more-row">
                  <input autoFocus aria-label="Profile name" placeholder="Profile name" value={profile} maxLength={64}
                    onKeyDown={event => {
                      if (event.key !== 'Enter') return;
                      event.preventDefault();
                      if (profile.trim()) openInRuntime('server', { browserProfile: profile.trim() });
                    }} onChange={event => setProfile(event.target.value)} />
                  <button type="button" disabled={!profile.trim()} onClick={() => openInRuntime('server', { browserProfile: profile.trim() })}>Open</button>
                </div>
              </>}
              {section === 'clear' && <>
                <p>Clear cookies and storage for <strong>{confirmOrigin}</strong>? You may need to sign in again.</p>
                <div className="eterx-browser-more-row">
                  <button type="button" onClick={() => setSection('main')}>Cancel</button>
                  <button type="button" disabled={agentBusy || changing || state.loading}
                    onClick={() => void changeSetting('clearSiteData', confirmOrigin)}>Clear and reload</button>
                </div>
              </>}
              {section === 'main' && <>
                {agentBusy && <p>Take control below the page to change browser settings.</p>}
                <fieldset disabled={changing || agentBusy || !ready || serverOpening}>
                  <button type="button" className="option" disabled={Boolean(serverSession?.recording)} onClick={() => setSection('device')}>
                    <Monitor /> Device <small>{deviceName}</small><ChevronRight />
                  </button>
                  {serverSession?.recording && <p>Stop recording to change devices.</p>}
                  <div className="option">
                    <ZoomIn /> Zoom
                    <div className="segments">
                      <button type="button" aria-label="Zoom out" disabled={zoom <= 0.25}
                        onClick={() => void changeSetting('zoom', Math.max(25, Math.round(zoom * 100) - 10) / 100)}><Minus /></button>
                      <button type="button" title="Reset zoom" onClick={() => void changeSetting('zoom', 1)}>{Math.round(zoom * 100)}%</button>
                      <button type="button" aria-label="Zoom in" disabled={zoom >= 2.5}
                        onClick={() => void changeSetting('zoom', Math.min(250, Math.round(zoom * 100) + 10) / 100)}><Plus /></button>
                    </div>
                  </div>
                  <div className="option">
                    <SunMoon /> Theme
                    <div className="segments">
                      {([['system', 'System', Monitor], ['light', 'Light', Sun], ['dark', 'Dark', Moon]] as const).map(([scheme, label, Icon]) =>
                        <button type="button" key={scheme} title={label} aria-label={label} aria-pressed={colorScheme === scheme}
                          onClick={() => void changeSetting('colorScheme', scheme)}><Icon /></button>)}
                    </div>
                  </div>
                </fieldset>
                <hr />
                <button type="button" className="option" disabled={!state.url || agentBusy} onClick={() => { setFindOpen(true); setMoreOpen(false); }}><Search />Find in page</button>
                <button type="button" className="option" disabled={!state.url || agentBusy} onClick={() => { void command('reload', true); setMoreOpen(false); }}><RotateCw />Hard reload</button>
                {runtime === 'desktop' && <button type="button" className="option" onClick={() => { void command('inspect'); setMoreOpen(false); }}><CodeXml />Developer tools</button>}
                <button type="button" className="option" disabled={!/^https?:/.test(state.url) || changing || agentBusy || state.loading}
                  onClick={() => { setConfirmOrigin(new URL(state.url).origin); setSection('clear'); }}>
                  <Cookie />Clear site data<small>Cookies</small><ChevronRight />
                </button>
                <hr />
                {hasDesktopRuntime && (runtime === 'server'
                  ? <button type="button" className="option" onClick={() => openInRuntime('desktop')}><Monitor />Open in desktop browser</button>
                  : <button type="button" className="option" onClick={() => openInRuntime('server')}><Radio />Open in shared browser</button>)}
                {/^https?:/.test(state.url) && <a className="option" href={state.url} target="_blank" rel="noreferrer" onClick={() => setMoreOpen(false)}>
                  <ExternalLink />Open in system browser
                </a>}
                <button type="button" className="option" onClick={() => openInRuntime('server', { browserIncognito: true })}><LockKeyhole />Open private tab</button>
                <button type="button" className="option" onClick={() => setSection('profiles')}>
                  <CircleUserRound />Profiles<small>{serverSession?.incognito ? 'Private' : serverSession?.profileName}</small><ChevronRight />
                </button>
              </>}
            </div>
          )}
        </div>

        {(state.loading || serverOpening) && <div className="eterx-workspace-loading-line" />}
      </form>

      {findOpen && <form className="eterx-preview-find" onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setFindOpen(false);
          if (runtime === 'desktop') void command('clearFind');
        }
      }} onSubmit={event => {
        event.preventDefault();
        if (findText) void command('find', findText);
      }}>
        <input autoFocus placeholder="Find in page" aria-label="Find in page" value={findText}
          onChange={event => setFindText(event.target.value)} />
        <button type="submit">Find next</button>
        <button type="button" aria-label="Close find" onClick={() => { setFindOpen(false); if (runtime === 'desktop') void command('clearFind'); }}><X size={14} /></button>
      </form>}

      {notice && <div role="status" className="px-3 py-2 text-xs break-all">{notice}</div>}
      {captureError && (
        <div className="eterx-workspace-inline-error" role="alert">
          {captureError}
          <button aria-label="Dismiss error" onClick={() => setCaptureError('')}>
            <X size={13} />
          </button>
        </div>
      )}

      <div ref={viewport} className="eterx-workspace-browser-viewport">
        {runtime === 'server' ? (
          serverSession && serverSession.url !== 'about:blank' && !serverError && !state.error ? (
            <ServerBrowserSurface key={serverSessionId} previewId={serverSessionId} viewport={serverSession.viewport}
              control={serverSession.control} pointer={serverPointer || serverSession.lastPointer}
              onViewerChange={id => { viewerId.current = id; }}
              annotating={pickingElement} onAnnotation={selection => void annotateRegion(selection)} />
          ) : (
            <PreviewEmptyState ready={ready && !serverOpening} error={serverError || state.error} servers={servers ?? []}
              history={history} onOpenUrl={url => navigate(url)} onStopServer={server => void handleStopLocalServer(server)}
              onRetry={() => navigate(lastRequestedUrl.current || value || tab.url)} />
          )
        ) : (
          <>
            {pageFrame && state.url && !state.error && (
              <img
                key={pageFrame.revision}
                className="eterx-workspace-browser-frame"
                src={pageFrame.source}
                alt=""
                onLoad={() => frameReady.current?.(pageFrame.revision)}
                onError={() => frameReady.current?.(pageFrame.revision)}
              />
            )}
            {(state.error || !state.url) && (
              <PreviewEmptyState
                ready={ready}
                error={state.error}
                servers={servers ?? []}
                history={history}
                onOpenUrl={(url) => navigate(url)}
                onStopServer={server => void handleStopLocalServer(server)}
                onRetry={() => (ready ? navigate() : setAttempt((v) => v + 1))}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
