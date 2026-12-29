'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { createHash } = require('node:crypto');
const { BrowserWindow, desktopCapturer, dialog, nativeImage, screen, shell, systemPreferences } = require('electron');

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

// OS content protection is best effort on some compositors. Mask the bar
// before encoding, including both bounds if it moved during capture.
function prepareThumbnail(image, display, protectedRects, guide, knownFrame, live) {
  const { width, height } = image.getSize();
  const bounds = display.bounds;
  const sx = width / bounds.width;
  const sy = height / bounds.height;
  const rects = protectedRects.filter(rect => rect.right > bounds.x && rect.left < bounds.x + bounds.width
    && rect.bottom > bounds.y && rect.top < bounds.y + bounds.height);
  let cursor;
  if (guide) {
    try {
      const p = screen.getCursorScreenPoint();
      if (!isPointInProtectedRects(p, rects) && p.x >= bounds.x && p.y >= bounds.y
          && p.x < bounds.x + bounds.width && p.y < bounds.y + bounds.height) {
        cursor = { x: Math.round((p.x - bounds.x) * sx), y: Math.round((p.y - bounds.y) * sy) };
      }
    } catch { /* Wayland compositors may not expose a global cursor. */ }
  }
  if (!cursor && !rects.length && !live) return { image };
  const bytes = image.toBitmap({ scaleFactor: 1 });
  if (bytes.length !== width * height * 4) throw Error('Could not mask floating controls on this display.');
  for (const rect of rects) {
    const left = Math.max(0, Math.floor((rect.left - bounds.x) * sx));
    const right = Math.min(width, Math.ceil((rect.right - bounds.x) * sx));
    const top = Math.max(0, Math.floor((rect.top - bounds.y) * sy));
    const bottom = Math.min(height, Math.ceil((rect.bottom - bounds.y) * sy));
    for (let y = top; y < bottom; y++) bytes.fill(0, (y * width + left) * 4, (y * width + right) * 4);
  }
  // A small hollow cyan ring lets the user ask "what is this?" without
  // moving the real mouse or obscuring the text at its tip.
  if (cursor) {
    for (let y = Math.max(0, cursor.y - 10); y <= Math.min(height - 1, cursor.y + 10); y++) {
      for (let x = Math.max(0, cursor.x - 10); x <= Math.min(width - 1, cursor.x + 10); x++) {
        const distance = (x - cursor.x) ** 2 + (y - cursor.y) ** 2;
        if (distance >= 36 && distance <= 100) bytes.writeUInt32LE(distance > 81 ? 0xff002338 : 0xff00e5ff, (y * width + x) * 4);
      }
    }
  }
  // Hash the masked pixels first. Still screens skip JPEG encoding, IPC
  // image transfer and provider upload while keeping takeover detection live.
  const fingerprint = live ? createHash('sha256').update(bytes).digest('base64') : undefined;
  if (fingerprint && fingerprint === knownFrame) return { unchanged: true, fingerprint };
  const prepared = cursor || rects.length ? nativeImage.createFromBitmap(bytes, { width, height, scaleFactor: 1 }) : image;
  return { image: prepared, fingerprint };
}

async function startTask(task, active, signal, options = {}) {
  const state = status();
  const guide = task.guide === true;
  if (!state.ready && !(guide && state.recording === true)) throw Error(state.message);
  const driver = guide ? null : loadDriver();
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
  const fromBar = options.fromBar === true;
  const access = options.access;
  let reviewAll = false;
  check();
  if (!access?.granted) {
    const model = String(task.model).slice(0, 180);
    const consent = await dialog.showMessageBox({
      type: 'question', title: 'EterX Computer Use',
      message: fromBar ? 'Allow Computer Use from the floating bar?'
        : access ? 'Allow the chat agent to use your computer?'
        : guide ? 'Start screen guidance?' : 'Start computer use?',
      detail: fromBar
        ? 'The model you select can see your primary screen and use your mouse and keyboard without further prompts, including for actions like sending a message or deleting a file. Voice requests also share your microphone.\n\n'
          + 'Current model: ' + model + '. Remembering applies to future requests you start from the bar, including after changing models. You can reset access in Settings → Computer. Press Esc to stop.'
        : String(task.goal).slice(0, 2000) + '\n\n' + model +
          ' will receive ' + (task.textOnly ? 'visible text and its positions read locally from' : task.live ? 'live video of' : 'screenshots of') +
          ' your primary display' + (task.voice ? ' and audio from your microphone' : '') + '.' +
          (guide ? ' EterX can highlight targets. You control the mouse and keyboard.' :
            ' EterX can control the mouse and keyboard.') +
          (task.shareResult ? ' On success the chat model will also receive the last screenshot for verification.' : '') +
          (access ? '\n\nRemembering lets enabled chat agents share the primary display with your chat or desktop model and operate the mouse and keyboard without additional prompts, including for sensitive actions. This includes future tasks and model changes. Reset access in Settings → Computer.' : '') +
          ' Close private windows first. Press Esc to stop.',
      ...(!access && !guide && { checkboxLabel: 'Review every mouse and keyboard action', checkboxChecked: false }),
      buttons: access ? ['Allow and remember', 'Allow once', 'Cancel'] : ['Allow this task', 'Cancel'],
      defaultId: access ? 2 : 1, cancelId: access ? 2 : 1, signal,
    });
    check();
    if (consent.response !== 0 && !(access && consent.response === 1)) {
      throw userStopped('Computer use was declined. Wait for a new user request.');
    }
    if (access && consent.response === 0) access.remember();
    reviewAll = !fromBar && consent.checkboxChecked;
  }
  const minimize = !guide && owner && !owner.isDestroyed() && owner.isVisible() && owner.isMinimizable() && !isProtectedWindow(owner);
  if (minimize) owner.minimize();
  let initialized = false;
  let lastFrame = 0;
  let lastActivity;
  let observedFocus;
  let userPaused = false;
  const hasTakeover = (prev, curr) => (typeof driver.hasTakeover === 'function'
    ? driver.hasTakeover(prev, curr)
    : prev !== undefined && curr !== prev);
  const assertNoTakeover = () => {
    check();
    if (guide) return;
    if (userPaused || (lastActivity !== undefined && lastActivity !== null && hasTakeover(lastActivity, driver.activity()))) {
      if (task.standalone && task.interactive) {
        userPaused = true;
        lastFrame = 0;
        throw Object.assign(Error('Paused for manual control.'), { code: 'ETERX_PAUSED' });
      }
      throw userStopped('Local mouse or keyboard activity detected. EterX stopped computer use.');
    }
  };

  async function capture(knownFrame, viewOnly = false, detail = false) {
    check();
    const watching = guide || (task.voice && viewOnly);
    if (!initialized && minimize) await delay(230, undefined, { signal });
    if (watching) check();
    else assertNoTakeover();
    const { width, height } = display.bounds;
    const focus = driver?.focusId();
    const activity = driver?.activity();
    // Live video streams benefit from slightly smaller, faster JPEG frames.
    const maxDim = detail ? 2304 : task.live ? 1280 : 1440;
    const jpegQuality = detail ? 89 : task.live ? 70 : 76;
    const scale = Math.min(detail ? Math.max(1, display.scaleFactor) : 1, maxDim / Math.max(width, height));
    const protectedBefore = getProtectedRects(6);
    const sources = await desktopCapturer.getSources({ types: ['screen'],
      thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) } });
    if (watching) check();
    else assertNoTakeover();
    const source = sources.find(item => String(item.display_id) === String(display.id))
      || sources.find(item => item.display_id && Number(item.display_id) === Number(display.id))
      || (sources.length === 1 && screen.getAllDisplays().length === 1 ? sources[0] : null);
    if (!source || source.thumbnail.isEmpty()) {
      throw Error('Cannot identify or capture the primary screen. Check screen recording permissions' +
        (process.platform === 'linux' ? ' and select the primary monitor in the share prompt.' : '.'));
    }
    const size = source.thumbnail.getSize();
    if (Math.abs((size.width / size.height) / (width / height) - 1) > 0.03) throw Error('The captured image does not match the primary display.');
    const thumbnail = prepareThumbnail(source.thumbnail, display, protectedBefore.concat(getProtectedRects(6)),
      watching && !task.textOnly, knownFrame, task.live);
    initialized = true;
    lastFrame = Date.now();
    lastActivity = activity;
    observedFocus = focus;
    if (thumbnail.unchanged) return thumbnail;
    const jpeg = thumbnail.image.toJPEG(jpegQuality);
    if (!jpeg.length) throw Error('The primary display returned an empty image.');
    return { ...(task.binaryFrames ? { jpeg } : { data: jpeg.toString('base64') }),
      width: size.width, height: size.height, fingerprint: thumbnail.fingerprint };
  }

  async function input(step, viewOnly = false) {
    if (step?.action === 'resume' && task.standalone) {
      check();
      userPaused = false;
      lastFrame = 0;
      lastActivity = undefined;
      observedFocus = undefined;
      await delay(200, undefined, { signal });
      return capture(undefined, viewOnly);
    }
    if (viewOnly) check();
    else assertNoTakeover();
    if (!initialized || !lastFrame || Date.now() - lastFrame > 45_000) throw Error('A recent screen observation is required.');
    lastFrame = 0;
    const { action, x, y } = step;
    if (action === 'inspect') return capture(undefined, viewOnly, true);
    if (action === 'clear') {
      await options.showPoint(null);
      return capture(undefined, viewOnly);
    }
    if (action === 'point') {
      const target = dipPoint(display, x, y);
      assertPointOutsideProtected(target, getProtectedRects(4));
      if (step.shape === 'arrow' || step.shape === 'box') {
        assertPointOutsideProtected(dipPoint(display, step.x2, step.y2), getProtectedRects(4));
      }
      await options.showPoint(step);
      await delay(task.voice ? 120 : guide ? 1600 : 900, undefined, { signal });
      return capture(undefined, viewOnly);
    }
    if (guide || viewOnly) throw Error('This request allows screen guidance only.');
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
    let reviewedWithDialog = false;
    if (!fromBar && !access?.granted && (reviewAll || ((!access || task.review) && sensitive))) {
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
    const assertTargetStillSafe = () => {
      const rects = getProtectedRects(4);
      if (dipTarget) assertPointOutsideProtected(dipTarget, rects);
      if (dipEnd && segmentHitsProtectedRects(dipTarget, dipEnd, rects)) throw Error('The floating controls moved into the drag path.');
    };
    assertTargetStillSafe();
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
        await delay(6, undefined, { signal });
      }
    } else {
      if (!['click', 'double_click', 'right_click', 'hover', 'drag', 'scroll'].includes(action)) throw Error('Invalid pointer action.');
      const end = action === 'drag' ? point(display, step.x2, step.y2, driver) : null;
      driver.move(target);
      await delay(30, undefined, { signal });
      check();
      assertFocus();
      assertTargetStillSafe();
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
            assertTargetStillSafe();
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
    // Typing and hover normally update on the next paint. Navigation,
    // dragging, and review dialogs need extra time to settle.
    const settle = reviewedWithDialog || action === 'drag' || action === 'double_click' ? 185
      : action === 'type' || action === 'hover' ? 80 : action === 'scroll' ? 140 : 125;
    await delay(settle, undefined, { signal });
    return capture();
  }

  function barInteraction() {
    // A click on the protected bar is a local control gesture. A focus
    // change, a paused lease or a pointer outside the bar is still a takeover.
    if (!initialized || guide || userPaused || !task.interactive || signal.aborted) return;
    try {
      if (isPointInProtectedRects(screen.getCursorScreenPoint(), getProtectedRects(0))
          && driver.focusId() === observedFocus && !driver.busy()) lastActivity = driver.activity();
    } catch { /* Keep the existing baseline on unsupported compositors. */ }
  }

  return { capture, input, barInteraction, finish() {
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
