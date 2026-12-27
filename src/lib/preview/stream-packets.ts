const HEADER_SIZE = 5;
const MAX_PACKET_SIZE = 8 * 1024 * 1024;

export function previewStreamPacket(kind: 'json' | 'frame', payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const packet = new Uint8Array(HEADER_SIZE + payload.length);
  packet[0] = kind === 'frame' ? 1 : 0;
  new DataView(packet.buffer).setUint32(1, payload.length);
  packet.set(payload, HEADER_SIZE);
  return packet;
}

export async function readPreviewStream(
  stream: ReadableStream<Uint8Array>,
  handle: (kind: 'json' | 'frame', packet: Uint8Array<ArrayBuffer>) => void,
): Promise<void> {
  const reader = stream.getReader();
  const header = new Uint8Array(HEADER_SIZE);
  const headerView = new DataView(header.buffer);
  let headerUsed = 0;
  let payload: Uint8Array<ArrayBuffer> | undefined;
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      let position = 0;
      while (position < value.length) {
        if (!payload) {
          const count = Math.min(HEADER_SIZE - headerUsed, value.length - position);
          header.set(value.subarray(position, position + count), headerUsed);
          position += count;
          headerUsed += count;
          if (headerUsed !== HEADER_SIZE) continue;
          const length = headerView.getUint32(1);
          if (length === 0 || length > MAX_PACKET_SIZE || header[0] > 1) throw new Error('Invalid preview packet.');
          if (length <= value.length - position && value.buffer instanceof ArrayBuffer) {
            // Fetch already delivered this packet contiguously. The decoder
            // can use its bytes directly without another allocation and copy.
            handle(header[0] === 1 ? 'frame' : 'json', new Uint8Array(value.buffer, value.byteOffset + position, length));
            position += length;
            headerUsed = 0;
            continue;
          }
          payload = new Uint8Array(length);
          used = 0;
        }
        const count = Math.min(payload.length - used, value.length - position);
        payload.set(value.subarray(position, position + count), used);
        position += count;
        used += count;
        if (used === payload.length) {
          handle(header[0] === 1 ? 'frame' : 'json', payload);
          headerUsed = 0;
          payload = undefined;
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
