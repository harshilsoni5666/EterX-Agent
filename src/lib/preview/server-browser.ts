import { createHash } from 'node:crypto';
import fs from 'fs-extra';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { getEterxWorkspaceDir } from '../agent/storage-paths';
import { findPreviewChromium } from './chromium-path';
import {
  PREVIEW_VIEWPORT_PRESETS,
  PreviewColorScheme,
  PreviewOwnershipError,
  PreviewSessionSnapshot,
  PreviewUnavailableError,
  PreviewViewportSetting,
  normalizePreviewUrl,
} from './contracts';
import { getPreviewManager } from './manager';
import { ServerBrowserPage } from './server-browser-page';

export interface PreviewStreamSink {
  framesEnabled?: boolean;
  sendFrame: (jpeg: Buffer) => void;
  sendEvent: (event: Record<string, unknown>) => void;
}

interface OpenTabOptions {
  previewId?: string;
  chatId: string;
  url?: string;
  title?: string;
  viewport?: Partial<PreviewViewportSetting>;
  colorScheme?: PreviewColorScheme;
  zoom?: number;
  profileName?: string;
  incognito?: boolean;
  openedBy?: 'user' | 'agent';
  sourceTool?: string;
  agentSessionId?: string;
  reveal?: boolean;
  guard?: (previewId: string) => void;
  signal?: AbortSignal;
}

const browserOptions = {
  headless: true,
  args: ['--disable-dev-shm-usage'],
};

export class ServerBrowserService {
  private readonly pages = new Map<string, ServerBrowserPage>();
  private readonly initialPages = new WeakMap<BrowserContext, Page>();
  private readonly pendingTabs = new Map<string, Promise<ServerBrowserPage>>();
  private readonly contextKeys = new Map<string, string>();
  private readonly contexts = new Map<string, Promise<BrowserContext>>();
  private readonly closingContexts = new Map<string, Promise<void>>();
  private readonly streamSinks = new Map<string, Set<PreviewStreamSink>>();
  private readonly frameChanges = new WeakMap<PreviewStreamSink, Promise<void>>();
  private browserExecutable: Promise<string> | null = null;
  private ephemeralBrowser: Promise<Browser> | null = null;

  private resolveExecutable(): Promise<string> {
    this.browserExecutable ??= (async () => {
      const configured = process.env.ETERX_BROWSER_EXECUTABLE_PATH?.trim();
      if (configured && await fs.pathExists(configured)) return configured;
      const system = await findPreviewChromium();
      const bundled = chromium.executablePath();
      if (system) return system;
      if (await fs.pathExists(bundled)) return bundled;
      throw new PreviewUnavailableError('Install Chrome, Edge, or Playwright Chromium to open an isolated browser preview.');
    })().catch(error => {
      this.browserExecutable = null;
      throw error;
    });
    return this.browserExecutable;
  }

  private contextKey(session: PreviewSessionSnapshot): string {
    return this.contextKeys.get(session.id) ?? (session.incognito ? session.id : createHash('sha256')
      .update(JSON.stringify([session.chatId, session.profileName]))
      .digest('hex'));
  }

  private getContext(session: PreviewSessionSnapshot): Promise<BrowserContext> {
    const key = this.contextKey(session);
    const existing = this.contexts.get(key);
    if (existing) return existing;
    const pending = (async () => {
      await this.closingContexts.get(key);
      const executablePath = await this.resolveExecutable();
      const options = { acceptDownloads: true, viewport: PREVIEW_VIEWPORT_PRESETS.desktop };
      if (session.incognito) {
        this.ephemeralBrowser ??= chromium.launch({ ...browserOptions, executablePath }).then(browser => {
          browser.once('disconnected', () => { this.ephemeralBrowser = null; });
          return browser;
        }).catch(error => {
          this.ephemeralBrowser = null;
          throw error;
        });
        return (await this.ephemeralBrowser).newContext(options);
      }
      const dir = getEterxWorkspaceDir('preview_profiles', key);
      await fs.ensureDir(dir);
      const context = await chromium.launchPersistentContext(dir, { ...browserOptions, ...options, executablePath });
      const blank = context.pages().find(page => page.url() === 'about:blank');
      if (blank) this.initialPages.set(context, blank);
      return context;
    })().then(context => {
      context.once('close', () => { if (this.contexts.get(key) === pending) this.contexts.delete(key); });
      return context;
    }).catch(error => {
      if (this.contexts.get(key) === pending) this.contexts.delete(key);
      throw error;
    });
    this.contexts.set(key, pending);
    return pending;
  }

  private async closeUnusedContext(session: PreviewSessionSnapshot): Promise<void> {
    const key = this.contextKey(session);
    const manager = getPreviewManager();
    if (manager.listSessions(session.chatId).some(other => this.contextKey(other) === key)) return;
    const pending = this.contexts.get(key);
    if (!pending) return;
    this.contexts.delete(key);
    const closing = pending.then(context => context.close()).catch(() => {});
    this.closingContexts.set(key, closing);
    await closing;
    if (this.closingContexts.get(key) === closing) this.closingContexts.delete(key);
  }

  private emit(previewId: string, event: Record<string, unknown>): void {
    for (const sink of this.streamSinks.get(previewId) || []) sink.sendEvent(event);
  }

  private attachPage(session: PreviewSessionSnapshot, page: Page): ServerBrowserPage {
    const manager = getPreviewManager();
    const { id } = session;
    page.setDefaultTimeout(8000);
    const wrapper = new ServerBrowserPage(id, page, session.viewport, {
      onNavState: nav => manager.updateSession(id, {
        url: nav.url, title: nav.title, faviconUrl: nav.faviconUrl,
        canGoBack: nav.canGoBack, canGoForward: nav.canGoForward,
        navStatus: nav.errorMessage ? 'error' : nav.loading ? 'loading' : 'ready',
        errorMessage: nav.errorMessage,
      }, nav.errorMessage ? 'failed' : 'navigated'),
      onPointer: pointer => {
        manager.emitPointer(id, pointer);
        this.emit(id, { type: 'cursor', pointer });
      },
      onFrame: jpeg => {
        for (const sink of this.streamSinks.get(id) || []) {
          if (sink.framesEnabled !== false) sink.sendFrame(jpeg);
        }
      },
      onDialog: dialog => {
        manager.updateSession(id, { activeDialog: dialog });
        this.emit(id, { type: 'dialog', dialog: dialog ?? null });
      },
      onSelectMenu: menu => this.emit(id, { type: 'selectMenu', menu }),
      onFileChooser: info => this.emit(id, { type: 'fileChooser', ...info }),
      onDownload: download => this.emit(id, { type: 'download', download }),
    });
    this.pages.set(id, wrapper);
    this.contextKeys.set(id, this.contextKey(session));
    page.once('close', () => { if (this.pages.get(id) === wrapper) void this.closeTab(id); });
    page.on('popup', popup => {
      const current = manager.getSession(id);
      if (!current) { void popup.close().catch(() => {}); return; }
      try {
        const child = manager.createOrGetSession({
          chatId: current.chatId, url: popup.url(), viewport: current.viewport, openerId: id,
          openedBy: current.openedBy, agentSessionId: current.control.agentSessionId,
          profileName: current.profileName, incognito: current.incognito, reveal: current.revealed,
        });
        this.contextKeys.set(child.id, this.contextKey(session));
        const childPage = this.attachPage(child, popup);
        void childPage.emitCurrentNavState(false).catch(() => {});
      } catch {
        void popup.close().catch(() => {});
      }
    });
    return wrapper;
  }

  async openOrEnsureTab(opts: OpenTabOptions): Promise<{ session: PreviewSessionSnapshot; pageWrapper: ServerBrowserPage }> {
    const manager = getPreviewManager();
    const idleBefore = Date.now() - 30 * 60_000;
    const expired = manager.listSessions().filter(session => session.runtime === 'server' &&
      session.lastUpdatedAt < idleBefore && session.control.owner === 'unclaimed' && !session.recording &&
      !this.streamSinks.has(session.id) && session.id !== opts.previewId);
    // Close idle tabs before the registry enforces its capacity limit.
    await Promise.allSettled(expired.map(session => this.closeTab(session.id)));
    opts.signal?.throwIfAborted();
    const url = opts.url ? normalizePreviewUrl(opts.url) : undefined;
    const existing = opts.previewId ? manager.getSession(opts.previewId) : null;
    if (existing && (existing.chatId !== opts.chatId || existing.runtime !== 'server')) {
      throw new PreviewUnavailableError('This preview tab is unavailable in the current chat.');
    }
    if (existing && existing.control.owner !== 'unclaimed' && !opts.guard) {
      throw new PreviewOwnershipError('Take control in the preview before changing this tab.');
    }
    const session = existing ?? manager.createOrGetSession({ ...opts, id: opts.previewId, url, runtime: 'server' });
    let pending = this.pendingTabs.get(session.id);
    if (!pending && !this.pages.has(session.id)) {
      pending = (async () => {
        const context = await this.getContext(session);
        if (!manager.getSession(session.id)) throw new PreviewUnavailableError('The preview closed during startup.');
        // Persistent Chromium contexts start with a blank page. Reuse it once.
        const blank = this.initialPages.get(context);
        this.initialPages.delete(context);
        const page = blank && !blank.isClosed() ? blank : await context.newPage();
        if (!manager.getSession(session.id)) {
          await page.close();
          throw new PreviewUnavailableError('The preview closed during startup.');
        }
        const wrapper = this.attachPage(session, page);
        await wrapper.setViewport(session.viewport);
        if (session.zoom !== 1) await wrapper.setZoom(session.zoom);
        if (session.colorScheme !== 'system') await wrapper.setColorScheme(session.colorScheme);
        return wrapper;
      })().catch(async error => {
        manager.updateSession(session.id, { navStatus: 'error', errorMessage: String((error as Error).message || error) }, 'failed');
        throw error;
      }).finally(() => this.pendingTabs.delete(session.id));
      this.pendingTabs.set(session.id, pending);
    }
    const pageWrapper = (pending ? await pending : this.pages.get(session.id))!;
    await pageWrapper.runCommand(async () => {
      if (!manager.getSession(session.id)) throw new PreviewUnavailableError('The preview has closed.');
      opts.guard?.(session.id);
      if (existing && opts.viewport) await pageWrapper.setViewport({ ...existing.viewport, ...opts.viewport });
      if (existing && opts.viewport) manager.updateSession(session.id, { viewport: { ...existing.viewport, ...opts.viewport } }, 'resized');
      if (url && (pageWrapper.safeUrl() !== url || existing?.navStatus === 'error')) {
        const takeover = opts.guard ? manager.control.signal(session.id) : undefined;
        const signal = takeover && opts.signal ? AbortSignal.any([takeover, opts.signal]) : takeover ?? opts.signal;
        await pageWrapper.navigate(url, undefined, signal);
      }
    });
    return { session: manager.getSession(session.id) ?? session, pageWrapper };
  }

  getTab(id: string): ServerBrowserPage | undefined {
    return this.pages.get(id);
  }

  async getReadyTab(id: string): Promise<ServerBrowserPage> {
    const tab = await this.pendingTabs.get(id) ?? this.pages.get(id);
    if (!tab) throw new PreviewUnavailableError('Open or reload this preview before connecting.');
    return tab;
  }

  async attachSink(id: string, sink: PreviewStreamSink): Promise<void> {
    await this.getReadyTab(id);
    if (!getPreviewManager().getSession(id)) throw new PreviewUnavailableError('The preview has closed.');
    const set = this.streamSinks.get(id) ?? new Set<PreviewStreamSink>();
    this.streamSinks.set(id, set);
    if (set.has(sink)) return;
    set.add(sink);
    if (sink.framesEnabled === false) return;
    sink.framesEnabled = false;
    try {
      await this.setSinkFrames(id, sink, true);
    } catch (error) {
      await this.detachSink(id, sink);
      throw error;
    }
  }

  private receivesFrames(sink: PreviewStreamSink) {
    return sink.framesEnabled !== false;
  }

  // Keep the control and dialog channel open while a viewer is hidden.
  // Screen recording and other viewers own independent screencast leases.
  async setSinkFrames(id: string, sink: PreviewStreamSink, enabled: boolean) {
    // A delayed attach can finish after a minimize/restore. Serialize only
    // this viewer's changes, leaving input and other viewers independent.
    const prior = this.frameChanges.get(sink);
    const change = prior
      ? prior.catch(() => {}).then(() => this.updateSinkFrames(id, sink, enabled))
      : this.updateSinkFrames(id, sink, enabled);
    this.frameChanges.set(sink, change);
    try {
      await change;
    } finally {
      if (this.frameChanges.get(sink) === change) this.frameChanges.delete(sink);
    }
  }

  private async updateSinkFrames(id: string, sink: PreviewStreamSink, enabled: boolean) {
    if (enabled === this.receivesFrames(sink)) return;
    sink.framesEnabled = enabled;
    const tab = this.pages.get(id);
    const set = this.streamSinks.get(id);
    if (!tab || !set?.has(sink)) return;
    if (!enabled) {
      await tab.detachStreamSubscriber();
      return;
    }
    try {
      const initial = await tab.attachStreamSubscriber();
      if (initial.initialFrame && set.has(sink) && this.receivesFrames(sink)) sink.sendFrame(initial.initialFrame);
    } catch (error) {
      if (set.has(sink) && this.receivesFrames(sink)) {
        sink.framesEnabled = false;
        await tab.detachStreamSubscriber().catch(() => {});
      }
      throw error;
    }
  }

  async detachSink(id: string, sink: PreviewStreamSink): Promise<void> {
    const set = this.streamSinks.get(id);
    if (!set?.delete(sink)) return;
    if (!set.size) this.streamSinks.delete(id);
    if (sink.framesEnabled !== false) await this.pages.get(id)?.detachStreamSubscriber().catch(() => {});
  }

  async closeTab(id: string): Promise<boolean> {
    const manager = getPreviewManager();
    const session = manager.getSession(id);
    if (!session) return false;
    manager.closeSession(id);
    this.emit(id, { type: 'closed' });
    this.streamSinks.delete(id);
    await this.pendingTabs.get(id)?.catch(() => {});
    const wrapper = this.pages.get(id);
    this.pages.delete(id);
    await wrapper?.dispose();
    await this.closeUnusedContext(session);
    this.contextKeys.delete(id);
    return true;
  }

  invalidateReferences(id: string): void {
    this.pages.get(id)?.invalidateReferences();
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled(getPreviewManager().listSessions().map(session => this.closeTab(session.id)));
    const browser = await this.ephemeralBrowser?.catch(() => undefined);
    await browser?.close();
  }
}

const state = globalThis as typeof globalThis & { __eterxServerBrowserService?: ServerBrowserService };

export function getServerBrowserService(): ServerBrowserService {
  return state.__eterxServerBrowserService ??= new ServerBrowserService();
}
