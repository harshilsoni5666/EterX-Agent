import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  createSidebarListMotion, createSidebarShiftGuard, observeSidebarFocusRecovery,
  type SidebarListMotion, type SidebarShiftGuard,
} from '../../lib/sidebar-pointer';
import { useEventCallback } from '../../lib/use-event-callback';

const SCROLLPORT = '[data-desktop-focus-scroll]';
export const FOCUS_ROW = '[data-sidebar-row="thread"]:not([inert], [inert] *)';
export const SIDEBAR_THREAD_DRAG = 'application/x-eterx-sidebar-thread';

export interface SidebarThreadDragPayload {
  chatIds: string[];
  sourceGroup: string;
}

export function serializeSidebarThreadDrag(payload: SidebarThreadDragPayload): string {
  return JSON.stringify(payload);
}

export function parseSidebarThreadDrag(raw: string | null | undefined): SidebarThreadDragPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SidebarThreadDragPayload>;
    if (!Array.isArray(parsed.chatIds)) return null;
    const chatIds = parsed.chatIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (chatIds.length === 0) return null;
    return {
      chatIds,
      sourceGroup: typeof parsed.sourceGroup === 'string' ? parsed.sourceGroup : 'attention',
    };
  } catch {
    return null;
  }
}

export function resolveDragDropPosition(clientY: number, rect: { top: number; height: number }): 'before' | 'after' {
  return clientY - rect.top < rect.height / 2 ? 'before' : 'after';
}

export function resolveFocusMultiSelect(options: {
  orderedIds: readonly string[];
  selectedIds: ReadonlySet<string>;
  anchorId: string | null;
  clickedId: string;
  shiftKey: boolean;
  toggleKey: boolean;
}): { selectedIds: Set<string>; anchorId: string | null } {
  const { orderedIds, selectedIds, anchorId, clickedId, shiftKey, toggleKey } = options;
  if (shiftKey) {
    const clickedIndex = orderedIds.indexOf(clickedId);
    if (clickedIndex >= 0) {
      const resolvedAnchor = anchorId && orderedIds.includes(anchorId) ? anchorId : clickedId;
      const anchorIndex = orderedIds.indexOf(resolvedAnchor);
      const start = Math.min(anchorIndex, clickedIndex);
      const end = Math.max(anchorIndex, clickedIndex);
      const next = toggleKey ? new Set(selectedIds) : new Set<string>();
      for (let i = start; i <= end; i += 1) {
        next.add(orderedIds[i]);
      }
      return { selectedIds: next, anchorId: resolvedAnchor };
    }
  }
  if (toggleKey) {
    const next = new Set(selectedIds);
    if (next.has(clickedId)) next.delete(clickedId);
    else next.add(clickedId);
    return { selectedIds: next, anchorId: next.size > 0 ? clickedId : null };
  }
  return { selectedIds: new Set(), anchorId: clickedId };
}

const AUTO_SETTLE_BLOCKED_STATUSES = new Set([
  'input',
  'approval',
  'waiting',
  'queued',
  'scheduled',
  'paused',
  'failed',
  'limited',
  'woke',
  'pending',
  'working',
]);

export function getFocusAutoSettleCandidates(options: {
  items: ReadonlyArray<{
    id: string;
    group: string;
    status?: string;
    updatedAt: number;
    activityAt: number;
    isPinned: boolean;
    isWorking: boolean;
    hasOpenPullRequest?: boolean;
    allPullRequestsMerged?: boolean;
  }>;
  afterDays: number | null;
  autoSettleOnPrMerge?: boolean;
  keepPullRequests: boolean;
  now?: number;
}): string[] {
  const { items, afterDays, autoSettleOnPrMerge = false, keepPullRequests, now = Date.now() } = options;
  const ageCutoff = afterDays !== null && Number.isFinite(afterDays) && afterDays >= 1
    ? now - afterDays * 86_400_000
    : null;
  if (ageCutoff === null && !autoSettleOnPrMerge) return [];

  const eligible: string[] = [];
  for (const item of items) {
    if (item.group !== 'attention' || item.isPinned || item.isWorking) continue;
    if (item.status && AUTO_SETTLE_BLOCKED_STATUSES.has(item.status)) continue;
    const mergedReady = autoSettleOnPrMerge && Boolean(item.allPullRequestsMerged);
    const agedReady = ageCutoff !== null
      && !(keepPullRequests && item.hasOpenPullRequest)
      && Math.max(item.updatedAt, item.activityAt) <= ageCutoff;
    if (mergedReady || agedReady) eligible.push(item.id);
  }
  return eligible;
}

export const SIDEBAR_FILE_DROP_EVENT = 'eterx-sidebar-drop-files';
const pendingDroppedFiles = new Map<string, File[]>();

export function collectTransferFiles(dataTransfer: DataTransfer | null | undefined): File[] {
  if (!dataTransfer) return [];
  const directFiles = Array.from(dataTransfer.files || []);
  if (directFiles.length > 0) return directFiles;
  return Array.from(dataTransfer.items || [])
    .filter(item => item.kind === 'file')
    .map(item => item.getAsFile())
    .filter((file): file is File => Boolean(file));
}

export function queueSidebarDroppedFiles(chatId: string, files: File[]) {
  if (!chatId || files.length === 0) return;
  const existing = pendingDroppedFiles.get(chatId) ?? [];
  pendingDroppedFiles.set(chatId, [...existing, ...files]);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SIDEBAR_FILE_DROP_EVENT, { detail: { chatId } }));
  }
}

export function consumeSidebarDroppedFiles(chatId: string | null | undefined): File[] {
  if (!chatId) return [];
  const files = pendingDroppedFiles.get(chatId);
  if (!files?.length) return [];
  pendingDroppedFiles.delete(chatId);
  return files;
}

export function updateFocusScrollEdges(element: HTMLElement) {
  element.toggleAttribute('data-scroll-top', element.scrollTop > 1);
  element.toggleAttribute('data-scroll-bottom', element.scrollHeight - element.scrollTop - element.clientHeight > 1);
}

export function useDesktopFocusList(
  listRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  layoutKey: string,
  scopeKey: string,
) {
  const shiftGuard = useRef<SidebarShiftGuard | null>(null);
  const motion = useRef<SidebarListMotion | null>(null);
  const focusedKey = useRef<string | null>(null);
  const lastScope = useRef(scopeKey);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!enabled || !list) return;
    shiftGuard.current = createSidebarShiftGuard(list);
    motion.current = createSidebarListMotion(list);
    const recoverFocus = observeSidebarFocusRecovery(list, () => focusedKey.current);

    const trackFocus = (event: FocusEvent) => {
      if (!(event.target instanceof Element)) return;
      const row = list.contains(event.target) ? event.target.closest<HTMLElement>(FOCUS_ROW) : null;
      focusedKey.current = row?.dataset.chatId || row?.dataset.rowKey || null;
    };
    const trackIntent = (event: PointerEvent) => {
      if (event.movementX || event.movementY) shiftGuard.current?.recordInput();
    };
    const onScroll = (event: Event) => {
      if (!(event.target instanceof HTMLElement) || !event.target.matches(SCROLLPORT)) return;
      updateFocusScrollEdges(event.target);
      shiftGuard.current?.recordInput();
      shiftGuard.current?.recordLayout();
      motion.current?.capture();
    };
    document.addEventListener('focusin', trackFocus);
    list.addEventListener('pointermove', trackIntent);
    list.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('focusin', trackFocus);
      list.removeEventListener('pointermove', trackIntent);
      list.removeEventListener('scroll', onScroll, true);
      recoverFocus();
      shiftGuard.current?.reset();
      motion.current?.cancel();
      shiftGuard.current = null;
      motion.current = null;
    };
  }, [enabled, listRef]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!enabled || !list) return;
    const changedScope = lastScope.current !== scopeKey;
    lastScope.current = scopeKey;
    if (changedScope) shiftGuard.current?.reset();
    shiftGuard.current?.recordLayout();
    motion.current?.play(changedScope);
    const updateEdges = () => list.querySelectorAll<HTMLElement>(SCROLLPORT).forEach(updateFocusScrollEdges);
    updateEdges();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(updateEdges);
    list.querySelectorAll(SCROLLPORT).forEach(port => observer?.observe(port));
    return () => observer?.disconnect();
  }, [enabled, layoutKey, listRef, scopeKey]);

  return shiftGuard;
}

export type FocusSweepAction = 'settle' | 'unsettle' | 'unsnooze';
const noSweep: ReadonlySet<string> = new Set();

export function useDesktopFocusSweep(
  listRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  onApply: (ids: readonly string[], action: FocusSweepAction) => void,
) {
  const [swept, setSwept] = useState<ReadonlySet<string>>(noSweep);
  const skipClick = useRef(0);
  const sweep = useRef<{ action: FocusSweepAction; ids: Set<string>; pointerId: number; startY: number } | null>(null);
  const apply = useEventCallback(onApply);

  useLayoutEffect(() => {
    if (!enabled) return;
    const stop = () => {
      sweep.current = null;
      setSwept(noSweep);
    };
    const track = (event: PointerEvent) => {
      const current = sweep.current;
      if (!current || current.pointerId !== event.pointerId || Math.abs(event.clientY - current.startY) < 6) return;
      const list = listRef.current;
      const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>(FOCUS_ROW);
      const id = row?.dataset.chatId;
      if (!row || !list?.contains(row) || !id || row.dataset.sweepAction !== current.action || current.ids.has(id)) return;
      current.ids.add(id);
      setSwept(new Set(current.ids));
    };
    const finish = (event: PointerEvent) => {
      const current = sweep.current;
      if (!current || current.pointerId !== event.pointerId) return;
      stop();
      if (current.ids.size > 1) {
        skipClick.current = performance.now() + 200;
        apply([...current.ids], current.action);
      }
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && sweep.current) stop();
    };
    window.addEventListener('pointermove', track);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
    window.addEventListener('keydown', onEscape);
    return () => {
      window.removeEventListener('pointermove', track);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('blur', stop);
      window.removeEventListener('keydown', onEscape);
      sweep.current = null;
    };
  }, [apply, enabled, listRef]);

  return {
    swept: enabled ? swept : noSweep,
    start: (event: PointerEvent, id: string, action: FocusSweepAction) => {
      if (enabled && event.isPrimary && event.pointerType === 'mouse') {
        setSwept(noSweep);
        sweep.current = { action, ids: new Set([id]), pointerId: event.pointerId, startY: event.clientY };
      }
    },
    suppressClick: () => {
      if (skipClick.current <= performance.now()) return false;
      skipClick.current = 0;
      return true;
    },
  };
}
