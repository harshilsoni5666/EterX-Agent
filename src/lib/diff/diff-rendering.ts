/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import { parsePatchFiles, type FileDiffMetadata } from '@pierre/diffs';
import { workspaceChatDiffLines } from '../workspace-review-data';
import type { FilePanelProps } from '../../components/chat/file-panel';

function isPlaceholderGap(line: { isGap?: boolean; skipped?: number; content: string }): boolean {
  return Boolean(
    line.isGap &&
      !line.skipped &&
      /^(?:Changed section|Next change)?$/i.test(String(line.content || '').trim()),
  );
}

const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;
const SECONDARY_HASH_SEED = 0x9e3779b9;
const SECONDARY_HASH_MULTIPLIER = 0x85ebca6b;

export function fnv1a32(
  input: string,
  seed = FNV_OFFSET_BASIS_32,
  multiplier = FNV_PRIME_32,
): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, multiplier) >>> 0;
  }
  return hash >>> 0;
}

export function buildPatchCacheKey(patch: string, scope = 'workspace-review'): string {
  const primary = fnv1a32(patch, FNV_OFFSET_BASIS_32, FNV_PRIME_32).toString(36);
  const secondary = fnv1a32(patch, SECONDARY_HASH_SEED, SECONDARY_HASH_MULTIPLIER).toString(36);
  return `${scope}:${patch.length}:${primary}:${secondary}`;
}

export interface DiffLineStat {
  additions: number;
  deletions: number;
}

export function getDiffLineStat(files: ReadonlyArray<FileDiffMetadata>): DiffLineStat {
  return files.reduce<DiffLineStat>(
    (total, file) => {
      for (const hunk of file.hunks) {
        total.additions += hunk.additionLines;
        total.deletions += hunk.deletionLines;
      }
      return total;
    },
    { additions: 0, deletions: 0 },
  );
}

export function resolveFileDiffPath(fileDiff: FileDiffMetadata): string {
  return fileDiff.name || fileDiff.prevName || '';
}

export function resolveFileDiffPreviousPath(fileDiff: FileDiffMetadata): string {
  return fileDiff.prevName ?? fileDiff.name ?? '';
}

export function buildFileDiffIdentityKey(fileDiff: FileDiffMetadata): string {
  return `${resolveFileDiffPreviousPath(fileDiff)}\u0000${resolveFileDiffPath(fileDiff)}\u0000${fileDiff.type}`;
}

function hashFileDiffPart(hash: number, value: string | number | boolean | undefined): number {
  const serialized = value === undefined ? 'undefined' : String(value);
  const withLength = fnv1a32(`${typeof value}:${serialized.length}:`, hash);
  return fnv1a32(serialized, withLength);
}

export function buildFileDiffContentVersion(fileDiff: FileDiffMetadata): number {
  let hash = FNV_OFFSET_BASIS_32;
  const append = (value: string | number | boolean | undefined) => {
    hash = hashFileDiffPart(hash, value);
  };
  append(fileDiff.name);
  append(fileDiff.prevName);
  append(fileDiff.lang);
  append(fileDiff.newObjectId);
  append(fileDiff.prevObjectId);
  append(fileDiff.mode);
  append(fileDiff.prevMode);
  append(fileDiff.type);
  append(fileDiff.isPartial);
  append(fileDiff.splitLineCount);
  append(fileDiff.unifiedLineCount);
  for (const line of fileDiff.additionLines) append(line);
  for (const line of fileDiff.deletionLines) append(line);
  for (const hunk of fileDiff.hunks) {
    append(hunk.collapsedBefore);
    append(hunk.additionStart);
    append(hunk.additionCount);
    append(hunk.additionLines);
    append(hunk.additionLineIndex);
    append(hunk.deletionStart);
    append(hunk.deletionCount);
    append(hunk.deletionLines);
    append(hunk.deletionLineIndex);
    append(hunk.hunkContext);
    append(hunk.hunkSpecs);
    append(hunk.splitLineStart);
    append(hunk.splitLineCount);
    append(hunk.unifiedLineStart);
    append(hunk.unifiedLineCount);
    append(hunk.noEOFCRAdditions);
    append(hunk.noEOFCRDeletions);
  }
  return hash;
}

const fileEntryCache = new WeakMap<
  FileDiffMetadata,
  { fileDiff: FileDiffMetadata; fileKey: string; fileVersion: number }
>();

export function buildFileDiffEntries(files: ReadonlyArray<FileDiffMetadata>) {
  const occurrences = new Map<string, number>();
  return files.map((fileDiff) => {
    let entry = fileEntryCache.get(fileDiff);
    if (!entry) {
      entry = {
        fileDiff,
        fileKey: buildFileDiffIdentityKey(fileDiff),
        fileVersion: buildFileDiffContentVersion(fileDiff),
      };
      fileEntryCache.set(fileDiff, entry);
    }
    const occurrence = occurrences.get(entry.fileKey) ?? 0;
    occurrences.set(entry.fileKey, occurrence + 1);
    return occurrence === 0 ? entry : { ...entry, fileKey: `${entry.fileKey}\u0000${occurrence}` };
  });
}

function normalizeGitPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Parses a raw unified Git patch string into `@pierre/diffs` metadata.
 */
export function parseUnifiedPatch(
  patch: string,
  cacheScope = 'workspace-review',
): FileDiffMetadata[] {
  if (!patch || !patch.trim()) return [];
  if (/^Binary files .* differ$/m.test(patch)) return [];
  try {
    const parsed = parsePatchFiles(patch, { cacheKeyPrefix: buildPatchCacheKey(patch, cacheScope) });
    const files: FileDiffMetadata[] = [];
    for (const group of parsed) {
      for (const file of group.files) {
        if (file.hunks.length > 0) files.push(file);
      }
    }
    return files;
  } catch {
    return [];
  }
}

/**
 * Converts EterX's recorded chat-scope diff evidence into `FileDiffMetadata`
 * strictly from the owning edit's recorded diff lines and after-snapshot —
 * never reading the current working tree on disk.
 */
export function recordedEditToFileDiffMetadata(
  file: FilePanelProps & { status?: string; relativePath?: string },
  loadFull: boolean,
  cacheScope = 'chat-review',
): FileDiffMetadata | null {
  const lines = workspaceChatDiffLines(file, loadFull).filter(
    (line) => !isPlaceholderGap(line),
  );
  if (!lines.length) return null;

  const displayPath = normalizeGitPath(file.relativePath || file.filepath || file.filename || 'file');
  const hunks: string[] = [];
  let bucket: typeof lines = [];

  const flushBucket = () => {
    if (!bucket.length) return;
    const oldLines = bucket.filter((l) => l.type !== 'added');
    const newLines = bucket.filter((l) => l.type !== 'removed');
    const oldStart =
      oldLines.find((l) => typeof l.oldLine === 'number')?.oldLine ?? (file.status === 'A' ? 0 : 1);
    const newStart =
      newLines.find((l) => typeof l.newLine === 'number')?.newLine ?? (file.status === 'D' ? 0 : 1);
    const header = `@@ -${oldLines.length ? oldStart : Math.max(0, oldStart)},${oldLines.length} +${newLines.length ? newStart : Math.max(0, newStart)},${newLines.length} @@`;
    const body = bucket.map((line) => {
      const prefix = line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' ';
      return `${prefix}${line.content.replace(/\r$/, '')}`;
    });
    hunks.push([header, ...body].join('\n'));
    bucket = [];
  };

  for (const line of lines) {
    if (line.isGap) {
      flushBucket();
      continue;
    }
    if (line.type === 'context' && /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line.content)) {
      flushBucket();
      continue;
    }
    bucket.push(line);
  }
  flushBucket();
  if (!hunks.length) return null;

  const isAdded = file.status === 'A';
  const isDeleted = file.status === 'D';
  const patch = [
    `diff --git a/${displayPath} b/${displayPath}`,
    isAdded ? 'new file mode 100644' : isDeleted ? 'deleted file mode 100644' : null,
    `--- ${isAdded ? '/dev/null' : `a/${displayPath}`}`,
    `+++ ${isDeleted ? '/dev/null' : `b/${displayPath}`}`,
    ...hunks,
    '',
  ]
    .filter((item): item is string => item !== null)
    .join('\n');

  const files = parseUnifiedPatch(patch, cacheScope);
  if (!files.length) return null;
  const parsed = files[0];
  return {
    ...parsed,
    name: displayPath,
    prevName: isAdded ? undefined : displayPath,
  };
}

/**
 * Shadow-DOM CSS overrides mapping EterX's existing `--diff-{light,dark}-*`
 * palette variables and `--ui-contrast-boost` straight into `@pierre/diffs`.
 */
export const DIFF_SURFACE_THEME_UNSAFE_CSS = `
[data-diffs-header],
[data-diff],
[data-file],
[data-error-wrapper],
[data-virtualizer-buffer] {
  --diffs-header-font-family: var(--font-sans, ui-sans-serif, system-ui, sans-serif) !important;
  --diffs-font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace) !important;
  --diffs-bg: light-dark(#FFFFFF, #141413) !important;
  --diffs-light-bg: #FFFFFF !important;
  --diffs-dark-bg: #141413 !important;
  --diffs-token-light-bg: transparent;
  --diffs-token-dark-bg: transparent;

  --diffs-bg-context-override: light-dark(#FAFAFA, #161615);
  --diffs-bg-hover-override: light-dark(#F3F3F2, #1F1F1E);
  --diffs-bg-separator-override: light-dark(#F4F4F3, #191918);
  --diffs-bg-buffer-override: light-dark(#EFEFED, #1B1B1A);

  --diffs-addition-base: light-dark(var(--diff-light-added, #087536), var(--diff-dark-added, #00D26A));
  --diffs-deletion-base: light-dark(var(--diff-light-removed, #CB302B), var(--diff-dark-removed, #FF514D));

  --diffs-bg-addition-override: light-dark(var(--diff-light-added-bg, #E4F4E6), var(--diff-dark-added-bg, #1B301E));
  --diffs-bg-addition-number-override: light-dark(var(--diff-light-added-gutter, #CDEACF), var(--diff-dark-added-gutter, #122518));
  --diffs-bg-addition-hover-override: light-dark(
    color-mix(in srgb, #FFFFFF 82%, var(--diff-light-added, #087536)),
    color-mix(in srgb, #141413 80%, var(--diff-dark-added, #00D26A))
  );
  --diffs-bg-addition-emphasis: light-dark(var(--diff-light-added-word, #A8DDB2), var(--diff-dark-added-word, #286D3880));

  --diffs-bg-deletion-override: light-dark(var(--diff-light-removed-bg, #FCE8E6), var(--diff-dark-removed-bg, #3B1D1B));
  --diffs-bg-deletion-number-override: light-dark(var(--diff-light-removed-gutter, #F7D4D0), var(--diff-dark-removed-gutter, #301513));
  --diffs-bg-deletion-hover-override: light-dark(
    color-mix(in srgb, #FFFFFF 82%, var(--diff-light-removed, #CB302B)),
    color-mix(in srgb, #141413 80%, var(--diff-dark-removed, #FF514D))
  );
  --diffs-bg-deletion-emphasis: light-dark(var(--diff-light-removed-word, #F5B9B3), var(--diff-dark-removed-word, #AF383C70));

  background-color: var(--diffs-bg) !important;
  color: light-dark(#1A1A19, #E8E5DF) !important;
}

/* Split-wrap virtualizer drift fix: prevent 1fr automatic minimum from resizing
   columns as mounted rows change during scroll. */
[data-diff-type="split"][data-overflow="wrap"] {
  --diffs-code-grid: var(--diffs-grid-number-column-width) minmax(0, 1fr);
}

:host {
  --diffs-bg-search-match-override: light-dark(#ff963288, #ff963266);
  --diffs-bg-search-match-current-override: light-dark(#2563eb44, #60a5fa44);
  --diffs-fg-search-match-override: currentColor;
}

[data-diffs-header] {
  position: sticky !important;
  top: 0;
  z-index: 4;
  border-bottom-color: light-dark(rgba(0,0,0,0.06), rgba(255,255,255,0.06)) !important;
  align-items: center !important;
  height: 32px !important;
  min-height: 32px !important;
  padding-block: 0 !important;
  padding-inline: 8px 12px !important;
}

[data-change-icon="new"] {
  color: light-dark(var(--diff-light-added, #087536), var(--diff-dark-added, #00D26A)) !important;
}
[data-change-icon="deleted"] {
  color: light-dark(var(--diff-light-removed, #CB302B), var(--diff-dark-removed, #FF514D)) !important;
}
`;
