import { isFeedTurnBoundary } from './chat-feed-lifecycle';

/**
 * Retain the same boundary-aware suffix used by live and persisted chat traces
 * without allocating a Set and sorting every retained index on each trim.
 */
export function trimTraceRowsWithBoundary<T>(
  rows: T[],
  limit: number,
  getTrace: (row: T) => unknown = row => row,
  onDrop?: (row: T) => void,
): T[] {
  if (!Array.isArray(rows) || rows.length <= limit) return rows;

  const traceAt = (index: number): any => getTrace(rows[index]);
  let firstUserBoundaryIndex = -1;
  for (let index = 0; index < rows.length; index += 1) {
    if (traceAt(index)?.type === 'user_action') {
      firstUserBoundaryIndex = index;
      break;
    }
  }

  let remaining = Math.max(0, limit - (firstUserBoundaryIndex >= 0 ? 1 : 0));
  let suffixStart = rows.length;
  let owningBoundaryIndex = -1;
  let segmentEnd = rows.length - 1;

  while (segmentEnd >= 0 && remaining > 0) {
    let boundaryIndex = -1;
    for (let index = segmentEnd; index >= 0; index -= 1) {
      if (isFeedTurnBoundary(traceAt(index))) {
        boundaryIndex = index;
        break;
      }
    }

    if (boundaryIndex >= 0 && boundaryIndex !== firstUserBoundaryIndex) {
      remaining -= 1;
      if (remaining <= 0) {
        if (boundaryIndex + 1 === suffixStart) suffixStart = boundaryIndex;
        else owningBoundaryIndex = boundaryIndex;
        break;
      }
    }

    const contentStart = boundaryIndex >= 0 ? boundaryIndex + 1 : 0;
    const availableContent = Math.max(0, segmentEnd - contentStart + 1);
    const contentToKeep = Math.min(remaining, availableContent);
    const retainedContentStart = segmentEnd - contentToKeep + 1;
    if (contentToKeep > 0) suffixStart = retainedContentStart;
    remaining -= contentToKeep;

    if (boundaryIndex >= 0) {
      if (boundaryIndex + 1 === suffixStart) suffixStart = boundaryIndex;
      else if (boundaryIndex !== firstUserBoundaryIndex) owningBoundaryIndex = boundaryIndex;
    }

    segmentEnd = boundaryIndex >= 0 ? boundaryIndex - 1 : -1;
  }

  const outlierIndexes = [firstUserBoundaryIndex, owningBoundaryIndex]
    .filter((index, position, indexes) =>
      index >= 0 && index < suffixStart && indexes.indexOf(index) === position
    )
    .sort((left, right) => left - right);

  // The first request and the owning boundary can survive outside the
  // suffix. Report only rows that really left the live lookup indexes.
  if (onDrop) {
    for (let i = 0; i < suffixStart; i++) {
      if (i !== firstUserBoundaryIndex && i !== owningBoundaryIndex) onDrop(rows[i]);
    }
  }
  const retained = rows.slice(suffixStart);
  if (outlierIndexes.length > 0) {
    retained.unshift(...outlierIndexes.map(index => rows[index]));
  }
  return retained;
}
