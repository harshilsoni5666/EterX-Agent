import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

async function executable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch { return false; }
}

/** Locate an installed binary without opening or inspecting personal profiles. */
export async function findPreviewChromium(): Promise<string | undefined> {
  const candidates: string[] = [];
  const windows = process.platform === 'win32';
  const binaries = windows ? ['chrome.exe', 'msedge.exe', 'brave.exe', 'chromium.exe'] : [
    'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser',
    'brave', 'microsoft-edge', 'microsoft-edge-stable',
  ];
  if (windows) {
    const roots = new Set([
      process.env.ProgramW6432, process.env.ProgramFiles || 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', process.env.LOCALAPPDATA,
    ]);
    for (const relative of [
      'Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe',
      'BraveSoftware/Brave-Browser/Application/brave.exe', 'Chromium/Application/chrome.exe',
    ]) {
      for (const root of roots) if (root) candidates.push(path.join(root, relative));
    }
  } else if (process.platform === 'darwin') {
    for (const name of ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium']) {
      for (const root of ['/Applications', path.join(homedir(), 'Applications')]) {
        candidates.push(path.join(root, name + '.app', 'Contents', 'MacOS', name));
      }
    }
  }
  const directories = new Set((process.env.PATH || '').split(path.delimiter));
  if (process.platform === 'linux') for (const dir of ['/usr/bin', '/snap/bin']) directories.add(dir);
  for (const dir of directories) {
    if (path.isAbsolute(dir)) for (const name of binaries) candidates.push(path.join(dir, name));
  }
  for (const file of candidates) if (await executable(file)) return file;
  if (windows) {
    for (const name of binaries) {
      for (const hive of ['HKCU', 'HKLM']) {
        try {
          const { stdout } = await execute('reg.exe', [
            'query', hive + '\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\' + name, '/ve',
          ], { timeout: 1000, windowsHide: true });
          const file = stdout.match(/REG_SZ\s+"?(.+?\.exe)"?\s*$/im)?.[1];
          if (file && path.isAbsolute(file) && await executable(file)) return file;
        } catch { /* Browser has no App Paths registration. */ }
      }
    }
  }
}
