import { appStorage } from './client-storage';
import { chatWorkspaceKey } from './chat-scope';
import { DEFAULT_SIDEBAR_PREFERENCES } from './sidebar-navigation';

const PREFIX = 'eterx.sidebar.navigation.';
const OPTIONS = `${PREFIX}option.`;
const EXPANSIONS = `${PREFIX}expanded.`;
type SidebarEntry = 'pinned-chat' | 'archived-chat' | 'pinned-project' | 'hidden-project' | 'project-path'
  | 'project-name' | 'project-section' | 'chat-section' | 'pin-order' | 'active-order' | 'section' | 'expanded';

function entryKey(field: SidebarEntry, id: string) {
  const prefix = `${PREFIX}${field}.`;
  const key = `${prefix}id:${id}`;
  if (key.length <= 180) return key;

  // Desktop preferences allow 180 characters per key. Projects can have much longer paths.
  let hash = BigInt('14695981039346656037');
  const prime = BigInt('1099511628211');
  for (let i = 0; i < id.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(id.charCodeAt(i))) * prime);
  }
  return `${prefix}hash:${hash.toString(16)}`;
}

export function setSidebarEntries(field: SidebarEntry, ids: readonly string[], value: string | null) {
  if (value === null) {
    for (const id of ids) {
      const key = entryKey(field, id);
      if (appStorage.getItem(key) !== null) appStorage.removeItem(key);
    }
  } else {
    appStorage.setItems(Object.fromEntries(ids.map(id => [entryKey(field, id), JSON.stringify([id, value])])));
  }
}

export function setSidebarOrderKeys(field: 'pin-order' | 'active-order', values: ReadonlyMap<string, string>) {
  appStorage.setItems(Object.fromEntries([...values].map(([id, value]) => [entryKey(field, id), JSON.stringify([id, value])])));
}

export function saveSidebarProject(path: string, name: string) {
  const key = chatWorkspaceKey(path);
  appStorage.setItems({
    [entryKey('project-path', key)]: JSON.stringify([key, path]),
    [entryKey('project-name', key)]: JSON.stringify([key, name]),
  });
  return key;
}

export function readSidebarProjectName(path: string) {
  const id = chatWorkspaceKey(path);
  const entry = readPreferenceEntry(appStorage.getItem(entryKey('project-name', id)) ?? '');
  return entry?.[0] === id ? entry[1] : '';
}

export function setSidebarOption(name: 'organization' | 'sort' | 'project-chats' | 'archived-chats', value: string) {
  appStorage.setItem(OPTIONS + name, value);
}

export function isSidebarNavigationPreference(key: string) {
  return key.startsWith(PREFIX) && !isSidebarExpansionPreference(key);
}

export function isSidebarExpansionPreference(key: string) {
  return key.startsWith(EXPANSIONS);
}

function readPreferenceEntry(value: string): [string, string] | null {
  try {
    const entry: unknown = JSON.parse(value);
    if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') return [entry[0], entry[1]];
  } catch {
    // A malformed preference should never prevent the rest of the sidebar from loading.
  }
  return null;
}

export function readSidebarExpandedGroups() {
  const expandedGroups = new Map<string, boolean>();
  for (const [, value] of appStorage.entries(EXPANSIONS)) {
    const entry = readPreferenceEntry(value);
    if (entry && (entry[1] === 'true' || entry[1] === 'false')) expandedGroups.set(entry[0], entry[1] === 'true');
  }
  return expandedGroups;
}

export function clearSidebarChatPreferences(ids: readonly string[]) {
  setSidebarEntries('pinned-chat', ids, null);
  setSidebarEntries('archived-chat', ids, null);
  setSidebarEntries('chat-section', ids, null);
  setSidebarEntries('pin-order', ids, null);
  setSidebarEntries('active-order', ids, null);
}

export function readSidebarPreferences() {
  const organization = appStorage.getItem(OPTIONS + 'organization');
  const sort = appStorage.getItem(OPTIONS + 'sort');
  const pinnedChats = new Set<string>();
  const archivedChats = new Set<string>();
  const pinnedProjects = new Set<string>();
  const hiddenProjects = new Set<string>();
  const projectPaths = new Map<string, string>();
  const projectNames = new Map<string, string>();
  const projectSections = new Map<string, string>();
  const chatSections = new Map<string, string>();
  const pinOrderKeys = new Map<string, string>();
  const activeOrderKeys = new Map<string, string>();
  const sections = new Map<string, string>();
  const flags: Partial<Record<SidebarEntry, Set<string>>> = {
    'pinned-chat': pinnedChats, 'archived-chat': archivedChats,
    'pinned-project': pinnedProjects, 'hidden-project': hiddenProjects,
  };
  const labels: Partial<Record<SidebarEntry, Map<string, string>>> = {
    'project-path': projectPaths, 'project-name': projectNames, 'project-section': projectSections,
    'chat-section': chatSections, 'pin-order': pinOrderKeys, 'active-order': activeOrderKeys, section: sections,
  };

  for (const [key, value] of appStorage.entries(PREFIX)) {
    if (key.startsWith(OPTIONS) || isSidebarExpansionPreference(key)) continue;
    const field = key.slice(PREFIX.length).split('.', 1)[0] as SidebarEntry;
    if (!Object.hasOwn(flags, field) && !Object.hasOwn(labels, field)) continue;
    const entry = readPreferenceEntry(value);
    if (!entry) continue;
    if (entry[1] === '1') flags[field]?.add(entry[0]);
    if (entry[1]) labels[field]?.set(entry[0], entry[1]);
  }

  return {
    ...DEFAULT_SIDEBAR_PREFERENCES,
    organization: organization === 'connection' || organization === 'list' ? organization : 'project',
    sort: sort === 'oldest' || sort === 'title' ? sort : 'recent',
    showProjectChats: appStorage.getItem(OPTIONS + 'project-chats') !== 'false',
    showArchivedChats: appStorage.getItem(OPTIONS + 'archived-chats') === 'true',
    pinnedChats, archivedChats, pinnedProjects, hiddenProjects, projectPaths, projectNames,
    projectSections, chatSections, pinOrderKeys, activeOrderKeys, sections,
  } satisfies typeof DEFAULT_SIDEBAR_PREFERENCES;
}
