/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

export interface DiffExcerptLine {
  readonly change: 'context' | 'add' | 'delete';
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  /** Where the row sits on each side, including the side it does not consume. */
  readonly oldPosition: number;
  readonly newPosition: number;
  readonly content: string;
}

export function diffChangeMarker(change: DiffExcerptLine['change']): string {
  if (change === 'add') return '+';
  if (change === 'delete') return '-';
  return ' ';
}

function diffRange(
  lines: ReadonlyArray<DiffExcerptLine>,
  side: 'old' | 'new',
): { start: number; count: number } {
  const [numberKey, positionKey] =
    side === 'old'
      ? (['oldLineNumber', 'oldPosition'] as const)
      : (['newLineNumber', 'newPosition'] as const);
  const count = lines.filter((line) => line[numberKey] !== null).length;
  const position = lines[0]?.[positionKey] ?? 1;
  // A side with no lines names the line before the change, as unified diffs do.
  return { start: count === 0 ? position - 1 : position, count };
}

/**
 * Formats selected diff rows as a valid unified diff excerpt. Disjoint hunks
 * each receive their own `@@` header to keep original line numbers intact.
 */
export function formatDiffExcerpt(lines: ReadonlyArray<DiffExcerptLine>): string {
  const runs: DiffExcerptLine[][] = [];
  let previous: DiffExcerptLine | undefined;
  for (const line of lines) {
    const run = runs.at(-1);
    if (
      !run ||
      !previous ||
      line.oldPosition !== previous.oldPosition + (previous.oldLineNumber === null ? 0 : 1) ||
      line.newPosition !== previous.newPosition + (previous.newLineNumber === null ? 0 : 1)
    ) {
      runs.push([line]);
    } else {
      run.push(line);
    }
    previous = line;
  }
  return runs
    .flatMap((run) => {
      const oldRange = diffRange(run, 'old');
      const newRange = diffRange(run, 'new');
      return [
        `@@ -${oldRange.start},${oldRange.count} +${newRange.start},${newRange.count} @@`,
        ...run.map((line) => `${diffChangeMarker(line.change)}${line.content}`),
      ];
    })
    .join('\n');
}
