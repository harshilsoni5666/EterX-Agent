import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { NextRequest } from 'next/server';
import { getServerBrowserService } from '../../../../../lib/preview/server-browser';
import { browserSessionFor, previewRequestOwner } from '../../_shared';
import { jsonError } from '../../../agent/_shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const access = previewRequestOwner(req);
  if (access.error) return access.error;
  const previewId = req.nextUrl.searchParams.get('previewId') || '';
  const target = browserSessionFor(access.owner, previewId);
  if (target.error) return target.error;
  const id = req.nextUrl.searchParams.get('id') || '';
  const entry = getServerBrowserService().getTab(previewId)?.getDownload(id);
  if (!entry || entry.state !== 'completed') return jsonError('Download is unavailable.', 404);

  const stream = Readable.toWeb(createReadStream(entry.savedPath));
  const filename = entry.filename.replace(/[^a-zA-Z0-9 ._-]/g, '_');
  return new Response(stream as ReadableStream<Uint8Array<ArrayBuffer>>, {
    headers: {
      'Content-Type': entry.mimeType || 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="' + filename + '"',
      'Content-Length': String(entry.bytes),
      'Cache-Control': 'no-store',
    },
  });
}
