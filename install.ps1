[CmdletBinding()]
param(
  [ValidateSet('stable')][string]$Channel = 'stable'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$script:Repository = 'harshilsoni5666/EterX-Agent'
$script:ApiBase = "https://api.github.com/repos/$script:Repository"
$script:StateRoot = Join-Path $env:LOCALAPPDATA 'EterX\Installer'
$script:DownloadRoot = Join-Path $script:StateRoot 'downloads'
$script:LogFile = Join-Path $script:StateRoot 'install.log'
$script:TempRoot = Join-Path ([IO.Path]::GetTempPath()) ("eterx-bootstrap-" + [guid]::NewGuid().ToString('N'))
$script:LockPath = Join-Path $script:StateRoot 'install.lock'
$script:LockStream = $null
$script:LockOwned = $false

function Write-Log([string]$Message) {
  New-Item -ItemType Directory -Force -Path $script:StateRoot | Out-Null
  Add-Content -LiteralPath $script:LogFile -Value "[$([DateTime]::UtcNow.ToString('o'))] $Message" -Encoding UTF8
}

function Acquire-InstallerLock {
  New-Item -ItemType Directory -Force -Path $script:StateRoot | Out-Null
  try {
    $script:LockStream = [IO.File]::Open(
      $script:LockPath,
      [IO.FileMode]::OpenOrCreate,
      [IO.FileAccess]::ReadWrite,
      [IO.FileShare]::None
    )
    $script:LockOwned = $true
  } catch {
    throw 'Another EterX installer is already running. Finish it before starting another installation.'
  }
}

function Release-InstallerLock {
  if (-not $script:LockOwned) { return }
  if ($null -ne $script:LockStream) {
    $script:LockStream.Dispose()
    $script:LockStream = $null
  }
  Remove-Item -LiteralPath $script:LockPath -Force -ErrorAction SilentlyContinue
  $script:LockOwned = $false
}

function Show-Stage([int]$Percent, [string]$Title, [string]$Detail) {
  $width = 32
  $filled = [Math]::Floor($Percent * $width / 100)
  $bar = ([string][char]0x2588 * $filled) + ([string][char]0x2591 * ($width - $filled))
  Write-Host ''
  Write-Host ("  [{0}] {1,3}%  {2}" -f $bar, $Percent, $Title) -ForegroundColor Cyan
  if ($Detail) { Write-Host "  $Detail" -ForegroundColor DarkGray }
  Write-Log "$Percent% $Title - $Detail"
}

function Invoke-WithRetry([scriptblock]$Operation, [string]$Description, [int]$Attempts = 4) {
  for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
    try { return & $Operation }
    catch {
      if ($attempt -eq $Attempts) { throw }
      $delay = [Math]::Min(12, [Math]::Pow(2, $attempt))
      Write-Log "$Description failed on attempt ${attempt}: $($_.Exception.Message)"
      Write-Host "  Retrying $Description in $delay seconds..." -ForegroundColor Yellow
      Start-Sleep -Seconds $delay
    }
  }
}

function Get-DeviceArchitecture {
  $architecture = [string]$env:PROCESSOR_ARCHITEW6432
  if (-not $architecture) { $architecture = [string]$env:PROCESSOR_ARCHITECTURE }
  if ($architecture -match 'ARM64') { return 'arm64' }
  if ([Environment]::Is64BitOperatingSystem) { return 'x64' }
  throw 'EterX requires a 64-bit Windows device.'
}

function Get-LatestRelease {
  $headers = @{
    Accept = 'application/vnd.github+json'
    'X-GitHub-Api-Version' = '2022-11-28'
    'User-Agent' = 'EterX-Bootstrap/2'
  }
  return Invoke-WithRetry {
    Invoke-RestMethod -Uri "$script:ApiBase/releases/latest" -Headers $headers -MaximumRedirection 5 -TimeoutSec 45
  } 'release lookup'
}

function Save-Download([string]$Url, [string]$Destination, [string]$Label) {
  Add-Type -AssemblyName System.Net.Http
  $part = "$Destination.part"
  if ((Test-Path -LiteralPath $Destination) -and (Get-Item -LiteralPath $Destination).Length -gt 0) {
    Write-Host "  Reusing cached $(Split-Path -Leaf $Destination); SHA-256 will be verified before installation." -ForegroundColor Cyan
    Write-Log "Reusing cached download $(Split-Path -Leaf $Destination)"
    return
  }
  Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue

  for ($attempt = 1; $attempt -le 6; $attempt++) {
    $handler = $null
    $client = $null
    $request = $null
    $response = $null
    $inputStream = $null
    $outputStream = $null
    $cancellation = $null
    try {
      [long]$existing = if (Test-Path -LiteralPath $part) { (Get-Item -LiteralPath $part).Length } else { 0 }
      Write-Host ("`r  Connecting (attempt {0} of 6) - {1}" -f $attempt, $Label).PadRight(100) -NoNewline -ForegroundColor Cyan

      $handler = [Net.Http.HttpClientHandler]::new()
      $handler.AutomaticDecompression = [Net.DecompressionMethods]::GZip -bor [Net.DecompressionMethods]::Deflate
      $client = [Net.Http.HttpClient]::new($handler)
      $client.Timeout = [TimeSpan]::FromMinutes(15)
      $client.DefaultRequestHeaders.UserAgent.ParseAdd('EterX-Bootstrap/4')
      $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Get, $Url)
      if ($existing -gt 0) {
        $null = $request.Headers.TryAddWithoutValidation('Range', "bytes=$existing-")
      }
      $cancellation = [Threading.CancellationTokenSource]::new([TimeSpan]::FromMinutes(15))
      $response = $client.SendAsync($request, [Net.Http.HttpCompletionOption]::ResponseHeadersRead, $cancellation.Token).GetAwaiter().GetResult()
      $null = $response.EnsureSuccessStatusCode()
      if ($existing -gt 0 -and $response.StatusCode -ne [Net.HttpStatusCode]::PartialContent) {
        Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
        throw 'The release server did not accept a resumed download; restarting the file.'
      }

      [long]$total = 0
      if ($null -ne $response.Content.Headers.ContentLength) {
        $total = $existing + [long]$response.Content.Headers.ContentLength
      }
      $inputStream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
      $fileMode = if ($existing -gt 0) { [IO.FileMode]::Append } else { [IO.FileMode]::Create }
      $outputStream = [IO.File]::Open($part, $fileMode, [IO.FileAccess]::Write, [IO.FileShare]::None)
      $buffer = New-Object byte[] 1048576
      [long]$received = $existing
      $lastPercent = -1
      while ($true) {
        $readTask = $inputStream.ReadAsync($buffer, 0, $buffer.Length, $cancellation.Token)
        if (-not $readTask.Wait([TimeSpan]::FromSeconds(60))) {
          $cancellation.Cancel()
          throw 'The download connection made no progress for 60 seconds.'
        }
        $count = $readTask.GetAwaiter().GetResult()
        if ($count -le 0) { break }
        $outputStream.Write($buffer, 0, $count)
        $received += $count
        if ($total -gt 0) {
          $percent = [int][Math]::Min(100, [Math]::Floor($received * 100 / $total))
          if ($percent -ne $lastPercent) {
            $barWidth = 30
            $filled = [int][Math]::Floor($percent * $barWidth / 100)
            $bar = ([string][char]0x2588 * $filled) + ([string][char]0x2591 * ($barWidth - $filled))
            $status = "  [{0}] {1,3}%  {2} MB / {3} MB  {4}" -f $bar, $percent, [Math]::Round($received / 1MB, 1), [Math]::Round($total / 1MB, 1), $Label
            Write-Host ("`r" + $status.PadRight(100)) -NoNewline -ForegroundColor Cyan
            $lastPercent = $percent
          }
        } else {
          $status = "  Downloaded {0} MB  {1}" -f [Math]::Round($received / 1MB, 1), $Label
          Write-Host ("`r" + $status.PadRight(100)) -NoNewline -ForegroundColor Cyan
        }
      }
      $outputStream.Flush()
      $outputStream.Dispose()
      $outputStream = $null
      if (-not (Test-Path -LiteralPath $part) -or (Get-Item -LiteralPath $part).Length -le 0) {
        throw 'The release server returned an empty file.'
      }
      Move-Item -LiteralPath $part -Destination $Destination -Force
      Write-Host ''
      return
    } catch {
      Write-Log "Download of $Label failed on attempt ${attempt}: $($_.Exception.Message)"
      if ($attempt -eq 6) {
        if (Test-Path -LiteralPath $part) {
          Write-Host ''
          Write-Host '  The partial download was saved. Run the installer again to resume it.' -ForegroundColor Yellow
        }
        throw
      }
      $delay = [Math]::Min(10, $attempt * 2)
      Write-Host ("`r  Connection stalled; resuming in {0} seconds..." -f $delay).PadRight(100) -NoNewline -ForegroundColor Yellow
      Start-Sleep -Seconds $delay
    } finally {
      if ($null -ne $outputStream) { $outputStream.Dispose() }
      if ($null -ne $inputStream) { $inputStream.Dispose() }
      if ($null -ne $response) { $response.Dispose() }
      if ($null -ne $request) { $request.Dispose() }
      if ($null -ne $cancellation) { $cancellation.Dispose() }
      if ($null -ne $client) { $client.Dispose() }
      if ($null -ne $handler) { $handler.Dispose() }
    }
  }
}

function Confirm-Checksum([string]$ArtifactPath, [string]$ChecksumsPath) {
  $artifactName = Split-Path -Leaf $ArtifactPath
  $line = Get-Content -LiteralPath $ChecksumsPath | Where-Object {
    $_ -match ("^[A-Fa-f0-9]{64}\s+\*?" + [regex]::Escape($artifactName) + '$')
  } | Select-Object -First 1
  if (-not $line) { throw "The release checksum manifest does not contain $artifactName." }
  $expected = ($line -split '\s+')[0].ToLowerInvariant()
  $actual = (Get-FileHash -LiteralPath $ArtifactPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected) {
    Remove-Item -LiteralPath $ArtifactPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath "$ArtifactPath.part" -Force -ErrorAction SilentlyContinue
    throw "Security verification failed for $artifactName. The cached copy was removed."
  }
  Write-Log "Verified SHA-256 $actual for $artifactName"
}

function Find-InstalledEterxExecutable([string]$Version) {
  # electron-builder stores the location and display version in separate keys.
  # Always read the native view, even when launched from 32-bit PowerShell.
  # electron-builder derives this GUID from com.eterx.agent.
  $appId = '0721a1cc-3e1f-5ddb-ba02-e5963a45e89e'
  foreach ($hive in 'CurrentUser', 'LocalMachine') {
    $root = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, 'Registry64')
    $product = $null
    $uninstall = $null
    try {
      $product = $root.OpenSubKey("Software\$appId")
      $uninstall = $root.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\Uninstall\$appId")
      if (-not $uninstall -or $uninstall.GetValue('DisplayVersion') -ne $Version) { continue }
      $location = $uninstall.GetValue('InstallLocation')
      if (-not $location -and $product) { $location = $product.GetValue('InstallLocation') }
      if (-not $location) { continue }
      $candidate = Join-Path $location 'EterX.exe'
      if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
      # Windows may append a fourth component for a CI build number.
      $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($candidate)
      $installedVersion = '{0}.{1}.{2}' -f $info.FileMajorPart, $info.FileMinorPart, $info.FileBuildPart
      if ($installedVersion -eq $Version -and
          (Test-Path -LiteralPath (Join-Path $location 'resources\app.asar') -PathType Leaf)) {
        return $candidate
      }
    } finally {
      if ($product) { $product.Dispose() }
      if ($uninstall) { $uninstall.Dispose() }
      $root.Dispose()
    }
  }
  return $null
}

try {
  if (-not $env:LOCALAPPDATA) { throw 'Windows Local AppData is unavailable for this user.' }
  Acquire-InstallerLock
  New-Item -ItemType Directory -Force -Path $script:TempRoot | Out-Null
  New-Item -ItemType Directory -Force -Path $script:DownloadRoot | Out-Null

  Write-Host ''
  Write-Host '  ETERX' -ForegroundColor White
  Write-Host '  Secure desktop installation for Windows' -ForegroundColor DarkGray

  $architecture = Get-DeviceArchitecture
  Show-Stage 8 'Detecting this device' "Windows $architecture | per-user installation"

  Show-Stage 18 'Resolving the latest stable release' "GitHub: $script:Repository"
  $release = Get-LatestRelease
  $assetPattern = "^EterX-.+-win-$architecture\.exe$"
  $installerAsset = @($release.assets) | Where-Object { $_.name -match $assetPattern } | Select-Object -First 1
  $checksumAsset = @($release.assets) | Where-Object { $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1
  if (-not $installerAsset) { throw "Release $($release.tag_name) has no Windows $architecture installer." }
  if (-not $checksumAsset) { throw "Release $($release.tag_name) has no SHA256SUMS.txt manifest." }

  $installerPath = Join-Path $script:DownloadRoot $installerAsset.name
  $checksumPath = Join-Path $script:TempRoot 'SHA256SUMS.txt'
  Show-Stage 30 'Downloading the native application' "$($release.tag_name) | $($installerAsset.name)"
  Save-Download $installerAsset.browser_download_url $installerPath 'Downloading EterX'
  Save-Download $checksumAsset.browser_download_url $checksumPath 'Downloading security manifest'

  Show-Stage 72 'Verifying release integrity' 'SHA-256 manifest validation'
  Confirm-Checksum $installerPath $checksumPath
  $signature = Get-AuthenticodeSignature -LiteralPath $installerPath
  if ($signature.Status -eq 'Valid') {
    Write-Host "  Publisher signature: $($signature.SignerCertificate.Subject)" -ForegroundColor Green
  } elseif ($signature.Status -eq 'NotSigned') {
    Write-Host '  Publisher signature is not present; SHA-256 verification succeeded.' -ForegroundColor Yellow
    Write-Log 'Installer is not Authenticode-signed.'
  } else {
    throw "The Windows publisher signature is not valid: $($signature.Status). SHA-256 was verified, but the installer was not opened."
  }

  Show-Stage 84 'Opening the EterX installer' 'Choose the application location and shortcut options'
  $process = Start-Process -FilePath $installerPath -Wait -PassThru
  if ($process.ExitCode -ne 0) {
    throw "The native installer exited with code $($process.ExitCode). An existing installation does not confirm this update succeeded."
  }
  $version = $release.tag_name -replace '^v', ''
  if (-not (Find-InstalledEterxExecutable $version)) {
    throw "The installer closed without confirming EterX $version. Installation may have been cancelled."
  }

  Show-Stage 100 'EterX is installed' 'Future updates are downloaded safely inside the app'
  Remove-Item -LiteralPath $installerPath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath "$installerPath.part" -Force -ErrorAction SilentlyContinue
  Write-Host ''
  Write-Host '  Your chats, settings, credentials, and workspaces are stored separately' -ForegroundColor Gray
  Write-Host '  in Local AppData and remain intact across updates.' -ForegroundColor Gray
  Write-Host "  Installer log: $script:LogFile" -ForegroundColor DarkGray
} catch {
  Write-Log "FAILED: $($_.Exception.Message)"
  Write-Host ''
  Write-Host '  EterX installation did not complete.' -ForegroundColor Red
  Write-Host "  $($_.Exception.Message)" -ForegroundColor Red
  Write-Host "  Existing user data was not deleted by this bootstrap. Log: $script:LogFile" -ForegroundColor Yellow
  exit 1
} finally {
  Release-InstallerLock
  if (Test-Path -LiteralPath $script:TempRoot) {
    Remove-Item -LiteralPath $script:TempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
