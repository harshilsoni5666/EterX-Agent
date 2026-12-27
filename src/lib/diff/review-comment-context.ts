/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import type { FileDiffMetadata, SelectedLineRange, SelectionSide } from '@pierre/diffs';
import { diffChangeMarker, formatDiffExcerpt, type DiffExcerptLine } from './diff-excerpt';
import { formatReviewSelectedRangeLabel } from './review-comment-format';

export interface ReviewCommentSelection {
  readonly start: number;
  readonly side: 'additions' | 'deletions';
  readonly end: number;
  readonly endSide: 'additions' | 'deletions';
}

export interface ReviewCommentContext {
  readonly id: string;
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly filePath: string;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly rangeLabel: string;
  readonly text: string;
  readonly diff: string;
  readonly fenceLanguage?: string;
  readonly selection?: ReviewCommentSelection;
}

export function inferReviewCommentFenceLanguage(filePath: string): string {
  const normalizedPath = filePath.replaceAll('\\', '/');
  const fileName = normalizedPath.slice(normalizedPath.lastIndexOf('/') + 1).toLowerCase();
  const extensionIndex = fileName.lastIndexOf('.');
  if (extensionIndex > 0 && extensionIndex < fileName.length - 1) {
    return fileName.slice(extensionIndex + 1);
  }
  if (fileName.startsWith('.') && fileName.length > 1) {
    return fileName.slice(1);
  }
  return 'text';
}

function stripTrailingNewline(value: string): string {
  return value.endsWith('\n') ? value.slice(0, -1) : value;
}

function buildDiffReviewLines(fileDiff: FileDiffMetadata): ReadonlyArray<DiffExcerptLine> {
  const rows: DiffExcerptLine[] = [];
  for (const hunk of fileDiff.hunks) {
    let oldLine = hunk.deletionStart;
    let newLine = hunk.additionStart;
    let deletionIdx = hunk.deletionLineIndex;
    let additionIdx = hunk.additionLineIndex;

    for (const content of hunk.hunkContent) {
      if (content.type === 'context') {
        for (let i = 0; i < content.lines; i += 1) {
          const text = stripTrailingNewline(fileDiff.additionLines[additionIdx + i] ?? '');
          rows.push({
            change: 'context',
            oldLineNumber: oldLine,
            newLineNumber: newLine,
            oldPosition: oldLine,
            newPosition: newLine,
            content: text,
          });
          oldLine += 1;
          newLine += 1;
        }
        deletionIdx += content.lines;
        additionIdx += content.lines;
      } else {
        for (let i = 0; i < content.deletions; i += 1) {
          const text = stripTrailingNewline(fileDiff.deletionLines[deletionIdx + i] ?? '');
          rows.push({
            change: 'delete',
            oldLineNumber: oldLine,
            newLineNumber: null,
            oldPosition: oldLine,
            newPosition: newLine,
            content: text,
          });
          oldLine += 1;
        }
        for (let i = 0; i < content.additions; i += 1) {
          const text = stripTrailingNewline(fileDiff.additionLines[additionIdx + i] ?? '');
          rows.push({
            change: 'add',
            oldLineNumber: null,
            newLineNumber: newLine,
            oldPosition: oldLine,
            newPosition: newLine,
            content: text,
          });
          newLine += 1;
        }
        deletionIdx += content.deletions;
        additionIdx += content.additions;
      }
    }
  }
  return rows;
}

function lineIndexForSelection(
  rows: ReadonlyArray<DiffExcerptLine>,
  lineNumber: number,
  side: SelectionSide,
): number {
  const preferOld = side === 'deletions';
  const exact = rows.findIndex((row) =>
    preferOld ? row.oldLineNumber === lineNumber : row.newLineNumber === lineNumber,
  );
  if (exact >= 0) return exact;
  return rows.findIndex((row) =>
    preferOld ? row.newLineNumber === lineNumber : row.oldLineNumber === lineNumber,
  );
}

function normalizeSelectionSide(side: SelectionSide | undefined): 'additions' | 'deletions' {
  return side === 'deletions' ? 'deletions' : 'additions';
}

export function buildDiffReviewComment(input: {
  id: string;
  sectionId: string;
  sectionTitle: string;
  filePath: string;
  fileDiff: FileDiffMetadata;
  range: SelectedLineRange;
  text: string;
}): ReviewCommentContext | null {
  const rows = buildDiffReviewLines(input.fileDiff);
  if (!rows.length) return null;

  const startSide = normalizeSelectionSide(input.range.side);
  const endSide = normalizeSelectionSide(input.range.endSide ?? input.range.side);
  const startIdx = lineIndexForSelection(rows, input.range.start, startSide);
  const endIdx = lineIndexForSelection(rows, input.range.end, endSide);
  if (startIdx < 0 || endIdx < 0) return null;

  const first = Math.min(startIdx, endIdx);
  const last = Math.max(startIdx, endIdx);
  const selected = rows.slice(first, last + 1);
  if (!selected.length) return null;

  const startRow = rows[first];
  const endRow = rows[last];
  const resolvedStartSide: 'additions' | 'deletions' =
    startRow.change === 'delete' ? 'deletions' : 'additions';
  const resolvedEndSide: 'additions' | 'deletions' =
    endRow.change === 'delete' ? 'deletions' : 'additions';
  const resolvedStart =
    resolvedStartSide === 'deletions' ? (startRow.oldLineNumber ?? input.range.start) : (startRow.newLineNumber ?? input.range.start);
  const resolvedEnd =
    resolvedEndSide === 'deletions' ? (endRow.oldLineNumber ?? input.range.end) : (endRow.newLineNumber ?? input.range.end);

  const rangeLabel = formatReviewSelectedRangeLabel({
    sectionId: input.sectionId,
    sectionTitle: input.sectionTitle,
    filePath: input.filePath,
    lines: rows,
    startIndex: first,
    endIndex: last,
  });

  return {
    id: input.id,
    sectionId: input.sectionId,
    sectionTitle: input.sectionTitle,
    filePath: input.filePath,
    startIndex: first,
    endIndex: last,
    rangeLabel,
    text: input.text.trim(),
    diff: formatDiffExcerpt(selected),
    fenceLanguage: 'diff',
    selection: {
      start: resolvedStart,
      side: resolvedStartSide,
      end: resolvedEnd,
      endSide: resolvedEndSide,
    },
  };
}

export function restoreDiffReviewCommentRange(
  fileDiff: FileDiffMetadata,
  comment: ReviewCommentContext,
): SelectedLineRange | null {
  if (comment.selection) {
    const rows = buildDiffReviewLines(fileDiff);
    const startOk = lineIndexForSelection(rows, comment.selection.start, comment.selection.side) >= 0;
    const endOk = lineIndexForSelection(rows, comment.selection.end, comment.selection.endSide) >= 0;
    if (startOk && endOk) {
      return {
        start: comment.selection.start,
        side: comment.selection.side,
        end: comment.selection.end,
        endSide: comment.selection.endSide,
      };
    }
  }
  const rows = buildDiffReviewLines(fileDiff);
  const first = rows[comment.startIndex];
  const last = rows[comment.endIndex];
  if (!first || !last) return null;
  const startSide: 'additions' | 'deletions' = first.change === 'delete' ? 'deletions' : 'additions';
  const endSide: 'additions' | 'deletions' = last.change === 'delete' ? 'deletions' : 'additions';
  const start = startSide === 'deletions' ? first.oldLineNumber : first.newLineNumber;
  const end = endSide === 'deletions' ? last.oldLineNumber : last.newLineNumber;
  if (start === null || end === null) return null;
  return { start, side: startSide, end, endSide };
}

export function formatShortReviewRangeLabel(rangeLabel: string): string {
  return rangeLabel ? `${diffChangeMarker('context').trim()}${rangeLabel}` : 'lines';
}
