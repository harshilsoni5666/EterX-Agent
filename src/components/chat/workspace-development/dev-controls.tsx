'use client';

import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import * as Select from '@radix-ui/react-select';
import {
  Check,
  ChevronDown,
  ChevronUp,
  FileCode,
  FileDiff,
  FileMinus,
  FilePlus,
  Plus,
  Search,
  X,
} from 'lucide-react';
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

const EMPTY_VALUE_SENTINEL = '__eterx_dev_empty__';

function encodeSelectValue(value: string): string {
  return value === '' ? EMPTY_VALUE_SENTINEL : value;
}

function decodeSelectValue(value: string): string {
  return value === EMPTY_VALUE_SENTINEL ? '' : value;
}

function splitFilePath(filePath: string): { dir: string; name: string } {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  if (slash < 0) return { dir: '', name: filePath };
  return {
    dir: filePath.slice(0, slash + 1),
    name: filePath.slice(slash + 1),
  };
}

function fileStatusMeta(status?: string): { code: string; tone: string; label: string; icon: ReactNode } {
  const normalized = (status || '').toLowerCase();
  if (normalized === 'added' || normalized === 'a') {
    return { code: 'A', tone: 'added', label: 'Added', icon: <FilePlus size={13} aria-hidden="true" /> };
  }
  if (normalized === 'removed' || normalized === 'deleted' || normalized === 'd') {
    return { code: 'D', tone: 'removed', label: 'Deleted', icon: <FileMinus size={13} aria-hidden="true" /> };
  }
  if (normalized === 'copied' || normalized === 'c') {
    return { code: 'C', tone: 'renamed', label: 'Copied', icon: <FileCode size={13} aria-hidden="true" /> };
  }
  if (normalized === 'renamed' || normalized === 'r') {
    return { code: 'R', tone: 'renamed', label: 'Renamed', icon: <FileCode size={13} aria-hidden="true" /> };
  }
  return { code: 'M', tone: 'modified', label: 'Modified', icon: <FileDiff size={13} aria-hidden="true" /> };
}

interface PopoverCoords {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
}

function useAnchoredPopover(options: {
  open: boolean;
  setOpen: (open: boolean) => void;
  active: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  menuRef: RefObject<HTMLElement | null>;
  minWidth?: number;
  maxWidth?: number;
}) {
  const { open, setOpen, active, anchorRef, menuRef, minWidth = 240, maxWidth = 440 } = options;
  const [coords, setCoords] = useState<PopoverCoords>({ top: 0, left: 0, width: minWidth, maxHeight: 320 });

  useEffect(() => {
    if (!active && open) setOpen(false);
  }, [active, open, setOpen]);

  useEffect(() => {
    if (!open) return;

    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const viewportW = window.innerWidth;
      const viewportH = window.innerHeight;
      const gutter = 10;
      const width = Math.min(maxWidth, Math.max(minWidth, rect.width), viewportW - gutter * 2);
      const spaceBelow = viewportH - rect.bottom - gutter;
      const spaceAbove = rect.top - gutter;
      const placeAbove = spaceBelow < 210 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(160, Math.min(340, (placeAbove ? spaceAbove : spaceBelow) - 8));
      const estimatedMenuHeight = Math.min(maxHeight, menuRef.current?.offsetHeight || maxHeight);
      const top = placeAbove
        ? Math.max(gutter, rect.top - estimatedMenuHeight - 6)
        : Math.min(viewportH - gutter - 120, rect.bottom + 6);
      const left = Math.max(gutter, Math.min(rect.left, viewportW - width - gutter));

      setCoords({ top, left, width, maxHeight });
    };

    updatePosition();
    const raf = requestAnimationFrame(updatePosition);

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        anchorRef.current?.focus({ preventScroll: true });
      }
    };

    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, setOpen, anchorRef, menuRef, minWidth, maxWidth]);

  return coords;
}

export interface DevSelectOption {
  value: string;
  label: string;
  description?: string;
  badge?: string;
  disabled?: boolean;
  icon?: ReactNode;
}

export function DevSelect({
  value,
  onValueChange,
  options,
  ariaLabel,
  placeholder = 'Select…',
  disabled = false,
  active = true,
  icon,
  className,
  triggerClassName,
  contentClassName,
  align = 'start',
}: {
  value: string;
  onValueChange: (value: string) => void;
  options: DevSelectOption[];
  ariaLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  active?: boolean;
  icon?: ReactNode;
  className?: string;
  triggerClassName?: string;
  contentClassName?: string;
  align?: 'start' | 'center' | 'end';
}) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!active && open) setOpen(false);
  }, [active, open]);

  const encodedValue = encodeSelectValue(value);
  const selectedOption = useMemo(
    () => options.find(option => option.value === value),
    [options, value],
  );

  return (
    <Select.Root
      value={encodedValue}
      open={open && active}
      onOpenChange={next => {
        if (!disabled && active) setOpen(next);
        else if (!next) setOpen(false);
      }}
      onValueChange={next => onValueChange(decodeSelectValue(next))}
      disabled={disabled}
    >
      <Select.Trigger
        aria-label={ariaLabel}
        className={['eterx-dev-select-trigger', className, triggerClassName].filter(Boolean).join(' ')}
      >
        {icon && <span className="eterx-dev-select-icon" aria-hidden="true">{icon}</span>}
        <span className="eterx-dev-select-value" data-placeholder={!selectedOption ? 'true' : undefined}>
          <Select.Value placeholder={placeholder}>
            {selectedOption?.label ?? placeholder}
          </Select.Value>
        </span>
        <Select.Icon className="eterx-dev-select-chevron" aria-hidden="true">
          <ChevronDown size={13} />
        </Select.Icon>
      </Select.Trigger>

      <Select.Portal>
        <Select.Content
          position="popper"
          sideOffset={6}
          align={align}
          collisionPadding={10}
          data-dev-popover="true"
          className={['eterx-dev-select-content', contentClassName].filter(Boolean).join(' ')}
        >
          <Select.ScrollUpButton className="eterx-dev-select-scroll">
            <ChevronUp size={13} aria-hidden="true" />
          </Select.ScrollUpButton>
          <Select.Viewport className="eterx-dev-select-viewport">
            {options.map(option => (
              <Select.Item
                key={encodeSelectValue(option.value)}
                value={encodeSelectValue(option.value)}
                disabled={option.disabled}
                className="eterx-dev-select-item"
              >
                <span className="eterx-dev-select-item-main">
                  {option.icon && <span className="eterx-dev-select-item-icon" aria-hidden="true">{option.icon}</span>}
                  <span className="eterx-dev-select-item-copy">
                    <Select.ItemText>{option.label}</Select.ItemText>
                    {option.description && <span className="eterx-dev-select-item-desc">{option.description}</span>}
                  </span>
                </span>
                <span className="eterx-dev-select-item-meta">
                  {option.badge && <span className="eterx-dev-select-item-badge">{option.badge}</span>}
                  <Select.ItemIndicator className="eterx-dev-select-check" aria-hidden="true">
                    <Check size={13} />
                  </Select.ItemIndicator>
                </span>
              </Select.Item>
            ))}
          </Select.Viewport>
          <Select.ScrollDownButton className="eterx-dev-select-scroll">
            <ChevronDown size={13} aria-hidden="true" />
          </Select.ScrollDownButton>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}

export interface DevActionMenuItem {
  id: string;
  label: string;
  description?: string;
  icon?: ReactNode;
  disabled?: boolean;
  danger?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export function DevActionMenu({
  items,
  label,
  disabled = false,
  active = true,
  trigger,
  triggerClassName,
  align = 'end',
}: {
  items: DevActionMenuItem[];
  label: string;
  disabled?: boolean;
  active?: boolean;
  trigger: ReactNode;
  triggerClassName?: string;
  align?: 'start' | 'center' | 'end';
}) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!active && open) setOpen(false);
  }, [active, open]);

  return (
    <DropdownMenu.Root
      open={open && active}
      onOpenChange={next => {
        if (!disabled && active) setOpen(next);
        else if (!next) setOpen(false);
      }}
    >
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className={triggerClassName || 'eterx-git-icon-button'}
          aria-label={label}
          title={label}
          disabled={disabled}
        >
          {trigger}
        </button>
      </DropdownMenu.Trigger>

      <DropdownMenu.Portal>
        <DropdownMenu.Content
          sideOffset={6}
          align={align}
          collisionPadding={10}
          data-dev-popover="true"
          className="eterx-dev-menu-content"
        >
          {items.map(item => (
            <div key={item.id}>
              {item.separatorBefore && <DropdownMenu.Separator className="eterx-dev-menu-separator" />}
              <DropdownMenu.Item
                disabled={item.disabled}
                onSelect={item.onSelect}
                className={['eterx-dev-menu-item', item.danger ? 'is-danger' : ''].filter(Boolean).join(' ')}
              >
                {item.icon && <span className="eterx-dev-menu-item-icon" aria-hidden="true">{item.icon}</span>}
                <span className="eterx-dev-menu-item-copy">
                  <span className="eterx-dev-menu-item-label">{item.label}</span>
                  {item.description && <span className="eterx-dev-menu-item-desc">{item.description}</span>}
                </span>
              </DropdownMenu.Item>
            </div>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export interface TrackerProjectOption {
  key: string;
  name: string;
}

export function TrackerProjectPicker({
  tracker,
  value,
  choices,
  loading = false,
  active = true,
  onSelect,
}: {
  tracker: 'jira' | 'linear';
  value: string;
  choices?: TrackerProjectOption[];
  loading?: boolean;
  active?: boolean;
  onSelect: (projectKey: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const coords = useAnchoredPopover({
    open,
    setOpen,
    active,
    anchorRef: buttonRef,
    menuRef,
    minWidth: 270,
    maxWidth: 360,
  });

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setHighlightedIndex(0);
    const raf = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const trimmedQuery = query.trim();
  const normalizedKey = trimmedQuery.toUpperCase().slice(0, 32);
  const lowerQuery = trimmedQuery.toLowerCase();

  const filtered = useMemo(() => {
    const items = choices || [];
    if (!lowerQuery) return items;
    return items.filter(
      item => item.key.toLowerCase().includes(lowerQuery) || item.name.toLowerCase().includes(lowerQuery),
    );
  }, [choices, lowerQuery]);

  const hasExactKeyMatch = useMemo(
    () => Boolean(normalizedKey) && filtered.some(item => item.key.toUpperCase() === normalizedKey),
    [filtered, normalizedKey],
  );

  const selectableRows = useMemo(() => {
    const rows: Array<{ key: string; name: string; custom?: boolean }> = filtered.map(item => ({
      key: item.key,
      name: item.name,
    }));
    if (normalizedKey && !hasExactKeyMatch) {
      rows.unshift({ key: normalizedKey, name: tracker === 'jira' ? 'Use custom project key' : 'Use custom team key', custom: true });
    }
    return rows;
  }, [filtered, normalizedKey, hasExactKeyMatch, tracker]);

  useEffect(() => {
    setHighlightedIndex(current => {
      if (selectableRows.length === 0) return 0;
      return Math.min(current, selectableRows.length - 1);
    });
  }, [selectableRows.length]);

  const currentChoice = useMemo(
    () => choices?.find(item => item.key.toUpperCase() === value.toUpperCase()),
    [choices, value],
  );

  const commitSelection = (key: string) => {
    const cleaned = key.trim().toUpperCase().slice(0, 32);
    if (!cleaned) return;
    onSelect(cleaned);
    setOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (selectableRows.length > 0) {
        setHighlightedIndex(index => (index + 1) % selectableRows.length);
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (selectableRows.length > 0) {
        setHighlightedIndex(index => (index - 1 + selectableRows.length) % selectableRows.length);
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const chosen = selectableRows[highlightedIndex];
      if (chosen) commitSelection(chosen.key);
      else if (normalizedKey) commitSelection(normalizedKey);
    }
  };

  const entityNoun = tracker === 'jira' ? 'Project' : 'Team';

  return (
    <div className="eterx-dev-picker">
      <button
        ref={buttonRef}
        type="button"
        className="eterx-dev-select-trigger eterx-dev-picker-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={value ? `${entityNoun} · ${value}` : `Choose ${entityNoun.toLowerCase()}`}
        onClick={() => setOpen(current => !current)}
      >
        <span className="eterx-dev-picker-label">
          {value ? (
            <>
              <span className="eterx-dev-key-badge">{value}</span>
              {currentChoice?.name && currentChoice.name !== value && (
                <span className="eterx-dev-picker-sub">{currentChoice.name}</span>
              )}
            </>
          ) : (
            <span className="eterx-dev-select-value" data-placeholder="true">
              {tracker === 'jira' ? 'Choose project…' : 'Choose team…'}
            </span>
          )}
        </span>
        <ChevronDown
          size={13}
          aria-hidden="true"
          className={`eterx-dev-picker-chevron${open ? ' is-open' : ''}`}
        />
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          data-dev-popover="true"
          className="eterx-dev-popover"
          style={{
            top: `${coords.top}px`,
            left: `${coords.left}px`,
            width: `${coords.width}px`,
          } as CSSProperties}
        >
          <div className="eterx-dev-popover-search">
            <Search size={13} aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              maxLength={48}
              aria-label={`Search or enter ${entityNoun.toLowerCase()} key`}
              placeholder={tracker === 'jira' ? 'Search or enter project key…' : 'Search or enter team key…'}
              onChange={event => {
                setQuery(event.target.value);
                setHighlightedIndex(0);
              }}
              onKeyDown={handleKeyDown}
            />
            {query && (
              <button
                type="button"
                className="eterx-dev-popover-clear"
                aria-label="Clear filter"
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus({ preventScroll: true });
                }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>

          <div
            className="eterx-dev-popover-list"
            role="listbox"
            aria-label={`${entityNoun} list`}
            style={{ maxHeight: `${Math.max(120, coords.maxHeight - 52)}px` }}
          >
            {loading && !choices?.length ? (
              <div className="eterx-dev-popover-loading" aria-live="polite">
                <span className="eterx-dev-skeleton-line" style={{ width: '78%' }} />
                <span className="eterx-dev-skeleton-line" style={{ width: '62%' }} />
                <span className="eterx-dev-skeleton-line" style={{ width: '70%' }} />
              </div>
            ) : selectableRows.length === 0 ? (
              <div className="eterx-dev-popover-empty">
                {choices?.length ? 'No matching projects found. Type a key above.' : 'Type a key above to open.'}
              </div>
            ) : (
              selectableRows.map((row, index) => {
                const selected = !row.custom && value.toUpperCase() === row.key.toUpperCase();
                const highlighted = index === highlightedIndex;
                return (
                  <button
                    key={`${row.custom ? 'custom-' : ''}${row.key}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`eterx-dev-popover-item${highlighted ? ' is-highlighted' : ''}${selected ? ' is-selected' : ''}`}
                    onMouseEnter={() => setHighlightedIndex(index)}
                    onClick={() => commitSelection(row.key)}
                  >
                    <span className="eterx-dev-popover-item-main">
                      {row.custom ? (
                        <Plus size={13} className="eterx-dev-popover-custom-icon" aria-hidden="true" />
                      ) : null}
                      <span className="eterx-dev-key-badge">{row.key}</span>
                      <span className="eterx-dev-popover-item-name">{row.name}</span>
                    </span>
                    {selected && <Check size={13} className="eterx-dev-select-check" aria-hidden="true" />}
                  </button>
                );
              })
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

export interface PullFilePickerItem {
  path: string;
  status?: string;
  additions: number;
  deletions: number;
  binary?: boolean;
  incomplete?: boolean;
}

function PickerLineStats({ file }: { file: PullFilePickerItem }) {
  return <span className="eterx-dev-file-stats">
    {file.binary ? 'Binary' : file.incomplete ? 'Partial' : <>
      <span className="is-added">+{file.additions}</span>
      <span className="is-removed">−{file.deletions}</span>
    </>}
  </span>;
}

export function PullFilePicker({
  items,
  value,
  active = true,
  viewed,
  onSelect,
}: {
  items: PullFilePickerItem[];
  value: string;
  active?: boolean;
  viewed?: ReadonlySet<string>;
  onSelect: (path: string) => void;
}) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const coords = useAnchoredPopover({
    open,
    setOpen,
    active,
    anchorRef: buttonRef,
    menuRef,
    minWidth: 300,
    maxWidth: 520,
  });

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const lowerQuery = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!lowerQuery) return items;
    return items.filter(item => item.path.toLowerCase().includes(lowerQuery));
  }, [items, lowerQuery]);

  useEffect(() => {
    setHighlightedIndex(current => {
      if (filtered.length === 0) return 0;
      return Math.min(current, filtered.length - 1);
    });
  }, [filtered.length]);

  const selected = useMemo(
    () => items.find(item => item.path === value) || items[0],
    [items, value],
  );

  useEffect(() => {
    if (!open) return;
    document.getElementById(listId + '-' + highlightedIndex)?.scrollIntoView({ block: 'nearest' });
  }, [open, listId, highlightedIndex, filtered]);

  if (!selected) return null;

  const selectedParts = splitFilePath(selected.path);
  const selectedMeta = fileStatusMeta(selected.status);
  const selectedNumber = Math.max(1, items.findIndex(item => item.path === selected.path) + 1);

  const commit = (path: string) => {
    onSelect(path);
    setOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (filtered.length > 0) setHighlightedIndex(index => (index + 1) % filtered.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (filtered.length > 0) setHighlightedIndex(index => (index - 1 + filtered.length) % filtered.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = filtered[highlightedIndex];
      if (target) commit(target.path);
    }
  };

  return (
    <div className="eterx-dev-picker eterx-dev-file-dropdown">
      <button
        ref={buttonRef}
        type="button"
        className="eterx-dev-select-trigger eterx-dev-file-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Changed file · ${selected.path}`}
        title={selected.path}
        onClick={() => {
          setQuery('');
          setHighlightedIndex(selectedNumber - 1);
          setOpen(current => !current);
        }}
      >
        <span className={`eterx-dev-file-status is-${selectedMeta.tone}`} title={selectedMeta.label}>
          {selectedMeta.icon}
        </span>
        <span className="eterx-dev-file-path-copy">
          {selectedParts.dir && <span className="eterx-dev-file-dir">{selectedParts.dir}</span>}
          <span className="eterx-dev-file-name">{selectedParts.name}</span>
        </span>
        <PickerLineStats file={selected} />
        <span className="eterx-dev-file-count">{selectedNumber}/{items.length}</span>
        <ChevronDown
          size={13}
          aria-hidden="true"
          className={`eterx-dev-picker-chevron${open ? ' is-open' : ''}`}
        />
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          data-dev-popover="true"
          className="eterx-dev-popover eterx-dev-file-popover"
          style={{
            top: `${coords.top}px`,
            left: `${coords.left}px`,
            width: `${coords.width}px`,
          } as CSSProperties}
        >
          <div className="eterx-dev-popover-search">
            <Search size={13} aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              maxLength={120}
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={filtered.length ? listId + '-' + highlightedIndex : undefined}
              aria-label="Filter changed files"
              placeholder="Filter changed files…"
              onChange={event => {
                setQuery(event.target.value);
                setHighlightedIndex(0);
              }}
              onKeyDown={handleKeyDown}
            />
            {query && (
              <button
                type="button"
                className="eterx-dev-popover-clear"
                aria-label="Clear filter"
                onClick={() => {
                  setQuery('');
                  setHighlightedIndex(selectedNumber - 1);
                  inputRef.current?.focus({ preventScroll: true });
                }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>

          <div
            id={listId}
            className="eterx-dev-popover-list"
            role="listbox"
            aria-label="Changed files"
            style={{ maxHeight: `${Math.max(120, coords.maxHeight - 52)}px` }}
          >
            {filtered.length === 0 ? (
              <div className="eterx-dev-popover-empty">No files match “{query}”.</div>
            ) : (
              filtered.map((item, index) => {
                const parts = splitFilePath(item.path);
                const meta = fileStatusMeta(item.status);
                const isSelected = item.path === selected.path;
                const isHighlighted = index === highlightedIndex;
                return (
                  <button
                    key={item.path}
                    id={listId + '-' + index}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={isSelected}
                    className={`eterx-dev-popover-item${isHighlighted ? ' is-highlighted' : ''}${isSelected ? ' is-selected' : ''}`}
                    onMouseEnter={() => setHighlightedIndex(index)}
                    onClick={() => commit(item.path)}
                  >
                    <span className="eterx-dev-popover-item-main">
                      <span className={`eterx-dev-file-badge is-${meta.tone}`} aria-hidden="true">{meta.code}</span>
                      <span className="eterx-dev-file-path-copy">
                        {parts.dir && <span className="eterx-dev-file-dir">{parts.dir}</span>}
                        <span className="eterx-dev-file-name">{parts.name}</span>
                      </span>
                    </span>
                    <span className="eterx-dev-select-item-meta">
                      {viewed?.has(item.path) && <span className="eterx-dev-file-viewed">Viewed</span>}
                      <PickerLineStats file={item} />
                      {isSelected && <Check size={13} className="eterx-dev-select-check" aria-hidden="true" />}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
