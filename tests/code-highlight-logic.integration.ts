import assert from 'node:assert/strict';
import { LRUCache } from '../src/lib/lru-cache';
import {
  createHighlightCacheKey,
  estimateHighlightedTokensSize,
  extractFenceTitle,
  highlighterLanguageOf,
  workspaceLanguage,
} from '../src/lib/code-highlight/code-block-logic';

// LRU entry eviction and promotion on read
const entryCache = new LRUCache<string>(2, 1024);
entryCache.set('a', 'alpha', 10);
entryCache.set('b', 'beta', 10);
assert.equal(entryCache.get('a'), 'alpha'); // promotes 'a'
entryCache.set('c', 'gamma', 10); // evicts 'b'
assert.equal(entryCache.get('b'), null);
assert.equal(entryCache.get('a'), 'alpha');
assert.equal(entryCache.get('c'), 'gamma');

// LRU byte budget eviction and oversize rejection
const byteCache = new LRUCache<string>(10, 100);
byteCache.set('one', '1', 60);
byteCache.set('two', '2', 60); // evicts 'one'
assert.equal(byteCache.get('one'), null);
assert.equal(byteCache.get('two'), '2');
byteCache.set('huge', 'x', 150); // ignored because larger than budget
assert.equal(byteCache.size, 1);
assert.equal(byteCache.get('two'), '2');
byteCache.clear();
assert.equal(byteCache.size, 0);

// Language aliases and workspace resolution
assert.equal(highlighterLanguageOf('ts'), 'typescript');
assert.equal(highlighterLanguageOf('PY'), 'python');
assert.equal(highlighterLanguageOf(''), 'text');
assert.equal(highlighterLanguageOf('txt'), 'text');
assert.equal(highlighterLanguageOf('sh'), 'bash');
assert.equal(workspaceLanguage('src/app/page.tsx'), 'tsx');
assert.equal(workspaceLanguage('scripts/run.mjs'), 'javascript');
assert.equal(workspaceLanguage('.gitignore'), 'ini');
assert.equal(workspaceLanguage('Makefile', 'make'), 'make');

// Fence title extraction
assert.equal(extractFenceTitle('title="src/index.ts"'), 'src/index.ts');
assert.equal(extractFenceTitle("file='app.py'"), 'app.py');
assert.equal(extractFenceTitle('filename=demo.rs'), 'demo.rs');
assert.equal(extractFenceTitle('src/utils/helper.ts'), 'src/utils/helper.ts');
assert.equal(extractFenceTitle(''), null);
assert.equal(extractFenceTitle(undefined), null);

// Cache key collision safety across colons in language names
assert.notEqual(
  createHighlightCacheKey('const x = 1;', 'a:b', 'pierre-dark'),
  createHighlightCacheKey('const x = 1;', 'a', 'b:pierre-dark'),
);
assert.notEqual(
  createHighlightCacheKey('const x = 1;', 'typescript', 'pierre-dark'),
  createHighlightCacheKey('const x = 1;', 'typescript', 'pierre-light'),
);
assert.ok(estimateHighlightedTokensSize([[{ text: 'const', color: '#fff' }]], 'k') > 0);

console.log('code-highlight-logic.integration: ok');
