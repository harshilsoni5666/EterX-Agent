import os from 'os';
import path from 'path';
import crypto from 'crypto';
import fs from 'fs-extra';
import { readFile } from 'node:fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { getEterxWorkspaceDir } from '../storage-paths';

const execFileAsync = promisify(execFile);
const SCREEN_DIR = getEterxWorkspaceDir('temp', 'screenshots');
const cachedLinuxTool: Partial<Record<'fullscreen' | 'active_window', string>> = {};

type CaptureOptions = {
  target?: 'fullscreen' | 'active_window';
  keepFile?: boolean;
  signal?: AbortSignal;
};

function safeLabel(value: string) {
  return String(value || 'screen').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 50) || 'screen';
}

/** Capture a host screen on macOS/Linux using standard OS utilities. */
export async function capturePlatformScreen(label = 'screen', options: CaptureOptions = {}): Promise<{ path: string; base64: string } | null> {
  if (process.platform === 'win32' || options.signal?.aborted) return null;

  await fs.ensureDir(SCREEN_DIR);
  const filePath = path.join(SCREEN_DIR, `desktop_${safeLabel(label)}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.png`);
  const target = options.target === 'active_window' ? 'active_window' : 'fullscreen';
  let readSucceeded = false;

  try {
    if (process.platform === 'darwin') {
      const args = target === 'active_window'
        ? ['-x', '-w', filePath]
        : ['-x', filePath];
      await execFileAsync('screencapture', args, { timeout: 15_000, signal: options.signal });
    } else if (process.platform === 'linux') {
      const allCandidates: Array<[string, string[]]> = target === 'active_window'
        ? [
            ['gnome-screenshot', ['-w', '-f', filePath]],
            ['spectacle', ['-a', '-b', '-n', '-o', filePath]],
            ['scrot', ['-u', filePath]],
          ]
        : [
            ['grim', [filePath]],
            ['gnome-screenshot', ['-f', filePath]],
            ['spectacle', ['-b', '-n', '-o', filePath]],
            ['scrot', [filePath]],
            ['maim', [filePath]],
            ['import', ['-window', 'root', filePath]],
          ];
      const preferred = cachedLinuxTool[target];
      const candidates = preferred
        ? [...allCandidates.filter(([cmd]) => cmd === preferred), ...allCandidates.filter(([cmd]) => cmd !== preferred)]
        : allCandidates;
      let captured = false;
      for (const [command, args] of candidates) {
        if (options.signal?.aborted) return null;
        try {
          await execFileAsync(command, args, { timeout: 15_000, signal: options.signal });
          cachedLinuxTool[target] = command;
          captured = true;
          break;
        } catch {
          if (options.signal?.aborted) return null;
          if (cachedLinuxTool[target] === command) delete cachedLinuxTool[target];
        }
      }
      if (!captured) return null;
    } else {
      return null;
    }

    if (options.signal?.aborted) return null;
    const base64 = (await readFile(filePath, { signal: options.signal })).toString('base64');
    readSucceeded = true;
    return { path: filePath, base64 };
  } catch {
    return null;
  } finally {
    // Delete temp screenshots immediately unless the caller needs the file on disk (e.g. OCR).
    if (!readSucceeded || !options.keepFile) {
      await fs.unlink(filePath).catch(() => {});
    }
  }
}

export function platformScreenProvider(): string {
  if (process.platform === 'darwin') return 'macOS screencapture';
  if (process.platform === 'linux') return 'Linux screenshot utility';
  if (process.platform === 'win32') return 'Windows managed capture';
  return os.platform();
}
