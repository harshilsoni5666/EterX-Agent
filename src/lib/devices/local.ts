import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { DeviceCommand } from './commands';
import { orientations, type DeviceStatus, type MobileDevice } from './contracts';
import { deviceEnvironment, getHub, hubInstalled, hubRequest, HUB_VERSION, runHost, type Hub } from './hub';

const listed = z.object({
  id: z.string().min(1), platform: z.enum(['android', 'ios']), name: z.string(), version: z.string(),
  booted: z.boolean(), physical: z.boolean(),
});
const catalog = z.object({
  emulators: z.array(listed), simulators: z.array(listed),
  errors: z.array(z.object({ message: z.string() })).optional(),
});
const actionResult = z.object({ ok: z.boolean(), serial: z.string().optional(), id: z.string().optional(), error: z.string().optional() });
const serialPattern = /^[a-zA-Z0-9][a-zA-Z0-9.:_-]{0,254}$/;
const simulator = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const isEmulator = (id: string) => /^emulator-\d+$/.test(id);

export function parseAndroidDevices(output: string): MobileDevice[] {
  return output.split(/\r?\n/).flatMap(line => {
    const [id, state, ...fields] = line.trim().split(/\s+/);
    if (!serialPattern.test(id) || !['device', 'unauthorized', 'offline'].includes(state)) return [];
    const model = fields.find(field => field.startsWith('model:'))?.slice(6).replaceAll('_', ' ');
    return [{
      id, name: model || id, version: 'Android', platform: 'android', physical: !isEmulator(id),
      booted: true, unavailable: state === 'unauthorized' ? 'Unlock the phone and allow USB debugging.' :
        state === 'offline' ? 'Offline. Reconnect the device.' : undefined,
    }];
  });
}

export async function discover(): Promise<DeviceStatus> {
  const { env, adb, xcrun, emulator, ffmpeg } = deviceEnvironment();
  const warnings: string[] = [];
  const installed = hubInstalled();
  const [hubList, serials, avds] = await Promise.all([
    installed ? getHub().then(hub => hubRequest(hub, '/api/devices')).then(async response => catalog.parse(await response.json())) : undefined,
    adb ? runHost(adb, ['devices', '-l'], env).catch(() => { warnings.push('Android device discovery failed. Check Platform-Tools.'); return ''; }) : '',
    emulator ? runHost(emulator, ['-list-avds'], env).catch(() => { warnings.push('Could not list Android virtual devices.'); return ''; }) : '',
  ]);
  for (const { message } of hubList?.errors ?? []) {
    if (/avdmanager list avd/i.test(message) || (!adb && message.startsWith('[android-utils]'))) continue;
    warnings.push(message.slice(0, 200));
  }
  const devices: MobileDevice[] = (hubList?.simulators ?? []).filter(d => simulator.test(d.id) && !d.physical);
  // Always reconcile with adb. Hub versions can omit *all* USB and Wi-Fi phones without avdmanager.
  for (const item of parseAndroidDevices(serials)) {
    const known = hubList?.emulators.find(d => d.id === item.id && d.booted);
    if (!known && !item.physical && !item.unavailable) {
      const name = await runHost(adb, ['-s', item.id, 'emu', 'avd', 'name'], env, { timeout: 2500 }).catch(() => '');
      if (name) item.name = name.split(/\r?\n/)[0];
    }
    devices.push({ ...item, name: known?.name || item.name, version: known?.version || item.version });
  }
  for (const name of avds.split(/\r?\n/).map(s => s.trim())) {
    if (!serialPattern.test(name) || devices.some(d => d.id === name || d.name === name)) continue;
    const avd = hubList?.emulators.find(d => !d.booted && d.name === name);
    devices.push({ id: name, name, platform: 'android', booted: false, physical: false, version: avd?.version || 'Android' });
  }
  return { devices, warnings, installed, android: !!adb, ios: !!xcrun, emulator: !!emulator, ffmpeg: !!ffmpeg, version: HUB_VERSION };
}

export function isWireless(serial: string) {
  return /^\d+\.\d+\.\d+\.\d+:\d+$/.test(serial) || serial.includes('._adb-tls-connect._tcp');
}

export async function wireless(command: Extract<DeviceCommand, { action: 'pair' | 'connect' | 'disconnect' }>, signal?: AbortSignal) {
  const { adb, env } = deviceEnvironment();
  if (!adb) throw new Error('Install Android SDK Platform-Tools first.');
  if (command.action === 'disconnect') {
    if (!isWireless(command.deviceId) || !parseAndroidDevices(await runHost(adb, ['devices', '-l'], env)).some(d => d.id === command.deviceId)) {
      throw new Error('Select a connected Wi-Fi phone.');
    }
    const result = await runHost(adb, ['disconnect', command.deviceId], env, { signal });
    if (!/disconnected/i.test(result)) throw new Error('Could not disconnect this phone.');
    return;
  }
  const pairing = command.action === 'pair';
  const result = await runHost(adb, [command.action, command.address], env, {
    input: pairing ? command.code + '\n' : undefined, signal, timeout: 25_000,
  });
  if (pairing ? !/successfully paired/i.test(result) : !/^(already )?connected to /im.test(result)) {
    throw new Error(pairing ? 'Pairing failed. Use the pairing port and a new code.' : 'Connection failed. Use the IP address and port on the main Wireless debugging screen.');
  }
}

export async function lifecycle(hub: Hub, device: MobileDevice, operation: 'start' | 'shutdown', signal?: AbortSignal) {
  const ios = device.platform === 'ios';
  if (device.physical) throw new Error('Phone power controls are unavailable.');
  const path = ios ? '/vendor/serve-sim/grid/api/' + operation : '/api/devices/' + (operation === 'start' ? 'boot' : 'shutdown');
  const body = ios ? { udid: device.id } : { id: device.id, platform: device.platform, name: device.name };
  const response = await hubRequest(hub, path, { body, signal, timeout: 110_000 });
  const result = actionResult.parse(await response.json());
  if (!result.ok) throw new Error(result.error?.slice(0, 350) || 'Could not ' + operation + ' this virtual device.');
  if (operation === 'shutdown' || ios) return device.id;
  const serial = result.serial || result.id || '';
  if (!isEmulator(serial)) throw new Error('Waiting for an Android serial. Refresh the device list.');
  const { adb, env } = deviceEnvironment();
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const ready = await runHost(adb, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], env, { signal, timeout: 4000 }).catch(() => '');
    if (ready === '1') return serial;
    await delay(1200, undefined, { signal });
  }
  throw new Error('Android is still starting. Refresh devices in a moment.');
}

export async function deviceSetting(device: MobileDevice, command: DeviceCommand, signal: AbortSignal) {
  const { env, adb, xcrun } = deviceEnvironment();
  const android = (args: string[]) => runHost(adb, ['-s', device.id, ...args], env, { signal });
  const shell = (...args: string[]) => android(['shell', ...args]);
  const ios = (...args: string[]) => runHost(xcrun, ['simctl', args[0], device.id, ...args.slice(1)], env, { signal });
  const apple = device.platform === 'ios';
  switch (command.action) {
    case 'launch':
      return apple ? ios('launch', command.appId) : shell('monkey', '-p', command.appId, '-c', 'android.intent.category.LAUNCHER', '1');
    case 'terminate':
      return apple ? ios('terminate', command.appId) : shell('am', 'force-stop', command.appId);
    case 'open_url':
      // adb shell joins its argv on the device. Single quotes are forbidden by the URL schema.
      return apple ? ios('openurl', command.url) : shell('am', 'start', '-a', 'android.intent.action.VIEW', '-d', "'" + command.url + "'");
    case 'appearance':
      return apple ? ios('ui', 'appearance', command.appearance) : shell('cmd', 'uimode', 'night', command.appearance === 'dark' ? 'yes' : 'no');
    case 'font':
      return apple ? ios('ui', 'content_size', { small: 'small', normal: 'large', large: 'extra-extra-large', largest: 'accessibility-large' }[command.scale])
        : shell('settings', 'put', 'system', 'font_scale', { small: '0.85', normal: '1.0', large: '1.15', largest: '1.3' }[command.scale]);
    case 'location':
      if (device.physical) throw new Error('Simulated locations require a virtual device.');
      return apple ? ios('location', 'set', command.latitude + ',' + command.longitude) : android(['emu', 'geo', 'fix', String(command.longitude), String(command.latitude)]);
    case 'rotate': {
      const index = orientations.indexOf(command.orientation);
      if (device.physical) return shell('cmd', 'window', 'user-rotation', 'lock', String(index));
      await shell('cmd', 'window', 'user-rotation', 'free');
      return android(['emu', 'sensor', 'set', 'acceleration', ['0:9.81:0', '9.81:0:0', '0:-9.81:0', '-9.81:0:0'][index]]);
    }
    default: throw new Error('Unsupported device operation.');
  }
}
