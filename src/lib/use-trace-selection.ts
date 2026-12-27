'use client';

import { useMemo, useRef } from 'react';

/** Unrelated stream rows must not invalidate a workspace's derived data. */
export function useTraceSelection<T>(logs: T[], include: (log: T) => boolean): T[] {
  const previous = useRef<T[]>([]);
  return useMemo(() => {
    const prior = previous.current;
    let count = 0;
    let next: T[] | undefined;
    for (const log of logs) {
      if (!include(log)) continue;
      if (!next && (count >= prior.length || log !== prior[count])) next = prior.slice(0, count);
      next?.push(log);
      count++;
    }
    if (!next && count === prior.length) return prior;
    return previous.current = next ?? prior.slice(0, count);
  }, [logs, include]);
}
