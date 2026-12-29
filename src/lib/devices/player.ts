import { deviceRequest } from './client';
import { androidPacket, avcCodec, DeviceFrames, frameTags } from './frames';

export type FeedState = 'connecting' | 'live' | 'stills' | 'offline';

/** Draw outside React. Session changes abort the HTTP reader, decoder and still-image fallback together. */
export function playDevice(chat: string, sessionId: string, canvas: HTMLCanvasElement,
  status: (state: FeedState, detail?: string) => void, resized: (width: number, height: number) => void,
  onFrame?: () => void) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const ctx = canvas.getContext('2d', { alpha: false });
  let retry: ReturnType<typeof setTimeout>;
  let state: FeedState = 'connecting';
  let failures = 0;
  const update = (next: FeedState, detail?: string) => {
    if (signal.aborted) return;
    state = next;
    status(next, detail);
  };
  const draw = (image: VideoFrame | ImageBitmap, width: number, height: number) => {
    if (!ctx || signal.aborted) return;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      resized(width, height);
    }
    ctx.drawImage(image, 0, 0, width, height);
    onFrame?.();
  };

  async function stills() {
    if (signal.aborted) return;
    try {
      const response = await deviceRequest(chat, { action: 'screenshot', sessionId }, signal);
      const blob = await response.blob();
      if (signal.aborted) return;
      const image = await createImageBitmap(blob);
      try { draw(image, image.width, image.height); } finally { image.close(); }
      if (signal.aborted) return;
      if (state !== 'stills') update('stills', 'Video unavailable. Showing updated screenshots.');
      retry = setTimeout(stills, 850);
    } catch (error) {
      update('offline', error instanceof Error ? error.message : 'Device disconnected.');
    }
  }

  async function connect() {
    if (signal.aborted) return;
    update('connecting');
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') return stills();
    const attempt = new AbortController();
    const combined = AbortSignal.any([signal, attempt.signal]);
    const deadline = setTimeout(() => attempt.abort(), 16_000);
    let decoder: VideoDecoder | undefined;
    let codec: string | undefined;
    let tick = 0;
    let connectedAt: number | undefined;
    let needsKey = true;
    const reset = () => {
      if (decoder && decoder.state !== 'closed') decoder.close();
      decoder = undefined;
      codec = undefined;
      needsKey = true;
    };
    const configure = (config: VideoDecoderConfig) => {
      reset();
      decoder = new VideoDecoder({
        output(frame) {
          try {
            if (combined.aborted) return;
            if (connectedAt === undefined) {
              clearTimeout(deadline);
              connectedAt = performance.now();
            }
            draw(frame, frame.displayWidth, frame.displayHeight);
            if (state !== 'live') update('live');
          } finally { frame.close(); }
        },
        error: () => attempt.abort(),
      });
      decoder.configure({ ...config, optimizeForLatency: true });
      codec = config.codec;
    };
    const consume = (tag: number, bytes: Uint8Array<ArrayBuffer>) => {
      if (combined.aborted) return;
      if (tag === frameTags.reset) return reset();
      if (tag === frameTags.description) return configure({ codec: avcCodec(bytes), description: bytes.slice() });
      let key = tag === frameTags.key;
      let data = bytes;
      let timestamp: number | undefined;
      if (tag === frameTags.android) {
        const packet = androidPacket(bytes);
        if (packet.codec && packet.codec !== codec) configure({ codec: packet.codec });
        ({ key, data, timestamp } = packet);
      } else if (tag !== frameTags.key && tag !== frameTags.delta) return;
      if (!decoder || (needsKey && !key)) return;
      if (decoder.decodeQueueSize > 16) throw new Error('Video decoder fell behind.');
      needsKey = false;
      tick = timestamp ?? tick + 16_667;
      decoder.decode(new EncodedVideoChunk({ data, type: key ? 'key' : 'delta', timestamp: tick }));
    };
    try {
      const response = await deviceRequest(chat, { action: 'stream', sessionId }, combined);
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Empty video response.');
      const frames = new DeviceFrames();
      while (!combined.aborted) {
        const part = await reader.read();
        if (part.done) break;
        frames.pushView(part.value, consume);
      }
    } catch {
      // One reconnect handles capture startup and rotation. Fall back to bounded stills.
    } finally {
      clearTimeout(deadline);
      attempt.abort();
      reset();
    }
    if (signal.aborted) return;
    // Two independent interruptions of a healthy feed are not consecutive
    // startup failures. Keep live video available after a later rotation.
    if (connectedAt !== undefined && performance.now() - connectedAt >= 10_000) failures = 0;
    if (++failures < 2) retry = setTimeout(connect, 1100);
    else void stills();
  }

  void connect();
  return () => { lifetime.abort(); clearTimeout(retry); };
}
