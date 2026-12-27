import { setTimeout as delay } from 'node:timers/promises';
import type { DeviceCommand } from './commands';
import type { MobileDevice } from './contracts';
import { hubRequest, hubSocket, type Hub } from './hub';
import { vendor } from './video';

// serve-emu JSON and serve-sim HID wire formats, adapted from T3 Code (MIT).
const androidKeys = { enter: 66, backspace: 67, tab: 61, left: 21, right: 22, up: 19, down: 20 };
const iosKeys = { enter: 40, backspace: 42, tab: 43, left: 80, right: 79, up: 82, down: 81 };
const lower = 'abcdefghijklmnopqrstuvwxyz1234567890\n\b\t -=[]\\\0;\'\x60,./';
const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ!@#$%^&*()\n\b\t _+{}\0|:"~<>?';

// Exported for protocol tests: ensures US '#' uses Shift+3 and '~' uses Shift+grave.
export function iosStroke(c: string) {
  const index = lower.indexOf(c);
  const shift = index < 0;
  const slot = shift ? upper.indexOf(c) : index;
  if (slot < 0 || c === '\0') throw new Error('The iOS Simulator keyboard accepts US keyboard characters only.');
  // HID skips Escape (0x29) between Return and Backspace.
  return { shift, usage: slot + (slot > 36 ? 5 : 4) };
}

type IosScreen = { width: number; height: number; orientation: string };
export function iosTouchPoint(x: number, y: number, screen?: IosScreen) {
  // serve-sim sends raw portrait framebuffers even when iOS reports landscape.
  if (!screen || screen.width > screen.height) return { x, y };
  switch (screen.orientation) {
    case 'landscape_left': return { x: y, y: 1 - x };
    case 'landscape_right': return { x: 1 - y, y: x };
    case 'portrait_upside_down': return { x: 1 - x, y: 1 - y };
    default: return { x, y };
  }
}

export function textPackets(text: string) {
  const result: string[] = [];
  let chunk = '';
  let size = 0;
  for (const character of text) {
    const length = Buffer.byteLength(character);
    if (size + length > 300) { result.push(chunk); size = 0; chunk = ''; }
    chunk += character;
    size += length;
  }
  if (chunk) result.push(chunk);
  return result;
}

export class DeviceInput {
  private socket?: WebSocket;
  private unavailable = false;
  private screen?: IosScreen;
  private expiration?: NodeJS.Timeout;

  close() {
    clearTimeout(this.expiration);
    this.socket?.close();
    this.socket = undefined;
    this.screen = undefined;
  }

  private async connect(hub: Hub, device: MobileDevice, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.socket?.readyState === 1) return this.socket;
    const ios = device.platform === 'ios';
    const id = encodeURIComponent(device.id);
    if (ios) {
      const prime = await hubRequest(hub, vendor(device) + '/helper/' + id + '/stream.mjpeg', { signal, timeout: 2000 }).catch(() => undefined);
      await prime?.body?.cancel();
      signal.throwIfAborted();
    }
    const socket = hubSocket(hub, vendor(device) + (ios ? '/helper/ws?device=' + id : '/ws?video=0&device=' + id));
    this.unavailable = false;
    this.screen = undefined;
    this.socket = socket;
    return new Promise<WebSocket>((resolve, reject) => {
      const failed = () => {
        cleanup();
        socket.close();
        reject(new Error('Device input unavailable. Unlock the device and reconnect.'));
      };
      const timeout = setTimeout(failed, 14_000);
      const cleanup = () => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', failed);
      };
      const ready = () => { cleanup(); resolve(socket); };
      signal.addEventListener('abort', failed, { once: true });
      socket.onclose = () => {
        if (this.socket === socket) this.socket = undefined;
        cleanup();
        reject(new Error('The device disconnected before accepting input.'));
      };
      if (!ios) socket.onopen = ready;
      else socket.onmessage = event => {
        const data = new Uint8Array(event.data);
        if (data[0] === 0x83) ready();
        if (data[0] === 0x82 && this.socket === socket) {
          try {
            const config = JSON.parse(new TextDecoder().decode(data.subarray(1)));
            this.unavailable = config.inputUnavailable === true;
            if (typeof config.width === 'number' && typeof config.height === 'number' && typeof config.orientation === 'string') {
              this.screen = { width: config.width, height: config.height, orientation: config.orientation };
            }
          } catch {}
        }
      };
    });
  }

  async send(hub: Hub, device: MobileDevice, command: DeviceCommand, signal: AbortSignal) {
    const socket = await this.connect(hub, device, signal);
    clearTimeout(this.expiration);
    this.expiration = setTimeout(() => this.close(), 60_000);
    this.expiration.unref();
    if (this.unavailable) throw new Error('Input unavailable for this simulator.');
    const ios = device.platform === 'ios';
    const send = (value: object, tag?: number) => {
      if (socket.readyState !== 1) throw new Error('Device disconnected. Check the screen before retrying.');
      const json = JSON.stringify(value);
      socket.send(tag ? Buffer.concat([Buffer.from([tag]), Buffer.from(json)]) : json);
    };
    const stroke = (usage: number) => {
      send({ type: 'down', usage }, 6);
      send({ type: 'up', usage }, 6);
    };
    const touch = (phase: 'down' | 'move' | 'up', x: number, y: number) => {
      if (ios) send({ type: { down: 'begin', move: 'move', up: 'end' }[phase], ...iosTouchPoint(x, y, this.screen) }, 3);
      else send({ type: 'touch', action: phase, x, y });
    };
    signal.throwIfAborted();
    switch (command.action) {
      case 'button': {
        const key = command.button;
        if (key === 'home' || key === 'recents' || key === 'back' || key === 'power') {
          if (ios && key === 'back') throw new Error('Use the back control in the iOS app.');
          if (ios) send({ button: key === 'recents' ? 'app_switcher' : key === 'power' ? 'lock' : key }, 4);
          else send({ type: key });
        } else if (ios) stroke(iosKeys[key]);
        else send({ type: 'key', keycode: androidKeys[key] });
        return;
      }
      case 'rotate': return send({ orientation: command.orientation }, 7);
      case 'type':
        if (ios) {
          const keys = Array.from(command.text.replaceAll('\r\n', '\n'), iosStroke);
          for (const { shift, usage } of keys) {
            signal.throwIfAborted();
            if (shift) send({ type: 'down', usage: 225 }, 6);
            stroke(usage);
            if (shift) send({ type: 'up', usage: 225 }, 6);
            await delay(12, undefined, { signal });
          }
        } else {
          for (const text of textPackets(command.text)) send({ type: 'text', text });
        }
        return;
      case 'tap':
      case 'swipe': {
        let { x, y } = command;
        touch('down', x, y);
        try {
          if (command.action === 'tap') await delay(45, undefined, { signal });
          else {
            const steps = Math.ceil(command.duration / 17);
            for (let i = 1; i <= steps; i++) {
              await delay(command.duration / steps, undefined, { signal });
              x = command.x + (command.endX - command.x) * i / steps;
              y = command.y + (command.endY - command.y) * i / steps;
              touch('move', x, y);
            }
          }
        } finally {
          if (socket.readyState === 1) touch('up', x, y);
        }
      }
    }
  }
}
