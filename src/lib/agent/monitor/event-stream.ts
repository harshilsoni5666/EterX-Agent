import { monitorEmitter, monitorFrameKey, type MonitorEvent, type MonitorSubscriptionOptions } from './emitter';

type StreamOptions = MonitorSubscriptionOptions & {
  connected: object;
  project?: (event: MonitorEvent) => object | undefined;
  heartbeat?: { interval: number; data: () => object };
};

/** Apply socket backpressure before encoding large visual payloads. Preserve
 * activity order, replacing only undelivered frames of the same chat and type. */
export function monitorEventStream(signal: AbortSignal, chatId: string | undefined, options: StreamOptions) {
  const encoder = new TextEncoder();
  const pending = new Map<object | string, object>();
  let closed = false;
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array>;

  const close = () => {
    if (closed) return;
    closed = true;
    pending.clear();
    clearInterval(timer);
    unsubscribe?.();
    signal.removeEventListener('abort', close);
    try { controller.close(); } catch { /* Consumer cancelled the response. */ }
  };
  const write = (data: object) => {
    try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`)); }
    catch { close(); }
  };
  const send = (data: object, key?: string) => {
    if (closed) return;
    if (!pending.size && (controller.desiredSize ?? 0) > 0) {
      write(data);
      return;
    }
    if (key) pending.delete(key);
    pending.set(key ?? data, data);
  };

  return new ReadableStream<Uint8Array>({
    start(target) {
      controller = target;
      if (signal.aborted) return close();
      signal.addEventListener('abort', close, { once: true });
      send(options.connected);
      if (closed) return;
      unsubscribe = monitorEmitter.subscribeForChat(chatId ?? '', event => {
        if (closed) return;
        const data = options.project ? options.project(event) : event;
        if (data) send(data, monitorFrameKey(event));
      }, options);
      // A synchronous replay can close the response before subscribe returns.
      if (closed) return unsubscribe();
      const heartbeat = options.heartbeat;
      if (heartbeat) {
        timer = setInterval(() => {
          if (!pending.size && (controller.desiredSize ?? 0) > 0) send(heartbeat.data());
        }, heartbeat.interval);
        timer.unref?.();
      }
    },
    pull() {
      for (const [key, data] of pending) {
        if (closed || (controller.desiredSize ?? 0) <= 0) break;
        pending.delete(key);
        write(data);
      }
    },
    cancel: close,
  }, { highWaterMark: 128 * 1024, size: chunk => chunk.byteLength });
}
