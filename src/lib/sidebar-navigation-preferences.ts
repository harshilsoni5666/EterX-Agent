import { appStorage } from './client-storage';
import { DEFAULT_SIDEBAR_PREFERENCES } from './sidebar-navigation';

const PREFIX = 'eterx.sidebar.navigation.';
const OPTIONS = `${PREFIX}option.`;
type SidebarEntry = 'pinned-chat' | 'archived-chat' | 'pinned-project' | 'hidden-project' | 'project-name' | 'project-section' | 'section';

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

export function setSidebarOption(name: 'organization' | 'sort' | 'project-chats' | 'archived-chats', value: string) {
  appStorage.setItem(OPTIONS + name, value);
}

export function isSidebarNavigationPreference(key: string) {
  return key.startsWith(PREFIX);
}

export function clearSidebarChatPreferences(ids: readonly string[]) {
  setSidebarEntries('pinned-chat', ids, null);
  setSidebarEntries('archived-chat', ids, null);
}

export function readSidebarPreferences() {
  const organization = appStorage.getItem(OPTIONS + 'organization');
  const sort = appStorage.getItem(OPTIONS + 'sort');
  const pinnedChats = new Set<string>();
  const archivedChats = new Set<string>();
  const pinnedProjects = new Set<string>();
  const hiddenProjects = new Set<string>();
  const projectNames = new Map<string, string>();
  const projectSections = new Map<string, string>();
  const sections = new Map<string, string>();
  const flags: Partial<Record<SidebarEntry, Set<string>>> = {
    'pinned-chat': pinnedChats, 'archived-chat': archivedChats,
    'pinned-project': pinnedProjects, 'hidden-project': hiddenProjects,
  };
  const labels: Partial<Record<SidebarEntry, Map<string, string>>> = {
    'project-name': projectNames, 'project-section': projectSections, section: sections,
  };

  for (const [key, value] of appStorage.entries(PREFIX)) {
    if (key.startsWith(OPTIONS)) continue;
    const field = key.slice(PREFIX.length).split('.', 1)[0] as SidebarEntry;
    try {
      const entry: unknown = JSON.parse(value);
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') continue;
      if (entry[1] === '1') flags[field]?.add(entry[0]);
      if (entry[1]) labels[field]?.set(entry[0], entry[1]);
    } catch {
      // A malformed preference should never prevent the rest of the sidebar from loading.
    }
  }

  return {
    ...DEFAULT_SIDEBAR_PREFERENCES,
    organization: organization === 'connection' || organization === 'list' ? organization : 'project',
    sort: sort === 'oldest' || sort === 'title' ? sort : 'recent',
    showProjectChats: appStorage.getItem(OPTIONS + 'project-chats') !== 'false',
    showArchivedChats: appStorage.getItem(OPTIONS + 'archived-chats') === 'true',
    pinnedChats, archivedChats, pinnedProjects, hiddenProjects, projectNames, projectSections, sections,
  } satisfies typeof DEFAULT_SIDEBAR_PREFERENCES;
}
