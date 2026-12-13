import { z } from 'zod';
import type { ToolDefinition } from '../../schemas';
import { readStoredRuntimeSettings } from '../../runtime-settings-store';
import { getPreviewAutomationBroker, previewAgentScope, type PreviewAgentScope } from '../../../preview/broker';
import {
  BrowserNavigationTargetSchema, PREVIEW_VIEWPORT_PRESETS, PreviewUnavailableError, resolveNavigationTargetUrl,
} from '../../../preview/contracts';
import { getPreviewManager } from '../../../preview/manager';
import { getPortDiscoveryService } from '../../../preview/port-scanner';
import { getServerBrowserService } from '../../../preview/server-browser';

type ToolContext = Parameters<typeof previewAgentScope>[0] & { allowBrowserControl?: boolean; abortSignal?: AbortSignal };
const tab = z.object({ previewId: z.string().min(1).max(160).optional() });
const preset = z.enum(['desktop', 'laptop', 'tablet', 'mobile']);
const target = z.object({
  target: BrowserNavigationTargetSchema.optional(),
  url: z.string().min(1).max(8192).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  protocol: z.enum(['http', 'https']).optional(),
  path: z.string().max(4096).optional(),
});
const locator = z.object({
  ref: z.string().max(120).optional().describe('Use aria-ref=... exactly as returned by preview_snapshot.'),
  selector: z.string().max(1024).optional(),
  text: z.string().max(500).optional(),
});
const output = z.object({ success: z.boolean() }).passthrough();

function navigationTarget(args: z.infer<typeof target>) {
  return args.target ?? (args.port
    ? { kind: 'environment-port' as const, port: args.port, protocol: args.protocol, path: args.path }
    : { kind: 'url' as const, url: args.url ?? 'about:blank' });
}

function define<S extends z.ZodType>(
  name: string,
  description: string,
  inputSchema: S,
  run: (args: z.output<S>, scope: PreviewAgentScope & { signal?: AbortSignal }) => Promise<unknown>,
): ToolDefinition {
  return {
    name, description, category: 'automation', inputSchema, outputSchema: output,
    async execute(raw, context: ToolContext) {
      if (context?.allowBrowserControl === false || readStoredRuntimeSettings().browserAccess === false) {
        throw new PreviewUnavailableError('Browser control is disabled in EterX Settings.');
      }
      context?.abortSignal?.throwIfAborted();
      return run(inputSchema.parse(raw), { ...previewAgentScope(context || {}), signal: context?.abortSignal });
    },
  };
}

function withTab<S extends z.ZodType<{ previewId?: string }>>(
  name: string,
  description: string,
  schema: S,
  handler: (
    args: z.output<S>,
    tab: Awaited<ReturnType<ReturnType<typeof getPreviewAutomationBroker>['resolveAgentTab']>>,
  ) => Promise<Record<string, unknown>>,
  mode: 'write' | 'read' | 'dialog' = 'write',
) {
  return define(name, description, schema, async (args, scope) => {
    const tab = await getPreviewAutomationBroker().resolveAgentTab({
      ...scope, previewId: args.previewId, requireWritable: mode !== 'read', agentOpenedOnly: name === 'preview_close',
    });
    const result = mode === 'write' ? await tab.run(() => handler(args, tab)) : await handler(args, tab);
    return { success: true, previewId: tab.session.id, ...result };
  });
}

export const PREVIEW_TOOLS = [
  define('preview_status', 'List shared browser tabs and running localhost web servers for this chat.',
    z.object({ scanPorts: z.boolean().optional() }), async (args, scope) => {
      const ports = getPortDiscoveryService();
      if (args.scanPorts !== false) await ports.scanOnce();
      return {
        success: true,
        sessions: getPreviewManager().listSessions(scope.chatId).filter(session => session.runtime === 'server').map(session => ({
          id: session.id, previewId: session.id, openedBy: session.openedBy, title: session.title, url: session.url, runtime: session.runtime,
          navStatus: session.navStatus, control: session.control.owner, viewport: session.viewport,
          activeDialog: session.activeDialog,
        })),
        localServers: ports.getServers(scope.chatId).map(server => ({
          port: server.port, url: server.url, title: server.title, attribution: server.attribution,
        })),
      };
    }),
  define('preview_open', 'Default browser for websites, links, frontend builds and localhost. Open a URL or port directly in the visible EterX side panel or floating player. Pass just previewId to focus an existing tab without navigating. Visible by default.',
    tab.extend(target.shape).extend({
      reuseExistingTab: z.boolean().optional().describe('Set false for a fresh tab.'),
      open: z.boolean().optional().describe('Set false to work without showing a floating preview or selecting a side-panel tab.'),
      viewportPreset: preset.optional(),
      profileName: z.string().trim().min(1).max(64).optional(),
      incognito: z.boolean().optional(),
    }), async (args, scope) => {
      const { session, pageWrapper } = await getPreviewAutomationBroker()
        .openOrReuseForAgent({ ...scope, ...args,
          target: args.target || args.url || args.port ? navigationTarget(args) : undefined,
        });
      return {
        success: true, previewId: session.id, url: pageWrapper.safeUrl(), title: session.title,
        viewport: session.viewport, activeDialog: session.activeDialog,
      };
    }),
  withTab('preview_navigate', 'Navigate a preview to a URL or localhost port, go back or forward, or reload.',
    tab.extend(target.shape).extend({
      action: z.enum(['goto', 'back', 'forward', 'reload']).default('goto'),
      waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle']).optional(),
    }), async (args, { pageWrapper, session, signal }) => {
      if (args.action === 'back') await pageWrapper.goBack();
      else if (args.action === 'forward') await pageWrapper.goForward();
      else if (args.action === 'reload') await pageWrapper.reload();
      else {
        if (!args.target && !args.url && !args.port) throw new PreviewUnavailableError('Choose a URL or localhost port to navigate.');
        await pageWrapper.navigate(resolveNavigationTargetUrl(navigationTarget(args)), args.waitUntil, signal);
      }
      const latest = getPreviewManager().getSession(session.id);
      return { url: pageWrapper.safeUrl(), title: latest?.title, activeDialog: latest?.activeDialog };
    }),
  withTab('preview_snapshot', 'Inspect a browser page, including visible text, accessibility tree, console errors and network failures. Use includeScreenshot for visual checks. Use fresh aria-ref locators for actions.',
    tab.extend({ maxNodes: z.number().int().min(20).max(400).optional(), includeScreenshot: z.boolean().optional() }),
    async (args, { pageWrapper }) => {
      const snapshot = await pageWrapper.takeSnapshot(args.maxNodes);
      if (!args.includeScreenshot) return { ...snapshot };
      const bytes = await pageWrapper.capturePngSnapshot();
      return { ...snapshot, vision: { inlineData: { mimeType: 'image/png', data: bytes.toString('base64') } } };
    }, 'read'),
  withTab('preview_act', 'Interact with a shared preview using a fresh aria-ref, selector, or page coordinates. Inspect the page again after navigation.',
    tab.extend(locator.shape).extend({
      kind: z.enum(['click', 'dblclick', 'hover', 'type', 'fill', 'press', 'select', 'scroll', 'drag', 'check', 'uncheck']),
      value: z.string().max(10_000).optional(), key: z.string().max(80).optional(),
      x: z.number().optional(), y: z.number().optional(), toX: z.number().optional(), toY: z.number().optional(),
      toRef: z.string().max(120).optional(), deltaX: z.number().optional(), deltaY: z.number().optional(),
      submit: z.boolean().optional(),
    }), async (args, { pageWrapper, session, signal }) => {
      const result = await pageWrapper.yieldOnDialog(() => pageWrapper.act(args, signal), {
        ok: true, detail: 'A browser dialog is open. Use preview_dialog to respond.',
      });
      return { success: result.ok, detail: result.detail, url: pageWrapper.safeUrl(),
        activeDialog: getPreviewManager().getSession(session.id)?.activeDialog };
    }),
  withTab('preview_evaluate', 'Run a bounded JavaScript expression in the current preview page and return its serialized result.',
    tab.extend({ expression: z.string().min(1).max(16_000) }), async (args, { pageWrapper }) => {
      const value = await pageWrapper.yieldOnDialog(() => pageWrapper.evaluate(args.expression), null);
      return { value };
    }),
  withTab('preview_wait_for', 'Wait for a locator, visible text, URL substring, or network idle in the shared preview.',
    tab.extend(locator.shape).extend({ urlIncludes: z.string().max(1000).optional(), timeoutMs: z.number().int().min(500).max(30_000).optional() }),
    async (args, { pageWrapper }) => {
      const result = await pageWrapper.waitFor(args);
      return { success: result.matched, detail: result.detail };
    }, 'read'),
  withTab('preview_resize', 'Apply a desktop, laptop, tablet or mobile viewport, or enter custom dimensions.',
    tab.extend({
      preset: preset.optional(), width: z.number().int().min(320).max(2560).optional(),
      height: z.number().int().min(240).max(1600).optional(),
      deviceScaleFactor: z.number().min(1).max(3).optional(), mobile: z.boolean().optional(),
    }), async (args, { pageWrapper, session }) => {
      const current = getPreviewManager().getSession(session.id)!.viewport;
      const viewport = args.preset ? { ...PREVIEW_VIEWPORT_PRESETS[args.preset], preset: args.preset } : {
        width: args.width ?? current.width, height: args.height ?? current.height,
        deviceScaleFactor: args.deviceScaleFactor ?? current.deviceScaleFactor,
        mobile: args.mobile ?? current.mobile, preset: 'custom' as const,
      };
      await pageWrapper.setViewport(viewport);
      getPreviewManager().updateSession(session.id, { viewport }, 'resized');
      return { viewport };
    }),
  withTab('preview_set_appearance', 'Set the shared preview color scheme or zoom.',
    tab.extend({ colorScheme: z.enum(['light', 'dark', 'system']).optional(), zoom: z.number().min(0.25).max(2.5).optional() }),
    async ({ colorScheme, zoom }, { pageWrapper, session }) => {
      if (colorScheme) {
        await pageWrapper.setColorScheme(colorScheme);
        getPreviewManager().updateSession(session.id, { colorScheme });
      }
      if (zoom !== undefined) {
        await pageWrapper.setZoom(zoom);
        getPreviewManager().updateSession(session.id, { zoom });
      }
      return { colorScheme, zoom };
    }),
  withTab('preview_dialog', 'Accept or dismiss a JavaScript dialog in this preview.',
    tab.extend({ accept: z.boolean().default(true), promptText: z.string().max(2000).optional() }),
    async (args, { pageWrapper, guard }) => {
      guard();
      return pageWrapper.respondToDialog(args.accept, args.promptText);
    }, 'dialog'),
  withTab('preview_recording', 'Start or stop an AVI recording of the preview. Stop returns the ID for a downloadable video.',
    tab.extend({ action: z.enum(['start', 'stop']) }), async (args, { pageWrapper, session }) => {
      const manager = getPreviewManager();
      if (args.action === 'start') {
        const recording = await pageWrapper.startRecording();
        manager.updateSession(session.id, { recording: true });
        return recording;
      }
      try {
        const recording = await pageWrapper.stopRecording();
        return { recording, downloadUrl: recording
          ? '/api/preview/stream/download?previewId=' + encodeURIComponent(session.id) + '&id=' + recording.downloadId
          : undefined };
      } finally {
        manager.updateSession(session.id, { recording: false });
      }
    }),
  withTab('preview_close', 'Close a preview tab owned by this agent.',
    tab, async (_args, { session }) => {
      return { success: await getServerBrowserService().closeTab(session.id) };
    }),
];
