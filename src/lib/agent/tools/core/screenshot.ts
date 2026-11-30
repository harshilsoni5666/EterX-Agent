import { z } from 'zod';
import { ToolDefinition } from '../../schemas';
import { execFile } from 'child_process';
import { open } from 'node:fs/promises';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs-extra';
import { resolveFinalArtifactPathForContext } from '../../workspace/path_resolver';
import { enforceToolCapability } from '../security/tool_policy';
import { buildTerminalShellInvocation, findExecutable } from './shell_resolver';

const execFileAsync = promisify(execFile);

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function windowsCaptureScript(destination: string, activeWindow: boolean): string {
  const encodedDestination = Buffer.from(destination, 'utf8').toString('base64');
  const bounds = activeWindow ? `
    Add-Type @'
    using System;
    using System.Runtime.InteropServices;
    public class Win32Capture {
      [DllImport("user32.dll")]
      public static extern IntPtr GetForegroundWindow();
      [DllImport("user32.dll")]
      public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
      [StructLayout(LayoutKind.Sequential)]
      public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    }
'@
    $window = [Win32Capture]::GetForegroundWindow()
    $rect = New-Object Win32Capture+RECT
    if ($window -eq [IntPtr]::Zero -or -not [Win32Capture]::GetWindowRect($window, [ref]$rect)) {
      throw 'The active window bounds are unavailable.'
    }
    $bounds = [System.Drawing.Rectangle]::FromLTRB($rect.Left, $rect.Top, $rect.Right, $rect.Bottom)
  ` : '$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds';
  return `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    ${bounds}
    $destination = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedDestination}'))
    $bitmap = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
    try {
      $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
      try {
        $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
        $bitmap.Save($destination, [System.Drawing.Imaging.ImageFormat]::Png)
      } finally { $graphics.Dispose() }
    } finally { $bitmap.Dispose() }
  `;
}

export const screenshotTool: ToolDefinition = {
  name: 'screenshot_capture',
  description: 'Capture a screenshot of the current screen or a specific window. Saves the image to workspace. Use this for visual debugging, documentation, monitoring dashboards, or when you need to "see" what is on screen.',
  category: 'core',
  inputSchema: z.object({
    target: z.enum(['fullscreen', 'active_window']).default('fullscreen')
      .describe('What to capture: full screen or just the active window'),
    filename: z.string().optional().describe('Custom filename for the screenshot (default: screenshot_<timestamp>.png)')
  }),
  outputSchema: z.object({
    success: z.boolean(),
    filePath: z.string(),
    message: z.string()
  }),
  execute: async (input: { target?: string, filename?: string }, context?: any) => {
    const decision = enforceToolCapability('screenshot_capture', input, context);
    if (!decision.allowed) {
      return { success: false, filePath: '', message: decision.reason || 'Screenshot capture is not allowed' };
    }

    const signal: AbortSignal | undefined = context?.abortSignal ?? context?.signal;
    const options = { timeout: 15_000, windowsHide: true, signal };
    let stagingDir: string | undefined;
    try {
      signal?.throwIfAborted();
      const filename = input.filename || `screenshot_${Date.now()}.png`;
      const filePath = resolveFinalArtifactPathForContext(filename, '.png', 'Screenshot', context);
      await fs.ensureDir(path.dirname(filePath));
      stagingDir = await fs.mkdtemp(path.join(path.dirname(filePath), '.screenshot-'));
      const stagingPath = path.join(stagingDir, 'capture.png');
      const activeWindow = input.target === 'active_window';
      if (process.platform === 'darwin') {
        await execFileAsync('screencapture', ['-x', '-t', 'png', ...(activeWindow ? ['-w'] : []), stagingPath], options);
      } else if (process.platform !== 'win32') {
        const commands: Record<string, string[]> = {
          'gnome-screenshot': [...(activeWindow ? ['-w'] : []), '-f', stagingPath],
          spectacle: [...(activeWindow ? ['-a'] : []), '-b', '-n', '-o', stagingPath],
          scrot: [...(activeWindow ? ['-u'] : []), stagingPath],
        };
        if (!activeWindow) {
          commands.grim = [stagingPath];
          commands.maim = [stagingPath];
          commands.import = ['-window', 'root', stagingPath];
        }
        const desktop = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase().split(':');
        const preferred = desktop.includes('kde') ? 'spectacle'
          : desktop.includes('gnome') ? 'gnome-screenshot'
            : process.env.WAYLAND_DISPLAY && !activeWindow ? 'grim' : undefined;
        const names = preferred ? [preferred, ...Object.keys(commands).filter(name => name !== preferred)] : Object.keys(commands);
        let selected: { name: string; file: string } | undefined;
        for (const name of names) {
          const file = findExecutable([name]);
          if (file) { selected = { name, file }; break; }
        }
        if (!selected?.file) throw new Error(`No installed screenshot utility supports ${activeWindow ? 'active window' : 'full screen'} capture.`);
        await execFileAsync(selected.file, commands[selected.name], options);
      } else {
        const invocation = buildTerminalShellInvocation(windowsCaptureScript(stagingPath, activeWindow), 'powershell');
        await execFileAsync(invocation.file, invocation.args, options);
      }

      const handle = await open(stagingPath, 'r');
      let size: number;
      try {
        const signature = Buffer.alloc(PNG_SIGNATURE.length);
        const [{ bytesRead }, stats] = await Promise.all([handle.read(signature, 0, signature.length, 0), handle.stat()]);
        if (bytesRead !== signature.length || !signature.equals(PNG_SIGNATURE) || stats.size <= signature.length) {
          throw new Error('The capture utility did not produce a PNG image.');
        }
        size = stats.size;
      } finally {
        await handle.close();
      }
      signal?.throwIfAborted();
      await fs.rename(stagingPath, filePath);
      return { success: true, filePath, message: `Captured ${(size / 1024).toFixed(1)} KB and saved the screenshot to ${filePath}.` };
    } catch (error) {
      const message = signal?.aborted ? 'Screenshot capture cancelled.' : error instanceof Error ? error.message : String(error);
      return { success: false, filePath: '', message };
    } finally {
      if (stagingDir) await fs.remove(stagingDir).catch(() => undefined);
    }
  }
};
