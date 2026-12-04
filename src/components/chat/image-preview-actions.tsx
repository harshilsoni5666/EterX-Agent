import { useEffect, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import { safeCopyPngToClipboard } from '../ui/copy-button';
import { Tooltip } from '../ui/tooltip';

async function loadPreviewImage(source: string) {
  const response = await fetch(source);
  if (!response.ok) throw new Error('Could not load image');
  const blob = await response.blob();
  if (!blob.size || (blob.type && !blob.type.startsWith('image/') && blob.type !== 'application/octet-stream')) {
    throw new Error('Could not read image data');
  }
  return { blob, disposition: response.headers.get('Content-Disposition') || '' };
}

async function previewImagePng(source: string): Promise<Blob> {
  const { blob } = await loadPreviewImage(source);
  if (blob.type === 'image/png') return blob;

  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not render image');
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(png => png ? resolve(png) : reject(new Error('Could not convert image to PNG')), 'image/png');
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function copyPreviewImage(source: string) {
  return safeCopyPngToClipboard(() => previewImagePng(source));
}

function decodeFilename(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function downloadFilename(source: string, disposition: string, mimeType: string, originalName?: string) {
  const encoded = disposition.match(/(?:^|;)\s*filename\*=UTF-8'[^']*'([^;]+)/i)?.[1];
  const plain = disposition.match(/(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]+))/i);
  const url = new URL(source, document.baseURI);
  const pathName = /^https?:$/.test(url.protocol) ? url.pathname.split('/').pop() || '' : '';
  const name = (originalName || (encoded && decodeFilename(encoded)) || plain?.[1] || plain?.[2]
    || decodeFilename(pathName)).replace(/[<>:"/\\|?*]/g, '_').trim();
  if (/\.(?:avif|bmp|gif|heic|heif|ico|jpe?g|jxl|png|svg|tiff?|webp)$/i.test(name)) return name;

  const subtype = /^image\/([\w.+-]+)/i.exec(mimeType)?.[1].toLowerCase();
  const extension = subtype === 'jpeg' ? 'jpg'
    : subtype === 'svg+xml' ? 'svg'
    : subtype === 'x-icon' || subtype === 'vnd.microsoft.icon' ? 'ico'
    : subtype;
  return extension ? `eterx-image.${extension}` : 'eterx-image';
}

export async function downloadPreviewImage(source: string, originalName?: string) {
  const { blob, disposition } = await loadPreviewImage(source);
  const filename = downloadFilename(source, disposition, blob.type, originalName);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Let the download consume the blob before releasing its URL.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

type ImageAction = 'copy' | 'download';

const actionLabels = {
  copy: { ready: 'Copy image', pending: 'Copying image…', done: 'Image copied', error: 'Could not copy image' },
  download: { ready: 'Download image', pending: 'Preparing download…', done: 'Download started', error: 'Could not download image' },
};

export function ImagePreviewActions({ source, name }: { source: string; name?: string }) {
  const [status, setStatus] = useState<{ action: ImageAction; phase: 'pending' | 'done' | 'error' } | null>(null);

  useEffect(() => {
    if (!status || status.phase === 'pending') return;
    const timer = window.setTimeout(() => setStatus(null), status.phase === 'error' ? 4000 : 2000);
    return () => window.clearTimeout(timer);
  }, [status]);

  const runAction = async (action: ImageAction) => {
    if (status?.phase === 'pending') return;
    setStatus({ action, phase: 'pending' });
    try {
      if (action === 'copy') {
        const copied = await copyPreviewImage(source);
        setStatus({ action, phase: copied ? 'done' : 'error' });
      } else {
        await downloadPreviewImage(source, name);
        setStatus({ action, phase: 'done' });
      }
    } catch {
      setStatus({ action, phase: 'error' });
    }
  };

  return <>
    {(['copy', 'download'] as const).map(action => {
      const phase = status?.action === action ? status.phase : 'ready';
      const Icon = phase === 'done' ? Check : action === 'copy' ? Copy : Download;
      return <Tooltip key={action} text={actionLabels[action][phase]} side="top">
        <button
          type="button"
          onClick={() => { void runAction(action); }}
          aria-label={actionLabels[action].ready}
          aria-disabled={status?.phase === 'pending'}
          className="eterx-image-viewer-btn flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-all active:scale-95 aria-disabled:cursor-wait aria-disabled:opacity-50"
        >
          <Icon className={phase === 'done' ? 'h-4 w-4 text-emerald-500' : 'h-3.5 w-3.5'} strokeWidth={2} />
        </button>
      </Tooltip>;
    })}
    <span role="status" className={status?.phase === 'error'
      ? 'eterx-image-viewer-toolbar pointer-events-none absolute bottom-full left-1/2 mb-2 -translate-x-1/2 whitespace-nowrap rounded-full px-3 py-1.5 text-xs'
      : 'sr-only'}>
      {status ? actionLabels[status.action][status.phase] : ''}
    </span>
  </>;
}
