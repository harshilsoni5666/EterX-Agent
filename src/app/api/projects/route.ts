import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse, type NextRequest } from 'next/server';
import { isAbsoluteHostPath } from '../../../../electron/workspace-layout';
import { getEterxWorkspaceDir } from '@/lib/agent/storage-paths';
import { rejectCrossOrigin } from '../agent/_shared';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const rejected = rejectCrossOrigin(request);
  if (rejected) return rejected;

  const body: { name?: unknown; folder?: unknown } | null = await request.json().catch(() => null);
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80 || Array.from(name).some(character => character.charCodeAt(0) < 32)) {
    return NextResponse.json({ error: 'Enter a project name of up to 80 characters.' }, { status: 400 });
  }

  if (body?.folder !== undefined) {
    const folder = typeof body.folder === 'string' ? body.folder.trim() : '';
    if (!isAbsoluteHostPath(folder)) {
      return NextResponse.json({ error: 'Choose an absolute path to an existing folder.' }, { status: 400 });
    }
    const target = path.normalize(folder);
    try {
      if ((await stat(target)).isDirectory()) return NextResponse.json({ path: target });
    } catch {
      // A folder picked from the desktop can become unavailable before submission.
    }
    return NextResponse.json({ error: 'The selected folder could not be accessed.' }, { status: 404 });
  }

  const reservedName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
  if (/[<>:"/\\|?*]/.test(name) || name.endsWith('.') || reservedName.test(name)) {
    return NextResponse.json({ error: 'Choose a name that can be used for a folder.' }, { status: 400 });
  }

  try {
    const projectsRoot = getEterxWorkspaceDir('projects');
    const target = path.join(projectsRoot, name);
    await mkdir(projectsRoot, { recursive: true });
    await mkdir(target);
    return NextResponse.json({ path: target }, { status: 201 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return NextResponse.json({ error: 'A folder with this name already exists. Choose it as an existing folder or use a different name.' }, { status: 409 });
    }
    return NextResponse.json({ error: 'Could not create the project folder in the EterX workspace.' }, { status: 500 });
  }
}
