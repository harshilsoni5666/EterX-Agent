'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { isValidDeviceId, normalizeAdapter, normalizeDevice } = require('./bluetooth-common');

const BOOTSTRAP_LOADER = `
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$b64 = [Console]::In.ReadLine()
if (-not $b64) { exit 0 }
$script = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
Invoke-Expression $script
`;

const WORKER_SCRIPT = String.raw`
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$Win32Code = @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq.Expressions;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;

public sealed class PairingWaiter {
  public readonly ManualResetEventSlim Done = new ManualResetEventSlim(false);
  public bool Accepted;
  public string Pin = "";
}

public static class BtHelper {
  public const uint BLUETOOTH_SERVICE_DISABLE = 0x00;
  public const uint BLUETOOTH_SERVICE_ENABLE = 0x01;
  public const uint IOCTL_BTH_DISCONNECT_DEVICE = 0x0041000C;

  [StructLayout(LayoutKind.Sequential)]
  public struct SYSTEMTIME { public ushort wYear, wMonth, wDayOfWeek, wDay, wHour, wMinute, wSecond, wMilliseconds; }

  [StructLayout(LayoutKind.Sequential)]
  public struct BLUETOOTH_FIND_RADIO_PARAMS { public uint dwSize; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct BLUETOOTH_DEVICE_INFO {
    public uint dwSize;
    public ulong Address;
    public uint ulClassofDevice;
    [MarshalAs(UnmanagedType.Bool)] public bool fConnected;
    [MarshalAs(UnmanagedType.Bool)] public bool fRemembered;
    [MarshalAs(UnmanagedType.Bool)] public bool fAuthenticated;
    public SYSTEMTIME stLastSeen;
    public SYSTEMTIME stLastUsed;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 248)] public string szName;
  }

  [DllImport("bthprops.cpl", SetLastError = true)]
  public static extern IntPtr BluetoothFindFirstRadio(ref BLUETOOTH_FIND_RADIO_PARAMS pbtfrp, out IntPtr phRadio);

  [DllImport("bthprops.cpl", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool BluetoothFindNextRadio(IntPtr hFind, out IntPtr phRadio);

  [DllImport("bthprops.cpl", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool BluetoothFindRadioClose(IntPtr hFind);

  [DllImport("bthprops.cpl", SetLastError = true)]
  public static extern uint BluetoothGetDeviceInfo(IntPtr hRadio, ref BLUETOOTH_DEVICE_INFO pbtdi);

  [DllImport("bthprops.cpl", SetLastError = true)]
  public static extern uint BluetoothEnumerateInstalledServices(IntPtr hRadio, ref BLUETOOTH_DEVICE_INFO pbtdi, ref uint pcServiceInout, [Out] Guid[] pGuidServices);

  [DllImport("bthprops.cpl", SetLastError = true)]
  public static extern uint BluetoothSetServiceState(IntPtr hRadio, ref BLUETOOTH_DEVICE_INFO pbtdi, ref Guid pGuidService, uint dwServiceFlags);

  [DllImport("bthprops.cpl", SetLastError = true)]
  public static extern uint BluetoothRemoveDevice(ref ulong pAddress);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool DeviceIoControl(IntPtr hDevice, uint dwIoControlCode, ref ulong lpInBuffer, uint nInBufferSize, IntPtr lpOutBuffer, uint nOutBufferSize, out uint lpBytesReturned, IntPtr lpOverlapped);

  public static Dictionary<string, object> ReadProps(object propsObj) {
    var dict = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
    var enumerable = propsObj as IEnumerable<KeyValuePair<string, object>>;
    if (enumerable == null) return dict;
    foreach (var kv in enumerable) {
      dict[kv.Key] = kv.Value;
    }
    return dict;
  }

  public static Delegate MakeHandler(Type delegateType, Action<object, object> callback) {
    var invoke = delegateType.GetMethod("Invoke");
    var ps = invoke.GetParameters();
    var p0 = Expression.Parameter(ps[0].ParameterType, "s");
    var p1 = Expression.Parameter(ps[1].ParameterType, "a");
    var call = Expression.Call(
      Expression.Constant(callback),
      typeof(Action<object, object>).GetMethod("Invoke"),
      Expression.Convert(p0, typeof(object)),
      Expression.Convert(p1, typeof(object))
    );
    return Expression.Lambda(delegateType, call, p0, p1).Compile();
  }

  public static object Subscribe(object target, string addMethod, ConcurrentQueue<Tuple<string, object, object>> queue, ManualResetEventSlim wake, string tag) {
    var m = target.GetType().GetMethod(addMethod);
    var dType = m.GetParameters()[0].ParameterType;
    Action<object, object> cb = (s, a) => {
      queue.Enqueue(Tuple.Create(tag, s, a));
      wake.Set();
    };
    return m.Invoke(target, new object[] { MakeHandler(dType, cb) });
  }

  public static object SubscribePairing(
    object customPairing,
    ConcurrentQueue<Tuple<string, string>> outQueue,
    ManualResetEventSlim wake,
    ConcurrentDictionary<string, PairingWaiter> waiters,
    string deviceId,
    string deviceName
  ) {
    var m = customPairing.GetType().GetMethod("add_PairingRequested");
    var dType = m.GetParameters()[0].ParameterType;
    Action<object, object> cb = (s, args) => {
      var deferral = args.GetType().GetMethod("GetDeferral").Invoke(args, null);
      try {
        string kind = args.GetType().GetProperty("PairingKind").GetValue(args).ToString();
        if (kind == "ConfirmOnly") {
          args.GetType().GetMethod("Accept", Type.EmptyTypes).Invoke(args, null);
          return;
        }
        object pinObj = args.GetType().GetProperty("Pin").GetValue(args);
        string pin = pinObj == null ? "" : pinObj.ToString();
        string sessionId = Guid.NewGuid().ToString("N");
        if (kind == "DisplayPin") {
          outQueue.Enqueue(Tuple.Create("pairing-display", sessionId + "|" + deviceId + "|" + deviceName + "|" + pin));
          wake.Set();
          args.GetType().GetMethod("Accept", Type.EmptyTypes).Invoke(args, null);
          return;
        }
        var waiter = new PairingWaiter();
        waiters[sessionId] = waiter;
        string wireKind = kind == "ProvidePin" ? "provide-pin" : "confirm-pin";
        outQueue.Enqueue(Tuple.Create("pairing-prompt", sessionId + "|" + deviceId + "|" + deviceName + "|" + wireKind + "|" + pin));
        wake.Set();
        waiter.Done.Wait(60000);
        PairingWaiter ignored;
        waiters.TryRemove(sessionId, out ignored);
        if (waiter.Accepted) {
          if (kind == "ProvidePin") {
            args.GetType().GetMethod("Accept", new[] { typeof(string) }).Invoke(args, new object[] { waiter.Pin ?? "" });
          } else {
            args.GetType().GetMethod("Accept", Type.EmptyTypes).Invoke(args, null);
          }
        }
      } finally {
        if (deferral != null) {
          var complete = deferral.GetType().GetMethod("Complete");
          if (complete != null) complete.Invoke(deferral, null);
        }
        outQueue.Enqueue(Tuple.Create("pairing-clear", deviceId));
        wake.Set();
      }
    };
    return m.Invoke(customPairing, new object[] { MakeHandler(dType, cb) });
  }

  public static void StartStdinReader(
    ConcurrentQueue<string> cmdQueue,
    ManualResetEventSlim wake,
    ConcurrentDictionary<string, PairingWaiter> waiters
  ) {
    var thread = new Thread(() => {
      try {
        string line;
        while ((line = Console.In.ReadLine()) != null) {
          if (line.StartsWith("PAIR_RESPOND:", StringComparison.Ordinal)) {
            var parts = line.Split(new[] { ':' }, 4);
            if (parts.Length >= 3) {
              PairingWaiter waiter;
              if (waiters.TryGetValue(parts[1], out waiter)) {
                waiter.Accepted = parts[2] == "1";
                waiter.Pin = parts.Length >= 4 ? parts[3] : "";
                waiter.Done.Set();
              }
            }
            continue;
          }
          cmdQueue.Enqueue(line);
          wake.Set();
        }
      } catch {
      } finally {
        cmdQueue.Enqueue("{\"cmd\":\"quit\"}");
        wake.Set();
      }
    });
    thread.IsBackground = true;
    thread.Start();
  }

  public static ulong ParseAddress(string addr) {
    if (string.IsNullOrWhiteSpace(addr)) return 0;
    string hex = addr.Replace(":", "").Replace("-", "").Trim();
    ulong val;
    return ulong.TryParse(hex, System.Globalization.NumberStyles.HexNumber, null, out val) ? val : 0;
  }

  private static List<IntPtr> OpenRadios() {
    var radios = new List<IntPtr>();
    var p = new BLUETOOTH_FIND_RADIO_PARAMS { dwSize = (uint)Marshal.SizeOf(typeof(BLUETOOTH_FIND_RADIO_PARAMS)) };
    IntPtr hRadio;
    IntPtr hFind = BluetoothFindFirstRadio(ref p, out hRadio);
    if (hFind == IntPtr.Zero) return radios;
    do {
      if (hRadio != IntPtr.Zero) radios.Add(hRadio);
    } while (BluetoothFindNextRadio(hFind, out hRadio));
    BluetoothFindRadioClose(hFind);
    return radios;
  }

  public static bool ConnectAudio(string addrStr) {
    ulong addr = ParseAddress(addrStr);
    if (addr == 0) return false;
    var audioGuids = new[] {
      new Guid("0000110b-0000-1000-8000-00805f9b34fb"),
      new Guid("0000111e-0000-1000-8000-00805f9b34fb"),
      new Guid("00001108-0000-1000-8000-00805f9b34fb"),
      new Guid("0000110e-0000-1000-8000-00805f9b34fb"),
      new Guid("0000110c-0000-1000-8000-00805f9b34fb")
    };
    var audioSet = new HashSet<Guid>(audioGuids);
    var radios = OpenRadios();
    bool anyAttempt = false;
    bool connected = false;
    try {
      foreach (var hRadio in radios) {
        var dev = new BLUETOOTH_DEVICE_INFO {
          dwSize = (uint)Marshal.SizeOf(typeof(BLUETOOTH_DEVICE_INFO)),
          Address = addr
        };
        BluetoothGetDeviceInfo(hRadio, ref dev);
        if (dev.fConnected) {
          connected = true;
          continue;
        }
        uint count = 32;
        var installed = new Guid[32];
        var targets = new List<Guid>();
        uint enumRes = BluetoothEnumerateInstalledServices(hRadio, ref dev, ref count, installed);
        if (enumRes == 0 && count > 0) {
          for (int i = 0; i < count && i < installed.Length; i++) {
            if (audioSet.Contains(installed[i])) targets.Add(installed[i]);
          }
        }
        if (targets.Count == 0) {
          targets.Add(audioGuids[0]);
          targets.Add(audioGuids[1]);
        }
        foreach (var g in targets) {
          Guid guid = g;
          anyAttempt = true;
          uint rc = BluetoothSetServiceState(hRadio, ref dev, ref guid, BLUETOOTH_SERVICE_ENABLE);
          if (rc == 1242 || rc == 87) {
            BluetoothSetServiceState(hRadio, ref dev, ref guid, BLUETOOTH_SERVICE_DISABLE);
            Thread.Sleep(150);
            BluetoothSetServiceState(hRadio, ref dev, ref guid, BLUETOOTH_SERVICE_ENABLE);
          }
        }
        dev.dwSize = (uint)Marshal.SizeOf(typeof(BLUETOOTH_DEVICE_INFO));
        if (BluetoothGetDeviceInfo(hRadio, ref dev) == 0 && dev.fConnected) {
          connected = true;
        }
      }
    } finally {
      foreach (var hRadio in radios) CloseHandle(hRadio);
    }
    return connected || anyAttempt;
  }

  public static bool DisconnectDevice(string addrStr) {
    ulong addr = ParseAddress(addrStr);
    if (addr == 0) return false;
    var radios = OpenRadios();
    bool disconnected = false;
    try {
      foreach (var hRadio in radios) {
        uint bytes;
        if (DeviceIoControl(hRadio, IOCTL_BTH_DISCONNECT_DEVICE, ref addr, 8, IntPtr.Zero, 0, out bytes, IntPtr.Zero)) {
          disconnected = true;
        }
      }
    } finally {
      foreach (var hRadio in radios) CloseHandle(hRadio);
    }
    return disconnected;
  }

  public static bool RemoveDevice(string addrStr) {
    ulong addr = ParseAddress(addrStr);
    if (addr == 0) return false;
    return BluetoothRemoveDevice(ref addr) == 0;
  }
}
'@

Add-Type -ReferencedAssemblies @('System.Core.dll') -TypeDefinition $Win32Code

$asTaskGeneric = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
} | Select-Object -First 1

function Await-WinRt($op, [Type]$resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  return $task.GetAwaiter().GetResult()
}

$InfoType = [Windows.Devices.Enumeration.DeviceInformation,Windows.Devices.Enumeration,ContentType=WindowsRuntime]
$InfoKind = [Windows.Devices.Enumeration.DeviceInformationKind,Windows.Devices.Enumeration,ContentType=WindowsRuntime]::AssociationEndpoint
$PairKinds = [Windows.Devices.Enumeration.DevicePairingKinds,Windows.Devices.Enumeration,ContentType=WindowsRuntime]
$BtDeviceType = [Windows.Devices.Bluetooth.BluetoothDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]
$BleDeviceType = [Windows.Devices.Bluetooth.BluetoothLEDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]
$RadioType = [Windows.Devices.Radios.Radio,Windows.Devices.Radios,ContentType=WindowsRuntime]
$RadioListType = [System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]]
$RadioStateType = [Windows.Devices.Radios.RadioState,Windows.Devices.Radios,ContentType=WindowsRuntime]
$RadioAccessType = [Windows.Devices.Radios.RadioAccessStatus,Windows.Devices.Radios,ContentType=WindowsRuntime]
$PnpType = [Windows.Devices.Enumeration.Pnp.PnpObject,Windows.Devices.Enumeration,ContentType=WindowsRuntime]
$PnpColType = [Windows.Devices.Enumeration.Pnp.PnpObjectCollection,Windows.Devices.Enumeration,ContentType=WindowsRuntime]
$PnpKind = [Windows.Devices.Enumeration.Pnp.PnpObjectType,Windows.Devices.Enumeration,ContentType=WindowsRuntime]::Device
$PairingResultType = [Windows.Devices.Enumeration.DevicePairingResult,Windows.Devices.Enumeration,ContentType=WindowsRuntime]
$UnpairingResultType = [Windows.Devices.Enumeration.DeviceUnpairingResult,Windows.Devices.Enumeration,ContentType=WindowsRuntime]
$RfcommResultType = [Windows.Devices.Bluetooth.Rfcomm.RfcommDeviceServicesResult,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]
$GattResultType = [Windows.Devices.Bluetooth.GenericAttributeProfile.GattDeviceServicesResult,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]
$BluetoothCacheMode = [Windows.Devices.Bluetooth.BluetoothCacheMode,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]::Uncached

$Props = [string[]]@(
  'System.Devices.Aep.IsConnected',
  'System.Devices.Aep.IsPaired',
  'System.Devices.Aep.CanPair',
  'System.Devices.Aep.Bluetooth.Cod.Major',
  'System.Devices.Aep.Bluetooth.Cod.Minor',
  'System.Devices.Aep.DeviceAddress',
  'System.Devices.Aep.SignalStrength',
  'System.Devices.Aep.Category',
  'System.Devices.Aep.ContainerId'
)

$PairedSelector = "($($BtDeviceType::GetDeviceSelectorFromPairingState($true))) OR ($($BleDeviceType::GetDeviceSelectorFromPairingState($true)))"
$ScanSelector = "($($BtDeviceType::GetDeviceSelectorFromPairingState($false))) OR ($($BleDeviceType::GetDeviceSelectorFromPairingState($false)))"

$eventQueue = [System.Collections.Concurrent.ConcurrentQueue[System.Tuple[string,object,object]]]::new()
$outQueue = [System.Collections.Concurrent.ConcurrentQueue[System.Tuple[string,string]]]::new()
$cmdQueue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()
$waiters = [System.Collections.Concurrent.ConcurrentDictionary[string,PairingWaiter]]::new()
$wake = [System.Threading.ManualResetEventSlim]::new($false)

[BtHelper]::StartStdinReader($cmdQueue, $wake, $waiters)

$pairedStore = @{}
$scanStore = @{}
$batteryByContainer = @{}
$btRadio = $null
$radioToken = $null
$pairedWatcher = $null
$scanWatcher = $null
$scanDeadline = [DateTime]::MinValue
$lastBatteryRefresh = [DateTime]::MinValue

function Emit($obj) {
  $json = ConvertTo-Json -InputObject $obj -Compress -Depth 6
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

function Refresh-Batteries([bool]$force = $false) {
  if (-not $btRadio -or "$($btRadio.State)" -ne 'On') {
    $script:batteryByContainer = @{}
    return
  }
  if (-not $force -and ([DateTime]::UtcNow - $lastBatteryRefresh).TotalSeconds -lt 4) { return }
  $script:lastBatteryRefresh = [DateTime]::UtcNow
  try {
    $keys = [string[]]@('System.Devices.ContainerId', '{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2')
    $col = Await-WinRt ($PnpType::FindAllAsync($PnpKind, $keys)) $PnpColType
    $map = @{}
    foreach ($item in $col) {
      $p = [BtHelper]::ReadProps($item.Properties)
      $cid = $p['System.Devices.ContainerId']
      $bat = $p['{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2']
      if ($cid -and $bat -ne $null) {
        $cidKey = "$cid".ToLowerInvariant()
        $val = [int]$bat
        if ($val -ge 0 -and $val -le 100) { $map[$cidKey] = $val }
      }
    }
    $script:batteryByContainer = $map
  } catch {}
}

function To-DeviceDto($devInfo) {
  if (-not $devInfo) { return $null }
  $p = [BtHelper]::ReadProps($devInfo.Properties)
  $cid = if ($p.ContainsKey('System.Devices.Aep.ContainerId') -and $p['System.Devices.Aep.ContainerId']) { "$($p['System.Devices.Aep.ContainerId'])".ToLowerInvariant() } else { $null }
  $bat = if ($cid -and $batteryByContainer.ContainsKey($cid)) { $batteryByContainer[$cid] } else { $null }
  $paired = if ($p.ContainsKey('System.Devices.Aep.IsPaired') -and $p['System.Devices.Aep.IsPaired'] -ne $null) { [bool]$p['System.Devices.Aep.IsPaired'] } else { [bool]$devInfo.Pairing.IsPaired }
  $connected = if ($p.ContainsKey('System.Devices.Aep.IsConnected') -and $p['System.Devices.Aep.IsConnected'] -ne $null) { [bool]$p['System.Devices.Aep.IsConnected'] } else { $false }
  $canPair = if ($p.ContainsKey('System.Devices.Aep.CanPair') -and $p['System.Devices.Aep.CanPair'] -ne $null) { [bool]$p['System.Devices.Aep.CanPair'] } else { [bool]$devInfo.Pairing.CanPair }
  $major = if ($p.ContainsKey('System.Devices.Aep.Bluetooth.Cod.Major') -and $p['System.Devices.Aep.Bluetooth.Cod.Major'] -ne $null) { [int]$p['System.Devices.Aep.Bluetooth.Cod.Major'] } else { $null }
  $minor = if ($p.ContainsKey('System.Devices.Aep.Bluetooth.Cod.Minor') -and $p['System.Devices.Aep.Bluetooth.Cod.Minor'] -ne $null) { [int]$p['System.Devices.Aep.Bluetooth.Cod.Minor'] } else { $null }
  $addr = if ($p.ContainsKey('System.Devices.Aep.DeviceAddress') -and $p['System.Devices.Aep.DeviceAddress']) { "$($p['System.Devices.Aep.DeviceAddress'])" } else { $null }
  $rssi = if ($p.ContainsKey('System.Devices.Aep.SignalStrength') -and $p['System.Devices.Aep.SignalStrength'] -ne $null) { [int]$p['System.Devices.Aep.SignalStrength'] } else { $null }
  $cat = if ($p.ContainsKey('System.Devices.Aep.Category') -and $p['System.Devices.Aep.Category']) { "$($p['System.Devices.Aep.Category'])" } else { $null }
  $audio = ($major -eq 4 -or $major -eq 1024 -or ($cat -match 'Audio|Headset|Headphone|Speaker|Microphone'))
  return [pscustomobject]@{
    id = $devInfo.Id
    address = $addr
    name = $devInfo.Name
    codMajor = $major
    codMinor = $minor
    aepCategory = $cat
    audio = $audio
    paired = $paired
    connected = $connected
    canPair = $canPair
    rssi = $rssi
    battery = $bat
  }
}

function Get-AdapterDto() {
  if (-not $btRadio) {
    return [pscustomobject]@{
      available = $false
      powered = $false
      canTogglePower = $false
      scanning = $false
      reason = 'unavailable'
    }
  }
  $stateStr = "$($btRadio.State)"
  return [pscustomobject]@{
    available = ($stateStr -ne 'Disabled')
    powered = ($stateStr -eq 'On')
    canTogglePower = $true
    scanning = ($scanWatcher -ne $null)
    name = $btRadio.Name
    reason = if ($stateStr -eq 'On') { $null } elseif ($stateStr -eq 'Off') { 'off' } else { 'unavailable' }
  }
}

function Emit-Snapshot() {
  $list = @()
  foreach ($d in $pairedStore.Values) {
    $dto = To-DeviceDto $d
    if ($dto) { $list += $dto }
  }
  foreach ($kv in $scanStore.GetEnumerator()) {
    if ($pairedStore.ContainsKey($kv.Key)) { continue }
    $dto = To-DeviceDto $kv.Value
    if ($dto -and $dto.name) { $list += $dto }
  }
  Emit @{
    event = 'snapshot'
    adapter = (Get-AdapterDto)
    devices = $list
  }
}

function Ensure-Radio() {
  try {
    $null = Await-WinRt ($RadioType::RequestAccessAsync()) $RadioAccessType
    $radios = Await-WinRt ($RadioType::GetRadiosAsync()) $RadioListType
    $found = $radios | Where-Object { "$($_.Kind)" -eq 'Bluetooth' } | Select-Object -First 1
    if ($found -and (-not $btRadio -or $btRadio.Name -ne $found.Name)) {
      $script:btRadio = $found
      $script:radioToken = [BtHelper]::Subscribe($btRadio, 'add_StateChanged', $eventQueue, $wake, 'radio')
    } elseif (-not $found) {
      $script:btRadio = $null
    }
  } catch {
    $script:btRadio = $null
  }
}

function Start-PairedWatcher() {
  if ($pairedWatcher) { return }
  $script:pairedWatcher = $InfoType::CreateWatcher($PairedSelector, $Props, $InfoKind)
  $null = [BtHelper]::Subscribe($pairedWatcher, 'add_Added', $eventQueue, $wake, 'paired-add')
  $null = [BtHelper]::Subscribe($pairedWatcher, 'add_Updated', $eventQueue, $wake, 'paired-upd')
  $null = [BtHelper]::Subscribe($pairedWatcher, 'add_Removed', $eventQueue, $wake, 'paired-rem')
  $null = [BtHelper]::Subscribe($pairedWatcher, 'add_EnumerationCompleted', $eventQueue, $wake, 'paired-done')
  $pairedWatcher.Start()
}

function Stop-ScanWatcher([bool]$emit = $true) {
  if ($scanWatcher) {
    try { $scanWatcher.Stop() } catch {}
    $script:scanWatcher = $null
    $script:scanDeadline = [DateTime]::MinValue
    if ($emit) { Emit-Snapshot }
  }
}

function Start-ScanWatcher() {
  if ($scanWatcher) {
    $script:scanDeadline = [DateTime]::UtcNow.AddSeconds(20)
    return
  }
  $scanStore.Clear()
  $script:scanWatcher = $InfoType::CreateWatcher($ScanSelector, $Props, $InfoKind)
  $null = [BtHelper]::Subscribe($scanWatcher, 'add_Added', $eventQueue, $wake, 'scan-add')
  $null = [BtHelper]::Subscribe($scanWatcher, 'add_Updated', $eventQueue, $wake, 'scan-upd')
  $null = [BtHelper]::Subscribe($scanWatcher, 'add_Removed', $eventQueue, $wake, 'scan-rem')
  $null = [BtHelper]::Subscribe($scanWatcher, 'add_EnumerationCompleted', $eventQueue, $wake, 'scan-done')
  $script:scanDeadline = [DateTime]::UtcNow.AddSeconds(20)
  $scanWatcher.Start()
  Emit-Snapshot
}

function Find-DeviceInfo([string]$id) {
  if ($pairedStore.ContainsKey($id)) { return $pairedStore[$id] }
  if ($scanStore.ContainsKey($id)) { return $scanStore[$id] }
  try {
    return Await-WinRt ($InfoType::CreateFromIdAsync($id, $Props)) $InfoType
  } catch {
    return $null
  }
}

Ensure-Radio
Start-PairedWatcher
Emit @{ event = 'ready'; adapter = (Get-AdapterDto) }

$running = $true
$dirty = $false
while ($running) {
  $null = $wake.Wait(250)
  $wake.Reset()

  if ($scanWatcher -and [DateTime]::UtcNow -ge $scanDeadline) {
    Stop-ScanWatcher $true
  }

  $pairMsg = $null
  while ($outQueue.TryDequeue([ref]$pairMsg)) {
    $parts = $pairMsg.Item2 -split '\|', 5
    if ($pairMsg.Item1 -eq 'pairing-clear') {
      Emit @{ event = 'pairing-clear'; deviceId = $parts[0] }
    } elseif ($pairMsg.Item1 -eq 'pairing-display') {
      Emit @{ event = 'pairing-request'; request = @{ sessionId = $parts[0]; deviceId = $parts[1]; deviceName = $parts[2]; kind = 'display-pin'; pin = $parts[3] } }
    } elseif ($pairMsg.Item1 -eq 'pairing-prompt') {
      Emit @{ event = 'pairing-request'; request = @{ sessionId = $parts[0]; deviceId = $parts[1]; deviceName = $parts[2]; kind = $parts[3]; pin = $parts[4] } }
    }
  }

  $ev = $null
  while ($eventQueue.TryDequeue([ref]$ev)) {
    $tag = $ev.Item1
    $arg = $ev.Item3
    if ($tag -eq 'radio') {
      if ("$($btRadio.State)" -ne 'On') { Stop-ScanWatcher $false }
      $dirty = $true
    } elseif ($tag -eq 'paired-add') {
      $pairedStore[$arg.Id] = $arg
      $dirty = $true
    } elseif ($tag -eq 'paired-upd') {
      if ($pairedStore.ContainsKey($arg.Id)) {
        $pairedStore[$arg.Id].Update($arg)
        $dirty = $true
      }
    } elseif ($tag -eq 'paired-rem') {
      if ($pairedStore.Remove($arg.Id)) { $dirty = $true }
    } elseif ($tag -eq 'paired-done') {
      Refresh-Batteries $true
      $dirty = $true
    } elseif ($tag -eq 'scan-add') {
      if ($arg.Name) { $scanStore[$arg.Id] = $arg; $dirty = $true }
    } elseif ($tag -eq 'scan-upd') {
      if ($scanStore.ContainsKey($arg.Id)) { $scanStore[$arg.Id].Update($arg); $dirty = $true }
    } elseif ($tag -eq 'scan-rem') {
      if ($scanStore.Remove($arg.Id)) { $dirty = $true }
    }
  }

  if ($dirty) {
    $dirty = $false
    Refresh-Batteries $false
    Emit-Snapshot
  }

  $rawCmd = $null
  while ($cmdQueue.TryDequeue([ref]$rawCmd)) {
    if (-not $rawCmd) { continue }
    try { $cmd = $rawCmd | ConvertFrom-Json } catch { continue }
    $reqId = $cmd.reqId
    $action = $cmd.cmd
    if ($action -eq 'quit') {
      $running = $false
      break
    } elseif ($action -eq 'refresh') {
      Ensure-Radio
      Refresh-Batteries $true
      Emit-Snapshot
      Emit @{ event = 'reply'; reqId = $reqId; ok = $true }
    } elseif ($action -eq 'power') {
      Ensure-Radio
      if (-not $btRadio) {
        Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = 'Bluetooth adapter is not available.' }
        continue
      }
      try {
        $target = if ($cmd.enabled) { $RadioStateType::On } else { $RadioStateType::Off }
        if (-not $cmd.enabled) { Stop-ScanWatcher $false }
        $access = Await-WinRt ($btRadio.SetStateAsync($target)) $RadioAccessType
        if ("$access" -ne 'Allowed') {
          Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = "Windows blocked Bluetooth power control ($access)."; permissionHelp = $true }
        } else {
          Start-Sleep -Milliseconds 180
          Emit-Snapshot
          Emit @{ event = 'reply'; reqId = $reqId; ok = $true }
        }
      } catch {
        Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = "$($_.Exception.Message)" }
      }
    } elseif ($action -eq 'scan-start') {
      Ensure-Radio
      if (-not $btRadio -or "$($btRadio.State)" -ne 'On') {
        Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = 'Turn on Bluetooth to scan for nearby devices.' }
        continue
      }
      Start-ScanWatcher
      Emit @{ event = 'reply'; reqId = $reqId; ok = $true }
    } elseif ($action -eq 'scan-stop') {
      Stop-ScanWatcher $true
      Emit @{ event = 'reply'; reqId = $reqId; ok = $true }
    } elseif ($action -eq 'pair') {
      $id = "$($cmd.id)"
      $devInfo = Find-DeviceInfo $id
      if (-not $devInfo) {
        Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = 'Device is no longer nearby. Scan again and retry.' }
        continue
      }
      try {
        $custom = $devInfo.Pairing.Custom
        $token = [BtHelper]::SubscribePairing($custom, $outQueue, $wake, $waiters, $id, $devInfo.Name)
        $kinds = $PairKinds::ConfirmOnly -bor $PairKinds::DisplayPin -bor $PairKinds::ConfirmPinMatch -bor $PairKinds::ProvidePin
        $pairOp = $custom.PairAsync($kinds)
        $pairTask = $asTaskGeneric.MakeGenericMethod($PairingResultType).Invoke($null, @($pairOp))
        while (-not $pairTask.IsCompleted) {
          $pMsg = $null
          while ($outQueue.TryDequeue([ref]$pMsg)) {
            $parts = $pMsg.Item2 -split '\|', 5
            if ($pMsg.Item1 -eq 'pairing-clear') {
              Emit @{ event = 'pairing-clear'; deviceId = $parts[0] }
            } elseif ($pMsg.Item1 -eq 'pairing-display') {
              Emit @{ event = 'pairing-request'; request = @{ sessionId = $parts[0]; deviceId = $parts[1]; deviceName = $parts[2]; kind = 'display-pin'; pin = $parts[3] } }
            } elseif ($pMsg.Item1 -eq 'pairing-prompt') {
              Emit @{ event = 'pairing-request'; request = @{ sessionId = $parts[0]; deviceId = $parts[1]; deviceName = $parts[2]; kind = $parts[3]; pin = $parts[4] } }
            }
          }
          Start-Sleep -Milliseconds 40
        }
        $result = $pairTask.GetAwaiter().GetResult()
        $custom.remove_PairingRequested($token)
        $statusStr = "$($result.Status)"
        if ($statusStr -eq 'Paired' -or $statusStr -eq 'AlreadyPaired') {
          $fresh = Await-WinRt ($InfoType::CreateFromIdAsync($id, $Props)) $InfoType
          if ($fresh) { $pairedStore[$id] = $fresh; $null = $scanStore.Remove($id) }
          $dto = To-DeviceDto $fresh
          if ($dto -and $dto.audio -and $dto.address -and -not $dto.connected) {
            $null = [BtHelper]::ConnectAudio($dto.address)
          }
          Emit-Snapshot
          Emit @{ event = 'reply'; reqId = $reqId; ok = $true }
        } else {
          Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = "Pairing failed ($statusStr)." }
        }
      } catch {
        Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = "$($_.Exception.Message)" }
      }
    } elseif ($action -eq 'connect') {
      Ensure-Radio
      if (-not $btRadio -or "$($btRadio.State)" -ne 'On') {
        Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = 'Turn on Bluetooth to connect this device.' }
        continue
      }
      $id = "$($cmd.id)"
      $devInfo = Find-DeviceInfo $id
      $dto = To-DeviceDto $devInfo
      if (-not $devInfo -or -not $dto) {
        Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = 'Device not found.' }
        continue
      }
      $connectedOk = $false
      try {
        if ($dto.address) {
          $null = [BtHelper]::ConnectAudio($dto.address)
        }
        if ($id -like 'Bluetooth#*') {
          try {
            $bt = Await-WinRt ($BtDeviceType::FromIdAsync($id)) $BtDeviceType
            if ($bt) {
              $null = Await-WinRt ($bt.GetRfcommServicesAsync($BluetoothCacheMode)) $RfcommResultType
              $connectedOk = ("$($bt.ConnectionStatus)" -eq 'Connected')
              $bt.Dispose()
            }
          } catch {}
        } elseif ($id -like 'BluetoothLE#*') {
          try {
            $ble = Await-WinRt ($BleDeviceType::FromIdAsync($id)) $BleDeviceType
            if ($ble) {
              $null = Await-WinRt ($ble.GetGattServicesAsync($BluetoothCacheMode)) $GattResultType
              $connectedOk = ("$($ble.ConnectionStatus)" -eq 'Connected')
              $ble.Dispose()
            }
          } catch {}
        }
        for ($i = 0; $i -lt 16; $i++) {
          $fresh = Await-WinRt ($InfoType::CreateFromIdAsync($id, $Props)) $InfoType
          if ($fresh) {
            $pairedStore[$id] = $fresh
            $freshDto = To-DeviceDto $fresh
            if ($freshDto -and $freshDto.connected) {
              $connectedOk = $true
              break
            }
          }
          Start-Sleep -Milliseconds 350
        }
        Refresh-Batteries $true
        Emit-Snapshot
        if ($connectedOk) {
          Emit @{ event = 'reply'; reqId = $reqId; ok = $true }
        } else {
          Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = 'Could not connect. Make sure the device is powered on and nearby.' }
        }
      } catch {
        Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = "$($_.Exception.Message)" }
      }
    } elseif ($action -eq 'disconnect') {
      $id = "$($cmd.id)"
      $devInfo = Find-DeviceInfo $id
      $dto = To-DeviceDto $devInfo
      $ok = $false
      try {
        if ($dto -and $dto.address) {
          $ok = [BtHelper]::DisconnectDevice($dto.address)
        }
        for ($i = 0; $i -lt 10; $i++) {
          $fresh = Await-WinRt ($InfoType::CreateFromIdAsync($id, $Props)) $InfoType
          if ($fresh) {
            $pairedStore[$id] = $fresh
            $freshDto = To-DeviceDto $fresh
            if ($freshDto -and -not $freshDto.connected) {
              $ok = $true
              break
            }
          }
          Start-Sleep -Milliseconds 250
        }
        Emit-Snapshot
        if ($ok) {
          Emit @{ event = 'reply'; reqId = $reqId; ok = $true }
        } else {
          Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = 'Could not disconnect this device.' }
        }
      } catch {
        Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = "$($_.Exception.Message)" }
      }
    } elseif ($action -eq 'unpair') {
      $id = "$($cmd.id)"
      $devInfo = Find-DeviceInfo $id
      $dto = To-DeviceDto $devInfo
      try {
        $unpaired = $false
        if ($devInfo -and $devInfo.Pairing) {
          $res = Await-WinRt ($devInfo.Pairing.UnpairAsync()) $UnpairingResultType
          $unpaired = ("$($res.Status)" -eq 'Unpaired' -or "$($res.Status)" -eq 'AlreadyUnpaired')
        }
        if (-not $unpaired -and $dto -and $dto.address) {
          $unpaired = [BtHelper]::RemoveDevice($dto.address)
        }
        if ($unpaired) {
          $null = $pairedStore.Remove($id)
          $null = $scanStore.Remove($id)
          Emit-Snapshot
          Emit @{ event = 'reply'; reqId = $reqId; ok = $true }
        } else {
          Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = 'Could not remove device.' }
        }
      } catch {
        Emit @{ event = 'reply'; reqId = $reqId; ok = $false; error = "$($_.Exception.Message)" }
      }
    }
  }
}

Stop-ScanWatcher $false
if ($pairedWatcher) { try { $pairedWatcher.Stop() } catch {} }
`;

class WindowsBluetoothBackend extends EventEmitter {
  constructor() {
    super();
    this.worker = null;
    this.startPromise = null;
    this.pending = new Map();
    this.reqSeq = 0;
    this.stdoutBuffer = '';
    this.adapter = normalizeAdapter({ available: true, powered: false, canTogglePower: true, scanning: false });
    this.devices = [];
    this.pairingRequest = null;
  }

  _powershellPath() {
    return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }

  async ensureStarted() {
    if (this.startPromise) return this.startPromise;
    if (this.worker && !this.worker.killed) return;

    const start = new Promise((resolve, reject) => {
      const encodedLoader = Buffer.from(BOOTSTRAP_LOADER, 'utf16le').toString('base64');
      const child = spawn(
        this._powershellPath(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedLoader],
        { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
      this.worker = child;
      this.stdoutBuffer = '';
      let settled = false;

      const failPending = message => {
        for (const [id, entry] of this.pending) {
          if (entry.worker !== child) continue;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(new Error(message));
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          if (this.worker === child) this.stop();
          reject(new Error('Windows Bluetooth service timed out while starting.'));
        }
      }, 15_000);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (this.worker !== child) return;
        this.stdoutBuffer += chunk;
        let idx;
        while ((idx = this.stdoutBuffer.indexOf('\n')) !== -1) {
          const line = this.stdoutBuffer.slice(0, idx).trim();
          this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.event === 'ready') {
            this.adapter = normalizeAdapter(msg.adapter);
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve();
            }
            this.emit('change');
          } else if (msg.event === 'snapshot') {
            this.adapter = normalizeAdapter(msg.adapter);
            this.devices = (Array.isArray(msg.devices) ? msg.devices : []).map(normalizeDevice).filter(Boolean);
            this.emit('change');
          } else if (msg.event === 'pairing-request' && msg.request) {
            this.pairingRequest = msg.request;
            this.emit('change');
          } else if (msg.event === 'pairing-clear') {
            if (this.pairingRequest?.deviceId === msg.deviceId) {
              this.pairingRequest = null;
              this.emit('change');
            }
          } else if (msg.event === 'reply' && msg.reqId) {
            const waiter = this.pending.get(msg.reqId);
            if (waiter) {
              this.pending.delete(msg.reqId);
              clearTimeout(waiter.timer);
              waiter.resolve(msg);
            }
          }
        }
      });

      // An unread stderr pipe can block PowerShell during a noisy session.
      child.stderr.resume();
      const failWorker = error => {
        clearTimeout(timer);
        if (this.worker === child) {
          this.worker = null;
          this.pairingRequest = null;
          if (child.exitCode == null && !child.killed) {
            try { child.kill(); } catch {}
          }
        }
        failPending(error.message);
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      child.once('error', failWorker);
      child.stdin.on('error', failWorker);
      child.once('exit', () => {
        clearTimeout(timer);
        if (this.worker === child) {
          this.worker = null;
          this.pairingRequest = null;
        }
        failPending('Windows Bluetooth worker exited.');
        if (!settled) {
          settled = true;
          reject(new Error('Windows Bluetooth worker exited unexpectedly.'));
        }
      });

      const payload = Buffer.from(WORKER_SCRIPT, 'utf8').toString('base64');
      child.stdin.write(`${payload}\n`);
    }).finally(() => {
      if (this.startPromise === start) this.startPromise = null;
    });
    this.startPromise = start;
    return start;
  }

  async _send(cmd, payload = {}, timeoutMs = 15_000) {
    await this.ensureStarted();
    const targetWorker = this.worker;
    if (!targetWorker || targetWorker.killed || !targetWorker.stdin) {
      throw new Error('Windows Bluetooth service is not running.');
    }
    const reqId = `req-${++this.reqSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error('Bluetooth operation timed out.'));
      }, timeoutMs);
      this.pending.set(reqId, { resolve, reject, timer, worker: targetWorker });
      try {
        targetWorker.stdin.write(`${JSON.stringify({ reqId, cmd, ...payload })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(error);
      }
    });
  }

  getSnapshot() {
    return {
      adapter: this.adapter,
      devices: this.devices,
      pairingRequest: this.pairingRequest,
    };
  }

  async refresh() {
    await this._send('refresh', {}, 12_000);
    return this.getSnapshot();
  }

  async setPower(enabled) {
    return this._send('power', { enabled: Boolean(enabled) }, 12_000);
  }

  async startScan() {
    return this._send('scan-start', {}, 10_000);
  }

  async stopScan() {
    if (!this.worker) return { ok: true };
    return this._send('scan-stop', {}, 6_000);
  }

  async pair(id) {
    if (!isValidDeviceId(id, 'win32')) return { ok: false, error: 'Invalid Bluetooth device identifier.' };
    return this._send('pair', { id }, 65_000);
  }

  async respondPairing({ sessionId, accept, pin = '' }) {
    if (!this.worker || typeof sessionId !== 'string' || !sessionId) return { ok: false };
    const safePin = String(pin || '').replace(/[\r\n:]/g, '').slice(0, 32);
    const safeSession = sessionId.replace(/[^a-zA-Z0-9-]/g, '');
    this.worker.stdin.write(`PAIR_RESPOND:${safeSession}:${accept ? '1' : '0'}:${safePin}\n`);
    if (this.pairingRequest?.sessionId === sessionId) {
      this.pairingRequest = null;
      this.emit('change');
    }
    return { ok: true };
  }

  async connect(id) {
    if (!isValidDeviceId(id, 'win32')) return { ok: false, error: 'Invalid Bluetooth device identifier.' };
    return this._send('connect', { id }, 18_000);
  }

  async disconnect(id) {
    if (!isValidDeviceId(id, 'win32')) return { ok: false, error: 'Invalid Bluetooth device identifier.' };
    return this._send('disconnect', { id }, 12_000);
  }

  async unpair(id) {
    if (!isValidDeviceId(id, 'win32')) return { ok: false, error: 'Invalid Bluetooth device identifier.' };
    return this._send('unpair', { id }, 15_000);
  }

  stop() {
    const child = this.worker;
    this.worker = null;
    this.startPromise = null;
    this.stdoutBuffer = '';
    this.pairingRequest = null;
    for (const [id, entry] of this.pending) {
      if (entry.worker !== child) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error('Windows Bluetooth service stopped.'));
    }
    if (child && !child.killed) {
      try { child.stdin.write(`${JSON.stringify({ cmd: 'quit' })}\n`); } catch {}
      setTimeout(() => {
        try { if (child.exitCode == null && !child.killed) child.kill(); } catch {}
      }, 300).unref();
    }
  }
}

module.exports = { WindowsBluetoothBackend, WORKER_SCRIPT };
