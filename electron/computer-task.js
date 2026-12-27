'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { BrowserWindow, desktopCapturer, dialog, screen, shell, systemPreferences } = require('electron');

function loadDriver() {
  const resolved = require.resolve('./computer-input');
  try {
    return require(resolved);
  } catch (error) {
    // Do not cache a missing Linux utility failure; allow installing it without restarting.
    delete require.cache[resolved];
    throw error;
  }
}

function status() {
  const mac = process.platform === 'darwin';
  const linux = process.platform === 'linux';
  const supported = mac || process.platform === 'win32' || linux;
  const accessibility = !mac || systemPreferences.isTrustedAccessibilityClient(false);
  const recording = !mac || systemPreferences.getMediaAccessStatus('screen') === 'granted';
  if (!supported) return { ready: false, message: 'EterX built-in control requires Windows, macOS or Linux. Screenshot tools remain available.' };
  let driver;
  try { driver = loadDriver(); }
  catch (error) {
    return {
      ready: false,
      accessibility,
      recording,
      message: linux && error?.message ? error.message : 'EterX could not load native input. Repair or update the desktop app.',
    };
  }
  const ready = accessibility && recording;
  return {
    ready,
    accessibility,
    recording,
    backend: driver.backend,
    message: ready
      ? (linux ? `Ready on the primary display (${driver.backend})` : 'Ready on the primary display')
      : 'Allow EterX in macOS Accessibility and Screen Recording, then reopen EterX.',
  };
}

async function permissions(panel) {
  if (process.platform !== 'darwin') return;
  if (panel === 'accessibility') systemPreferences.isTrustedAccessibilityClient(true);
  if (panel === 'screen' && systemPreferences.getMediaAccessStatus('screen') === 'not-determined') {
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => {});
  }
  await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_' +
    (panel === 'screen' ? 'ScreenCapture' : 'Accessibility'));
}

const signature = display => JSON.stringify([display.id, display.bounds, display.scaleFactor, display.rotation]);

function userStopped(message) {
  return Object.assign(new Error(message), { code: 'ETERX_USER_STOPPED' });
}

const protectedWindows = new Set();

function registerProtectedWindow(win) {
  if (win) protectedWindows.add(win);
}

function unregisterProtectedWindow(win) {
  if (win) protectedWindows.delete(win);
}

function isProtectedWindow(win) {
  return Boolean(win && protectedWindows.has(win));
}

function getProtectedRects(margin = 4) {
  const rects = [];
  for (const win of protectedWindows) {
    if (!win || win.isDestroyed()) {
      protectedWindows.delete(win);
      continue;
    }
    if (typeof win.isVisible === 'function' && !win.isVisible()) continue;
    const b = win.getBounds();
    if (!b || b.width <= 0 || b.height <= 0) continue;
    rects.push({
      left: b.x - margin,
      top: b.y - margin,
      right: b.x + b.width + margin,
      bottom: b.y + b.height + margin,
    });
  }
  return rects;
}

function isPointInRect(pt, rect) {
  return Boolean(pt && rect && pt.x >= rect.left && pt.x <= rect.right && pt.y >= rect.top && pt.y <= rect.bottom);
}

function isPointInProtectedRects(pt, rects) {
  return Boolean(pt && rects.some(rect => isPointInRect(pt, rect)));
}

function assertPointOutsideProtected(dipPoint, rects) {
  if (isPointInProtectedRects(dipPoint, rects)) {
    throw Error('Blocked: that spot is inside EterX floating controls, which cannot be controlled.');
  }
}

// Exact Liang-Barsky segment vs axis-aligned rectangle intersection so long
// vertical/diagonal drags can never step over a compact floating bar.
function segmentHitsRect(startDip, endDip, rect) {
  let t0 = 0;
  let t1 = 1;
  const dx = endDip.x - startDip.x;
  const dy = endDip.y - startDip.y;
  const checks = [
    [-dx, startDip.x - rect.left],
    [dx, rect.right - startDip.x],
    [-dy, startDip.y - rect.top],
    [dy, rect.bottom - startDip.y],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
  }
  return t0 <= t1;
}

function segmentHitsProtectedRects(startDip, endDip, rects) {
  return Boolean(rects.length && rects.some(rect => segmentHitsRect(startDip, endDip, rect)));
}

// Models see normalized points on one specific display. Quartz expects points,
// SetCursorPos/xdotool take physical pixels, and dotool takes 0..1 coordinates.
function dipPoint(display, x, y) {
  if (![x, y].every(v => Number.isFinite(v) && v >= 0 && v <= 1000)) throw Error('Point outside the primary screen.');
  const { x: left, y: top, width, height } = display.bounds;
  return { x: left + Math.round(x * (width - 1) / 1000), y: top + Math.round(y * (height - 1) / 1000) };
}

function point(display, x, y, driver) {
  const p = dipPoint(display, x, y);
  if (driver?.supportsCoords === 'normalized') return { x: x / 1000, y: y / 1000 };
  return (process.platform === 'win32' || (process.platform === 'linux' && driver?.supportsCoords === 'physical'))
    ? screen.dipToScreenPoint(p) : p;
}

function readCursor(driver) {
  if (typeof driver.cursor === 'function') {
    const direct = driver.cursor();
    if (direct) return direct;
  }
  if (driver.supportsCoords === 'normalized') return null;
  const cursor = screen.getCursorScreenPoint();
  return (process.platform === 'win32' || (process.platform === 'linux' && driver.supportsCoords === 'physical'))
    ? screen.dipToScreenPoint(cursor) : cursor;
}

async function startTask(task, active, signal, approveShortcut, options = {}) {
  const state = status();
  if (!state.ready) throw Error(state.message);
  const driver = loadDriver();
  const focusedAtStart = BrowserWindow.getFocusedWindow();
  const launchedFromProtected = isProtectedWindow(focusedAtStart)
    || (!focusedAtStart && Boolean(options.isBarOpen?.()));
  const owner = launchedFromProtected
    ? BrowserWindow.getAllWindows().find(win => !win.isDestroyed() && !isProtectedWindow(win) && win.isVisible() && win.isMinimizable()) || null
    : focusedAtStart;
  const display = screen.getPrimaryDisplay();
  const original = signature(display);
  const check = () => {
    if (!active() || signal.aborted) throw Error('EterX computer use stopped.');
    if (signature(screen.getPrimaryDisplay()) !== original) throw Error('The primary display changed. Start a new task.');
  };
  const consent = await dialog.showMessageBox({
    type: 'question', title: 'EterX Computer Use',
    message: task.standalone ? 'Start computer use?' : 'Allow this agent to use your computer?',
    detail: String(task.goal).slice(0, 2000) + '\n\n' + String(task.model).slice(0, 180) +
      ' will receive ' + (task.textOnly ? 'visible text and its positions read locally from' : task.live ? 'live video of' : 'screenshots of') +
      ' your primary display and can control the mouse and keyboard.' +
      (task.shareResult ? ' On success the chat model will also receive the last screenshot for verification.' : '') +
      ' Close private windows first. Press Esc to stop.',
    checkboxLabel: 'Review every mouse and keyboard action', checkboxChecked: false,
    buttons: ['Allow this task', 'Cancel'], defaultId: 1, cancelId: 1, signal,
  });
  check();
  if (consent.response !== 0) throw userStopped('Computer use was declined. Wait for a new user request.');
  const minimize = owner && !owner.isDestroyed() && owner.isVisible() && owner.isMinimizable() && !isProtectedWindow(owner);
  if (minimize) owner.minimize();
  let initialized = false;
  let lastFrame = 0;
  let lastActivity;
  let observedFocus;
  const hasTakeover = (prev, curr) => (typeof driver.hasTakeover === 'function'
    ? driver.hasTakeover(prev, curr)
    : prev !== undefined && curr !== prev);
  const assertNoTakeover = () => {
    check();
    if (lastActivity !== undefined && lastActivity !== null && hasTakeover(lastActivity, driver.activity())) {
      throw userStopped('Local mouse or keyboard activity detected. EterX stopped computer use.');
    }
  };

  async function capture() {
    check();
    if (!initialized) await delay(350, undefined, { signal });
    assertNoTakeover();
    const { width, height } = display.bounds;
    const focus = driver.focusId();
    const activity = driver.activity();
    // Live video streams benefit from slightly smaller, faster JPEG frames.
    const maxDim = task.live ? 1280 : 1440;
    const jpegQuality = task.live ? 70 : 76;
    const scale = Math.min(1, maxDim / Math.max(width, height));
    const sources = await desktopCapturer.getSources({ types: ['screen'],
      thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) } });
    assertNoTakeover();
    const source = sources.find(item => String(item.display_id) === String(display.id))
      || sources.find(item => item.display_id && Number(item.display_id) === Number(display.id))
      || (sources.length === 1 && screen.getAllDisplays().length === 1 ? sources[0] : null);
    if (!source || source.thumbnail.isEmpty()) {
      throw Error('Cannot identify or capture the primary screen. Check screen recording permissions' +
        (process.platform === 'linux' ? ' and select the primary monitor in the share prompt.' : '.'));
    }
    const size = source.thumbnail.getSize();
    if (Math.abs((size.width / size.height) / (width / height) - 1) > 0.03) throw Error('The captured image does not match the primary display.');
    const data = source.thumbnail.toJPEG(jpegQuality).toString('base64');
    if (!data) throw Error('The primary display returned an empty image.');
    initialized = true;
    lastFrame = Date.now();
    lastActivity = activity;
    observedFocus = focus;
    return { data, width: size.width, height: size.height };
  }

  async function input(step) {
    assertNoTakeover();
    if (!initialized || !lastFrame || Date.now() - lastFrame > 45_000) throw Error('A recent screen observation is required.');
    lastFrame = 0;
    const { action, x, y } = step;
    const rawText = action === 'type' && typeof step.text === 'string'
      ? step.text.replace(/\r\n?/g, '\n') : step.text;
    const text = action === 'key' && typeof rawText === 'string'
      ? rawText.toLowerCase().split('+').map(part => part.trim()).join('+') : rawText;
    const keyboard = action === 'type' || action === 'key';
    if (keyboard && (typeof text !== 'string' || !text || text.length > 1500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))) {
      throw Error('Invalid keyboard input.');
    }
    if (action === 'key' && (/(?:^|\+)(esc(?:ape)?|f4)$/.test(text)
      || /^(win|meta|windows)\+r$/.test(text))) throw Error('This shortcut is reserved.');
    const sensitive = step.sensitive === true || (keyboard && (action === 'type' ? /\n/.test(text)
      : /(?:delete|\+(?:q|w|r|v))\s*$/i.test(text) ||
        (task.review && /(?:enter|return|\+s)\s*$/i.test(text))));
    const protectedRects = keyboard ? [] : getProtectedRects(4);
    const dipTarget = keyboard ? null : dipPoint(display, x, y);
    if (dipTarget) assertPointOutsideProtected(dipTarget, protectedRects);
    const target = keyboard ? null : point(display, x, y, driver);
    const dipEnd = action === 'drag' ? dipPoint(display, step.x2, step.y2) : null;
    if (dipEnd && segmentHitsProtectedRects(dipTarget, dipEnd, protectedRects)) {
      throw Error('Blocked: drag path crosses EterX floating controls, which cannot be controlled.');
    }
    if (action === 'scroll' && protectedRects.length && driver.supportsCoords !== 'normalized') {
      assertPointOutsideProtected(screen.getCursorScreenPoint(), protectedRects);
    }
    const simpleConfirmation = action === 'key' && (/^(enter|return|(?:primary|command|cmd)\+s)$/.test(text)
      || (process.platform === 'darwin' ? text === 'meta+s' : /^(ctrl|control)\+s$/.test(text)));
    let reviewedWithDialog = false;
    if ((sensitive || consent.checkboxChecked) && simpleConfirmation) {
      await approveShortcut(text.includes('+') ? 'save' : 'enter', signal);
      for (let i = 0; i < 50 && driver.busy(); i++) await delay(30, undefined, { signal });
    } else if (sensitive || consent.checkboxChecked) {
      const displayCoord = target && driver.supportsCoords === 'normalized'
        ? `${Math.round(x)}, ${Math.round(y)}` : target ? `${target.x}, ${target.y}` : '';
      const review = await dialog.showMessageBox({
        type: 'question', title: 'EterX Computer Use', message: 'Allow this input?',
        detail: action + (keyboard ? '  ' + text : '  (' + displayCoord + ')') +
          '\n\n' + String(step.reason || '').slice(0, 250),
        buttons: ['Allow once', 'Stop'], cancelId: 1, defaultId: 1, signal,
      });
      check();
      if (review.response !== 0) throw userStopped('Input declined. Computer use stopped.');
      reviewedWithDialog = true;
      await delay(180, undefined, { signal });
    }
    check();
    const canVerifyFocus = observedFocus !== null && observedFocus !== undefined;
    const isMacLauncherShortcut = process.platform === 'darwin'
      && action === 'key'
      && /^(?:meta|command|cmd)\+space$/.test(text);
    const assertFocus = () => {
      const focused = BrowserWindow.getFocusedWindow();
      if (focused && (keyboard || !isProtectedWindow(focused))) {
        throw Error('EterX has focus. Desktop input stopped to prevent self-control.');
      }
      // On macOS, frontmostApplication.processIdentifier is shared across all EterX
      // windows; block typing/shortcuts against EterX's own PID except Spotlight.
      if (process.platform === 'darwin' && keyboard && !isMacLauncherShortcut && observedFocus === process.pid) {
        throw Error('EterX has focus. Desktop input stopped to prevent self-control.');
      }
      if (canVerifyFocus && (!observedFocus || observedFocus !== driver.focusId())) {
        throw userStopped('The foreground app changed. EterX stopped before sending more input.');
      }
    };
    // Give the target app a brief window to reclaim focus after closing the modal review dialog.
    if (reviewedWithDialog && canVerifyFocus && observedFocus) {
      for (let i = 0; i < 12; i++) {
        check();
        const focused = BrowserWindow.getFocusedWindow();
        if ((!focused || (!keyboard && isProtectedWindow(focused))) && driver.focusId() === observedFocus) break;
        await delay(50, undefined, { signal });
      }
    }
    assertFocus();
    if (driver.busy()) throw userStopped('The mouse or keyboard is in use. Desktop input stopped.');
    lastActivity = undefined;
    if (action === 'key') driver.press(text);
    else if (action === 'type') {
      // Yield between chunks so Escape can also interrupt long Unicode input.
      const chars = Array.from(text);
      for (let i = 0; i < chars.length; i += 24) {
        check();
        assertFocus();
        if (driver.busy()) throw userStopped('Local keyboard activity detected. Typing stopped.');
        driver.type(chars.slice(i, i + 24).join(''));
        await delay(8, undefined, { signal });
      }
    } else {
      if (!['click', 'double_click', 'right_click', 'hover', 'drag', 'scroll'].includes(action)) throw Error('Invalid pointer action.');
      const end = action === 'drag' ? point(display, step.x2, step.y2, driver) : null;
      driver.move(target);
      await delay(35, undefined, { signal });
      check();
      assertFocus();
      const current = readCursor(driver);
      if (current && driver.supportsCoords !== 'normalized') {
        if (Math.hypot(current.x - target.x, current.y - target.y) > 6 || driver.busy()) {
          throw userStopped('Pointer moved or a key was pressed. Desktop input stopped.');
        }
      } else if (driver.busy()) {
        throw userStopped('A key or button is pressed. Desktop input stopped.');
      }
      if (end) {
        let last = target;
        driver.drag(target, 'down');
        try {
          for (let i = 1; i <= 14; i++) {
            await delay(16, undefined, { signal });
            check();
            last = {
              x: driver.supportsCoords === 'normalized'
                ? target.x + (end.x - target.x) * i / 14
                : Math.round(target.x + (end.x - target.x) * i / 14),
              y: driver.supportsCoords === 'normalized'
                ? target.y + (end.y - target.y) * i / 14
                : Math.round(target.y + (end.y - target.y) * i / 14),
            };
            driver.drag(last, 'move');
          }
        } finally {
          try { driver.drag(last, 'up'); } catch { /* Avoid masking abort/display error. */ }
        }
      } else if (action === 'scroll') {
        if (!Number.isInteger(step.lines) || !step.lines || Math.abs(step.lines) > 12) throw Error('Invalid scroll distance.');
        driver.scroll(step.lines);
      } else if (action !== 'hover') driver.click(target, action === 'right_click' ? 'right' : 'left', action === 'double_click' ? 2 : 1);
    }
    await delay(170, undefined, { signal });
    return capture();
  }

  return { capture, input, finish() {
    if (minimize && !launchedFromProtected && !owner.isDestroyed() && owner.isMinimized()) owner.restore();
  } };
}

module.exports = {
  startTask,
  point,
  dipPoint,
  status,
  permissions,
  registerProtectedWindow,
  unregisterProtectedWindow,
  isProtectedWindow,
  getProtectedRects,
  isPointInProtectedRects,
  segmentHitsProtectedRects,
};
