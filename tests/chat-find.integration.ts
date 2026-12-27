import assert from 'node:assert/strict';
import {
  countThreadSearchOccurrences,
  findThreadSearchOccurrences,
} from '../src/lib/chat-find/search';
import {
  formatThreadFindCount,
  nextThreadFindAnnouncement,
  stepThreadFindIndex,
} from '../src/lib/chat-find/find-state';

// Basic case-insensitive non-overlapping search
assert.deepEqual(findThreadSearchOccurrences('Foo foo FOO foofoo', 'foo'), [0, 4, 8, 12, 15]);
assert.equal(countThreadSearchOccurrences('aaaa', 'aa'), 2);
assert.deepEqual(findThreadSearchOccurrences('', 'foo'), []);
assert.deepEqual(findThreadSearchOccurrences('foo', ''), []);

// Curly vs straight quote folding keeps source offsets exact
assert.deepEqual(findThreadSearchOccurrences("It’s “great” and it's \"fine\"", "it's"), [0, 17]);
assert.deepEqual(findThreadSearchOccurrences('Say “hello”', '"hello"'), [4]);

// Greek final sigma folds to sigma
assert.deepEqual(findThreadSearchOccurrences('λόγος και λόγοσ', 'λογος'), []);
assert.deepEqual(findThreadSearchOccurrences('λόγος και λόγοσ', 'λόγος'), [0, 10]);

// Turkish İ preserves exact UTF-16 source offset (drops combining dot after lowercasing)
const turkish = 'İstanbul index';
const turkishHits = findThreadSearchOccurrences(turkish, 'istanbul');
assert.deepEqual(turkishHits, [0]);
assert.equal(turkish.slice(turkishHits[0], turkishHits[0] + 'istanbul'.length), 'İstanbul');
const afterTurkish = findThreadSearchOccurrences(turkish, 'index');
assert.deepEqual(afterTurkish, [9]);
assert.equal(turkish.slice(afterTurkish[0], afterTurkish[0] + 'index'.length), 'index');

// Step wrap-around and count formatting
assert.equal(stepThreadFindIndex(0, 0, 1), 0);
assert.equal(stepThreadFindIndex(0, 3, -1), 2);
assert.equal(stepThreadFindIndex(2, 3, 1), 0);
assert.equal(stepThreadFindIndex(1, 3, 1), 2);
assert.equal(formatThreadFindCount(0, 0), '0/0');
assert.equal(formatThreadFindCount(0, 4), '1/4');
assert.equal(formatThreadFindCount(9, 4), '4/4');
assert.equal(formatThreadFindCount(-2, 4), '1/4');

// Live-region announcement deduplication
const pending = nextThreadFindAnnouncement(null, { navigationId: 1, text: 'Searching…', settled: false });
assert.equal(pending.text, '');
const first = nextThreadFindAnnouncement(pending, { navigationId: 1, text: '1/3', settled: true });
assert.equal(first.text, '1/3');
assert.equal(
  nextThreadFindAnnouncement(first, { navigationId: 1, text: '1/4', settled: true }),
  first,
  'background refreshes for the same navigationId must not re-announce',
);
const stepped = nextThreadFindAnnouncement(first, { navigationId: 2, text: '2/4', settled: true });
assert.equal(stepped.text, '2/4');

console.log('chat-find.integration: ok');
