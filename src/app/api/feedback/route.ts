import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import pkg from '../../../../package.json';
import { rejectCrossOrigin } from '../agent/_shared';
import { enqueueFeedback, feedbackStatus, type FeedbackDraft } from '../../../lib/feedback/delivery';
import {
  feedbackRaster, feedbackRelease, isFeedbackId, MAX_FEEDBACK_BODY_BYTES, MAX_FEEDBACK_IMAGES,
  MAX_FEEDBACK_IMAGE_BYTES, MAX_FEEDBACK_LENGTH,
} from '../../../lib/feedback/protocol';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'no-store' };
const error = (message: string, status: number) => NextResponse.json({ error: message }, { status, headers });

async function readForm(req: NextRequest): Promise<FormData | null> {
  const type = req.headers.get('content-type');
  if (!type?.toLowerCase().startsWith('multipart/form-data;') || !req.body ||
      Number(req.headers.get('content-length')) > MAX_FEEDBACK_BODY_BYTES) return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > MAX_FEEDBACK_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(item.value);
    }
    return await new Response(new Uint8Array(Buffer.concat(chunks, size)), { headers: { 'content-type': type } }).formData();
  } catch { return null; }
  finally { reader.releaseLock(); }
}

export async function POST(req: NextRequest) {
  const origin = rejectCrossOrigin(req);
  if (origin) return origin;
  const form = await readForm(req);
  if (!form) return error('Could not read the report. Try attaching smaller screenshots.', 400);
  const id = form.get('id');
  const text = form.get('description');
  if (!isFeedbackId(id) || typeof text !== 'string' || !text.trim() || text.length > MAX_FEEDBACK_LENGTH) {
    return error('Enter a description of up to 2,000 characters.', 400);
  }
  const files = form.getAll('screenshot');
  if (files.length > MAX_FEEDBACK_IMAGES) return error('Attach up to five screenshots.', 400);
  const images: FeedbackDraft['images'] = [];
  for (const file of files) {
    if (typeof file === 'string' || file.size > MAX_FEEDBACK_IMAGE_BYTES) return error('One screenshot could not be attached.', 400);
    const bytes = Buffer.from(await file.arrayBuffer());
    const raster = feedbackRaster(bytes);
    if (!raster || file.type !== raster.mime) return error('One attachment is not a supported screenshot.', 400);
    images.push({ base64: bytes.toString('base64'), length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  const platform = process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux'
    ? process.platform : 'other';
  try {
    const status = enqueueFeedback({
      id, platform, version: feedbackRelease(process.env.ETERX_APP_VERSION) ?? pkg.version, description: text.trim(), images,
    });
    if (status === 'limit') return error('EterX already has several recent reports. Try again in a few minutes.', 429);
    return NextResponse.json({ id, status }, { status: status === 'queued' ? 202 : 200, headers });
  } catch {
    return error('EterX could not save the report. Your draft is still here.', 503);
  }
}

export function GET(req: NextRequest) {
  const origin = rejectCrossOrigin(req);
  if (origin) return origin;
  const id = req.nextUrl.searchParams.get('id');
  if (!isFeedbackId(id)) return error('Unknown report.', 404);
  try {
    const status = feedbackStatus(id);
    if (!status) return error('Unknown report.', 404);
    return NextResponse.json({ id, status }, { headers });
  } catch { return error('The report status is temporarily unavailable.', 503); }
}
