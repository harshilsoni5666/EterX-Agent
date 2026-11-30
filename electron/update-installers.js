const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');

const run = promisify(execFile);

const WAIT_FOR_APP_EXIT_COMMAND = `
wait_for_app_exit() {
  wait_count=0
  while kill -0 "$1" 2>/dev/null && [ "$wait_count" -lt 120 ]; do
    sleep 0.25
    wait_count=$((wait_count + 1))
  done
  ! kill -0 "$1" 2>/dev/null
}
`;

async function spawnInstaller(executable, args, { cwd, env, installLog }) {
  const log = await fs.promises.open(installLog, 'a', 0o600);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(executable, args, {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', log.fd, log.fd],
        windowsHide: true,
      });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  } finally {
    await log.close().catch(() => {});
  }
}

const WINDOWS_UPDATE_COMMAND = `
$ErrorActionPreference = 'Stop'
$appPath = $env:ETERX_UPDATE_APP_PATH
$appPid = [int]$env:ETERX_UPDATE_APP_PID
$installerOptions = @{
  FilePath = $env:ETERX_UPDATE_INSTALLER
  ArgumentList = $env:ETERX_UPDATE_INSTALLER_ARGS
  WorkingDirectory = [IO.Path]::GetDirectoryName($env:ETERX_UPDATE_INSTALLER)
  WindowStyle = 'Hidden'
  PassThru = $true
  Wait = $true
}
if ($env:ETERX_UPDATE_REQUIRE_ADMIN -eq '1') { $installerOptions.Verb = 'RunAs' }
Remove-Item Env:ETERX_UPDATE_APP_PATH, Env:ETERX_UPDATE_APP_PID, Env:ETERX_UPDATE_INSTALLER, Env:ETERX_UPDATE_INSTALLER_ARGS, Env:ETERX_UPDATE_REQUIRE_ADMIN

$appProcess = Get-Process -Id $appPid -ErrorAction SilentlyContinue
if ($appProcess) {
  try {
    if (-not $appProcess.WaitForExit(30000)) {
      Write-Output 'EterX did not exit. The installer was left unused.'
      exit 1
    }
  } catch {
    if (Get-Process -Id $appPid -ErrorAction SilentlyContinue) { throw }
  }
}

try {
  try {
    $installer = Start-Process @installerOptions
  } catch {
    $cause = $_.Exception.GetBaseException()
    if ($installerOptions.ContainsKey('Verb') -or $cause.NativeErrorCode -notin 5, 740) { throw }
    $installer = Start-Process @installerOptions -Verb RunAs
  }
  Write-Output "Windows update installer exited with code $($installer.ExitCode)."
} catch {
  Write-Output "Windows update installer failed: $($_.Exception.Message)"
} finally {
  Start-Process -FilePath $appPath -WorkingDirectory ([IO.Path]::GetDirectoryName($appPath))
}
`;

async function launchWindowsUpdateInstaller(updater, { appPath, installLog }) {
  const installerPath = updater.downloadedUpdateHelper?.file || updater.installerPath;
  if (!installerPath) throw new Error('The downloaded Windows installer is no longer available.');
  const args = ['--updated', '/S'];
  const packageFile = updater.downloadedUpdateHelper?.packageFile;
  if (packageFile) args.push(`--package-file="${packageFile}"`);
  // NSIS reads the final /D argument as a raw path, including spaces.
  args.push(`/D=${path.dirname(appPath)}`);
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // The detached process waits for the old executable to unlock, then
  // reopens whichever version is installed when the installer finishes.
  await spawnInstaller(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(WINDOWS_UPDATE_COMMAND, 'utf16le').toString('base64'),
  ], {
    cwd: path.dirname(installerPath),
    installLog,
    env: {
      ...process.env,
      ETERX_UPDATE_APP_PATH: appPath,
      ETERX_UPDATE_APP_PID: String(process.pid),
      ETERX_UPDATE_INSTALLER: installerPath,
      ETERX_UPDATE_INSTALLER_ARGS: args.join(' '),
      ETERX_UPDATE_REQUIRE_ADMIN: updater.downloadedUpdateHelper?.downloadedFileInfo?.isAdminRightsRequired ? '1' : '0',
    },
  });
}

async function macBundleHasDeveloperSignature(bundlePath) {
  if (!bundlePath) throw new Error('The running EterX application bundle could not be located.');
  try {
    const { stderr } = await run('/usr/bin/codesign', ['-dvv', bundlePath], {
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 10_000,
    });
    return /^Authority=(?:Developer ID Application|Apple Distribution|Mac App Distribution)/m.test(stderr);
  } catch (error) {
    if (/code object is not signed at all/i.test(error.stderr || '')) return false;
    throw error;
  }
}

async function prepareSignedMacUpdate(updater) {
  const nativeUpdater = updater.nativeUpdater;
  if (!nativeUpdater) throw new Error('The native macOS updater is unavailable.');
  if (updater.squirrelDownloadedUpdate) return;

  await new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      nativeUpdater.removeListener('update-downloaded', ready);
      nativeUpdater.removeListener('update-not-available', unavailable);
      nativeUpdater.removeListener('error', finish);
      if (error) reject(error);
      else resolve();
    };
    const ready = () => finish();
    const unavailable = () => finish(new Error('macOS could not stage the downloaded update. Try restarting to update again.'));
    const timer = setTimeout(() => finish(new Error('macOS is taking too long to prepare the downloaded update. Try again.')), 5 * 60_000);
    nativeUpdater.once('update-downloaded', ready);
    nativeUpdater.once('update-not-available', unavailable);
    nativeUpdater.once('error', finish);
    try {
      nativeUpdater.checkForUpdates();
    } catch (error) {
      finish(error);
    }
  });
}

async function prepareUnsignedMacUpdate(archivePath, bundlePath) {
  const targetPath = await fs.promises.realpath(bundlePath);
  const parent = path.dirname(targetPath);
  const transactionRoot = await fs.promises.mkdtemp(path.join(parent, '.eterx-update-'));
  const prepared = {
    targetPath,
    transactionRoot,
    stagingPath: path.join(transactionRoot, 'next.app'),
    previousPath: path.join(transactionRoot, 'previous.app'),
  };
  try {
    const extractRoot = path.join(transactionRoot, 'archive');
    await run('/usr/bin/ditto', ['-x', '-k', archivePath, extractRoot], { timeout: 10 * 60_000 });
    const { stdout } = await run('/usr/bin/find', [extractRoot, '-type', 'd', '-name', 'EterX.app', '-prune', '-print0']);
    const bundles = stdout.split('\0').filter(Boolean);
    if (bundles.length !== 1) throw new Error('The verified update archive must contain one EterX.app bundle.');
    await fs.promises.rename(bundles[0], prepared.stagingPath);
    const executable = path.join(prepared.stagingPath, 'Contents', 'MacOS', 'EterX');
    const executableStat = await fs.promises.lstat(executable);
    if (!executableStat.isFile()) throw new Error('The verified macOS update is missing the EterX executable.');
    await fs.promises.chmod(executable, executableStat.mode | 0o700);
    await run('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', prepared.stagingPath]).catch(() => {});
    try {
      await run('/usr/bin/codesign', ['--verify', '--deep', prepared.stagingPath]);
    } catch {
      await run('/usr/bin/codesign', [
        '--force', '--deep', '--sign', '-', '--preserve-metadata=entitlements,flags,runtime', prepared.stagingPath,
      ]);
    }
    return prepared;
  } catch (error) {
    await discardMacBundleUpdate(prepared).catch(() => {});
    throw error;
  }
}

const MACOS_UPDATE_COMMAND = WAIT_FOR_APP_EXIT_COMMAND + String.raw`
set -eu
app_pid="$1"
target="$2"
staging="$3"
previous="$4"
transaction="$5"
executable_pattern="$6"
parent_exited=0
previous_moved=0
replacement_installed=0

cleanup() {
  exit_code=$?
  trap - EXIT INT TERM HUP
  if [ "$previous_moved" -eq 1 ] && [ -d "$previous" ]; then
    if [ "$replacement_installed" -eq 1 ]; then
      if /usr/bin/pgrep -f "$executable_pattern" >/dev/null 2>&1; then exit "$exit_code"; fi
      if ! mv "$target" "$staging"; then
        printf 'Could not move the replacement. The previous bundle is at %s\n' "$previous"
        exit 1
      fi
    fi
    if ! mv "$previous" "$target"; then
      if [ "$replacement_installed" -eq 1 ]; then mv "$staging" "$target" || true; fi
      printf 'Could not restore the previous bundle from %s\n' "$previous"
      exit 1
    fi
    printf '%s\n' 'The updated app could not open. Restored the previous bundle.'
    previous_moved=0
  fi
  rm -rf "$transaction"
  if [ "$previous_moved" -eq 0 ] && [ "$parent_exited" -eq 1 ]; then
    /usr/bin/open "$target" || true
  fi
  exit "$exit_code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

if ! wait_for_app_exit "$app_pid"; then
  printf '%s\n' 'EterX did not exit. The installed bundle was left in place.'
  exit 1
fi
parent_exited=1

mv "$target" "$previous"
previous_moved=1
mv "$staging" "$target"
replacement_installed=1
printf 'Opening the updated bundle at %s\n' "$target"
# The replacement retires its backup when its app window loads.
/usr/bin/open -n -W "$target"
`;

async function launchUnsignedMacUpdate(prepared, installLog) {
  const executable = path.join(prepared.targetPath, 'Contents', 'MacOS', 'EterX');
  const escapedExecutable = executable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await spawnInstaller('/bin/sh', [
    '-c', MACOS_UPDATE_COMMAND, 'eterx-macos-update',
    String(process.pid), prepared.targetPath, prepared.stagingPath, prepared.previousPath,
    prepared.transactionRoot, `^${escapedExecutable}([[:space:]]|$)`,
  ], { cwd: path.dirname(prepared.targetPath), installLog });
}

function discardMacBundleUpdate(prepared) {
  return discardUpdateStaging(prepared, 'next.app', 'previous.app');
}

async function prepareAppImageUpdate(archivePath, appImagePath) {
  if (typeof appImagePath !== 'string' || !path.isAbsolute(appImagePath)) {
    throw new Error('The installed AppImage path is unavailable. Reopen the official AppImage and try again.');
  }
  // Resolve symlinks without replacing the user's launcher or changing its name.
  const targetPath = await fs.promises.realpath(appImagePath);
  const targetStat = await fs.promises.stat(targetPath);
  if (!targetStat.isFile()) throw new Error('The installed AppImage is not a regular file.');
  const parent = path.dirname(targetPath);
  await fs.promises.access(parent, fs.constants.W_OK | fs.constants.X_OK);
  const transactionRoot = await fs.promises.mkdtemp(path.join(parent, '.eterx-update-'));
  const prepared = {
    targetPath,
    transactionRoot,
    stagingPath: path.join(transactionRoot, 'next.AppImage'),
    previousPath: path.join(transactionRoot, 'previous.AppImage'),
  };
  try {
    // Copy across filesystems before touching the running image. Disk-full and
    // permissions failures leave the installed application intact.
    await fs.promises.copyFile(archivePath, prepared.stagingPath, fs.constants.COPYFILE_EXCL);
    await fs.promises.chmod(prepared.stagingPath, (targetStat.mode & 0o777) | 0o700);
    try {
      await fs.promises.link(targetPath, prepared.previousPath);
    } catch {
      // Removable filesystems may not support hard links.
      await fs.promises.copyFile(targetPath, prepared.previousPath, fs.constants.COPYFILE_EXCL);
    }
    return prepared;
  } catch (error) {
    await discardAppImageUpdate(prepared).catch(() => {});
    throw error;
  }
}

const APPIMAGE_UPDATE_COMMAND = WAIT_FOR_APP_EXIT_COMMAND + String.raw`
app_pid="$1"
target="$2"
staging="$3"
previous="$4"
launcher="$5"
transaction="$6"
shift 6

discard_staging() {
  rm -f -- "$staging" "$previous"
  rmdir -- "$transaction"
}

if ! wait_for_app_exit "$app_pid"; then
  printf '%s\n' 'EterX did not exit. The installed AppImage was left in place.'
  discard_staging
  exit 1
fi

if ! mv -fT -- "$staging" "$target"; then
  printf '%s\n' 'Could not replace the AppImage. Reopening the previous version.'
  discard_staging
  exec "$launcher" "$@"
fi

if "$launcher" "$@" >/dev/null 2>&1; then exit 0; fi
# The new app removes its backup after its window loads.
if [ -f "$previous" ]; then
  printf '%s\n' 'The updated AppImage could not open. Restoring the previous version.'
  mv -fT -- "$previous" "$target" || exit 1
  rmdir -- "$transaction"
  exec "$launcher" "$@"
fi
`;

async function launchAppImageUpdate(prepared, { appImagePath, args, installLog }) {
  const env = { ...process.env, APPIMAGE_SILENT_INSTALL: 'true' };
  const mountPath = env.APPDIR && path.resolve(env.APPDIR);
  if (mountPath) {
    for (const key of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR', 'NODE_PATH']) {
      if (!env[key]) continue;
      const entries = env[key].split(path.delimiter)
        .filter(entry => entry !== mountPath && !entry.startsWith(`${mountPath}${path.sep}`));
      if (entries.length) env[key] = entries.join(path.delimiter);
      else delete env[key];
    }
  }
  for (const key of ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD', 'APPIMAGE_EXIT_AFTER_INSTALL', 'ELECTRON_RUN_AS_NODE']) {
    delete env[key];
  }
  await spawnInstaller('/bin/sh', [
    '-c', APPIMAGE_UPDATE_COMMAND, 'eterx-appimage-update',
    String(process.pid), prepared.targetPath, prepared.stagingPath,
    prepared.previousPath, appImagePath, prepared.transactionRoot, ...args,
  ], { cwd: path.dirname(prepared.targetPath), env, installLog });
}

function discardAppImageUpdate(prepared) {
  return discardUpdateStaging(prepared, 'next.AppImage', 'previous.AppImage');
}

async function discardUpdateStaging(prepared, stagingName, previousName) {
  if (!prepared) return;
  // This can also be called from a receipt read after restarting. Only remove
  // our own transaction directory beside this exact AppImage, never a launcher
  // directory or an arbitrary path from a damaged receipt.
  const { targetPath, transactionRoot, stagingPath, previousPath } = prepared;
  if (![targetPath, transactionRoot, stagingPath, previousPath].every(value => typeof value === 'string' && path.isAbsolute(value)) ||
    path.dirname(transactionRoot) !== path.dirname(targetPath) ||
    !path.basename(transactionRoot).startsWith('.eterx-update-') ||
    stagingPath !== path.join(transactionRoot, stagingName) ||
    previousPath !== path.join(transactionRoot, previousName)) {
    throw new Error('The update recovery paths are invalid.');
  }
  try {
    const transactionStat = await fs.promises.lstat(transactionRoot);
    if (!transactionStat.isDirectory() || transactionStat.isSymbolicLink()) {
      throw new Error('The update recovery directory is invalid.');
    }
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  // Retire the rollback path atomically before deleting files in the backup.
  try {
    await fs.promises.rename(previousPath, path.join(transactionRoot, 'retired'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await fs.promises.rm(prepared.transactionRoot, { recursive: true, force: true });
}

module.exports = {
  launchWindowsUpdateInstaller,
  macBundleHasDeveloperSignature,
  prepareSignedMacUpdate,
  prepareUnsignedMacUpdate,
  launchUnsignedMacUpdate,
  discardMacBundleUpdate,
  prepareAppImageUpdate,
  launchAppImageUpdate,
  discardAppImageUpdate,
};
