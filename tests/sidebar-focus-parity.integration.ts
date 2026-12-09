import assert from 'node:assert/strict';
import {
  canSnoozeChat,
  chatRaisedHandWhileSnoozed,
  formatSnoozeWakeLabel,
  getNextFocusWakeDeadline,
  INDEFINITE_SNOOZE_UNTIL,
  isChatEffectivelySnoozed,
  QUEUED_TURN_START_GRACE_MS,
  resolveChatWokeAt,
  resolveSnoozeOptions,
} from '../src/lib/sidebar-snooze';
import {
  pinOrderKeyBetween,
  planForwardNavigation,
  planSidebarReorder,
  resolveSidebarFolderDot,
  shouldRecedeSidebarRow,
  sortChatsWithOrderKeys,
  WORKING_EXIT_GRACE_MS,
  WorkingExitGraceTracker,
} from '../src/lib/sidebar-sort';
import {
  DEFAULT_SIDEBAR_ROW_PLACEMENT,
  clearSidebarUndoNotice,
  enqueueOfflineTriage,
  cancelOfflineTriageForChat,
  flushOfflineTriageOutbox,
  normalizeDesktopSidebarPreferences,
  showSidebarUndoNotice,
  undoLatestSidebarAction,
} from '../src/lib/sidebar-triage';
import {
  computeFocusRowShifts,
  getFocusAutoSettleCandidates,
  orderFocusDragIds,
  parseSidebarThreadDrag,
  planFocusDragInsertion,
  resolveDragDropPosition,
  resolveFocusDragPlacement,
  resolveFocusDropVerb,
  resolveFocusMultiSelect,
  serializeSidebarThreadDrag,
  type FocusDragSlotRect,
} from '../src/components/layout/desktop-focus-list';
import { FOCUS_GROUPS, mergeChatFocusDisposition, readFocusTrace } from '../src/lib/chat-focus';
import {
  machineKindFromAppleProductName,
  machineKindFromDmi,
  parseLinuxMachineInfoValue,
  qualifyLocalHostname,
  resolveLocalDeviceIdentity,
} from '../src/lib/device-identity';

// Focus groups include Pinned at the top and retain Inbox/Working/Snoozed/Settled ordering.
assert.equal(FOCUS_GROUPS[0].id, 'pinned');
assert.equal(FOCUS_GROUPS[1].id, 'attention');

// Triage snooze works on idle/completed chats but respects active prompts and queue grace windows.
const now = new Date(2026, 4, 15, 10, 30, 0, 0).getTime();
assert.equal(canSnoozeChat({ now }), true);
assert.equal(canSnoozeChat({ hasPendingInput: true, now }), false);
assert.equal(canSnoozeChat({ hasPendingApproval: true, now }), false);
assert.equal(canSnoozeChat({ pendingGuestCount: 1, now }), false);
assert.equal(canSnoozeChat({ queuedTurnAt: now - QUEUED_TURN_START_GRACE_MS + 1_000, now }), false);
assert.equal(canSnoozeChat({ queuedTurnAt: now - QUEUED_TURN_START_GRACE_MS - 1_000, now }), true);

const presets = resolveSnoozeOptions(now, { includeIndefinite: true });
assert.ok(presets.some(option => option.id === 'later-today'));
const indefinitePreset = presets.find(option => option.id === 'indefinite');
assert.ok(indefinitePreset && indefinitePreset.wakeAt === INDEFINITE_SNOOZE_UNTIL);
assert.equal(indefinitePreset.subtitle, '');
const tomorrowPreset = presets.find(option => option.id === 'tomorrow');
assert.ok(tomorrowPreset && !/^\d{2}:\d{2}$/.test(tomorrowPreset.subtitle));
const nextWeekPreset = presets.find(option => option.id === 'next-week');
assert.ok(nextWeekPreset && nextWeekPreset.subtitle.includes(' '));
assert.equal(formatSnoozeWakeLabel(INDEFINITE_SNOOZE_UNTIL, now), '\u221E');

// Completed background turns during snooze keep the thread snoozed; only blocking prompts or failures raise a hand.
assert.equal(
  isChatEffectivelySnoozed({ focusUpdatedAt: now - 10_000, focusWakeAt: now + 60_000, completedAt: now - 1_000 }, now),
  true,
);
assert.equal(
  chatRaisedHandWhileSnoozed({ focusUpdatedAt: now - 10_000, focusWakeAt: now + 60_000, questionAt: now - 500 }),
  true,
);
assert.equal(
  resolveChatWokeAt({ focusUpdatedAt: now - 20_000, focusWakeAt: now - 5_000 }, now),
  now - 5_000,
);
assert.equal(
  resolveChatWokeAt({ focusUpdatedAt: now - 20_000, focusWakeAt: now - 5_000, focusWokeDismissedAt: now - 5_000 }, now),
  undefined,
);
assert.equal(getNextFocusWakeDeadline([INDEFINITE_SNOOZE_UNTIL, now + 5_000, now + 2_000], now), now + 2_000);

// Lexicographical pin ordering inserts cleanly between any two keys without renumbering siblings.
const firstKey = pinOrderKeyBetween(null, null);
assert.ok(firstKey);
const beforeKey = pinOrderKeyBetween(null, firstKey);
const afterKey = pinOrderKeyBetween(firstKey, null);
assert.ok(beforeKey && afterKey && beforeKey < firstKey && firstKey < afterKey);
const middleKey = pinOrderKeyBetween(beforeKey, firstKey);
assert.ok(middleKey && beforeKey < middleKey && middleKey < firstKey);

const ordered = sortChatsWithOrderKeys(
  [
    { id: 'c', updatedAt: 300 },
    { id: 'a', updatedAt: 100 },
    { id: 'b', updatedAt: 200 },
  ],
  item => (item.id === 'a' ? beforeKey : item.id === 'b' ? afterKey : undefined),
);
assert.deepEqual(ordered.map(item => item.id), ['a', 'b', 'c']);

// Working exit grace prevents brief jitter while respecting stale exits.
const graceTracker = new WorkingExitGraceTracker();
const step1 = graceTracker.evaluate([{ id: 'chat-1', isWorking: true }], 1_000);
assert.equal(step1.workingIds.has('chat-1'), true);
const step2 = graceTracker.evaluate([{ id: 'chat-1', isWorking: false, lastEndedAt: 2_000 }], 2_500);
assert.equal(step2.workingIds.has('chat-1'), true);
const step3 = graceTracker.evaluate([{ id: 'chat-1', isWorking: false, lastEndedAt: 2_000 }], 2_500 + WORKING_EXIT_GRACE_MS + 10);
assert.equal(step3.workingIds.has('chat-1'), false);

// Folder dot urgency priority: attention > failed > unread > working.
assert.equal(resolveSidebarFolderDot([{ status: 'working' }, { status: 'failed' }, { status: 'input' }]), 'attention');
assert.equal(resolveSidebarFolderDot([{ hasUnread: true }, { status: 'failed' }]), 'failed');
assert.equal(resolveSidebarFolderDot([{ isWorking: true }, { hasUnread: true }]), 'unread');
assert.equal(resolveSidebarFolderDot([{ isWorking: true }]), 'working');

// Settle-and-advance chooses the next non-dismissed visible thread or opens a fresh project chat.
assert.deepEqual(
  planForwardNavigation({
    activeChatId: 'chat-2',
    dismissedIds: new Set(['chat-2']),
    orderedVisibleLists: [[{ id: 'chat-1' }, { id: 'chat-2' }, { id: 'chat-3' }]],
    fallbackProjectPath: '/repo',
  }),
  { kind: 'chat', chatId: 'chat-3' },
);
assert.deepEqual(
  planForwardNavigation({
    activeChatId: 'chat-1',
    dismissedIds: new Set(['chat-1']),
    orderedVisibleLists: [[{ id: 'chat-1' }]],
    fallbackProjectPath: '/repo',
  }),
  { kind: 'new-chat', projectPath: '/repo' },
);

// Receding contrast keeps read/working rows calm while letting unread/attention items lead.
assert.equal(shouldRecedeSidebarRow({ group: 'attention', hasUnread: false }), true);
assert.equal(shouldRecedeSidebarRow({ group: 'attention', hasUnread: true }), false);
assert.equal(shouldRecedeSidebarRow({ group: 'working', isWoke: true }), false);

// Undo notices execute once cleanly and clear themselves.
async function runAsyncChecks() {
  let undone = false;
  showSidebarUndoNotice({
    label: 'Settled',
    undo: () => {
      undone = true;
    },
  });
  assert.equal(await undoLatestSidebarAction(), true);
  assert.equal(undone, true);
  assert.equal(await undoLatestSidebarAction(), false);
  clearSidebarUndoNotice();

  let flushedCount = 0;
  enqueueOfflineTriage({
    id: 'op-1',
    chatId: 'chat-offline-1',
    kind: 'settle',
    queuedAt: now,
    flush: async () => {
      flushedCount += 1;
      return true;
    },
  });
  enqueueOfflineTriage({
    id: 'op-2',
    chatId: 'chat-offline-2',
    kind: 'snooze',
    queuedAt: now,
    flush: async () => true,
  });
  assert.equal(cancelOfflineTriageForChat('chat-offline-2'), true);
  assert.equal(await flushOfflineTriageOutbox(), 1);
  assert.equal(flushedCount, 1);
}

const merged = mergeChatFocusDisposition(
  { focusSettled: false, focusUpdatedAt: 100, focusWokeDismissedAt: 500 },
  { focusSettled: true, focusUpdatedAt: 200 },
);
assert.equal(merged.focusSettled, true);
assert.equal(merged.focusWokeDismissedAt, 500);

const trace = readFocusTrace([
  { type: 'user_action', text: 'Run checks', timestamp: 1_000, runId: 'r1' },
  { type: 'model_selection', provider: 'openai', modelId: 'gpt-5' },
  { type: 'sub_agent_spawn', subAgentId: 'w1', timestamp: 1_100, runId: 'r1' },
  { type: 'user_action', text: 'Next check', timestamp: 2_000, runId: 'r2' },
  { type: 'model_selection', provider: 'anthropic', modelId: 'claude-sonnet-4-5', runId: 'r2' },
  { type: 'sub_agent_spawn', subAgentId: 'w2', timestamp: 2_100, runId: 'r2' },
]);
assert.equal(trace.runningSubagents, 1);
assert.equal(trace.providerHistory.map(item => item.provider).includes('openai'), true);

const normalizedPrefs = normalizeDesktopSidebarPreferences({
  autoSettleAfterDays: 14,
  slimShelvesEnabled: false,
  groupFocusByProject: true,
  sortFocusBy: 'title',
  fitRows: false,
  compactRows: true,
  snoozePresets: ['in-1-hour', 'tomorrow'],
  rowPlacement: { commits: 'hidden', time: 'bottom' },
});
assert.equal(normalizedPrefs.autoSettleAfterDays, 14);
assert.equal(normalizedPrefs.slimShelvesEnabled, false);
assert.equal(normalizedPrefs.groupFocusByProject, true);
assert.equal(normalizedPrefs.sortFocusBy, 'title');
assert.equal(normalizedPrefs.fitRows, false);
assert.equal(normalizedPrefs.compactRows, true);
assert.deepEqual(normalizedPrefs.snoozePresets, ['in-1-hour', 'tomorrow']);
assert.equal(normalizedPrefs.rowPlacement.commits, 'hidden');
assert.equal(normalizedPrefs.rowPlacement.time, 'bottom');
assert.equal(normalizedPrefs.rowPlacement.title, DEFAULT_SIDEBAR_ROW_PLACEMENT.title);

// Custom preset filter restricts resolved snooze options cleanly.
const filteredPresets = resolveSnoozeOptions(now, { presets: ['in-1-hour', 'tomorrow'] });
assert.deepEqual(filteredPresets.map(option => option.id), ['in-1-hour', 'tomorrow']);

// Manual Focus reorder allocates dense keys on first drag and midpoint keys thereafter.
const initialKeys = planSidebarReorder(['c1', 'c2', 'c3'], 'c3', 0, new Map());
assert.equal(initialKeys.size, 3);
const reorderedChats = sortChatsWithOrderKeys(
  [
    { id: 'c1', updatedAt: 100 },
    { id: 'c2', updatedAt: 200 },
    { id: 'c3', updatedAt: 50 },
  ],
  item => initialKeys.get(item.id),
);
assert.deepEqual(reorderedChats.map(item => item.id), ['c3', 'c1', 'c2']);
const midMove = planSidebarReorder(['c3', 'c1', 'c2'], 'c2', 1, initialKeys);
assert.equal(midMove.size, 1);
const mergedKeys = new Map([...initialKeys, ...midMove]);
assert.deepEqual(
  sortChatsWithOrderKeys(reorderedChats, item => mergedKeys.get(item.id)).map(item => item.id),
  ['c3', 'c2', 'c1'],
);

// Working exit grace respects forceImmediateExit immediately.
const immediateExit = new WorkingExitGraceTracker();
immediateExit.evaluate([{ id: 'w-fast', isWorking: true }], 1_000);
assert.equal(
  immediateExit.evaluate([{ id: 'w-fast', isWorking: false, lastEndedAt: 1_500, forceImmediateExit: true }], 1_500).workingIds.has('w-fast'),
  false,
);

// Drag serialization & drop half detection handle multi-chat payloads safely.
const serializedDrag = serializeSidebarThreadDrag({ chatIds: ['a', 'b'], sourceGroup: 'attention' });
assert.deepEqual(parseSidebarThreadDrag(serializedDrag), { chatIds: ['a', 'b'], sourceGroup: 'attention' });
assert.equal(parseSidebarThreadDrag('not-json'), null);
assert.equal(resolveDragDropPosition(110, { top: 100, height: 60 }), 'before');
assert.equal(resolveDragDropPosition(145, { top: 100, height: 60 }), 'after');

// Focus drag verbs, visual block ordering, and key planning across keyless/keyed lists.
assert.equal(resolveFocusDropVerb('attention', 'pinned'), 'pin');
assert.equal(resolveFocusDropVerb('pinned', 'attention'), 'unpin');
assert.equal(resolveFocusDropVerb('settled', 'attention'), 'unsettle');
assert.equal(resolveFocusDropVerb('snoozed', 'attention'), 'wake');
assert.equal(resolveFocusDropVerb('attention', 'settled'), 'settle');
assert.equal(resolveFocusDropVerb('attention', 'snoozed'), 'snooze');
assert.equal(resolveFocusDropVerb('pinned', 'pinned'), null);
assert.equal(resolveFocusDropVerb('working', 'pinned'), null);
assert.equal(resolveFocusDropVerb('attention', 'attention', true), 'move');

// Visual multi-select order respects sidebar display order even if user clicked bottom-to-top.
const clickedReverseSelection = new Set(['c3', 'c1']);
assert.deepEqual(
  orderFocusDragIds(clickedReverseSelection, 'c3', ['c1', 'c2', 'c3', 'c4']),
  ['c1', 'c3'],
);

// Inserting single or multi-select blocks works cleanly both downwards and upwards, even when initial keys are empty.
const downPlan = planFocusDragInsertion({
  existingIds: ['c1', 'c2', 'c3', 'c4'],
  movedIds: ['c1', 'c2'],
  insertIndex: 1, // siblings = ['c3', 'c4'] -> ['c3', 'c1', 'c2', 'c4']
  existingKeys: new Map(),
});
assert.deepEqual(downPlan.orderedIds, ['c3', 'c1', 'c2', 'c4']);
const upPlan = planFocusDragInsertion({
  existingIds: downPlan.orderedIds,
  movedIds: ['c2', 'c4'],
  insertIndex: 0,
  existingKeys: downPlan.updatedKeys,
});
assert.deepEqual(upPlan.orderedIds, ['c2', 'c4', 'c3', 'c1']);
const resortedUp = sortChatsWithOrderKeys(
  upPlan.orderedIds.map((id, idx) => ({ id, updatedAt: idx })),
  item => upPlan.updatedKeys.get(item.id),
);
assert.deepEqual(resortedUp.map(item => item.id), ['c2', 'c4', 'c3', 'c1']);

// Boundary hysteresis prevents oscillation when stationary inside Pinned <-> Active divider.
const makeSlot = (id: string, top: number, height = 80): FocusDragSlotRect => ({
  id, top, bottom: top + height, height, midY: top + height / 2,
});
const pinnedSlots = [makeSlot('p1', 28)];
const pinnedBoundary = { top: 0, bottom: 24 };
const activeBoundary = { top: 112, bottom: 136 };
const attentionSlots = [makeSlot('a1', 140), makeSlot('a2', 224)];

const movingUpOnDivider = resolveFocusDragPlacement({
  pointerY: 124,
  pointerDeltaY: -4,
  sourceGroup: 'attention',
  activeId: 'a1',
  dragIds: ['a1'],
  canSettle: true,
  canSnooze: true,
  previousTarget: { kind: 'order', group: 'attention', insertIndex: 0 },
  pinnedBoundary,
  activeBoundary,
  pinnedSlots,
  attentionSlots,
  attentionPlaceholder: null,
  workingRange: null,
  snoozedRange: null,
  settledRange: { top: 320, bottom: 380 },
});
assert.deepEqual(movingUpOnDivider, { kind: 'order', group: 'pinned', insertIndex: 1 });

const steadyOnDivider = resolveFocusDragPlacement({
  pointerY: 124,
  pointerDeltaY: 0,
  sourceGroup: 'attention',
  activeId: 'a1',
  dragIds: ['a1'],
  canSettle: true,
  canSnooze: true,
  previousTarget: movingUpOnDivider,
  pinnedBoundary,
  activeBoundary,
  pinnedSlots,
  attentionSlots,
  attentionPlaceholder: null,
  workingRange: null,
  snoozedRange: null,
  settledRange: { top: 320, bottom: 380 },
});
assert.deepEqual(steadyOnDivider, movingUpOnDivider);

const movingDownOnDivider = resolveFocusDragPlacement({
  pointerY: 124,
  pointerDeltaY: 5,
  sourceGroup: 'pinned',
  activeId: 'p1',
  dragIds: ['p1'],
  canSettle: true,
  canSnooze: true,
  previousTarget: { kind: 'order', group: 'pinned', insertIndex: 0 },
  pinnedBoundary,
  activeBoundary,
  pinnedSlots,
  attentionSlots,
  attentionPlaceholder: null,
  workingRange: null,
  snoozedRange: null,
  settledRange: { top: 320, bottom: 380 },
});
assert.deepEqual(movingDownOnDivider, { kind: 'order', group: 'attention', insertIndex: 0 });

// Settled shelf gating respects eligibility, while slot shift projection keeps layout height balanced across boundaries.
assert.equal(
  resolveFocusDragPlacement({
    pointerY: 340,
    pointerDeltaY: 8,
    sourceGroup: 'attention',
    activeId: 'a1',
    dragIds: ['a1'],
    canSettle: false,
    canSnooze: false,
    previousTarget: { kind: 'order', group: 'attention', insertIndex: 0 },
    pinnedBoundary,
    activeBoundary,
    pinnedSlots,
    attentionSlots,
    attentionPlaceholder: null,
    workingRange: null,
    snoozedRange: null,
    settledRange: { top: 320, bottom: 380 },
  }),
  null,
);

const crossBoundaryShift = computeFocusRowShifts({
  pinnedSlots,
  attentionSlots,
  activeBoundary,
  activeId: 'a2',
  dragIds: ['a2'],
  target: { kind: 'order', group: 'pinned', insertIndex: 0 },
  rowGap: 4,
});
// Inserting a2 (80+4 = +84px) above p1 pushes p1, activeBoundary, and a1 down cleanly without shifting a2's own slot.
assert.equal(crossBoundaryShift.rowShifts.get('p1'), 84);
assert.equal(crossBoundaryShift.boundaryShift, 84);
assert.equal(crossBoundaryShift.rowShifts.get('a1'), 84);

const settleCloseShift = computeFocusRowShifts({
  pinnedSlots,
  attentionSlots,
  activeBoundary,
  activeId: 'a1',
  dragIds: ['a1'],
  target: { kind: 'shelf', group: 'settled' },
  rowGap: 4,
});
assert.equal(settleCloseShift.rowShifts.get('a2'), -84);

// Direct multi-select handles Shift range selection, Mod toggle, and plain click clearing.
const afterToggle = resolveFocusMultiSelect({
  orderedIds: ['c1', 'c2', 'c3', 'c4'],
  selectedIds: new Set(),
  anchorId: null,
  clickedId: 'c1',
  shiftKey: false,
  toggleKey: true,
});
assert.deepEqual([...afterToggle.selectedIds], ['c1']);
const afterRange = resolveFocusMultiSelect({
  orderedIds: ['c1', 'c2', 'c3', 'c4'],
  selectedIds: afterToggle.selectedIds,
  anchorId: afterToggle.anchorId,
  clickedId: 'c3',
  shiftKey: true,
  toggleKey: false,
});
assert.deepEqual([...afterRange.selectedIds], ['c1', 'c2', 'c3']);
const afterPlain = resolveFocusMultiSelect({
  orderedIds: ['c1', 'c2', 'c3', 'c4'],
  selectedIds: afterRange.selectedIds,
  anchorId: afterRange.anchorId,
  clickedId: 'c4',
  shiftKey: false,
  toggleKey: false,
});
assert.equal(afterPlain.selectedIds.size, 0);

// Auto-settle skips pinned, open-PR, working, or blocking chats while settling stale/merged items.
const oldTimestamp = now - 20 * 86_400_000;
const autoSettle = getFocusAutoSettleCandidates({
  items: [
    { id: 'stale-idle', group: 'attention', status: 'done', updatedAt: oldTimestamp, activityAt: oldTimestamp, isPinned: false, isWorking: false },
    { id: 'stale-open-pr', group: 'attention', status: 'done', updatedAt: oldTimestamp, activityAt: oldTimestamp, isPinned: false, isWorking: false, hasOpenPullRequest: true },
    { id: 'stale-pinned', group: 'attention', status: 'done', updatedAt: oldTimestamp, activityAt: oldTimestamp, isPinned: true, isWorking: false },
    { id: 'stale-input', group: 'attention', status: 'input', updatedAt: oldTimestamp, activityAt: oldTimestamp, isPinned: false, isWorking: false },
    { id: 'fresh-merged', group: 'attention', status: 'done', updatedAt: now, activityAt: now, isPinned: false, isWorking: false, allPullRequestsMerged: true },
  ],
  afterDays: 14,
  autoSettleOnPrMerge: true,
  keepPullRequests: true,
  now,
});
assert.deepEqual(autoSettle, ['stale-idle', 'fresh-merged']);

// Local machine detection mirrors desktop host naming and hardware classification.
assert.equal(qualifyLocalHostname({ hostname: 'LAPTOP-4NA1TPBR' }), 'LAPTOP-4NA1TPBR');
assert.equal(
  qualifyLocalHostname({ hostname: 'LAPTOP-4NA1TPBR', isWsl: true, wslDistro: 'Ubuntu-24.04' }),
  'LAPTOP-4NA1TPBR WSL (Ubuntu-24.04)',
);
assert.equal(
  qualifyLocalHostname({ friendlyName: 'Studio Mac', hostname: 'studio.local' }),
  'Studio Mac',
);
assert.equal(machineKindFromAppleProductName('MacBookPro18,1'), 'laptop');
assert.equal(machineKindFromAppleProductName('Mac mini'), 'mac-mini');
assert.equal(machineKindFromDmi({ chassisType: '9', sysVendor: 'LENOVO', productName: 'ThinkPad' }), 'laptop');
assert.equal(machineKindFromDmi({ chassisType: '3', sysVendor: 'QEMU', productName: 'Standard PC' }), 'cloud');
assert.equal(parseLinuxMachineInfoValue('PRETTY_HOSTNAME="Workstation"\n', 'PRETTY_HOSTNAME'), 'Workstation');

void runAsyncChecks().then(async () => {
  const localDevice = await resolveLocalDeviceIdentity();
  assert.ok(localDevice.name.trim().length > 0);
  console.log('Sidebar focus parity integration checks passed.');
});
