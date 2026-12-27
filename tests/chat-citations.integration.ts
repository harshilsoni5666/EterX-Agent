import assert from 'node:assert/strict';
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  createAssistantTextSelector,
  findAssistantCitationText,
} from '../src/lib/chat-citations/text-selection';
import {
  formatAssistantQuoteBlock,
  parseUserMessageRichSegments,
} from '../src/lib/chat-citations/citation-format';
import {
  isSelectionRectVisible,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from '../src/lib/chat-citations/selection-actions';
import {
  addCitation,
  clearCitations,
  composePromptWithCitations,
  getCitations,
  removeCitation,
  restoreCitations,
  transferCitations,
} from '../src/lib/citations-store';
import { formatReviewCommentBlock } from '../src/lib/diff/review-comment-format';

// Text selector creation and context disambiguation
const sample = 'alpha beta gamma alpha beta delta';
const secondStart = sample.lastIndexOf('alpha beta');
const selector = createAssistantTextSelector(sample, secondStart, secondStart + 'alpha beta'.length);
assert.ok(selector);
assert.equal(selector.text, 'alpha beta');
assert.equal(selector.start, secondStart);
assert.deepEqual(findAssistantCitationText(sample, selector), {
  start: secondStart,
  end: secondStart + 'alpha beta'.length,
});

// Ambiguous match with stale context refuses to jump to wrong occurrence
assert.equal(
  findAssistantCitationText('foo bar foo', { text: 'foo', start: 99, end: 102, prefix: 'missing', suffix: '' }),
  null,
);
// Unique quote still resolves even if offsets drifted
assert.deepEqual(
  findAssistantCitationText('hello unique world', { text: 'unique', start: 0, end: 6, prefix: 'old', suffix: 'old' }),
  { start: 6, end: 12 },
);
// Whitespace-only selection is ignored
assert.equal(createAssistantTextSelector('   \n  ', 0, 4), null);
assert.equal(ASSISTANT_CITATION_MAX_TEXT_LENGTH, 2000);

// Formatting and parsing round-trip (including hostile closing tags and XML chars)
const hostileQuote = {
  sourceId: 'turn-"1"&<x>',
  text: 'Line 1 with </assistant_quote> inside\nLine 2',
  start: 10,
  end: 50,
  prefix: 'before "quote" & <tag>',
  suffix: 'after',
};
const reviewBlock = formatReviewCommentBlock({
  sectionId: 'working',
  sectionTitle: 'Working tree',
  filePath: 'src/app.ts',
  rangeLabel: '+3',
  text: 'Fix this',
  diff: '+const x = 1;',
});
const combined = [
  formatAssistantQuoteBlock(hostileQuote),
  'Middle note',
  reviewBlock,
  'Final question',
].join('\n\n');
const parsed = parseUserMessageRichSegments(combined);
assert.equal(parsed.length, 4);
assert.equal(parsed[0].kind, 'assistant_quote');
if (parsed[0].kind === 'assistant_quote') {
  assert.equal(parsed[0].quote.sourceId, hostileQuote.sourceId);
  assert.equal(parsed[0].quote.text, hostileQuote.text);
  assert.equal(parsed[0].quote.prefix, hostileQuote.prefix);
  assert.equal(parsed[0].quote.suffix, hostileQuote.suffix);
  assert.equal(parsed[0].quote.start, 10);
  assert.equal(parsed[0].quote.end, 50);
}
assert.deepEqual(parsed[1], { kind: 'text', text: 'Middle note' });
assert.equal(parsed[2].kind, 'review_comment');
assert.deepEqual(parsed[3], { kind: 'text', text: 'Final question' });

// Selection toolbar geometry clamping and visibility
assert.equal(
  resolveSelectionToolbarMaxWidth({
    bounds: { left: 10, top: 0, right: 310, bottom: 500 },
    viewport: { width: 800, height: 600 },
  }),
  284,
);
const placedAbove = resolveSelectionToolbarPosition({
  bounds: { left: 0, top: 0, right: 800, bottom: 600 },
  viewport: { width: 800, height: 600 },
  selection: { top: 200, bottom: 220 },
  anchorLeft: 760,
  size: { width: 120, height: 34 },
});
assert.equal(placedAbove.x, 672); // clamped inside viewport right margin
assert.equal(placedAbove.y, 160); // placed above selection
const placedBelow = resolveSelectionToolbarPosition({
  bounds: { left: 0, top: 0, right: 800, bottom: 600 },
  viewport: { width: 800, height: 600 },
  selection: { top: 10, bottom: 30 },
  anchorLeft: 40,
  size: { width: 120, height: 34 },
});
assert.equal(placedBelow.y, 36); // flipped below when top edge has no room
assert.equal(
  isSelectionRectVisible(
    { left: 10, top: 10, right: 50, bottom: 50 },
    [{ left: 60, top: 0, right: 200, bottom: 200 }],
  ),
  false,
);

// Owner-keyed citations store: add, remove, clear, restore (dedupe), transfer, compose
const draftOwner = 'test-cit-draft';
const chatOwner = 'test-cit-chat';
clearCitations(draftOwner);
clearCitations(chatOwner);
const q1 = { id: 'q1', sourceId: 's1', text: 'first quote', start: 0, end: 11, prefix: '', suffix: '' };
const q2 = { id: 'q2', sourceId: 's2', text: 'second quote', start: 5, end: 17, prefix: '', suffix: '' };
addCitation(draftOwner, q1);
addCitation(draftOwner, q2);
assert.equal(getCitations(draftOwner).length, 2);
removeCitation(draftOwner, 'q1');
assert.deepEqual(getCitations(draftOwner).map((c) => c.id), ['q2']);
transferCitations(draftOwner, chatOwner);
assert.deepEqual(getCitations(chatOwner).map((c) => c.id), ['q2']);
const snapshot = clearCitations(chatOwner);
assert.equal(getCitations(chatOwner).length, 0);
addCitation(chatOwner, q1);
restoreCitations(chatOwner, [...snapshot, q1]); // dedupes q1
assert.deepEqual(getCitations(chatOwner).map((c) => c.id), ['q2', 'q1']);
assert.match(composePromptWithCitations('', [q1]), /Please address the quoted passage above\./);
assert.match(composePromptWithCitations('Why?', [q1]), /<assistant_quote[\s\S]*\n\nWhy\?$/);
clearCitations(chatOwner);

console.log('chat-citations.integration: ok');
