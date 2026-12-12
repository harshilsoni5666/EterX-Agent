const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { observeWorkspaceBrowserLifecycle } = require('../electron/workspace-browser-lifecycle');

const webContents = new EventEmitter();
const window = { webContents };
const suspended = [];
const released = [];
observeWorkspaceBrowserLifecycle(window, {
  suspend: owner => suspended.push(owner),
  release: owner => released.push(owner),
});

webContents.emit('did-start-navigation', {}, 'http://localhost/reload', false, true);
assert.deepEqual(suspended, [window], 'Full-page navigation should hide previews without closing them');
assert.deepEqual(released, [], 'Full-page navigation must preserve preview sessions');

webContents.emit('did-start-navigation', {}, 'http://localhost/#section', true, true);
webContents.emit('did-start-navigation', {}, 'https://example.com/frame', false, false);
assert.equal(suspended.length, 1, 'Same-document and subframe navigation should not suspend previews again');

webContents.emit('render-process-gone');
assert.deepEqual(released, [window], 'A crashed renderer should release its browser views');
webContents.emit('destroyed');
assert.deepEqual(released, [window, window], 'A destroyed renderer should release its browser views');

console.log('Workspace browser lifecycle checks passed.');
