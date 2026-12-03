'use strict';

const { execFile, spawn } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const ADDRESS = /^(?:[\da-f]{2}:){5}[\da-f]{2}$/i;
const AUDIO_SERVICE = /0000(?:1108|110a|110b|110d|1112|111e|111f|184e|1850|1853)-0000-1000-8000-00805f9b34fb/i;

async function read(command, args, timeout = 6000) {
  const { stdout } = await exec(command, args, {
    timeout, windowsHide: true, maxBuffer: 512 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  return stdout;
}

async function windowsDevices() {
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$info = [Windows.Devices.Enumeration.DeviceInformation,Windows.Devices.Enumeration,ContentType=WindowsRuntime]
$collection = [Windows.Devices.Enumeration.DeviceInformationCollection,Windows.Devices.Enumeration,ContentType=WindowsRuntime]
$endpoint = [Windows.Devices.Enumeration.DeviceInformationKind,Windows.Devices.Enumeration,ContentType=WindowsRuntime]::AssociationEndpoint
$classic = [Windows.Devices.Bluetooth.BluetoothDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]::GetDeviceSelector()
$lowEnergy = [Windows.Devices.Bluetooth.BluetoothLEDevice,Windows.Devices.Bluetooth,ContentType=WindowsRuntime]::GetDeviceSelector()
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
} | Select-Object -First 1
$keys = [string[]]@('System.Devices.Aep.IsConnected', 'System.Devices.Aep.Bluetooth.Cod.Major')
$operation = $info::FindAllAsync("($classic) OR ($lowEnergy)", $keys, $endpoint)
$task = $asTask.MakeGenericMethod($collection).Invoke($null, @($operation))
$devices = foreach ($device in $task.GetAwaiter().GetResult()) {
  if (-not $device.Name) { continue }
  $major = $device.Properties['System.Devices.Aep.Bluetooth.Cod.Major']
  [pscustomobject]@{
    name = $device.Name
    audio = ($major -eq 4 -or $major -eq 1024)
    connected = ($device.Properties['System.Devices.Aep.IsConnected'] -eq $true)
    paired = $device.Pairing.IsPaired
  }
}
ConvertTo-Json -InputObject @($devices) -Compress
`;
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const json = await read(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], 12_000);
  return JSON.parse(json.trim() || '[]');
}

async function macDevices() {
  const json = await read('/usr/sbin/system_profiler', ['SPBluetoothDataType', '-detailLevel', 'basic', '-json'], 8000);
  return (JSON.parse(json).SPBluetoothDataType || []).flatMap(adapter => (
    ['device_connected', 'device_not_connected'].flatMap(key => {
      const entries = adapter[key];
      const rows = Array.isArray(entries) ? entries : entries ? [entries] : [];
      return rows.flatMap(entry => Object.entries(entry).map(([name, device]) => ({
        name,
        audio: /headphone|headset|hands.free|loudspeaker|microphone|a2dp|\bhfp\b|audio sink/i.test(
          `${device?.device_minorType || ''} ${device?.device_services || ''}`,
        ),
        connected: key === 'device_connected',
        paired: true,
      })));
    })
  ));
}

async function bluezDevice(address, name) {
  const info = await read('bluetoothctl', ['info', address], 3000);
  return {
    name: /^\s*Alias:\s*(.+)$/m.exec(info)?.[1] || name,
    id: address,
    audio: /^\s*Icon:\s*audio[-\w]+\s*$/m.test(info) || AUDIO_SERVICE.test(info),
    paired: /^\s*Paired:\s*yes\s*$/m.test(info),
    connected: /^\s*Connected:\s*yes\s*$/m.test(info),
  };
}

async function linuxDevices(scan) {
  const adapter = await read('bluetoothctl', ['show']);
  if (!/^\s*Powered:\s*yes\s*$/m.test(adapter)) return [];
  if (scan) {
    // Discovery belongs to this BlueZ client and stops when it exits.
    await read('bluetoothctl', ['--timeout', '5', 'scan', 'on'], 8000).catch(() => '');
  }
  const devices = [...(await read('bluetoothctl', ['devices'])).matchAll(/^Device\s+([\da-f:]{17})\s+(.+)$/gim)]
    .filter(([, address]) => ADDRESS.test(address)).slice(0, 32);
  const result = [];
  for (let index = 0; index < devices.length; index += 8) {
    const group = await Promise.allSettled(devices.slice(index, index + 8).map(([, address, name]) => bluezDevice(address, name)));
    for (const entry of group) if (entry.status === 'fulfilled') result.push(entry.value);
  }
  return result;
}

async function listBluetoothDevices(scan = false) {
  const platform = process.platform;
  const devices = platform === 'win32' ? await windowsDevices()
    : platform === 'darwin' ? await macDevices()
    : platform === 'linux' ? await linuxDevices(scan) : [];
  const byName = new Map();
  for (const { name, id, connected, paired, audio } of devices) {
    const label = typeof name === 'string' ? name.trim().slice(0, 160) : '';
    if (!label) continue;
    const key = id || label.toLowerCase();
    const previous = byName.get(key);
    byName.set(key, {
      name: label, id,
      connected: Boolean(connected || previous?.connected),
      paired: Boolean(paired || previous?.paired),
      audio: Boolean(audio || previous?.audio),
    });
  }
  return [...byName.values()].sort((a, b) => Number(b.connected) - Number(a.connected) || Number(b.paired) - Number(a.paired) || a.name.localeCompare(b.name));
}

async function connectBluetoothDevice(id) {
  if (process.platform !== 'linux' || typeof id !== 'string' || !ADDRESS.test(id)) return false;
  const device = await bluezDevice(id, '');
  if (!device.audio || !device.paired) return false;
  if (!device.connected) await read('bluetoothctl', ['--timeout', '12', 'connect', id], 15_000);
  return (await bluezDevice(id, '')).connected;
}

async function openBluetoothSettings(shell) {
  if (process.platform === 'win32') {
    await shell.openExternal('ms-settings:bluetooth');
    return true;
  }
  if (process.platform === 'darwin') {
    await shell.openExternal('x-apple.systempreferences:com.apple.BluetoothSettings');
    return true;
  }
  if (process.platform !== 'linux') return false;
  const kde = [['kcmshell6', 'kcm_bluetooth'], ['kcmshell5', 'kcm_bluetooth']];
  const gnome = ['gnome-control-center', 'bluetooth'];
  const launchers = /kde|plasma/i.test(process.env.XDG_CURRENT_DESKTOP || '') ? [...kde, gnome] : [gnome, ...kde];
  launchers.push(['blueman-manager']);
  for (const [command, ...args] of launchers) {
    const launched = await new Promise(resolve => {
      const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => { child.unref(); resolve(true); }, 400);
      child.once('error', () => { clearTimeout(timer); resolve(false); });
      child.once('exit', code => { clearTimeout(timer); resolve(code === 0); });
    });
    if (launched) return true;
  }
  return false;
}

module.exports = { listBluetoothDevices, connectBluetoothDevice, openBluetoothSettings };
