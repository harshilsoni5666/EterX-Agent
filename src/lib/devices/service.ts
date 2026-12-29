import { randomUUID } from 'node:crypto';
import { inspect } from './accessibility';
import type { DeviceCommand } from './commands';
import type { DeviceSession, MobileDevice } from './contracts';
import { getHub, keepHubAlive, setupHub, stopHub } from './hub';
import { deviceRuntime } from './desktop-runtime';
import { DeviceInput } from './input';
import { deviceSetting, discover, lifecycle, wireless } from './local';
import { clearDeviceNotice, revealDevice } from './notices';
import { screenshot, video } from './video';

const localHost = { inspect, getHub, setupHub, deviceSetting, discover, lifecycle, wireless, screenshot, video };
type Active = {
  session: DeviceSession;
  input: DeviceInput;
  lifetime: AbortController;
  agent: AbortController;
  idle?: NodeJS.Timeout;
  tail: Promise<void>;
  viewers: number;
};

export class DeviceService {
  private readonly sessions = new Map<string, Active>();
  private readonly opening = new Map<string, AbortController>();
  private readonly starting = new Set<string>();

  constructor(private host = localHost) {}

  private touch(active: Active) {
    clearTimeout(active.idle);
    if (active.viewers) return;
    active.idle = setTimeout(() => {
      for (const [chat, current] of this.sessions) if (current === active) this.release(chat);
    }, 15 * 60_000);
    active.idle.unref();
  }

  private occupied(chat: string, id: string) {
    for (const [owner, active] of this.sessions) {
      if (owner !== chat && active.session.device.id === id) return true;
    }
    return false;
  }

  release(chat: string) {
    clearDeviceNotice(chat);
    this.opening.get(chat)?.abort();
    const current = this.sessions.get(chat);
    if (!current) return;
    this.sessions.delete(chat);
    clearTimeout(current.idle);
    current.lifetime.abort();
    current.input.close();
  }

  async releaseAll() {
    for (const controller of this.opening.values()) controller.abort();
    for (const chat of this.sessions.keys()) this.release(chat);
    // The helper is ours, but the emulator or phone belongs to the user.
    if (this.host === localHost) await stopHub();
  }

  transfer(from: string, to: string) {
    const current = this.sessions.get(from);
    this.opening.get(from)?.abort();
    if (!current) return;
    if (this.sessions.has(to)) return this.release(from);
    this.sessions.delete(from);
    this.sessions.set(to, current);
    this.touch(current);
  }

  private async open(chat: string, id: string, agent: boolean, signal?: AbortSignal) {
    const current = this.sessions.get(chat);
    if (current) {
      if (current.session.device.id !== id) throw new Error('Another device is open in this chat. Close it before switching.');
      if (agent && !current.session.agentAccess) throw new Error('Ask the user to enable agent access in the Device tab.');
      if (agent) revealDevice(chat, 'screen');
      this.touch(current);
      return current.session;
    }
    if (this.opening.has(chat) || this.starting.has(id)) throw new Error('A device is already starting.');
    const controller = new AbortController();
    const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    this.opening.set(chat, controller);
    this.starting.add(id);
    try {
      const status = await this.host.discover();
      lifetime.throwIfAborted();
      if (!status.installed) throw new Error('Run setup to install Expo Device Hub first.');
      const found = status.devices.find(item => item.id === id);
      if (!found || found.unavailable) throw new Error(found?.unavailable || 'Device not found. Refresh the device list.');
      if (this.occupied(chat, id)) throw new Error('Device is open in another chat.');
      if (agent && found.physical) {
        revealDevice(chat, 'picker');
        throw new Error('Open this phone in the Device tab and enable agent access there first.');
      }
      if (found.platform === 'android' && !found.physical && !status.ffmpeg) {
        throw new Error('Android emulator video needs FFmpeg with libx264. Install it on PATH or set SERVE_EMU_FFMPEG and restart EterX.');
      }
      const hub = await this.host.getHub();
      lifetime.throwIfAborted();
      const serial = found.booted && found.platform === 'android' ? id : await this.host.lifecycle(hub, found, 'start', lifetime);
      lifetime.throwIfAborted();
      if (this.occupied(chat, serial) || this.sessions.has(chat)) throw new Error('Device session changed during startup. Refresh devices.');
      const device: MobileDevice = { ...found, booted: true, id: serial };
      const session: DeviceSession = { id: randomUUID(), device, agentAccess: !device.physical, openedBy: agent ? 'agent' : 'user' };
      const active: Active = {
        session, input: new DeviceInput(), lifetime: new AbortController(), agent: new AbortController(),
        tail: Promise.resolve(), viewers: 0,
      };
      this.sessions.set(chat, active);
      this.touch(active);
      if (agent) revealDevice(chat, 'screen');
      return session;
    } finally {
      this.opening.delete(chat);
      this.starting.delete(id);
    }
  }

  async execute(chat: string, command: DeviceCommand, agent: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const active = this.sessions.get(chat);
    const action = command.action;
    if (action === 'status') {
      // A hidden desktop viewer can keep its existing session open without
      // capturing video. A stale viewer cannot pin a replacement session.
      if (!agent && active && active.session.id === command.sessionId) {
        this.touch(active);
        keepHubAlive();
      }
      return { session: active?.session ?? null };
    }
    if (action === 'wireless') {
      revealDevice(chat, 'wireless');
      return { message: 'Wireless debugging is open. Enter the one-time code only in the Device tab.' };
    }
    if (action === 'setup' || action === 'list') {
      if (action === 'setup') {
        await this.host.setupHub();
        if (agent) revealDevice(chat, 'picker');
      }
      const status = await this.host.discover();
      return { ...status, session: this.sessions.get(chat)?.session };
    }
    if (action === 'pair' || action === 'connect' || action === 'disconnect') {
      if (agent && action !== 'connect') throw new Error('Pair and disconnect from the Device tab.');
      if (action === 'disconnect' && (this.occupied(chat, command.deviceId) || active?.session.device.id === command.deviceId)) {
        throw new Error('Close the device before disconnecting.');
      }
      await this.host.wireless(command, signal);
      if (agent) revealDevice(chat, 'picker');
      return { message: action === 'pair' ? 'Paired. Use the connection port next.' : action === 'connect' ? 'Connected. Refresh devices.' : 'Disconnected.' };
    }
    if (action === 'open') return { session: await this.open(chat, command.deviceId, agent, signal) };
    if (!active || active.session.id !== command.sessionId) throw new Error('Device session ended or changed. List devices again.');
    const { session } = active;
    if (agent && !session.agentAccess) throw new Error('Agent access is off for this device.');
    this.touch(active);
    if (action === 'share') {
      if (agent) throw new Error('Only the user may grant access.');
      active.agent.abort();
      active.agent = new AbortController();
      session.agentAccess = command.enabled;
      return { session };
    }
    if (action === 'close') {
      if (agent && session.openedBy !== 'agent') throw new Error('Leave the user’s device tab open.');
      this.release(chat);
      if (agent) revealDevice(chat, 'picker');
      return { closed: true };
    }
    const signals = [active.lifetime.signal];
    if (signal) signals.push(signal);
    if (agent) signals.push(active.agent.signal);
    const lifetime = AbortSignal.any(signals);
    const device = session.device;

    if (action === 'stream') {
      const hub = await this.host.getHub();
      lifetime.throwIfAborted();
      active.viewers++;
      this.touch(active);
      const finish = () => {
        active.viewers--;
        if (!active.lifetime.signal.aborted) this.touch(active);
      };
      try {
        const stream = await this.host.video(hub, device, lifetime);
        const reader = stream.getReader();
        let ended = false;
        const end = () => { if (!ended) { ended = true; finish(); } };
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const packet = await reader.read();
              if (packet.done) { end(); controller.close(); }
              else controller.enqueue(packet.value);
            } catch (error) { end(); controller.error(error); }
          },
          cancel() { end(); return reader.cancel(); },
        });
      } catch (error) { finish(); throw error; }
    }
    // Serialize observations and gestures. A revoked grant also cancels queued actions.
    const pending = active.tail.then(async () => {
      lifetime.throwIfAborted();
      const hub = await this.host.getHub();
      lifetime.throwIfAborted();
      if (action === 'inspect') return { elements: await this.host.inspect(hub, device, lifetime) };
      if (action === 'screenshot') return this.host.screenshot(hub, device, lifetime);
      if (action === 'shutdown') {
        if (device.physical || agent) throw new Error('Only a user can stop a virtual device.');
        await this.host.lifecycle(hub, device, 'shutdown', lifetime);
        if (this.sessions.get(chat) === active) this.release(chat);
        return { closed: true };
      }
      if (['tap', 'swipe', 'type', 'button'].includes(action) || (action === 'rotate' && device.platform === 'ios')) {
        await active.input.send(hub, device, command, lifetime);
      } else {
        await this.host.deviceSetting(device, command, lifetime);
      }
      return { actionStatus: 'sent' };
    });
    active.tail = pending.then(() => {}, () => {});
    return pending;
  }
}

export const devices = deviceRuntime.__eterxDeviceService ??= new DeviceService();
