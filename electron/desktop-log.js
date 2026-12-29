'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

// Keep disk writes off Electron's event loop. There is at most one open
// append and one bounded batch waiting behind it, even during a log storm.
function createDesktopLog(directory) {
  const maxSize = 4 * 1024 * 1024;
  const maxPending = 512 * 1024;
  let size;
  let scheduled;
  let writing;
  let pending = [];
  let bytes = 0;
  let dropped = 0;

  async function drain() {
    const target = path.join(directory(), 'eterx-desktop.log');
    while (pending.length) {
      const batch = pending.join('') + (dropped ? `[log] Omitted ${dropped} lines during heavy output.\n` : '');
      pending = [];
      bytes = 0;
      dropped = 0;
      const length = Buffer.byteLength(batch);
      if (size === undefined) {
        const info = await fs.lstat(target).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (info && !info.isFile()) throw new Error('Invalid log path');
        size = info?.size || 0;
      }
      if (size + length > maxSize) {
        await fs.rename(target, target + '.1').catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        size = 0;
      }
      await fs.appendFile(target, batch, { mode: 0o600 });
      size += length;
    }
  }

  function flush() {
    if (scheduled) clearImmediate(scheduled);
    scheduled = undefined;
    if (!writing && pending.length) {
      writing = drain().catch(() => { size = undefined; }).finally(() => {
        writing = undefined;
        if (pending.length) return flush();
      });
    }
    return writing || Promise.resolve();
  }

  function write(message) {
    const line = `[${new Date().toISOString()}] ${String(message).slice(0, 32768)}\n`;
    const length = Buffer.byteLength(line);
    if (bytes + length > maxPending) {
      dropped++;
      return;
    }
    pending.push(line);
    bytes += length;
    if (!scheduled && !writing) scheduled = setImmediate(flush);
  }

  return { write, flush };
}

module.exports = { createDesktopLog };
