import { execFile } from 'node:child_process';
import { mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { NextRequest, NextResponse } from 'next/server';
import { rejectCrossOrigin } from '../../agent/_shared';
import { GitError, mutateRepository } from '@/lib/git/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const run = promisify(execFile);
const fail = (error: string, status = 400) => NextResponse.json({ error }, { status });

export async function POST(req: NextRequest) {
  const rejected = rejectCrossOrigin(req);
  if (rejected) return rejected;
  if (req.headers.get('x-eterx-client') !== 'mobile' || !req.headers.get('content-type')?.startsWith('application/json')) {
    return fail('Use a paired phone to manage projects.', 403);
  }
  const data = await req.json().catch(() => null);
  if (!data || typeof data.root !== 'string' || !path.isAbsolute(data.root)) return fail('Choose a folder on the computer.');
  try {
    const root = await realpath(data.root);
    if (!(await stat(root)).isDirectory()) return fail('Choose a folder on the computer.');
    if (data.action === 'switch') {
      if (!data.revision || typeof data.revision !== 'string' || typeof data.branch !== 'string') return fail('Refresh branches and choose again.');
      await mutateRepository({ action: 'switch-branch', root, revision: data.revision, branch: data.branch,
        branchSource: data.remote === true ? 'remote' : 'local' });
      return NextResponse.json({ path: root });
    }
    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (!name || name.length > 140 || /[<>:"/\\|?*\x00-\x1f]/.test(name) || name.startsWith('.') || name.endsWith('.')) {
      return fail('Enter a single project folder name.');
    }
    if (!['new', 'clone'].includes(data.action)) return fail('Choose how to create the project.');
    const folder = path.join(root, name);
    let url: URL | undefined;
    if (data.action === 'clone') {
      try { url = new URL(data.url); } catch { return fail('Enter an HTTPS Git URL.'); }
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname === '/') {
        return fail('Use an HTTPS repository URL without credentials or query parameters.');
      }
    }
    // Reserve a new directory. Existing folders, including empty ones, are never reused.
    await mkdir(folder);
    if (url) {
      await run('git', ['-c', 'credential.interactive=false', '-c', 'protocol.allow=never',
        '-c', 'protocol.https.allow=always', 'clone', '--quiet', '--', url.href, '.'], {
        cwd: folder, timeout: 120000, windowsHide: true, signal: req.signal,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      });
    } else {
      await mutateRepository({ action: 'init', root: folder, branch: 'main', confirmed: true });
    }
    return NextResponse.json({ path: folder });
  } catch (error) {
    if (error instanceof GitError) return fail(error.message, error.status);
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return fail('A folder with that name already exists.', 409);
    return fail(data.action === 'clone' ? 'Could not clone this repository. Check desktop access and the destination folder.' : 'Check that the folder is accessible and Git is installed.', 409);
  }
}
