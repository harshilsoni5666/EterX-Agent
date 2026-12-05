import * as React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Menu from '@radix-ui/react-dropdown-menu';
import {
  Archive, ArrowDownUp, Check, ChevronDown, ChevronRight, Eye, FolderClosed, FolderOpen, LayoutList, List,
  Monitor, MoreHorizontal, PencilLine, Pin, PinOff, Plus, SlidersHorizontal, SquarePen, X, type LucideIcon,
} from 'lucide-react';
import { chatWorkspaceName, type ChatScope } from '../../lib/chat-scope';
import { subscribeAppStorageKeys } from '../../lib/client-storage';
import type { buildSidebarNavigation, SidebarChat, SidebarPreferences, SidebarProject } from '../../lib/sidebar-navigation';
import { isSidebarExpansionPreference, readSidebarExpandedGroups, setSidebarEntries, setSidebarOption } from '../../lib/sidebar-navigation-preferences';
import styles from './sidebar-navigation.module.css';

type SidebarEdit = { trigger?: HTMLButtonElement | null } & (
  | { kind: 'project'; id: string; path: string; name: string }
  | { kind: 'section'; id?: string; name: string; assign?: { id: string } & (
    { field: 'chat-section' } | { field: 'project-section'; path: string }
  ) }
);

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
          <NavigationSubmenu label="Restore hidden project" icon={FolderOpen}>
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
  const title = edit.kind === 'project' ? 'Edit project name' : edit.id ? 'Rename section' : 'New section';
  const nameInputId = React.useId();
  const saveName = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    if (edit.kind === 'project') {
      setSidebarEntries('project-path', [edit.id], edit.path);
      setSidebarEntries('project-name', [edit.id], trimmed === chatWorkspaceName(edit.path) ? null : trimmed);
    } else {
      const sectionId = edit.id ?? crypto.randomUUID();
      setSidebarEntries('section', [sectionId], trimmed);
      if (edit.assign) {
        if (edit.assign.field === 'project-section') setSidebarEntries('project-path', [edit.assign.id], edit.assign.path);
        setSidebarEntries(edit.assign.field, [edit.assign.id], sectionId);
      }
    }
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
            <label htmlFor={nameInputId}>{edit.kind === 'project' ? 'Project name' : 'Section name'}</label>
            <input id={nameInputId} value={name} onChange={event => setName(event.target.value)}
              onFocus={event => event.currentTarget.select()} autoComplete="off" maxLength={80} required />
            <div className={styles.dialogActions}>
              <Dialog.Close asChild><button type="button">Cancel</button></Dialog.Close>
              <button type="submit" disabled={!name.trim()}>{edit.kind === 'section' && !edit.id ? 'Create' : 'Save'}</button>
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
    <section aria-labelledby={`${id}-heading`}>
      <div className={styles.sectionHeader}>
        <button type="button" className={styles.sectionHeading} id={`${id}-heading`} aria-expanded={expanded} aria-controls={id}
          onClick={() => setSidebarEntries('expanded', [groupKey], String(!expanded))}>
          <span>{label}</span><ChevronDown size={13} aria-hidden="true" />
        </button>
        {action && <div className={styles.sectionActions}>{action}</div>}
      </div>
      <div id={id} hidden={!expanded}>{expanded && children}</div>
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

function SidebarProjectRow<T extends SidebarChat>({ project, chats, preferences, activeChatIds, runningChats, expandedGroups, initiallyExpanded, reveal, onReveal, onEdit, onScope, onCreate, renderChat, onError }: {
  project: SidebarProject<T>;
  chats?: readonly T[];
  preferences: SidebarPreferences;
  activeChatIds: ReadonlySet<string | null>;
  runningChats?: ReadonlySet<string>;
  expandedGroups: ReadonlyMap<string, boolean>;
  initiallyExpanded?: boolean;
  reveal: boolean;
  onReveal: () => void;
  onEdit: (edit: SidebarEdit) => void;
  onScope: (scope: ChatScope) => void;
  onCreate: (path: string) => void;
  renderChat: (chat: T, listId: string) => React.ReactNode;
  onError: (message: string) => void;
}) {
  const id = React.useId();
  const titleButton = React.useRef<HTMLButtonElement>(null);
  const active = project.chats.some(chat => activeChatIds.has(chat.id));
  const groupKey = `project:${project.key}`;
  const expanded = Boolean(chats && (expandedGroups.get(groupKey) ?? (active || initiallyExpanded)));
  const nameMenu = useNameMenu(onEdit);
  const pinned = preferences.pinnedProjects.has(project.key);
  const sectionId = preferences.projectSections.get(project.key) ?? '';
  const archivable = project.chats.filter(chat => !preferences.archivedChats.has(chat.id) && !runningChats?.has(chat.id));
  const openPath = typeof window === 'undefined' ? undefined : (window as Window & {
    electronAPI?: { openPath?: (path: string) => Promise<boolean> };
  }).electronAPI?.openPath;
  const browseProject = () => onScope({ kind: 'project', path: project.path });
  const rememberFolder = () => setSidebarEntries('project-path', [project.key], project.path);
  const startProjectChat = () => {
    if (chats) setSidebarEntries('expanded', [groupKey], 'true');
    onCreate(project.path);
  };

  React.useEffect(() => {
    if (!reveal) return;
    const frame = window.requestAnimationFrame(() => {
      const button = titleButton.current;
      if (!button) return;
      button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      button.focus({ preventScroll: true });
      onReveal();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [onReveal, reveal]);

  return (
    <div>
      <div className={styles.projectRow}>
        <button ref={titleButton} type="button" className={styles.projectTitle} aria-expanded={chats ? expanded : undefined}
          aria-controls={chats ? id : undefined} title={project.hasSameName ? project.path : undefined}
          onClick={() => {
            if (chats) setSidebarEntries('expanded', [groupKey], String(!expanded));
            else browseProject();
          }}>
          {expanded ? <FolderOpen size={16} aria-hidden="true" /> : <FolderClosed size={16} aria-hidden="true" />}
          <span>{project.label}</span>
        </button>
        <Menu.Root modal={false}>
          <Menu.Trigger asChild>
            <button ref={nameMenu.trigger} type="button" className={`${styles.iconButton} ${styles.rowAction}`} aria-label={`Options for ${project.label}`}>
              <MoreHorizontal size={16} aria-hidden="true" />
            </button>
          </Menu.Trigger>
          <NavigationMenu align="start" alignOffset={-5} aria-label={`Project options for ${project.label}`} onCloseAutoFocus={nameMenu.onCloseAutoFocus}>
            <Menu.Item className={styles.item} onSelect={() => {
              rememberFolder();
              setSidebarEntries('pinned-project', [project.key], pinned ? null : '1');
            }}>
              {pinned ? <PinOff /> : <Pin />}<span>{pinned ? 'Unpin project' : 'Pin project'}</span>
            </Menu.Item>
            <Menu.Item className={styles.item} onSelect={() => {
              nameMenu.edit({ kind: 'project', id: project.key, path: project.path, name: project.name });
            }}>
              <PencilLine /><span>Edit name</span>
            </Menu.Item>
            <NavigationSubmenu label="Section" icon={LayoutList}>
              <Menu.RadioGroup value={preferences.sections.has(sectionId) ? sectionId : ''} onValueChange={value => {
                rememberFolder();
                setSidebarEntries('project-section', [project.key], value || null);
              }}>
                <Menu.RadioItem value="" className={styles.item}><span>Projects</span><MenuCheck /></Menu.RadioItem>
                {Array.from(preferences.sections, ([sectionId, name]) => (
                  <Menu.RadioItem key={sectionId} value={sectionId} className={styles.item}><span>{name}</span><MenuCheck /></Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
              <Menu.Separator className={styles.separator} />
              <Menu.Item className={styles.item} onSelect={() => {
                nameMenu.edit({ kind: 'section', name: '', assign: { field: 'project-section', id: project.key, path: project.path } });
              }}><Plus /><span>New section</span></Menu.Item>
            </NavigationSubmenu>
            <Menu.Separator className={styles.separator} />
            <Menu.Item className={styles.item} onSelect={startProjectChat}><SquarePen /><span>New chat</span></Menu.Item>
            <Menu.Item className={styles.item} onSelect={browseProject}><List /><span>View project chats</span></Menu.Item>
            {openPath && (
              <Menu.Item className={styles.item} onSelect={() => {
                void openPath(project.path).then(opened => {
                  if (!opened) onError(`Could not open ${project.label}.`);
                }).catch(() => onError(`Could not open ${project.label}.`));
              }}><FolderOpen /><span>Open folder</span></Menu.Item>
            )}
            <Menu.Item className={styles.item} disabled={archivable.length === 0}
              onSelect={() => setSidebarEntries('archived-chat', archivable.map(chat => chat.id), '1')}>
              <Archive /><span>Archive chats</span>
            </Menu.Item>
            <Menu.Separator className={styles.separator} />
            <Menu.Item className={styles.item} onSelect={() => {
              rememberFolder();
              setSidebarEntries('hidden-project', [project.key], '1');
            }}>
              <X /><span>Hide project</span>
            </Menu.Item>
          </NavigationMenu>
        </Menu.Root>
        <button type="button" className={`${styles.iconButton} ${styles.rowAction}`} title="New project chat"
          aria-label={`New chat in ${project.label}`} onClick={startProjectChat}>
          <SquarePen size={14} aria-hidden="true" />
        </button>
      </div>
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
  React.useEffect(() => {
    const update = () => setExpandedGroups(readSidebarExpandedGroups());
    update();
    return subscribeAppStorageKeys(isSidebarExpansionPreference, update);
  }, []);
  const firstProject = model.pinnedProjects[0] ?? model.sections.find(section => section.projects.length)?.projects[0] ?? model.visibleProjects[0];
  const showFirstProject = !Array.from(activeChatIds).some(Boolean);
  const renderProject = (project: SidebarProject<T>) => (
    <SidebarProjectRow key={project.key} project={project} preferences={preferences} activeChatIds={activeChatIds} runningChats={runningChats}
      chats={model.byProject ? model.projectsByPath.get(project.key) ?? [] : undefined} expandedGroups={expandedGroups}
      reveal={project.key === revealProjectKey} onReveal={onRevealProject}
      initiallyExpanded={showFirstProject && firstProject === project} onEdit={onEdit} onScope={onScope}
      onCreate={onCreate} renderChat={renderChat} onError={setError} />
  );
  const renderList = (chats: T[]) => <SidebarChatList chats={chats} activeChatIds={activeChatIds} renderChat={renderChat} />;
  return (
    <div className={styles.history}>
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
