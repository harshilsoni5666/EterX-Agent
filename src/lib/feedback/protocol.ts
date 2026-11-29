export const FEEDBACK_EVENT = 'eterx.feedback.submitted';
export const FEEDBACK_IMAGE_EVENT = 'eterx.feedback.screenshot';
export const FEEDBACK_SCHEMA = 1;
export const MAX_FEEDBACK_LENGTH = 2_000;
export const MAX_FEEDBACK_IMAGES = 5;
export const MAX_FEEDBACK_IMAGE_BYTES = 448 * 1024;
export const MAX_FEEDBACK_IMAGE_EDGE = 2_560;
export const MAX_FEEDBACK_BODY_BYTES = MAX_FEEDBACK_IMAGES * MAX_FEEDBACK_IMAGE_BYTES + 32 * 1024;

// Each screenshot has its own event. Bounded properties also keep individual
// strings small when the dashboard reads the image through the Query API.
export const FEEDBACK_IMAGE_PART_SIZE = 12_288;
export const MAX_FEEDBACK_IMAGE_PARTS = Math.ceil(Math.ceil(MAX_FEEDBACK_IMAGE_BYTES / 3) * 4 / FEEDBACK_IMAGE_PART_SIZE);
export const feedbackImagePart = (index: number) => 'imagePart' + index;

export type FeedbackStatus = 'queued' | 'sent' | 'failed';

export function isFeedbackId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
}

export function feedbackRelease(value: unknown): string | undefined {
  if (typeof value === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:[-+][a-z0-9.+-]{1,48})?$/i.test(value)) return value;
}

type Raster = { mime: 'image/png' | 'image/webp'; width: number; height: number };

/** Accept only bounded, static raster formats produced by the attachment editor. */
export function feedbackRaster(bytes: Uint8Array): Raster | undefined {
  if (bytes.byteLength < 32 || bytes.byteLength > MAX_FEEDBACK_IMAGE_BYTES) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fourCC = (offset: number) => view.getUint32(offset);
  let raster: Raster | undefined;

  if (fourCC(0) === 0x89504e47 && fourCC(4) === 0x0d0a1a0a && fourCC(8) === 13 && fourCC(12) === 0x49484452) {
    if (fourCC(bytes.byteLength - 8) !== 0x49454e44) return;
    raster = { mime: 'image/png', width: view.getUint32(16), height: view.getUint32(20) };
  } else if (fourCC(0) === 0x52494646 && fourCC(8) === 0x57454250 && view.getUint32(4, true) + 8 === bytes.byteLength) {
    const chunk = view.getUint32(16, true);
    if (chunk > bytes.byteLength - 20) return;
    const codec = fourCC(12);
    if (codec === 0x56503820 && chunk >= 10 && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) {
      raster = { mime: 'image/webp', width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    } else if (codec === 0x5650384c && chunk >= 5 && bytes[20] === 0x2f) {
      const packed = view.getUint32(21, true);
      raster = { mime: 'image/webp', width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 };
    } else if (codec === 0x56503858 && chunk === 10 && !(bytes[20] & 2)) {
      const size = (offset: number) => bytes[offset] + (bytes[offset + 1] << 8) + (bytes[offset + 2] << 16) + 1;
      raster = { mime: 'image/webp', width: size(24), height: size(27) };
    }
  }

  if (raster && raster.width > 0 && raster.height > 0 &&
      Math.max(raster.width, raster.height) <= MAX_FEEDBACK_IMAGE_EDGE) return raster;
}
