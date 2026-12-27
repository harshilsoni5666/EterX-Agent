import * as React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Menu from '@radix-ui/react-dropdown-menu';
import {
  Archive, ArrowDownUp, Check, ChevronDown, ChevronRight, Eye, FolderClosed, FolderOpen, LayoutList, List,
  MessageCircle, Monitor, MoreHorizontal, PencilLine, Pin, PinOff, Plus, SlidersHorizontal, SquarePen, X, type LucideIcon,
} from 'lucide-react';
import type { ChatScope } from '../../lib/chat-scope';
import { subscribeAppStorageKeys } from '../../lib/client-storage';
import { getClientPlatform } from '../../lib/platform';
import { syncSidebarTitleOverflows, type buildSidebarNavigation, type SidebarChat, type SidebarPreferences, type SidebarProject } from '../../lib/sidebar-navigation';
import { isSidebarExpansionPreference, readSidebarExpandedGroups, saveSidebarProject, setSidebarEntries, setSidebarOption } from '../../lib/sidebar-navigation-preferences';
import { scrollSidebarItemIntoView } from '../../lib/sidebar-pointer';
import { openLocalFilePath } from '../chat/local-file-link';
import { Tooltip } from '../ui/tooltip';
import styles from './sidebar-navigation.module.css';

export { syncSidebarTitleOverflows };

export function useSidebarTitleOverflowSync(
  containerRef: React.RefObject<HTMLElement | null>,
  enabled: boolean,
  syncKey?: string,
) {
  React.useLayoutEffect(() => {
    const container = containerRef.current;
    if (!enabled || !container) return;
    let frameId = 0;
    let disposed = false;
    const syncNow = () => {
      if (!disposed) syncSidebarTitleOverflows(container);
    };
    const scheduleSync = () => {
      if (disposed || frameId !== 0) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = 0;
        syncNow();
      });
    };
    syncNow();
    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;
    resizeObserver?.observe(container);
    const mutationObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(scheduleSync) : null;
    mutationObserver?.observe(container, { childList: true, subtree: true, characterData: true });
    const handleTransitionEnd = (event: TransitionEvent) => {
      if (event.propertyName === 'padding-inline-end' || event.propertyName === 'padding-right' || event.propertyName === 'padding-left') {
        scheduleSync();
      }
    };
    container.addEventListener('transitionend', handleTransitionEnd);
    void document.fonts?.ready?.then(scheduleSync);
    return () => {
      disposed = true;
      if (frameId !== 0) window.cancelAnimationFrame(frameId);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      container.removeEventListener('transitionend', handleTransitionEnd);
    };
  }, [containerRef, enabled, syncKey]);
}

type SidebarEdit = {
  kind: 'section';
  id?: string;
  name: string;
  trigger?: HTMLButtonElement | null;
  assign?: { id: string; field: 'chat-section' };
};

function useNameMenu(onEdit: (edit: SidebarEdit) => void) {
  const trigger = React.useRef<HTMLButtonElement>(null);
  const openingDialog = React.useRef(false);
  return {
    trigger,
    edit: (target: SidebarEdit) => {
      openingDialog.current = true;
      onEdit({ ...target, trigger: trigger.current });
    },
    onCloseAutoFocus: (event: Event) => {
      if (openingDialog.current) event.preventDefault();
      openingDialog.current = false;
    },
  };
}

export function NavigationMenu({ children, container, ...props }: React.ComponentProps<typeof Menu.Content> & {
  container?: React.ComponentProps<typeof Menu.Portal>['container'];
}) {
  return (
    <Menu.Portal container={container}>
      <Menu.Content data-sidebar-menu="" className={styles.menu} align="end" sideOffset={5} collisionPadding={8} {...props}>
        {children}
      </Menu.Content>
    </Menu.Portal>
  );
}

function NavigationSubmenu({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: React.ReactNode }) {
  return (
    <Menu.Sub>
      <Menu.SubTrigger className={styles.item}>
        <Icon aria-hidden="true" /><span>{label}</span><ChevronRight aria-hidden="true" className={styles.trailing} />
      </Menu.SubTrigger>
      <Menu.Portal>
        <Menu.SubContent data-sidebar-menu="" className={styles.menu} sideOffset={5} collisionPadding={8}>
          {children}
        </Menu.SubContent>
      </Menu.Portal>
    </Menu.Sub>
  );
}

function MenuCheck() {
  return <Menu.ItemIndicator className={styles.trailing}><Check aria-hidden="true" /></Menu.ItemIndicator>;
}

function MenuShortcut({ letter }: { letter: string }) {
  return <kbd className={styles.shortcut} aria-hidden="true">{letter}</kbd>;
}

function activateProjectShortcut(event: React.KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
  const shortcut = event.key.toLowerCase();
  if (!/^[peoa]$/.test(shortcut)) return;
  const item = event.currentTarget.querySelector<HTMLElement>(`[data-shortcut="${shortcut}"]:not([data-disabled])`);
  if (!item) return;
  event.preventDefault();
  item.click();
}

function getProjectFolderActionLabel() {
  const platform = getClientPlatform();
  if (platform === 'windows') return 'Open in Explorer';
  if (platform === 'macos') return 'Open in Finder';
  return 'Open folder';
}

export function SidebarOrganizationMenu({ preferences, projects, onEdit, onOrganize }: {
  preferences: SidebarPreferences;
  projects: readonly SidebarProject<SidebarChat>[];
  onEdit: (edit: SidebarEdit) => void;
  onOrganize: () => void;
}) {
  const hiddenProjects = projects.filter(project => preferences.hiddenProjects.has(project.key));
  const nameMenu = useNameMenu(onEdit);
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger asChild>
        <button ref={nameMenu.trigger} type="button" className={styles.iconButton} aria-label="Organize sidebar" title="Organize sidebar">
          <SlidersHorizontal size={16} aria-hidden="true" />
        </button>
      </Menu.Trigger>
      <NavigationMenu aria-label="Sidebar options" onCloseAutoFocus={nameMenu.onCloseAutoFocus}>
        <NavigationSubmenu label="Organize sidebar" icon={LayoutList}>
          <Menu.RadioGroup value={preferences.organization} onValueChange={value => {
            setSidebarOption('organization', value);
            onOrganize();
          }}>
            <Menu.RadioItem value="project" className={styles.item}><FolderClosed /><span>By project</span><MenuCheck /></Menu.RadioItem>
            <Menu.RadioItem value="connection" className={styles.item}><Monitor /><span>By connection</span><MenuCheck /></Menu.RadioItem>
            <Menu.RadioItem value="list" className={styles.item}><List /><span>In one list</span><MenuCheck /></Menu.RadioItem>
          </Menu.RadioGroup>
        </NavigationSubmenu>
        <NavigationSubmenu label="Sort by" icon={ArrowDownUp}>
          <Menu.RadioGroup value={preferences.sort} onValueChange={value => setSidebarOption('sort', value)}>
            <Menu.RadioItem value="recent" className={styles.item}><span>Recently updated</span><MenuCheck /></Menu.RadioItem>
            <Menu.RadioItem value="oldest" className={styles.item}><span>Oldest activity</span><MenuCheck /></Menu.RadioItem>
            <Menu.RadioItem value="title" className={styles.item}><span>Title</span><MenuCheck /></Menu.RadioItem>
          </Menu.RadioGroup>
        </NavigationSubmenu>
        <NavigationSubmenu label="Show" icon={Eye}>
          <Menu.CheckboxItem className={styles.item} checked={preferences.showProjectChats}
            onSelect={event => event.preventDefault()}
            onCheckedChange={value => setSidebarOption('project-chats', String(value))}>
            <span>Project chats</span><MenuCheck />
          </Menu.CheckboxItem>
          <Menu.CheckboxItem className={styles.item} checked={preferences.showArchivedChats}
            onSelect={event => event.preventDefault()}
            onCheckedChange={value => setSidebarOption('archived-chats', String(value))}>
            <span>Archived chats</span><MenuCheck />
          </Menu.CheckboxItem>
        </NavigationSubmenu>
        {hiddenProjects.length > 0 && (
          <NavigationSubmenu label="Restore removed project" icon={FolderOpen}>
            {hiddenProjects.map(project => (
              <Menu.Item key={project.key} className={styles.item} onSelect={() => setSidebarEntries('hidden-project', [project.key], null)}>
                <FolderClosed /><span>{project.label}</span>
              </Menu.Item>
            ))}
          </NavigationSubmenu>
        )}
        <Menu.Separator className={styles.separator} />
        <Menu.Item className={styles.item} onSelect={() => nameMenu.edit({ kind: 'section', name: '' })}>
          <Plus /><span>New section</span>
        </Menu.Item>
      </NavigationMenu>
    </Menu.Root>
  );
}

export function SidebarNavigationDialog({ edit, onClose }: { edit: SidebarEdit; onClose: () => void }) {
  const [name, setName] = React.useState(edit.name);
  const title = edit.id ? 'Rename section' : 'New section';
  const nameInputId = React.useId();
  const saveName = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    const sectionId = edit.id ?? crypto.randomUUID();
    setSidebarEntries('section', [sectionId], trimmed);
    if (edit.assign) setSidebarEntries(edit.assign.field, [edit.assign.id], sectionId);
    onClose();
  };
  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.dialogOverlay} />
        <Dialog.Content className={styles.dialog} aria-describedby={undefined} onCloseAutoFocus={event => {
          if (!edit.trigger?.isConnected) return;
          event.preventDefault();
          edit.trigger.focus({ preventScroll: true });
        }}>
          <Dialog.Title className={styles.dialogTitle}>{title}</Dialog.Title>
          <form onSubmit={saveName}>
            <label htmlFor={nameInputId}>Section name</label>
            <input id={nameInputId} value={name} onChange={event => setName(event.target.value)}
              onFocus={event => event.currentTarget.select()} autoComplete="off" maxLength={80} required />
            <div className={styles.dialogActions}>
              <Dialog.Close asChild><button type="button">Cancel</button></Dialog.Close>
              <button type="submit" disabled={!name.trim()}>{edit.id ? 'Save' : 'Create'}</button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function SidebarSection({ label, groupKey, expandedGroups, children, action }: {
  label: string;
  groupKey: string;
  expandedGroups: ReadonlyMap<string, boolean>;
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  const expanded = expandedGroups.get(groupKey) ?? true;
  const id = React.useId();
  return (
    <section aria-labelledby={`${id}-heading`} data-sidebar-section={groupKey}>
      <div className={styles.sectionHeader}>
        <button type="button" className={styles.sectionHeading} id={`${id}-heading`} aria-expanded={expanded} aria-controls={id}
          onClick={() => setSidebarEntries('expanded', [groupKey], String(!expanded))}>
          <span>{label}</span><ChevronDown size={12} strokeWidth={1.85} aria-hidden="true" />
        </button>
        {action && <div className={styles.sectionActions}>{action}</div>}
      </div>
      <div id={id} hidden={!expanded} className={styles.sectionBody}>{expanded && children}</div>
    </section>
  );
}

function SidebarChatList<T extends SidebarChat>({ chats, activeChatIds, renderChat, preview = 20 }: {
  chats: readonly T[];
  activeChatIds: ReadonlySet<string | null>;
  renderChat: (chat: T, listId: string) => React.ReactNode;
  preview?: number;
}) {
  const [extra, setExtra] = React.useState(0);
  const listId = React.useId();
  const limit = preview + extra;
  const visible = chats.filter((chat, index) => index < limit || activeChatIds.has(chat.id));
  const hasMore = visible.length < chats.length;
  return (
    <div className={styles.chatList}>
      {visible.map(chat => renderChat(chat, listId))}
      {hasMore && (
        <button type="button" className={styles.showMore} onClick={event => {
          const nextChat = chats.slice(limit, limit + 30).find(chat => !activeChatIds.has(chat.id));
          setExtra(current => current + 30);
          const list = event.currentTarget.parentElement;
          window.requestAnimationFrame(() => {
            const row = nextChat && Array.from(list?.querySelectorAll<HTMLElement>('[data-chat-id]') ?? [])
              .find(element => element.dataset.chatId === nextChat.id);
            row?.focus({ preventScroll: true });
          });
        }}>Show more</button>
      )}
    </div>
  );
}

function SidebarProjectRow<T extends SidebarChat>({
  project, chats, preferences, activeChatIds, runningChats, expandedGroups, initiallyExpanded,
  reveal, onReveal, onScope, onCreate, renderChat, onError, onProjectMoved,
}: {
  project: SidebarProject<T>;
  chats?: readonly T[];
  preferences: SidebarPreferences;
  activeChatIds: ReadonlySet<string | null>;
  runningChats?: ReadonlySet<string>;
  expandedGroups: ReadonlyMap<string, boolean>;
  initiallyExpanded?: boolean;
  reveal: boolean;
  onReveal: () => void;
  onScope: (scope: ChatScope) => void;
  onCreate: (path: string) => void;
  renderChat: (chat: T, listId: string) => React.ReactNode;
  onError: (message: string) => void;
  onProjectMoved: () => void;
}) {
  const id = React.useId();
  const titleButton = React.useRef<HTMLButtonElement>(null);
  const nameInput = React.useRef<HTMLInputElement>(null);
  const skipMenuFocusRestore = React.useRef(false);
  const renameFinished = React.useRef(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [draftName, setDraftName] = React.useState<string | null>(null);
  const editingName = draftName !== null;
  const active = project.chats.some(chat => activeChatIds.has(chat.id));
  const groupKey = `project:${project.key}`;
  const expanded = Boolean(chats && (expandedGroups.get(groupKey) ?? (active || initiallyExpanded)));
  const pinned = preferences.pinnedProjects.has(project.key);
  const archivable = project.chats.filter(chat => !preferences.archivedChats.has(chat.id) && !runningChats?.has(chat.id));
  const runningCount = project.chats.filter(chat => runningChats?.has(chat.id)).length;
  const chatCount = `${project.chats.length} ${project.chats.length === 1 ? 'chat' : 'chats'}`;
  const projectActivity = runningCount ? `${chatCount} · ${runningCount} working` : chatCount;
  const rememberFolder = () => setSidebarEntries('project-path', [project.key], project.path);
  const startProjectChat = () => {
    if (chats) setSidebarEntries('expanded', [groupKey], 'true');
    onCreate(project.path);
  };

  const finishRename = (save: boolean, restoreFocus: boolean) => {
    if (renameFinished.current) return;
    renameFinished.current = true;
    const name = draftName?.trim();
    if (save && name && name !== project.name) saveSidebarProject(project.path, name);
    setDraftName(null);
    if (restoreFocus) window.requestAnimationFrame(() => titleButton.current?.focus({ preventScroll: true }));
  };

  const openProjectFolder = async () => {
    onError('');
    if (!await openLocalFilePath(project.path)) onError(`Could not open the folder for ${project.label}.`);
  };

  const moveProject = (field: 'pinned-project' | 'hidden-project', value: string | null) => {
    skipMenuFocusRestore.current = true;
    rememberFolder();
    setSidebarEntries(field, [project.key], value);
    onProjectMoved();
  };

  React.useLayoutEffect(() => {
    if (!editingName) return;
    nameInput.current?.focus({ preventScroll: true });
    nameInput.current?.select();
  }, [editingName]);

  React.useEffect(() => {
    if (!reveal) return;
    const frame = window.requestAnimationFrame(() => {
      const button = titleButton.current;
      if (!button) return;
      scrollSidebarItemIntoView(button);
      button.focus({ preventScroll: true });
      onReveal();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [onReveal, reveal]);

  return (
    <div>
      <Tooltip side="right" delay={320} disabled={menuOpen || editingName} contentWidth={270} contentHeight={112}
        cardClassName={styles.projectPreview} content={
          <div className={styles.projectSummary}>
            <div className={styles.projectSummaryTitle}>
              <FolderOpen size={16} aria-hidden="true" />
              <strong>{project.label}</strong>
              {pinned && <Pin size={13} className={styles.trailing} aria-hidden="true" />}
            </div>
            <div><MessageCircle size={14} aria-hidden="true" /><span>{projectActivity}</span></div>
            <div className={styles.projectSummaryPath}><FolderClosed size={14} aria-hidden="true" /><span dir="auto">{project.path}</span></div>
          </div>
        }>
        <div className={styles.projectRow}>
          {editingName ? (
            <label className={styles.projectTitle + ' ' + styles.projectNameEditor}>
              <FolderOpen size={16} aria-hidden="true" />
              <input ref={nameInput} value={draftName} maxLength={80} aria-label="Project name" autoComplete="off"
                onChange={event => setDraftName(event.target.value)}
                onBlur={() => finishRename(true, false)}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
                  event.preventDefault();
                  event.stopPropagation();
                  finishRename(event.key === 'Enter', true);
                }} />
            </label>
          ) : (
            <button ref={titleButton} type="button" className={styles.projectTitle} aria-expanded={chats ? expanded : undefined}
              aria-controls={chats ? id : undefined} aria-describedby={`${id}-project-details`}
              onClick={() => {
                if (chats) setSidebarEntries('expanded', [groupKey], String(!expanded));
                else onScope({ kind: 'project', path: project.path });
              }}>
              {expanded ? <FolderOpen size={15} aria-hidden="true" /> : <FolderClosed size={15} aria-hidden="true" />}
              <span data-sidebar-chat-title="" className={styles.projectTitleText}>{project.label}</span>
            </button>
          )}
          <span id={`${id}-project-details`} className="sr-only">{projectActivity}. {project.path}</span>
          <div className={styles.projectActions}>
            <Menu.Root modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
              <Menu.Trigger asChild>
                <button type="button" className={`${styles.iconButton} ${styles.rowAction}`} aria-label={`Options for ${project.label}`}>
                  <MoreHorizontal size={16} aria-hidden="true" />
                </button>
              </Menu.Trigger>
              <NavigationMenu align="start" alignOffset={-5} aria-label={`Project options for ${project.label}`}
                onCloseAutoFocus={event => {
                  if (skipMenuFocusRestore.current) event.preventDefault();
                  skipMenuFocusRestore.current = false;
                }} onKeyDown={activateProjectShortcut}>
                <Menu.Item className={styles.item} aria-keyshortcuts="P" data-shortcut="p"
                  onSelect={() => moveProject('pinned-project', pinned ? null : '1')}>
                  {pinned ? <PinOff /> : <Pin />}<span>{pinned ? 'Unpin project' : 'Pin project'}</span><MenuShortcut letter="P" />
                </Menu.Item>
                <Menu.Item className={styles.item} aria-keyshortcuts="E" data-shortcut="e" onSelect={() => {
                  skipMenuFocusRestore.current = true;
                  renameFinished.current = false;
                  setDraftName(project.name);
                }}>
                  <PencilLine /><span>Edit name</span><MenuShortcut letter="E" />
                </Menu.Item>
                <Menu.Separator className={styles.separator} />
                <Menu.Item className={styles.item} aria-keyshortcuts="O" data-shortcut="o" onSelect={() => void openProjectFolder()}>
                  <FolderOpen /><span>{getProjectFolderActionLabel()}</span><MenuShortcut letter="O" />
                </Menu.Item>
                <Menu.Item className={styles.item} aria-keyshortcuts="A" data-shortcut="a" disabled={archivable.length === 0}
                  onSelect={() => setSidebarEntries('archived-chat', archivable.map(chat => chat.id), '1')}>
                  <Archive /><span>Archive chats</span><MenuShortcut letter="A" />
                </Menu.Item>
                <Menu.Separator className={styles.separator} />
                <Menu.Item className={styles.item} onSelect={() => moveProject('hidden-project', '1')}>
                  <X /><span>Remove project</span>
                </Menu.Item>
              </NavigationMenu>
            </Menu.Root>
            <button type="button" className={`${styles.iconButton} ${styles.rowAction}`} title="New project chat"
              aria-label={`New chat in ${project.label}`} onClick={startProjectChat}>
              <SquarePen size={15} aria-hidden="true" />
            </button>
          </div>
        </div>
      </Tooltip>
      {chats && (
        <div id={id} hidden={!expanded} className={styles.projectChats}>
          {expanded && (chats.length ? <SidebarChatList chats={chats} activeChatIds={activeChatIds} renderChat={renderChat} preview={5} />
            : <p className={styles.empty}>{preferences.showProjectChats ? 'No chats' : 'Project chats are hidden'}</p>)}
        </div>
      )}
    </div>
  );
}

function SidebarCustomSectionMenu({ section, preferences, onEdit }: {
  section: { id: string; name: string };
  preferences: SidebarPreferences;
  onEdit: (edit: SidebarEdit) => void;
}) {
  const nameMenu = useNameMenu(onEdit);
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger asChild>
        <button ref={nameMenu.trigger} type="button" className={styles.iconButton} aria-label={`Options for ${section.name}`}>
          <MoreHorizontal size={16} aria-hidden="true" />
        </button>
      </Menu.Trigger>
      <NavigationMenu aria-label={`Options for ${section.name}`} onCloseAutoFocus={nameMenu.onCloseAutoFocus}>
        <Menu.Item className={styles.item} onSelect={() => nameMenu.edit({ kind: 'section', id: section.id, name: section.name })}>
          <PencilLine /><span>Rename section</span>
        </Menu.Item>
        <Menu.Item className={styles.item} onSelect={() => {
          setSidebarEntries('project-section', Array.from(preferences.projectSections)
            .filter(([, sectionId]) => sectionId === section.id).map(([id]) => id), null);
          setSidebarEntries('chat-section', Array.from(preferences.chatSections)
            .filter(([, sectionId]) => sectionId === section.id).map(([id]) => id), null);
          setSidebarEntries('expanded', [`section:${section.id}`], null);
          setSidebarEntries('section', [section.id], null);
        }}><X /><span>Remove section</span></Menu.Item>
      </NavigationMenu>
    </Menu.Root>
  );
}

export function SidebarHistory<T extends SidebarChat>({ model, preferences, activeChatIds, runningChats, onEdit, onScope, onCreate, renderChat, projectActions, recentActions, revealProjectKey, onRevealProject, showEmpty }: {
  model: ReturnType<typeof buildSidebarNavigation<T>>;
  preferences: SidebarPreferences;
  activeChatIds: ReadonlySet<string | null>;
  runningChats?: ReadonlySet<string>;
  onEdit: (edit: SidebarEdit) => void;
  onScope: (scope: ChatScope) => void;
  onCreate: (path: string) => void;
  renderChat: (chat: T, listId: string) => React.ReactNode;
  projectActions?: React.ReactNode;
  recentActions?: React.ReactNode;
  revealProjectKey: string | null;
  onRevealProject: () => void;
  showEmpty: boolean;
}) {
  const [error, setError] = React.useState('');
  const [expandedGroups, setExpandedGroups] = React.useState<ReadonlyMap<string, boolean>>(() => new Map());
  const history = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    const update = () => setExpandedGroups(readSidebarExpandedGroups());
    update();
    return subscribeAppStorageKeys(isSidebarExpansionPreference, update);
  }, []);
  const firstProject = model.pinnedProjects[0] ?? model.sections.find(section => section.projects.length)?.projects[0] ?? model.visibleProjects[0];
  const showFirstProject = !Array.from(activeChatIds).some(Boolean);
  const [autoExpandedProjects, setAutoExpandedProjects] = React.useState<ReadonlySet<string>>(() => new Set());
  const defaultExpandedKeys = React.useMemo(() => {
    if (!model.byProject) return [] as string[];
    const keys: string[] = [];
    const allProjects = [
      ...model.pinnedProjects,
      ...model.sections.flatMap(section => section.projects),
      ...model.visibleProjects,
    ];
    for (const project of allProjects) {
      if (project.chats.some(chat => activeChatIds.has(chat.id))) {
        keys.push(`project:${project.key}`);
      }
    }
    if (showFirstProject && firstProject) keys.push(`project:${firstProject.key}`);
    return keys;
  }, [activeChatIds, firstProject, model.byProject, model.pinnedProjects, model.sections, model.visibleProjects, showFirstProject]);
  const defaultExpandedKeySet = React.useMemo(() => new Set(defaultExpandedKeys), [defaultExpandedKeys]);
  React.useEffect(() => {
    if (defaultExpandedKeys.length === 0) return;
    setAutoExpandedProjects(current => {
      if (defaultExpandedKeys.every(key => current.has(key))) return current;
      const next = new Set(current);
      for (const key of defaultExpandedKeys) next.add(key);
      return next;
    });
  }, [defaultExpandedKeys]);
  const focusProjectList = () => {
    window.requestAnimationFrame(() => {
      const heading = history.current?.querySelector<HTMLButtonElement>(
        '[data-sidebar-section="projects"] button[aria-expanded], [data-sidebar-section="recents"] button[aria-expanded]',
      );
      heading?.focus({ preventScroll: true });
    });
  };
  const renderProject = (project: SidebarProject<T>) => {
    const projectGroupKey = `project:${project.key}`;
    return (
      <SidebarProjectRow key={project.key} project={project} preferences={preferences} activeChatIds={activeChatIds} runningChats={runningChats}
        chats={model.byProject ? model.projectsByPath.get(project.key) ?? [] : undefined} expandedGroups={expandedGroups}
        reveal={project.key === revealProjectKey} onReveal={onRevealProject}
        initiallyExpanded={defaultExpandedKeySet.has(projectGroupKey) || autoExpandedProjects.has(projectGroupKey)} onScope={onScope}
        onCreate={onCreate} renderChat={renderChat} onError={setError} onProjectMoved={focusProjectList} />
    );
  };
  const renderList = (chats: T[]) => <SidebarChatList chats={chats} activeChatIds={activeChatIds} renderChat={renderChat} />;
  return (
    <div ref={history} className={styles.history}>
      {error && <div role="alert" className={styles.notice}>{error}
        <button type="button" className={styles.iconButton} aria-label="Dismiss message" onClick={() => setError('')}><X size={14} /></button>
      </div>}
      {Boolean(model.pinnedChats.length || model.pinnedProjects.length) && (
        <SidebarSection label="Pinned" groupKey="pinned" expandedGroups={expandedGroups}>
          {model.pinnedProjects.map(renderProject)}
          {renderList(model.pinnedChats)}
        </SidebarSection>
      )}
      {model.sections.map(section => (
        <SidebarSection key={section.id} label={section.name} groupKey={`section:${section.id}`} expandedGroups={expandedGroups} action={(
          <SidebarCustomSectionMenu section={section} preferences={preferences} onEdit={onEdit} />
        )}>
          {section.projects.map(renderProject)}
          {renderList(section.chats)}
          {section.projects.length === 0 && section.chats.length === 0 && <p className={styles.empty}>No chats or projects in this section</p>}
        </SidebarSection>
      ))}
      {model.byProject && (
        <SidebarSection label="Projects" groupKey="projects" expandedGroups={expandedGroups} action={projectActions}>
          {model.visibleProjects.map(renderProject)}
        </SidebarSection>
      )}
      {model.connections.map(connection => (
        <SidebarSection key={connection.id} label={connection.label} groupKey={`connection:${connection.id}`} expandedGroups={expandedGroups}>
          {renderList(connection.chats)}
        </SidebarSection>
      ))}
      {(model.allChats || model.recents.length > 0) && (
        <SidebarSection label={model.allChats ? 'Recents' : 'Chats'} groupKey={model.allChats ? 'recents' : 'selected-chats'} expandedGroups={expandedGroups} action={recentActions}>
          {model.recents.length ? renderList(model.recents) : showEmpty && <p className={styles.empty}>No recent chats</p>}
        </SidebarSection>
      )}
      {preferences.showArchivedChats && (
        <SidebarSection label="Archived chats" groupKey="archived" expandedGroups={expandedGroups}>
          {model.archivedChats.length ? renderList(model.archivedChats) : <p className={styles.empty}>No archived chats</p>}
        </SidebarSection>
      )}
    </div>
  );
}

export type { SidebarEdit };
