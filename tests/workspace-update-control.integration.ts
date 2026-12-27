import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  formatUpdateBytes,
  formatUpdateEta,
  resolveDesktopUpdateControl,
  type DesktopUpdateState,
} from '../src/lib/desktop-updates';

const rootDir = process.cwd();
const pageTsx = fs.readFileSync(path.join(rootDir, 'src/app/page.tsx'), 'utf8');
const globalsCss = fs.readFileSync(path.join(rootDir, 'src/app/globals.css'), 'utf8');
const navTsx = fs.readFileSync(path.join(rootDir, 'src/components/layout/workspace-navigation.tsx'), 'utf8');
const navCss = fs.readFileSync(path.join(rootDir, 'src/components/layout/workspace-navigation.module.css'), 'utf8');
const settingsTsx = fs.readFileSync(path.join(rootDir, 'src/components/layout/settings-panel.tsx'), 'utf8');

const base: DesktopUpdateState = {
  status: 'idle',
  currentVersion: '0.1.63',
  percent: 0,
  message: 'Ready to check for updates',
};

// 1. Formatting helpers stay consistent for sizes and remaining transfer time.
assert.equal(formatUpdateBytes(0), '0 B');
assert.equal(formatUpdateBytes(512), '512 B');
assert.equal(formatUpdateBytes(1536), '1.5 KB');
assert.equal(formatUpdateBytes(120 * 1024 * 1024), '120 MB');
assert.equal(formatUpdateEta(50, 100, 10), '5s left');
assert.equal(formatUpdateEta(0, 120, 1), '2m left');
assert.equal(formatUpdateEta(0, 125, 1), '2m 5s left');
assert.equal(formatUpdateEta(100, 100, 10), '');
assert.equal(formatUpdateEta(10, 100, 0), '');

// 2. State machine covers every desktop updater lifecycle state.
{
  const dev = resolveDesktopUpdateControl({ ...base, status: 'development', currentVersion: 'development' });
  assert.equal(dev.mode, 'unavailable');
  assert.equal(dev.action, 'openSettings');
  assert.equal(dev.ring, 'none');

  const unsupported = resolveDesktopUpdateControl({ ...base, status: 'unsupported', message: 'AppImage required' });
  assert.equal(unsupported.mode, 'unavailable');
  assert.equal(unsupported.action, 'openSettings');
  assert.equal(unsupported.detail, 'AppImage required');

  const idle = resolveDesktopUpdateControl(base);
  assert.equal(idle.mode, 'idle');
  assert.equal(idle.action, 'openSettings');
  assert.equal(idle.ring, 'none');
  assert.equal(idle.icon, 'download');
  assert.equal(idle.detail, 'EterX v0.1.63 · Open updates');

  const current = resolveDesktopUpdateControl({ ...base, status: 'current', percent: 100 });
  assert.equal(current.mode, 'idle');
  assert.equal(current.action, 'openSettings');
  assert.equal(current.label, 'Up to date');
  assert.equal(current.ring, 'none');

  const checking = resolveDesktopUpdateControl({ ...base, status: 'checking', checking: true });
  assert.equal(checking.mode, 'checking');
  assert.equal(checking.action, 'openSettings');
  assert.equal(checking.busy, true);
  assert.equal(checking.ring, 'indeterminate');

  const available = resolveDesktopUpdateControl({
    ...base,
    status: 'available',
    availableVersion: '0.1.64',
    total: 100 * 1024 * 1024,
    checkErrorVisible: true,
    checkError: 'Background refresh failed',
  });
  assert.equal(available.mode, 'available');
  assert.equal(available.action, 'downloadUpdate');
  assert.equal(available.ring, 'none');
  assert.equal(available.showDot, true);
  assert.equal(available.progressText, 'v0.1.64');
  assert.match(available.detail || '', /100 MB/);
  assert.match(available.detail || '', /Click to download/);
  assert.equal(available.note, 'Background refresh failed');

  const startingDownload = resolveDesktopUpdateControl({
    ...base,
    status: 'downloading',
    availableVersion: '0.1.64',
    percent: 0,
    total: 50 * 1024 * 1024,
  });
  assert.equal(startingDownload.mode, 'downloading');
  assert.equal(startingDownload.ring, 'indeterminate');
  assert.equal(startingDownload.busy, true);

  const downloading = resolveDesktopUpdateControl({
    ...base,
    status: 'downloading',
    availableVersion: '0.1.64',
    percent: 42.9,
    transferred: 42 * 1024 * 1024,
    total: 100 * 1024 * 1024,
    bytesPerSecond: 4 * 1024 * 1024,
  });
  assert.equal(downloading.mode, 'downloading');
  assert.equal(downloading.ring, 'determinate');
  assert.equal(downloading.progress, 42.9);
  assert.equal(downloading.progressText, '42%');
  assert.equal(downloading.action, null);
  assert.match(downloading.detail || '', /42\.0 MB \/ 100 MB/);
  assert.match(downloading.detail || '', /4\.0 MB\/s/);

  const verifying = resolveDesktopUpdateControl({
    ...base,
    status: 'downloading',
    availableVersion: '0.1.64',
    percent: 100,
  });
  assert.equal(verifying.mode, 'verifying');
  assert.equal(verifying.ring, 'verifying');
  assert.equal(verifying.progress, 100);

  const ready = resolveDesktopUpdateControl({
    ...base,
    status: 'ready',
    availableVersion: '0.1.64',
    downloadReady: true,
    percent: 100,
  });
  assert.equal(ready.mode, 'ready');
  assert.equal(ready.action, 'installUpdate');
  assert.equal(ready.ring, 'full');
  assert.equal(ready.icon, 'restart');
  assert.equal(ready.progress, 100);

  const installing = resolveDesktopUpdateControl({
    ...base,
    status: 'installing',
    availableVersion: '0.1.64',
    downloadReady: true,
    percent: 100,
  });
  assert.equal(installing.mode, 'installing');
  assert.equal(installing.action, null);
  assert.equal(installing.busy, true);
  assert.equal(installing.icon, 'restart');
  assert.equal(installing.label, 'Restarting to update…');

  const downloadError = resolveDesktopUpdateControl({
    ...base,
    status: 'error',
    availableVersion: '0.1.64',
    downloadReady: false,
    percent: 61,
    message: 'Connection reset',
  });
  assert.equal(downloadError.mode, 'error');
  assert.equal(downloadError.action, 'downloadUpdate');
  assert.equal(downloadError.ring, 'error-progress');
  assert.equal(downloadError.progress, 61);
  assert.equal(downloadError.detail, 'Connection reset');

  const installError = resolveDesktopUpdateControl({
    ...base,
    status: 'error',
    availableVersion: '0.1.64',
    downloadReady: true,
    percent: 100,
    message: 'Could not save chats',
  });
  assert.equal(installError.mode, 'error');
  assert.equal(installError.action, 'installUpdate');
  assert.equal(installError.ring, 'error-full');
  assert.equal(installError.icon, 'restart');

  const actionErrorOnCurrent = resolveDesktopUpdateControl(
    { ...base, status: 'current' },
    null,
    'Network request failed',
  );
  assert.equal(actionErrorOnCurrent.mode, 'error');
  assert.equal(actionErrorOnCurrent.action, 'openSettings');
  assert.equal(actionErrorOnCurrent.detail, 'Network request failed');

  const actionErrorInDev = resolveDesktopUpdateControl(
    { ...base, status: 'development', currentVersion: 'development' },
    null,
    'Installed app required',
  );
  assert.equal(actionErrorInDev.mode, 'unavailable');
  assert.equal(actionErrorInDev.action, 'openSettings');
  assert.equal(actionErrorInDev.detail, 'Installed app required');
}

// 3. Top bar replaces Updates with Usage limit wired directly to toggleUsage.
assert.doesNotMatch(pageTsx, /eterx-topbar-updates/);
assert.doesNotMatch(pageTsx, /openAndStartUpdate/);
assert.doesNotMatch(pageTsx, /data-update-available/);
assert.match(pageTsx, /onClick=\{toggleUsage\}[\s\S]*?className="eterx-topbar-btn eterx-topbar-usage[^"]*"[\s\S]*?>\s*Usage limit\s*<\/button>/);
assert.doesNotMatch(globalsCss, /\.eterx-topbar-updates/);
assert.doesNotMatch(globalsCss, /\[data-update-available="true"\]/);
assert.match(globalsCss, /\.eterx-topbar-actions > \.eterx-topbar-usage/);

// 4. Right rail places update control above Computer Use and Usage:
// available/ready actions stay inline with the blue ring; nothing-new opens Settings -> Updates.
const utilityBlock = navTsx.match(/<div className=\{styles\.utility\}>([\s\S]*?)<\/div>/)?.[1] || '';
assert.ok(utilityBlock.length > 0, 'Expected utility block in WorkspaceNavigation');
const updatePos = utilityBlock.indexOf('<DesktopUpdateShortcut');
const computerPos = utilityBlock.indexOf('<ComputerShortcut');
const usagePos = utilityBlock.indexOf('onClick={onToggleUsage}');
assert.ok(updatePos >= 0 && computerPos > updatePos && usagePos > computerPos,
  'Expected DesktopUpdateShortcut above ComputerShortcut and Usage');
assert.match(navTsx, /<DesktopUpdateShortcut update=\{update\} onOpenSettings=\{onOpenSettings\} \/>/);
const updateComponent = navTsx.slice(navTsx.indexOf('function DesktopUpdateShortcut'), navTsx.indexOf('export const WorkspaceNavigation'));
assert.match(updateComponent, /if \(control\.action === 'downloadUpdate'\) \{[\s\S]*?onRunAction\('downloadUpdate'\);[\s\S]*?return;/);
assert.match(updateComponent, /if \(control\.action === 'installUpdate'\) \{[\s\S]*?onRunAction\('installUpdate'\);[\s\S]*?return;/);
assert.match(updateComponent, /if \(control\.action === 'openSettings'\) \{[\s\S]*?onOpenSettings\('updates'\);[\s\S]*?return;/);
assert.match(navTsx, /RotateCcw/);
assert.match(navTsx, /control\.icon === 'restart' \? RotateCcw : Download/);
assert.doesNotMatch(navCss, /\.updateButton\s*\{[^}]*border-radius:\s*9999px/);
assert.match(navCss, /\.updateRingSpin[\s\S]*?transform-box:\s*view-box;/);
assert.match(navCss, /@keyframes update-icon-spin-ccw/);
assert.match(navCss, /\.updateDot\s*\{[^}]*top:\s*1px;[^}]*right:\s*1px;[^}]*width:\s*8px;[^}]*height:\s*8px;/);
assert.match(navCss, /stroke-dashoffset 280ms/);
assert.match(navCss, /@media \(prefers-reduced-motion: reduce\)/);

// 5. Settings updates tab reuses shared formatting helpers.
assert.match(settingsTsx, /import \{ formatUpdateBytes, formatUpdateEta, useDesktopUpdates \} from '\.\.\/\.\.\/lib\/desktop-updates';/);
assert.doesNotMatch(settingsTsx, /const formatUpdateBytes =/);
assert.doesNotMatch(settingsTsx, /const formatUpdateEta =/);

console.log('Workspace update control integration checks passed.');
