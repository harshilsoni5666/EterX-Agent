import assert from 'node:assert/strict';
import { formatDiffExcerpt, type DiffExcerptLine } from '../src/lib/diff/diff-excerpt';
import {
  escapeReviewCommentAttribute,
  formatReviewCommentBlock,
  formatReviewCommentContext,
  formatReviewCommentFence,
  formatReviewSelectedRangeLabel,
  parseUserMessageReviewComments,
} from '../src/lib/diff/review-comment-format';
import {
  addReviewComment,
  clearReviewComments,
  composePromptWithReviewComments,
  getReviewComments,
  removeReviewComment,
  restoreReviewComments,
  transferReviewComments,
} from '../src/lib/review-comments-store';

function runTests() {
  // 1. Disjoint hunks produce separate @@ headers with accurate counts
  const disjointLines: DiffExcerptLine[] = [
    { change: 'context', oldLineNumber: 10, newLineNumber: 10, oldPosition: 10, newPosition: 10, content: 'const a = 1;' },
    { change: 'delete', oldLineNumber: 11, newLineNumber: null, oldPosition: 11, newPosition: 11, content: 'const b = 2;' },
    { change: 'add', oldLineNumber: null, newLineNumber: 11, oldPosition: 12, newPosition: 11, content: 'const b = 3;' },
    { change: 'add', oldLineNumber: null, newLineNumber: 40, oldPosition: 40, newPosition: 40, content: 'export default b;' },
  ];
  const excerpt = formatDiffExcerpt(disjointLines);
  assert.equal(
    excerpt,
    [
      '@@ -10,2 +10,2 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      '@@ -39,0 +40,1 @@',
      '+export default b;',
    ].join('\n'),
  );

  // 2. Range labels
  assert.equal(
    formatReviewSelectedRangeLabel({
      sectionId: 'working',
      sectionTitle: 'Working tree',
      filePath: 'src/a.ts',
      lines: disjointLines,
      startIndex: 2,
      endIndex: 2,
    }),
    '+11',
  );
  assert.equal(
    formatReviewSelectedRangeLabel({
      sectionId: 'working',
      sectionTitle: 'Working tree',
      filePath: 'src/a.ts',
      lines: disjointLines,
      startIndex: 0,
      endIndex: 2,
    }),
    '10 to 11',
  );

  // 3. Backtick-run escaping inside fences and XML attribute escaping
  const innerFence = 'const sample = "```md\\nhi\\n```";';
  const fenced = formatReviewCommentFence('diff', `+${innerFence}`);
  assert.ok(fenced.startsWith('````diff\n'), `Expected 4-backtick fence, got: ${fenced}`);
  assert.ok(fenced.endsWith('\n````'));
  assert.equal(escapeReviewCommentAttribute('a&b"c<d>e'), 'a&amp;b&quot;c&lt;d&gt;e');

  // 4. Round-trip serialize + parse user message review comments
  const block = formatReviewCommentContext(
    {
      sectionId: 'working',
      sectionTitle: 'Working tree',
      filePath: 'src/components/a&b.ts',
      lines: disjointLines,
      startIndex: 1,
      endIndex: 2,
    },
    'Prefer strict equality here.\nAnd handle null.',
  );
  const fullPrompt = `Please address this:\n\n${block}\n\nThanks!`;
  const parsed = parseUserMessageReviewComments(fullPrompt);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], { kind: 'text', text: 'Please address this:' });
  assert.equal(parsed[1].kind, 'review_comment');
  if (parsed[1].kind === 'review_comment') {
    assert.equal(parsed[1].comment.filePath, 'src/components/a&b.ts');
    assert.equal(parsed[1].comment.rangeLabel, '11');
    assert.equal(parsed[1].comment.text, 'Prefer strict equality here.\nAnd handle null.');
    assert.ok(parsed[1].comment.diff.includes('-const b = 2;'));
  }
  assert.deepEqual(parsed[2], { kind: 'text', text: 'Thanks!' });

  // 5. Round-trip with nested triple backticks inside diff
  const nestedBlock = formatReviewCommentBlock({
    sectionId: 'chat',
    sectionTitle: 'Chat changes',
    filePath: 'README.md',
    rangeLabel: '+4',
    text: 'Check markdown fence',
    diff: `+${innerFence}`,
  });
  const nestedParsed = parseUserMessageReviewComments(nestedBlock);
  assert.equal(nestedParsed.length, 1);
  assert.equal(nestedParsed[0].kind, 'review_comment');
  if (nestedParsed[0].kind === 'review_comment') {
    assert.equal(nestedParsed[0].comment.text, 'Check markdown fence');
    assert.equal(nestedParsed[0].comment.diff, `+${innerFence}`);
  }

  // 6. Store lifecycle: add, remove, clear, restore, compose, transferOwner
  const draftOwner = 'terminal-draft-test-rc-1';
  const realChatId = 'chat-test-rc-1';
  addReviewComment(draftOwner, {
    id: 'c1',
    sectionId: 'working',
    sectionTitle: 'Working tree',
    filePath: 'src/foo.ts',
    startIndex: 0,
    endIndex: 0,
    rangeLabel: '+3',
    text: 'Rename variable',
    diff: '@@ -2,0 +3,1 @@\n+const x = 1;',
  });
  addReviewComment(draftOwner, {
    id: 'c2',
    sectionId: 'working',
    sectionTitle: 'Working tree',
    filePath: 'src/bar.ts',
    startIndex: 0,
    endIndex: 0,
    rangeLabel: '+8',
    text: 'Add null guard',
    diff: '@@ -7,0 +8,1 @@\n+if (!y) return;',
  });
  assert.equal(getReviewComments(draftOwner).length, 2);
  removeReviewComment(draftOwner, 'c1');
  assert.equal(getReviewComments(draftOwner).length, 1);

  const composed = composePromptWithReviewComments('Fix this', getReviewComments(draftOwner));
  assert.ok(composed.startsWith('Fix this\n\n<review_comment '));
  assert.ok(composed.includes('Add null guard'));

  const snapshot = clearReviewComments(draftOwner);
  assert.equal(snapshot.length, 1);
  assert.equal(getReviewComments(draftOwner).length, 0);

  restoreReviewComments(draftOwner, snapshot);
  assert.equal(getReviewComments(draftOwner).length, 1);

  transferReviewComments(draftOwner, realChatId);
  assert.equal(getReviewComments(realChatId).length, 1);
  assert.equal(getReviewComments(draftOwner).length, 1); // alias resolves to target
  clearReviewComments(realChatId);
  assert.equal(getReviewComments(realChatId).length, 0);

  console.log('review-comments integration tests passed');
}

runTests();
