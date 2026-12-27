import { numberDiffLines, type NumberedDiffLine } from '../diff-line-numbers';

export type GitPatchFile = {
  path: string;
  previousPath?: string;
  status: 'Added' | 'Deleted' | 'Modified' | 'Renamed' | 'Copied';
  additions: number;
  deletions: number;
  binary: boolean;
  incomplete?: boolean;
  metadata: string;
  patch: string;
};

// Git quotes paths containing tabs, quotes or non-ASCII bytes. Decode the
// octal sequences as UTF-8 before using a path for display or highlighting.
function readPath(value: string) {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\' };
  return value.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\./g, part => {
    if (part.length === 2) return escapes[part[1]] ?? part;
    const bytes = part.slice(1).split('\\').map(byte => parseInt(byte, 8));
    return new TextDecoder().decode(Uint8Array.from(bytes));
  });
}

function headerPath(header: string, side: 'old' | 'new') {
  const match = (side === 'old' ? /^--- ([^\t\n]+)/m : /^\+\+\+ ([^\t\n]+)/m).exec(header);
  if (!match || match[1] === '/dev/null') return '';
  return readPath(match[1]).replace(/^[ab]\//, '');
}

function changeFile(chunk: string, fallback: string, untracked = false): GitPatchFile {
  const start = untracked ? 0 : chunk.search(/^@@+ /m);
  const header = start === -1 ? chunk : chunk.slice(0, start);
  const patch = start === -1 ? '' : chunk.slice(start);
  const rename = /^(rename|copy) from (.+)\n(?:rename|copy) to (.+)$/m.exec(header);
  const oldPath = rename ? readPath(rename[2]) : headerPath(header, 'old');
  const newPath = rename ? readPath(rename[3]) : headerPath(header, 'new');
  const other = /^diff --(?:cc|combined) (.+)$/m.exec(header);
  const pair = /^diff --git .+? ("b\/.*"|b\/.*)$/m.exec(header);
  const path = newPath || oldPath || fallback || (other && readPath(other[1]))
    || (pair && readPath(pair[1]).replace(/^b\//, '')) || 'File';
  const status = untracked || /^new file mode |^--- \/dev\/null$/m.test(header) ? 'Added'
    : /^deleted file mode |^\+\+\+ \/dev\/null$/m.test(header) ? 'Deleted'
    : rename ? (rename[1] === 'copy' ? 'Copied' : 'Renamed') : 'Modified';
  const metadata = header.split('\n').filter(line => /^(?:old mode |new mode |similarity index |dissimilarity index |Submodule )/.test(line)).join('\n');
  return {
    path, previousPath: oldPath && oldPath !== path ? oldPath : undefined, status,
    additions: patch.match(/^\+/gm)?.length ?? 0,
    deletions: patch.match(/^-/gm)?.length ?? 0,
    binary: /^(?:Binary files |GIT binary patch)/m.test(header),
    metadata, patch,
  };
}

/** The API returns a unified patch, optionally preceded by git show's
 * indented commit message and diffstat. Never count the stat or file headers
 * as changed lines. Combined merge hunks have several old coordinates, so
 * leave those intact in the original view instead of inventing line numbers. */
export function parseGitPatch(text: string, localPath = '', truncated = false) {
  const normalized = text.replace(/\r\n/g, '\n');
  const chunks = normalized.split(/^(?=diff --(?:git|combined|cc) )/m);
  const preamble = chunks[0]?.startsWith('diff --') ? '' : chunks.shift() || '';
  const message = /^commit [0-9a-f]+/i.test(preamble)
    ? (preamble.match(/\n\n((?:    [^\n]*(?:\n|$))+)/)?.[1] || '').replace(/^    /gm, '').trimEnd()
    : '';
  const files = chunks.map(chunk => changeFile(chunk, localPath));
  // Untracked files arrive as plus-prefixed lines without a hunk header.
  // The final empty split after a trailing newline is not a separate line.
  if (!files.length && localPath && normalized.startsWith('+')) {
    const added = normalized === '+' ? '' : normalized.replace(/\n\+$/, '');
    files.push(changeFile(added, localPath, true));
  }
  if (truncated && files.length) files[files.length - 1].incomplete = true;
  const combined = files.some(file => file.patch.startsWith('@@@'));
  // A file type change can be emitted as two patches with the same path.
  // A path-based picker cannot address both halves independently.
  const duplicatePaths = new Set(files.map(file => file.path)).size !== files.length;
  const additions = files.reduce((total, file) => total + file.additions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  return { files, message, additions, deletions, combined, duplicatePaths };
}

/** Only materialize rows for the file being read. */
export function gitPatchLines(patch: string): NumberedDiffLine[] {
  if (!patch) return [];
  const rows = patch.split('\n');
  if (rows.at(-1) === '') rows.pop();
  // The end-of-file marker consumes no lines on either side. Insert it
  // after numbering so a marker between a removal and addition keeps both coordinates.
  const markers = new Map<number, string>();
  const lines: NumberedDiffLine[] = [];
  for (const row of rows) {
    if (row.startsWith('\\')) {
      markers.set(lines.length, row);
      continue;
    }
    if (row.startsWith('@@')) {
      lines.push({ type: 'header', content: row, isGap: true });
      continue;
    }
    const type = row[0] === '+' ? 'added' : row[0] === '-' ? 'removed' : 'unchanged';
    lines.push({ type, content: row.slice(1) });
  }
  const numbered = numberDiffLines(lines, patch.startsWith('+') ? { newLine: 1 } : {});
  for (const [index, content] of [...markers].reverse()) numbered.splice(index, 0, { type: 'header', content, isGap: true });
  return numbered;
}
