/** Preserve wire bytes while avoiding intermediate binary strings on
 * browsers with native typed-array base64 conversion. */
export function bytesToBase64(bytes: Uint8Array): string {
  const native = bytes as Uint8Array & { toBase64?: () => string };
  if (native.toBase64) return native.toBase64();
  let binary = '';
  const step = 0x4000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step));
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const native = Uint8Array as typeof Uint8Array & { fromBase64?: (data: string) => Uint8Array };
  if (native.fromBase64) return native.fromBase64(value);
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function copyPcm16(bytes: Uint8Array, channel: Float32Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < channel.length; index++) {
    channel[index] = view.getInt16(index * 2, true) / 32768;
  }
}

/** Return a new meter snapshot only when a displayed band changes. */
export function changedVolumeBands(
  values: Uint8Array, previous: number[] | null, gains?: readonly number[],
): number[] | undefined {
  const size = Math.max(1, Math.floor(values.length / 4));
  let next: number[] | undefined;
  for (let band = 0; band < 4; band++) {
    const end = Math.min(values.length, (band + 1) * size);
    let sum = 0;
    for (let index = band * size; index < end; index++) sum += values[index];
    const level = Math.min(100, Math.round((sum / size / 255) * 100 * (gains?.[band] ?? 1)));
    if (previous?.[band] === level) continue;
    next ??= previous?.slice() ?? [0, 0, 0, 0];
    next[band] = level;
  }
  return next;
}
