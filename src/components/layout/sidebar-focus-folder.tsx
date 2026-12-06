import React from 'react';
import { ChevronRight, Copy, FolderClosed, Pin, PinOff, Plus } from 'lucide-react';
import { AdaptiveMenu } from '../ui/adaptive-menu';
import { subscribeAppStorageKeys } from '../../lib/client-storage';
import { isSidebarExpansionPreference, readSidebarExpandedGroups, setSidebarEntries } from '../../lib/sidebar-navigation-preferences';
import type { SidebarFolderDotKind } from '../../lib/sidebar-sort';

const FOLDER_PREVIEW_COUNT = 6;
const dotLabels: Record<Exclude<SidebarFolderDotKind, null>, string> = {
  attention: 'Needs attention',
  failed: 'Failed',
  unread: 'Unread',
  working: 'Working',
};

export function FocusFolder<T extends { id: string }>({
  folderKey, label, path, rows, dot, pinned, activeIds, renderRow, onCreate, onBrowse, onError,
}: {
  folderKey: string;
  label: string;
  path?: string;
  rows: T[];
  dot: SidebarFolderDotKind;
  pinned: boolean;
  activeIds: ReadonlySet<string | null>;
  renderRow: (row: T) => React.ReactNode;
  onCreate: () => void;
  onBrowse: () => void;
  onError: (message: string) => void;
}) {
  const id = React.useId();
  const key = 'focus-project:' + folderKey;
  const [expanded, setExpanded] = React.useState(() => readSidebarExpandedGroups().get(key) ?? true);
  const [showAll, setShowAll] = React.useState(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const anchor = React.useRef<HTMLButtonElement>(null);
  const menu = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => subscribeAppStorageKeys(isSidebarExpansionPreference, () => {
    setExpanded(readSidebarExpandedGroups().get(key) ?? true);
  }), [key]);
  React.useEffect(() => {
    if (!menuOpen) return;
    const frame = requestAnimationFrame(() => menu.current?.querySelector<HTMLButtonElement>('button')?.focus());
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !anchor.current?.contains(event.target)) setMenuOpen(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', dismiss, true);
    };
  }, [menuOpen]);
  const closeMenu = () => {
    setMenuOpen(false);
    anchor.current?.focus({ preventScroll: true });
  };

  const activeRows = (items: readonly T[]) => items.filter(row => activeIds.has(row.id));
  const visible = !expanded ? activeRows(rows)
    : showAll ? rows : [...rows.slice(0, FOLDER_PREVIEW_COUNT), ...activeRows(rows.slice(FOLDER_PREVIEW_COUNT))];

  return (
    <section data-sidebar-section-group className="eterx-focus-folder">
      <div className="eterx-focus-folder-header">
        <button
          ref={anchor}
          type="button"
          data-sidebar-tree-item="true"
          aria-expanded={expanded}
          aria-controls={id}
          aria-haspopup="menu"
          title={path || label}
          onClick={() => {
            setExpanded(!expanded);
            setSidebarEntries('expanded', [key], String(!expanded));
            if (expanded) setShowAll(false);
          }}
          onContextMenu={event => { event.preventDefault(); setMenuOpen(true); }}
          onKeyDown={event => {
            if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
              event.preventDefault();
              setMenuOpen(true);
            }
          }}
        >
          <ChevronRight size={13} className="eterx-focus-folder-chevron" aria-hidden="true" />
          <FolderClosed size={14} aria-hidden="true" />
          <span className="truncate">{label}</span>
          {!expanded && dot && <span className="eterx-focus-folder-dot" data-kind={dot} role="img" aria-label={dotLabels[dot]} />}
        </button>
        <span className="eterx-focus-folder-count">{rows.length}</span>
        <button className="eterx-focus-folder-add" type="button" onClick={onCreate} aria-label={`New chat in ${label}`} title={`New chat in ${label}`}>
          <Plus size={15} aria-hidden="true" />
        </button>
      </div>
      <div id={id} hidden={!visible.length}>
        {visible.map(renderRow)}
        {expanded && rows.length > FOLDER_PREVIEW_COUNT && (
          <button type="button" data-sidebar-tree-item="true" className="eterx-focus-show-more" onClick={() => setShowAll(!showAll)}>
            {showAll ? 'Show fewer chats' : `Show ${rows.length - visible.length} more chats`}
          </button>
        )}
      </div>
      {menuOpen && (
        <AdaptiveMenu portalAnchorRef={anchor} menuRef={menu} role="menu" aria-label={`${label} actions`}
          className="eterx-sidebar-action-menu w-48" onKeyDown={event => {
            if (event.key === 'Escape' || event.key === 'Tab') closeMenu();
            if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
            event.preventDefault();
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
            const index = items.indexOf(document.activeElement as HTMLButtonElement);
            items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
          }}>
          <button type="button" role="menuitem" className="eterx-sidebar-action-item" onClick={() => { closeMenu(); onCreate(); }}>
            <Plus size={14} aria-hidden="true" /> New chat
          </button>
          {path && (
            <>
              <button type="button" role="menuitem" className="eterx-sidebar-action-item" onClick={() => {
                setSidebarEntries('pinned-project', [folderKey], pinned ? null : '1');
                closeMenu();
              }}>
                {pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
                {pinned ? 'Unpin project' : 'Pin project'}
              </button>
              <button type="button" role="menuitem" className="eterx-sidebar-action-item" onClick={() => {
                closeMenu();
                void navigator.clipboard.writeText(path).catch(() => onError('Could not copy the project path.'));
              }}>
                <Copy size={14} aria-hidden="true" /> Copy path
              </button>
            </>
          )}
          <button type="button" role="menuitem" className="eterx-sidebar-action-item" onClick={() => { closeMenu(); onBrowse(); }}>
            <FolderClosed size={14} aria-hidden="true" /> Show these chats
          </button>
        </AdaptiveMenu>
      )}
    </section>
  );
}
