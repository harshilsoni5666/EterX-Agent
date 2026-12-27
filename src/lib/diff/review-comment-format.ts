/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import { diffChangeMarker, formatDiffExcerpt, type DiffExcerptLine } from './diff-excerpt';

export type ReviewCommentLine = DiffExcerptLine;

export interface ReviewCommentTarget<Line extends ReviewCommentLine = ReviewCommentLine> {
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly filePath: string;
  readonly lines: ReadonlyArray<Line>;
  readonly startIndex: number;
  readonly endIndex: number;
}

export function getSelectedReviewCommentLines<Line extends ReviewCommentLine>(
  target: ReviewCommentTarget<Line>,
): ReadonlyArray<Line> {
  return target.lines.slice(target.startIndex, target.endIndex + 1);
}

export function getReviewUnifiedLineNumber(line: ReviewCommentLine): number | null {
  return line.newLineNumber ?? line.oldLineNumber;
}

export function formatReviewSelectedRangeLabel<Line extends ReviewCommentLine>(
  target: ReviewCommentTarget<Line>,
): string {
  const lines = getSelectedReviewCommentLines(target);
  const firstLine = lines[0];
  const lastLine = lines[lines.length - 1];
  if (!firstLine || !lastLine) return 'line';
  const firstNumber = getReviewUnifiedLineNumber(firstLine);
  const lastNumber = getReviewUnifiedLineNumber(lastLine);

  if (firstNumber === null || lastNumber === null || firstNumber > lastNumber) {
    return lines.length === 1 ? 'line' : `${lines.length} lines`;
  }

  const firstMarker = diffChangeMarker(firstLine.change).trim();
  const consistentMarker =
    lines.every((line) => line.change === firstLine.change) && firstMarker.length > 0
      ? diffChangeMarker(firstLine.change)
      : '';

  if (firstNumber === lastNumber) {
    return `${consistentMarker}${firstNumber}`;
  }
  return `${consistentMarker}${firstNumber} to ${consistentMarker}${lastNumber}`;
}

export function escapeReviewCommentAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeReviewCommentAttribute(value: string): string {
  return value
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

export function formatReviewCommentFence(language: string, contents: string): string {
  const longestBacktickRun = Math.max(
    0,
    ...Array.from(contents.matchAll(/`+/g), (match) => match[0].length),
  );
  const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1));
  return [`${fence}${language}`, contents.trimEnd(), fence].join('\n');
}

export interface SerializedReviewComment {
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly filePath: string;
  readonly rangeLabel: string;
  readonly text: string;
  readonly diff: string;
}

export function formatReviewCommentBlock(comment: SerializedReviewComment): string {
  return [
    [
      '<review_comment',
      ` sectionId="${escapeReviewCommentAttribute(comment.sectionId)}"`,
      ` sectionTitle="${escapeReviewCommentAttribute(comment.sectionTitle)}"`,
      ` filePath="${escapeReviewCommentAttribute(comment.filePath)}"`,
      ` rangeLabel="${escapeReviewCommentAttribute(comment.rangeLabel)}"`,
      '>',
    ].join(''),
    comment.text.trim(),
    formatReviewCommentFence('diff', comment.diff),
    '</review_comment>',
  ].join('\n');
}

export function formatReviewCommentContext<Line extends ReviewCommentLine>(
  target: ReviewCommentTarget<Line>,
  comment: string,
): string {
  return formatReviewCommentBlock({
    sectionId: target.sectionId,
    sectionTitle: target.sectionTitle,
    filePath: target.filePath,
    rangeLabel: formatReviewSelectedRangeLabel(target),
    text: comment,
    diff: formatDiffExcerpt(getSelectedReviewCommentLines(target)),
  });
}

export type ParsedUserMessageSegment =
  | { kind: 'text'; text: string }
  | { kind: 'review_comment'; comment: SerializedReviewComment };

const REVIEW_COMMENT_BLOCK_RE =
  /<review_comment\s+([^>]*?)>\r?\n([\s\S]*?)\r?\n<\/review_comment>/g;

function readAttr(attrs: string, name: string): string {
  const match = new RegExp(`${name}="([^"]*)"`).exec(attrs);
  return match ? unescapeReviewCommentAttribute(match[1]) : '';
}

function splitCommentAndDiff(body: string): { text: string; diff: string } {
  const lines = body.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const closeMatch = /^(`{3,})$/.exec(lines[i].trim());
    if (!closeMatch) continue;
    const fence = closeMatch[1];
    for (let j = i - 1; j >= 0; j -= 1) {
      if (lines[j].trim() === `${fence}diff` || lines[j].trim() === fence) {
        return {
          text: lines.slice(0, j).join('\n').trim(),
          diff: lines.slice(j + 1, i).join('\n'),
        };
      }
    }
  }
  return { text: body.trim(), diff: '' };
}

/**
 * Splits a user prompt into plain text segments and `<review_comment>` cards
 * so sent review feedback never shows raw XML tags in the chat feed.
 */
export function parseUserMessageReviewComments(input: string): ParsedUserMessageSegment[] {
  if (!input.includes('<review_comment ')) return [{ kind: 'text', text: input }];
  const segments: ParsedUserMessageSegment[] = [];
  let lastIndex = 0;
  for (const match of input.matchAll(REVIEW_COMMENT_BLOCK_RE)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      const before = input.slice(lastIndex, index).trim();
      if (before) segments.push({ kind: 'text', text: before });
    }
    const attrs = match[1];
    const { text, diff } = splitCommentAndDiff(match[2]);
    segments.push({
      kind: 'review_comment',
      comment: {
        sectionId: readAttr(attrs, 'sectionId'),
        sectionTitle: readAttr(attrs, 'sectionTitle') || 'Review comment',
        filePath: readAttr(attrs, 'filePath'),
        rangeLabel: readAttr(attrs, 'rangeLabel'),
        text,
        diff,
      },
    });
    lastIndex = index + match[0].length;
  }
  if (lastIndex < input.length) {
    const after = input.slice(lastIndex).trim();
    if (after) segments.push({ kind: 'text', text: after });
  }
  return segments.length ? segments : [{ kind: 'text', text: input }];
}
