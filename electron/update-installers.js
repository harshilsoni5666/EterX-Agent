const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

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
    await log.close();
  }
}

function windowsUpdateLockPath(appPath, installLog) {
  const key = require('crypto').createHash('sha256').update(path.resolve(appPath).toLowerCase()).digest('hex');
  return path.join(path.dirname(installLog), `update-${key}.lock`);
}

function windowsUpdateInProgress(appPath, installLog) {
  // The updater holds an exclusive, delete-on-close handle. An abandoned
  // file alone is never evidence that the installer is still alive.
  try {
    fs.closeSync(fs.openSync(windowsUpdateLockPath(appPath, installLog), 'r'));
    return false;
  } catch (error) {
    return error.code === 'EBUSY';
  }
}

// Wait only for this running instance so unrelated copies stay untouched.
const WAIT_FOR_APP_EXIT_COMMAND = String.raw`
wait_for_app_exit() {
  target_pid="$1"
  attempts=0
  while kill -0 "$target_pid" 2>/dev/null; do
    if [ "$attempts" -ge 120 ]; then
      return 1
    fi
    sleep 0.25
    attempts=$((attempts + 1))
  done
  return 0
}
`;

// Wait for the main process and any child processes still inside $appDir,
// invoke the verified NSIS installer cleanly, log every step, and reopen the
// installed application even if recovery is needed.
const WINDOWS_UPDATE_SCRIPT = String.raw`
param([Parameter(Mandatory = $true)][string]$ConfigPath)

$ErrorActionPreference = 'Stop'
$config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$logPath = [string]$config.installLog
$appPid = [int]$config.appPid
$appPath = [string]$config.appPath
$appDir = [string]$config.appDir
$installerPath = [string]$config.installerPath
$packageFile = [string]$config.packageFile
$requireAdmin = [bool]$config.requireAdmin

function Write-UpdateLog([string]$Message) {
  $line = "$((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')) $Message"
  $dir = [IO.Path]::GetDirectoryName($logPath)
  if ($dir -and -not (Test-Path -LiteralPath $dir)) {
    [IO.Directory]::CreateDirectory($dir) | Out-Null
  }
  for ($attempt = 0; $attempt -lt 5; $attempt++) {
    try {
      $fs = New-Object System.IO.FileStream($logPath, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
      try {
        $writer = New-Object System.IO.StreamWriter($fs, [System.Text.UTF8Encoding]::new($false))
        $writer.WriteLine($line)
        $writer.Flush()
      } finally {
        $fs.Dispose()
      }
      return
    } catch {
      Start-Sleep -Milliseconds 100
    }
  }
}

function Show-UpdateProgress {
  Add-Type -AssemblyName System.Windows.Forms
  [Windows.Forms.Application]::EnableVisualStyles()
  $script:window = [Windows.Forms.Form]::new()
  $window.Text = 'EterX Update'
  $window.AutoScaleMode = 'Dpi'
  $window.StartPosition = 'CenterScreen'
  $window.FormBorderStyle = 'FixedDialog'
  $window.ControlBox = $false
  $window.ClientSize = [Drawing.Size]::new(442, 128)
  $window.BackColor = [Drawing.Color]::White
  $script:heading = [Windows.Forms.Label]::new()
  $heading.Font = [Drawing.Font]::new('Segoe UI', 12, [Drawing.FontStyle]::Bold)
  $heading.SetBounds(22, 18, 400, 28)
  $heading.Text = 'Installing the EterX update'
  $detail = [Windows.Forms.Label]::new()
  $detail.Font = [Drawing.Font]::new('Segoe UI', 10)
  $detail.SetBounds(22, 51, 400, 28)
  $detail.Text = 'This can take a few minutes. EterX will reopen automatically.'
  $progress = [Windows.Forms.ProgressBar]::new()
  $progress.SetBounds(22, 91, 396, 7)
  $progress.Style = 'Marquee'
  $window.Controls.AddRange(@($heading, $detail, $progress))
  $window.Show()
  [Windows.Forms.Application]::DoEvents()
}

$lock = $null
$window = $null
$reopen = $false
$installed = $false
try {
  $lock = [IO.FileStream]::new($config.lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
  $appProcess = Get-Process -Id $appPid
  if (-not (Test-Path -LiteralPath $installerPath -PathType Leaf)) { throw 'Missing downloaded installer.' }
  Write-UpdateLog "Windows updater started for pid $appPid installing $installerPath into $appDir"
  $readyPath = Join-Path $PSScriptRoot 'ready'
  [IO.File]::WriteAllText($readyPath, '')
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while (-not [IO.File]::Exists((Join-Path $PSScriptRoot 'install'))) {
    if ([DateTime]::UtcNow -ge $deadline) { throw 'The application cancelled the handoff.' }
    Start-Sleep -Milliseconds 50
  }
  if (-not $appProcess.WaitForExit(30000)) {
    throw 'EterX did not exit within 30 seconds. The installation was left untouched.'
  }
  $reopen = $true
  if ($config.showProgress) {
    try { Show-UpdateProgress } catch { Write-UpdateLog "Could not show update progress: $($_.Exception.Message)" }
  }

  # Inspect helpers once and wait on process handles, without repeated WMI
  # queries. Never terminate a process solely because it lives under appDir.
  $normalizedAppDir = $appDir.TrimEnd('\', '/') + '\'
  $helpers = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $_.Id -ne $PID -and $_.Path -and $_.Path.StartsWith($normalizedAppDir, [StringComparison]::OrdinalIgnoreCase)
  })
  $grace = [Diagnostics.Stopwatch]::StartNew()
  foreach ($helper in $helpers) {
    try {
      while (-not $helper.WaitForExit(100)) {
        if ($window) { [Windows.Forms.Application]::DoEvents() }
        if ($grace.ElapsedMilliseconds -ge 2000) { break }
      }
    } catch { }
  }

  # NSIS reads the final /D= argument as a raw path including spaces, unquoted.
  $argTokens = New-Object System.Collections.Generic.List[string]
  $argTokens.Add('--updated')
  $argTokens.Add('/S')
  if ($packageFile) {
    $argTokens.Add("--package-file=""$packageFile""")
  }
  $argTokens.Add("/D=$appDir")
  $argString = [string]::Join(' ', $argTokens)

  $installerOptions = @{
    FilePath = $installerPath
    ArgumentList = $argString
    WorkingDirectory = [IO.Path]::GetDirectoryName($installerPath)
    PassThru = $true
    WindowStyle = 'Hidden'
  }
  if ($requireAdmin) {
    $installerOptions['Verb'] = 'RunAs'
  }

  Write-UpdateLog 'Starting Windows installer.'
  $installer = $null
  try {
    $installer = Start-Process @installerOptions
  } catch {
    $cause = $_.Exception.GetBaseException()
    $nativeCode = if ($cause.PSObject.Properties['NativeErrorCode']) { [int]$cause.NativeErrorCode } else { 0 }
    if ($installerOptions.ContainsKey('Verb') -or ($nativeCode -notin 5, 740)) { throw }
    Write-UpdateLog 'Elevation required for target directory; retrying installer with UAC prompt.'
    $installer = Start-Process @installerOptions -Verb RunAs
  }

  # Start-Process -Wait can block on unrelated descendants after NSIS exits.
  if (-not $installer) { throw 'Windows did not return an installer process.' }
  $null = $installer.Handle
  while (-not $installer.WaitForExit(150)) {
    if ($window) { [Windows.Forms.Application]::DoEvents() }
  }
  $exitCode = $installer.ExitCode
  $installed = $exitCode -eq 0
  Write-UpdateLog "Windows update installer exited with code $exitCode."
} catch {
  Write-UpdateLog "Windows update installer failed: $($_.Exception.Message)"
} finally {
  if ($lock) { $lock.Dispose() }
  try {
    if ($reopen -and (Test-Path -LiteralPath $appPath)) {
      if ($window -and $heading) {
        $heading.Text = if ($installed) { 'Opening EterX' } else { 'Update failed. Reopening EterX' }
        $window.Refresh()
      }
      Write-UpdateLog "Relaunching EterX from $appPath"
      Start-Process -FilePath $appPath -WorkingDirectory $appDir | Out-Null
    } elseif ($reopen) {
      throw "Updated executable not found at $appPath."
    }
  } catch {
    Write-UpdateLog "Could not relaunch EterX: $($_.Exception.Message)"
    if ($config.showProgress) {
      Add-Type -AssemblyName System.Windows.Forms
      [Windows.Forms.MessageBox]::Show('EterX could not reopen. Open EterX from the Start menu. If it is missing, reinstall it from the official release.', 'EterX Update') | Out-Null
    }
  }
  if ($window) { $window.Dispose() }
  foreach ($name in 'config.json', 'eterx-update.ps1', 'launch.vbs', 'ready', 'install') {
    Remove-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Force -ErrorAction SilentlyContinue
  }
  [IO.Directory]::Delete($PSScriptRoot)
}
`;

// Windows Script Host keeps the hidden console independent of Electron's
// lifetime. Passing paths as arguments also avoids cmd.exe expansion.
const WINDOWS_VBS_LAUNCHER = String.raw`
Option Explicit
Dim shell, cmd
Set shell = CreateObject("WScript.Shell")
cmd = """" & WScript.Arguments(0) & """ -NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & WScript.Arguments(1) & """ """ & WScript.Arguments(2) & """"
WScript.Quit shell.Run(cmd, 0, False)
`;

async function launchWindowsUpdateInstaller(updater, { appPath, installLog, showProgress = true } = {}) {
  const installerPath = updater.downloadedUpdateHelper?.file || updater.installerPath;
  if (!installerPath) throw new Error('The downloaded Windows installer is no longer available.');

  const appDir = path.dirname(appPath);
  const packageFile = updater.downloadedUpdateHelper?.packageFile || '';
  const requireAdmin = Boolean(updater.downloadedUpdateHelper?.downloadedFileInfo?.isAdminRightsRequired);
  const powershell = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'eterx-win-update-'));
  const vbsPath = path.join(workDir, 'launch.vbs');
  const scriptPath = path.join(workDir, 'eterx-update.ps1');
  const configPath = path.join(workDir, 'config.json');

  try {
    await Promise.all([
      fs.promises.writeFile(vbsPath, WINDOWS_VBS_LAUNCHER, { mode: 0o600 }),
      fs.promises.writeFile(scriptPath, WINDOWS_UPDATE_SCRIPT, { encoding: 'utf8', mode: 0o600 }),
      fs.promises.writeFile(configPath, JSON.stringify({
        appPid: process.pid,
        appPath,
        appDir,
        installerPath,
        packageFile,
        installLog,
        requireAdmin,
        lockPath: windowsUpdateLockPath(appPath, installLog),
        showProgress,
      }), { encoding: 'utf8', mode: 0o600 }),
    ]);

    // Keep the helper's working directory outside the update cache so the
    // installer can rotate or remove the pending download on Windows.
    const cwd = os.tmpdir();
    await run(wscript, ['//B', '//Nologo', vbsPath, powershell, scriptPath, configPath], {
      cwd, windowsHide: true, timeout: 10_000,
    }).catch(async () => {
      // Windows Script Host can be disabled by policy. Launch a separate
      // hidden PowerShell process without embedding paths in shell code.
      const args = '-NoLogo -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -WindowStyle Hidden ' +
        `-File "${scriptPath}" "${configPath}"`;
      await run(powershell, [
        '-NoProfile', '-NonInteractive', '-Command',
        'Start-Process -FilePath "$PSHOME\\powershell.exe" -ArgumentList $env:ETERX_UPDATE_ARGS -WindowStyle Hidden -ErrorAction Stop',
      ], { cwd, windowsHide: true, timeout: 10_000, env: { ...process.env, ETERX_UPDATE_ARGS: args } });
    });
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(path.join(workDir, 'ready'))) {
      if (!fs.existsSync(configPath) || Date.now() >= deadline) {
        throw new Error('Windows could not prepare the update. Check for another installation and try again.');
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await fs.promises.writeFile(path.join(workDir, 'install'), '', { flag: 'wx' });
  } catch (error) {
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => { });
    throw error;
  }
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

const MACOS_ELECTRON_ENTITLEMENTS = String.raw`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
  <key>com.apple.security.device.audio-input</key>
  <true/>
  <key>com.apple.security.device.camera</key>
  <true/>
</dict>
</plist>
`;

async function applyMacAdhocSignatureWithEntitlements(bundlePath, runImpl = run) {
  const entitlementsPath = path.join(path.dirname(bundlePath), 'eterx-entitlements.plist');
  await fs.promises.writeFile(entitlementsPath, MACOS_ELECTRON_ENTITLEMENTS, { encoding: 'utf8', mode: 0o600 });
  try {
    try {
      // Preserve valid helper/framework signatures when only the outer bundle needs ad-hoc signing.
      await runImpl('/usr/bin/codesign', ['--force', '--sign', '-', '--entitlements', entitlementsPath, bundlePath]);
      await runImpl('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundlePath]);
    } catch {
      await runImpl('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--entitlements', entitlementsPath, bundlePath]);
      await runImpl('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundlePath]);
    }
  } finally {
    await fs.promises.rm(entitlementsPath, { force: true }).catch(() => { });
  }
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
    await run('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', prepared.stagingPath]).catch(() => { });
    try {
      await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', prepared.stagingPath]);
    } catch {
      await applyMacAdhocSignatureWithEntitlements(prepared.stagingPath);
    }
    return prepared;
  } catch (error) {
    await discardMacBundleUpdate(prepared).catch(() => { });
    throw error;
  }
}

const MACOS_UPDATE_COMMAND = WAIT_FOR_APP_EXIT_COMMAND + String.raw`
app_pid="$1"
target="$2"
staging="$3"
previous="$4"
transaction="$5"
executable_pattern="$6"

parent_exited=0
previous_moved=0
replacement_installed=0
replacement_confirmed=0

cleanup() {
  exit_code=$?
  trap - EXIT HUP
  if [ "$replacement_confirmed" -eq 1 ]; then
    exit 0
  fi
  if [ "$previous_moved" -eq 1 ] && [ -d "$previous" ]; then
    if [ "$replacement_installed" -eq 1 ]; then
      # If the launched replacement is already alive, preserve it instead of rolling back.
      if /usr/bin/pgrep -f "$executable_pattern" >/dev/null 2>&1; then
        exit "$exit_code"
      fi
      # Move only the replacement out of the way. A failed rename must
      # leave both bundles available for recovery.
      mv "$target" "$staging" || exit "$exit_code"
    fi
    if [ ! -e "$target" ]; then
      mv "$previous" "$target" || exit "$exit_code"
    fi
    if [ "$parent_exited" -eq 1 ] && [ -d "$target" ]; then
      /usr/bin/open -n "$target" >/dev/null 2>&1 || true
    fi
  fi
  rm -rf -- "$staging"
  rmdir -- "$transaction/archive" 2>/dev/null || true
  rmdir -- "$transaction" 2>/dev/null || true
  exit "$exit_code"
}

trap cleanup EXIT
trap 'exit 129' HUP

if ! wait_for_app_exit "$app_pid"; then
  printf '%s\n' 'EterX did not exit. The installed bundle was left in place.'
  exit 1
fi
parent_exited=1

if ! mv "$target" "$previous"; then
  printf '%s\n' 'Could not move the installed bundle. Reopening the current version.'
  /usr/bin/open -n "$target" || true
  exit 1
fi
previous_moved=1
if ! mv "$staging" "$target"; then
  printf '%s\n' 'Could not install the new bundle. Restoring the previous version.'
  exit 1
fi
replacement_installed=1
printf 'Opening the updated bundle at %s\n' "$target"
if ! /usr/bin/open -n "$target"; then
  printf '%s\n' 'macOS could not open the updated bundle. Restoring the previous version.'
  exit 1
fi

# Verify startup asynchronously without blocking on -W for the entire app lifetime.
started=0
checks=0
while [ "$checks" -lt 48 ]; do
  if /usr/bin/pgrep -f "$executable_pattern" >/dev/null 2>&1; then
    started=1
    break
  fi
  sleep 0.25
  checks=$((checks + 1))
done
if [ "$started" -ne 1 ]; then
  printf '%s\n' 'Updated EterX bundle did not stay open during startup. Restoring previous version.'
  exit 1
fi
sleep 1
if ! /usr/bin/pgrep -f "$executable_pattern" >/dev/null 2>&1; then
  printf '%s\n' 'Updated EterX bundle closed right after startup. Restoring previous version.'
  exit 1
fi
replacement_confirmed=1
exit 0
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
    // Request a copy-on-write clone when supported. Node falls back to a
    // regular copy across devices and on filesystems without reflinks.
    const copyFlags = fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE;
    await fs.promises.copyFile(archivePath, prepared.stagingPath, copyFlags);
    await fs.promises.chmod(prepared.stagingPath, (targetStat.mode & 0o777) | 0o700);
    try {
      await fs.promises.link(targetPath, prepared.previousPath);
    } catch {
      // Removable filesystems may not support hard links.
      await fs.promises.copyFile(targetPath, prepared.previousPath, copyFlags);
    }
    return prepared;
  } catch (error) {
    await discardAppImageUpdate(prepared).catch(() => { });
    throw error;
  }
}

const APPIMAGE_CLOSE_FDS_SNIPPET = 'for fd in /proc/self/fd/*; do fd=${fd##*/}; case "$fd" in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" 2>/dev/null || true ;; esac; done; exec "$@" </dev/null >/dev/null 2>&1';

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
  rmdir -- "$transaction" 2>/dev/null || true
}

spawn_detached_appimage() {
  if command -v bash >/dev/null 2>&1; then
    # Close extra inherited descriptors (>2) so the relaunched AppImage cannot
    # pin the previous FUSE mount or keepalive pipes open.
    bash -p -c '` + APPIMAGE_CLOSE_FDS_SNIPPET + String.raw`' eterx-appimage-launch "$@" &
  else
    "$@" </dev/null >/dev/null 2>&1 &
  fi
}

if ! wait_for_app_exit "$app_pid"; then
  printf '%s\n' 'EterX did not exit. The installed AppImage was left in place.'
  discard_staging
  exit 1
fi

if ! mv -fT -- "$staging" "$target"; then
  printf '%s\n' 'Could not replace the AppImage. Reopening the previous version.'
  discard_staging
  spawn_detached_appimage "$launcher" "$@"
  exit 1
fi

printf 'Launching updated AppImage at %s\n' "$launcher"
spawn_detached_appimage "$launcher" "$@"
child_pid=$!

alive=1
checks=0
while [ "$checks" -lt 10 ]; do
  if ! kill -0 "$child_pid" 2>/dev/null; then
    wait "$child_pid" 2>/dev/null
    child_rc=$?
    if [ "$child_rc" -ne 0 ]; then
      alive=0
    fi
    break
  fi
  sleep 0.25
  checks=$((checks + 1))
done

if [ "$alive" -eq 1 ]; then
  exit 0
fi

# Startup failed immediately after replacement. Restore the previous AppImage.
if [ -f "$previous" ]; then
  printf '%s\n' 'The updated AppImage could not open. Restoring the previous version.'
  mv -fT -- "$previous" "$target" || exit 1
  rmdir -- "$transaction" 2>/dev/null || true
  spawn_detached_appimage "$launcher" "$@"
fi
exit 1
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

/**
 * Terminates Chromium zygote children synchronously during Linux AppImage exit
 * so they never linger holding the unmounted FUSE filesystem open.
 */
function stopAppImageZygotesBeforeExit(pid, {
  procRoot = '/proc',
  fsImpl = fs,
  killFn = (targetPid, signalName) => process.kill(targetPid, signalName),
  waitMs = 1000,
} = {}) {
  const readText = (filePath) => {
    try {
      return fsImpl.readFileSync(filePath, 'utf8');
    } catch {
      return undefined;
    }
  };
  let tasks;
  try {
    tasks = fsImpl.readdirSync(`${procRoot}/${pid}/task`);
  } catch {
    return [];
  }
  const childPids = Array.from(new Set(tasks.flatMap((task) =>
    (readText(`${procRoot}/${pid}/task/${task}/children`) || '')
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
      .filter((value) => Number.isInteger(value) && value > 0),
  )));
  const zygotes = childPids.filter((childPid) => {
    const cmdline = (readText(`${procRoot}/${childPid}/cmdline`) || '').replaceAll('\0', ' ');
    return cmdline.split(' ').includes('--type=zygote');
  });
  for (const zygotePid of zygotes) {
    try {
      killFn(zygotePid, 'SIGKILL');
    } catch { }
  }
  if (zygotes.length > 0 && waitMs > 0) {
    const tick = new Int32Array(new SharedArrayBuffer(4));
    const isAlive = (targetPid) => {
      const stat = readText(`${procRoot}/${targetPid}/stat`);
      if (!stat) return false;
      const state = stat.charAt(stat.lastIndexOf(')') + 2);
      return state !== 'Z' && state !== 'X';
    };
    let remaining = zygotes.filter(isAlive);
    for (let waited = 0; waited < waitMs && remaining.length > 0; waited += 10) {
      Atomics.wait(tick, 0, 0, 10);
      remaining = remaining.filter(isAlive);
    }
  }
  return zygotes;
}

module.exports = {
  MACOS_UPDATE_COMMAND,
  APPIMAGE_UPDATE_COMMAND,
  WINDOWS_UPDATE_SCRIPT,
  windowsUpdateInProgress,
  applyMacAdhocSignatureWithEntitlements,
  launchWindowsUpdateInstaller,
  macBundleHasDeveloperSignature,
  prepareSignedMacUpdate,
  prepareUnsignedMacUpdate,
  launchUnsignedMacUpdate,
  discardMacBundleUpdate,
  prepareAppImageUpdate,
  launchAppImageUpdate,
  discardAppImageUpdate,
  stopAppImageZygotesBeforeExit,
};
