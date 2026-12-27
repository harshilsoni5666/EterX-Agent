import { createHash } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';

/** Some CLIs include cwd in the system prompt. Keep its spelling stable while
 * allocating a fresh, empty directory for every turn. Never open or clean a
 * pre-existing path (another process, concurrent run or interrupted session). */
export async function createNativeTurnWorkspace(parent: string, chatId?: string): Promise<string> {
  if (chatId) {
    const id = createHash('sha256').update(chatId).digest('hex').slice(0, 32);
    const cwd = path.join(parent, 'turn-' + id);
    try {
      await mkdir(cwd, { mode: 0o700 });
      return cwd;
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  return mkdtemp(path.join(parent, 'turn-'));
}
