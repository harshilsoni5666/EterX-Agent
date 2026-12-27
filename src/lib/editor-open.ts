'use client';

import { getClientPlatform, type EterxDesktopPlatform } from './platform';

export type WorkspaceEditor = {
  id: string;
  name: string;
  folders?: boolean;
};

type DesktopEditorAPI = {
  workspaceOpenApps?: (refresh?: boolean) => Promise<WorkspaceEditor[]>;
  workspaceOpenFile?: (path: string, application: string) => Promise<void>;
  openPath?: (path: string) => Promise<string>;
  openExternal?: (url: string) => Promise<unknown>;
};

export const FOLDER_EDITOR_PREFERENCE_KEY = 'eterx.workspace.open-app.folder';
const EDITORS_CACHE_STORAGE_KEY = 'eterx.workspace.open-apps.cache.v1';
const EDITORS_CACHE_TTL_MS = 60_000;

/** Canonical picker order matching T3 Code, followed by file-only editors. */
export const EDITOR_ORDER: readonly string[] = [
  'cursor',
  'trae',
  'kiro',
  'code',
  'code-insiders',
  'vscodium',
  'zed',
  'antigravity',
  'windsurf',
  'devin',
  'sublime',
  'idea',
  'aqua',
  'clion',
  'datagrip',
  'dataspell',
  'goland',
  'phpstorm',
  'pycharm',
  'rider',
  'rubymine',
  'rustrover',
  'webstorm',
  'file-manager',
  'notepad++',
  'notepad',
  'textedit',
  'kate',
  'gedit',
  'gnome-text-editor',
];

const EDITOR_ORDER_INDEX = new Map(EDITOR_ORDER.map((id, index) => [id, index]));

const EDITOR_FALLBACK_LABELS: Record<string, string> = {
  cursor: 'Cursor',
  trae: 'Trae',
  kiro: 'Kiro',
  code: 'VS Code',
  'code-insiders': 'VS Code Insiders',
  vscodium: 'VSCodium',
  zed: 'Zed',
  antigravity: 'Antigravity',
  windsurf: 'Windsurf',
  devin: 'Devin',
  sublime: 'Sublime Text',
  idea: 'IntelliJ IDEA',
  aqua: 'Aqua',
  clion: 'CLion',
  datagrip: 'DataGrip',
  dataspell: 'DataSpell',
  goland: 'GoLand',
  phpstorm: 'PhpStorm',
  pycharm: 'PyCharm',
  rider: 'Rider',
  rubymine: 'RubyMine',
  rustrover: 'RustRover',
  webstorm: 'WebStorm',
  'notepad++': 'Notepad++',
  notepad: 'Notepad',
  textedit: 'TextEdit',
  kate: 'Kate',
  gedit: 'Text Editor (gedit)',
  'gnome-text-editor': 'GNOME Text Editor',
};

export function getDesktopEditorAPI(): DesktopEditorAPI | undefined {
  return typeof window === 'undefined'
    ? undefined
    : (window as Window & { electronAPI?: DesktopEditorAPI }).electronAPI;
}

export function getFileManagerLabel(platform: EterxDesktopPlatform = getClientPlatform()): string {
  if (platform === 'macos') return 'Finder';
  if (platform === 'windows') return 'File Explorer';
  return 'Files';
}

export function getEditorLabel(
  id: string,
  fallbackName?: string,
  platform: EterxDesktopPlatform = getClientPlatform(),
): string {
  if (id === 'file-manager') return getFileManagerLabel(platform);
  if (id === 'default') return 'Default app';
  return EDITOR_FALLBACK_LABELS[id] || fallbackName || 'Editor';
}

export function normalizeFolderEditorId(id: string | null | undefined): string | null {
  if (!id) return null;
  if (id === 'default') return 'file-manager';
  return id;
}

export function sortEditors(items: readonly WorkspaceEditor[]): WorkspaceEditor[] {
  const seen = new Set<string>();
  const unique: WorkspaceEditor[] = [];
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' || seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    unique.push({
      id: item.id,
      name: getEditorLabel(item.id, item.name),
      folders: item.folders !== false,
    });
  }
  return unique.sort((a, b) => {
    const rankA = EDITOR_ORDER_INDEX.get(a.id) ?? EDITOR_ORDER.length;
    const rankB = EDITOR_ORDER_INDEX.get(b.id) ?? EDITOR_ORDER.length;
    return rankA - rankB || a.name.localeCompare(b.name);
  });
}

let memoryCache: { items: WorkspaceEditor[]; updatedAt: number } | null = null;
let inFlight: Promise<WorkspaceEditor[]> | null = null;
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const listener of listeners) listener();
}

function readStoredCache(): WorkspaceEditor[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(EDITORS_CACHE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return sortEditors(parsed);
  } catch {
    return [];
  }
}

function writeStoredCache(items: WorkspaceEditor[]) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(
      EDITORS_CACHE_STORAGE_KEY,
      JSON.stringify(items.map(({ id, name, folders }) => ({ id, name, folders }))),
    );
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function getCachedEditors(): WorkspaceEditor[] {
  if (memoryCache) return memoryCache.items;
  const stored = readStoredCache();
  if (stored.length) {
    // Seed frame-0 UI immediately and treat the stored list as stale so we revalidate quietly.
    memoryCache = { items: stored, updatedAt: 0 };
    return stored;
  }
  return [];
}

export function subscribeEditorsCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isEditorsCacheStale(): boolean {
  return !memoryCache || Date.now() - memoryCache.updatedAt >= EDITORS_CACHE_TTL_MS;
}

export async function loadInstalledEditors(force = false): Promise<WorkspaceEditor[]> {
  const api = getDesktopEditorAPI();
  if (!api?.workspaceOpenApps) return [];
  if (!force && memoryCache && !isEditorsCacheStale()) return memoryCache.items;
  if (inFlight && !force) return inFlight;

  const task = Promise.resolve()
    .then(() => api.workspaceOpenApps!(force))
    .then(raw => {
      if (!Array.isArray(raw)) throw new Error('Could not read installed editors.');
      const sorted = sortEditors(raw);
      memoryCache = { items: sorted, updatedAt: Date.now() };
      writeStoredCache(sorted);
      notifyListeners();
      return sorted;
    })
    .finally(() => {
      if (inFlight === task) inFlight = null;
    });

  inFlight = task;
  return task;
}

export function readPreferredFolderEditor(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return normalizeFolderEditorId(localStorage.getItem(FOLDER_EDITOR_PREFERENCE_KEY));
  } catch {
    return null;
  }
}

export function writePreferredFolderEditor(id: string) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(FOLDER_EDITOR_PREFERENCE_KEY, id);
  } catch {
    // Keep session state if storage is unavailable.
  }
}

export function resolveSelectedFolderEditor(
  editors: readonly WorkspaceEditor[],
  preferredId: string | null,
): WorkspaceEditor | null {
  const folderEditors = editors.filter(app => app.folders !== false);
  const normalizedPreferred = normalizeFolderEditorId(preferredId);
  if (normalizedPreferred) {
    const match = folderEditors.find(app => app.id === normalizedPreferred);
    if (match) return match;
  }
  return folderEditors[0] ?? null;
}

export async function openPathWithEditor(targetPath: string, editorId: string): Promise<void> {
  const api = getDesktopEditorAPI();
  if (!api?.workspaceOpenFile) {
    throw new Error('Opening in an editor requires the desktop app.');
  }
  await api.workspaceOpenFile(targetPath, editorId);
}
