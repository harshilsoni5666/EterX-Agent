import { z } from 'zod';
import { ToolDefinition } from '../../schemas';
import { execFile } from 'child_process';
import { promisify } from 'util';
import appPackage from '../../../../../package.json';
import { enforceToolCapability } from '../security/tool_policy';
import { buildTerminalShellInvocation } from './shell_resolver';

const execFileAsync = promisify(execFile);

function escapeXml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export const desktopNotifyTool: ToolDefinition = {
  name: 'desktop_notification',
  description: 'Send a native desktop notification on Windows, macOS, or Linux.',
  category: 'core',
  inputSchema: z.object({
    title: z.string().describe('The notification title (short, 1-5 words)'),
    message: z.string().describe('The notification body message'),
    urgency: z.enum(['low', 'normal', 'critical']).default('normal').describe('Notification urgency level')
  }),
  outputSchema: z.object({
    success: z.boolean(),
    message: z.string()
  }),
  execute: async (input: { title: string, message: string, urgency?: string }, context?: any) => {
    const decision = enforceToolCapability('desktop_notification', input, context);
    if (!decision.allowed) return { success: false, message: decision.reason || 'Desktop notifications are not allowed' };
    const signal: AbortSignal | undefined = context?.abortSignal ?? context?.signal;
    const options = { windowsHide: true, timeout: 15_000, signal };
    const title = Array.from(input.title).slice(0, 120).join('');
    const message = Array.from(input.message).slice(0, 500).join('');
    try {
      signal?.throwIfAborted();
      if (process.platform === 'darwin') {
        const script = 'on run argv\n display notification (item 2 of argv) with title (item 1 of argv)\nend run';
        await execFileAsync('osascript', ['-e', script, title, message], options);
      } else if (process.platform !== 'win32') {
        const urgency = input.urgency === 'critical' ? 'critical' : input.urgency === 'low' ? 'low' : 'normal';
        await execFileAsync('notify-send', ['--urgency', urgency, '--', title, message], options);
      } else {
        const appId = process.env.ETERX_DESKTOP_DEV === '1' ? `${appPackage.build.appId}.dev` : appPackage.build.appId;
        const template = `<toast><visual><binding template="ToastGeneric"><text>🤖 ${escapeXml(title)}</text><text>${escapeXml(message)}</text></binding></visual></toast>`;
        const encodedTemplate = Buffer.from(template, 'utf8').toString('base64');
        const script = `
          $ErrorActionPreference = 'Stop'
          [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
          [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
          $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
          $xml.LoadXml([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedTemplate}')))
          $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
          $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${appId}')
          if ($notifier.Setting -ne 'Enabled') { throw "Windows notifications are unavailable ($($notifier.Setting))." }
          $notifier.Show($toast)
        `;
        const invocation = buildTerminalShellInvocation(script, 'powershell');
        await execFileAsync(invocation.file, invocation.args, options);
      }
      return { success: true, message: `Notification sent for "${title}".` };
    } catch (error) {
      if (signal?.aborted) return { success: false, message: 'Desktop notification cancelled.' };
      return { success: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
};
