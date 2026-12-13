'use client';

import * as Menu from '@radix-ui/react-dropdown-menu';
import { AppWindow, Check, ChevronDown, Pencil, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createTerminal, showTerminal, useChatTerminals } from '../../lib/chat-terminal-store';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import { workspacePathKey } from '../../lib/workspace-paths';
import { syncWorkPanelOverflows } from './work-panel-layout';

type Editor = { id: string; name: string; icon?: string; folders?: boolean };
type Desktop = {
  workspaceOpenApps?: (refresh: boolean) => Promise<Editor[]>;
  workspaceOpenFile?: (path: string, app: string) => Promise<void>;
  terminalCreate?: unknown;
};
export function projectDesktop() {
  return typeof window === 'undefined' ? undefined : (window as Window & { electronAPI?: Desktop }).electronAPI;
}

const preference = 'eterx.workspace.open-app.folder';

function EditorIcon({ icon, size = 16 }: { icon?: string; size?: number }) {
  const [failedIcon, setFailedIcon] = useState<string>();
  return icon && failedIcon !== icon
    ? <img className="eterx-work-panel-thumbnail" alt="" src={icon} draggable={false} style={{ inlineSize: size, blockSize: size }} onError={() => setFailedIcon(icon)} />
    : <AppWindow size={size} aria-hidden="true" />;
}

export function WorkPanelEditor({ path }: { path: string }) {
  const groupRef = useRef<HTMLDivElement>(null);
  const [editors, setEditors] = useState<Editor[]>([]);
  const [preferred, setPreferred] = useState(() => {
    try { return localStorage.getItem(preference); } catch { return null; }
  });
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void projectDesktop()?.workspaceOpenApps?.(revision > 0).then(apps => {
      if (active) setEditors(apps.filter(app => app.folders !== false));
    }).catch(() => { if (active) setError('Could not load installed editors.'); });
    return () => { active = false; };
  }, [revision]);

  const selected = editors.find(app => app.id === preferred) ?? (preferred ? undefined : editors[0]);
  useLayoutEffect(() => {
    syncWorkPanelOverflows(groupRef.current);
  }, [selected?.name]);

  const open = async (id: string) => {
    const desktop = projectDesktop();
    if (!desktop?.workspaceOpenFile || pending) return;
    setPending(true);
    setError('');
    try {
      await desktop.workspaceOpenFile(path, id);
      setPreferred(id);
      try { localStorage.setItem(preference, id); } catch { /* Keep the session selection. */ }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not open the project.');
      setRevision(value => value + 1);
    } finally {
      setPending(false);
    }
  };
  return <>
    <div ref={groupRef} className="eterx-work-panel-split-group" data-open={menuOpen || undefined}>
      <button type="button" disabled={pending} className="eterx-work-panel-row eterx-work-panel-split-primary"
        title={path} onClick={() => void open(selected?.id ?? 'default')}>
        <EditorIcon icon={selected?.icon} size={16} />
        <span className="eterx-work-panel-label" data-work-panel-fade="">Open in {selected?.name ?? 'default app'}</span>
      </button>
      <span className="eterx-work-panel-split-separator" aria-hidden="true" />
      <Menu.Root modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
        <Menu.Trigger disabled={pending} aria-label="Choose an editor" className="eterx-work-panel-row eterx-work-panel-split-secondary">
          <ChevronDown size={14} data-open={menuOpen} aria-hidden="true" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content className="eterx-work-panel-options" align="end" sideOffset={5} collisionPadding={8}
            onKeyDown={event => event.stopPropagation()} aria-label="Open project in">
            <Menu.Label>Open project in</Menu.Label>
            {[...editors, { id: 'default', name: 'Default app' }].map(app => (
              <Menu.Item key={app.id} onSelect={() => void open(app.id)}>
                <EditorIcon icon={app.icon} size={14} />
                <span className="eterx-work-panel-label">{app.name}</span>
                {app.id === (selected?.id ?? 'default') && <Check size={14} aria-hidden="true" />}
              </Menu.Item>
            ))}
            <Menu.Separator />
            <Menu.Item onSelect={() => { setError(''); setRevision(value => value + 1); }}>
              <RefreshCw size={14} aria-hidden="true" />
              <span>Refresh editors</span>
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    </div>
    {error && <p className="eterx-work-panel-notice" role="alert">{error}</p>}
  </>;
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
