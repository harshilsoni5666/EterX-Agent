'use client';

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Check, FolderClosed, FolderPlus, Plus, Search, X } from 'lucide-react';
import { subscribeAppStorageKeys } from '../../lib/client-storage';
import { isAbsolutePathLike, normalizePathForComparison } from '../../lib/path-utils';
import { labelProjectFolders, readRecentProjects, RECENT_PROJECTS_KEY, rememberProject, type ProjectFolderChoice } from '../../lib/project-folders';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import styles from './project-folder-picker.module.css';

export { projectFolderName } from '../../lib/project-folders';

export function ProjectPickerSearch({ value, onChange, autoFocus = false, placeholder = 'Search projects', label = placeholder }: {
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
  placeholder?: string;
  label?: string;
}) {
  return (
    <label className={styles.search}>
      <Search className={styles.icon} strokeWidth={1.7} aria-hidden="true" />
      <input
        autoFocus={autoFocus}
        data-menu-autofocus
        autoComplete="off"
        spellCheck={false}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={event => onChange(event.target.value)}
      />
      {value && (
        <button
          type="button"
          className={styles.clear}
          aria-label="Clear project search"
          onClick={() => onChange('')}
        >
          <X size={13} strokeWidth={1.8} aria-hidden="true" />
        </button>
      )}
    </label>
  );
}

export function ProjectPickerLabel({ project, showPath = false }: { project: ProjectFolderChoice; showPath?: boolean }) {
  return (
    <span className={styles.label}>
      <span className={styles.labelLine}>
        <span className={styles.name}>{project.name}</span>
        {project.suffix !== undefined && <span className={styles.suffix}>({project.suffix})</span>}
      </span>
      {showPath && project.hasSameName && <small className={styles.detail} dir="auto">{project.path}</small>}
    </span>
  );
}

export function useProjectFolderBrowse(owner: string, workspacePath: string | null, locked: boolean, select: (path: string) => void, onError: () => void, acceptPath?: (path: string) => boolean) {
  const current = useRef({ owner, workspacePath, locked, select, onError, acceptPath });
  current.current = { owner, workspacePath, locked, select, onError, acceptPath };
  const mounted = useRef(false);
  const pending = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  return useCallback(async () => {
    const target = current.current;
    if (pending.current || target.locked) return;
    pending.current = true;
    try {
      const desktop = (window as any).electronAPI;
      const path: string | null = typeof desktop?.selectFolder === 'function'
        ? await desktop.selectFolder()
        : window.prompt('Paste or type your local project folder path:');
      const latest = current.current;
      if (!path?.trim() || !mounted.current || latest.owner !== target.owner || latest.workspacePath !== target.workspacePath || latest.locked) return;
      const folder = path.trim();
      if (latest.acceptPath && !latest.acceptPath(folder)) {
        latest.onError();
        return;
      }
      rememberProject(folder);
      latest.select(folder);
    } catch {
      if (mounted.current && current.current.owner === target.owner) current.current.onError();
    } finally {
      pending.current = false;
    }
  }, []);
}

export function ProjectFolderPicker({
  workspacePath,
  workspaceName,
  locked,
  onSelect,
  onBrowse,
  onClose,
  portalAnchorRef,
  menuRef,
  portalAlign = 'center',
  className,
  appearance = false,
  allowClear = !appearance,
  browseLabel = appearance ? 'Browse folders…' : 'New project',
  extraFolders = [],
  absoluteOnly = Boolean(appearance),
}: {
  workspacePath: string | null;
  workspaceName: string;
  locked: boolean;
  onSelect: (path: string | null) => void;
  onBrowse: () => void;
  onClose: () => void;
  portalAnchorRef?: RefObject<HTMLElement | null>;
  menuRef?: RefObject<HTMLDivElement | null>;
  portalAlign?: 'center' | 'start';
  className?: string;
  appearance?: boolean;
  allowClear?: boolean;
  browseLabel?: string;
  extraFolders?: string[];
  absoluteOnly?: boolean;
}) {
  const [search, setSearch] = useState('');
  const [recentProjects, setRecentProjects] = useState(readRecentProjects);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => subscribeAppStorageKeys([RECENT_PROJECTS_KEY], () => setRecentProjects(readRecentProjects())), []);

  const pathKey = normalizePathForComparison(workspacePath || '');
  const query = search.trim().toLowerCase();
  const pastedPath = search.trim();
  const looksLikePath = absoluteOnly ? isAbsolutePathLike(pastedPath) : /[/\\]/.test(pastedPath);
  const folders = [
    ...(workspacePath ? [{ path: workspacePath, name: workspaceName }] : []),
    ...extraFolders.filter(Boolean).map(path => ({ path, name: '' })),
    ...recentProjects,
  ];
  const projects = labelProjectFolders(absoluteOnly ? folders.filter(folder => isAbsolutePathLike(folder.path)) : folders)
    .filter(project => project.label.toLowerCase().includes(query) || project.path.toLowerCase().includes(query));

  const select = (path: string | null) => {
    if (locked) return;
    if (absoluteOnly || !path || normalizePathForComparison(path) !== pathKey) {
      if (path) rememberProject(path);
      onSelect(path);
    }
    onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      const anchor = appearance ? null : portalAnchorRef?.current || event.currentTarget.parentElement;
      onClose();
      anchor?.querySelector<HTMLButtonElement>(':scope > button')?.focus({ preventScroll: true });
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'ArrowDown' ? (index + 1) % items.length : (index <= 0 ? items.length - 1 : index - 1);
    items[next]?.focus();
  };

  const choices = (
    <>
      <ProjectPickerSearch
        autoFocus
        label="Search projects or paste a folder path"
        value={search}
        onChange={value => {
          setSearch(value);
          if (listRef.current) listRef.current.scrollTop = 0;
        }}
      />
      <div ref={listRef} className={styles.list}>
        {looksLikePath && <button type="button" disabled={locked} className={styles.row} title={pastedPath} onClick={() => select(pastedPath)}>
          <FolderPlus className={styles.icon} aria-hidden="true" />
          <span className={styles.label}>Use pasted path<small className={styles.detail} dir="auto">{pastedPath}</small></span>
        </button>}
        {projects.map(project => {
          const selected = project.key === pathKey;
          return (
            <button key={project.key} type="button" disabled={locked} title={project.path} aria-pressed={selected} className={styles.row} onClick={() => select(project.path)}>
              <FolderClosed className={styles.icon} strokeWidth={1.8} aria-hidden="true" />
              <ProjectPickerLabel project={project} showPath />
              {selected && <Check className={styles.check} strokeWidth={2} aria-hidden="true" />}
            </button>
          );
        })}
        {!projects.length && !looksLikePath && <div className={styles.status} role="status">
          <p>{query ? 'No matching projects' : 'Choose your first project'}</p>
          <p>{query ? 'Try another name or paste a folder path.' : 'Browse or paste a folder path.'}</p>
        </div>}
      </div>
      <div className={styles.actions}>
        <button type="button" disabled={locked} className={styles.row + ' ' + styles.action} onClick={() => { onClose(); onBrowse(); }}>
          <Plus className={styles.icon} strokeWidth={1.8} aria-hidden="true" /><span>{browseLabel}</span>
        </button>
        {allowClear && <button type="button" disabled={locked} className={styles.row + ' ' + styles.action} aria-pressed={!workspacePath} onClick={() => select(null)}>
          <X className={styles.icon} strokeWidth={1.8} aria-hidden="true" /><span className={styles.label}>Don&apos;t work in a project</span>
          {!workspacePath && <Check className={styles.check} strokeWidth={2} aria-hidden="true" />}
        </button>}
      </div>
    </>
  );

  if (appearance) {
    return (
      <div className={[styles.surface, styles.inline, className].filter(Boolean).join(' ')} role="group" aria-label="Workspace folder selector" onKeyDown={handleKeyDown}>
        {choices}
      </div>
    );
  }

  return (
    <AdaptiveMenu
      fade
      className={[styles.surface, styles.popover, 'eterx-frosted-overlay', className].filter(Boolean).join(' ')}
      data-project-picker=""
      heightLimit={360}
      minPreferredSpace={160}
      portalAlign={portalAlign}
      portalAnchorRef={portalAnchorRef}
      menuRef={menuRef}
      role="dialog"
      aria-label="Workspace folder selector"
      onClick={event => event.stopPropagation()}
      onKeyDown={handleKeyDown}
    >
      {choices}
    </AdaptiveMenu>
  );
}
