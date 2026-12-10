'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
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
import { previewMiniPlayerStore, usePreviewState } from '../../lib/preview-mini-player-store';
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

  const previewSnap = usePreviewState();
  const runtime: PreviewRuntime = hasDesktopRuntime &&
    (tab.browserRuntime === 'desktop' || (!tab.browserRuntime && previewSnap.defaultPreviewRuntime !== 'server'))
    ? 'desktop' : 'server';
  const serverSessionId = runtime === 'server' && tab.previewId ? tab.previewId : 'srv_' + tab.id;
  const serverSession = previewSnap.chatId === owner ? previewSnap.sessions.find(session => session.id === serverSessionId) : undefined;
  const servers = previewSnap.chatId === owner ? previewSnap.servers : [];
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
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [profile, setProfile] = useState('');
  const [serverOpening, setServerOpening] = useState(false);
  const [serverError, setServerError] = useState('');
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
    if (runtime !== 'server') return;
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
      if (document.activeElement !== input.current && !serverSession.errorMessage) setValue(url);
    }
    if (!serverSession.incognito && serverSession.navStatus === 'ready' && /^https?:\/\//i.test(url) && lastHistoryUrl.current !== url) {
      lastHistoryUrl.current = url;
      void recordBrowserHistory({ url, title: serverSession.title, favicon: serverSession.faviconUrl, visitedAt: Date.now() });
    }
  }, [runtime, serverSession]);

  useEffect(() => {
    if (runtime !== 'server' || serverSession || !tab.url || tab.browserNavigation || previewSnap.chatId !== owner) return;
    // Links opened in an existing browser tab carry their own navigation request.
    if (!lastURL.current) {
      lastURL.current = tab.url;
      void command('navigate', tab.url);
    }
  }, [runtime, serverSession?.id, tab.id, tab.url, tab.browserNavigation, owner, previewSnap.chatId]);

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
      const blocked = !isAppVisible() || (overlay && previewLoaded);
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
    const mutations = new MutationObserver((records) => {
      if (
        records.some((record) =>
          [...record.addedNodes, ...record.removedNodes].some(
            (node) =>
              node instanceof HTMLElement &&
              (node.matches('[role="dialog"], [aria-modal="true"]') || node.querySelector('[role="dialog"], [aria-modal="true"]')),
          ),
        )
      ) {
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
          const exists = previewMiniPlayerStore.getSnapshot().sessions.some(session => session.id === serverSessionId);
          if (!exists) {
            updateWorkspaceTab(owner, tab.id, { previewId: serverSessionId, browserRuntime: 'server' });
            const { session } = await callServerApi<{ session: PreviewSessionSnapshot }>({
              action: 'open', url: payload, profileName: tab.browserProfile, incognito: tab.browserIncognito,
            });
            previewMiniPlayerStore.upsertSession(session);
          } else {
            try {
              await callServerApi({ action: 'navigate', url: payload });
            } catch (error) {
              if (!serverSession || serverSession.navStatus !== 'error') throw error;
              const { session } = await callServerApi<{ session: PreviewSessionSnapshot }>({
                action: 'open', url: payload, profileName: tab.browserProfile, incognito: tab.browserIncognito,
              });
              previewMiniPlayerStore.upsertSession(session);
            }
          }
        } else if (action === 'back') await callServerApi({ action: 'goBack' });
        else if (action === 'forward') await callServerApi({ action: 'goForward' });
        else if (action === 'reload') await callServerApi({ action: 'reload', hard: payload === true });
        else if (action === 'stop') await callServerApi({ action: 'stop' });
        else if (action === 'zoom') await callServerApi({ action: 'setZoom', zoom: payload });
        else if (action === 'colorScheme') await callServerApi({ action: 'setColorScheme', colorScheme: payload });
        else if (action === 'clearSiteData') await callServerApi({ action: 'clearSiteData' });
        else if (action === 'find') {
          const result = await callServerApi<{ found: boolean }>({ action: 'find', text: payload });
          setCaptureError(result.found ? '' : 'No matching text on this page.');
        }
      } catch (error) {
        if (action === 'navigate') setServerError((error as Error).message);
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

  const applyPreset = async (preset: Exclude<PreviewViewportPreset, 'custom'>) => {
    setViewportPreset(preset);
    setMoreOpen(false);
    const dims = PREVIEW_VIEWPORT_PRESETS[preset];
    if (runtime === 'server') {
      await callServerApi({ action: 'resize', preset }).catch(error => setCaptureError(error.message));
    } else {
      await command('deviceMetrics', preset === 'desktop' ? null : dims);
    }
  };

  const applyColorScheme = async (scheme: PreviewColorScheme) => {
    setColorScheme(scheme);
    await command('colorScheme', scheme);
  };

  const adjustZoom = async (delta: number) => {
    const next = Math.round(Math.max(0.5, Math.min(2, zoom + delta)) * 100) / 100;
    setZoom(next);
    await command('zoom', runtime === 'desktop' ? String(next) : next);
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
            disabled={!ready}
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

        <div className="relative">
          <Tooltip side="top" text="Viewport, runtime & options">
            <button
              type="button"
              aria-label="Browser preview options"
              onClick={() => setMoreOpen((v) => !v)}
            >
              <MoreHorizontal size={16} />
            </button>
          </Tooltip>

          {moreOpen && (
            <div className="eterx-browser-more-menu" onMouseDown={(e) => e.stopPropagation()}>
              <div className="eterx-browser-more-label">Browser</div>
              <div className="eterx-browser-more-row">
                {hasDesktopRuntime && runtime !== 'desktop' && <button type="button" onClick={() => openInRuntime('desktop')}>
                  <Monitor size={12} /> Desktop browser
                </button>}
                {runtime !== 'server' && <button type="button" onClick={() => openInRuntime('server')}>
                  <Radio size={12} /> Isolated browser
                </button>}
                {state.url && <a href={state.url} target="_blank" rel="noreferrer" onClick={() => setMoreOpen(false)}>
                  <ExternalLink size={12} /> System browser
                </a>}
              </div>

              <div className="eterx-browser-more-label">Viewport</div>
              <div className="eterx-browser-more-row">
                <button type="button" className={viewportPreset === 'desktop' ? 'is-active' : undefined} onClick={() => void applyPreset('desktop')}>
                  <Monitor size={12} /> Desktop
                </button>
                <button type="button" className={viewportPreset === 'tablet' ? 'is-active' : undefined} onClick={() => void applyPreset('tablet')}>
                  <Tablet size={12} /> Tablet
                </button>
                <button type="button" className={viewportPreset === 'mobile' ? 'is-active' : undefined} onClick={() => void applyPreset('mobile')}>
                  <Smartphone size={12} /> Mobile
                </button>
              </div>

              <div className="eterx-browser-more-label">Appearance & Zoom ({Math.round(zoom * 100)}%)</div>
              <div className="eterx-browser-more-row">
                <button type="button" className={colorScheme === 'system' ? 'is-active' : undefined} onClick={() => void applyColorScheme('system')}>Auto</button>
                <button type="button" className={colorScheme === 'light' ? 'is-active' : undefined} onClick={() => void applyColorScheme('light')}>Light</button>
                <button type="button" className={colorScheme === 'dark' ? 'is-active' : undefined} onClick={() => void applyColorScheme('dark')}>Dark</button>
              </div>
              <div className="eterx-browser-more-row">
                <button type="button" onClick={() => void adjustZoom(-0.15)}>-</button>
                <button type="button" onClick={() => void adjustZoom(1 - zoom)}>Reset</button>
                <button type="button" onClick={() => void adjustZoom(0.15)}>+</button>
              </div>

              <div className="eterx-browser-more-label">Page</div>
              <div className="eterx-browser-more-row">
                <button type="button" disabled={!state.url} onClick={() => { void command('reload', true); setMoreOpen(false); }}>Hard reload</button>
                <button type="button" disabled={!state.url} onClick={() => { setFindOpen(value => !value); setMoreOpen(false); }}>Find</button>
                <button type="button" disabled={!state.url} onClick={() => { void command('clearSiteData'); setMoreOpen(false); }}>Clear site data</button>
                {runtime === 'desktop' && <button type="button" onClick={() => { void command('inspect'); setMoreOpen(false); }}>DevTools</button>}
              </div>
              <div className="eterx-browser-more-label">Isolated profiles</div>
              <div className="eterx-browser-more-row">
                <input aria-label="Profile name" placeholder="Profile name" value={profile} maxLength={64}
                  onChange={event => setProfile(event.target.value)} />
                <button type="button" disabled={!profile.trim()} onClick={() => openInRuntime('server', { browserProfile: profile.trim() })}>Open</button>
                <button type="button" onClick={() => openInRuntime('server', { browserIncognito: true })}>Private tab</button>
              </div>
            </div>
          )}
        </div>

        {(state.loading || serverOpening) && <div className="eterx-workspace-loading-line" />}
      </form>

      {findOpen && <form className="eterx-preview-find" onSubmit={event => {
        event.preventDefault();
        if (findText) void command('find', findText);
      }}>
        <input autoFocus placeholder="Find in page" aria-label="Find in page" value={findText}
          onChange={event => setFindText(event.target.value)} />
        <button type="submit">Find next</button>
        <button type="button" aria-label="Close find" onClick={() => setFindOpen(false)}><X size={14} /></button>
      </form>}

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
              control={serverSession.control} pointer={previewSnap.recentPointers[serverSessionId] || serverSession.lastPointer}
              onViewerChange={id => { viewerId.current = id; }}
              annotating={pickingElement} onAnnotation={selection => void annotateRegion(selection)} />
          ) : (
            <PreviewEmptyState ready={ready && !serverOpening} error={serverError || state.error} servers={servers}
              history={history} onOpenUrl={url => navigate(url)} onStopServer={server => void handleStopLocalServer(server)}
              onRetry={() => navigate(lastRequestedUrl.current || tab.url || value)} />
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
                servers={servers}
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
