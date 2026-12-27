const fs = require('fs/promises');
const path = require('path');

const naturalOrder = new Intl.Collator(undefined, { numeric: true });
const visible = (item, showHidden) => showHidden ||
  (!item.name.startsWith('.') && item.name !== 'node_modules' && item.name !== '__pycache__');

// Unix symlinks and Windows junctions may point at folders. A broken link
// remains a visible file and must not prevent reading its siblings.
const linkIsDirectory = filePath => fs.stat(filePath).then(stat => stat.isDirectory(), () => false);

async function onlySubfolder(directory, showHidden) {
  // Compact folder labels need just one fact. Stop at the first file or
  // second visible entry, even in a directory with thousands of children.
  const handle = await fs.opendir(directory, { bufferSize: 8 });
  let candidate;
  for await (const item of handle) {
    if (!visible(item, showHidden)) continue;
    if (candidate || (!item.isDirectory() && !item.isSymbolicLink())) return null;
    candidate = item;
  }
  if (!candidate) return null;
  const filePath = path.join(directory, candidate.name);
  if (!candidate.isDirectory() && !await linkIsDirectory(filePath)) return null;
  return { name: candidate.name, path: filePath, type: 'directory' };
}

async function readFolder(directory, showHidden) {
  const entries = [];
  const links = [];
  for (const item of await fs.readdir(directory, { withFileTypes: true })) {
    if (!visible(item, showHidden)) continue;
    const entry = { name: item.name, type: item.isDirectory() ? 'directory' : 'file' };
    entries.push(entry);
    if (item.isSymbolicLink()) links.push(entry);
  }
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(8, links.length) }, async () => {
    while (cursor < links.length) {
      const entry = links[cursor++];
      if (await linkIsDirectory(path.join(directory, entry.name))) entry.type = 'directory';
    }
  }));
  entries.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') ||
    naturalOrder.compare(a.name, b.name));
  return entries;
}

// Share simultaneous reads across panes without caching mutable filesystem
// results after the read. A later refresh always sees a new directory view.
const inFlight = new Map();
function readOnce(directory, showHidden, compact) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('Choose a folder first.');
  const key = JSON.stringify([directory, !!showHidden, compact]);
  let pending = inFlight.get(key);
  if (!pending) {
    pending = (compact ? onlySubfolder : readFolder)(directory, showHidden).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}

exports.onlyWorkspaceSubfolder = (directory, showHidden) => readOnce(directory, showHidden, true);
exports.listWorkspaceFolder = async (directory, offset, showHidden, limit) => {
  const entries = await readOnce(directory, showHidden, false);
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const count = Math.max(1, Math.min(3000, Math.floor(Number(limit) || 300)));
  return {
    entries: entries.slice(start, start + count).map(entry => ({ ...entry, path: path.join(directory, entry.name) })),
    more: start + count < entries.length,
  };
};
