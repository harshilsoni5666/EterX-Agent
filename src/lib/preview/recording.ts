import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'fs-extra';

const FRAME_MS = 125;
const MAX_FRAMES = 960;
const MAX_BYTES = 40 * 1024 * 1024;

function jpegSize(frame: Buffer): { width: number; height: number } | null {
  if (frame.length < 4 || frame.readUInt16BE(0) !== 0xffd8) return null;
  for (let offset = 2; offset + 8 < frame.length && frame[offset] === 0xff;) {
    const marker = frame[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { width: frame.readUInt16BE(offset + 7), height: frame.readUInt16BE(offset + 5) };
    }
    const size = frame.readUInt16BE(offset + 2);
    if (size < 2) break;
    offset += 2 + size;
  }
  return null;
}

function chunk(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(name, 0, 'ascii');
  header.writeUInt32LE(content.length, 4);
  return Buffer.concat([header, content, Buffer.alloc(content.length % 2)]);
}

export class PreviewRecording {
  readonly id = randomUUID();
  readonly startedAt = Date.now();
  private readonly frames: Buffer[] = [];
  private dimensions: { width: number; height: number } | null = null;
  private frameBytes = 0;
  private latestFrame: Buffer | undefined;

  constructor(private readonly directory: string) {}

  private fillThrough(time: number): void {
    const last = this.latestFrame;
    const target = Math.min(MAX_FRAMES, Math.ceil((time - this.startedAt) / FRAME_MS));
    if (!last) return;
    while (this.frames.length < target && this.frameBytes + last.length <= MAX_BYTES) {
      this.frames.push(last);
      this.frameBytes += last.length;
    }
  }

  addFrame(jpeg: Buffer): void {
    if (this.frames.length === MAX_FRAMES || this.frameBytes + jpeg.length > MAX_BYTES) return;
    const size = jpegSize(jpeg);
    if (!size || !size.width || !size.height) return;
    this.dimensions ??= size;
    if (size.width !== this.dimensions.width || size.height !== this.dimensions.height) return;
    this.fillThrough(Date.now());
    this.latestFrame = jpeg;
  }

  async finish(): Promise<{ path: string; bytes: number; frames: number; durationMs: number } | null> {
    this.fillThrough(Math.max(Date.now(), this.startedAt + FRAME_MS));
    if (!this.dimensions || !this.frames.length) return null;
    const { width, height } = this.dimensions;
    const frames = this.frames.length;

    // AVI stores independent JPEG frames. A fixed frame interval preserves idle time and requires no encoder install.
    const main = Buffer.alloc(56);
    main.writeUInt32LE(FRAME_MS * 1000, 0);
    main.writeUInt32LE(0x10, 12); // AVIF_HASINDEX
    main.writeUInt32LE(frames, 16);
    main.writeUInt32LE(1, 24);
    main.writeUInt32LE(width, 32);
    main.writeUInt32LE(height, 36);

    const stream = Buffer.alloc(56);
    stream.write('vidsMJPG', 0, 'ascii');
    stream.writeUInt32LE(1, 20);
    stream.writeUInt32LE(1000 / FRAME_MS, 24);
    stream.writeUInt32LE(frames, 32);
    stream.writeUInt32LE(0xffffffff, 40);
    stream.writeUInt16LE(width, 52);
    stream.writeUInt16LE(height, 54);

    const format = Buffer.alloc(40);
    format.writeUInt32LE(40, 0);
    format.writeInt32LE(width, 4);
    format.writeInt32LE(height, 8);
    format.writeUInt16LE(1, 12);
    format.writeUInt16LE(24, 14);
    format.write('MJPG', 16, 'ascii');
    format.writeUInt32LE(width * height * 3, 20);

    const headers = chunk('LIST', Buffer.concat([
      Buffer.from('hdrl'), chunk('avih', main),
      chunk('LIST', Buffer.concat([Buffer.from('strl'), chunk('strh', stream), chunk('strf', format)])),
    ]));
    const index = Buffer.alloc(frames * 16);
    const parts: Buffer[] = [];
    let offset = 4;
    for (const [number, frame] of this.frames.entries()) {
      const key = number * 16;
      index.write('00dc', key, 'ascii');
      index.writeUInt32LE(0x10, key + 4);
      index.writeUInt32LE(offset, key + 8);
      index.writeUInt32LE(frame.length, key + 12);
      const header = Buffer.alloc(8);
      header.write('00dc');
      header.writeUInt32LE(frame.length, 4);
      const padding = Buffer.alloc(frame.length % 2);
      parts.push(header, frame, padding);
      offset += header.length + frame.length + padding.length;
    }
    const movie = Buffer.alloc(12);
    movie.write('LIST');
    movie.writeUInt32LE(offset, 4);
    movie.write('movi', 8);
    const riff = Buffer.alloc(12);
    riff.write('RIFF');
    const trailer = chunk('idx1', index);
    const bytes = riff.length + headers.length + 8 + offset + trailer.length;
    riff.writeUInt32LE(bytes - 8, 4);
    riff.write('AVI ', 8);

    await fs.ensureDir(this.directory);
    const filePath = path.join(this.directory, this.id + '.avi');
    await fs.writeFile(filePath, Buffer.concat([riff, headers, movie, ...parts, trailer], bytes));
    return { path: filePath, bytes, frames, durationMs: frames * FRAME_MS };
  }
}
