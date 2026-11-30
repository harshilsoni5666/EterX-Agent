import { NextRequest } from 'next/server';
import { GET as getPreviewFile, HEAD as headPreviewFile } from './[...path]/route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Handle query-encoded preview paths when no catch-all route segment exists. */
export async function GET(req: NextRequest) {
  return getPreviewFile(req, { params: Promise.resolve({ path: [] }) });
}

export async function HEAD(req: NextRequest) {
  return headPreviewFile(req, { params: Promise.resolve({ path: [] }) });
}
