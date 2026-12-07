import { chatMatchesScope, chatWorkspaceKey, chatWorkspaceName, type ChatScope } from './chat-scope';
import { IMPORT_LABELS, type ImportOrigin } from './imports/types';
import type { RunLocation } from './managed-workspaces';
import { labelProjectFolders, type ProjectFolderChoice, type RecentProject } from './project-folders';
import { sortChatsWithOrderKeys } from './sidebar-sort';

export type SidebarOrganization = 'project' | 'connection' | 'list';
export type SidebarSort = 'recent' | 'oldest' | 'title';

export interface SidebarChat {
  id: string;
  title: string;
  updatedAt: number;
  isFavorite?: boolean;
  workspacePath?: string | null;
  importFolder?: string;
  importOrigin?: ImportOrigin;
  runLocation?: RunLocation;
}

export interface SidebarProject<T extends SidebarChat> extends ProjectFolderChoice {
  updatedAt: number;
  chats: T[];
}

export interface SidebarPreferences {
  organization: SidebarOrganization;
  sort: SidebarSort;
  showProjectChats: boolean;
  showArchivedChats: boolean;
  pinnedChats: ReadonlySet<string>;
  archivedChats: ReadonlySet<string>;
  pinnedProjects: ReadonlySet<string>;
  hiddenProjects: ReadonlySet<string>;
  projectPaths: ReadonlyMap<string, string>;
  projectNames: ReadonlyMap<string, string>;
  projectSections: ReadonlyMap<string, string>;
  chatSections: ReadonlyMap<string, string>;
  pinOrderKeys: ReadonlyMap<string, string>;
  activeOrderKeys: ReadonlyMap<string, string>;
  sections: ReadonlyMap<string, string>;
}

export const DEFAULT_SIDEBAR_PREFERENCES: SidebarPreferences = {
  organization: 'project',
  sort: 'recent',
  showProjectChats: true,
  showArchivedChats: false,
  pinnedChats: new Set(),
  archivedChats: new Set(),
  pinnedProjects: new Set(),
  hiddenProjects: new Set(),
  projectPaths: new Map(),
  projectNames: new Map(),
  projectSections: new Map(),
  chatSections: new Map(),
  pinOrderKeys: new Map(),
  activeOrderKeys: new Map(),
  sections: new Map(),
};

export function getSidebarProjects<T extends SidebarChat>(
  chats: readonly T[],
  recentProjects: readonly RecentProject[],
  selectedPath: string | null,
  { projectPaths, projectNames }: Pick<SidebarPreferences, 'projectPaths' | 'projectNames'>,
): SidebarProject<T>[] {
  const byPath = new Map<string, { path: string; name: string; updatedAt: number; chats: T[] }>();
  const add = (key: string, path: string, at: number, name = chatWorkspaceName(path)) => {
    const existing = byPath.get(key);
    if (existing) {
      existing.updatedAt = Math.max(existing.updatedAt, at);
      return existing;
    }
    const project = { path, name: projectNames.get(key) || name, updatedAt: at, chats: [] as T[] };
    byPath.set(key, project);
    return project;
  };

  for (const project of recentProjects) {
    const path = project.path.trim();
    const key = chatWorkspaceKey(path);
    if (key) add(key, path, project.openedAt ?? 0, project.name);
  }
  if (selectedPath) add(chatWorkspaceKey(selectedPath), selectedPath, 0);
  for (const chat of chats) {
    const path = chat.workspacePath?.trim();
    if (path) add(chatWorkspaceKey(path), path, chat.updatedAt).chats.push(chat);
  }
  for (const [key, path] of projectPaths) {
    if (chatWorkspaceKey(path) === key) add(key, path, 0);
  }

  const projects = Array.from(byPath.values()).sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name));
  return labelProjectFolders(projects).map(project => {
    const key = chatWorkspaceKey(project.path);
    const { updatedAt, chats } = byPath.get(key)!;
    return { ...project, key, updatedAt, chats };
  });
}

const CONNECTION_LABELS: Record<RunLocation, string> = {
  local: 'Local device',
  sandbox: 'Sandbox',
  worktree: 'Git worktrees',
};

function getConnection(chat: SidebarChat) {
  if (chat.importOrigin) {
    const provider = chat.importOrigin.provider;
    return { id: `import:${provider}`, label: `${IMPORT_LABELS[provider]} imports` };
  }
  const location = chat.runLocation ?? 'local';
  return { id: location, label: CONNECTION_LABELS[location] ?? CONNECTION_LABELS.local };
}

export function buildSidebarNavigation<T extends SidebarChat>(
  chats: readonly T[],
  projects: readonly SidebarProject<T>[],
  scope: ChatScope,
  preferences: SidebarPreferences,
) {
  const { organization, sort, pinnedChats: pinIds, archivedChats: archiveIds, hiddenProjects } = preferences;
  const allChats = scope.kind === 'recents';
  const byProject = allChats && organization === 'project';
  const byConnection = allChats && organization === 'connection';
  const compare = (a: T, b: T) => {
    if (sort === 'title') return a.title.localeCompare(b.title) || b.updatedAt - a.updatedAt;
    if (sort === 'oldest') return a.updatedAt - b.updatedAt;
    return b.updatedAt - a.updatedAt;
  };
  const scoped = chats.filter(chat => chatMatchesScope(chat, scope)).sort(compare);
  const archivedChats = scoped.filter(chat => archiveIds.has(chat.id));
  const pinnedChats = sortChatsWithOrderKeys(
    scoped.filter(chat => pinIds.has(chat.id) && !archiveIds.has(chat.id)),
    chat => preferences.pinOrderKeys.get(chat.id),
    sort,
  );
  const recents = scoped.filter(chat => !archiveIds.has(chat.id)
    && (!allChats || preferences.showProjectChats || !chatWorkspaceKey(chat.workspacePath)));
  const regularChats = sortChatsWithOrderKeys(
    recents.filter(chat => !pinIds.has(chat.id)),
    chat => preferences.activeOrderKeys.get(chat.id),
    sort,
  );
  const projectsByPath = new Map<string, T[]>();
  const connections = new Map<string, { id: string; label: string; chats: T[] }>();
  const sections = new Map(Array.from(preferences.sections, ([id, name]) => [id, {
    id, name, projects: [] as SidebarProject<T>[], chats: [] as T[],
  }]));

  for (const chat of recents) {
    const sectionId = preferences.chatSections.get(chat.id);
    if (sectionId) sections.get(sectionId)?.chats.push(chat);
    const key = chatWorkspaceKey(chat.workspacePath);
    if (byProject && key && !hiddenProjects.has(key)) {
      const projectChats = projectsByPath.get(key);
      if (projectChats) projectChats.push(chat);
      else projectsByPath.set(key, [chat]);
    } else if (byConnection) {
      const { id, label } = getConnection(chat);
      const connection = connections.get(id);
      if (connection) connection.chats.push(chat);
      else connections.set(id, { id, label, chats: [chat] });
    }
  }

  const visibleProjects: SidebarProject<T>[] = [];
  const pinnedProjects: SidebarProject<T>[] = [];
  const sortedProjects = sort === 'title' ? [...projects].sort((a, b) => a.label.localeCompare(b.label))
    : sort === 'oldest' ? [...projects].sort((a, b) => a.updatedAt - b.updatedAt) : projects;

  if (allChats) {
    for (const project of sortedProjects) {
      if (hiddenProjects.has(project.key)) continue;
      if (preferences.pinnedProjects.has(project.key)) pinnedProjects.push(project);
      else {
        const section = sections.get(preferences.projectSections.get(project.key) ?? '');
        if (section) section.projects.push(project);
        else if (byProject) visibleProjects.push(project);
      }
    }
  }

  return {
    allChats,
    byProject,
    pinnedChats,
    pinnedProjects,
    archivedChats,
    recents,
    visibleProjects,
    projectsByPath,
    connections: Array.from(connections.values()),
    sections: allChats ? Array.from(sections.values()) : [],
    selectableChats: [...pinnedChats, ...regularChats, ...(preferences.showArchivedChats ? archivedChats : [])],
  };
}

/**
 * Updates `data-overflow="true"` on normal-sidebar title elements in one batched
 * read/write pass so overflowing labels fade cleanly without forced reflows.
 */
export function syncSidebarTitleOverflows(container: Pick<ParentNode, 'querySelectorAll'> | null) {
  if (!container) return;
  const titles = container.querySelectorAll<HTMLElement>('[data-sidebar-chat-title]');
  const states = Array.from(titles, element => [element, element.scrollWidth > element.clientWidth + 1] as const);
  for (const [element, overflow] of states) {
    if (overflow) element.dataset.overflow = 'true';
    else delete element.dataset.overflow;
  }
}
