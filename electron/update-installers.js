const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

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
if ($appProcess -and -not $appProcess.WaitForExit(30000)) {
  Write-Output 'EterX did not exit. The installer was left unused.'
  exit 1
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

const APPIMAGE_UPDATE_COMMAND = String.raw`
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

wait_count=0
while kill -0 "$app_pid" 2>/dev/null && [ "$wait_count" -lt 120 ]; do
  sleep 0.25
  wait_count=$((wait_count + 1))
done
if kill -0 "$app_pid" 2>/dev/null; then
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

async function discardAppImageUpdate(prepared) {
  if (!prepared) return;
  // This can also be called from a receipt read after restarting. Only remove
  // our own transaction directory beside this exact AppImage, never a launcher
  // directory or an arbitrary path from a damaged receipt.
  const { targetPath, transactionRoot, stagingPath, previousPath } = prepared;
  if (![targetPath, transactionRoot, stagingPath, previousPath].every(value => typeof value === 'string' && path.isAbsolute(value)) ||
    path.dirname(transactionRoot) !== path.dirname(targetPath) ||
    !path.basename(transactionRoot).startsWith('.eterx-update-') ||
    stagingPath !== path.join(transactionRoot, 'next.AppImage') ||
    previousPath !== path.join(transactionRoot, 'previous.AppImage')) {
    throw new Error('The AppImage update recovery paths are invalid.');
  }
  try {
    const transactionStat = await fs.promises.lstat(transactionRoot);
    if (!transactionStat.isDirectory() || transactionStat.isSymbolicLink()) {
      throw new Error('The AppImage update recovery directory is invalid.');
    }
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  await fs.promises.rm(prepared.transactionRoot, { recursive: true, force: true });
}

module.exports = { launchWindowsUpdateInstaller, prepareAppImageUpdate, launchAppImageUpdate, discardAppImageUpdate };
