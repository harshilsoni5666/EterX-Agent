import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import type { MobileDevice, DeviceSession, DeviceStatus } from '../src/lib/devices/contracts';
import { deviceCommand, deviceToolSchema } from '../src/lib/devices/commands';
import { androidPacket, DeviceFrames, framePacket } from '../src/lib/devices/frames';
import { elements } from '../src/lib/devices/accessibility';
import { iosStroke, iosTouchPoint, textPackets } from '../src/lib/devices/input';
import { parseAndroidDevices } from '../src/lib/devices/local';
import { deviceNotice } from '../src/lib/devices/notices';
import { devices as service } from '../src/lib/devices/service';
import { screenshot, video } from '../src/lib/devices/video';
import { inspect } from '../src/lib/devices/accessibility';
import { splitComputerToolResult } from '../src/lib/agent/computer/tool-vision';

const android: MobileDevice = { id: 'Pixel_9', platform: 'android', physical: false, booted: false, name: 'Pixel 9', version: 'Android 16' };
const phone: MobileDevice = { ...android, id: '192.168.2.3:41001', booted: true, physical: true };
const serial = 'emulator-5554';
const ios: MobileDevice = { ...android, platform: 'ios', id: '00000000-1234-4567-89AB-012345678901' };
const status: DeviceStatus = { version: 'test', devices: [android, phone, ios], warnings: [], installed: true, android: true, ios: true, ffmpeg: true, emulator: true };
const raw = new Uint8Array([0x53, 0x45, 0x4d, 0x55, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7, 0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1e, 0, 0, 1, 0x65]);
const tree = { nodes: [
  { bounds: { left: 0, top: 0, right: 100, bottom: 200 } },
  { bounds: { left: 10, top: 100, right: 40, bottom: 120 }, text: 'Save', className: 'android.widget.Button' },
] };

function validateProtocol() {
  const packet = androidPacket(raw);
  assert.equal(packet.key, true);
  assert.equal(packet.timestamp, 7);
  assert.equal(packet.codec, 'avc1.42e01e');
  const frames = new DeviceFrames();
  const parts: number[] = [];
  const receive = (tag: number, payload: Uint8Array) => { parts.push(tag); assert.deepEqual(payload, raw); };
  for (const byte of framePacket(1, raw.buffer)) frames.push(Uint8Array.of(byte), receive);
  frames.push(new Uint8Array([...framePacket(2, raw.buffer), ...framePacket(3, raw.buffer)]), receive);
  assert.deepEqual(parts, [1, 2, 3]);
  assert.throws(() => frames.push(Uint8Array.of(255, 255, 255, 255), receive));
  for (const address of ['127.0.0.1:1234', '8.8.8.8:80', '10.0.0.1:0', '10.0.0.1:65536', '10.1.1.1:20;echo', '10.02.1.3:99']) {
    assert.ok(!deviceCommand.safeParse({ action: 'connect', address }).success);
  }
  assert.ok(deviceCommand.safeParse({ action: 'pair', address: phone.id, code: '012345' }).success);
  for (const action of ['pair', 'share', 'shutdown', 'disconnect', 'stream', 'shell']) assert.ok(!deviceToolSchema.safeParse({ action }).success);
  assert.ok(!deviceCommand.safeParse({ action: 'tap', sessionId: 'id', x: 2, y: 1 }).success);
  assert.ok(!deviceCommand.safeParse({ action: 'open_url', sessionId: 'id', url: "app://x';pwd" }).success);
  const devices = parseAndroidDevices('List of devices attached\nAB01 unauthorized\n192.168.2.3:41001 device model:Pixel_9 transport_id:4\nemulator-5554 device\n');
  assert.match(devices[0].unavailable!, /allow USB/);
  assert.equal(devices[1].name, 'Pixel 9');
  assert.equal(devices[2].physical, false);
  const longText = '🤖α文'.repeat(200);
  const packets = textPackets(longText);
  assert.ok(packets.length > 1 && packets.every(chunk => Buffer.byteLength(chunk) <= 300));
  assert.equal(packets.join(''), longText);
  assert.deepEqual(iosStroke('#'), { shift: true, usage: 0x20 });
  assert.deepEqual(iosStroke('~'), { shift: true, usage: 0x35 });
  assert.deepEqual(iosStroke('a'), { shift: false, usage: 0x04 });
  assert.deepEqual(iosTouchPoint(0.2, 0.3, { width: 390, height: 844, orientation: 'landscape_left' }), { x: 0.3, y: 0.8 });
  assert.deepEqual(iosTouchPoint(0.2, 0.3, { width: 390, height: 844, orientation: 'landscape_right' }), { x: 0.7, y: 0.2 });
  assert.deepEqual(iosTouchPoint(0.2, 0.3, { width: 844, height: 390, orientation: 'landscape_left' }), { x: 0.2, y: 0.3 });
  assert.deepEqual(elements(tree, false), [{ label: 'Save', role: 'Button', x: .1, y: .5, width: .3, height: .1 }]);
  assert.equal(elements([{ frame: { x: 0, y: 0, width: 100, height: 100 }, children: [
    { AXLabel: 'Next', frame: { x: 5, y: 0, width: 50, height: 20 } },
  ] }], true)[0].label, 'Next');
}

async function main() {
  validateProtocol();
  const root = await mkdtemp(path.join(os.tmpdir(), 'eterx-device-test-'));
  process.env.ETERX_DATA_DIR = root;
  process.env.ETERX_WORKSPACE_ROOT = path.join(root, 'workspace');
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-hub');
    if (req.url?.includes('/api/accessibility')) res.end(JSON.stringify(tree));
    else if (req.url?.includes('/api/screenshot')) {
      const png = Buffer.alloc(24);
      png.writeUInt32BE(0x89504e47, 0); png.writeUInt32BE(0x0d0a1a0a, 4); png.writeUInt32BE(0x49484452, 12);
      png.writeUInt32BE(100, 16); png.writeUInt32BE(200, 20);
      res.end(png);
    } else if (req.url?.endsWith('/stream.mjpeg')) res.end('ok');
    else if (req.url?.endsWith('/stream.avcc')) res.end(framePacket(1, raw.buffer));
    else { res.statusCode = 404; res.end(); }
  });
  const SocketServer = require('ws').WebSocketServer;
  const sockets = new SocketServer({ server });
  const inputs: any[] = [];
  const iosInputs: any[] = [];
  sockets.on('connection', (socket: any, req: any) => {
    assert.equal(req.headers.authorization, 'Bearer test-hub');
    if (req.url.includes('frame-meta=1')) socket.send(raw);
    if (req.url.includes('serve-sim')) socket.send(Buffer.from([0x83]));
    socket.on('message', (bytes: Buffer, binary: boolean) => {
      if (binary) iosInputs.push({ tag: bytes[0], ...JSON.parse(bytes.subarray(1).toString()) });
      else inputs.push(JSON.parse(bytes.toString()));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const hub = { origin: 'http://127.0.0.1:' + address.port, token: 'test-hub' };
  const host = {
    getHub: async () => hub, discover: async () => status, setupHub: async () => {}, wireless: async () => {},
    lifecycle: async (_hub: typeof hub, device: MobileDevice) => device.platform === 'ios' ? device.id : serial,
    deviceSetting: async () => '', inspect, video, screenshot,
  };
  // The API and tool resolve this singleton from separate bundles.
  Object.assign(service, { host });
  const chatId = 'device-integration';
  try {
    const api = await import('../src/app/api/device/session/route');
    const post = (body: object, cookie = 'owner', extras: Record<string, string> = {}) => api.POST(new NextRequest('http://localhost:3000/api/device/session', {
      method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000',
        'x-eterx-device': '1', cookie: 'eterx_agent_session=' + cookie, ...extras },
      body: JSON.stringify({ chatId, ...body }),
    }));
    assert.equal((await post({ action: 'list' }, 'owner', { origin: 'https://example.com' })).status, 403);
    assert.equal((await post({ action: 'list' }, 'owner', { host: 'evil.test' })).status, 403);
    assert.equal((await post({ action: 'list' }, 'owner', { 'x-eterx-device': '' })).status, 403);
    assert.equal((await post({ action: 'list' })).status, 200);
    assert.equal((await post({ action: 'list' }, 'other')).status, 403);
    assert.equal((await post({ action: 'shell' })).status, 400);
    const openedPhone = await (await post({ action: 'open', deviceId: phone.id })).json();
    assert.ok(openedPhone.session, openedPhone.error);
    const session: DeviceSession = openedPhone.session;
    assert.equal(session.agentAccess, false);
    await assert.rejects(service.execute(chatId, { action: 'screenshot', sessionId: session.id }, true), /access is off/);
    await assert.rejects(service.execute('other', { action: 'open', deviceId: phone.id }, false), /another chat/);
    const grant = { action: 'share', sessionId: session.id, enabled: true } as const;
    assert.equal((await post(grant)).status, 200);
    const { runWithToolApprovals } = await import('../src/lib/agent/tool-approval-runtime');
    const { enforceToolCapability, DEFAULT_MAIN_AGENT_ALLOWED_CAPABILITIES } = await import('../src/lib/agent/tools/security/tool_policy');
    const { deviceTool } = await import('../src/lib/agent/tools/core/device');
    const context = { allowedCapabilities: DEFAULT_MAIN_AGENT_ALLOWED_CAPABILITIES, agentProfile: 'eterx-code-heavy' };
    const call = (args: object) => runWithToolApprovals({ chatId, sessionId: 'owner', mode: 'full' }, () => deviceTool.execute(args, context));
    assert.equal((await deviceTool.execute({ action: 'list' }, context)).success, false);
    const shot = await call({ action: 'screenshot', sessionId: session.id });
    assert.equal(shot.width, 100);
    assert.equal(shot.height, 200);
    assert.ok(!JSON.stringify(shot).includes('image/png'));
    const split = splitComputerToolResult('device', { ...shot });
    assert.equal(split.image?.mimeType, 'image/png');
    assert.equal(split.output.vision, undefined);
    const ax = await call({ action: 'inspect', sessionId: session.id });
    assert.equal(ax.elements[0].label, 'Save');
    assert.equal((await call({ action: 'close', sessionId: session.id })).success, false);
    const touch = { action: 'tap', sessionId: session.id, x: .2, y: .55 } as const;
    assert.equal((await call(touch)).actionStatus, 'sent');
    await call({ action: 'button', sessionId: session.id, button: 'home' });
    const stream = await post({ action: 'stream', sessionId: session.id });
    const reader = stream.body!.getReader();
    const first = await reader.read();
    assert.deepEqual(first.value, framePacket(5, raw.buffer));
    assert.deepEqual(inputs.slice(0, 3).map(item => item.action || item.type), ['down', 'up', 'home']);
    const queued = service.execute(chatId, touch, true);
    await service.execute(chatId, { ...grant, enabled: false }, false);
    await assert.rejects(queued);
    assert.equal((await call(touch)).success, false);
    service.release(chatId);
    await assert.rejects(reader.read());
    const opened = await call({ action: 'open', deviceId: android.id });
    assert.equal(opened.session.device.id, serial);
    assert.equal(deviceNotice(chatId)?.view, 'screen');
    assert.equal((await call(touch)).success, false);
    assert.equal((await call({ action: 'close', sessionId: opened.session.id })).success, true);
    const iosOpen = await call({ action: 'open', deviceId: ios.id });
    assert.equal(iosOpen.session.device.id, ios.id);
    const iosSession = iosOpen.session.id;
    await call({ ...touch, sessionId: iosSession });
    const appleStream = await post({ action: 'stream', sessionId: iosSession });
    assert.deepEqual(new Uint8Array(await appleStream.arrayBuffer()), framePacket(1, raw.buffer));
    assert.deepEqual(iosInputs.map(item => [item.tag, item.type]), [[3, 'begin'], [3, 'end']]);
    service.release(chatId);

    const settings = await import('../src/app/api/settings/agents/route');
    const { globalToolRegistry } = await import('../src/lib/agent/tools/registry');
    assert.equal(globalToolRegistry.getFunctionDeclaration('device')?.parameters.properties.action.type, 'string');
    const request = (body?: object, query = '') => new NextRequest('http://localhost:3000/api/settings/agents' + query, {
      method: body ? 'PUT' : 'GET', body: body ? JSON.stringify(body) : undefined,
      headers: { 'content-type': 'application/json' },
    });
    const catalog = await (await settings.GET(request())).json();
    assert.equal(catalog.tools.filter((entry: any) => entry.name === 'device' && entry.label === 'Device').length, 1);
    const allowed = (agentProfile: string) => enforceToolCapability('device', {}, { ...context, agentProfile }).allowed;
    for (const agent of ['general', 'coding-heavy', 'coding-lite', 'chat']) {
      assert.equal(catalog.defaults[agent].includes('device'), ['general', 'coding-heavy'].includes(agent));
    }
    for (const agent of ['general', 'coding-heavy', 'coding-lite']) {
      const initial = agent !== 'coding-lite';
      assert.equal(allowed(agent), initial);
      assert.equal((await settings.PUT(request({ agent, tool: 'device', enabled: !initial }))).status, 200);
      assert.equal(allowed(agent), !initial);
      assert.equal((await settings.PUT(request({ agent, reset: true }))).status, 200);
      assert.equal(allowed(agent), initial);
    }
    assert.equal((await settings.PUT(request({ agent: 'chat', tool: 'device', enabled: true }))).status, 400);
    assert.equal(enforceToolCapability('device', {}, { ...context, planMode: true }).allowed, false);
    assert.equal(enforceToolCapability('device', {}, { ...context, isSubAgent: true }).allowed, false);
    const builder = await import('../src/lib/agent/builder-agent');
    const customId = 'mobile-tester';
    const profile = await builder.readAgentBuilderProfile(customId);
    await builder.writeAgentBuilderProfile({ ...profile, status: 'ready', name: 'Tester', mission: 'Preserve this.' });
    for (const enabled of [true, false]) {
      const change = await settings.PUT(request({ agent: 'custom', customId, tool: 'device', enabled }));
      assert.equal(change.status, 200);
      const saved = await builder.readAgentBuilderProfile(customId);
      assert.equal(saved.status, 'ready');
      assert.equal(saved.mission, 'Preserve this.');
      assert.equal(builder.getCustomAgentAllowedToolNames(saved).has('device'), enabled);
      assert.equal(enforceToolCapability('device', {}, { ...context, agentRuntime: 'custom_agent', _customAgentProfile: saved }).allowed, enabled);
      const refreshed = await (await settings.GET(request(undefined, '?custom=' + customId))).json();
      assert.equal(refreshed.defaults.custom.includes('device'), enabled);
    }
  } finally {
    service.release(chatId);
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}

void main().then(() => { console.log('Device session, transport, API, agent and permission checks passed.'); process.exit(0); },
  error => { console.error(error); process.exit(1); });
