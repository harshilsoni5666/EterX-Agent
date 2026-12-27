import assert from 'node:assert/strict';
import { parsePatchFiles } from '@pierre/diffs';
import { classifyChangedFile, isTestChangedFile, summarizeChangedFiles } from '../src/lib/diff/changed-file-kind.ts';
import { areAllDiffFilesCollapsed, toggleAllDiffFiles, withNewFilesFolded } from '../src/lib/diff/diff-collapse.ts';

async function runTests() {
  // 1. classifyChangedFile & isTestChangedFile (including Windows backslashes)
  assert.equal(classifyChangedFile('src/components/chat/foo.test.tsx'), 'tests');
  assert.equal(classifyChangedFile('src\\__tests__\\bar.ts'), 'tests');
  assert.equal(classifyChangedFile('src/java/FooTest.java'), 'tests');
  assert.equal(classifyChangedFile('src/java/Latest.java'), 'code');
  assert.equal(classifyChangedFile('src/__mocks__/client.ts'), 'mocks');
  assert.equal(classifyChangedFile('src/MockClock.ts'), 'mocks');
  assert.equal(classifyChangedFile('src/Mockup.ts'), 'code');
  assert.equal(classifyChangedFile('package-lock.json'), 'generated');
  assert.equal(classifyChangedFile('docs/guide.md'), 'docs');
  assert.equal(classifyChangedFile('requirements.txt'), 'code');
  assert.equal(isTestChangedFile('src/foo.spec.ts'), true);
  assert.equal(isTestChangedFile('src/foo.ts'), false);

  const summary = summarizeChangedFiles([
    { path: 'src/a.ts', additions: 10, deletions: 2 },
    { path: 'src/a.test.ts', additions: 20, deletions: 1 },
    { path: 'package-lock.json', additions: 100, deletions: 50 },
  ]);
  assert.deepEqual(summary.code, { additions: 10, deletions: 2 });
  assert.deepEqual(summary.tests, { additions: 20, deletions: 1 });
  assert.deepEqual(summary.generated, { additions: 100, deletions: 50 });

  // 2. diffCollapse helpers
  assert.equal(areAllDiffFilesCollapsed(['a', 'b'], new Set(['a', 'b'])), true);
  assert.equal(areAllDiffFilesCollapsed(['a', 'b'], new Set(['a'])), false);
  assert.equal(areAllDiffFilesCollapsed([], new Set()), false);
  const toggled = toggleAllDiffFiles(['a', 'b'], new Set(['a', 'c']));
  assert.deepEqual([...toggled].sort(), ['a', 'b', 'c']);
  const expanded = toggleAllDiffFiles(['a', 'b'], toggled);
  assert.deepEqual([...expanded], ['c']);
  const folded = withNewFilesFolded(new Set(['a']), new Set(['a', 'b']), new Set(['b', 'd']));
  assert.deepEqual([...folded].sort(), ['a', 'd']);

  // 3. Verify @pierre/diffs ESM parsePatchFiles works directly with synthetic unified patches
  const patch = [
    'diff --git a/src/hello.ts b/src/hello.ts',
    '--- a/src/hello.ts',
    '+++ b/src/hello.ts',
    '@@ -1,2 +1,2 @@',
    ' export const x = 1;',
    '-export const y = 2;',
    '+export const y = 3;',
    '',
  ].join('\n');
  const parsed = parsePatchFiles(patch, { cacheKeyPrefix: 'test-key' });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].files.length, 1);
  assert.equal(parsed[0].files[0].hunks[0].additionLines, 1);
  assert.equal(parsed[0].files[0].hunks[0].deletionLines, 1);

  console.log('diff-helpers integration tests passed');
}

void runTests();
