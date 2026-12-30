/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import { THREAD_FIND_BLOCK_TAGS } from './block-tags';
import { findThreadSearchOccurrences } from './search';

export const THREAD_FIND_HIGHLIGHT_NAME = 'eterx-thread-find';
export const THREAD_FIND_ACTIVE_HIGHLIGHT_NAME = 'eterx-thread-find-active';

const THREAD_FIND_TEXT_SELECTOR = '[data-thread-find-text]';
const THREAD_FIND_IGNORE_SELECTOR = '[data-thread-find-ignore]';
const IGNORED_CONTENT = `${THREAD_FIND_IGNORE_SELECTOR}, [role="toolbar"]`;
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
    if (element?.matches(IGNORED_CONTENT)) {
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

export function findRunRange(run: FindRun, offset: number, length: number, previous?: Range): Range | null {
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

  const startOffset = domOffset(start, offset);
  const endOffset = domOffset(end, offset + length);
  if (previous && previous.startContainer === start.node && previous.startOffset === startOffset &&
      previous.endContainer === end.node && previous.endOffset === endOffset) return previous;
  const range = new Range();
  range.setStart(start.node, startOffset);
  range.setEnd(end.node, endOffset);
  return range;
}

function collectScopeRanges(scope: Element, query: string, previous?: ThreadFindRange[]): ThreadFindRange[] {
  const ranges: ThreadFindRange[] = [];
  let changed = false;
  for (const run of collectFindRuns(scope)) {
    for (const offset of findThreadSearchOccurrences(run.text, query)) {
      const prior = previous?.[ranges.length];
      const range = findRunRange(run, offset, query.length, prior?.range);
      if (!range) continue;
      if (prior && prior.range === range) ranges.push(prior);
      else {
        changed = true;
        ranges.push({ range });
      }
    }
  }
  return !changed && previous && previous.length === ranges.length ? previous : ranges;
}

function containsSearchScope(nodes: NodeList): boolean {
  for (const node of nodes) {
    if (node.nodeType !== 1) continue;
    const element = node as Element;
    if (element.matches(THREAD_FIND_TEXT_SELECTOR) || element.querySelector(THREAD_FIND_TEXT_SELECTOR)) return true;
  }
  return false;
}

/** One query in one mounted feed. A DOM Range stays valid in an untouched
 * message, but removing or moving its enclosing node can collapse it. */
export function createThreadFindIndex(container: HTMLElement, query: string) {
  const trimmed = query.trim();
  const byScope = new Map<Element, ThreadFindRange[]>();
  const dirty = new Set<Element>();
  let rebuild = true;
  let ranges: ThreadFindRange[] = [];

  const invalidate = (records: MutationRecord[]) => {
    for (const record of records) {
      if (rebuild) break;
      if (record.attributeName === 'data-thread-find-text') {
        rebuild = true;
        break;
      }
      const target = record.target.nodeType === 1 ? record.target as Element : record.target.parentElement;
      if (!target) continue;
      let scope = target.closest(THREAD_FIND_TEXT_SELECTOR);
      while (scope && !byScope.has(scope)) scope = scope.parentElement?.closest(THREAD_FIND_TEXT_SELECTOR) ?? null;
      if (scope) {
        if (dirty.has(scope)) continue;
        const ignored = target.closest(`svg, ${IGNORED_CONTENT}`);
        if (record.type !== 'attributes' && ignored && scope.contains(ignored)) continue;
        dirty.add(scope);
      } else if (record.type === 'childList' &&
          (containsSearchScope(record.removedNodes) || containsSearchScope(record.addedNodes))) {
        rebuild = true;
      }
    }
    return rebuild || dirty.size > 0;
  };

  const read = () => {
    if (!trimmed) return ranges;
    let changed = rebuild;
    if (rebuild) {
      byScope.clear();
      for (const scope of container.querySelectorAll(THREAD_FIND_TEXT_SELECTOR)) {
        if (!scope.parentElement?.closest(THREAD_FIND_TEXT_SELECTOR)) {
          byScope.set(scope, collectScopeRanges(scope, trimmed));
        }
      }
      rebuild = false;
    } else {
      for (const scope of dirty) {
        const previous = byScope.get(scope);
        const matches = collectScopeRanges(scope, trimmed, previous);
        if (matches === previous) continue;
        changed = true;
        byScope.set(scope, matches);
      }
    }
    dirty.clear();
    // Preserve document order and skip republishing all highlights when an
    // unrelated streaming answer still has no matches.
    if (changed) ranges = Array.from(byScope.values()).flat();
    return ranges;
  };

  return { read, invalidate };
}

export function collectThreadFindRanges(container: HTMLElement, query: string): ThreadFindRange[] {
  return createThreadFindIndex(container, query).read();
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

const highlightsByRanges = new WeakMap<ReadonlyArray<ThreadFindRange>, Highlight>();

export function applyCssHighlights(
  ranges: ReadonlyArray<ThreadFindRange>,
  activeIndex: number,
  previous?: ReadonlyArray<ThreadFindRange>,
): void {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') {
    return;
  }
  const registry = (CSS as any).highlights as Map<string, Highlight>;
  if (!ranges.length) {
    clearCssHighlights(previous);
    return;
  }
  let all = highlightsByRanges.get(ranges);
  if (!all) {
    all = new Highlight();
    for (const match of ranges) all.add(match.range);
    highlightsByRanges.set(ranges, all);
  }
  if (registry.get(THREAD_FIND_HIGHLIGHT_NAME) !== all) registry.set(THREAD_FIND_HIGHLIGHT_NAME, all);
  const active = ranges[activeIndex];
  if (active) {
    registry.set(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME, new Highlight(active.range));
  } else {
    registry.delete(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME);
  }
}

export function clearCssHighlights(expected?: ReadonlyArray<ThreadFindRange>): void {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return;
  const registry = (CSS as any).highlights as Map<string, Highlight>;
  // The highlight registry is shared by every conversation in a split view.
  if (expected && highlightsByRanges.get(expected) !== registry.get(THREAD_FIND_HIGHLIGHT_NAME)) return;
  registry.delete(THREAD_FIND_HIGHLIGHT_NAME);
  registry.delete(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME);
}
