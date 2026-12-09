import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import type { FocusGroup } from '../../lib/chat-focus';
import {
  createSidebarListMotion, createSidebarShiftGuard, observeSidebarFocusRecovery,
  type SidebarListMotion, type SidebarShiftGuard,
} from '../../lib/sidebar-pointer';
import { planSidebarReorder } from '../../lib/sidebar-sort';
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
  suspendMotion = false,
) {
  const shiftGuard = useRef<SidebarShiftGuard | null>(null);
  const motion = useRef<SidebarListMotion | null>(null);
  const focusedKey = useRef<string | null>(null);
  const lastScope = useRef(scopeKey);
  const suspendMotionRef = useRef(suspendMotion);
  suspendMotionRef.current = suspendMotion;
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
    const trackIntent = (event: globalThis.PointerEvent) => {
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
    if (suspendMotionRef.current) {
      motion.current?.cancel();
      motion.current?.capture();
    } else {
      motion.current?.play(changedScope);
    }
    const updateEdges = () => list.querySelectorAll<HTMLElement>(SCROLLPORT).forEach(updateFocusScrollEdges);
    updateEdges();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(updateEdges);
    list.querySelectorAll(SCROLLPORT).forEach(port => observer?.observe(port));
    return () => observer?.disconnect();
  }, [enabled, layoutKey, listRef, scopeKey]);

  const prepareForDrop = useEventCallback(() => {
    shiftGuard.current?.recordInput();
    motion.current?.cancel();
    motion.current?.capture();
  });

  return { shiftGuard, prepareForDrop };
}

export type FocusDropVerb = 'pin' | 'unpin' | 'settle' | 'unsettle' | 'wake' | 'snooze' | 'move';

/** Return the action pill shown on a dragged Focus row when hovering a destination section. */
export function resolveFocusDropVerb(
  sourceGroup: FocusGroup,
  targetGroup: FocusGroup | null,
  isFolderTarget = false,
): FocusDropVerb | null {
  if (isFolderTarget) return 'move';
  if (sourceGroup === 'working' || !targetGroup || targetGroup === 'working') return null;
  if (targetGroup === 'pinned') return sourceGroup === 'pinned' ? null : 'pin';
  if (targetGroup === 'attention') {
    if (sourceGroup === 'pinned') return 'unpin';
    if (sourceGroup === 'settled') return 'unsettle';
    if (sourceGroup === 'snoozed') return 'wake';
    return null;
  }
  if (targetGroup === 'settled') return sourceGroup === 'settled' ? null : 'settle';
  if (targetGroup === 'snoozed') return sourceGroup === 'snoozed' ? null : 'snooze';
  return null;
}

/** Order dragged chat IDs consistently by their visual order in the sidebar rather than selection click order. */
export function orderFocusDragIds(
  selectedIds: ReadonlySet<string>,
  activeId: string,
  orderedIds: readonly string[],
): string[] {
  if (selectedIds.size <= 1 || !selectedIds.has(activeId)) return [activeId];
  const ordered = orderedIds.filter(id => selectedIds.has(id));
  return ordered.length > 0 ? ordered : [activeId];
}

/**
 * Compute new section order IDs and minimal lexicographical order-key updates when inserting a
 * contiguous block of dragged chats at `insertIndex` inside `existingIds`.
 */
export function planFocusDragInsertion(input: {
  existingIds: readonly string[];
  movedIds: readonly string[];
  insertIndex: number;
  existingKeys: ReadonlyMap<string, string>;
}): { orderedIds: string[]; updatedKeys: Map<string, string> } {
  const movedSet = new Set(input.movedIds);
  const siblings = input.existingIds.filter(id => !movedSet.has(id));
  const baseIndex = Math.max(0, Math.min(input.insertIndex, siblings.length));
  const updatedKeys = new Map(input.existingKeys);
  const working = [...siblings];
  for (let offset = 0; offset < input.movedIds.length; offset += 1) {
    const movedId = input.movedIds[offset];
    const slotIndex = Math.max(0, Math.min(baseIndex + offset, working.length));
    const updates = planSidebarReorder(working, movedId, slotIndex, updatedKeys);
    updates.forEach((value, key) => updatedKeys.set(key, value));
    working.splice(slotIndex, 0, movedId);
  }
  return { orderedIds: working, updatedKeys };
}

export interface FocusDragSlotRect {
  id: string;
  top: number;
  bottom: number;
  height: number;
  midY: number;
}

export interface FocusDragSectionRange {
  top: number;
  bottom: number;
}

export interface FocusDragTarget {
  kind: 'order' | 'shelf' | 'folder';
  group: FocusGroup;
  insertIndex?: number;
  folderKey?: string;
}

export interface FocusDragPlacementInput {
  pointerY: number;
  pointerDeltaY: number;
  sourceGroup: FocusGroup;
  activeId: string;
  dragIds: readonly string[];
  canSettle: boolean;
  canSnooze: boolean;
  previousTarget: FocusDragTarget | null;
  pinnedBoundary: FocusDragSectionRange | null;
  activeBoundary: FocusDragSectionRange | null;
  pinnedSlots: readonly FocusDragSlotRect[];
  attentionSlots: readonly FocusDragSlotRect[];
  attentionPlaceholder: FocusDragSectionRange | null;
  workingRange: FocusDragSectionRange | null;
  snoozedRange: FocusDragSectionRange | null;
  settledRange: FocusDragSectionRange | null;
  folderTargets?: ReadonlyArray<{ key: string; top: number; bottom: number }>;
  groupByProject?: boolean;
}

/**
 * Resolve the active Focus drop target with directional boundary hysteresis so holding steady
 * over the Pinned/Active divider or shelf boundaries never oscillates.
 */
export function resolveFocusDragPlacement(input: FocusDragPlacementInput): FocusDragTarget | null {
  const {
    pointerY, pointerDeltaY, sourceGroup, dragIds, canSettle, canSnooze, previousTarget,
    pinnedBoundary, activeBoundary, pinnedSlots, attentionSlots, attentionPlaceholder,
    workingRange, snoozedRange, settledRange, folderTargets, groupByProject,
  } = input;
  if (sourceGroup === 'working') return null;

  const dragSet = new Set(dragIds);
  const siblingPinned = pinnedSlots.filter(slot => !dragSet.has(slot.id));
  const siblingAttention = attentionSlots.filter(slot => !dragSet.has(slot.id));

  if (settledRange && pointerY >= settledRange.top) {
    return canSettle ? { kind: 'shelf', group: 'settled' } : null;
  }

  if (snoozedRange && pointerY >= snoozedRange.top && pointerY <= snoozedRange.bottom) {
    return canSnooze ? { kind: 'shelf', group: 'snoozed' } : null;
  }

  if (workingRange && pointerY >= workingRange.top && pointerY <= workingRange.bottom) {
    if (previousTarget?.group === 'pinned' || previousTarget?.group === 'attention') {
      return previousTarget;
    }
    return groupByProject ? null : { kind: 'order', group: 'attention', insertIndex: siblingAttention.length };
  }

  if (pinnedBoundary && pointerY <= pinnedBoundary.bottom) {
    return { kind: 'order', group: 'pinned', insertIndex: 0 };
  }

  if (activeBoundary && pointerY >= activeBoundary.top && pointerY <= activeBoundary.bottom) {
    if (pointerDeltaY < 0) {
      return { kind: 'order', group: 'pinned', insertIndex: siblingPinned.length };
    }
    if (pointerDeltaY > 0) {
      return { kind: 'order', group: 'attention', insertIndex: 0 };
    }
    if (previousTarget?.group === 'pinned' || previousTarget?.group === 'attention') {
      return previousTarget;
    }
    return { kind: 'order', group: sourceGroup === 'pinned' ? 'pinned' : 'attention', insertIndex: sourceGroup === 'pinned' ? siblingPinned.length : 0 };
  }

  if (activeBoundary && pointerY < activeBoundary.top) {
    let insertIndex = 0;
    for (const slot of siblingPinned) {
      if (pointerY > slot.midY) insertIndex += 1;
      else break;
    }
    return { kind: 'order', group: 'pinned', insertIndex };
  }

  if (groupByProject && folderTargets && folderTargets.length > 0) {
    for (const folder of folderTargets) {
      if (pointerY >= folder.top && pointerY <= folder.bottom) {
        return { kind: 'folder', group: 'attention', folderKey: folder.key };
      }
    }
    return previousTarget?.kind === 'folder' ? previousTarget : null;
  }

  if (siblingAttention.length > 0) {
    const firstTop = siblingAttention[0].top;
    if (pointerY >= firstTop || (activeBoundary && pointerY > activeBoundary.bottom) || !activeBoundary) {
      let insertIndex = 0;
      for (const slot of siblingAttention) {
        if (pointerY > slot.midY) insertIndex += 1;
        else break;
      }
      return { kind: 'order', group: 'attention', insertIndex };
    }
  } else if (attentionPlaceholder && pointerY >= attentionPlaceholder.top - 12 && (!workingRange || pointerY < workingRange.top)) {
    return { kind: 'order', group: 'attention', insertIndex: 0 };
  } else if (activeBoundary && pointerY > activeBoundary.bottom) {
    return { kind: 'order', group: 'attention', insertIndex: 0 };
  }

  return previousTarget;
}

/**
 * Compute vertical `translateY` slot offsets (px) for each visible Pinned row, the Active divider,
 * and each visible Attention row so a card-sized gap opens cleanly at the projected target slot.
 */
export function computeFocusRowShifts(input: {
  pinnedSlots: readonly FocusDragSlotRect[];
  attentionSlots: readonly FocusDragSlotRect[];
  activeBoundary: FocusDragSectionRange | null;
  activeId: string;
  dragIds: readonly string[];
  target: FocusDragTarget | null;
  rowGap?: number;
}): { rowShifts: Map<string, number>; boundaryShift: number } {
  const { pinnedSlots, attentionSlots, activeBoundary, activeId, dragIds, target, rowGap = 4 } = input;
  const rowShifts = new Map<string, number>();
  const dragSet = new Set(dragIds);
  const draggedSlot = pinnedSlots.find(s => s.id === activeId) ?? attentionSlots.find(s => s.id === activeId);
  if (!draggedSlot) return { rowShifts, boundaryShift: 0 };

  const dragStride = draggedSlot.height + rowGap;
  const boundaryHeight = activeBoundary ? Math.max(0, activeBoundary.bottom - activeBoundary.top) : 0;
  const boundaryStride = activeBoundary ? boundaryHeight + rowGap : 0;

  type VirtualEntry =
    | { kind: 'row'; slot: FocusDragSlotRect }
    | { kind: 'boundary' }
    | { kind: 'ghost'; height: number };

  const anchorTop = pinnedSlots[0]?.top ?? activeBoundary?.top ?? attentionSlots[0]?.top ?? draggedSlot.top;
  const baseTop = new Map<string, number>();
  let cursor = anchorTop;
  let restBoundaryTop: number | null = null;
  for (const slot of pinnedSlots) {
    baseTop.set(slot.id, cursor);
    cursor += slot.height + rowGap;
  }
  if (activeBoundary) {
    restBoundaryTop = cursor;
    cursor += boundaryStride;
  }
  for (const slot of attentionSlots) {
    baseTop.set(slot.id, cursor);
    cursor += slot.height + rowGap;
  }

  const nextPinned: VirtualEntry[] = pinnedSlots
    .filter(slot => !dragSet.has(slot.id))
    .map(slot => ({ kind: 'row', slot }));
  const nextAttention: VirtualEntry[] = attentionSlots
    .filter(slot => !dragSet.has(slot.id))
    .map(slot => ({ kind: 'row', slot }));

  if (target?.kind === 'order' && target.group === 'pinned') {
    const idx = Math.max(0, Math.min(target.insertIndex ?? nextPinned.length, nextPinned.length));
    nextPinned.splice(idx, 0, { kind: 'ghost', height: dragStride });
  } else if (target?.kind === 'order' && target.group === 'attention') {
    const idx = Math.max(0, Math.min(target.insertIndex ?? nextAttention.length, nextAttention.length));
    nextAttention.splice(idx, 0, { kind: 'ghost', height: dragStride });
  }

  const nextVirtual: VirtualEntry[] = [
    ...nextPinned,
    ...(activeBoundary ? [{ kind: 'boundary' } as const] : []),
    ...nextAttention,
  ];

  let nextCursor = anchorTop;
  let nextBoundaryTop: number | null = null;
  for (const entry of nextVirtual) {
    if (entry.kind === 'ghost') {
      nextCursor += entry.height;
    } else if (entry.kind === 'boundary') {
      nextBoundaryTop = nextCursor;
      nextCursor += boundaryStride;
    } else {
      const origin = baseTop.get(entry.slot.id);
      if (origin !== undefined) {
        const delta = Math.round(nextCursor - origin);
        if (delta !== 0) rowShifts.set(entry.slot.id, delta);
      }
      nextCursor += entry.slot.height + rowGap;
    }
  }

  const boundaryShift =
    restBoundaryTop !== null && nextBoundaryTop !== null
      ? Math.round(nextBoundaryTop - restBoundaryTop)
      : 0;
  return { rowShifts, boundaryShift };
}

export interface FocusDragUiState {
  activeId: string;
  dragIds: string[];
  sourceGroup: FocusGroup;
  target: FocusDragTarget | null;
  dropVerb: FocusDropVerb | null;
  rowShifts: ReadonlyMap<string, number>;
  boundaryShift: number;
}

export interface FocusDragCommit {
  dragIds: string[];
  sourceGroup: FocusGroup;
  target: FocusDragTarget;
}

const DRAG_ACTIVATION_DISTANCE_PX = 6;
const AUTO_SCROLL_EDGE_PX = 38;
const AUTO_SCROLL_MAX_STEP_PX = 10;

interface DragMeasurementCache {
  pinnedBoundary: FocusDragSectionRange | null;
  activeBoundary: FocusDragSectionRange | null;
  pinnedSlots: FocusDragSlotRect[];
  attentionSlots: FocusDragSlotRect[];
  attentionPlaceholder: FocusDragSectionRange | null;
  workingRange: FocusDragSectionRange | null;
  snoozedRange: FocusDragSectionRange | null;
  settledRange: FocusDragSectionRange | null;
  folderTargets: Array<{ key: string; top: number; bottom: number }>;
  rowGap: number;
}

/**
 * Pointer-driven Focus row reordering & cross-section triage drag with live slot projection,
 * boundary hysteresis, scroll compensation, and edge auto-scroll.
 */
export function useDesktopFocusDrag(options: {
  listRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  groupByProject: boolean;
  pinnedIds: readonly string[];
  attentionIds: readonly string[];
  orderedAllIds: readonly string[];
  selectedIds: ReadonlySet<string>;
  chatGroups: ReadonlyMap<string, FocusGroup>;
  settleEligibleIds: ReadonlySet<string>;
  snoozeEligibleIds: ReadonlySet<string>;
  onBeforeCommit: () => void;
  onCommit: (commit: FocusDragCommit) => void;
}) {
  const { listRef, enabled, groupByProject } = options;
  const [dragUi, setDragUi] = useState<FocusDragUiState | null>(null);
  const skipClickUntilRef = useRef(0);

  const onBeforeCommitRef = useEventCallback(options.onBeforeCommit);
  const onCommitRef = useEventCallback(options.onCommit);

  const latestDataRef = useRef(options);
  latestDataRef.current = options;

  const sessionRef = useRef<{
    activeId: string;
    dragIds: string[];
    sourceGroup: FocusGroup;
    canSettle: boolean;
    canSnooze: boolean;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    lastClientY: number;
    pointerClientY: number;
    startViewportTopBeforeMarkers: number;
    cardHeight: number;
    startScrollTop: number;
    lastScrollTop: number;
    target: FocusDragTarget | null;
    measurements: DragMeasurementCache | null;
    rafId: number | null;
    pickupCompensated: boolean;
    pickupOffsetY: number;
    activeRestTop: number | null;
  } | null>(null);

  const pendingRef = useRef<{
    chatId: string;
    sourceGroup: FocusGroup;
    pointerId: number;
    startX: number;
    startY: number;
    startViewportTop: number;
    cardHeight: number;
  } | null>(null);

  const getScrollEl = useEventCallback((): HTMLElement | null =>
    listRef.current?.querySelector<HTMLElement>(SCROLLPORT) ?? null);

  const measureElements = useEventCallback((scrollEl: HTMLElement): DragMeasurementCache => {
    const scrollRect = scrollEl.getBoundingClientRect();
    const scrollTop = scrollEl.scrollTop;
    const toRange = (el: Element | null, appliedShift = 0): FocusDragSectionRange | null => {
      if (!(el instanceof HTMLElement)) return null;
      const r = el.getBoundingClientRect();
      if (r.height <= 0 && el.dataset.focusDragBoundary !== 'attention') return null;
      const top = r.top - appliedShift - scrollRect.top + scrollTop;
      return { top, bottom: top + Math.max(1, r.height) };
    };
    const rowById = new Map<string, FocusDragSlotRect>();
    for (const el of scrollEl.querySelectorAll<HTMLElement>(FOCUS_ROW)) {
      const id = el.dataset.chatId;
      if (!id) continue;
      const r = el.getBoundingClientRect();
      if (r.height <= 0) continue;
      const appliedShift = Number(el.dataset.dragShiftY || '0') || 0;
      const top = r.top - appliedShift - scrollRect.top + scrollTop;
      const bottom = top + r.height;
      rowById.set(id, { id, top, bottom, height: r.height, midY: (top + bottom) / 2 });
    }
    const { pinnedIds, attentionIds } = latestDataRef.current;
    const pinnedSlots = pinnedIds.map(id => rowById.get(id)).filter((s): s is FocusDragSlotRect => Boolean(s));
    const attentionSlots = attentionIds.map(id => rowById.get(id)).filter((s): s is FocusDragSlotRect => Boolean(s));
    let rowGap = 4;
    if (attentionSlots.length >= 2) {
      const computed = Math.round(attentionSlots[1].top - attentionSlots[0].bottom);
      if (computed >= 0 && computed <= 16) rowGap = computed;
    } else if (pinnedSlots.length >= 2) {
      const computed = Math.round(pinnedSlots[1].top - pinnedSlots[0].bottom);
      if (computed >= 0 && computed <= 16) rowGap = computed;
    }

    const activeBoundaryEl = scrollEl.querySelector<HTMLElement>('[data-focus-drag-boundary="attention"]');
    const boundaryShiftApplied = Number(activeBoundaryEl?.dataset.dragShiftY || '0') || 0;
    const pinnedBoundary = toRange(scrollEl.querySelector('[data-focus-drag-boundary="pinned"]'));
    const activeBoundary = toRange(activeBoundaryEl, boundaryShiftApplied);
    const attentionPlaceholder = toRange(scrollEl.querySelector('[data-focus-section-placeholder="attention"]'));
    const workingRange = toRange(scrollEl.querySelector('[data-focus-shelf="working"]'));
    const snoozedRange = toRange(scrollEl.querySelector('[data-focus-shelf="snoozed"]'));
    const settledRange = toRange(scrollEl.querySelector('[data-focus-shelf="settled"]'));
    const folderTargets: Array<{ key: string; top: number; bottom: number }> = [];
    for (const el of scrollEl.querySelectorAll<HTMLElement>('[data-focus-folder-key]')) {
      const key = el.dataset.focusFolderKey;
      const r = el.getBoundingClientRect();
      if (!key || r.height <= 0) continue;
      const top = r.top - scrollRect.top + scrollTop;
      folderTargets.push({ key, top, bottom: top + r.height });
    }
    return {
      pinnedBoundary, activeBoundary, pinnedSlots, attentionSlots, attentionPlaceholder,
      workingRange, snoozedRange, settledRange, folderTargets, rowGap,
    };
  });

  const applyFloatingTransform = useEventCallback((scrollEl: HTMLElement) => {
    const session = sessionRef.current;
    if (!session) return;
    const rowEl = scrollEl.querySelector<HTMLElement>(`${FOCUS_ROW}[data-chat-id="${CSS.escape(session.activeId)}"]`);
    if (!rowEl) return;
    const scrollDiff = scrollEl.scrollTop - session.startScrollTop;
    const rawDeltaY = (session.pointerClientY - session.startClientY) + scrollDiff + session.pickupOffsetY;
    const m = session.measurements;
    let clampedDelta = rawDeltaY;
    if (m && session.activeRestTop !== null) {
      const maxTop = Math.max(scrollEl.scrollHeight, scrollEl.clientHeight) - session.cardHeight;
      const minDelta = (m.pinnedBoundary?.top ?? 0) - session.activeRestTop;
      const maxDelta = maxTop - session.activeRestTop;
      clampedDelta = Math.max(minDelta, Math.min(maxDelta, rawDeltaY));
    }
    rowEl.style.transform = `translate3d(0, ${Math.round(clampedDelta)}px, 0)`;
  });

  const evaluateTarget = useEventCallback((clientY: number) => {
    const session = sessionRef.current;
    const scrollEl = getScrollEl();
    if (!session || !scrollEl) return;
    session.pointerClientY = clientY;
    const m = session.measurements ?? measureElements(scrollEl);
    session.measurements = m;
    const scrollRect = scrollEl.getBoundingClientRect();
    const pointerScrollY = clientY - scrollRect.top + scrollEl.scrollTop;
    const pointerDeltaY = (clientY - session.lastClientY) + (scrollEl.scrollTop - session.lastScrollTop);
    session.lastClientY = clientY;
    session.lastScrollTop = scrollEl.scrollTop;

    applyFloatingTransform(scrollEl);

    const nextTarget = resolveFocusDragPlacement({
      pointerY: pointerScrollY,
      pointerDeltaY,
      sourceGroup: session.sourceGroup,
      activeId: session.activeId,
      dragIds: session.dragIds,
      canSettle: session.canSettle,
      canSnooze: session.canSnooze,
      previousTarget: session.target,
      pinnedBoundary: m.pinnedBoundary,
      activeBoundary: m.activeBoundary,
      pinnedSlots: m.pinnedSlots,
      attentionSlots: m.attentionSlots,
      attentionPlaceholder: m.attentionPlaceholder,
      workingRange: m.workingRange,
      snoozedRange: m.snoozedRange,
      settledRange: m.settledRange,
      folderTargets: m.folderTargets,
      groupByProject: latestDataRef.current.groupByProject,
    });

    const unchanged =
      nextTarget?.kind === session.target?.kind &&
      nextTarget?.group === session.target?.group &&
      nextTarget?.insertIndex === session.target?.insertIndex &&
      nextTarget?.folderKey === session.target?.folderKey;
    if (unchanged) return;

    session.target = nextTarget;
    const shifts = latestDataRef.current.groupByProject
      ? { rowShifts: new Map<string, number>(), boundaryShift: 0 }
      : computeFocusRowShifts({
          pinnedSlots: m.pinnedSlots,
          attentionSlots: m.attentionSlots,
          activeBoundary: m.activeBoundary,
          activeId: session.activeId,
          dragIds: session.dragIds,
          target: nextTarget,
          rowGap: m.rowGap,
        });
    const dropVerb = nextTarget
      ? resolveFocusDropVerb(session.sourceGroup, nextTarget.group, nextTarget.kind === 'folder')
      : null;

    setDragUi({
      activeId: session.activeId,
      dragIds: session.dragIds,
      sourceGroup: session.sourceGroup,
      target: nextTarget,
      dropVerb,
      rowShifts: shifts.rowShifts,
      boundaryShift: shifts.boundaryShift,
    });
  });

  useLayoutEffect(() => {
    const scrollEl = getScrollEl();
    if (!dragUi) {
      if (scrollEl) {
        for (const el of scrollEl.querySelectorAll<HTMLElement>(`${FOCUS_ROW}, [data-focus-drag-boundary]`)) {
          if (el.dataset.dragging !== 'true' && !el.dataset.dragShiftY) {
            el.style.transform = '';
          }
        }
      }
      return;
    }
    const session = sessionRef.current;
    if (!session || !scrollEl) return;
    if (!session.pickupCompensated) {
      session.pickupCompensated = true;
      const rowEl = scrollEl.querySelector<HTMLElement>(`${FOCUS_ROW}[data-chat-id="${CSS.escape(session.activeId)}"]`);
      if (rowEl) {
        const currentRect = rowEl.getBoundingClientRect();
        const layoutShiftFromBoundaries = currentRect.top - session.startViewportTopBeforeMarkers;
        if (Math.abs(layoutShiftFromBoundaries) >= 1) {
          const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
          const targetScroll = Math.max(0, Math.min(maxScroll, scrollEl.scrollTop + layoutShiftFromBoundaries));
          const actualScrollDelta = targetScroll - scrollEl.scrollTop;
          if (Math.abs(actualScrollDelta) >= 1) {
            scrollEl.scrollTop = targetScroll;
          }
          const remainingShift = (rowEl.getBoundingClientRect().top) - session.startViewportTopBeforeMarkers;
          session.pickupOffsetY = -remainingShift;
          session.startScrollTop = scrollEl.scrollTop;
          session.lastScrollTop = scrollEl.scrollTop;
        }
        session.activeRestTop = (rowEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top) + scrollEl.scrollTop;
      }
      session.measurements = measureElements(scrollEl);
      applyFloatingTransform(scrollEl);
    } else {
      applyFloatingTransform(scrollEl);
    }
  });

  useLayoutEffect(() => {
    if (!enabled) {
      pendingRef.current = null;
      if (sessionRef.current) {
        if (sessionRef.current.rafId !== null) cancelAnimationFrame(sessionRef.current.rafId);
        sessionRef.current = null;
        setDragUi(null);
      }
      return;
    }

    const stopSession = () => {
      pendingRef.current = null;
      const session = sessionRef.current;
      if (session) {
        if (session.rafId !== null) cancelAnimationFrame(session.rafId);
        const scrollEl = getScrollEl();
        if (scrollEl) {
          for (const el of scrollEl.querySelectorAll<HTMLElement>(FOCUS_ROW)) {
            el.style.transform = '';
          }
        }
        sessionRef.current = null;
        setDragUi(null);
      }
    };

    const startAutoScrollLoop = () => {
      const step = () => {
        const session = sessionRef.current;
        const scrollEl = getScrollEl();
        if (!session || !scrollEl) return;
        const rect = scrollEl.getBoundingClientRect();
        const y = session.pointerClientY;
        let speed = 0;
        if (y < rect.top + AUTO_SCROLL_EDGE_PX && scrollEl.scrollTop > 0) {
          const ratio = Math.min(1, Math.max(0, (rect.top + AUTO_SCROLL_EDGE_PX - y) / AUTO_SCROLL_EDGE_PX));
          speed = -Math.max(2, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PX));
        } else if (y > rect.bottom - AUTO_SCROLL_EDGE_PX) {
          const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
          if (scrollEl.scrollTop < maxScrollTop) {
            const ratio = Math.min(1, Math.max(0, (y - (rect.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX));
            speed = Math.max(2, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PX));
          }
        }
        if (speed !== 0) {
          scrollEl.scrollTop += speed;
          evaluateTarget(session.pointerClientY);
        }
        session.rafId = requestAnimationFrame(step);
      };
      if (sessionRef.current) {
        sessionRef.current.rafId = requestAnimationFrame(step);
      }
    };

    const onPointerMove = (event: globalThis.PointerEvent) => {
      const activeSession = sessionRef.current;
      if (activeSession && activeSession.pointerId === event.pointerId) {
        evaluateTarget(event.clientY);
        return;
      }
      const pending = pendingRef.current;
      if (!pending || pending.pointerId !== event.pointerId) return;
      if (Math.hypot(event.clientX - pending.startX, event.clientY - pending.startY) < DRAG_ACTIVATION_DISTANCE_PX) {
        return;
      }
      const { selectedIds, orderedAllIds, chatGroups, settleEligibleIds, snoozeEligibleIds } = latestDataRef.current;
      const rawIds = orderFocusDragIds(selectedIds, pending.chatId, orderedAllIds);
      const dragIds = rawIds.filter(id => chatGroups.get(id) !== 'working');
      if (dragIds.length === 0) {
        pendingRef.current = null;
        return;
      }
      const scrollEl = getScrollEl();
      if (!scrollEl) {
        pendingRef.current = null;
        return;
      }
      const canSettle = dragIds.some(id => settleEligibleIds.has(id));
      const canSnooze = dragIds.some(id => snoozeEligibleIds.has(id));
      const measurementsBefore = measureElements(scrollEl);
      const activeIdx = pending.sourceGroup === 'pinned'
        ? Math.max(0, measurementsBefore.pinnedSlots.filter(s => !dragIds.includes(s.id) || s.id === pending.chatId).findIndex(s => s.id === pending.chatId))
        : pending.sourceGroup === 'attention'
          ? Math.max(0, measurementsBefore.attentionSlots.filter(s => !dragIds.includes(s.id) || s.id === pending.chatId).findIndex(s => s.id === pending.chatId))
          : 0;
      const initialTarget: FocusDragTarget | null =
        pending.sourceGroup === 'pinned' || pending.sourceGroup === 'attention'
          ? { kind: 'order', group: pending.sourceGroup, insertIndex: activeIdx }
          : { kind: 'shelf', group: pending.sourceGroup };

      pendingRef.current = null;
      sessionRef.current = {
        activeId: pending.chatId,
        dragIds,
        sourceGroup: pending.sourceGroup,
        canSettle,
        canSnooze,
        pointerId: pending.pointerId,
        startClientX: pending.startX,
        startClientY: pending.startY,
        lastClientY: event.clientY,
        pointerClientY: event.clientY,
        startViewportTopBeforeMarkers: pending.startViewportTop,
        cardHeight: pending.cardHeight,
        startScrollTop: scrollEl.scrollTop,
        lastScrollTop: scrollEl.scrollTop,
        target: initialTarget,
        measurements: null,
        rafId: null,
        pickupCompensated: false,
        pickupOffsetY: 0,
        activeRestTop: null,
      };
      setDragUi({
        activeId: pending.chatId,
        dragIds,
        sourceGroup: pending.sourceGroup,
        target: initialTarget,
        dropVerb: null,
        rowShifts: new Map(),
        boundaryShift: 0,
      });
      startAutoScrollLoop();
    };

    const onPointerUp = (event: globalThis.PointerEvent) => {
      if (pendingRef.current?.pointerId === event.pointerId) {
        pendingRef.current = null;
      }
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      skipClickUntilRef.current = performance.now() + 200;
      const commitTarget = session.target;
      const commitIds = session.dragIds;
      const sourceGroup = session.sourceGroup;
      if (commitTarget) {
        onBeforeCommitRef();
      }
      stopSession();
      if (commitTarget) {
        onCommitRef({ dragIds: commitIds, sourceGroup, target: commitTarget });
      }
    };

    const onPointerCancel = (event: globalThis.PointerEvent) => {
      if (pendingRef.current?.pointerId === event.pointerId || sessionRef.current?.pointerId === event.pointerId) {
        stopSession();
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && (pendingRef.current || sessionRef.current)) {
        event.preventDefault();
        event.stopPropagation();
        stopSession();
      }
    };

    const onWindowBlur = () => {
      if (pendingRef.current || sessionRef.current) stopSession();
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onWindowBlur);
      stopSession();
    };
  }, [enabled, evaluateTarget, getScrollEl, groupByProject, listRef, measureElements, onBeforeCommitRef, onCommitRef]);

  const start = (event: ReactPointerEvent<HTMLElement>, chatId: string, sourceGroup: FocusGroup | undefined) => {
    if (!enabled || !sourceGroup || sourceGroup === 'working') return;
    if (!event.isPrimary || event.button !== 0 || event.pointerType === 'touch') return;
    if (event.target instanceof Element && event.target.closest('button, a, input, textarea, select, [data-slot="thread-pin-indicator"], [data-focus-commit-badge], [role="menu"]')) {
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    pendingRef.current = {
      chatId,
      sourceGroup,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startViewportTop: rect.top,
      cardHeight: rect.height,
    };
  };

  const suppressClick = () => {
    if (skipClickUntilRef.current <= performance.now()) return false;
    skipClickUntilRef.current = 0;
    return true;
  };

  const getRowShift = (chatId: string): number => dragUi?.rowShifts.get(chatId) ?? 0;

  const getRowDragStyle = (chatId: string): CSSProperties | undefined => {
    if (!dragUi || dragUi.activeId === chatId) return undefined;
    const shift = dragUi.rowShifts.get(chatId);
    return shift ? { transform: `translate3d(0, ${shift}px, 0)` } : undefined;
  };

  const getBoundaryDragStyle = (): CSSProperties | undefined => {
    if (!dragUi || !dragUi.boundaryShift) return undefined;
    return { transform: `translate3d(0, ${dragUi.boundaryShift}px, 0)` };
  };

  return {
    ui: enabled ? dragUi : null,
    start,
    suppressClick,
    getRowShift,
    getRowDragStyle,
    getBoundaryDragStyle,
  };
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
