import { z } from 'zod';
import { ToolDefinition } from '../../schemas';
import { monitorEmitter } from '../../monitor/emitter';
import { isUnsafeHostControlEnabled } from '../../computer/computer-session';
import {
  focusManagedApp,
  getManagedComputerStatus,
  launchManagedApp,
  listManagedWindows,
  typeManagedText,
} from '../../computer/managed-computer';
import { cuaDriverProvider, getCuaDriverStatus } from '../../computer/cua-driver';
import { enforceToolCapability } from '../security/tool_policy';
import { formatUnknownError } from '../../error-format';
import { canDelegateDesktop, getComputerControl, usesLiveComputer, usesNativeScreenshots } from '../../builtin-agent-tool-policy';
import { parseDesktopModel } from '../../../computer-control';
import { nativeScreenshotSchema, nativeScreenDescription } from '../../computer/native-screenshots';

async function executePortableComputerAction(action: string, input: any, ctx: any, chatId?: string) {
  const { screenAgentTool } = await import('./screen_agent');
  if (usesNativeScreenshots()) {
    return screenAgentTool.execute({ ...input, action, chatId }, ctx);
  }
  const acceptsAppText = ['find_app', 'connect', 'launch_app', 'focus_app', 'see_window', 'get_controls'].includes(action);
  const appName = String(input.app || (acceptsAppText ? input.text : '') || '').trim();
  const invoke = (screenAction: string, extra: Record<string, any> = {}) => (
    screenAgentTool as any
  ).execute({ ...input, app: appName || undefined, ...extra, action: screenAction, chatId },
    screenAction === 'list_apps' && action === 'connect' ? { ...ctx, discoveryOnly: true } : ctx);

  if (action === 'get_stats') {
    const { getLiveStreamStats, isLiveStreaming } = await import('../../computer/live-stream');
    const { desktopSessionStatus } = await import('../../computer/desktop-session');
    const desktopSession = await desktopSessionStatus({ ...ctx, chatId });
    return {
      success: true,
      action,
      result: {
        provider: (await getCuaDriverStatus()).installed ? cuaDriverProvider() : 'Not configured',
        streaming: desktopSession.preview || isLiveStreaming(),
        desktopSession,
        streamStats: getLiveStreamStats(),
        monitorStats: monitorEmitter.getStats(),
      },
    };
  }

  if (action === 'see_window') {
    return { ...(await invoke('see', { scope: 'window' })), action };
  }

  if (action === 'find_app' || action === 'connect') {
    const exactWindow = input.pid != null || input.window_id != null;
    if (action === 'connect' && exactWindow) {
      // Never fall back to launching an app if an explicit window has closed.
      return { ...(await invoke('see', { scope: 'window' })), action };
    }
    if (!appName) return { success: false, action, result: 'An app name or window title is required.' };
    const listed = await invoke('list_apps', { query: appName, filter: undefined });
    if (!listed.success) return { ...listed, action };
    if (!Array.isArray(listed.result)) return { success: false, action, result: 'Window discovery returned no usable list.' };
    const needle = appName.toLowerCase();
    const exact = listed.result.filter((app: any) => [app.app_name, app.title].some(value => String(value || '').toLowerCase() === needle));
    const matches = exact.length ? exact : listed.result;
    if (matches.length > 1) {
      return { ...listed, action, success: action === 'find_app',
        ...(action === 'connect' ? { error: 'Multiple windows match. Pass the intended pid and window_id to connect.' } : {}),
        result: { matches, next: 'Select an exact pid and window_id.' } };
    }
    if (action === 'find_app') {
      return matches.length ? { ...listed, action, result: matches[0] }
        : { ...listed, success: false, action, error: 'No open window matches ' + appName + '.', result: [] };
    }
    const selected = matches[0];
    const connected = selected
      ? await invoke('see', { scope: 'window', pid: selected.pid, window_id: selected.window_id })
      : await invoke('launch_app', { text: appName });
    if (connected.success && connected.observation?.target?.scope === 'window') {
      monitorEmitter.appConnected(appName, undefined, appName, chatId);
    }
    return { ...connected, action };
  }

  if (action === 'type_into' || action === 'click_in') {
    const hasPoint = input.x != null || input.y != null;
    const control = String(input.control || input.filter || (action === 'click_in' && !hasPoint ? input.text : '') || '').trim();
    if (control && !input.element_token) {
      const found = await invoke('find', { query: control });
      if (!found.success) return { ...found, action };
      const matches = Array.isArray(found.result?.matches) ? found.result.matches : [];
      const exact = matches.filter((item: any) => String(item.text).toLowerCase() === control.toLowerCase());
      const candidates = exact.length ? exact : matches;
      if (candidates.length !== 1 || !candidates[0].element_token || candidates[0].enabled === false) {
        return { ...found, success: false, action, result: { matches, message: 'Choose one enabled control from get_controls and pass its element_token.' } };
      }
      return { ...(await invoke(action === 'type_into' ? 'type' : 'click', {
        element_token: candidates[0].element_token, x: undefined, y: undefined,
        ...found.observation?.target,
      })), action };
    }
    return { ...(await invoke(action === 'type_into' ? 'type' : 'click')), action };
  }

  const screenAction: Record<string, string> = {
    see: 'see',
    session_start: 'session_start',
    session_stop: 'session_stop',
    stream_start: 'stream_start',
    stream_stop: 'stream_stop',
    list_apps: 'list_apps',
    focus_app: 'focus_app',
    launch_app: 'launch_app',
    open_file: 'open_file',
    open_external_url: 'open_external_url',
    read_text: 'read',
    get_controls: 'get_controls',
    get_active: 'get_active',
  };
  const mapped = screenAction[action];
  if (!mapped) return { success: false, action, result: `Action ${action} is not supported by the portable desktop provider.` };
  return { ...(await invoke(mapped)), action };
}

const screenshotComputer = {
  name: 'computer',
  modelDescription: 'Select a native application on Windows, macOS or Linux. For websites or localhost use preview_open. Use connect with app to open or reuse its window, or list_apps then see_window with pid and window_id. Inspect the screenshot after each action. Only use open_external_url when the user explicitly asks for the system browser. End with session_stop.',
  description: `Select and inspect native apps on Windows, macOS and Linux. Use preview_open for websites, links, localhost and web app testing.
Native control persists between actions. session_start or see starts observation. Inspect the screenshot after each input and use session_stop when desktop work is complete or you yield to the user. Task completion also closes the session. The monitor receives each observation. Browser tools and sessions are separate.
Start with list_apps, then see_window with a unique app/title or exact pid and window_id. The returned observation and screenshot refer to that window; selecting it does not raise it. focus_app explicitly raises it.
get_controls returns accessibility labels, roles and element_token values. read_text reads the selected window. click_in and type_into accept a fresh element_token or a unique control name; ambiguous matches are returned for selection. Pixel input uses coordinates from the latest screenshot of that same target.
connect selects an existing app window or requests an app launch. launch_app reports the actual launch state; a launch request alone does not prove a window is ready. In the desktop app, open_file opens an absolute file/folder/application path and open_external_url is only for an explicit user request to open the system browser. Select and observe the resulting window before input. get_active reports the foreground window and selected target. see captures the selected target; scope=desktop explicitly returns to the desktop. stream_start/stream_stop control the preview; get_stats reports runtime information.
Desktop and browser access are separate settings. Use screen_agent for detailed mouse, keyboard and wait actions. An input being sent is not proof of the requested result; inspect the returned observation. If observation fails after input, observe again before repeating the action.`,

  category: 'core',

  inputSchema: z.object({
    action: z.enum([
      'see', 'see_window', 'session_start', 'session_stop', 'stream_start', 'stream_stop',
      'list_apps', 'find_app', 'focus_app', 'launch_app', 'open_file', 'open_external_url', 'connect',
      'get_controls', 'read_text', 'type_into', 'click_in',
      'get_active', 'get_stats',
    ]).describe('Action to perform'),
    app: z.string().optional().describe('App name or window title'),
    scope: z.enum(['desktop', 'window']).optional().describe('Selected target scope; omitted retains this chat’s selected window'),
    pid: z.number().int().positive().optional().describe('Process ID from list_apps; pass with window_id'),
    window_id: z.number().int().positive().optional().describe('Exact window ID from list_apps; pass with pid'),
    element_token: z.string().optional().describe('Fresh control token from the latest observation of this window'),
    capture_id: z.string().optional().describe('Capture ID associated with the screenshot used for coordinates'),
    delivery_mode: z.enum(['background', 'foreground']).optional().describe('Explicitly choose foreground when the intended app requires visible input; delivery mode is never changed automatically'),
    control: z.string().optional().describe('Control name to interact with'),
    path: z.string().optional().describe('Absolute file, folder or application path for open_file'),
    url: z.string().optional().describe('Only for open_external_url when the user explicitly requests the system browser'),
    max_elements: z.number().int().min(1).max(2000).optional().describe('Accessibility walk limit; prefer filter before expanding a truncated tree'),
    text: z.string().optional().describe('Text to type or app/control to find'),
    delay_ms: z.number().int().min(0).max(200).optional().describe('Inter-character typing delay; default 10 ms, 0 for fastest delivery'),
    fps: z.number().min(1).max(20).optional().describe('Stream frames per second'),
    quality: z.number().min(10).max(95).optional().describe('JPEG quality 10-95'),
    maxWidth: z.number().int().min(320).max(4096).optional().describe('Maximum screenshot dimension; default 1920 pixels'),
    x: z.number().optional().describe('X coordinate for portable click actions'),
    y: z.number().optional().describe('Y coordinate for portable click actions'),
    filter: z.string().optional().describe('Filter controls by name'),
    chatId: z.string().optional(),
  }),

  outputSchema: z.object({
    success: z.boolean(),
    error: z.string().optional(),
    action: z.string(),
    result: z.any(),
    vision: z.object({
      inlineData: z.object({ data: z.string(), mimeType: z.enum(['image/png', 'image/jpeg']) }),
    }).nullable().optional(),
    observation: z.record(z.string(), z.any()).optional(),
    observationError: z.string().optional(),
    observationRequired: z.boolean().optional(),
    desktopSession: z.record(z.string(), z.any()).optional(),
    provider: z.string().optional(),
    actionStatus: z.enum(['not_sent', 'sent', 'unknown']).optional(),
  }),

  execute: async (input: any, ctx: any) => {
    const action = input.action;
    const chatId = ctx?.chatId || ctx?.projectId || input.chatId;
    const decision = enforceToolCapability('computer', input, ctx);
    if (!decision.allowed) {
      const error = decision.reason || 'Computer control is not allowed';
      return { success: false, action, result: error, error };
    }

    try {
      if (process.platform !== 'win32' || (ctx?.allowHostControl === true && ctx?.computerUseEnabled !== false)) {
        const result: any = await executePortableComputerAction(action, input, ctx, chatId);
        return { ...result, ...(!result.success ? {
          error: formatUnknownError(result.error || result.observationError || result.result, 'The computer action failed.', 700),
        } : {}) };
      }

      switch (action) {
        case 'see': {
          const { captureFrameForVision } = await import('../../computer/live-stream');
          const frame = await captureFrameForVision(input.quality || 82, input.maxWidth || 1280, chatId || '');
          if (!frame) return { success: false, action, result: 'EterX Computer frame capture failed.' };
          return {
            success: true,
            action,
            result: 'EterX Computer captured',
            vision: { inlineData: { data: frame, mimeType: 'image/jpeg' as const } },
          };
        }

        case 'see_window': {
          if (!isUnsafeHostControlEnabled()) {
            const appTitle = input.app || input.text || '';
            if (appTitle) await focusManagedApp(appTitle, chatId);
            const { captureFrameForVision } = await import('../../computer/live-stream');
            const frame = await captureFrameForVision(input.quality || 82, input.maxWidth || 1280, chatId || '');
            if (!frame) return { success: false, action, result: 'EterX Computer frame capture failed.' };
            return {
              success: true,
              action,
              result: appTitle ? `Managed app "${appTitle}" captured` : 'EterX Computer captured',
              vision: { inlineData: { data: frame, mimeType: 'image/jpeg' as const } },
            };
          }

          const { captureWindow } = await import('../../computer/computer-use-engine');
          const appTitle = input.app || input.text || '';
          const shot = await captureWindow(appTitle, 'agent_see_window', chatId);
          if (!shot) return { success: false, action, result: `Could not capture window: "${appTitle}"` };
          return {
            success: true,
            action,
            result: `Window "${appTitle}" captured`,
            vision: { inlineData: { data: shot.base64, mimeType: 'image/png' as const } },
          };
        }

        case 'stream_start': {
          const { startLiveStream } = await import('../../computer/live-stream');
          await startLiveStream({
            fps: input.fps || 8,
            quality: input.quality || 80,
            maxWidth: input.maxWidth || 1280,
            chatId: chatId || '',
          });
          return { success: true, action, result: 'EterX Computer live stream started' };
        }

        case 'stream_stop': {
          const { stopLiveStream, getLiveStreamStats } = await import('../../computer/live-stream');
          const stats = getLiveStreamStats();
          stopLiveStream();
          return { success: true, action, result: `Stream stopped. ${stats?.framesSent || 0} frames sent, ${stats?.kbStreamed || 0} KB` };
        }

        case 'list_apps':
          if (!isUnsafeHostControlEnabled()) {
            return { success: true, action, result: await listManagedWindows(chatId) };
          }
          break;

        case 'find_app':
          if (!isUnsafeHostControlEnabled()) {
            const appName = String(input.app || input.text || '').toLowerCase();
            const app = (await listManagedWindows(chatId)).find((win) => win.title.toLowerCase().includes(appName));
            if (!app) return { success: false, action, result: `Managed app not found: "${input.app || input.text || ''}"` };
            return { success: true, action, result: app };
          }
          break;

        case 'focus_app':
          if (!isUnsafeHostControlEnabled()) {
            const result = await focusManagedApp(input.app || input.text || '', chatId);
            return { success: result.success, action, result: result.result };
          }
          break;

        case 'launch_app':
          if (!isUnsafeHostControlEnabled()) {
            const result = await launchManagedApp(input.app || input.text || '', undefined, chatId);
            return { success: result.success, action, result: result.result };
          }
          break;

        case 'connect':
          if (!isUnsafeHostControlEnabled()) {
            const appName = input.app || input.text || '';
            let result = await focusManagedApp(appName, chatId);
            if (!result.success) result = await launchManagedApp(appName, undefined, chatId);
            if (!result.success) return { success: false, action, result: result.result };
            monitorEmitter.appConnected(appName, undefined, appName, chatId);
            return { success: true, action, result: { connected: appName, provider: 'isolated_eterx_computer' } };
          }
          break;

        case 'get_controls':
          if (!isUnsafeHostControlEnabled()) {
            return { success: false, action, result: 'Named UI control enumeration is not available in isolated EterX Computer yet. Use screen_agent find/click or coordinate actions inside the managed screen.' };
          }
          break;

        case 'read_text':
          if (!isUnsafeHostControlEnabled()) {
            const windows = await listManagedWindows(chatId);
            return { success: true, action, result: windows.length ? windows.map((win) => win.title).join('\n') : 'No managed app windows are open.' };
          }
          break;

        case 'type_into':
          if (!isUnsafeHostControlEnabled()) {
            const result = await typeManagedText(input.text || '', chatId);
            return { success: result.success, action, result: result.result };
          }
          break;

        case 'click_in':
          if (!isUnsafeHostControlEnabled()) {
            return { success: false, action, result: 'Named control click is not available in isolated EterX Computer yet. Use screen_agent click with coordinates from the live screen.' };
          }
          break;

        case 'get_active':
          if (!isUnsafeHostControlEnabled()) {
            return {
              success: true,
              action,
              result: {
                provider: 'isolated_eterx_computer',
                status: getManagedComputerStatus(chatId),
                windows: await listManagedWindows(chatId),
              },
            };
          }
          break;

        case 'get_stats': {
          const { getLiveStreamStats, isLiveStreaming } = await import('../../computer/live-stream');
          return {
            success: true,
            action,
            result: {
              provider: isUnsafeHostControlEnabled() ? 'unsafe_host_desktop' : 'isolated_eterx_computer',
              streaming: isLiveStreaming(),
              streamStats: getLiveStreamStats(),
              managedComputer: getManagedComputerStatus(chatId),
              monitorStats: monitorEmitter.getStats(),
            },
          };
        }

        default:
          return { success: false, action, result: `Unknown action: ${action}` };
      }

      const { appConnector } = await import('../../computer/app-connector');
      const appName = input.app || input.text || '';

      switch (action) {
        case 'list_apps': {
          const apps = await appConnector.listApps();
          return {
            success: true,
            action,
            result: apps.map((a: any) => ({ name: a.name, title: a.title, pid: a.pid, focused: a.isFocused })),
          };
        }
        case 'find_app': {
          const app = await appConnector.findApp(appName);
          if (!app) return { success: false, action, result: `App not found: "${appName}"` };
          return { success: true, action, result: { name: app.name, title: app.title, pid: app.pid, x: app.x, y: app.y, width: app.width, height: app.height } };
        }
        case 'focus_app': {
          const ok = await appConnector.focusApp(appName, chatId);
          return { success: ok, action, result: ok ? `Focused: ${appName}` : `App not found: "${appName}"` };
        }
        case 'launch_app': {
          const app = await appConnector.launchApp(appName, undefined, chatId);
          return { success: !!app, action, result: app ? `Launched: ${app.name} (PID ${app.pid})` : `Failed to launch: "${appName}"` };
        }
        case 'connect': {
          const ok = await appConnector.focusApp(appName, chatId);
          if (!ok) return { success: false, action, result: `App not found: "${appName}"` };
          const controls = await appConnector.getAppControls(appName, undefined);
          monitorEmitter.appConnected(appName, undefined, appName, chatId);
          return {
            success: true,
            action,
            result: {
              connected: appName,
              controlCount: controls.length,
              topControls: controls.slice(0, 10).map((c: any) => ({ name: c.name, type: c.controlType, at: { x: c.centerX, y: c.centerY } })),
            },
          };
        }
        case 'get_controls': {
          const controls = await appConnector.getAppControls(appName, input.filter);
          return {
            success: true,
            action,
            result: controls.map((c: any) => ({
              name: c.name,
              type: c.controlType,
              value: c.value,
              center: { x: c.centerX, y: c.centerY },
              size: { w: c.width, h: c.height },
              enabled: c.isEnabled,
            })),
          };
        }
        case 'read_text': {
          const text = await appConnector.readAppText(appName);
          return { success: !!text, action, result: text || `No readable text found in "${appName}"` };
        }
        case 'type_into': {
          const ok = await appConnector.typeIntoApp(input.app || '', input.control || input.filter || '', input.text || '');
          return { success: ok, action, result: ok ? `Typed into "${input.control || input.filter || ''}" in ${input.app || ''}` : `Failed to find control "${input.control || input.filter || ''}"` };
        }
        case 'click_in': {
          const ok = await appConnector.clickInApp(input.app || '', input.control || input.text || '');
          return { success: ok, action, result: ok ? `Clicked "${input.control || input.text || ''}" in ${input.app || ''}` : `Failed to find control "${input.control || input.text || ''}"` };
        }
        case 'get_active': {
          const { getActiveWindowTitle } = await import('../../computer/live-stream');
          const title = await getActiveWindowTitle();
          const app = title ? await appConnector.findApp(title) : null;
          return { success: true, action, result: { title, app: app ? { name: app.name, pid: app.pid } : null } };
        }
        default:
          return { success: false, action, result: `Unknown action: ${action}` };
      }
    } catch (e: any) {
      const error = formatUnknownError(e, 'The computer action failed.', 700);
      return { success: false, action, result: error, error };
    }
  },
} satisfies ToolDefinition;

const liveSchema = z.object({
  action: z.enum(['live_task']),
  goal: z.string().trim().min(1).max(2000).describe('One authorized native desktop task, constraints and visible success criteria. Exclude secrets.'),
});
const handoffSchema = liveSchema.extend({
  return_image: z.boolean().optional().describe('For live_task with visual input only. Request the last image sent to the desktop model for verification after success.'),
});
const liveDescription = 'Delegate a native desktop goal to EterX Computer Use via live_task. The configured model operates the primary display after approval. Wait for its result. You retain responsibility for the rest of the task. Never use this for websites, code edits or commands.';
const automaticSchema = screenshotComputer.inputSchema.extend({
  action: z.enum([...screenshotComputer.inputSchema.shape.action.options, 'live_task']),
  goal: liveSchema.shape.goal.optional(),
  return_image: handoffSchema.shape.return_image,
});
const nativeAutomaticSchema = nativeScreenshotSchema.extend({
  action: z.enum([...nativeScreenshotSchema.shape.action.options, 'live_task']),
  goal: liveSchema.shape.goal.optional(),
  return_image: handoffSchema.shape.return_image,
});
const automaticDescription = 'Choose per task. Use live_task with a goal for multi-step desktop interaction, changing screens, or if you cannot see images. For precise checks inspect screenshots yourself. ';
function description(compact = false) {
  const kind = parseDesktopModel(getComputerControl().liveModel)?.kind;
  const delivery = kind === 'text' ? 'The desktop model sees only OCR text and label positions. Do not request return_image or rely on icons. '
    : kind === 'video' ? 'The desktop model receives live video frames. '
    : 'The desktop model receives screenshots after each step. ';
  if (usesLiveComputer()) return liveDescription + ' ' + delivery;
  const direct = usesNativeScreenshots() ? nativeScreenDescription
    : compact ? screenshotComputer.modelDescription : screenshotComputer.description;
  return (canDelegateDesktop() ? automaticDescription + delivery : '') + direct;
}

// Resolve the declaration at request time. A settings change must affect the
// next model turn without rebuilding the registry or restarting the desktop.
export const computerTool: ToolDefinition = {
  ...screenshotComputer,
  get inputSchema() {
    if (usesLiveComputer()) return liveSchema;
    if (usesNativeScreenshots()) return canDelegateDesktop() ? nativeAutomaticSchema : nativeScreenshotSchema;
    return canDelegateDesktop() ? automaticSchema : screenshotComputer.inputSchema;
  },
  get description() { return description(); },
  get modelDescription() { return description(true); },
  async execute(input: any, context: any) {
    if (input.action !== 'live_task' && (!usesLiveComputer() || input.action === 'session_stop')) {
      const { return_image: _returnImage, goal: _goal, ...direct } = input;
      return screenshotComputer.execute(direct, context);
    }
    const parsed = handoffSchema.safeParse(input);
    if (!parsed.success || !canDelegateDesktop()) {
      return { success: false, action: input.action, error: 'Computer Use mode changed. Check the desktop tool declaration before continuing.' };
    }
    const { runComputerTask } = await import('../../computer/computer-task');
    const task = await runComputerTask({ source: 'agent', context, goal: parsed.data.goal,
      signal: context?.abortSignal, returnImage: parsed.data.return_image });
    const { success, message, model, steps, frames } = task;
    const next = 'next' in task ? task.next : undefined;
    const desktopSession = next
      ? await (await import('../../computer/desktop-session')).desktopSessionStatus(context)
      : { active: false };
    // Keep pixels in the existing native image path, outside text and traces.
    return { success, action: 'live_task', provider: 'EterX Computer Use',
      result: { message, model, steps, frames, next },
      ...('vision' in task && task.vision ? { vision: task.vision } : {}),
      ...(!success ? { error: [message, next].filter(Boolean).join(' ') } : {}),
      desktopSession };
  },
};
