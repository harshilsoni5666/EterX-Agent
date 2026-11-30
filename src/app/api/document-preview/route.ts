import path from 'node:path';
import type { NextRequest } from 'next/server';
import { isWordReadingFile } from '@/lib/document-preview-types';
import { readWordPreview, WordPreviewError } from '@/lib/word-reading-preview';
import { rejectCrossOrigin } from '../agent/_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

export async function GET(request: NextRequest) {
  const originError = rejectCrossOrigin(request);
  if (originError) return originError;
  const source = request.nextUrl.searchParams.get('path') || '';
  if (source.includes('\0') || !path.isAbsolute(source) || !isWordReadingFile(source)) {
    return Response.json({ error: 'Choose a local DOCX file.' }, { status: 400, headers });
  }

  try {
    return Response.json(await readWordPreview(source, request.signal), { headers });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (error instanceof WordPreviewError) return Response.json({ error: error.message }, { status: error.status, headers });
    if (code === 'ENOENT' || code === 'ENOTDIR') return Response.json({ error: 'This document may have moved or been deleted.' }, { status: 404, headers });
    if (code === 'EACCES' || code === 'EPERM') return Response.json({ error: 'This document could not be accessed.' }, { status: 403, headers });
    return Response.json({ error: 'This document could not be opened in reading view.' }, { status: 422, headers });
  }
}
