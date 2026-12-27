'use client';

import { AlertCircle, Check, ChevronDown, Pencil, Play, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { createTerminal, showTerminal, useChatTerminals } from '../../lib/chat-terminal-store';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import {
  getCachedEditors,
  getDesktopEditorAPI,
  getFileManagerLabel,
  loadInstalledEditors,
  openPathWithEditor,
  readPreferredFolderEditor,
  resolveSelectedFolderEditor,
  subscribeEditorsCache,
  writePreferredFolderEditor,
  type WorkspaceEditor,
} from '../../lib/editor-open';
import { workspacePathKey } from '../../lib/workspace-paths';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import { Tooltip } from '../ui/tooltip';
import { EditorIcon } from './editor-icons';
import { syncWorkPanelOverflows } from './work-panel-layout';

type Desktop = {
  workspaceOpenApps?: (refresh?: boolean) => Promise<WorkspaceEditor[]>;
  workspaceOpenFile?: (path: string, app: string) => Promise<void>;
  terminalCreate?: unknown;
};

export function projectDesktop() {
  return typeof window === 'undefined' ? undefined : (window as Window & { electronAPI?: Desktop }).electronAPI;
}

const EMPTY_EDITORS: WorkspaceEditor[] = [];

export function WorkPanelEditor({
  path,
  anchorRef,
  menuOpen: controlledMenuOpen,
  onMenuOpenChange,
}: {
  path: string;
  anchorRef?: RefObject<HTMLDivElement | null>;
  menuOpen?: boolean;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const internalAnchorRef = useRef<HTMLDivElement>(null);
  const groupRef = anchorRef ?? internalAnchorRef;
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const cachedEditors = useSyncExternalStore(
    subscribeEditorsCache,
    getCachedEditors,
    () => EMPTY_EDITORS,
  );
  const [preferred, setPreferred] = useState<string | null>(() => readPreferredFolderEditor());
  const [internalMenuOpen, setInternalMenuOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState('');

  const menuOpen = controlledMenuOpen ?? internalMenuOpen;
  const setMenuOpen = useCallback(
    (next: boolean) => {
      if (onMenuOpenChange) onMenuOpenChange(next);
      else setInternalMenuOpen(next);
    },
    [onMenuOpenChange],
  );

  const folderEditors = useMemo(
    () => cachedEditors.filter(app => app.folders !== false),
    [cachedEditors],
  );
  const fileManagerFallback = useMemo<WorkspaceEditor>(
    () => ({ id: 'file-manager', name: getFileManagerLabel(), folders: true }),
    [],
  );
  const options = folderEditors.length ? folderEditors : [fileManagerFallback];
  const selected = resolveSelectedFolderEditor(options, preferred) ?? fileManagerFallback;

  const refreshEditors = useCallback((force: boolean) => {
    const api = getDesktopEditorAPI();
    if (!api?.workspaceOpenApps) return;
    if (force) setRefreshing(true);
    void loadInstalledEditors(force)
      .catch(() => {
        if (force) setError('Could not load installed editors.');
      })
      .finally(() => {
        if (force) setRefreshing(false);
      });
  }, []);

  useEffect(() => {
    refreshEditors(false);
  }, [refreshEditors]);

  useEffect(() => {
    if (!menuOpen) return;
    // Revalidate quietly when stale while immediately showing cached editors.
    refreshEditors(false);
    const activeIndex = Math.max(
      0,
      options.findIndex(app => app.id === selected.id),
    );
    setHighlightedIndex(activeIndex);
  }, [menuOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!menuOpen || onMenuOpenChange) return;
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!groupRef.current?.contains(event.target) && !menuRef.current?.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [menuOpen, onMenuOpenChange, groupRef, setMenuOpen]);

  useLayoutEffect(() => {
    syncWorkPanelOverflows(groupRef.current);
  }, [groupRef, selected.name]);

  const totalItems = options.length + 1; // +1 for "Refresh editors"

  useEffect(() => {
    if (!menuOpen) return;
    const node = menuRef.current?.querySelector<HTMLElement>(`[data-editor-index="${highlightedIndex}"]`);
    node?.scrollIntoView({ block: 'nearest' });
  }, [menuOpen, highlightedIndex]);

  const focusTrigger = useCallback(() => {
    groupRef.current?.querySelector<HTMLButtonElement>('.eterx-work-panel-split-secondary')?.focus({ preventScroll: true });
  }, [groupRef]);

  const open = useCallback(
    async (id: string) => {
      if (launching) return;
      setLaunching(true);
      setError('');
      setMenuOpen(false);
      try {
        await openPathWithEditor(path, id);
        setPreferred(id);
        writePreferredFolderEditor(id);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : 'Could not open the project.');
        refreshEditors(true);
      } finally {
        setLaunching(false);
      }
    },
    [launching, path, refreshEditors, setMenuOpen],
  );

  const moveHighlight = useCallback((nextIndex: number) => {
    setHighlightedIndex(nextIndex);
    const node = menuRef.current?.querySelector<HTMLButtonElement>(`[data-editor-index="${nextIndex}"]`);
    node?.focus({ preventScroll: true });
    node?.scrollIntoView({ block: 'nearest' });
  }, []);

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      focusTrigger();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      moveHighlight((highlightedIndex + 1) % totalItems);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      moveHighlight((highlightedIndex - 1 + totalItems) % totalItems);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      moveHighlight(0);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      moveHighlight(totalItems - 1);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      const target = event.target as HTMLElement | null;
      if (target?.tagName === 'BUTTON') return;
      event.preventDefault();
      event.stopPropagation();
      if (highlightedIndex < options.length) {
        const chosen = options[highlightedIndex];
        if (chosen) void open(chosen.id);
      } else {
        setError('');
        refreshEditors(true);
      }
      return;
    }
    event.stopPropagation();
  };

  const primaryLabel = `Open in ${selected.name}`;

  return (
    <section className="eterx-work-panel-section" aria-label="Open in editor">
      <div
        ref={groupRef}
        role="group"
        aria-label="Open in editor"
        className="eterx-work-panel-split-group"
        data-open={menuOpen || undefined}
      >
        <Tooltip text={path} side="bottom" disabled={menuOpen}>
          <button
            type="button"
            className="eterx-work-panel-row eterx-work-panel-split-primary"
            aria-label={primaryLabel}
            onClick={() => void open(selected.id)}
          >
            <EditorIcon id={selected.id} size={16} />
            <span className="eterx-work-panel-label" data-work-panel-fade="">
              {primaryLabel}
            </span>
          </button>
        </Tooltip>
        <span className="eterx-work-panel-split-separator" aria-hidden="true" />
        <Tooltip text="Choose editor" side="bottom" disabled={menuOpen}>
          <button
            type="button"
            className="eterx-work-panel-row eterx-work-panel-split-secondary"
            aria-label="Choose editor"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            onClick={() => {
              setError('');
              setMenuOpen(!menuOpen);
            }}
          >
            <ChevronDown size={14} data-open={menuOpen} aria-hidden="true" />
          </button>
        </Tooltip>

        {menuOpen && (
          <AdaptiveMenu
            id={menuId}
            role="menu"
            aria-label="Open project in"
            className="eterx-work-panel-editor-menu"
            portalAnchorRef={groupRef}
            menuRef={menuRef}
            preferredSide="bottom"
            allowFlip
            matchAnchorWidth
            animateFromAnchor
            heightLimit={340}
            onClick={event => event.stopPropagation()}
            onKeyDown={handleMenuKeyDown}
          >
            <div className="eterx-work-panel-editor-header" aria-hidden="true">
              Open project in
            </div>
            <div
              ref={listRef}
              className="eterx-work-panel-editor-list eterx-scrollbar"
              data-menu-scroll-region
            >
              {options.map((app, index) => {
                const isActive = app.id === selected.id;
                const isHighlighted = index === highlightedIndex;
                return (
                  <button
                    key={app.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isActive}
                    data-editor-index={index}
                    data-menu-autofocus={isActive ? '' : undefined}
                    data-highlighted={isHighlighted || undefined}
                    data-active={isActive || undefined}
                    className="eterx-work-panel-editor-option"
                    onMouseEnter={() => setHighlightedIndex(index)}
                    onClick={() => void open(app.id)}
                  >
                    <EditorIcon id={app.id} size={15} />
                    <span className="eterx-work-panel-label">{app.name}</span>
                    {isActive && (
                      <Check size={14} className="eterx-work-panel-editor-check" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
            <div className="eterx-work-panel-editor-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              data-editor-index={options.length}
              data-highlighted={highlightedIndex === options.length || undefined}
              disabled={refreshing}
              className="eterx-work-panel-editor-option eterx-work-panel-editor-refresh"
              onMouseEnter={() => setHighlightedIndex(options.length)}
              onClick={() => {
                setError('');
                refreshEditors(true);
              }}
            >
              <RefreshCw
                size={14}
                className={refreshing ? 'animate-spin' : undefined}
                aria-hidden="true"
              />
              <span className="eterx-work-panel-label">
                {refreshing ? 'Refreshing editors…' : 'Refresh editors'}
              </span>
            </button>
          </AdaptiveMenu>
        )}
      </div>

      {error && (
        <div role="alert" className="eterx-work-panel-git-error">
          <AlertCircle size={13} aria-hidden="true" />
          <div className="eterx-work-panel-git-error-body">
            <span>{error}</span>
          </div>
          <button type="button" aria-label="Dismiss editor error" onClick={() => setError('')}>
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}
    </section>
  );
}

type ProjectScript = { id: string; name: string; command: string };

function readScripts(raw: string): ProjectScript[] {
  try {
    const scripts = JSON.parse(raw);
    if (!Array.isArray(scripts)) return [];
    return scripts.filter(item => item && typeof item.id === 'string' && typeof item.name === 'string'
      && typeof item.command === 'string' && item.command.trim() && !/[\r\n\0]/.test(item.command));
  } catch {
    return [];
  }
}

export function WorkPanelScripts({ owner, path, onClose }: { owner: string; path: string; onClose: () => void }) {
  const sectionRef = useRef<HTMLElement>(null);
  const { creating } = useChatTerminals(owner);
  const key = 'eterx_project_scripts.' + workspacePathKey(path);
  const subscribe = useCallback((notify: () => void) => subscribeAppStorageKeys([key], notify), [key]);
  const raw = useSyncExternalStore(subscribe, () => appStorage.getItem(key) || '[]', () => '[]');
  const scripts = useMemo(() => readScripts(raw), [raw]);
  const [draft, setDraft] = useState<ProjectScript | null>(null);
  useLayoutEffect(() => {
    syncWorkPanelOverflows(sectionRef.current);
  }, [scripts, draft]);

  const save = (next: ProjectScript[]) => {
    if (next.length) appStorage.setItem(key, JSON.stringify(next));
    else appStorage.removeItem(key);
    setDraft(null);
  };

  return <section ref={sectionRef} className="eterx-work-panel-section" aria-label="Project scripts">
    {scripts.map(script => <div key={script.id} className="eterx-work-panel-toolbar">
      <button type="button" disabled={creating} title={script.command} aria-label={'Run ' + script.name}
        className="eterx-work-panel-row" onClick={() => {
          showTerminal(owner, 'bottom');
          void createTerminal(owner, path, script.command);
          onClose();
        }}>
        <Play size={15} aria-hidden="true" />
        <span className="eterx-work-panel-label" data-work-panel-fade="">{script.name}</span>
      </button>
      <button type="button" aria-label={'Edit ' + script.name} title="Edit script"
        aria-pressed={draft?.id === script.id} className="eterx-work-panel-icon-button"
        onClick={() => setDraft(script)}><Pencil size={14} aria-hidden="true" /></button>
    </div>)}
    {draft ? <form key={draft.id || 'new'} className="eterx-work-panel-script-form" onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); setDraft(null); }
    }} onSubmit={event => {
      event.preventDefault();
      if (!draft.name.trim() || !draft.command.trim()) return;
      const item = { id: draft.id || crypto.randomUUID(), name: draft.name.trim(), command: draft.command.trim() };
      save(draft.id ? scripts.map(script => script.id === item.id ? item : script) : [...scripts, item]);
    }}>
      <input autoFocus required aria-label="Script name" placeholder="Script name" maxLength={80}
        value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} />
      <input required aria-label="Terminal command" placeholder="Command, e.g. npm run dev" spellCheck={false}
        value={draft.command} onChange={event => setDraft({ ...draft, command: event.target.value })} />
      <div className="eterx-work-panel-toolbar">
        {draft.id && <button type="button" className="eterx-work-panel-icon-button" aria-label="Remove script" title="Remove script"
          onClick={() => save(scripts.filter(item => item.id !== draft.id))}><Trash2 size={14} aria-hidden="true" /></button>}
        <button type="button" onClick={() => setDraft(null)}>Cancel</button>
        <button type="submit" disabled={!draft.name.trim() || !draft.command.trim()}>Save</button>
      </div>
    </form> : <button type="button" className="eterx-work-panel-row" onClick={() => setDraft({ id: '', name: '', command: '' })}>
      <Plus size={16} aria-hidden="true" /><span className="eterx-work-panel-label" data-work-panel-fade="">Add project script</span>
    </button>}
  </section>;
}
