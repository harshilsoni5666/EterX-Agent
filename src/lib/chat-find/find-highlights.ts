/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import { THREAD_FIND_BLOCK_TAGS } from './block-tags';
import { findThreadSearchOccurrences } from './search';

export const THREAD_FIND_HIGHLIGHT_NAME = 'eterx-thread-find';
export const THREAD_FIND_ACTIVE_HIGHLIGHT_NAME = 'eterx-thread-find-active';

const THREAD_FIND_TEXT_SELECTOR = '[data-thread-find-text]';
const THREAD_FIND_IGNORE_SELECTOR = '[data-thread-find-ignore]';
const FOLD_SELECTOR = '[hidden], [data-thread-find-fold]';

export interface ThreadFindRange {
  readonly range: Range;
}

interface FindRunNode {
  readonly node: Node;
  readonly start: number;
  readonly end: number;
  readonly crlf: boolean;
}

export interface FindRun {
  readonly text: string;
  readonly nodes: readonly FindRunNode[];
}

export function collectFindRuns(scope: Element): FindRun[] {
  const runs: FindRun[] = [];
  let text = '';
  let nodes: FindRunNode[] = [];
  const flush = () => {
    if (nodes.length > 0) runs.push({ text, nodes });
    text = '';
    nodes = [];
  };
  const visit = (node: Node, inPre = false) => {
    const element = node.nodeType === 1 ? (node as Element) : null;
    if (element?.matches('svg')) return;
    if (element?.matches(`${THREAD_FIND_IGNORE_SELECTOR}, [role="toolbar"]`)) {
      flush();
      return;
    }
    const tag = element?.tagName.toLowerCase() ?? '';
    const block = THREAD_FIND_BLOCK_TAGS.has(tag);
    if (block) flush();
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? '';
      const start = text.length;
      text += inPre ? value : value.replace(/\r?\n/g, ' ');
      nodes.push({ node, start, end: text.length, crlf: !inPre && value.includes('\r\n') });
    }
    for (const child of node.childNodes) visit(child, inPre || tag === 'pre');
    if (block) flush();
  };
  visit(scope);
  flush();
  return runs;
}

export function findRunRange(run: FindRun, offset: number, length: number): Range | null {
  const { nodes } = run;
  const nodeAt = (position: number, from: number, inclusive: boolean) => {
    let low = from;
    let high = nodes.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const { end } = nodes[mid];
      if (inclusive ? end >= position : end > position) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const startIndex = nodeAt(offset, 0, false);
  const start = nodes[startIndex];
  const end = nodes[nodeAt(offset + length, startIndex, true)];
  if (!start || !end) return null;

  const domOffset = (entry: FindRunNode, position: number) => {
    let raw = position - entry.start;
    if (!entry.crlf) return raw;
    const value = entry.node.nodeValue ?? '';
    for (let index = value.indexOf('\r\n'); index !== -1 && index < raw; ) {
      raw += 1;
      index = value.indexOf('\r\n', index + 2);
    }
    return raw;
  };

  const range = new Range();
  range.setStart(start.node, domOffset(start, offset));
  range.setEnd(end.node, domOffset(end, offset + length));
  return range;
}

export function collectThreadFindRanges(container: HTMLElement, query: string): ThreadFindRange[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const ranges: ThreadFindRange[] = [];
  for (const scope of container.querySelectorAll(THREAD_FIND_TEXT_SELECTOR)) {
    if (scope.parentElement?.closest(THREAD_FIND_TEXT_SELECTOR)) continue;
    for (const run of collectFindRuns(scope)) {
      for (const offset of findThreadSearchOccurrences(run.text, trimmed)) {
        const range = findRunRange(run, offset, trimmed.length);
        if (range) ranges.push({ range });
      }
    }
  }
  return ranges;
}

export function revealFolded(range: Range, container: HTMLElement): boolean {
  let revealed = false;
  for (
    let fold = range.startContainer.parentElement?.closest(FOLD_SELECTOR);
    fold && container.contains(fold);
    fold = fold.parentElement?.closest(FOLD_SELECTOR)
  ) {
    if (
      fold.hasAttribute('hidden') ||
      range.getBoundingClientRect().bottom > fold.getBoundingClientRect().bottom
    ) {
      fold.dispatchEvent(new Event('beforematch', { bubbles: false }));
      revealed = true;
    }
  }
  return revealed;
}

export function applyCssHighlights(
  ranges: ReadonlyArray<ThreadFindRange>,
  activeIndex: number,
): void {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') {
    return;
  }
  const registry = (CSS as any).highlights as Map<string, Highlight>;
  if (!ranges.length) {
    registry.delete(THREAD_FIND_HIGHLIGHT_NAME);
    registry.delete(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME);
    return;
  }
  const all = new Highlight(...ranges.map((item) => item.range));
  registry.set(THREAD_FIND_HIGHLIGHT_NAME, all);
  const active = ranges[activeIndex];
  if (active) {
    registry.set(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME, new Highlight(active.range));
  } else {
    registry.delete(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME);
  }
}

export function clearCssHighlights(): void {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return;
  const registry = (CSS as any).highlights as Map<string, Highlight>;
  registry.delete(THREAD_FIND_HIGHLIGHT_NAME);
  registry.delete(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME);
}
