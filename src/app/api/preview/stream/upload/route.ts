import type { NextRequest } from 'next/server';
import { getPreviewManager } from '../../../../../lib/preview/manager';
import { getServerBrowserService } from '../../../../../lib/preview/server-browser';
import { requirePreviewViewer } from '../../../../../lib/preview/stream-viewers';
import { browserSessionFor, previewApiError, previewRequestOwner } from '../../_shared';
import { jsonError } from '../../../agent/_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_UPLOAD_BYTES = 24 * 1024 * 1024;

export async function POST(req: NextRequest) {
  const access = previewRequestOwner(req);
  if (access.error) return access.error;
  const previewId = req.nextUrl.searchParams.get('previewId') || '';
  const viewerId = req.headers.get('x-preview-viewer') || '';
  const target = browserSessionFor(access.owner, previewId);
  if (target.error) return target.error;
  try {
    requirePreviewViewer(viewerId, access.owner, previewId);
    const manager = getPreviewManager();
    const generation = manager.control.get(previewId).generation;
    manager.control.assertViewer(previewId, viewerId, generation);

    if (Number(req.headers.get('content-length')) > MAX_UPLOAD_BYTES + 64 * 1024) {
      return jsonError('Upload up to 24 MB per selection.', 413);
    }
    const form = await req.formData();
    const files = form.getAll('files').filter(entry => typeof entry !== 'string');
    if (!files.length || files.length > 12 || files.reduce((sum, file) => sum + file.size, 0) > MAX_UPLOAD_BYTES) {
      return jsonError('Select up to 12 files totaling 24 MB.', 400);
    }
    const tab = await getServerBrowserService().getReadyTab(previewId);
    const payload = await Promise.all(files.map(async file => ({
      name: file.name.split(/[\\\\/]/).pop()?.slice(0, 160) || 'upload.bin',
      mimeType: file.type || 'application/octet-stream',
      buffer: Buffer.from(await file.arrayBuffer()),
    })));
    await tab.runCommand(async () => {
      manager.control.assertViewer(previewId, viewerId, generation);
      await tab.handleFileUpload(payload);
    });
    return Response.json({ ok: true });
  } catch (error) {
    return previewApiError(error);
  }
}
