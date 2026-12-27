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

  function stopPointerTracking() {
    clearInterval(pointerTimer);
    pointerTimer = undefined;
    contents.removeListener('before-mouse-event', onMouseMove);
  }

  function stopTracking() {
    clearTimeout(revealTimer);
    stopPointerTracking();
  }

  function trackPointer() {
    if (pointerTimer || targetWindow.isDestroyed() || contents.isDestroyed()) return;
    contents.on('before-mouse-event', onMouseMove);
    // AppKit owns pointer events over native buttons. Stop watching as soon
    // as the pointer leaves the title bar or a native menu takes over.
    pointerTimer = setInterval(() => {
      if (targetWindow.isDestroyed() || contents.isDestroyed()) stopTracking();
      else if (!pointerOnTitlebar()) collapse();
    }, 48);
    pointerTimer.unref?.();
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
    } else if (mode === 'menu') {
      stopPointerTracking();
    } else if (previousMode === 'menu' && mode === 'workspace' && spaceReserved) {
      if (!pointerOnTitlebar()) collapse();
      else trackPointer();
    }
  });

  contents.ipc.on('mac-titlebar-reveal', (event) => {
    if (!fromWorkspace(event) || mode !== 'workspace' || spaceReserved || targetWindow.isFullScreen()) return;

    reserveSpace(true);
    trackPointer();
    // Give the wordmark time to clear the native buttons before showing them.
    revealTimer = setTimeout(() => {
      if (mode === 'menu' || pointerOnTitlebar()) setButtonsVisible(true);
      else collapse();
    }, WINDOW_BUTTON_REVEAL_DELAY);
  });

  function detachWorkspace() {
    mode = 'inactive';
    collapse();
  }

  contents.on('did-start-navigation', (details, url, inPlace, mainFrame) => {
    const navigation = typeof url === 'object' && url ? url : details;
    if ((navigation?.isMainFrame ?? mainFrame) && !(navigation?.isSameDocument ?? inPlace)) detachWorkspace();
  });
  contents.on('render-process-gone', detachWorkspace);
  for (const event of ['blur', 'hide', 'minimize', 'enter-full-screen', 'leave-full-screen']) {
    targetWindow.on(event, collapse);
  }
  targetWindow.on('closed', stopTracking);
}

module.exports = { attachMacTitlebarControls };
