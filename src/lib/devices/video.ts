import type { MobileDevice } from './contracts';
import { framePacket, frameTags, MAX_FRAME } from './frames';
import { hubRequest, hubSocket, keepHubAlive, type Hub } from './hub';

export function vendor(device: MobileDevice) {
  return device.platform === 'ios' ? '/vendor/serve-sim' : '/vendor/serve-emu';
}

export async function screenshot(hub: Hub, device: MobileDevice, signal: AbortSignal) {
  const response = await hubRequest(hub, vendor(device) + '/api/screenshot?device=' + encodeURIComponent(device.id), { body: {}, signal });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const view = bytes.length >= 24 ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
  if (!view || bytes.length > 20 * 1024 * 1024
    || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a || view.getUint32(12) !== 0x49484452
    || view.getUint32(16) === 0 || view.getUint32(20) === 0) {
    throw new Error('Device Hub did not return a PNG screenshot.');
  }
  return bytes;
}

export async function video(hub: Hub, device: MobileDevice, signal: AbortSignal) {
  const id = encodeURIComponent(device.id);
  const stop = new AbortController();
  const lifetime = AbortSignal.any([signal, stop.signal]);
  lifetime.throwIfAborted();
  const heart = setInterval(keepHubAlive, 30_000);
  lifetime.addEventListener('abort', () => clearInterval(heart), { once: true });
  const done = () => stop.abort();
  if (device.platform === 'ios') {
    try {
      const response = await hubRequest(hub, vendor(device) + '/helper/' + id + '/stream.avcc', { timeout: 0, signal: lifetime });
      if (!response.body) throw new Error('No simulator video stream.');
      const reader = response.body.getReader();
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const packet = await reader.read();
            if (packet.done) { controller.close(); done(); }
            else controller.enqueue(packet.value);
          } catch (error) { controller.error(error); done(); }
        },
        cancel: done,
      });
    } catch (error) { done(); throw error; }
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      let socket: ReturnType<typeof hubSocket>;
      try { socket = hubSocket(hub, vendor(device) + '/ws?device=' + id + '&frame-meta=1'); }
      catch (error) { done(); throw error; }
      const reset = () => socket.send(JSON.stringify({ type: 'reset-video' }));
      const close = () => { if (!lifetime.aborted) { controller.close(); done(); } };
      lifetime.addEventListener('abort', () => {
        socket.close();
        if (signal.aborted) controller.error(new Error('Session closed.'));
      }, { once: true });
      socket.onclose = close;
      socket.onopen = reset;
      socket.onmessage = event => {
        if (lifetime.aborted) return;
        // Never build an unbounded queue for a sleeping browser.
        if ((controller.desiredSize ?? 0) <= 0) return close();
        if (typeof event.data === 'string') {
          if (event.data.includes('"video-session"')) {
            controller.enqueue(framePacket(frameTags.reset, new ArrayBuffer(0)));
            reset();
          }
        } else if (event.data instanceof ArrayBuffer) {
          if (event.data.byteLength > MAX_FRAME) return close();
          controller.enqueue(framePacket(frameTags.android, event.data));
        }
      };
    },
    cancel: done,
  }, { highWaterMark: MAX_FRAME, size: bytes => bytes.length });
}
