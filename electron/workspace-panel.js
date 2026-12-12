const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const { randomUUID } = require('crypto');
const { dataRoot } = require('./storage-layout');
const { observeWorkspaceBrowserLifecycle } = require('./workspace-browser-lifecycle');

// Applied once per document by Chromium. No page script, polling, or scroll
// handlers are needed, and the media queries follow the native app theme.
const browserScrollbarCSS = `
  @media (forced-colors: none) {
    :root { --eterx-browser-thumb:rgba(0,0,0,.24); --eterx-browser-thumb-hover:rgba(0,0,0,.38); }
    @media (prefers-color-scheme: dark) {
      :root { --eterx-browser-thumb:rgba(255,255,255,.28); --eterx-browser-thumb-hover:rgba(255,255,255,.44); }
    }
    * { scrollbar-color:auto !important; scrollbar-width:auto !important; }
    ::-webkit-scrollbar { width:9px !important; height:9px !important; background:transparent !important; }
    ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background:transparent !important; border:0 !important; }
    ::-webkit-scrollbar-thumb { background:var(--eterx-browser-thumb) !important; border:2px solid transparent !important; background-clip:padding-box !important; border-radius:999px !important; min-height:32px !important; min-width:32px !important; box-shadow:none !important; }
    ::-webkit-scrollbar-thumb:hover, ::-webkit-scrollbar-thumb:active { background-color:var(--eterx-browser-thumb-hover) !important; }
    ::-webkit-scrollbar-button { display:none !important; width:0 !important; height:0 !important; }
    @media (pointer:coarse) { ::-webkit-scrollbar { width:12px !important; height:12px !important; } }
  }
`;

// Remote pages have their own sandboxed renderer and no EterX preload/IPC.
exports.registerWorkspacePanel = ({ ipcMain, app, getWindow }) => {
  const { WebContentsView, BaseWindow, BrowserWindow, session, Menu, nativeTheme, clipboard, net } = require('electron');
  const browsers = new Map();
  const streamWindows = new Map();
  const suggestionRequests = new Map();
  const observedWindows = new WeakSet();
  let browserSession;
  const authorize = event => {
    const window = getWindow(event);
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Workspace access is unavailable.');
    return window;
  };
  const safeURL = input => {
    const value = String(input || '').trim();
    if (value === 'about:blank') return value;
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Enter a web address without login credentials.');
    }
    return url.href;
  };
  const hide = entry => {
    if (!entry?.attached) return;
    if (!entry.window.isDestroyed()) entry.window.contentView.removeChildView(entry.view);
    entry.attached = false;
  };
  const ownedBrowser = (window, id) => {
    const entry = browsers.get(id);
    return entry?.window === window ? entry : undefined;
  };
  const close = entry => {
    if (!entry) return;
    suggestionRequests.get(entry.id)?.abort();
    suggestionRequests.delete(entry.id);
    if (entry.pip && !entry.pip.isDestroyed()) entry.pip.close();
    hide(entry);
    browsers.delete(entry.id);
    if (!entry.view.webContents.isDestroyed()) {
      try { if (entry.view.webContents.debugger.isAttached()) entry.view.webContents.debugger.detach(); } catch {}
      entry.view.webContents.close();
    }
  };
  const sendBrowserCommand = (entry, method, params = {}) => {
    const tail = entry.debuggerTail || Promise.resolve();
    const next = tail.then(async () => {
      const contents = entry.view.webContents;
      if (contents.isDestroyed()) throw new Error('This browser tab is closed.');
      const debuggerApi = contents.debugger;
      if (!debuggerApi.isAttached()) debuggerApi.attach('1.3');
      return debuggerApi.sendCommand(method, params);
    });
    entry.debuggerTail = next.catch(() => {});
    return next;
  };
  // Keep the emulated CSS viewport stable while fitting its output into the panel or pop-out.
  const layoutBrowser = (entry, bounds = entry.bounds) => {
    if (!bounds) return Promise.resolve();
    entry.bounds = bounds;
    const metrics = entry.metrics;
    if (!metrics) {
      entry.view.setBounds(bounds);
      return Promise.resolve();
    }
    const scale = Math.min(bounds.width / metrics.width, bounds.height / metrics.height, 1);
    const width = Math.max(1, Math.round(metrics.width * scale));
    const height = Math.max(1, Math.round(metrics.height * scale));
    entry.view.setBounds({
      x: bounds.x + Math.floor((bounds.width - width) / 2),
      y: bounds.y + Math.floor((bounds.height - height) / 2), width, height,
    });
    if (entry.scale === scale) return Promise.resolve();
    entry.scale = scale;
    return sendBrowserCommand(entry, 'Emulation.setDeviceMetricsOverride', {
      ...metrics, screenWidth: metrics.width, screenHeight: metrics.height, scale,
    }).catch(error => { entry.scale = undefined; throw error; });
  };
  const resizeBrowser = (entry, bounds) => {
    void layoutBrowser(entry, bounds).catch(() => {
      if (!entry.view.webContents.isDestroyed()) emit(entry);
    });
  };
  const cleanup = window => {
    for (const entry of browsers.values()) if (!window || entry.window === window) close(entry);
    for (const item of streamWindows.values()) {
      if ((!window || item.parent === window) && !item.window.isDestroyed()) item.window.close();
    }
  };
  const suspend = window => {
    for (const entry of browsers.values()) {
      if (entry.window !== window) continue;
      hide(entry);
      if (entry.pip && !entry.pip.isDestroyed()) entry.pip.hide();
    }
    for (const item of streamWindows.values()) {
      if (item.parent === window && !item.window.isDestroyed()) item.window.hide();
    }
  };
  // Electron 30 exposes navigationHistory for inspecting entries only. The
  // navigation methods moved from webContents onto that object in later versions.
  const navigation = wc => typeof wc.navigationHistory?.canGoBack === 'function' ? wc.navigationHistory : wc;
  const snapshot = entry => {
    const wc = entry.view.webContents;
    const history = navigation(wc);
    return { id: entry.id, zoom: wc.getZoomFactor(), colorScheme: entry.colorScheme || 'system',
      preset: entry.preset || 'desktop', url: wc.getURL().startsWith('chrome-error:') ? entry.requestedUrl || '' : wc.getURL(), title: wc.getTitle(), favicon: entry.favicon || '', loading: wc.isLoading(), canGoBack: history.canGoBack(), canGoForward: history.canGoForward(), error: entry.error || '' };
  };
  const emit = entry => {
    const { window } = entry;
    if (window.isDestroyed() || window.webContents.isDestroyed() || entry.view.webContents.isDestroyed()) return;
    window.webContents.send('workspace-browser-event', snapshot(entry));
  };
  function prepare(window) {
    if (!browserSession) {
      browserSession = session.fromPartition('persist:eterx-workspace-browser');
      browserSession.setPermissionCheckHandler(() => false);
      browserSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      // Chromium/Electron owns the native Save dialog for downloads.
    }
    if (!observedWindows.has(window)) {
      observedWindows.add(window);
      observeWorkspaceBrowserLifecycle(window, { suspend, release: cleanup });
    }
    return browserSession;
  }
  ipcMain.handle('workspace-browser-create', (event, id, theme = 'dark') => {
    const window = authorize(event);
    if (typeof id !== 'string' || id.length > 160) throw new Error('Invalid browser tab.');
    const existing = browsers.get(id);
    if (existing) {
      if (existing.window !== window) throw new Error('This browser tab belongs to a different window.');
      return snapshot(existing);
    }
    if (browsers.size >= 12) throw new Error('Close a browser tab before opening another (12 tabs maximum).');
    const browsing = prepare(window);
    nativeTheme.themeSource = theme === 'light' ? 'light' : 'dark';
    const view = new WebContentsView({ webPreferences: { session: browsing, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: true, navigateOnDragDrop: false } });
    const entry = { id, view, window, attached: false, error: '' };
    view.setBackgroundColor(theme === 'light' ? '#ffffff' : '#111111');
    browsers.set(id, entry);
    const wc = view.webContents;
    // Retain Chromium's real identity while removing the app-specific suffix.
    wc.setUserAgent(wc.getUserAgent().replace(/\s(?:Electron|eterx|EterX)\/[\w.-]+/g, ''));
    wc.on('dom-ready', () => {
      if (entry.zoom) wc.setZoomFactor(entry.zoom);
      void wc.insertCSS(browserScrollbarCSS, { cssOrigin: 'user' }).catch(() => {}); });
    for (const eventName of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) wc.on(eventName, () => emit(entry));
    wc.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => { if (isMainFrame) {
      if (/^https?:/.test(_url)) entry.requestedUrl = _url;
      entry.error = '';
      if (!isInPlace) entry.favicon = '';
    } });
    wc.on('page-favicon-updated', (_event, icons) => { entry.favicon = icons.find(icon => /^https?:\/\//i.test(icon)) || ''; emit(entry); });
    wc.on('did-fail-load', (_event, code, description, _url, mainFrame) => { if (mainFrame && code !== -3) { entry.error = description; emit(entry); } });
    wc.on('render-process-gone', () => { entry.error = 'This page stopped responding. Reload to recover.'; emit(entry); });
    wc.on('will-navigate', (event, url) => { try { safeURL(url); } catch { event.preventDefault(); } });
    wc.on('will-redirect', (event, url) => { try { safeURL(url); } catch { event.preventDefault(); } });
    wc.setWindowOpenHandler(({ url }) => {
      try { window.webContents.send('workspace-browser-event', { id, openUrl: safeURL(url) }); } catch { /* Unsupported external protocols stay blocked. */ }
      return { action: 'deny' };
    });
    wc.on('context-menu', (_event, params) => {
      const template = [];
      // Target the page explicitly: menu roles can act on the host renderer
      // after a native popup takes focus away from a WebContentsView.
      const editItem = (label, method, enabled = true) => ({ label, enabled, click: () => { if (!wc.isDestroyed()) wc[method](); } });
      if (params.isEditable) template.push(editItem('Undo', 'undo', params.editFlags.canUndo), editItem('Redo', 'redo', params.editFlags.canRedo), { type: 'separator' }, editItem('Cut', 'cut', params.editFlags.canCut), editItem('Copy', 'copy', params.editFlags.canCopy), editItem('Paste', 'paste', params.editFlags.canPaste), editItem('Select all', 'selectAll'));
      else if (params.selectionText) template.push(editItem('Copy', 'copy'));
      if (params.linkURL) template.push({ label: 'Open link in new tab', click: () => { try { window.webContents.send('workspace-browser-event', { id, openUrl: safeURL(params.linkURL) }); } catch {} } });
      if (params.linkURL) template.push({ label: 'Copy link address', click: () => clipboard.writeText(params.linkURL) });
      if (params.srcURL && params.mediaType === 'image') template.push({ label: 'Save image as…', click: () => { if (!wc.isDestroyed()) wc.downloadURL(params.srcURL); } });
      template.push({ label: 'Inspect element', click: () => wc.inspectElement(params.x, params.y) });
      Menu.buildFromTemplate(template).popup({ window: entry.pip || window });
    });
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const primary = process.platform === 'darwin' ? input.meta : input.control;
      const key = input.key.toLowerCase();
      if (primary && !input.alt && key === 'l' && !entry.pip) {
        event.preventDefault(); window.webContents.focus();
        window.webContents.send('workspace-browser-event', { id, focusAddress: true });
      } else if ((primary && !input.alt && key === 'r') || key === 'f5') {
        event.preventDefault(); entry.error = '';
        if (input.shift) wc.reloadIgnoringCache(); else wc.reload();
      } else if (input.alt && !primary && (key === 'arrowleft' || key === 'arrowright')) {
        event.preventDefault();
        const history = navigation(wc);
        if (key === 'arrowleft' && history.canGoBack()) history.goBack();
        if (key === 'arrowright' && history.canGoForward()) history.goForward();
      }
    });
    return snapshot(entry);
  });
  ipcMain.handle('workspace-browser-command', async (event, id, command, value) => {
    const entry = ownedBrowser(authorize(event), id);
    if (!entry || entry.view.webContents.isDestroyed()) throw new Error('This browser tab is closed.');
    const wc = entry.view.webContents;
    const history = navigation(wc);
    if (command === 'navigate') {
      const url = safeURL(value);
      entry.error = '';
      entry.requestedUrl = url;
      void wc.loadURL(url).catch(() => {});
    }
    else if (command === 'back' && history.canGoBack()) history.goBack();
    else if (command === 'forward' && history.canGoForward()) history.goForward();
    else if (command === 'reload') {
      entry.error = '';
      if (value === true) wc.reloadIgnoringCache(); else wc.reload();
    }
    else if (command === 'stop') wc.stop();
    else if (command === 'inspect') {
      await entry.debuggerTail;
      if (wc.debugger.isAttached()) wc.debugger.detach();
      wc.openDevTools({ mode: 'detach' });
    }
    else if (command === 'focus') wc.focus();
    else if (command === 'zoom') {
      entry.zoom = Math.max(0.25, Math.min(2.5, Number(value) || 1));
      wc.setZoomFactor(entry.zoom);
    } else if (command === 'colorScheme' && ['light', 'dark', 'system'].includes(value)) {
      await sendBrowserCommand(entry, 'Emulation.setEmulatedMedia', {
        features: value === 'system' ? [] : [{ name: 'prefers-color-scheme', value }],
      });
      entry.colorScheme = value;
    } else if (command === 'deviceMetrics') {
      const previous = entry.metrics;
      entry.scale = undefined;
      entry.metrics = value ? {
        width: Math.max(320, Math.min(2560, Math.round(Number(value.width)) || 1280)),
        height: Math.max(240, Math.min(1600, Math.round(Number(value.height)) || 800)),
        deviceScaleFactor: Math.max(1, Math.min(3, Number(value.deviceScaleFactor) || 1)),
        mobile: Boolean(value.mobile),
      } : undefined;
      try {
        if (!value) await sendBrowserCommand(entry, 'Emulation.clearDeviceMetricsOverride');
        await layoutBrowser(entry);
        await sendBrowserCommand(entry, 'Emulation.setTouchEmulationEnabled', { enabled: Boolean(value?.mobile) });
        entry.preset = value?.preset || 'desktop';
      } catch (error) {
        entry.metrics = previous;
        entry.scale = undefined;
        if (!previous) await sendBrowserCommand(entry, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
        await layoutBrowser(entry).catch(() => {});
        throw error;
      }
    } else if (command === 'find' && typeof value === 'string' && value.trim()) {
      const text = value.trim().slice(0, 500);
      wc.findInPage(text, { findNext: text !== entry.findText });
      entry.findText = text;
    } else if (command === 'clearFind') {
      wc.stopFindInPage('clearSelection');
      entry.findText = undefined;
    } else if (command === 'clearSiteData') {
      const origin = new URL(wc.getURL()).origin;
      if (origin === 'null' || origin !== value) throw new Error('The site changed. Confirm the address again.');
      await sendBrowserCommand(entry, 'Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
      if (new URL(wc.getURL()).origin === origin) wc.reloadIgnoringCache();
    }
    return snapshot(entry);
  });

  ipcMain.handle('workspace-browser-pick-element', async (event, id) => {
    const entry = ownedBrowser(authorize(event), id);
    const wc = entry?.view.webContents;
    if (!wc || wc.isDestroyed()) throw new Error('Open a page before annotating.');
    const url = wc.getURL();
    wc.focus();
    const picked = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: `new Promise(resolve => {
      window.__eterxCancelSelection?.();
      const abort = new AbortController();
      const options = { capture: true, signal: abort.signal };
      const outline = document.createElement('div');
      outline.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #34d3eb;background:#34d3eb28;border-radius:3px;';
      document.documentElement.append(outline);
      let start;
      const mark = rect => Object.assign(outline.style, {
        left: rect.x + 'px', top: rect.y + 'px', width: rect.width + 'px', height: rect.height + 'px',
      });
      const region = (a, b) => ({ x: Math.min(a.x,b.x), y: Math.min(a.y,b.y),
        width: Math.abs(a.x-b.x), height: Math.abs(a.y-b.y) });
      const point = event => ({ x: event.clientX, y: event.clientY });
      const stop = event => { event.preventDefault(); event.stopImmediatePropagation(); };
      const finish = result => {
        clearTimeout(timer);
        abort.abort();
        outline.remove();
        window.__eterxCancelSelection = undefined;
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), 45_000);
      window.__eterxCancelSelection = () => finish(null);
      window.addEventListener('pointermove', event => {
        const element = document.elementFromPoint(event.clientX, event.clientY);
        if (start) { stop(event); mark(region(start, point(event))); }
        else if (element) mark(element.getBoundingClientRect());
      }, options);
      window.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0) return;
        stop(event);
        start = point(event);
      }, options);
      window.addEventListener('pointerup', event => {
        if (!start) return;
        stop(event);
        let bounds = region(start, point(event));
        let annotation = 'Selected page region';
        if (bounds.width < 5 || bounds.height < 5) {
          const element = document.elementFromPoint(event.clientX, event.clientY);
          if (!element) return finish(null);
          bounds = element.getBoundingClientRect().toJSON();
          const selector = element.id ? '#' + CSS.escape(element.id) : element.tagName.toLowerCase();
          const label = (element.getAttribute('aria-label') || element.innerText || '').trim().slice(0, 100);
          annotation = 'Selected ' + selector + (label ? ' (' + label + ')' : '');
        }
        window.addEventListener('click', stop, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', stop, true), 0);
        finish({ bounds, annotation, width: window.innerWidth, height: window.innerHeight });
      }, options);
      window.addEventListener('keydown', event => {
        if (event.key === 'Escape') { stop(event); finish(null); }
      }, options);
    })` }]);
    if (!picked || wc.isDestroyed() || wc.getURL() !== url) return null;
    const image = await wc.capturePage();
    const size = image.getSize();
    const { bounds } = picked;
    const sx = size.width / picked.width;
    const sy = size.height / picked.height;
    const x = Math.max(0, Math.floor(bounds.x * sx));
    const y = Math.max(0, Math.floor(bounds.y * sy));
    const width = Math.min(size.width, Math.ceil((bounds.x + bounds.width) * sx)) - x;
    const height = Math.min(size.height, Math.ceil((bounds.y + bounds.height) * sy)) - y;
    if (width < 1 || height < 1) throw new Error('Select a visible region of the page.');
    const crop = image.crop({ x, y, width, height });
    const dir = path.join(dataRoot(), 'browser-captures');
    await fs.mkdir(dir, { recursive: true });
    const filename = 'preview-selection-' + randomUUID() + '.png';
    const filePath = path.join(dir, filename);
    await fs.writeFile(filePath, crop.toPNG());
    return { url, filename, filePath, dataUrl: crop.toDataURL(), annotation: picked.annotation };
  });

  ipcMain.handle('workspace-browser-pip-open', async (event, id, chatId) => {
    const parent = authorize(event);
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(id)) throw new Error('Invalid browser tab.');
    if (chatId !== undefined) {
      if (typeof chatId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(chatId)) throw new Error('Invalid preview chat.');
      const existing = streamWindows.get(id);
      if (existing?.parent === parent && !existing.window.isDestroyed()) {
        existing.window.show();
        existing.window.focus();
        return;
      }
      if (existing) throw new Error('This preview is open in another EterX window.');
      const url = new URL('/preview-window', parent.webContents.getURL());
      url.search = new URLSearchParams({ chatId, previewId: id });
      const pip = new BrowserWindow({
        width: 480, height: 360, minWidth: 290, minHeight: 210, alwaysOnTop: true,
        autoHideMenuBar: true, title: 'EterX browser preview', show: false,
        webPreferences: { session: parent.webContents.session, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      streamWindows.set(id, { parent, window: pip });
      pip.setMenuBarVisibility(false);
      pip.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      pip.webContents.on('will-navigate', navigation => navigation.preventDefault());
      pip.once('closed', () => {
        streamWindows.delete(id);
        if (!parent.isDestroyed()) parent.webContents.send('workspace-browser-event', { id, pipClosed: true });
      });
      try {
        await pip.loadURL(url.href);
        pip.show();
      } catch (error) {
        if (!pip.isDestroyed()) pip.close();
        throw error;
      }
      return;
    }

    const entry = ownedBrowser(parent, id);
    if (!entry || entry.view.webContents.isDestroyed()) throw new Error('This browser tab is closed.');
    if (entry.pip && !entry.pip.isDestroyed()) {
      entry.pip.show();
      entry.pip.focus();
      return;
    }
    hide(entry);
    const pip = new BaseWindow({
      width: 480, height: 360, minWidth: 280, minHeight: 190,
      alwaysOnTop: true, title: entry.view.webContents.getTitle() || 'Browser preview',
    });
    entry.pip = pip;
    const layout = () => {
      const [width, height] = pip.getContentSize();
      resizeBrowser(entry, { x: 0, y: 0, width, height });
    };
    pip.on('resize', layout);
    pip.contentView.addChildView(entry.view);
    layout();
    pip.once('close', () => pip.contentView.removeChildView(entry.view));
    pip.once('closed', () => {
      entry.pip = undefined;
      if (!parent.isDestroyed()) parent.webContents.send('workspace-browser-event', { id, pipClosed: true });
    });
    pip.show();
  });
  ipcMain.handle('workspace-browser-pip-close', (event, id) => {
    const parent = authorize(event);
    const entry = ownedBrowser(parent, id);
    if (entry?.pip && !entry.pip.isDestroyed()) entry.pip.close();
    const stream = streamWindows.get(id);
    if (stream?.parent === parent && !stream.window.isDestroyed()) stream.window.close();
  });

  ipcMain.on('workspace-browser-bounds', (event, id, rect, source = 'panel') => {
    let window;
    try { window = authorize(event); } catch { return; }
    const entry = ownedBrowser(window, id);
    if (!entry || entry.pip || !['panel', 'mini'].includes(source)) return;
    if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) {
      if (entry.surface === source) hide(entry);
      return;
    }
    entry.surface = source;
    const zoom = window.webContents.getZoomFactor();
    const [width, height] = window.getContentSize();
    // Round inward: the native page must not paint over the DOM divider at
    // fractional application zoom or while the split pane is being resized.
    const x = Math.max(0, Math.min(width, Math.ceil(rect.x * zoom)));
    const y = Math.max(0, Math.min(height, Math.ceil(rect.y * zoom)));
    const right = Math.min(width, Math.floor((rect.x + rect.width) * zoom));
    const bottom = Math.min(height, Math.floor((rect.y + rect.height) * zoom));
    const bounds = { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
    if (bounds.width < 1 || bounds.height < 1) { hide(entry); return; }
    for (const other of browsers.values()) if (other !== entry && other.window === window) hide(other);
    resizeBrowser(entry, bounds);
    if (!entry.attached) { window.contentView.addChildView(entry.view); entry.attached = true; }
  });
  ipcMain.handle('workspace-browser-close', (event, id) => close(ownedBrowser(authorize(event), id)));
  ipcMain.on('native-theme-set', (event, theme) => {
    try { authorize(event); } catch { return; }
    nativeTheme.themeSource = theme === 'light' ? 'light' : 'dark';
    for (const entry of browsers.values()) {
      entry.view.setBackgroundColor(theme === 'light' ? '#ffffff' : '#111111');
      const wc = entry.view.webContents;
      if (wc.isDestroyed()) continue;
      // YouTube's initial appearance can be baked into the document even when
      // Chromium's media preference changes. Update the page's DOM theme
      // marker in place, without navigating or changing account preferences.
      let host = '';
      try { host = new URL(wc.getURL()).hostname; } catch {}
      if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
        void wc.executeJavaScript(`document.documentElement.toggleAttribute('dark', ${theme !== 'light'}); document.documentElement.style.colorScheme = ${JSON.stringify(theme === 'light' ? 'light' : 'dark')};`).catch(() => {});
      }
    }
  });
  ipcMain.handle('workspace-browser-preview', async (event, id) => {
    const entry = ownedBrowser(authorize(event), id);
    if (!entry || entry.view.webContents.isDestroyed()) return null;
    const screenshot = await entry.view.webContents.capturePage();
    return screenshot.isEmpty() ? null : screenshot.toDataURL();
  });
  ipcMain.handle('workspace-browser-capture', async (event, id) => {
    const entry = ownedBrowser(authorize(event), id);
    if (!entry || entry.view.webContents.isDestroyed() || !entry.view.webContents.getURL()) throw new Error('Open a page before taking a screenshot.');
    const screenshot = await entry.view.webContents.capturePage();
    if (screenshot.isEmpty()) throw new Error('The page has not finished drawing. Try again.');
    const directory = path.join(dataRoot(), 'browser-captures');
    await fs.mkdir(directory, { recursive: true });
    const filename = `browser-${Date.now()}-${randomUUID()}.png`;
    const filePath = path.join(directory, filename);
    await fs.writeFile(filePath, screenshot.toPNG());
    clipboard.writeImage(screenshot);
    return { filePath, filename, dataUrl: screenshot.toDataURL(), url: entry.view.webContents.getURL() };
  });
  const suggestionCache = new Map();
  ipcMain.handle('workspace-browser-suggest', async (event, id, query) => {
    if (!ownedBrowser(authorize(event), id)) return [];
    suggestionRequests.get(id)?.abort();
    const input = String(query || '').trim().slice(0, 160);
    if (input.length < 2 || /[/:\\]/.test(input)) return [];
    const cached = suggestionCache.get(input);
    if (cached && Date.now() - cached.at < 300000) return cached.items;
    const abort = new AbortController(); suggestionRequests.set(id, abort);
    const timer = setTimeout(() => abort.abort(), 2500);
    try {
      const response = await net.fetch(`https://suggestqueries.google.com/complete/search?client=firefox&q=${encodeURIComponent(input)}`, { signal: abort.signal });
      if (!response.ok) return [];
      const result = await response.json();
      const items = Array.isArray(result[1]) ? result[1].filter(item => typeof item === 'string').slice(0, 6) : [];
      if (suggestionCache.size >= 100) suggestionCache.delete(suggestionCache.keys().next().value);
      suggestionCache.set(input, { at: Date.now(), items }); return items;
    } catch { return []; }
    finally { clearTimeout(timer); if (suggestionRequests.get(id) === abort) suggestionRequests.delete(id); }
  });
  app.on('will-quit', () => cleanup());
  require('./workspace-files').registerWorkspaceFiles({ ipcMain, app, authorize });

  ipcMain.handle('workspace-folder-root', async (event, options = {}) => {
    authorize(event);
    const candidates = [options.workspacePath, ...(Array.isArray(options.candidates) ? options.candidates.slice(0, 24) : [])].filter(p => typeof p === 'string' && path.isAbsolute(p));
    for (const candidate of candidates) {
      try {
        const stat = await fs.stat(candidate);
        let directory = stat.isDirectory() ? candidate : path.dirname(candidate);
        if (candidate === options.workspacePath) return directory;
        const fallback = directory;
        for (let depth = 0; depth < 10; depth++) {
          const markers = await Promise.all(['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', '.git'].map(name => fs.access(path.join(directory, name)).then(() => true, () => false)));
          if (markers.some(Boolean)) return directory;
          const parent = path.dirname(directory);
          if (parent === directory) break;
          directory = parent;
        }
        return fallback;
      } catch { /* Try the next path recorded by the agent. */ }
    }
    return os.homedir();
  });
  ipcMain.handle('workspace-folder-roots', (event, options) => {
    authorize(event);
    return require('./workspace-roots').resolveWorkspaceRoots(options);
  });
  ipcMain.handle('workspace-folder-list', async (event, directory, offset = 0, showHidden = false) => {
    authorize(event);
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('Choose a folder first.');
    const items = (await fs.readdir(directory, { withFileTypes: true }))
      .filter(item => showHidden || (!item.name.startsWith('.') && !['node_modules', '__pycache__'].includes(item.name)));
    const entries = await Promise.all(items.map(async item => {
      const filePath = path.join(directory, item.name);
      // stat follows Unix symlinks and Windows directory junctions. Broken
      // links remain visible as files so one link cannot break the listing.
      const isDirectory = item.isDirectory() || (item.isSymbolicLink() && await fs.stat(filePath).then(stat => stat.isDirectory(), () => false));
      return { name: item.name, path: filePath, type: isDirectory ? 'directory' : 'file' };
    }));
    entries.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name, undefined, { numeric: true }));
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    return { entries: entries.slice(start, start + 300), more: start + 300 < entries.length };
  });
};
