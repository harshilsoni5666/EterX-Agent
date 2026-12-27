'use strict';

const path = require('path');
const { BrowserWindow, screen } = require('electron');

const DEFAULT_WIDTH = 520;
const MIN_WIDTH = 340;
const DEFAULT_HEIGHT = 80;
const MIN_HEIGHT = 72;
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
  onVisibilityChange = () => {},
}) {
  let barWindow = null;
  let readyPromise = null;
  let lastPosition = null;
  let running = false;
  let displayListenerAttached = false;

  function ensureOnScreen() {
    if (!barWindow || barWindow.isDestroyed()) return;
    try {
      const bounds = barWindow.getBounds();
      const targetDisplay = screen.getDisplayMatching(bounds);
      const area = targetDisplay.workArea;
      const nextWidth = Math.max(MIN_WIDTH, Math.min(DEFAULT_WIDTH, area.width - 32));
      const maxH = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, area.height - 24));
      const nextHeight = clamp(bounds.height, MIN_HEIGHT, maxH);
      const safeX = clamp(bounds.x, area.x, area.x + area.width - nextWidth);
      const safeY = clamp(bounds.y, area.y, area.y + area.height - nextHeight);
      if (bounds.x !== safeX || bounds.y !== safeY || bounds.width !== nextWidth || bounds.height !== nextHeight) {
        applyBounds(barWindow, { x: safeX, y: safeY, width: nextWidth, height: nextHeight });
        lastPosition = { x: safeX, y: safeY };
      }
    } catch { /* Ignore transient display changes. */ }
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
    if (lastPosition && Number.isFinite(lastPosition.x) && Number.isFinite(lastPosition.y)) {
      const targetDisplay = screen.getDisplayNearestPoint({
        x: Math.round(lastPosition.x + width / 2),
        y: Math.round(lastPosition.y + height / 2),
      });
      const area = targetDisplay.workArea;
      return {
        x: clamp(Math.round(lastPosition.x), area.x, area.x + area.width - width),
        y: clamp(Math.round(lastPosition.y), area.y, area.y + area.height - height),
        width,
        height,
      };
    }
    return {
      x: Math.round(workArea.x + (workArea.width - width) / 2),
      y: Math.round(workArea.y + 12),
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

  function setRunning(nextRunning) {
    running = Boolean(nextRunning);
    if (!barWindow || barWindow.isDestroyed()) return;
    try {
      if (running) {
        barWindow.blur();
        barWindow.setFocusable(false);
      } else {
        barWindow.setFocusable(true);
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
      lastPosition = { x: safeX, y: safeY };
    } catch { /* Ignore transient display changes. */ }
  }

  function resize(options) {
    if (!barWindow || barWindow.isDestroyed() || !options) return;
    const requestedHeight = Number(options.height);
    if (!Number.isFinite(requestedHeight)) return;
    try {
      const bounds = barWindow.getBounds();
      const display = screen.getDisplayMatching(bounds);
      const area = display.workArea;
      const nextWidth = Math.max(MIN_WIDTH, Math.min(DEFAULT_WIDTH, area.width - 32));
      const maxH = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, area.height - 24));
      const nextHeight = clamp(Math.ceil(requestedHeight), MIN_HEIGHT, maxH);
      const safeX = clamp(bounds.x, area.x, area.x + area.width - nextWidth);
      const safeY = clamp(bounds.y, area.y, area.y + area.height - nextHeight);
      if (bounds.x !== safeX || bounds.y !== safeY || bounds.width !== nextWidth || bounds.height !== nextHeight) {
        applyBounds(barWindow, { x: safeX, y: safeY, width: nextWidth, height: nextHeight });
        lastPosition = { x: safeX, y: safeY };
      }
    } catch { /* Ignore transient resize races. */ }
  }

  function sendToBar(channel, payload) {
    if (!barWindow || barWindow.isDestroyed()) return;
    try {
      barWindow.webContents.send(channel, payload);
    } catch { /* Ignore if renderer is gone. */ }
  }

  async function open() {
    if (barWindow && !barWindow.isDestroyed()) {
      if (readyPromise) await readyPromise;
      if (!barWindow || barWindow.isDestroyed()) {
        throw new Error('Floating Computer Use bar closed while opening.');
      }
      applyContentProtection(barWindow);
      applyAlwaysOnTop(barWindow);
      if (running) barWindow.showInactive();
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
    win.setIgnoreMouseEvents(false);

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      try {
        if (new URL(url).origin !== new URL(getAppTarget()).origin) event.preventDefault();
      } catch {
        event.preventDefault();
      }
    });

    win.on('show', () => onVisibilityChange(true));
    win.on('hide', () => onVisibilityChange(false));
    win.on('closed', () => {
      unregisterProtectedWindow?.(win);
      if (barWindow === win) {
        setDisplayListeners(false);
        barWindow = null;
        readyPromise = null;
        running = false;
      }
      onVisibilityChange(false);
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
      win.show();
      win.focus();
      win.moveTop();
      onVisibilityChange(true);
      return { open: true };
    } catch (error) {
      unregisterProtectedWindow?.(win);
      if (!win.isDestroyed()) win.destroy();
      if (barWindow === win) {
        setDisplayListeners(false);
        barWindow = null;
      }
      onVisibilityChange(false);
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
    focusMain,
    raiseIfVisible,
    isOpen,
    isBarWindow,
    dispose,
  };
}

module.exports = { createComputerBar };
