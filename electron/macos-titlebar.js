const { screen } = require('electron');

// Matches --eterx-shell-topbar-height for macOS.
const MAC_TITLEBAR_HEIGHT = 38;
const WINDOW_BUTTON_REVEAL_DELAY = 170;

function attachMacTitlebarControls(targetWindow, isTrustedAppUrl) {
  if (process.platform !== 'darwin') return;

  const contents = targetWindow.webContents;
  let mode = 'inactive';
  let spaceReserved = true;
  let buttonsVisible = true;
  let revealTimer;
  let pointerTimer;

  function setButtonsVisible(visible) {
    if (buttonsVisible === visible) return;
    targetWindow.setWindowButtonVisibility(visible);
    buttonsVisible = visible;
  }

  function reserveSpace(reserved) {
    if (spaceReserved === reserved) return;
    spaceReserved = reserved;
    if (mode !== 'inactive' && !contents.isDestroyed()) contents.send('mac-titlebar-space-changed', reserved);
  }

  function stopTracking() {
    clearTimeout(revealTimer);
    clearInterval(pointerTimer);
    contents.removeListener('before-mouse-event', onMouseMove);
  }

  function collapse() {
    stopTracking();
    if (targetWindow.isDestroyed()) return;
    setButtonsVisible(mode === 'inactive' || targetWindow.isFullScreen());
    reserveSpace(mode === 'inactive');
  }

  function onMouseMove(_event, mouse) {
    if (mode === 'workspace' && mouse.type === 'mouseMove' && mouse.y >= MAC_TITLEBAR_HEIGHT * contents.getZoomFactor()) {
      collapse();
    }
  }

  function pointerInWindow() {
    const pointer = screen.getCursorScreenPoint();
    const bounds = targetWindow.getBounds();
    const x = pointer.x - bounds.x;
    const y = pointer.y - bounds.y;
    return x >= 0 && x < bounds.width && y >= 0 && y < bounds.height ? { x, y } : null;
  }

  function pointerOnTitlebar() {
    const pointer = pointerInWindow();
    return pointer !== null && pointer.y < MAC_TITLEBAR_HEIGHT * contents.getZoomFactor();
  }

  function fromWorkspace(event) {
    const frame = event.senderFrame;
    return frame === contents.mainFrame && isTrustedAppUrl(frame?.url);
  }

  contents.ipc.on('mac-titlebar-mode', (event, nextMode) => {
    if (!fromWorkspace(event) || !['inactive', 'workspace', 'menu'].includes(nextMode)) return;
    const previousMode = mode;
    mode = nextMode;
    if (mode === 'inactive' || previousMode === 'inactive') {
      collapse();
    } else if (previousMode === 'menu' && mode === 'workspace' && spaceReserved) {
      if (!pointerOnTitlebar()) collapse();
    }
  });

  contents.ipc.on('mac-titlebar-reveal', (event) => {
    if (!fromWorkspace(event) || mode !== 'workspace' || spaceReserved || targetWindow.isFullScreen()) return;

    reserveSpace(true);
    contents.on('before-mouse-event', onMouseMove);
    // Give the wordmark time to clear the native buttons before showing them.
    revealTimer = setTimeout(() => {
      if (mode === 'menu' || pointerOnTitlebar()) setButtonsVisible(true);
      else collapse();
    }, WINDOW_BUTTON_REVEAL_DELAY);
    // AppKit owns the pointer over its buttons and their native menus. Use the
    // window bounds to detect an exit when WebContents receives no mouse events.
    pointerTimer = setInterval(() => {
      if (mode === 'workspace' && !pointerInWindow()) collapse();
    }, 48);
  });

  function detachWorkspace() {
    mode = 'inactive';
    collapse();
  }

  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) detachWorkspace();
  });
  contents.on('render-process-gone', detachWorkspace);
  for (const event of ['blur', 'hide', 'minimize', 'enter-full-screen', 'leave-full-screen']) {
    targetWindow.on(event, collapse);
  }
  targetWindow.on('closed', stopTracking);
}

module.exports = { attachMacTitlebarControls };
