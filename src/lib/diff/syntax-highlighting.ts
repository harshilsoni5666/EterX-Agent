/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import {
  getSharedHighlighter,
  type DiffsHighlighter,
  type HighlighterTypes,
  type SupportedLanguages,
} from '@pierre/diffs';

/** Dual theme names passed to both workers and inline highlighters. */
export const DIFF_THEME_NAMES = {
  light: 'pierre-light',
  dark: 'pierre-dark',
} as const;

/**
 * Highlights' hand-written WASM lexers tokenize large files 10-40x faster than
 * Shiki's JS regex engine and avoid catastrophic backtracking.
 */
export const PREFERRED_HIGHLIGHTER: HighlighterTypes = 'highlights';

const highlighterPromiseCache = new Map<string, Promise<DiffsHighlighter>>();

export function getSyntaxHighlighterPromise(language: string): Promise<DiffsHighlighter> {
  const cached = highlighterPromiseCache.get(language);
  if (cached) return cached;

  const promise = getSharedHighlighter({
    themes: Object.values(DIFF_THEME_NAMES),
    langs: [language as SupportedLanguages],
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
  }).catch((error) => {
    if (language === 'text') {
      highlighterPromiseCache.delete(language);
      throw error;
    }
    return getSyntaxHighlighterPromise('text');
  });
  highlighterPromiseCache.set(language, promise);
  return promise;
}
