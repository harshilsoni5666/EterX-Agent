const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const {
  MACOS_UPDATE_COMMAND,
  APPIMAGE_UPDATE_COMMAND,
  windowsUpdateInProgress,
  applyMacAdhocSignatureWithEntitlements,
  launchWindowsUpdateInstaller,
  prepareAppImageUpdate,
  discardMacBundleUpdate,
  discardAppImageUpdate,
  stopAppImageZygotesBeforeExit,
} = require('../electron/update-installers');

async function waitForCondition(predicate, timeoutMs = 15_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

async function testWindowsRealDetachedUpdater() {
  if (process.platform !== 'win32') return;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eterx-win-restart test-'));
  const appDir = path.join(root, 'Program Files', 'EterX App');
  const dlDir = path.join(root, 'downloads');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(dlDir, { recursive: true });

  const installLog = path.join(root, 'update-install.log');
  const installedMarker = path.join(root, 'installed.txt');
  const relaunchedMarker = path.join(root, 'relaunched.txt');
  const installerCmd = path.join(dlDir, 'EterX Setup 0.2.0.cmd');
  const appCmd = path.join(appDir, 'EterX.cmd');
  const packageFile = path.join(dlDir, 'package file.7z');
  fs.writeFileSync(packageFile, 'dummy-package', 'utf8');

  // Fake app binary (.cmd) marks when relaunched cleanly with cwd === appDir.
  fs.writeFileSync(appCmd, [
    '@echo off',
    `> "${relaunchedMarker}" echo %CD%`,
  ].join('\r\n'), 'utf8');

  // Fake NSIS installer (.cmd) captures exact raw CLI arguments including spaces in /D=...
  fs.writeFileSync(installerCmd, [
    '@echo off',
    `> "${installedMarker}" echo %*`,
  ].join('\r\n'), 'utf8');

  // Spawn a separate parent Node process that launches the Windows updater and exits immediately.
  const childRunner = `
    const { launchWindowsUpdateInstaller, windowsUpdateInProgress } = require(${JSON.stringify(require.resolve('../electron/update-installers'))});
    (async () => {
      await launchWindowsUpdateInstaller(
        {
          downloadedUpdateHelper: {
            file: ${JSON.stringify(installerCmd)},
            packageFile: ${JSON.stringify(packageFile)},
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        },
        {
          appPath: ${JSON.stringify(appCmd)},
          installLog: ${JSON.stringify(installLog)},
          showProgress: false,
        }
      );
      if (!windowsUpdateInProgress(${JSON.stringify(appCmd)}, ${JSON.stringify(installLog)})) {
        throw new Error('The helper did not acquire the update lock before handoff.');
      }
      process.exit(0);
    })().catch((err) => { console.error(err); process.exit(1); });
  `;

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', childRunner], { stdio: 'pipe', windowsHide: true });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`Launcher child failed (${code}): ${stderr}`));
      });
    });

    const finished = await waitForCondition(
      () => fs.existsSync(installedMarker) && fs.existsSync(relaunchedMarker),
      20_000,
    );
    assert.equal(finished, true, `Timed out waiting for Windows updater. Log:\n${fs.existsSync(installLog) ? fs.readFileSync(installLog, 'utf8') : '(no log)'}`);

    const argsCaptured = fs.readFileSync(installedMarker, 'utf8').trim();
    assert.ok(argsCaptured.includes('--updated'), `Missing --updated in: ${argsCaptured}`);
    assert.ok(argsCaptured.includes('/S'), `Missing /S in: ${argsCaptured}`);
    assert.ok(argsCaptured.includes(`--package-file="${packageFile}"`), `Missing quoted package-file in: ${argsCaptured}`);
    assert.ok(argsCaptured.endsWith(`/D=${appDir}`), `Expected unquoted final /D=${appDir}, got: ${argsCaptured}`);

    const relaunchCwd = fs.readFileSync(relaunchedMarker, 'utf8').trim();
    assert.equal(relaunchCwd.toLowerCase(), appDir.toLowerCase());
    assert.equal(windowsUpdateInProgress(appCmd, installLog), false);

    const logText = fs.readFileSync(installLog, 'utf8');
    assert.ok(logText.includes('Windows updater started for pid'));
    assert.ok(logText.includes('Windows update installer exited with code 0.'));
    assert.ok(logText.includes(`Relaunching EterX from ${appCmd}`));

    // Confirm temporary update work directory was cleaned up automatically.
    const cleaned = await waitForCondition(
      () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('eterx-win-update-') && (() => {
        try {
          const cfg = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), name, 'config.json'), 'utf8'));
          return cfg.installLog === installLog;
        } catch {
          return false;
        }
      })()).length === 0,
      3_000,
    );
    assert.ok(cleaned, 'The Windows helper left its temporary files behind.');
    await assert.rejects(
      launchWindowsUpdateInstaller({ installerPath: path.join(dlDir, 'missing.exe') }, {
        appPath: appCmd, installLog, showProgress: false,
      }),
      /could not prepare the update/,
    );
    assert.equal(windowsUpdateInProgress(appCmd, installLog), false);
  } finally {
    // PowerShell releases its working directory as the helper exits.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  }
}

async function testMacOsSigningAndUpdateScript() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eterx-mac-test-'));
  const bundlePath = path.join(root, 'EterX.app');
  fs.mkdirSync(bundlePath, { recursive: true });
  try {
    const calls = [];
    let attempt = 0;
    await applyMacAdhocSignatureWithEntitlements(bundlePath, async (cmd, args) => {
      calls.push([cmd, ...args]);
      attempt += 1;
      // Fail outer-only verification once so fallback deep ad-hoc signing is exercised.
      if (attempt === 2) {
        const plistPath = path.join(root, 'eterx-entitlements.plist');
        const plist = fs.readFileSync(plistPath, 'utf8');
        assert.ok(plist.includes('com.apple.security.cs.allow-jit'));
        assert.ok(plist.includes('com.apple.security.cs.allow-unsigned-executable-memory'));
        assert.ok(plist.includes('com.apple.security.cs.disable-library-validation'));
        throw new Error('sealed resource missing');
      }
      return { stdout: '', stderr: '' };
    });
    assert.equal(calls.length, 4);
    assert.ok(!calls[0].includes('--deep'));
    assert.ok(calls[2].includes('--deep'));
    assert.equal(fs.existsSync(path.join(root, 'eterx-entitlements.plist')), false);

    // Ensure MACOS_UPDATE_COMMAND does not block forever on `open -n -W`.
    assert.ok(!MACOS_UPDATE_COMMAND.includes('/usr/bin/open -n -W'));
    assert.ok(MACOS_UPDATE_COMMAND.includes('/usr/bin/open -n "$target"'));
    assert.ok(MACOS_UPDATE_COMMAND.includes('replacement_confirmed=1'));

    await assert.rejects(
      () => discardMacBundleUpdate({
        targetPath: path.join(root, 'EterX.app'),
        transactionRoot: path.join(root, 'bad-dir'),
        stagingPath: path.join(root, 'bad-dir', 'next.app'),
        previousPath: path.join(root, 'bad-dir', 'previous.app'),
      }),
      /invalid/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function testLinuxAppImageAndZygoteCleanup() {
  // Verify script closes extra file descriptors, detaches in background, and cleans up zygotes.
  assert.ok(APPIMAGE_UPDATE_COMMAND.includes('spawn_detached_appimage'));
  assert.ok(APPIMAGE_UPDATE_COMMAND.includes('/proc/self/fd/*'));
  assert.ok(!APPIMAGE_UPDATE_COMMAND.includes('\nif "$launcher" "$@" >/dev/null 2>&1; then exit 0; fi'));

  // Mock /proc layout with 1 zygote child and 1 non-zygote child.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eterx-proc-test-'));
  try {
    const pid = 4242;
    fs.mkdirSync(path.join(root, String(pid), 'task', '4242'), { recursive: true });
    fs.writeFileSync(path.join(root, String(pid), 'task', '4242', 'children'), '5001 5002\n');
    fs.mkdirSync(path.join(root, '5001'), { recursive: true });
    fs.writeFileSync(path.join(root, '5001', 'cmdline'), '/app/eterx\0--type=zygote\0--no-sandbox');
    fs.writeFileSync(path.join(root, '5001', 'stat'), '5001 (eterx) Z 4242');
    fs.mkdirSync(path.join(root, '5002'), { recursive: true });
    fs.writeFileSync(path.join(root, '5002', 'cmdline'), '/app/eterx\0--type=renderer');
    fs.writeFileSync(path.join(root, '5002', 'stat'), '5002 (eterx) S 4242');

    const killed = [];
    const zygotes = stopAppImageZygotesBeforeExit(pid, {
      procRoot: root,
      killFn: (targetPid, sig) => killed.push([targetPid, sig]),
      waitMs: 50,
    });
    assert.deepEqual(zygotes, [5001]);
    assert.deepEqual(killed, [[5001, 'SIGKILL']]);

    await assert.rejects(
      () => discardAppImageUpdate({
        targetPath: '/tmp/EterX.AppImage',
        transactionRoot: '/tmp/not-eterx',
        stagingPath: '/tmp/not-eterx/next.AppImage',
        previousPath: '/tmp/not-eterx/previous.AppImage',
      }),
      /invalid/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

}

function runUpdateShell(shell, root, command, args, expectedStatus) {
  const result = spawnSync(shell, ['-c', command, 'update-test', '99999999', ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, expectedStatus, result.stdout + result.stderr);
}

async function testReplacementAndRollback() {
  const shell = process.platform === 'win32'
    ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'sh.exe') : '/bin/sh';
  if (!fs.existsSync(shell)) return;

  // Exercise the actual rename and rollback logic with simulated macOS
  // launch services. Inject a fault at each step of the bundle exchange.
  for (const failure of ['first', 'second', 'open', 'none']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eterx-bundle-'));
    try {
      fs.mkdirSync(path.join(root, 'Installed App'));
      fs.mkdirSync(path.join(root, 'txn', 'next.app'), { recursive: true });
      fs.writeFileSync(path.join(root, 'Installed App', 'version'), 'old');
      fs.writeFileSync(path.join(root, 'txn', 'next.app', 'version'), 'new');
      const script = `
        mv() {
          if [ "${failure}" = first ] && [ "$1" = 'Installed App' ]; then return 1; fi
          if [ "${failure}" = second ] && [ "$1" = txn/next.app ]; then return 1; fi
          command mv "$@"
        }
        open_bundle() {
          version=$(cat "$2/version") || return 1
          if [ "${failure}" = open ] && [ "$version" = new ]; then return 1; fi
          printf '%s' "$version" >> launched
        }
      ` + MACOS_UPDATE_COMMAND.replaceAll('/usr/bin/open', 'open_bundle')
        .replaceAll('/usr/bin/pgrep', failure === 'none' ? 'true' : 'false');
      runUpdateShell(shell, root, script, [
        'Installed App', 'txn/next.app', 'txn/previous.app', 'txn', 'test',
      ], failure === 'none' ? 0 : 1);
      const expected = failure === 'none' ? 'new' : 'old';
      assert.equal(fs.readFileSync(path.join(root, 'Installed App', 'version'), 'utf8'), expected);
      assert.equal(fs.readFileSync(path.join(root, 'launched'), 'utf8'), expected);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // The AppImage command uses GNU mv -T, which is unavailable on macOS.
  if (process.platform === 'darwin') return;
  for (const failedLaunch of [false, true]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eterx-image-'));
    try {
      const target = path.join(root, 'EterX AppImage');
      const download = path.join(root, 'download');
      fs.writeFileSync(target, '#!/bin/sh\necho "old $1" > launched\n', { mode: 0o755 });
      fs.writeFileSync(download, failedLaunch ? '#!/bin/sh\nexit 1\n' : '#!/bin/sh\necho "new $1" > launched\n');
      const prepared = await prepareAppImageUpdate(download, target);
      const txn = path.basename(prepared.transactionRoot);
      runUpdateShell(shell, root, APPIMAGE_UPDATE_COMMAND, [
        './EterX AppImage', txn + '/next.AppImage', txn + '/previous.AppImage',
        './EterX AppImage', txn, 'two words',
      ], failedLaunch ? 1 : 0);
      const marker = path.join(root, 'launched');
      assert.ok(await waitForCondition(() => fs.existsSync(marker) && fs.statSync(marker).size > 0, 3000));
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), (failedLaunch ? 'old' : 'new') + ' two words');
      if (!failedLaunch) await discardAppImageUpdate(prepared);
      assert.equal(fs.existsSync(prepared.transactionRoot), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

async function testMainLifecycleHooks() {
  const source = fs.readFileSync('electron/main.js', 'utf8');
  assert.ok(source.includes('function destroyDesktopWindowsForUpdate()'));
  assert.ok(source.includes("nativeUpdater?.on?.('before-quit-for-update'"));
  assert.ok(source.includes('stopAppImageZygotesBeforeExit(process.pid)'));
  assert.ok(source.includes('gatewayDaemon?.stop'));
  assert.ok(source.includes('enhanceUpdaterDownloadPipeline'));

  const section = (start, end) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    return source.slice(from, to);
  };
  const ipcMain = new EventEmitter();
  ipcMain.handle = (channel, handler) => { ipcMain[channel] = handler; };
  const sender = Object.assign(new EventEmitter(), {
    getURL: () => 'http://127.0.0.1:3000',
    isDestroyed: () => false,
    send(_channel, requestId) {
      ipcMain.emit('desktop-durable-flush-complete', { sender: {} }, requestId, true);
      this.emit('render-process-gone');
    },
  });
  const calls = [];
  const context = vm.createContext({
    ipcMain, setTimeout, clearTimeout, logToFile() {},
    mainWindow: { webContents: sender, isDestroyed: () => false }, chatWindows: [],
    pendingRendererFlushes: new Map(), rendererFlushSequence: 0,
    isQuitting: false, desktopRestartPending: false, rendererReloadPending: false,
    desktopUpdateInstallPromise: null, desktopUpdateRecoveryPromise: null, IS_DESKTOP_DEVELOPMENT: false,
    process: { platform: 'linux', env: { APPIMAGE: '/apps/EterX.AppImage' }, argv: ['mounted', '--background', '--example'] },
    app: { relaunch: options => calls.push([options.execPath, ...options.args]) },
    prepareDesktopClose: async () => false,
    notifyDesktopResume: () => calls.push('resume'),
    stopPackagedServer: () => calls.push('stop'),
    quitForDesktopRestart: () => calls.push('quit'),
  });
  vm.runInContext([
    section('async function requestRendererDurableFlush', 'function desktopBackgroundPolicy'),
    section("ipcMain.on('desktop-durable-flush-complete'", 'function isMainWindowVisible'),
    section("ipcMain.handle('app-restart'", "ipcMain.handle('app-close'"),
  ].join('\n'), context);
  assert.equal(await context.requestRendererDurableFlush(), false);
  assert.equal(context.pendingRendererFlushes.size, 0);
  assert.equal(sender.listenerCount('destroyed'), 0);
  sender.send = (_channel, id) => ipcMain.emit('desktop-durable-flush-complete', { sender }, id, true);
  assert.equal(await context.requestRendererDurableFlush(), true);
  assert.equal(sender.listenerCount('render-process-gone'), 0);
  assert.equal(await ipcMain['app-restart'](), false);
  assert.deepEqual(calls, ['resume']);
  context.prepareDesktopClose = async () => true;
  const restart = ipcMain['app-restart']();
  assert.equal(await ipcMain['app-restart'](), false);
  assert.equal(await restart, true);
  assert.deepEqual(calls, ['resume', ['/apps/EterX.AppImage', '--example'], 'stop', 'quit']);
}

(async () => {
  await testWindowsRealDetachedUpdater();
  await testMacOsSigningAndUpdateScript();
  await testLinuxAppImageAndZygoteCleanup();
  await testReplacementAndRollback();
  await testMainLifecycleHooks();
  console.log('Desktop update restart tests passed.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
