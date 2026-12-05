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
  resolveSidebarFolderDot,
  shouldRecedeSidebarRow,
  sortChatsWithOrderKeys,
  WORKING_EXIT_GRACE_MS,
  WorkingExitGraceTracker,
} from '../src/lib/sidebar-sort';
import {
  clearSidebarUndoNotice,
  enqueueOfflineTriage,
  cancelOfflineTriageForChat,
  flushOfflineTriageOutbox,
  normalizeDesktopSidebarPreferences,
  showSidebarUndoNotice,
  undoLatestSidebarAction,
} from '../src/lib/sidebar-triage';
import { FOCUS_GROUPS, mergeChatFocusDisposition, readFocusTrace } from '../src/lib/chat-focus';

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
assert.ok(presets.some(option => option.id === 'indefinite' && option.wakeAt === INDEFINITE_SNOOZE_UNTIL));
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

const normalizedPrefs = normalizeDesktopSidebarPreferences({ autoSettleAfterDays: 14, slimShelvesEnabled: false });
assert.equal(normalizedPrefs.autoSettleAfterDays, 14);
assert.equal(normalizedPrefs.slimShelvesEnabled, false);

void runAsyncChecks().then(() => {
  console.log('Sidebar focus parity integration checks passed.');
});
