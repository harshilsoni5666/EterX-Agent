'use strict';

function observeWorkspaceBrowserLifecycle(window, { suspend, release }) {
  const contents = window.webContents;
  contents.once('destroyed', () => release(window));
  contents.on('render-process-gone', () => release(window));
  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) suspend(window);
  });
}

module.exports = { observeWorkspaceBrowserLifecycle };
