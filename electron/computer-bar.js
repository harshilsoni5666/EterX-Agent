'use strict';

const path = require('path');
const { BrowserWindow, globalShortcut, screen } = require('electron');

const DEFAULT_WIDTH = 348;
const MAX_WIDTH = 540;
const MIN_WIDTH = 132;
const DEFAULT_HEIGHT = 78;
const MIN_HEIGHT = 60;
const MAX_HEIGHT = 640;

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function createComputerBar({
  getAppTarget,
  getMainWindow,
  isDev = false,
  registerProtectedWindow,
  unregisterProtectedWindow,
  onAgentClose = () => {},
  onVisibilityChange = () => {},
}) {
  let barWindow = null;
  let readyPromise = null;
  // Keep the same visual center through changes of task title, transcript and picker.
  // Only a drag changes this anchor. Expanding against a display edge is temporary.
  let anchor = null;
  let running = false;
  let agent = null;
  let temporary = false;
  let pauseRegistered = false;
  const pauseKey = 'CommandOrControl+Shift+Space';
  function releasePauseKey() {
    if (!pauseRegistered) return;
    try { globalShortcut.unregister(pauseKey); } catch { /* App is quitting. */ }
    pauseRegistered = false;
  }
  let displayListenerAttached = false;

  function ensureOnScreen() {
    if (!barWindow || barWindow.isDestroyed()) return;
    const bounds = barWindow.getBounds();
    resize(bounds);
  }

  function setDisplayListeners(attach) {
    if (attach === displayListenerAttached) return;
    displayListenerAttached = attach;
    const events = ['display-removed', 'display-metrics-changed'];
    for (const event of events) {
      if (attach) screen.on(event, ensureOnScreen);
      else screen.removeListener(event, ensureOnScreen);
    }
  }

  function applyBounds(win, bounds) {
    if (!win || win.isDestroyed()) return;
    // Some Linux GTK/X11 builds ignore setBounds height changes while resizable is false.
    if (process.platform === 'linux') {
      try { win.setResizable(true); } catch { /* Best effort. */ }
      try { win.setBounds(bounds, false); }
      finally {
        try { win.setResizable(false); } catch { /* Best effort. */ }
      }
      return;
    }
    win.setBounds(bounds, false);
  }

  function computeInitialBounds() {
    const display = screen.getPrimaryDisplay();
    const workArea = display.workArea;
    const width = Math.max(MIN_WIDTH, Math.min(DEFAULT_WIDTH, workArea.width - 32));
    const height = Math.min(DEFAULT_HEIGHT, Math.max(MIN_HEIGHT, workArea.height - 32));
    if (anchor) {
      const area = screen.getDisplayNearestPoint(anchor).workArea;
      return {
        x: clamp(Math.round(anchor.x - width / 2), area.x, area.x + area.width - width),
        y: clamp(anchor.y, area.y, area.y + area.height - height),
        width, height,
      };
    }
    return {
      x: Math.round(workArea.x + (workArea.width - width) / 2),
      y: Math.round(workArea.y + 22),
      width,
      height,
    };
  }

  function applyContentProtection(win) {
    if (!win || win.isDestroyed()) return;
    if (process.platform !== 'linux') {
      win.setContentProtection(true);
      return;
    }
    try {
      win.setContentProtection(true);
    } catch {
      // Some Linux compositors ignore content protection; pointer bounds guards still apply.
    }
  }

  function applyAlwaysOnTop(win) {
    if (!win || win.isDestroyed()) return;
    try {
      win.setAlwaysOnTop(true, 'screen-saver', process.platform === 'darwin' ? 2 : 1);
      if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      } else if (process.platform === 'linux') {
        win.setVisibleOnAllWorkspaces(true);
      }
    } catch {
      // Best-effort stacking on window managers with limited always-on-top APIs.
    }
  }

  function isOpen() {
    return Boolean(barWindow && !barWindow.isDestroyed() && barWindow.isVisible());
  }

  function isBarWindow(win) {
    return Boolean(win && barWindow && !barWindow.isDestroyed() && win === barWindow);
  }

  function raiseIfVisible() {
    if (!isOpen()) return;
    try {
      applyAlwaysOnTop(barWindow);
      barWindow.moveTop();
    } catch { /* Window may be closing. */ }
  }

  function setRunning(nextRunning, focus = false) {
    if (agent) return;
    if (running && nextRunning) return;
    running = Boolean(nextRunning);
    if (!running) releasePauseKey();
    if (!barWindow || barWindow.isDestroyed()) return;
    if (running && !pauseRegistered) {
      try {
        pauseRegistered = globalShortcut.register(pauseKey, () => {
          if (running && isOpen()) barWindow.webContents.send('computer-bar-pause');
        });
      } catch { /* The bar still offers Pause when a system shortcut is occupied. */ }
      barWindow.webContents.send('computer-bar-shortcut', pauseRegistered
        ? (process.platform === 'darwin' ? '⌘ Shift Space' : 'Ctrl Shift Space') : '');
    }
    try {
      if (running) {
        barWindow.blur();
        barWindow.setFocusable(false);
      } else {
        barWindow.setFocusable(true);
        if (focus && isOpen()) barWindow.focus();
      }
    } catch {
      // Some Linux WMs do not support toggling focusable dynamically;
      // computer-task.js still enforces pointer bounds and keyboard focus checks.
    }
  }

  function move(pos) {
    if (!barWindow || barWindow.isDestroyed() || !pos) return;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
    try {
      const bounds = barWindow.getBounds();
      const requestedX = Math.round(pos.x);
      const requestedY = Math.round(pos.y);
      const targetDisplay = screen.getDisplayNearestPoint({
        x: requestedX + Math.round(bounds.width / 2),
        y: requestedY + Math.round(bounds.height / 2),
      });
      const area = targetDisplay.workArea;
      const safeX = clamp(requestedX, area.x, area.x + area.width - bounds.width);
      const safeY = clamp(requestedY, area.y, area.y + area.height - bounds.height);
      // Use setBounds instead of setPosition so mixed-DPI monitors preserve logical size.
      applyBounds(barWindow, { x: safeX, y: safeY, width: bounds.width, height: bounds.height });
      anchor = { x: safeX + Math.round(bounds.width / 2), y: safeY };
    } catch { /* Ignore transient display changes. */ }
  }

  function resize(options) {
    if (!barWindow || barWindow.isDestroyed() || !options) return;
    const requestedHeight = Number(options.height);
    const requestedWidth = Number(options.width ?? DEFAULT_WIDTH);
    if (!Number.isFinite(requestedHeight) || !Number.isFinite(requestedWidth)) return;
    try {
      const bounds = barWindow.getBounds();
      anchor ??= { x: bounds.x + Math.round(bounds.width / 2), y: bounds.y };
      const area = screen.getDisplayNearestPoint(anchor).workArea;
      const nextWidth = clamp(Math.ceil(requestedWidth / 2) * 2, MIN_WIDTH, Math.min(MAX_WIDTH, area.width - 12));
      const maxH = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, area.height - 24));
      const nextHeight = clamp(Math.ceil(requestedHeight), MIN_HEIGHT, maxH);
      const safeX = clamp(Math.round(anchor.x - nextWidth / 2), area.x, area.x + area.width - nextWidth);
      const safeY = clamp(anchor.y, area.y, area.y + area.height - nextHeight);
      if (bounds.x !== safeX || bounds.y !== safeY || bounds.width !== nextWidth || bounds.height !== nextHeight) {
        applyBounds(barWindow, { x: safeX, y: safeY, width: nextWidth, height: nextHeight });
      }
    } catch { /* Ignore transient resize races. */ }
  }

  function sendToBar(channel, payload) {
    if (!barWindow || barWindow.isDestroyed()) return;
    try {
      barWindow.webContents.send(channel, payload);
    } catch { /* Ignore if renderer is gone. */ }
  }

  function syncAgent() {
    sendToBar('computer-bar-agent', agent);
  }

  // Agent activity borrows the existing bar. If the user had no bar,
  // create a non-activating one just for the lifetime of the desktop lease.
  function setAgentActivity(next) {
    agent = next;
    if (!agent && temporary) {
      temporary = false;
      if (barWindow && !barWindow.isDestroyed()) barWindow.destroy();
      return;
    }
    if (!barWindow || barWindow.isDestroyed()) {
      if (agent) {
        temporary = true;
        void open().catch(() => {
          // The independent perimeter and global Escape key remain available.
          if (!barWindow) temporary = false;
        });
      }
      return;
    }
    if (agent) {
      running = false;
      releasePauseKey();
    }
    try {
      if (agent) barWindow.blur();
      barWindow.setFocusable(!agent);
    } catch { /* The window manager may not support changing focusability. */ }
    syncAgent();
  }

  async function open() {
    if (barWindow && !barWindow.isDestroyed()) {
      if (readyPromise) await readyPromise;
      if (!barWindow || barWindow.isDestroyed()) {
        throw new Error('Floating Computer Use bar closed while opening.');
      }
      applyContentProtection(barWindow);
      applyAlwaysOnTop(barWindow);
      if (running || agent) barWindow.showInactive();
      else {
        barWindow.show();
        barWindow.focus();
      }
      barWindow.moveTop();
      onVisibilityChange(true);
      sendToBar('computer-bar-visibility', true);
      return { open: true };
    }

    const initial = computeInitialBounds();
    const win = new BrowserWindow({
      ...initial,
      frame: false,
      transparent: true,
      focusable: !agent,
      backgroundColor: '#00000000',
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      roundedCorners: false,
      show: false,
      title: 'EterX Computer Use',
      ...(process.platform === 'win32' ? { thickFrame: false, backgroundMaterial: 'none' } : {}),
      // Non-activating panel lets the bar stay visible above macOS fullscreen Spaces.
      ...(process.platform === 'darwin' ? { type: 'panel', hiddenInMissionControl: true } : {}),
      webPreferences: {
        devTools: Boolean(isDev),
        nodeIntegration: false,
        contextIsolation: true,
        backgroundThrottling: false,
        preload: path.join(__dirname, 'preload.js'),
      },
    });

    barWindow = win;
    setDisplayListeners(true);
    registerProtectedWindow?.(win);
    applyContentProtection(win);
    applyAlwaysOnTop(win);
    win.setMenu(null);
    win.webContents.setZoomFactor(1);
    win.setIgnoreMouseEvents(false);

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      try {
        const target = new URL(url);
        if (target.origin !== new URL(getAppTarget()).origin || target.pathname.replace(/\/$/, '') !== '/computer-bar') event.preventDefault();
      } catch {
        event.preventDefault();
      }
    });

    let presented = false;
    win.on('show', () => {
      presented = true;
      onVisibilityChange(true);
    });
    win.on('hide', () => {
      if (running && !win.isDestroyed()) win.webContents.send('computer-bar-pause');
      onVisibilityChange(false);
    });
    win.webContents.on('render-process-gone', () => {
      if (!win.isDestroyed()) win.destroy();
    });
    win.on('closed', () => {
      unregisterProtectedWindow?.(win);
      if (barWindow === win) {
        const stoppedAgent = agent;
        temporary = false;
        releasePauseKey();
        setDisplayListeners(false);
        barWindow = null;
        readyPromise = null;
        running = false;
        if (presented && stoppedAgent) onAgentClose(stoppedAgent.id);
        onVisibilityChange(false);
      }
    });

    const load = win.loadURL(`${getAppTarget()}/computer-bar`);
    readyPromise = load;
    try {
      await load;
      if (barWindow !== win || win.isDestroyed()) {
        throw new Error('Floating Computer Use bar closed before loading.');
      }
      applyContentProtection(win);
      applyAlwaysOnTop(win);
      if (agent) win.showInactive();
      else {
        win.show();
        win.focus();
      }
      win.moveTop();
      syncAgent();
      onVisibilityChange(true);
      return { open: true };
    } catch (error) {
      unregisterProtectedWindow?.(win);
      if (!win.isDestroyed()) win.destroy();
      if (barWindow === win) {
        setDisplayListeners(false);
        barWindow = null;
      }
      if (!barWindow) onVisibilityChange(false);
      throw error;
    } finally {
      if (readyPromise === load) readyPromise = null;
    }
  }

  function close() {
    if (!barWindow || barWindow.isDestroyed()) {
      onVisibilityChange(false);
      return { open: false };
    }
    try {
      barWindow.close();
    } catch {
      try { barWindow.destroy(); } catch { /* Ignore. */ }
    }
    return { open: false };
  }

  function focusMain(tab) {
    const main = getMainWindow?.();
    if (!main || main.isDestroyed()) return false;
    try {
      if (main.isMinimized()) main.restore();
      main.show();
      main.focus();
      if (typeof tab === 'string' && /^[a-z0-9-]{1,40}$/i.test(tab)) {
        main.webContents.send('computer-bar-open-settings', tab);
      }
      return true;
    } catch {
      return false;
    }
  }

  function dispose() {
    agent = null;
    temporary = false;
    releasePauseKey();
    running = false;
    setDisplayListeners(false);
    if (!barWindow) return;
    const win = barWindow;
    barWindow = null;
    readyPromise = null;
    unregisterProtectedWindow?.(win);
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch { /* Ignore shutdown errors. */ }
    onVisibilityChange(false);
  }

  return {
    open,
    close,
    move,
    resize,
    setRunning,
    setAgentActivity,
    syncAgent,
    focusMain,
    raiseIfVisible,
    isOpen,
    isBarWindow,
    dispose,
  };
}

module.exports = { createComputerBar };
