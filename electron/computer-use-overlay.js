const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { BrowserWindow, screen, globalShortcut, powerMonitor, shell } = require('electron');
const overlayHtml = require('./computer-use-overlay-ui');

// A private loopback bridge lets the Node agent runtime own an activity lease
// without depending on the main app renderer being visible or responsive.
exports.startComputerUseOverlay = async function startComputerUseOverlay(dataRoot, log = () => {}, options = {}) {
  const isBarOpen = typeof options.isBarOpen === 'function' ? options.isBarOpen : () => false;
  const onRestack = typeof options.onRestack === 'function' ? options.onRestack : () => {};
  const descriptorPath = path.join(dataRoot, '.temp', 'desktop-control-bridge.json');
  const token = crypto.randomBytes(32).toString('hex');
  const overlays = new Map();
  const positioningWarnings = new WeakSet();
  const leases = new Map();
  let agentIndicator = null;
  function syncAgentIndicator() {
    const next = [...leases.values()].find(lease => !lease.ended && lease.indicator)?.indicator ?? null;
    if (next === agentIndicator) return;
    agentIndicator = next;
    options.onAgentActivity?.(next);
  }
  const stopped = new Map();
  let showing = null;
  let hideTimer = null;
  let watchdog = null;
  let lastRestackAt = 0;
  let keyRegistered = false;
  let disposed = false;
  let visibilityGeneration = 0;
  const leaseTimeoutMs = 15_000;
  const startupTimeoutMs = 95_000;

  function pruneStopped(now = Date.now()) {
    for (const [key, record] of stopped) {
      if (now - record.at > 24 * 60 * 60_000) stopped.delete(key);
    }
    while (stopped.size > 1024) {
      const oldest = stopped.keys().next().value;
      if (oldest === undefined) break;
      stopped.delete(oldest);
    }
  }

  function retire(lease) {
    lease.ended = true;
    if (lease.indicator) syncAgentIndicator();
    if (lease.controls) {
      const record = stopped.get(lease.runKey);
      if (!lease.controls.destroyed) lease.controls.end(JSON.stringify({ stopped: true, reason: record?.reason, message: record?.message }) + '\n');
      lease.controls = null;
    }
    lease.controller.abort();
    lease.task?.finish();
    lease.task = null;
  }

  function rememberUserStop(lease, error) {
    if (!lease.ended && error?.code === 'ETERX_USER_STOPPED') {
      stopped.set(lease.runKey, { at: Date.now(), reason: 'user_declined', message: error.message });
    }
  }

  function stopResult(record) {
    return { stopped: true, reason: record?.reason || 'lease_missing',
      message: record?.message || 'The desktop activity session is no longer available.',
      userInitiated: record?.reason === 'user_escape' };
  }

  function hide(immediate = false) {
    if (!leases.size) {
      clearInterval(watchdog);
      watchdog = null;
    }
    visibilityGeneration += 1;
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = null;
    if (keyRegistered) globalShortcut.unregister('Escape');
    keyRegistered = false;
    for (const window of overlays.values()) {
      if (window.isDestroyed()) continue;
      if (immediate) window.destroy();
      else {
        void window.webContents.executeJavaScript("document.body.classList.add('leaving')").catch(() => {});
        setTimeout(() => { if (!window.isDestroyed()) window.destroy(); }, 300).unref();
      }
    }
    overlays.clear();
  }

  function stop(reason = 'overlay_unavailable', message = 'Desktop stop controls became unavailable.') {
    const now = Date.now();
    for (const lease of leases.values()) {
      if (!lease.ended) stopped.set(lease.runKey, { at: now, reason, message });
      retire(lease);
    }
    if (leases.size) log(`[computer-use] Stopped desktop control: ${reason}.`);
    leases.clear();
    hide();
  }
  const onEscape = () => stop('user_escape', 'Computer use was stopped with Escape.');
  const onSuspend = () => stop('suspended', 'Computer use stopped because the device suspended.');
  const onLock = () => stop('screen_locked', 'Computer use stopped because the screen was locked.');

  // Only a short-lived, single-use request from the visible bar may use the
  // device grant. A web request, chat agent or stale renderer cannot claim it.
  let armed = null;
  function deviceAccess(name, scope) {
    const file = path.join(dataRoot, 'computer-' + name + '-access.json');
    let granted = false;
    try { granted = JSON.parse(fs.readFileSync(file, 'utf8')).scope === scope; }
    catch { /* First use or an unreadable file requires a new decision. */ }
    return {
      get granted() { return granted; },
      remember() {
        const temp = file + '.' + crypto.randomUUID() + '.tmp';
        try {
          fs.writeFileSync(temp, JSON.stringify({ scope }), { flag: 'wx', mode: 0o600 });
          fs.renameSync(temp, file);
          granted = true;
        } catch {
          try { fs.unlinkSync(temp); } catch { /* No temporary grant. */ }
          throw Error('Could not save Computer Use access. Choose Allow once to continue.');
        }
      },
      forget() {
        fs.rmSync(file, { force: true });
        granted = false;
      },
    };
  }
  const barAccess = deviceAccess('bar', 'eterx-floating-bar-v1');
  const agentAccess = deviceAccess('agent', 'eterx-agent-desktop-v1');

  async function showPoint(step) {
    const overlay = overlays.get(screen.getPrimaryDisplay().id);
    await require('./computer-guidance').renderMark(overlay, step);
  }

  function syncPrimaryBanner() {
    const primaryId = screen.getPrimaryDisplay().id;
    const hideBanner = Boolean(isBarOpen());
    for (const [id, window] of overlays) {
      if (window.isDestroyed()) continue;
      const shouldHide = id === primaryId && hideBanner;
      void window.webContents.executeJavaScript(
        `document.body.classList.toggle('bar-active', ${shouldHide ? 'true' : 'false'})`,
      ).catch(() => {});
    }
  }

  function placeOnDisplay(window, display, forceRestack = true) {
    if (window.isDestroyed()) return;
    const current = window.getBounds();
    const full = display.bounds;
    // Electron uses logical display coordinates on every platform. Keep the
    // frame on the whole monitor, including the taskbar/Dock, at any DPI.
    const moved = current.x !== full.x || current.y !== full.y || current.width !== full.width || current.height !== full.height;
    if (moved) window.setBounds(full, false);
    if (forceRestack || moved) {
      window.setAlwaysOnTop(true, 'screen-saver', process.platform === 'darwin' ? 1 : 0);
      window.moveTop();
    }
  }

  async function showDisplays() {
    if (disposed) throw new Error('Desktop overlay is shutting down.');
    const generation = visibilityGeneration;
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = null;
    if (!keyRegistered) {
      keyRegistered = globalShortcut.register('Escape', onEscape);
      if (!keyRegistered) {
        const hint = process.platform === 'linux' && (process.env.XDG_SESSION_TYPE === 'wayland' || process.env.WAYLAND_DISPLAY)
          ? ' On Wayland, allow global shortcuts or run EterX under XWayland/X11.'
          : ' Close any app reserving that shortcut and try again.';
        throw new Error('The operating system could not register Escape to stop computer use.' + hint);
      }
    }
    const displays = screen.getAllDisplays();
    if (!displays.length) throw new Error('No interactive desktop display is available.');
    for (const [id, window] of overlays) {
      if (!displays.some(display => display.id === id)) { window.destroy(); overlays.delete(id); }
    }
    const primaryId = screen.getPrimaryDisplay().id;
    await Promise.all(displays.map(async display => {
      const existing = overlays.get(display.id);
      const hideBanner = display.id === primaryId && isBarOpen();
      // Only the banner observes the menu-bar/notch inset; the perimeter uses
      // full display bounds even when the taskbar or Dock occupies an edge.
      const top = Math.max(14, display.workArea.y - display.bounds.y + 10);
      if (existing && !existing.isDestroyed()) {
        placeOnDisplay(existing, display);
        await existing.webContents.executeJavaScript(
          `document.documentElement.style.setProperty('--banner-top', '${Math.round(top)}px'); document.body.classList.toggle('bar-active', ${hideBanner ? 'true' : 'false'});`,
        );
        return;
      }
      const window = new BrowserWindow({
        ...display.bounds, title: 'EterX Computer Use Overlay', show: false,
        frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
        focusable: false, skipTaskbar: true, movable: false, resizable: false,
        minimizable: false, maximizable: false, fullscreenable: false, roundedCorners: false,
        alwaysOnTop: true,
        ...(process.platform === 'win32' ? { thickFrame: false, backgroundMaterial: 'none', accentColor: false } : {}),
        ...(process.platform === 'darwin' ? { type: 'panel', enableLargerThanScreen: true, hiddenInMissionControl: true } : {}),
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false, devTools: false, zoomFactor: 1 },
      });
      overlays.set(display.id, window);
      window.setIgnoreMouseEvents(true);
      window.setAlwaysOnTop(true, 'screen-saver', process.platform === 'darwin' ? 1 : 0);
      if (process.platform === 'darwin') {
        window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      } else if (process.platform === 'linux') {
        window.setVisibleOnAllWorkspaces(true);
      }
      if (process.platform !== 'linux') {
        window.setContentProtection(true);
      } else {
        try { window.setContentProtection(true); } catch { /* Optional on Linux WMs. */ }
      }
      window.setMenu(null);
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', event => event.preventDefault());
      window.webContents.on('render-process-gone', () => {
        if (overlays.get(display.id) === window && !disposed) {
          stop('overlay_unavailable', 'The desktop indicator closed unexpectedly. Reopen the desktop app to restore stop controls.');
        }
      });
      try {
        await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(overlayHtml(top, hideBanner))}`);
      } catch (error) {
        if (generation === visibilityGeneration && !disposed) throw error;
        return;
      }
      if (!window.isDestroyed() && !disposed && leases.size && overlays.get(display.id) === window) {
        window.showInactive();
        // Window managers can constrain the initial rectangle to the work
        // area. Restore the full monitor after showing, without taking focus.
        placeOnDisplay(window, display);
        onRestack();
      }
    }));
  }

  async function ensureVisible() {
    do {
      if (!showing) showing = showDisplays().finally(() => { showing = null; });
      await showing;
      // Escape can retire a window while it is loading. A later run needs its
      // own visible windows, not a fulfilled promise from that retired run.
    } while (!disposed && leases.size && screen.getAllDisplays().some(display => !overlays.has(display.id)));
  }

  function scheduleHide() {
    if ([...leases.values()].some(lease => !lease.ended)) return;
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if ([...leases.values()].some(lease => !lease.ended)) return;
      leases.clear();
      hide();
    }, 1400);
    hideTimer.unref();
  }

  const server = http.createServer(async (request, response) => {
    const reply = (status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(value));
    };
    // Browser origins are never clients of this bridge. The private token is
    // read only by the local Node runtime from the current user's data folder.
    if (request.headers.origin || request.headers.authorization !== `Bearer ${token}` || request.method !== 'POST') {
      reply(403, { error: 'Unauthorized desktop bridge request.' }); return;
    }
    try {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 16384) { reply(413, { error: 'Request too large.' }); return; }
      }
      const input = JSON.parse(body || '{}');
      if (!/^[a-f0-9]{32,64}$/.test(String(input.runKey || '')) || !/^[a-f0-9-]{36}$/.test(String(input.leaseId || ''))) {
        reply(400, { error: 'Invalid activity lease.' }); return;
      }
      const priorStop = stopped.get(input.runKey);
      if (priorStop && Date.now() - priorStop.at > 24 * 60 * 60_000) stopped.delete(input.runKey);
      const stopRecord = stopped.get(input.runKey);
      const wasStopped = Boolean(stopRecord);
      if (request.url === '/begin') {
        if (wasStopped) { reply(409, stopResult(stopRecord)); return; }
        if (input.task?.interactive && (!isBarOpen() || !input.task.standalone || !/^[a-f0-9-]{36}$/.test(input.task.controlId || ''))) {
          reply(409, { error: 'Open the EterX floating bar to start a conversation.' }); return;
        }
        const fromBar = Boolean(input.task?.interactive === true && input.task.standalone === true
          && !input.task.shareResult && armed && armed.id === input.task.controlId && Date.now() < armed.until);
        if (input.task?.interactive && !fromBar) {
          reply(409, { error: 'This request expired. Start it again from the floating bar.' }); return;
        }
        if (fromBar) armed = null;
        if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
        for (const [id, lease] of leases) if (lease.ended && Date.now() - lease.updatedAt > 1400) leases.delete(id);
        if (leases.size >= 64) { reply(429, { error: 'Too many desktop activity leases.' }); return; }
        if (leases.has(input.leaseId) || [...leases.values()].some(lease => !lease.ended && (input.task || lease.exclusive))) {
          reply(409, { error: 'The desktop is already in use. Finish that session first.' }); return;
        }
        const fromAgent = input.task?.standalone === false && !input.task.interactive;
        const startedLease = { fromAgent, runKey: input.runKey, updatedAt: Date.now(), ended: false, starting: true,
          exclusive: Boolean(input.task), interactive: input.task?.interactive === true,
          controlId: input.task?.controlId, controller: new AbortController() };
        leases.set(input.leaseId, startedLease);
        // Keep the existing one-second watchdog for the entire activity,
        // including startup. An idle bridge has no display or heartbeat work.
        if (!watchdog) {
          watchdog = setInterval(watchActivity, 1000);
          watchdog.unref();
        }
        if (input.task) {
          const active = () => !disposed && !startedLease.ended && leases.get(input.leaseId) === startedLease;
          const disconnect = () => { if (!response.writableEnded && active()) { retire(startedLease); scheduleHide(); } };
          response.once('close', disconnect);
          try {
            const task = await require('./computer-task').startTask(input.task, active, startedLease.controller.signal, {
              isBarOpen, showPoint, fromBar, access: fromBar ? barAccess : fromAgent ? agentAccess : undefined,
            });
            if (!active()) { task.finish(); throw Error('Desktop task ended.'); }
            startedLease.task = task;
            // Keep the bar keyboard-accessible while the model is resolving.
            // Only relinquish focus once native control is about to start.
            if (fromBar) options.onBarStart?.();
          } catch (error) {
            rememberUserStop(startedLease, error);
            retire(startedLease);
            leases.delete(input.leaseId);
            scheduleHide();
            throw error;
          }
        }
        try { await ensureVisible(); }
        catch (error) { stop('overlay_unavailable', String(error.message || error)); throw error; }
        if (stopped.has(input.runKey) || disposed || startedLease.ended || leases.get(input.leaseId) !== startedLease) {
          reply(409, stopResult(stopped.get(input.runKey))); return;
        }
        startedLease.starting = false;
        startedLease.updatedAt = Date.now();
        if (!input.task?.standalone) {
          const goal = input.task?.goal?.split?.('\n', 1)[0].trim();
          startedLease.indicator = {
            id: input.leaseId,
            title: goal && !goal.startsWith('Inspect and operate the primary display')
              ? goal.slice(0, 140) : 'Using your computer',
          };
          syncAgentIndicator();
        }
        reply(200, { active: true, leaseTimeoutMs, supportsFrames: Boolean(startedLease.task), supportsConversation: true }); return;
      }
      const lease = leases.get(input.leaseId);
      if (lease && lease.runKey !== input.runKey) { reply(403, { error: 'Lease owner mismatch.' }); return; }
      if (request.url === '/controls') {
        if (wasStopped || !lease?.interactive || !lease.task || lease.ended || lease.starting || disposed || lease.controls) {
          reply(409, { error: 'The floating controls are unavailable.' }); return;
        }
        lease.controls = response;
        response.once('close', () => {
          if (!lease.ended && lease.controls === response) {
            retire(lease);
            scheduleHide();
          }
        });
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
        response.write('\n');
        return;
      }
      if (request.url === '/frame' || request.url === '/input') {
        if (wasStopped || !lease?.task || lease.ended || lease.starting || disposed) { reply(409, stopResult(stopRecord)); return; }
        if (lease.busy) { reply(409, { error: 'Wait for the current desktop action.' }); return; }
        lease.busy = true;
        const disconnect = () => { if (!response.writableEnded && !lease.ended) { retire(lease); scheduleHide(); } };
        response.once('close', disconnect);
        try {
          const frame = await (request.url === '/frame'
            ? lease.task.capture(input.knownFrame, input.viewOnly) : lease.task.input(input.step, input.viewOnly));
          if (lease.ended) { reply(409, stopResult(stopped.get(input.runKey))); return; }
          if (Buffer.isBuffer(frame.jpeg)) {
            response.writeHead(200, {
              'Content-Type': 'image/jpeg', 'Content-Length': frame.jpeg.length, 'Cache-Control': 'no-store',
              'X-Frame-Width': frame.width, 'X-Frame-Height': frame.height,
              ...(frame.fingerprint ? { 'X-Frame-Id': frame.fingerprint } : {}),
            });
            response.end(frame.jpeg);
          } else reply(200, frame);
        } catch (error) {
          if (error?.code === 'ETERX_PAUSED' && !lease.ended) {
            reply(200, { paused: true });
            return;
          }
          rememberUserStop(lease, error);
          retire(lease);
          scheduleHide();
          throw error;
        } finally { lease.busy = false; }
        return;
      }
      if (request.url === '/open_target') {
        if (wasStopped || !lease || lease.ended || disposed) { reply(409, stopResult(stopRecord)); return; }
        const target = String(input.target || '').trim();
        if (!target || target.length > 4096) throw new Error('Provide a file path or web URL.');
        if (input.kind === 'url') {
          const url = new URL(target);
          if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS URLs can be opened.');
          await shell.openExternal(url.href);
        } else if (input.kind === 'path') {
          if (!path.isAbsolute(target)) throw new Error('Provide an absolute file, folder or application path.');
          const error = await shell.openPath(target);
          if (error) throw new Error(error);
        } else throw new Error('Unknown desktop open action.');
        reply(200, { requested: true, message: 'The operating system accepted the open request. Observe the resulting window before acting.' }); return;
      }
      if (request.url === '/pulse') {
        if (wasStopped || !lease || lease.ended || disposed) {
          reply(200, stopResult(stopRecord || (lease?.ended ? { reason: 'lease_ended', message: 'Desktop activity ended.' } : null))); return;
        }
        lease.updatedAt = Date.now();
        reply(200, { active: true, stopped: false, leaseTimeoutMs }); return;
      }
      if (request.url === '/end') {
        if (lease) { retire(lease); lease.updatedAt = Date.now(); }
        scheduleHide();
        reply(200, { ended: true }); return;
      }
      reply(404, { error: 'Unknown desktop bridge action.' });
    } catch (error) {
      reply(409, { error: String(error.message || error).slice(0, 500) });
    }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  fs.mkdirSync(path.dirname(descriptorPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(descriptorPath, JSON.stringify({ port: server.address().port, token, pid: process.pid }), { mode: 0o600 });

  const reconcile = () => { if (leases.size) void ensureVisible().catch(error => stop('overlay_unavailable', String(error.message || error))); };
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, reconcile);
  powerMonitor.on('suspend', onSuspend);
  powerMonitor.on('lock-screen', onLock);
  function watchActivity() {
    const now = Date.now();
    pruneStopped(now);
    for (const [id, lease] of leases) {
      if (lease.ended && now - lease.updatedAt > 1400) { leases.delete(id); continue; }
      if (!lease.ended && now - lease.updatedAt > (lease.starting ? startupTimeoutMs : leaseTimeoutMs)) {
        retire(lease);
        stopped.set(lease.runKey, { at: now, reason: 'heartbeat_expired', message: 'The desktop activity connection expired. Start a new task to reconnect.' });
        leases.delete(id);
        log('[computer-use] Desktop activity connection expired.');
      }
    }
    if (!leases.size) {
      hide();
      return;
    }
    if (leases.size) {
      // Only check bounds every tick and restack periodically to avoid
      // compositor churn across Windows, macOS, and Linux desktops.
      const shouldRestack = now - lastRestackAt >= 4000;
      if (shouldRestack) lastRestackAt = now;
      for (const display of screen.getAllDisplays()) {
        const window = overlays.get(display.id);
        if (!window || window.isDestroyed() || !window.isVisible()) continue;
        try {
          placeOnDisplay(window, display, shouldRestack);
          positioningWarnings.delete(window);
        } catch (error) {
          if (!positioningWarnings.has(window)) {
            positioningWarnings.add(window);
            log(`[computer-use] Could not position desktop indicator: ${error.message || error}`);
          }
        }
      }
      if (shouldRestack) onRestack();
    }
  }

  return {
    accessStatus() { return { barAccess: barAccess.granted, agentAccess: agentAccess.granted }; },
    stopAgentTask(id) {
      const lease = leases.get(id);
      if (lease && !lease.ended && lease.indicator && agentIndicator?.id === id) {
        stop('user_escape', 'Computer use stopped from the floating bar.');
      }
    },
    armBarTask(id) {
      if (disposed || !isBarOpen() || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return false;
      armed = { id, until: Date.now() + 120_000 };
      return true;
    },
    forgetAccess(kind) {
      if (kind === 'bar') {
        this.stopBarTask();
        barAccess.forget();
      } else if (kind === 'agent') {
        if ([...leases.values()].some(lease => !lease.ended && lease.fromAgent)) {
          stop('access_disabled', 'Agent desktop access was reset in Settings.');
        }
        agentAccess.forget();
      } else throw Error('Unknown computer permission.');
    },
    clearMarks() { void showPoint(null).catch(() => {}); },
    sendControl(id, sequence, input) {
      for (const lease of leases.values()) {
        if (lease.ended || !lease.interactive || lease.controlId !== id || !lease.controls) continue;
        try {
          const line = JSON.stringify({ sequence, input }) + '\n';
          if (line.length > 16384 || !lease.controls.write(line)) throw Error('Control stream stalled.');
        } catch {
          stop('controls_lost', 'The desktop connection fell behind. Input stopped.');
        }
        return;
      }
    },
    stopBarTask(id) {
      if (!id || armed?.id === id) armed = null;
      if ([...leases.values()].some(lease => lease.interactive && !lease.ended && (!id || id === lease.controlId))) {
        stop('bar_closed', id ? 'Computer Use stopped.' : 'The floating bar closed. Computer Use stopped.');
      }
    },
    barInteraction() {
      for (const lease of leases.values()) {
        if (!lease.ended && lease.interactive && !lease.busy) lease.task?.barInteraction?.();
      }
    },
    syncBarVisibility() {
      syncPrimaryBanner();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stop('app_shutdown', 'The desktop app is shutting down.'); hide(true);
      clearInterval(watchdog);
      for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.removeListener(event, reconcile);
      powerMonitor.removeListener('suspend', onSuspend);
      powerMonitor.removeListener('lock-screen', onLock);
      server.close();
      server.closeAllConnections();
      try {
        if (JSON.parse(fs.readFileSync(descriptorPath, 'utf8')).token === token) fs.unlinkSync(descriptorPath);
      } catch { /* Another desktop process may already own the descriptor. */ }
    },
  };
};
