import { randomUUID } from 'crypto';
import fs from 'fs-extra';
import path from 'path';
import type { CDPSession, Dialog, FileChooser, Locator, Page } from 'playwright-core';
import { PreviewRecording } from './recording';
import { getEterxWorkspaceDir } from '../agent/storage-paths';
import {
  PreviewColorScheme,
  PreviewConsoleEntry,
  PreviewDialogInfo,
  PreviewDownloadEntry,
  PreviewElementNotFoundError,
  PreviewNetworkEntry,
  PreviewPointerState,
  PreviewRecordingResult,
  PreviewSelectMenuEvent,
  PreviewSnapshotNode,
  PreviewSnapshotResult,
  PreviewTimelineEntry,
  PreviewViewportSetting,
} from './contracts';

interface AriaSnapshotNode {
  ref?: string;
  role: string;
  name?: string;
  text?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean | 'mixed';
  expanded?: boolean;
  selected?: boolean;
  level?: number;
  box?: PreviewSnapshotNode['bounds'];
  children?: AriaSnapshotNode[];
}

export type StoredPreviewDownload = PreviewDownloadEntry & { savedPath: string };

export interface ServerBrowserPageCallbacks {
  onNavState: (state: {
    url: string;
    title: string;
    faviconUrl?: string;
    canGoBack: boolean;
    canGoForward: boolean;
    loading: boolean;
    errorMessage?: string;
  }) => void;
  onPointer: (pointer: PreviewPointerState) => void;
  onFrame: (jpegBytes: Buffer, width: number, height: number) => void;
  onDialog: (dialog: PreviewDialogInfo | undefined) => void;
  onSelectMenu: (menu: PreviewSelectMenuEvent) => void;
  onFileChooser: (info: { previewId: string; multiple: boolean; suggestedName?: string }) => void;
  onDownload: (entry: PreviewDownloadEntry) => void;
}

const MAX_CONSOLE_ENTRIES = 120;
const MAX_NETWORK_ENTRIES = 150;
const MAX_TIMELINE_ENTRIES = 80;
const SCREENCAST_STILL_RECOVERY_MS = 260;

/**
 * Per-tab wrapper managing Playwright Page + CDP screencast + generational
 * aria-ref accessibility snapshots + human/agent input parity.
 */
export class ServerBrowserPage {
  readonly previewId: string;
  readonly page: Page;
  private cdp: CDPSession | null = null;
  private cdpConnection: Promise<CDPSession> | null = null;
  private commandTail: Promise<unknown> = Promise.resolve();
  private screencastTail: Promise<unknown> = Promise.resolve();
  private readonly callbacks: ServerBrowserPageCallbacks;

  private viewport: PreviewViewportSetting;
  private zoom = 1;

  private snapshotGeneration = 0;
  private refMap = new Map<string, { locator: string; node: PreviewSnapshotNode }>();

  private consoleLogs: PreviewConsoleEntry[] = [];
  private networkLog: PreviewNetworkEntry[] = [];
  private timeline: PreviewTimelineEntry[] = [];
  private downloads = new Map<string, StoredPreviewDownload>();

  private activeDialogObj: Dialog | null = null;
  private activeDialogInfo: PreviewDialogInfo | undefined;
  private pendingFileChooser: FileChooser | null = null;
  private pendingDialogListeners = new Set<() => void>();
  private readonly pressedKeys = new Set<string>();
  private readonly pressedButtons = new Set<'left' | 'right' | 'middle'>();
  private touchActive = false;
  private navRevision = 0;
  private requestedUrl = '';
  private navigationError: string | undefined;
  private stopping = false;

  private screencastSubscribers = 0;
  private screencastRunning = false;
  private stillRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private frameEpoch = 0;
  private initialStill?: Promise<Buffer | null>;
  private lastFrameBuffer: Buffer | null = null;
  private lastFrameWidth = 1280;
  private lastFrameHeight = 800;

  private recording: PreviewRecording | null = null;
  private closed = false;

  constructor(
    previewId: string,
    page: Page,
    viewport: PreviewViewportSetting,
    callbacks: ServerBrowserPageCallbacks,
  ) {
    this.previewId = previewId;
    this.page = page;
    this.viewport = viewport;
    this.callbacks = callbacks;
    this.bindPageEvents();
  }

  runCommand<T>(command: () => Promise<T>): Promise<T> {
    const pending = this.commandTail.then(command);
    this.commandTail = pending.catch(() => {});
    return pending;
  }

  async yieldOnDialog<T>(operation: () => Promise<T>, whenBlocked: T): Promise<T> {
    let notify: () => void = () => {};
    const dialog = new Promise<T>(resolve => { notify = () => resolve(whenBlocked); });
    this.pendingDialogListeners.add(notify);
    try {
      return await Promise.race([operation(), dialog]);
    } finally {
      this.pendingDialogListeners.delete(notify);
    }
  }

  invalidateReferences(): void {
    this.refMap.clear();
    this.snapshotGeneration++;
  }

  pendingChooser(): { multiple: boolean } | undefined {
    return this.pendingFileChooser ? { multiple: this.pendingFileChooser.isMultiple() } : undefined;
  }

  private pushConsole(entry: PreviewConsoleEntry): void {
    this.consoleLogs.push({ ...entry, text: entry.text.slice(0, 1000) });
    if (this.consoleLogs.length > MAX_CONSOLE_ENTRIES) {
      this.consoleLogs.splice(0, this.consoleLogs.length - MAX_CONSOLE_ENTRIES);
    }
  }

  private pushNetwork(entry: PreviewNetworkEntry): void {
    this.networkLog.push({ ...entry, url: entry.url.slice(0, 1000) });
    if (this.networkLog.length > MAX_NETWORK_ENTRIES) {
      this.networkLog.splice(0, this.networkLog.length - MAX_NETWORK_ENTRIES);
    }
  }

  recordAction(action: string, detail?: string): void {
    this.timeline.push({
      action,
      detail,
      url: this.safeUrl(),
      timestamp: Date.now(),
    });
    if (this.timeline.length > MAX_TIMELINE_ENTRIES) {
      this.timeline.splice(0, this.timeline.length - MAX_TIMELINE_ENTRIES);
    }
  }

  safeUrl(): string {
    try {
      const url = this.page.url?.() || 'about:blank';
      return url.startsWith('chrome-error:') ? this.requestedUrl || 'about:blank' : url;
    } catch {
      return 'about:blank';
    }
  }

  async safeTitle(): Promise<string> {
    try {
      const title = await this.page.title?.();
      return title || this.safeUrl() || 'Browser Tab';
    } catch {
      return this.safeUrl() || 'Browser Tab';
    }
  }

  private bindPageEvents(): void {
    this.page.on('console', (msg: any) => {
      try {
        const type = msg.type?.() || 'log';
        this.pushConsole({
          type: type === 'warning' ? 'warn' : (type as PreviewConsoleEntry['type']),
          text: msg.text?.() || '',
          url: msg.location?.()?.url,
          timestamp: Date.now(),
        });
      } catch {
        // Ignore broken console messages
      }
    });

    this.page.on('pageerror', (err: any) => {
      this.pushConsole({
        type: 'pageerror',
        text: err?.message || String(err),
        timestamp: Date.now(),
      });
    });

    // Chromium replaces failed main-frame URLs with chrome-error://chromewebdata/.
    // Keep the real destination, including redirects and links followed inside the page.
    this.page.on('request', request => {
      if (!request.isNavigationRequest() || !/^https?:/.test(request.url())) return;
      try {
        if (request.frame() === this.page.mainFrame()) this.requestedUrl = request.url();
      } catch { /* Some initial requests precede frame creation. */ }
    });

    this.page.on('requestfailed', (req: any) => {
      this.pushNetwork({
        method: req.method?.() || 'GET',
        url: req.url?.() || '',
        resourceType: req.resourceType?.(),
        failedText: req.failure?.()?.errorText || 'failed',
        timestamp: Date.now(),
      });
    });

    this.page.on('response', (res: any) => {
      try {
        const status = Number(res.status?.() || 0);
        if (status >= 400) {
          this.pushNetwork({
            method: res.request?.()?.method?.() || 'GET',
            url: res.url?.() || '',
            status,
            resourceType: res.request?.()?.resourceType?.(),
            timestamp: Date.now(),
          });
        }
      } catch {
        // Ignore response tracking error
      }
    });

    this.page.on('framenavigated', async (frame: any) => {
      try {
        if (frame === this.page.mainFrame?.()) {
          // Navigation invalidates older aria refs immediately
          this.invalidateReferences();
          this.pendingFileChooser = null;
          this.navigationError = undefined;
          await this.emitCurrentNavState(false);
        }
      } catch {
        // Ignore nav emit error on closing tab
      }
    });

    this.page.on('domcontentloaded', () => {
      if (this.zoom !== 1) void this.applyDocumentZoom(this.zoom).catch(() => {});
    });

    this.page.on('load', async () => {
      await this.emitCurrentNavState(false).catch(() => {});
    });

    this.page.on('dialog', (dialog) => {
      this.activeDialogObj = dialog;
      this.activeDialogInfo = {
        id: randomUUID().slice(0, 8),
        type: (dialog.type?.() || 'alert') as PreviewDialogInfo['type'],
        message: dialog.message().slice(0, 3000),
        defaultValue: dialog.defaultValue?.() || undefined,
        openedAt: Date.now(),
      };
      this.callbacks.onDialog(this.activeDialogInfo);
      for (const listener of this.pendingDialogListeners) listener();
    });

    this.page.on('filechooser', (chooser) => {
      this.pendingFileChooser = chooser;
      this.callbacks.onFileChooser({
        previewId: this.previewId,
        multiple: Boolean(chooser.isMultiple?.()),
      });
    });

    this.page.on('download', download => {
      const id = randomUUID();
      const filename = path.basename(download.suggestedFilename().replaceAll('\\', '/')).slice(0, 200) || 'download';
      const savedPath = getEterxWorkspaceDir('temp', 'preview-downloads', id);
      const entry: StoredPreviewDownload = {
        id, filename, savedPath, url: download.url(), bytes: 0, state: 'in_progress', startedAt: Date.now(),
      };
      this.publishDownload(entry);
      void (async () => {
        try {
          await fs.ensureDir(path.dirname(savedPath));
          await download.saveAs(savedPath);
          this.publishDownload({ ...entry, state: 'completed', bytes: (await fs.stat(savedPath)).size, completedAt: Date.now() });
        } catch {
          await fs.remove(savedPath).catch(() => {});
          this.publishDownload({ ...entry, state: 'failed', completedAt: Date.now() });
        }
      })();
    });

    this.page.on('close', () => {
      this.closed = true;
      void this.syncScreencast().catch(() => {});
    });
  }

  private ensureCdp(): Promise<CDPSession> {
    this.cdpConnection ??= this.page.context().newCDPSession(this.page).then(async cdp => {
      this.cdp = cdp;
      await cdp.send('Page.enable');
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      cdp.on('Page.screencastFrame', payload => {
        void cdp.send('Page.screencastFrameAck', { sessionId: payload.sessionId }).catch(() => {});
        if (this.closed || (!this.screencastSubscribers && !this.recording)) return;
        this.frameEpoch++;
        if (this.stillRecoveryTimer) {
          clearTimeout(this.stillRecoveryTimer);
          this.stillRecoveryTimer = null;
        }
        const bytes = Buffer.from(payload.data, 'base64');
        this.recording?.addFrame(bytes);
        if (this.lastFrameBuffer?.equals(bytes)) return;
        this.lastFrameBuffer = bytes;
        this.lastFrameWidth = this.viewport.width;
        this.lastFrameHeight = this.viewport.height;
        this.callbacks.onFrame(bytes, this.viewport.width, this.viewport.height);
      });
      return cdp;
    }).catch(error => {
      this.cdpConnection = null;
      throw error;
    });
    return this.cdpConnection;
  }

  private syncScreencast(restart = false): Promise<void> {
    const pending = this.screencastTail.then(async () => {
      const shouldRun = !this.closed && (this.screencastSubscribers > 0 || Boolean(this.recording));
      if (this.screencastRunning && (!shouldRun || restart)) {
        this.screencastRunning = false;
        await this.cdp?.send('Page.stopScreencast').catch(() => {});
      }
      if (!shouldRun || this.screencastRunning) return;
      const cdp = await this.ensureCdp();
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 74,
        maxWidth: 1280,
        maxHeight: 960,
        everyNthFrame: 1,
      });
      this.screencastRunning = true;
    });
    this.screencastTail = pending.catch(() => {});
    return pending;
  }

  async attachStreamSubscriber(): Promise<{ initialFrame: Buffer | null; width: number; height: number }> {
    this.screencastSubscribers += 1;
    await this.syncScreencast();
    if (!this.closed && this.screencastSubscribers && !this.lastFrameBuffer) {
      const epoch = this.frameEpoch;
      const pending = this.initialStill ??= this.captureJpegSnapshot().catch(() => null);
      const shot = await pending;
      if (this.initialStill === pending) this.initialStill = undefined;
      if (shot && !this.closed && epoch === this.frameEpoch && this.screencastSubscribers && !this.lastFrameBuffer) {
        this.lastFrameBuffer = shot;
        this.lastFrameWidth = this.viewport.width;
        this.lastFrameHeight = this.viewport.height;
      }
    }
    return {
      initialFrame: this.lastFrameBuffer,
      width: this.lastFrameWidth,
      height: this.lastFrameHeight,
    };
  }

  async detachStreamSubscriber(): Promise<void> {
    this.screencastSubscribers = Math.max(0, this.screencastSubscribers - 1);
    if (!this.screencastSubscribers) {
      this.frameEpoch++;
      this.initialStill = undefined;
      if (this.stillRecoveryTimer) clearTimeout(this.stillRecoveryTimer);
      this.stillRecoveryTimer = null;
      // A paused tab may navigate before a new viewer attaches. Do not
      // replay the previous page's frame when a fresh still is needed.
      if (!this.recording) this.lastFrameBuffer = null;
    }
    await this.syncScreencast();
  }

  private scheduleStillFrameRecovery(): void {
    if (this.closed || !this.screencastSubscribers) return;
    const epoch = ++this.frameEpoch;
    this.initialStill = undefined;
    if (this.stillRecoveryTimer) clearTimeout(this.stillRecoveryTimer);
    this.stillRecoveryTimer = setTimeout(async () => {
      this.stillRecoveryTimer = null;
      if (this.closed || this.screencastSubscribers === 0) return;
      const jpeg = await this.captureJpegSnapshot().catch(() => null);
      if (jpeg && !this.closed && epoch === this.frameEpoch && this.screencastSubscribers > 0 && !this.lastFrameBuffer?.equals(jpeg)) {
        this.lastFrameBuffer = jpeg;
        this.lastFrameWidth = this.viewport.width;
        this.lastFrameHeight = this.viewport.height;
        this.callbacks.onFrame(jpeg, this.viewport.width, this.viewport.height);
      }
    }, SCREENCAST_STILL_RECOVERY_MS);
  }

  async captureJpegSnapshot(): Promise<Buffer> {
    const raw = await this.page.screenshot({ type: 'jpeg', quality: 84, fullPage: false, scale: 'css', timeout: 2500 });
    return Buffer.from(raw);
  }

  async capturePngSnapshot(clip?: { x: number; y: number; width: number; height: number }): Promise<Buffer> {
    const raw = await this.page.screenshot({ type: 'png', clip, scale: 'css', timeout: 5000 });
    return Buffer.from(raw);
  }

  async emitCurrentNavState(loading: boolean): Promise<void> {
    const revision = ++this.navRevision;
    const url = loading && this.requestedUrl ? this.requestedUrl : this.safeUrl();
    const cdp = await this.ensureCdp();
    const [title, history, icon] = await Promise.all([
      this.safeTitle(),
      cdp.send('Page.getNavigationHistory').catch(() => null),
      this.page.evaluate(() => document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.href).catch(() => undefined),
    ]);
    if (revision !== this.navRevision || this.closed) return;
    let faviconUrl: string | undefined;
    if (icon && /^https?:\/\//i.test(icon) && new URL(icon).origin === new URL(url).origin) faviconUrl = icon;
    this.callbacks.onNavState({
      url,
      title,
      faviconUrl,
      canGoBack: Boolean(history && history.currentIndex > 0),
      canGoForward: Boolean(history && history.currentIndex < history.entries.length - 1),
      loading,
      errorMessage: this.navigationError,
    });
  }

  private async navigateWith(action: string, operation: () => Promise<unknown>, detail?: string): Promise<void> {
    this.navigationError = undefined;
    this.stopping = false;
    this.recordAction(action, detail);
    await this.emitCurrentNavState(true);
    try {
      await this.yieldOnDialog(() => operation().then(() => undefined), undefined);
    } catch (error) {
      if (!this.stopping) {
        this.navigationError = error instanceof Error ? error.message : String(error);
        throw error;
      }
    } finally {
      if (!this.activeDialogObj) await this.emitCurrentNavState(false).catch(() => {});
      this.scheduleStillFrameRecovery();
    }
  }

  async navigate(
    url: string, waitUntil: 'load' | 'domcontentloaded' | 'networkidle' = 'domcontentloaded', signal?: AbortSignal,
  ): Promise<void> {
    this.requestedUrl = url;
    await this.navigateWith('navigate', () => this.page.goto(url, { waitUntil, timeout: 20_000, signal }), url);
  }

  async goBack(): Promise<void> {
    await this.navigateWith('goBack', () => this.page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }));
  }

  async goForward(): Promise<void> {
    await this.navigateWith('goForward', () => this.page.goForward({ waitUntil: 'domcontentloaded', timeout: 15_000 }));
  }

  async stopNavigation(): Promise<void> {
    this.stopping = true;
    const cdp = await this.ensureCdp();
    await cdp.send('Page.stopLoading');
    await this.emitCurrentNavState(false);
  }

  async reload(hard = false): Promise<void> {
    await this.navigateWith('reload', async () => {
      if (hard) {
        const cdp = await this.ensureCdp();
        return cdp.send('Page.reload', { ignoreCache: true });
      }
      return this.page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 });
    });
  }

  async setViewport(viewport: PreviewViewportSetting): Promise<void> {
    if (this.recording) throw new Error('Stop recording before changing the viewport.');
    const cdp = await this.ensureCdp();
    await this.page.setViewportSize({ width: viewport.width, height: viewport.height });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width, height: viewport.height,
      screenWidth: viewport.width, screenHeight: viewport.height,
      deviceScaleFactor: viewport.deviceScaleFactor, mobile: viewport.mobile,
    });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: viewport.mobile });
    this.viewport = viewport;
    this.invalidateReferences();
    this.lastFrameBuffer = null;
    // Chromium sends a fresh frame on resize. Restarting the cast here stalls fast device changes.
    this.scheduleStillFrameRecovery();
  }

  async setColorScheme(colorScheme: PreviewColorScheme): Promise<void> {
    await this.page.emulateMedia({
      colorScheme: colorScheme === 'system' ? null : colorScheme,
    });
    this.scheduleStillFrameRecovery();
  }

  private applyDocumentZoom(zoom: number): Promise<void> {
    return this.page.evaluate(value => {
      const style = document.documentElement.style;
      if (value === 1) style.removeProperty('zoom');
      else style.setProperty('zoom', String(value), 'important');
    }, zoom);
  }

  async setZoom(zoom: number): Promise<void> {
    const next = Math.min(2.5, Math.max(0.25, zoom));
    await this.applyDocumentZoom(next);
    this.zoom = next;
    this.scheduleStillFrameRecovery();
  }

  private emitPointer(x: number, y: number, kind: PreviewPointerState['kind'], clicking = false, label?: string): void {
    this.callbacks.onPointer({
      x,
      y,
      viewportWidth: this.viewport.width,
      viewportHeight: this.viewport.height,
      clicking,
      kind,
      label,
      updatedAt: Date.now(),
    });
  }

  /**
   * Capture a compact accessibility + interactive DOM snapshot with generational
   * refs (`g{gen}_e{n}`) that resolve deterministically to locators.
   */
  async takeSnapshot(maxNodes = 180): Promise<PreviewSnapshotResult> {
    this.invalidateReferences();
    const generation = this.snapshotGeneration;
    const [raw, content, title] = await Promise.all([
      this.page.ariaSnapshotJSON({ mode: 'ai', boxes: true, timeout: 5000 }) as Promise<AriaSnapshotNode[]>,
      this.page.evaluate(() => ({
        scroll: {
          x: window.scrollX, y: window.scrollY,
          width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight,
        },
        visibleText: (document.body?.innerText || '').slice(0, 20_000),
      })),
      this.safeTitle(),
    ]);
    const nodes: PreviewSnapshotNode[] = [];
    const lines: string[] = [];
    const visit = (items: AriaSnapshotNode[], depth: number) => {
      for (const item of items) {
        if (nodes.length >= maxNodes) break;
        const ref = item.ref ? `aria-ref=g${generation}_${item.ref}` : '';
        const node: PreviewSnapshotNode = {
          ref, role: item.role, name: (item.name || item.text || '').slice(0, 160),
          value: item.value?.slice(0, 100), disabled: item.disabled, checked: item.checked,
          selected: item.selected, expanded: item.expanded, level: item.level, bounds: item.box, depth,
        };
        nodes.push(node);
        if (ref && this.snapshotGeneration === generation) {
          this.refMap.set(ref, { locator: `aria-ref=${item.ref}`, node });
        }
        lines.push(`${'  '.repeat(depth)}- ${node.role} ${JSON.stringify(node.name)}${ref ? ` [${ref}]` : ''}`);
        if (item.children) visit(item.children, depth + 1);
      }
    };
    if (Array.isArray(raw)) visit(raw, 0);

    return {
      previewId: this.previewId,
      generation,
      url: this.safeUrl(),
      title,
      viewport: this.viewport,
      ...content,
      treeText: lines.join('\n').slice(0, 24_000),
      nodes,
      consoleErrors: this.consoleLogs.filter(c => c.type === 'error' || c.type === 'pageerror').slice(-20),
      networkFailures: this.networkLog.slice(-20),
      recentActions: this.timeline.slice(-15),
      activeDialog: this.activeDialogInfo,
    };
  }

  private resolveLocator(target: { ref?: string; selector?: string; text?: string }): {
    locator: Locator;
    targetInfo?: PreviewSnapshotNode;
  } {
    if (target.ref) {
      const ref = target.ref.startsWith('aria-ref=') ? target.ref : `aria-ref=${target.ref}`;
      const entry = this.refMap.get(ref);
      if (!entry) throw new PreviewElementNotFoundError('That element reference is stale. Take a new preview snapshot.');
      return { locator: this.page.locator(entry.locator), targetInfo: entry.node };
    }
    if (target.selector) {
      if (/(?:^|>>)\s*aria-ref=/i.test(target.selector)) {
        if (target.selector.startsWith('aria-ref=') && !target.selector.includes('>>')) {
          return this.resolveLocator({ ref: target.selector });
        }
        throw new PreviewElementNotFoundError('Pass the snapshot element reference as ref.');
      }
      return { locator: this.page.locator(target.selector).first() };
    }
    if (target.text) return { locator: this.page.getByText(target.text).first() };
    throw new PreviewElementNotFoundError('Provide an element reference, selector, text, or coordinates.');
  }

  private async pointAtLocator(locator: Locator, kind: PreviewPointerState['kind'], clicking = false, label?: string): Promise<{ x: number; y: number } | null> {
    const box = await locator.boundingBox({ timeout: 1500 }).catch(() => null);
    if (!box) return null;
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    this.emitPointer(x, y, kind, clicking, label);
    return { x, y };
  }

  async act(action: {
    kind: 'click' | 'dblclick' | 'hover' | 'type' | 'fill' | 'press' | 'select' | 'scroll' | 'drag' | 'check' | 'uncheck';
    ref?: string;
    selector?: string;
    text?: string;
    x?: number;
    y?: number;
    toX?: number;
    toY?: number;
    toRef?: string;
    value?: string;
    key?: string;
    deltaX?: number;
    deltaY?: number;
    submit?: boolean;
  }, signal?: AbortSignal): Promise<{ ok: boolean; detail: string }> {
    signal?.throwIfAborted();
    this.recordAction(action.kind, action.ref || action.selector || action.text || action.key || '');
    const needsLocator = Boolean(action.ref || action.selector || action.text);

    if (action.kind === 'scroll') {
      const dx = action.deltaX ?? 0;
      const dy = action.deltaY ?? 480;
      if (action.ref || action.selector || action.text) {
        const { locator } = await this.resolveLocator(action);
        await locator.scrollIntoViewIfNeeded({ timeout: 5000, signal });
        await this.pointAtLocator(locator, 'scroll', false);
      } else {
        await this.page.mouse.move(action.x ?? Math.round(this.viewport.width / 2), action.y ?? Math.round(this.viewport.height / 2));
        await this.page.mouse.wheel(dx, dy);
        this.emitPointer(action.x ?? Math.round(this.viewport.width / 2), action.y ?? Math.round(this.viewport.height / 2), 'scroll');
      }
      this.scheduleStillFrameRecovery();
      return { ok: true, detail: `Scrolled (${dx}, ${dy})` };
    }

    if (action.kind === 'press' && !needsLocator) {
      const key = action.key || action.value || 'Enter';
      await this.page.keyboard.press(key);
      this.scheduleStillFrameRecovery();
      return { ok: true, detail: `Pressed ${key}` };
    }

    if (!needsLocator && typeof action.x === 'number' && typeof action.y === 'number') {
      if (action.kind === 'hover') {
        this.emitPointer(action.x, action.y, 'hover');
        await this.page.mouse.move(action.x, action.y);
        this.scheduleStillFrameRecovery();
        return { ok: true, detail: 'Hovered at the requested position' };
      }
      if (action.kind === 'click' || action.kind === 'dblclick') {
        this.emitPointer(action.x, action.y, 'click', true);
        await this.page.mouse.move(action.x, action.y);
        signal?.throwIfAborted();
        await this.page.mouse.click(action.x, action.y, { clickCount: action.kind === 'dblclick' ? 2 : 1 });
        this.scheduleStillFrameRecovery();
        return { ok: true, detail: `${action.kind} at (${action.x}, ${action.y})` };
      }
      if (action.kind === 'drag' && typeof action.toX === 'number' && typeof action.toY === 'number') {
        this.emitPointer(action.x, action.y, 'move', true);
        await this.page.mouse.move(action.x, action.y);
        signal?.throwIfAborted();
        await this.page.mouse.down();
        try {
          await this.page.mouse.move(action.toX, action.toY, { steps: 10 });
          signal?.throwIfAborted();
        } finally {
          await this.page.mouse.up();
        }
        this.emitPointer(action.toX, action.toY, 'click', false);
        this.scheduleStillFrameRecovery();
        return { ok: true, detail: `Dragged (${action.x},${action.y}) -> (${action.toX},${action.toY})` };
      }
    }

    const { locator, targetInfo } = await this.resolveLocator(action);
    await locator.scrollIntoViewIfNeeded({ timeout: 5000, signal }).catch(() => {});

    signal?.throwIfAborted();
    switch (action.kind) {
      case 'hover': {
        await this.pointAtLocator(locator, 'hover', false, targetInfo?.name);
        await locator.hover({ timeout: 10000, signal });
        break;
      }
      case 'click': {
        await this.pointAtLocator(locator, 'click', true, targetInfo?.name);
        await locator.click({ timeout: 10000, signal });
        break;
      }
      case 'dblclick': {
        await this.pointAtLocator(locator, 'click', true, targetInfo?.name);
        await locator.dblclick({ timeout: 10000, signal });
        break;
      }
      case 'fill':
      case 'type': {
        const val = action.value ?? action.text ?? '';
        await this.pointAtLocator(locator, 'type', true, targetInfo?.name);
        if (action.kind === 'fill') {
          await locator.fill(val, { timeout: 10000, signal });
        } else {
          await locator.pressSequentially(val, { timeout: 8000, signal });
        }
        if (action.submit) {
          await locator.press('Enter', { timeout: 5000, signal });
        }
        break;
      }
      case 'press': {
        const key = action.key || action.value || 'Enter';
        await this.pointAtLocator(locator, 'type', false, targetInfo?.name);
        await locator.press(key, { timeout: 10000, signal });
        break;
      }
      case 'select': {
        const val = action.value ?? '';
        await this.pointAtLocator(locator, 'click', true, targetInfo?.name);
        await locator.selectOption(val, { timeout: 10000, signal });
        break;
      }
      case 'check': {
        await this.pointAtLocator(locator, 'click', true, targetInfo?.name);
        await locator.check({ timeout: 10000, signal });
        break;
      }
      case 'uncheck': {
        await this.pointAtLocator(locator, 'click', true, targetInfo?.name);
        await locator.uncheck({ timeout: 10000, signal });
        break;
      }
      case 'drag': {
        const dest = action.toRef
          ? (await this.resolveLocator({ ref: action.toRef })).locator
          : null;
        if (!dest) throw new PreviewElementNotFoundError('Provide the destination element reference for this drag.');
        await locator.dragTo(dest, { timeout: 12000, signal });
        break;
      }
    }

    this.scheduleStillFrameRecovery();
    return { ok: true, detail: `Executed ${action.kind}${targetInfo ? ` on ${targetInfo.role} "${targetInfo.name}"` : ''}` };
  }

  async dispatchHumanMouse(evt: {
    action: 'move' | 'down' | 'up' | 'click';
    x: number;
    y: number;
    button?: 'left' | 'right' | 'middle';
    clickCount?: number;
  }): Promise<void> {
    if (this.closed) return;
    if (evt.action === 'move') {
      await this.page.mouse.move(evt.x, evt.y);
      this.scheduleStillFrameRecovery();
      return;
    }
    if (evt.action === 'down') {
      await this.page.mouse.move(evt.x, evt.y);
      const button = evt.button || 'left';
      this.pressedButtons.add(button);
      await this.page.mouse.down({ button, clickCount: evt.clickCount || 1 });
      // Intercept HTML <select> clicks so we can draw an inline HTML menu in headless canvas
      if ((evt.button || 'left') === 'left') {
        void this.probeSelectUnderCursor(evt.x, evt.y);
      }
      this.scheduleStillFrameRecovery();
      return;
    }
    if (evt.action === 'up') {
      const button = evt.button || 'left';
      this.pressedButtons.delete(button);
      await this.page.mouse.up({ button, clickCount: evt.clickCount || 1 });
      this.scheduleStillFrameRecovery();
      return;
    }
    if (evt.action === 'click') {
      await this.page.mouse.click(evt.x, evt.y, {
        button: evt.button || 'left',
        clickCount: evt.clickCount || 1,
      });
      this.scheduleStillFrameRecovery();
    }
  }

  private async probeSelectUnderCursor(x: number, y: number): Promise<void> {
    const info = await this.page
      .evaluate(
        ({ px, py }: { px: number; py: number }) => {
          const el = document.elementFromPoint(px, py);
          const sel = el?.closest('select') as HTMLSelectElement | null;
          if (!sel) return null;
          const sid = `sel_${Date.now()}`;
          sel.setAttribute('data-eterx-select', sid);
          const rect = sel.getBoundingClientRect();
          return {
            selectId: sid,
            bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
            multiple: sel.multiple,
            options: Array.from(sel.options).map((opt, idx) => ({
              index: idx,
              value: opt.value,
              label: opt.label || opt.text,
              disabled: opt.disabled,
              selected: opt.selected,
            })),
          };
        },
        { px: x, py: y },
      )
      .catch(() => null);

    if (info && info.options.length > 0) {
      this.callbacks.onSelectMenu({
        previewId: this.previewId,
        ...info,
      });
    }
  }

  async chooseSelectOption(selectId: string, selectedIndices: number[]): Promise<void> {
    await this.page
      .evaluate(
        ({ sid, indices }: { sid: string; indices: number[] }) => {
          const sel = document.querySelector(`select[data-eterx-select="${CSS.escape(sid)}"]`) as HTMLSelectElement | null;
          if (!sel) return;
          const set = new Set(indices);
          Array.from(sel.options).forEach((opt, idx) => {
            opt.selected = set.has(idx);
          });
          sel.dispatchEvent(new Event('input', { bubbles: true }));
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        },
        { sid: selectId, indices: selectedIndices },
      )
      .catch(() => {});
    this.scheduleStillFrameRecovery();
  }

  async dispatchHumanWheel(deltaX: number, deltaY: number, x?: number, y?: number): Promise<void> {
    if (this.closed) return;
    if (typeof x === 'number' && typeof y === 'number') {
      await this.page.mouse.move(x, y).catch(() => {});
    }
    await this.page.mouse.wheel(deltaX, deltaY);
    this.scheduleStillFrameRecovery();
  }

  async dispatchHumanKey(evt: {
    action: 'down' | 'up' | 'press';
    key: string;
  }): Promise<void> {
    if (this.closed) return;
    if (evt.action === 'down') {
      this.pressedKeys.add(evt.key);
      await this.page.keyboard.down(evt.key).catch(() => this.pressedKeys.delete(evt.key));
    } else if (evt.action === 'up') {
      this.pressedKeys.delete(evt.key);
      await this.page.keyboard.up(evt.key).catch(() => {});
    } else {
      await this.page.keyboard.press(evt.key).catch(() => {});
    }
    this.scheduleStillFrameRecovery();
  }

  async dispatchHumanText(text: string): Promise<void> {
    if (this.closed || !text) return;
    await this.page.keyboard.insertText(text);
    this.scheduleStillFrameRecovery();
  }

  async dispatchHumanTouch(evt: {
    action: 'touchStart' | 'touchMove' | 'touchEnd';
    points: Array<{ x: number; y: number }>;
  }): Promise<void> {
    if (this.closed) return;
    this.touchActive = evt.action !== 'touchEnd';
    const cdp = await this.ensureCdp();
    await cdp
      .send('Input.dispatchTouchEvent', {
        type: evt.action,
        touchPoints: evt.points.map((pt, i) => ({ x: Math.round(pt.x), y: Math.round(pt.y), id: i })),
      })
      .catch(() => {});
    this.scheduleStillFrameRecovery();
  }

  async releaseHumanInput(): Promise<void> {
    for (const key of this.pressedKeys) await this.page.keyboard.up(key).catch(() => {});
    for (const button of this.pressedButtons) await this.page.mouse.up({ button }).catch(() => {});
    this.pressedKeys.clear();
    this.pressedButtons.clear();
    if (this.touchActive) await this.dispatchHumanTouch({ action: 'touchEnd', points: [] });
  }

  async handleFileUpload(files: { name: string; mimeType: string; buffer: Buffer }[]): Promise<void> {
    const chooser = this.pendingFileChooser;
    if (!chooser) throw new Error('Open a file chooser in this tab before uploading.');
    await chooser.setFiles(files, { timeout: 8000 });
    if (this.pendingFileChooser === chooser) this.pendingFileChooser = null;
    this.scheduleStillFrameRecovery();
  }

  async clearSiteData(origin: string): Promise<void> {
    const url = new URL(this.page.url());
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) throw new Error('The site changed. Confirm the address again.');
    const cdp = await this.ensureCdp();
    await cdp.send('Storage.clearDataForOrigin', { origin: url.origin, storageTypes: 'all' });
    await this.reload(true);
  }

  findText(text: string): Promise<boolean> {
    return this.page.evaluate(value => (window as unknown as { find(value: string): boolean }).find(value), text);
  }

  async respondToDialog(accept: boolean, promptText?: string): Promise<{ handled: boolean; message?: string }> {
    if (!this.activeDialogObj) {
      return { handled: false };
    }
    const dlg = this.activeDialogObj;
    const msg = this.activeDialogInfo?.message;
    this.activeDialogObj = null;
    this.activeDialogInfo = undefined;
    if (accept) {
      await dlg.accept(promptText).catch(() => {});
    } else {
      await dlg.dismiss().catch(() => {});
    }
    this.callbacks.onDialog(undefined);
    this.scheduleStillFrameRecovery();
    return { handled: true, message: msg };
  }

  async evaluate(expression: string): Promise<unknown> {
    this.recordAction('evaluate');
    const cdp = await this.ensureCdp();
    const result = await cdp.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true, timeout: 3000,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description?.slice(0, 1000) || result.exceptionDetails.text);
    }
    const value = result.result.value ?? null;
    if (Buffer.byteLength(JSON.stringify(value)) > 65_536) throw new Error('Preview result exceeds 64 KB. Return a smaller value.');
    return value;
  }

  async copySelection(cut: boolean): Promise<string> {
    const result = await this.page.evaluate(() => {
      const field = document.activeElement;
      if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
        if (field.type === 'password' || field.selectionStart === null || field.selectionEnd === null) {
          return { text: '', editable: false };
        }
        return {
          text: field.value.slice(field.selectionStart, field.selectionEnd).slice(0, 32_768),
          editable: !field.readOnly && !field.disabled,
        };
      }
      return { text: window.getSelection()?.toString().slice(0, 32_768) || '',
        editable: field instanceof HTMLElement && field.isContentEditable };
    });
    if (cut && result.editable && result.text) await this.page.keyboard.press('Backspace');
    return result.text;
  }

  async annotate(start: { x: number; y: number }, end: { x: number; y: number }) {
    const { width, height } = this.viewport;
    const minX = Math.floor(Math.max(0, Math.min(start.x, end.x)));
    const minY = Math.floor(Math.max(0, Math.min(start.y, end.y)));
    const maxX = Math.ceil(Math.min(width, Math.max(start.x, end.x)));
    const maxY = Math.ceil(Math.min(height, Math.max(start.y, end.y)));
    let clip = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
    let annotation = 'Selected page region';
    if (clip.width < 5 || clip.height < 5) {
      const picked = await this.page.evaluate(({ x, y }) => {
        const element = document.elementFromPoint(x, y);
        if (!element) return null;
        const bounds = element.getBoundingClientRect();
        const left = Math.max(0, Math.floor(bounds.left));
        const top = Math.max(0, Math.floor(bounds.top));
        const right = Math.min(window.innerWidth, Math.ceil(bounds.right));
        const bottom = Math.min(window.innerHeight, Math.ceil(bounds.bottom));
        let selector = element.tagName.toLowerCase();
        if (element.id) selector = '#' + CSS.escape(element.id);
        else {
          const parent = element.parentElement;
          if (parent) selector = parent.tagName.toLowerCase() + ' > ' + selector + ':nth-child(' +
            (Array.from(parent.children).indexOf(element) + 1) + ')';
        }
        const label = element.getAttribute('aria-label') || (element as HTMLElement).innerText || '';
        return { selector, label: label.trim().slice(0, 100), x: left, y: top, width: right - left, height: bottom - top };
      }, end);
      if (!picked || picked.width < 1 || picked.height < 1) throw new Error('Select a visible page element.');
      clip = { x: picked.x, y: picked.y, width: picked.width, height: picked.height };
      annotation = 'Selected ' + picked.selector + (picked.label ? ' (' + picked.label + ')' : '');
    }
    const png = await this.capturePngSnapshot(clip);
    return { annotation, dataUrl: 'data:image/png;base64,' + png.toString('base64') };
  }

  async waitFor(opts: {
    ref?: string;
    selector?: string;
    text?: string;
    urlIncludes?: string;
    timeoutMs?: number;
  }): Promise<{ matched: boolean; detail: string }> {
    const timeout = Math.min(30_000, Math.max(500, opts.timeoutMs ?? 10_000));
    if (opts.ref || opts.selector || opts.text) {
      await this.resolveLocator(opts).locator.waitFor({ state: 'visible', timeout });
      return { matched: true, detail: 'The requested element is visible.' };
    }
    if (opts.urlIncludes) {
      await this.page.waitForFunction(
        (sub: string) => location.href.includes(sub),
        opts.urlIncludes,
        { timeout },
      );
      return { matched: true, detail: `URL matched substring: ${opts.urlIncludes}` };
    }
    return this.page.waitForLoadState('networkidle', { timeout }).then(
      () => ({ matched: true, detail: 'Network idle settled' }),
      () => ({ matched: false, detail: 'Network activity did not settle before the timeout' }),
    );
  }

  private publishDownload(entry: StoredPreviewDownload): void {
    if (this.closed) {
      void fs.remove(entry.savedPath).catch(() => {});
      return;
    }
    this.downloads.set(entry.id, entry);
    const { savedPath, ...info } = entry;
    this.callbacks.onDownload(info);
  }

  async startRecording(): Promise<{ recordingId: string; startedAt: number }> {
    if (this.recording) return { recordingId: this.recording.id, startedAt: this.recording.startedAt };
    const recording = new PreviewRecording(getEterxWorkspaceDir('temp', 'preview-recordings'));
    this.recording = recording;
    try {
      await this.syncScreencast(true);
      return { recordingId: recording.id, startedAt: recording.startedAt };
    } catch (error) {
      this.recording = null;
      throw error;
    }
  }

  async stopRecording(): Promise<PreviewRecordingResult | null> {
    const recording = this.recording;
    if (!recording) return null;
    this.recording = null;
    if (!this.screencastSubscribers) this.lastFrameBuffer = null;
    await this.syncScreencast();
    const result = await recording.finish();
    if (!result) return null;
    this.publishDownload({
      id: recording.id, filename: 'preview.avi', state: 'completed', bytes: result.bytes,
      savedPath: result.path, mimeType: 'video/x-msvideo', url: this.safeUrl(),
      startedAt: recording.startedAt, completedAt: Date.now(),
    });
    return {
      recordingId: recording.id, downloadId: recording.id, filename: 'preview.avi',
      durationMs: result.durationMs, framesCaptured: result.frames,
    };
  }

  getDownload(downloadId: string): StoredPreviewDownload | null {
    return this.downloads.get(downloadId) ?? null;
  }

  async dispose(): Promise<void> {
    this.closed = true;
    if (this.stillRecoveryTimer) clearTimeout(this.stillRecoveryTimer);
    this.recording = null;
    await this.syncScreencast().catch(() => {});
    await this.cdp?.detach().catch(() => {});
    await this.page.close().catch(() => {});
    await Promise.allSettled([...this.downloads.values()].map(entry => fs.remove(entry.savedPath)));
    this.downloads.clear();
  }
}
