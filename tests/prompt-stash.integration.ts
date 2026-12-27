import assert from 'node:assert/strict';
import {
  MAX_STASH_ENTRIES,
  addStashEntry,
  clearPromptStash,
  formatRelativeStashTime,
  getStashEntries,
  hasStashableDraft,
  popStashEntryWithSwap,
  removeStashEntry,
  resetPromptStashForTests,
} from '../src/lib/prompt-stash-store';

resetPromptStashForTests();

// Empty draft is rejected cleanly
assert.equal(hasStashableDraft({ prompt: '   \n ', citations: [], reviewComments: [] }), false);
assert.equal(addStashEntry({ prompt: '   ', citations: [], reviewComments: [] }).ok, false);
assert.equal(getStashEntries().length, 0);

// Chips-only draft is allowed
const quote = { id: 'q1', sourceId: 's1', text: 'quoted line', start: 0, end: 11, prefix: '', suffix: '' };
const comment = {
  id: 'rc1',
  sectionId: 'working',
  sectionTitle: 'Working tree',
  filePath: 'src/a.ts',
  rangeLabel: '+1',
  text: 'rename',
  diff: '+const a = 1;',
  startIndex: 0,
  endIndex: 0,
};
const first = addStashEntry({ prompt: '', citations: [quote], reviewComments: [] }, 1000);
assert.equal(first.ok, true);
assert.equal(getStashEntries().length, 1);

const second = addStashEntry({ prompt: 'Refactor auth', citations: [], reviewComments: [comment] }, 2000);
assert.equal(second.ok, true);
assert.equal(getStashEntries().length, 2);
assert.equal(getStashEntries()[0].id, second.entry!.id, 'newest entry stays on top');

// Restore into empty composer pops without swapping
const poppedEmpty = popStashEntryWithSwap(first.entry!.id, { prompt: '', citations: [], reviewComments: [] }, 3000);
assert.equal(poppedEmpty.ok, true);
assert.equal(poppedEmpty.swapped, false);
assert.equal(poppedEmpty.restored?.citations.length, 1);
assert.equal(getStashEntries().length, 1);

// Restore with active draft auto-swaps active draft to top so nothing is lost
const poppedSwap = popStashEntryWithSwap(second.entry!.id, { prompt: 'Urgent question', citations: [], reviewComments: [] }, 4000);
assert.equal(poppedSwap.ok, true);
assert.equal(poppedSwap.swapped, true);
assert.equal(poppedSwap.restored?.prompt, 'Refactor auth');
assert.equal(poppedSwap.restored?.reviewComments.length, 1);
assert.equal(getStashEntries().length, 1);
assert.equal(getStashEntries()[0].prompt, 'Urgent question');

// Missing ID fails safely without mutating stash
const missing = popStashEntryWithSwap('does-not-exist', { prompt: 'keep me', citations: [], reviewComments: [] });
assert.equal(missing.ok, false);
assert.equal(getStashEntries().length, 1);

// Delete and clear
assert.equal(removeStashEntry(getStashEntries()[0].id), true);
assert.equal(getStashEntries().length, 0);
assert.equal(removeStashEntry('nope'), false);

// Cap at MAX_STASH_ENTRIES
for (let i = 0; i < MAX_STASH_ENTRIES + 5; i += 1) {
  addStashEntry({ prompt: `item ${i}`, citations: [], reviewComments: [] }, i);
}
assert.equal(getStashEntries().length, MAX_STASH_ENTRIES);
assert.equal(getStashEntries()[0].prompt, `item ${MAX_STASH_ENTRIES + 4}`);
assert.equal(clearPromptStash(), true);
assert.equal(getStashEntries().length, 0);

// Relative timestamps
const base = Date.now();
assert.equal(formatRelativeStashTime(base - 10_000, base), 'Just now');
assert.equal(formatRelativeStashTime(base - 5 * 60_000, base), '5m ago');
assert.equal(formatRelativeStashTime(base - 3 * 3_600_000, base), '3h ago');
assert.equal(formatRelativeStashTime(base - 2 * 86_400_000, base), '2d ago');

console.log('prompt-stash.integration: ok');
