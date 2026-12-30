import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Replace a JSON snapshot within one directory. Readers can always open
 * either the old complete snapshot or the new one during a status update. */
export async function replaceJsonSnapshot(
  filePath: string,
  serialized: string,
  beforeReplace?: () => Promise<void>,
): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    try {
      await writeFile(tmpPath, serialized, 'utf8');
    } catch (error: any) {
      // Task and worker directories usually exist for the whole session.
      if (error?.code !== 'ENOENT') throw error;
      await mkdir(dir, { recursive: true });
      await writeFile(tmpPath, serialized, 'utf8');
    }
    if (beforeReplace) await beforeReplace();
    // A Windows indexer can briefly hold the destination open.
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmpPath, filePath);
        return;
      } catch (error: any) {
        if (attempt >= 3 || !['EBUSY', 'EPERM', 'EACCES'].includes(error?.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 20 * 2 ** attempt));
      }
    }
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}
