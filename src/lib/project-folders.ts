import { appStorage } from './client-storage';
import { normalizePathForComparison } from './path-utils';

export const DEFAULT_WORKSPACE_PATH_KEY = 'eterx_chat_workspace_path_default';
export const DEFAULT_RUN_LOCATION_KEY = 'eterx_chat_run_location_default';
export const RECENT_PROJECTS_KEY = 'eterx_recent_projects';

export type RecentProject = { path: string; name: string; openedAt?: number };

type ProjectFolder = Pick<RecentProject, 'path' | 'name'>;

export type ProjectFolderChoice = ProjectFolder & {
  key: string;
  label: string;
  suffix?: number;
  hasSameName: boolean;
};

export function projectFolderName(path?: string | null) {
  return path?.split(/[/\\]/).filter(Boolean).pop() || path || 'Chat workspace';
}

export function labelProjectFolders(folders: readonly ProjectFolder[]): ProjectFolderChoice[] {
  const byPath = new Map<string, ProjectFolder>();
  const pathsByName = new Map<string, string[]>();
  for (const folder of folders) {
    const key = normalizePathForComparison(folder.path);
    if (!key || byPath.has(key)) continue;
    byPath.set(key, folder);
    const name = folder.name.toLowerCase();
    const paths = pathsByName.get(name) ?? [];
    paths.push(key);
    pathsByName.set(name, paths);
  }

  const usedLabels = new Set(pathsByName.keys());
  const suffixByPath = new Map<string, number>();
  for (const [name, paths] of pathsByName) {
    if (paths.length < 2) continue;
    // Sort by path so the labels stay stable when the active folder or recent order changes.
    let suffix = 1;
    for (const path of paths.sort().slice(1)) {
      while (usedLabels.has(`${name} (${suffix})`)) suffix += 1;
      usedLabels.add(`${name} (${suffix})`);
      suffixByPath.set(path, suffix);
      suffix += 1;
    }
  }

  return Array.from(byPath, ([key, folder]) => {
    const suffix = suffixByPath.get(key);
    return {
      ...folder,
      key,
      label: suffix === undefined ? folder.name : `${folder.name} (${suffix})`,
      suffix,
      hasSameName: (pathsByName.get(folder.name.toLowerCase())?.length ?? 0) > 1,
    };
  });
}

export function readRecentProjects(snapshot = appStorage.getItem(RECENT_PROJECTS_KEY)): RecentProject[] {
  try {
    const stored: unknown = JSON.parse(snapshot || '[]');
    return Array.isArray(stored) ? stored.filter(project =>
      typeof project?.path === 'string' && project.path.trim() && typeof project.name === 'string',
    ) : [];
  } catch {
    return [];
  }
}

export function writeRecentProjects(projects: RecentProject[]) {
  appStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(projects));
}

export function rememberProject(path: string) {
  const key = normalizePathForComparison(path);
  writeRecentProjects([
    { path, name: projectFolderName(path), openedAt: Date.now() },
    ...readRecentProjects().filter(project => normalizePathForComparison(project.path) !== key),
  ].slice(0, 8));
}
