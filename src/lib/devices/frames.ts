// Adapted from T3 Code's stream.ts, MIT (see THIRD_PARTY_NOTICES.md).
// iOS sends length-prefixed AVCC. The server wraps Android's complete WebSocket
// messages in the same envelope, preserving access-unit boundaries across HTTP.
export const MAX_FRAME = 12 * 1024 * 1024;
export const frameTags = { description: 1, key: 2, delta: 3, jpeg: 4, android: 5, reset: 6 } as const;
export function framePacket(tag: number, bytes: ArrayBuffer) {
  const buffer = new Uint8Array(bytes.byteLength + 5);
  new DataView(buffer.buffer).setUint32(0, bytes.byteLength + 1);
  buffer[4] = tag;
  buffer.set(new Uint8Array(bytes), 5);
  return buffer;
}

export class DeviceFrames {
  private buffer = new Uint8Array(65536);
  private used = 0;
  push(bytes: Uint8Array, consume: (tag: number, data: Uint8Array<ArrayBuffer>) => void) {
    const size = this.used + bytes.length;
    if (size > (MAX_FRAME + 5) * 2) throw new Error('Oversized device stream.');
    if (size > this.buffer.length) {
      const next = new Uint8Array(Math.max(this.buffer.length * 2, size));
      next.set(this.buffer.subarray(0, this.used));
      this.buffer = next;
    }
    this.buffer.set(bytes, this.used);
    this.used = size;
    const view = new DataView(this.buffer.buffer);
    let offset = 0;
    while (this.used - offset >= 4) {
      const length = view.getUint32(offset);
      if (!length || length > MAX_FRAME + 1) throw new Error('Invalid device frame length.');
      const end = offset + 4 + length;
      if (end > this.used) break;
      consume(this.buffer[offset + 4], this.buffer.slice(offset + 5, end));
      offset = end;
    }
    if (offset) {
      this.buffer.copyWithin(0, offset, this.used);
      this.used -= offset;
    }
  }
}

export function avcCodec(bytes: Uint8Array) {
  return 'avc1.' + Array.from(bytes.subarray(1, 4), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function androidPacket(raw: Uint8Array<ArrayBuffer>) {
  const header = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const framed = raw.length > 16 && header.getUint32(0) === 0x53454d55 && raw[4] === 1;
  const data = framed ? raw.subarray(16) : raw;
  const timestamp = framed ? Number(header.getBigUint64(8)) : undefined;
  let key = framed && (raw[5] & 1) !== 0;
  let codec: string | undefined;
  if (!framed || key) {
    for (let i = 2; i < data.length - 1; i++) {
      if (data[i] !== 1 || data[i - 1] || data[i - 2]) continue;
      const type = data[i + 1] & 31;
      if (type === 7 && data.length >= i + 5) codec = avcCodec(data.subarray(i + 1));
      if (type === 5) key = true;
      if (type === 5 || type === 1) break;
    }
  }
  return { data, timestamp, key, codec };
}
