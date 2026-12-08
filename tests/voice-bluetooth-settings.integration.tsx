import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Module from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  deviceCategoryLabel,
  formatBatteryLabel,
  formatDeviceSubtitle,
  formatPairingPin,
  formatSignalLabel,
  matchingAudioEndpoint,
  partitionBluetoothDevices,
  type BluetoothDevice,
} from '../src/lib/bluetooth-settings';

// Stub CSS module imports so React components render cleanly under Node tsx.
const moduleLoader = Module as typeof Module & {
  _extensions: Record<string, (mod: NodeModule, filename: string) => void>;
};
moduleLoader._extensions['.css'] = mod => {
  mod.exports = { __esModule: true, default: new Proxy({}, { get: (_t, prop) => String(prop) }) };
};

async function main() {
  const common = await import('../electron/bluetooth-common.js');
  const linux = await import('../electron/bluetooth-linux.js');
  const macos = await import('../electron/bluetooth-macos.js');
  const audioService = await import('../electron/audio-service.js');
  const { BluetoothManager } = await import('../electron/bluetooth-audio.js');
  const { VoiceAudioSettings } = await import('../src/components/layout/voice-audio-settings');

  // 1. Device ID validation across Windows, macOS, and Linux.
  assert.equal(common.isValidDeviceId('Bluetooth#Bluetoothc0:35:32:1b:8f:c6-28:52:e0:c0:c9:40', 'win32'), true);
  assert.equal(common.isValidDeviceId('BluetoothLE#BluetoothLEc0:35:32:1b:8f:c6-aa:bb:cc:dd:ee:ff', 'win32'), true);
  assert.equal(common.isValidDeviceId('aa:bb:cc:dd:ee:ff', 'linux'), true);
  assert.equal(common.isValidDeviceId('aa-bb-cc-dd-ee-ff', 'darwin'), true);
  assert.equal(common.isValidDeviceId('aa:bb:cc:dd:ee:ff; rm -rf /', 'linux'), false);
  assert.equal(common.isValidDeviceId('$(calc)', 'win32'), false);

  // 2. Device classification & null-battery/stale-signal suppression.
  const nullBatteryDevice = common.normalizeDevice({
    id: 'Bluetooth#Bluetoothc0:35:32:1b:8f:c6-28:52:e0:c0:c9:40',
    address: '28:52:e0:c0:c9:40',
    name: 'Airdopes 181',
    codMajor: 4,
    codMinor: 1,
    aepCategory: 'Communication.Headset.Bluetooth',
    paired: true,
    connected: false,
    battery: null,
    rssi: -38,
  });
  assert.ok(nullBatteryDevice);
  assert.equal(nullBatteryDevice.audio, true);
  assert.equal(nullBatteryDevice.category, 'headset');
  assert.equal(nullBatteryDevice.battery, undefined, 'null battery must not become 0%');
  assert.equal(nullBatteryDevice.rssi, undefined, 'paired disconnected devices must not expose stale RSSI');

  const connectedHeadset = common.normalizeDevice({
    id: 'Bluetooth#Bluetoothc0:35:32:1b:8f:c6-8e:b7:33:53:f2:60',
    address: '8e:b7:33:53:f2:60',
    name: 'Rockerz 480',
    codMajor: 4,
    codMinor: 1,
    paired: true,
    connected: true,
    battery: 65,
    rssi: -44,
  });
  assert.ok(connectedHeadset);
  assert.equal(connectedHeadset.battery, 65);
  assert.equal(connectedHeadset.rssi, -44);

  const merged = common.mergeDeviceLists([
    { id: '11:22:33:44:55:66', name: 'Nearby Buds', audio: true, paired: false, connected: false, rssi: -62 },
    { id: 'aa:bb:cc:dd:ee:ff', name: 'Office Mouse', category: 'mouse', audio: false, paired: true, connected: true },
    connectedHeadset,
  ]);
  assert.equal(merged[0].name, 'Rockerz 480', 'connected audio device should sort first');
  assert.equal(merged[1].name, 'Office Mouse', 'connected device should sort ahead of unpaired');
  assert.equal(merged[2].name, 'Nearby Buds');

  // 3. Linux BlueZ parsers & interactive pairing prompt detection.
  const cleanLine = linux.stripAnsi('\x1b[0;94m[bluetooth]\x1b[0m# [CHG] Device AA:BB:CC:DD:EE:FF Battery Percentage: 0x55 (85)\r');
  assert.equal(cleanLine, '[bluetooth]# [CHG] Device AA:BB:CC:DD:EE:FF Battery Percentage: 0x55 (85)');
  assert.equal(linux.parseBluezBattery(cleanLine), 85);
  assert.equal(linux.parseBluezRssi('RSSI: 0xffffffc2 (-62)'), -62);

  const ctrl = linux.parseBluezController(`
    Controller 10:20:30:40:50:60 (public)
      Alias: workstation-bt
      Powered: yes
      Discoverable: no
      Discovering: yes
  `);
  assert.ok(ctrl);
  assert.equal(ctrl.powered, true);
  assert.equal(ctrl.scanning, true);
  assert.equal(ctrl.address, '10:20:30:40:50:60');

  const bluezDev = linux.parseBluezDeviceInfo('AA:BB:CC:DD:EE:FF', `
    Device AA:BB:CC:DD:EE:FF WH-1000XM5
      Alias: WH-1000XM5
      Icon: audio-headphones
      Paired: yes
      Connected: yes
      UUID: Audio Sink (0000110b-0000-1000-8000-00805f9b34fb)
      Battery Percentage: 0x5a (90)
  `);
  assert.ok(bluezDev);
  assert.equal(bluezDev.category, 'headphones');
  assert.equal(bluezDev.audio, true);
  assert.equal(bluezDev.battery, 90);
  assert.equal(bluezDev.connected, true);

  assert.deepEqual(linux.parseAgentPrompt('[agent] Confirm passkey 482910 (yes/no):'), {
    kind: 'confirm-pin',
    pin: '482910',
  });
  assert.deepEqual(linux.parseAgentPrompt('[agent] Enter PIN code:'), { kind: 'provide-pin' });
  assert.deepEqual(linux.parseAgentPrompt('[agent] Authorize service 0000110b (yes/no):'), {
    kind: 'authorize-service',
  });

  // 4. macOS system_profiler parser with multi-cell AirPods batteries.
  const macParsed = macos.parseSystemProfilerBluetooth(JSON.stringify({
    SPBluetoothDataType: [{
      controller_properties: {
        controller_state: 'attrib_on',
        controller_address: 'A0-B1-C2-D3-E4-F5',
      },
      device_connected: [{
        'AirPods Pro': {
          device_address: '12-34-56-78-9A-BC',
          device_minorType: 'Headphones',
          device_batteryLevelLeft: '90%',
          device_batteryLevelRight: '85%',
          device_batteryLevelCase: '60%',
        },
      }],
      device_not_connected: [{
        'Magic Keyboard': {
          device_address: 'DE-AD-BE-EF-00-01',
          device_minorType: 'Keyboard',
        },
      }],
    }],
  }));
  assert.equal(macParsed.adapter.powered, true);
  assert.equal(macParsed.devices.length, 2);
  const macFirst = macParsed.devices[0];
  const macSecond = macParsed.devices[1];
  assert.ok(macFirst && macSecond);
  assert.equal(macFirst.address, '12:34:56:78:9a:bc');
  assert.equal(macFirst.battery, 85);
  assert.deepEqual(macFirst.batteryDetails, { left: 90, right: 85, case: 60 });
  assert.equal(macSecond.category, 'keyboard');
  assert.equal(macSecond.audio, false);

  // 5. BluetoothManager real-time subscription lifecycle & power/pair/connect/unpair flow.
  class MockBackend extends EventEmitter {
    started = false;
    stopped = 0;
    state: {
      adapter: { available: boolean; powered: boolean; canTogglePower: boolean; scanning: boolean };
      devices: Array<Record<string, unknown>>;
      pairingRequest: null;
    } = {
      adapter: { available: true, powered: false, canTogglePower: true, scanning: false },
      devices: [
        { id: 'aa:bb:cc:dd:ee:01', address: 'aa:bb:cc:dd:ee:01', name: 'Studio Buds', audio: true, paired: true, connected: true },
      ],
      pairingRequest: null,
    };
    async ensureStarted() { this.started = true; }
    async refresh() { return this.getSnapshot(); }
    getSnapshot() { return this.state; }
    async setPower(enabled: boolean) {
      this.state = {
        ...this.state,
        adapter: { ...this.state.adapter, powered: enabled, scanning: false },
      };
      this.emit('change');
      return { ok: true };
    }
    async startScan() {
      this.state = {
        ...this.state,
        adapter: { ...this.state.adapter, scanning: true },
        devices: [
          ...this.state.devices,
          { id: 'aa:bb:cc:dd:ee:02', address: 'aa:bb:cc:dd:ee:02', name: 'Desk Speaker', category: 'speaker', audio: true, paired: false, connected: false, rssi: -55 },
        ],
      };
      this.emit('change');
      return { ok: true };
    }
    async stopScan() {
      this.state = { ...this.state, adapter: { ...this.state.adapter, scanning: false } };
      this.emit('change');
      return { ok: true };
    }
    async pair(id: string) {
      this.state = {
        ...this.state,
        devices: this.state.devices.map(d => (d.id === id ? { ...d, paired: true, connected: true } : d)),
      };
      this.emit('change');
      return { ok: true };
    }
    async respondPairing() { return { ok: true }; }
    async connect(id: string) {
      this.state = {
        ...this.state,
        devices: this.state.devices.map(d => (d.id === id ? { ...d, connected: true } : d)),
      };
      this.emit('change');
      return { ok: true };
    }
    async disconnect(id: string) {
      this.state = {
        ...this.state,
        devices: this.state.devices.map(d => (d.id === id ? { ...d, connected: false } : d)),
      };
      this.emit('change');
      return { ok: true };
    }
    async unpair(id: string) {
      this.state = { ...this.state, devices: this.state.devices.filter(d => d.id !== id) };
      this.emit('change');
      return { ok: true };
    }
    stop() { this.stopped += 1; }
  }

  const backend = new MockBackend();
  const manager = new BluetoothManager({ platform: 'linux', backend });
  const events: Array<{ powered: boolean; count: number }> = [];
  const subscriber = new EventEmitter() as EventEmitter & {
    isDestroyed: () => boolean;
    send: (_channel: string, payload: { adapter: { powered: boolean }; devices: unknown[] }) => void;
  };
  subscriber.isDestroyed = () => false;
  subscriber.send = (_ch, payload) => {
    events.push({ powered: payload.adapter.powered, count: payload.devices.length });
  };

  const initial = await manager.subscribe(subscriber);
  assert.equal(backend.started, true);
  assert.equal(initial.devices[0].connected, false, 'connected flag must clamp false while adapter is off');

  await manager.setPower(true);
  assert.equal(manager.getSnapshot().devices[0].connected, true);

  await manager.startScan();
  assert.equal(manager.getSnapshot().adapter.scanning, true);
  assert.equal(manager.getSnapshot().devices.length, 2);

  await manager.pair('aa:bb:cc:dd:ee:02');
  assert.equal(manager.getSnapshot().devices.find(d => d.id === 'aa:bb:cc:dd:ee:02')?.paired, true);

  await manager.disconnect('aa:bb:cc:dd:ee:01');
  assert.equal(manager.getSnapshot().devices.find(d => d.id === 'aa:bb:cc:dd:ee:01')?.connected, false);

  await manager.unpair('aa:bb:cc:dd:ee:02');
  assert.equal(manager.getSnapshot().devices.length, 1);

  manager.unsubscribe(subscriber);
  assert.equal(backend.stopped, 1, 'backend must stop cleanly once all subscribers leave');
  assert.ok(events.length >= 5, 'subscriber must receive real-time push snapshots');

  // 6. Linux audio utility process recovery.
  const mockApp = new EventEmitter() as EventEmitter & {
    getAppMetrics: () => Array<{ pid: number; type: string; serviceName: string }>;
  };
  mockApp.getAppMetrics = () => [{ pid: 901, type: 'Utility', serviceName: 'audio.mojom.AudioService' }];
  const killed: Array<[number, string]> = [];
  const restartPromise = Promise.all([
    audioService.restartAudioService({
      app: mockApp,
      platform: 'linux',
      kill: (pid, sig) => { killed.push([pid, String(sig ?? '')]); return true; },
    }),
    audioService.restartAudioService({
      app: mockApp,
      platform: 'linux',
      kill: (pid, sig) => { killed.push([pid, String(sig ?? '')]); return true; },
    }),
  ]);
  mockApp.emit('child-process-gone', {}, { type: 'Utility', serviceName: 'audio.mojom.AudioService' });
  const restartResults = await restartPromise;
  assert.deepEqual(restartResults, [true, true]);
  assert.deepEqual(killed, [[901, 'SIGTERM']], 'concurrent restart calls must coalesce');
  assert.equal(await audioService.restartAudioService({ app: mockApp, platform: 'win32' }), false);

  // 7. Renderer Bluetooth UI helpers & audio endpoint matching.
  const outputs = [
    { value: 'hfp-out', label: 'Headset Earphone (Airdopes 181 Hands-Free)' },
    { value: 'a2dp-out', label: 'Headphones (Airdopes 181 Stereo)' },
  ];
  assert.equal(matchingAudioEndpoint('Airdopes 181', outputs, 'audiooutput')?.value, 'a2dp-out');
  assert.equal(matchingAudioEndpoint('Airdopes 181', outputs, 'audioinput')?.value, 'hfp-out');

  assert.equal(formatBatteryLabel({ connected: true, battery: 72 }), '72%');
  assert.equal(
    formatBatteryLabel({ connected: true, batteryDetails: { left: 95, right: 88, case: 40 } }),
    'L 95% · R 88% · Case 40%',
  );
  assert.equal(formatBatteryLabel({ connected: false, battery: 72 }), null);
  assert.equal(formatSignalLabel(-50), 'Strong signal');
  assert.equal(formatSignalLabel(-70), 'Good signal');
  assert.equal(formatSignalLabel(-88), 'Weak signal');
  assert.equal(formatPairingPin('123456'), '123 456');
  assert.equal(deviceCategoryLabel('earbuds'), 'Earbuds');
  assert.equal(
    formatDeviceSubtitle(
      { id: '1', name: 'Buds', audio: true, paired: true, connected: true },
      { hasAudioEndpoint: true, adapterPowered: true },
    ),
    'Connected · Ready for audio',
  );

  const sampleDevices: BluetoothDevice[] = [
    { id: '1', name: 'Buds', audio: true, paired: true, connected: true },
    { id: '2', name: 'Phone', category: 'phone', audio: false, paired: true, connected: false },
    { id: '3', name: 'Soundbar', category: 'speaker', audio: true, paired: false, connected: false },
  ];
  const audioOnly = partitionBluetoothDevices(sampleDevices, false);
  assert.equal(audioOnly.myDevices.length, 1);
  assert.equal(audioOnly.nearbyDevices.length, 1);
  assert.equal(audioOnly.hiddenNonAudioCount, 1);

  const allShown = partitionBluetoothDevices(sampleDevices, true);
  assert.equal(allShown.myDevices.length, 2);
  assert.equal(allShown.nearbyDevices.length, 1);

  // 8. Static markup render check for VoiceAudioSettings.
  const StubSelect = ({ value }: { value: string }) => React.createElement('span', null, value);
  const markup = renderToStaticMarkup(
    React.createElement(VoiceAudioSettings, {
      microphoneId: 'default',
      outputId: 'default',
      onMicrophoneChange: () => {},
      onOutputChange: () => {},
      Select: StubSelect,
    }),
  );
  assert.ok(markup.includes('Audio devices'));
  assert.ok(markup.includes('Bluetooth'));
  assert.ok(!markup.includes('Pair new devices in system Bluetooth settings'));

  console.log('Voice Bluetooth settings integration checks passed.');
}

void main();
