import { feedbackRaster, MAX_FEEDBACK_IMAGE_BYTES, MAX_FEEDBACK_IMAGE_EDGE } from './protocol';

export function isScreenshotFile(file: File) {
  return /^image\/(png|jpe?g|webp|gif|avif|bmp|x-ms-bmp|heic|heif)$/.test(file.type) ||
    (!file.type && /\.(png|jpe?g|webp|gif|avif|bmp|heic|heif)$/i.test(file.name));
}

function encode(canvas: HTMLCanvasElement, type: 'image/png' | 'image/webp', quality?: number) {
  return new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, quality));
}

export async function prepareScreenshot(file: File): Promise<Blob> {
  if (file.size > 24 * 1024 * 1024) throw new Error('Choose an image under 24 MB.');
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  try {
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Could not prepare this image.');
    let scale = Math.min(1, MAX_FEEDBACK_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    for (let step = 0; step < 6; step++, scale *= .78) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.imageSmoothingQuality = 'high';
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const png = await encode(canvas, 'image/png');
      const output = png && png.size <= MAX_FEEDBACK_IMAGE_BYTES ? png
        : await encode(canvas, 'image/webp', step === 0 ? .87 : .82);
      if (output && output.size <= MAX_FEEDBACK_IMAGE_BYTES) {
        const raster = feedbackRaster(new Uint8Array(await output.arrayBuffer()));
        if (raster?.mime === output.type) return output;
      }
    }
    throw new Error('This image could not fit. Try cropping it first.');
  } finally {
    bitmap.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}
