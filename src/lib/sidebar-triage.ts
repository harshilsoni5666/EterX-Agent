import { useSyncExternalStore } from 'react';
import { appStorage, appStorageReady, subscribeAppStorageKeys } from './client-storage';
import type { FocusGroup } from './chat-focus';
import { DEFAULT_SNOOZE_PRESET_IDS, type SnoozePresetId } from './sidebar-snooze';

export const SIDEBAR_PREFERENCES_KEY = 'eterx.sidebar.preferences';
export const SIDEBAR_FOCUS_GROUP_KEY = 'eterx.sidebar.focusGroup';
export const UNDO_NOTICE_DURATION_MS = 5_000;
export const DESKTOP_SIDEBAR_MIN_WIDTH = 960;
const desktopViewport = `(min-width: ${DESKTOP_SIDEBAR_MIN_WIDTH}px)`;

function subscribeDesktopViewport(listener: () => void) {
  const media = window.matchMedia(desktopViewport);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}

export function useDesktopSidebar() {
  return useSyncExternalStore(
    subscribeDesktopViewport,
    () => window.matchMedia(desktopViewport).matches,
    () => false,
  );
}

export type SidebarRowTokenId =
  | 'title'
  | 'projectIcon'
  | 'projectName'
  | 'branch'
  | 'pullRequest'
  | 'issues'
  | 'terminals'
  | 'subagents'
  | 'commits'
  | 'device'
  | 'provider'
  | 'time';

export type SidebarRowPlacement = 'top' | 'middle' | 'bottom' | 'hidden';
export const DEFAULT_SIDEBAR_ROW_PLACEMENT: Record<SidebarRowTokenId, SidebarRowPlacement> = {
  title: 'middle',
  projectIcon: 'top',
  projectName: 'top',
  branch: 'bottom',
  pullRequest: 'bottom',
  issues: 'bottom',
  terminals: 'bottom',
  subagents: 'bottom',
  commits: 'bottom',
  device: 'bottom',
  provider: 'bottom',
  time: 'top',
};

export interface DesktopSidebarPreferences {
  workingShelfEnabled: boolean;
  slimShelvesEnabled: boolean;
  titleWrapTwoLines: boolean;
  showUnsentDrafts: boolean;
  confirmUnpin: boolean;
  confirmDelete: boolean;
  confirmArchive: boolean;
  autoSettleAfterDays: number | null;
  autoSettleOnPrMerge: boolean;
  autoSettleKeepPullRequests: boolean;
  multilineFolderRows: boolean;
  groupFocusByProject: boolean;
  fitRows: boolean;
  compactRows: boolean;
  rowPlacement: Record<SidebarRowTokenId, SidebarRowPlacement>;
  sortFocusBy: 'updated' | 'created' | 'title';
  snoozePresets: SnoozePresetId[];
  visibleRowTokens: SidebarRowTokenId[];
}

export const DEFAULT_DESKTOP_SIDEBAR_PREFERENCES: DesktopSidebarPreferences = {
  workingShelfEnabled: true,
  slimShelvesEnabled: true,
  titleWrapTwoLines: false,
  showUnsentDrafts: true,
  confirmUnpin: false,
  confirmDelete: true,
  confirmArchive: false,
  autoSettleAfterDays: null,
  autoSettleOnPrMerge: false,
  autoSettleKeepPullRequests: true,
  multilineFolderRows: false,
  groupFocusByProject: false,
  fitRows: true,
  compactRows: false,
  rowPlacement: DEFAULT_SIDEBAR_ROW_PLACEMENT,
  sortFocusBy: 'updated',
  snoozePresets: DEFAULT_SNOOZE_PRESET_IDS,
  visibleRowTokens: [
    'title',
    'projectIcon',
    'projectName',
    'branch',
    'pullRequest',
    'issues',
    'terminals',
    'subagents',
    'commits',
    'device',
    'provider',
    'time',
  ],
};

export function readPersistedFocusGroup(): FocusGroup | null {
  const raw = appStorage.getItem(SIDEBAR_FOCUS_GROUP_KEY);
  if (raw === 'attention' || raw === 'working' || raw === 'snoozed' || raw === 'settled' || raw === 'pinned') {
    return raw;
  }
  return null;
}

export function writePersistedFocusGroup(group: FocusGroup | null) {
  if (group === null) appStorage.removeItem(SIDEBAR_FOCUS_GROUP_KEY);
  else appStorage.setItem(SIDEBAR_FOCUS_GROUP_KEY, group);
}

export function normalizeDesktopSidebarPreferences(raw: unknown): DesktopSidebarPreferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_DESKTOP_SIDEBAR_PREFERENCES };
  }
  const source = raw as Record<string, unknown>;
  const validTokens = new Set<SidebarRowTokenId>(DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.visibleRowTokens);
  const rawTokens = Array.isArray(source.visibleRowTokens)
    ? source.visibleRowTokens.filter((token): token is SidebarRowTokenId => typeof token === 'string' && validTokens.has(token as SidebarRowTokenId))
    : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.visibleRowTokens;
  const visibleRowTokens: SidebarRowTokenId[] = rawTokens.includes('title') ? rawTokens : ['title', ...rawTokens];
  const rowPlacement = { ...DEFAULT_SIDEBAR_ROW_PLACEMENT };
  const positions = source.rowPlacement && typeof source.rowPlacement === 'object'
    ? source.rowPlacement as Partial<Record<SidebarRowTokenId, unknown>> : {};
  for (const token of validTokens) {
    const value = positions[token];
    if (value === 'top' || value === 'middle' || value === 'bottom' || (value === 'hidden' && token !== 'title')) {
      rowPlacement[token] = value;
    } else if (!visibleRowTokens.includes(token)) {
      rowPlacement[token] = 'hidden';
    }
  }
  const autoDays = typeof source.autoSettleAfterDays === 'number' && Number.isFinite(source.autoSettleAfterDays) && source.autoSettleAfterDays >= 1
    ? Math.min(365, Math.floor(source.autoSettleAfterDays))
    : source.autoSettleAfterDays === null
      ? null
      : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.autoSettleAfterDays;

  return {
    workingShelfEnabled: typeof source.workingShelfEnabled === 'boolean' ? source.workingShelfEnabled : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.workingShelfEnabled,
    slimShelvesEnabled: typeof source.slimShelvesEnabled === 'boolean' ? source.slimShelvesEnabled : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.slimShelvesEnabled,
    titleWrapTwoLines: typeof source.titleWrapTwoLines === 'boolean' ? source.titleWrapTwoLines : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.titleWrapTwoLines,
    showUnsentDrafts: typeof source.showUnsentDrafts === 'boolean' ? source.showUnsentDrafts : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.showUnsentDrafts,
    confirmUnpin: typeof source.confirmUnpin === 'boolean' ? source.confirmUnpin : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.confirmUnpin,
    confirmDelete: typeof source.confirmDelete === 'boolean' ? source.confirmDelete : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.confirmDelete,
    confirmArchive: typeof source.confirmArchive === 'boolean' ? source.confirmArchive : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.confirmArchive,
    autoSettleAfterDays: autoDays,
    autoSettleOnPrMerge: typeof source.autoSettleOnPrMerge === 'boolean' ? source.autoSettleOnPrMerge : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.autoSettleOnPrMerge,
    autoSettleKeepPullRequests: typeof source.autoSettleKeepPullRequests === 'boolean' ? source.autoSettleKeepPullRequests : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.autoSettleKeepPullRequests,
    multilineFolderRows: typeof source.multilineFolderRows === 'boolean' ? source.multilineFolderRows : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES.multilineFolderRows,
    groupFocusByProject: source.groupFocusByProject === true,
    fitRows: source.fitRows !== false,
    compactRows: source.compactRows === true,
    rowPlacement,
    sortFocusBy: source.sortFocusBy === 'created' || source.sortFocusBy === 'title' ? source.sortFocusBy : 'updated',
    snoozePresets: Array.isArray(source.snoozePresets)
      ? DEFAULT_SNOOZE_PRESET_IDS.filter(id => (source.snoozePresets as unknown[]).includes(id))
      : DEFAULT_SNOOZE_PRESET_IDS,
    visibleRowTokens,
  };
}

let cachedPreferencesRaw: string | null = null;
let cachedPreferences: DesktopSidebarPreferences = DEFAULT_DESKTOP_SIDEBAR_PREFERENCES;

export function readDesktopSidebarPreferences(): DesktopSidebarPreferences {
  const raw = appStorage.getItem(SIDEBAR_PREFERENCES_KEY) || '';
  if (raw === cachedPreferencesRaw) return cachedPreferences;
  cachedPreferencesRaw = raw;
  try {
    cachedPreferences = raw ? normalizeDesktopSidebarPreferences(JSON.parse(raw)) : DEFAULT_DESKTOP_SIDEBAR_PREFERENCES;
  } catch {
    cachedPreferences = DEFAULT_DESKTOP_SIDEBAR_PREFERENCES;
  }
  return cachedPreferences;
}

export function updateDesktopSidebarPreferences(patch: Partial<DesktopSidebarPreferences>) {
  const next = normalizeDesktopSidebarPreferences({ ...readDesktopSidebarPreferences(), ...patch });
  appStorage.setItem(SIDEBAR_PREFERENCES_KEY, JSON.stringify(next));
  return next;
}

export function useDesktopSidebarPreferences(): DesktopSidebarPreferences {
  return useSyncExternalStore(
    listener => {
      let active = true;
      void appStorageReady.then(() => { if (active) listener(); });
      const unsub = subscribeAppStorageKeys([SIDEBAR_PREFERENCES_KEY], listener);
      return () => { active = false; unsub(); };
    },
    readDesktopSidebarPreferences,
    () => DEFAULT_DESKTOP_SIDEBAR_PREFERENCES,
  );
}

export interface SidebarUndoNotice {
  id: string;
  label: string;
  count: number;
  createdAt: number;
  expiresAt: number;
  undo: () => Promise<void> | void;
}

let currentUndoNotice: SidebarUndoNotice | null = null;
let undoExpiryTimer: ReturnType<typeof setTimeout> | null = null;
const undoListeners = new Set<() => void>();

function notifyUndoListeners() {
  undoListeners.forEach(listener => listener());
}

export function showSidebarUndoNotice(input: {
  label: string;
  count?: number;
  undo: () => Promise<void> | void;
  durationMs?: number;
}): SidebarUndoNotice {
  if (undoExpiryTimer) clearTimeout(undoExpiryTimer);
  const now = Date.now();
  const duration = input.durationMs ?? UNDO_NOTICE_DURATION_MS;
  const notice: SidebarUndoNotice = {
    id: `undo:${now}:${Math.random().toString(36).slice(2, 8)}`,
    label: input.label,
    count: input.count ?? 1,
    createdAt: now,
    expiresAt: now + duration,
    undo: input.undo,
  };
  currentUndoNotice = notice;
  undoExpiryTimer = setTimeout(() => {
    if (currentUndoNotice?.id === notice.id) {
      currentUndoNotice = null;
      notifyUndoListeners();
    }
  }, duration);
  undoExpiryTimer.unref?.();
  notifyUndoListeners();
  return notice;
}

export function clearSidebarUndoNotice(noticeId?: string) {
  if (noticeId && currentUndoNotice?.id !== noticeId) return;
  if (!currentUndoNotice) return;
  if (undoExpiryTimer) clearTimeout(undoExpiryTimer);
  undoExpiryTimer = null;
  currentUndoNotice = null;
  notifyUndoListeners();
}

export async function undoLatestSidebarAction(): Promise<boolean> {
  const notice = currentUndoNotice;
  if (!notice) return false;
  clearSidebarUndoNotice(notice.id);
  await notice.undo();
  return true;
}

export function readSidebarUndoNotice(): SidebarUndoNotice | null {
  return currentUndoNotice;
}

export function useSidebarUndoNotice(): SidebarUndoNotice | null {
  return useSyncExternalStore(
    listener => {
      undoListeners.add(listener);
      return () => undoListeners.delete(listener);
    },
    readSidebarUndoNotice,
    () => null,
  );
}

export interface TriageOutboxEntry {
  id: string;
  chatId: string;
  kind: 'settle' | 'unsettle' | 'snooze' | 'unsnooze' | 'pin' | 'unpin';
  wakeAt?: number | null;
  queuedAt: number;
  flush: () => Promise<boolean>;
}

const triageOutbox = new Map<string, TriageOutboxEntry>();
const triageListeners = new Set<() => void>();
let triageSnapshotIds: ReadonlySet<string> = new Set();
let flushInFlight: Promise<number> | undefined;

function publishOutbox() {
  triageSnapshotIds = new Set(Array.from(triageOutbox.values(), entry => entry.chatId));
  triageListeners.forEach(listener => listener());
}

/** Queue a triage mutation when connectivity is unavailable so desktop UI shows Pending and flushes cleanly. */
export function enqueueOfflineTriage(entry: TriageOutboxEntry) {
  triageOutbox.set(entry.chatId, entry);
  publishOutbox();
}

export function cancelOfflineTriageForChat(chatId: string): boolean {
  const removed = triageOutbox.delete(chatId);
  if (removed) publishOutbox();
  return removed;
}

export function flushOfflineTriageOutbox(): Promise<number> {
  flushInFlight ??= (async () => {
    let flushed = 0;
    for (const [chatId, entry] of Array.from(triageOutbox.entries())) {
      if (triageOutbox.get(chatId) !== entry) continue;
      try {
        if (await entry.flush() && triageOutbox.get(chatId) === entry) {
          triageOutbox.delete(chatId);
          flushed += 1;
        }
      } catch {
        // Leave the entry queued for the next connection or focus event.
      }
    }
    if (flushed > 0) publishOutbox();
    return flushed;
  })().finally(() => { flushInFlight = undefined; });
  return flushInFlight;
}

export function usePendingTriageChatIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    listener => {
      triageListeners.add(listener);
      return () => triageListeners.delete(listener);
    },
    () => triageSnapshotIds,
    () => triageSnapshotIds,
  );
}
