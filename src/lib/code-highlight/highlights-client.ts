'use client';

/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import { LRUCache } from '../lru-cache';
import {
  createHighlightCacheKey,
  estimateHighlightedTokensSize,
  highlighterLanguageOf,
} from './code-block-logic';

export type HighlightTheme = 'light' | 'dark';
export type HighlightToken = { readonly text: string; readonly color?: string; readonly fontStyle?: number };
export type HighlightLine = ReadonlyArray<HighlightToken>;
export type HighlightLines = ReadonlyArray<HighlightLine>;
export type DualHighlightToken = { text: string; light: string; dark: string };
export type DualHighlightLines = DualHighlightToken[][];

const THEME_NAMES: Record<HighlightTheme, string> = {
  light: 'pierre-light',
  dark: 'pierre-dark',
};

const MAX_CACHE_ENTRIES = 500;
const MAX_CACHE_MEMORY_BYTES = 50 * 1024 * 1024;
const tokenCache = new LRUCache<HighlightLines>(MAX_CACHE_ENTRIES, MAX_CACHE_MEMORY_BYTES);

type PierreModule = typeof import('@pierre/diffs');
type DiffsHighlighter = Awaited<ReturnType<PierreModule['getSharedHighlighter']>>;

let pierreModulePromise: Promise<PierreModule> | null = null;
const highlighterPromises = new Map<string, Promise<DiffsHighlighter>>();

function loadPierreModule(): Promise<PierreModule> {
  pierreModulePromise ??= import('@pierre/diffs');
  return pierreModulePromise;
}

export function getHighlightsInstance(language: string): Promise<DiffsHighlighter> {
  const lang = highlighterLanguageOf(language);
  const cached = highlighterPromises.get(lang);
  if (cached) return cached;

  const promise = loadPierreModule()
    .then(({ getSharedHighlighter }) =>
      getSharedHighlighter({
        themes: Object.values(THEME_NAMES),
        langs: [lang as any],
        preferredHighlighter: 'highlights',
      }),
    )
    .catch((error) => {
      if (lang === 'text') {
        highlighterPromises.delete(lang);
        throw error;
      }
      return getHighlightsInstance('text');
    });

  highlighterPromises.set(lang, promise);
  return promise;
}

function normalizeTokenLines(
  tokens: ReadonlyArray<ReadonlyArray<{ content: string; color?: string; fontStyle?: number }>>,
): HighlightLines {
  return tokens.map((line) =>
    line.map((tok) => ({
      text: tok.content,
      ...(tok.color ? { color: tok.color } : {}),
      ...(tok.fontStyle ? { fontStyle: tok.fontStyle } : {}),
    })),
  );
}

export function getCachedHighlightTokens(
  code: string,
  language: string,
  theme: HighlightTheme,
): HighlightLines | null {
  const lang = highlighterLanguageOf(language);
  return tokenCache.get(createHighlightCacheKey(code, lang, THEME_NAMES[theme]));
}

export async function highlightCodeTokens(
  code: string,
  language: string,
  theme: HighlightTheme,
): Promise<HighlightLines | null> {
  if (typeof window === 'undefined' || !code || code.length > 300_000) return null;
  const lang = highlighterLanguageOf(language);
  const themeName = THEME_NAMES[theme];
  const cacheKey = createHighlightCacheKey(code, lang, themeName);
  const cached = tokenCache.get(cacheKey);
  if (cached) return cached;

  try {
    const highlighter = await getHighlightsInstance(lang);
    let result;
    try {
      result = highlighter.codeToTokens(code, { lang, theme: themeName });
    } catch {
      result = highlighter.codeToTokens(code, { lang: 'text', theme: themeName });
    }
    const lines = normalizeTokenLines(result.tokens);
    tokenCache.set(cacheKey, lines, estimateHighlightedTokensSize(lines, cacheKey));
    return lines;
  } catch {
    return null;
  }
}

export async function highlightDualThemeTokens(
  code: string,
  language: string,
): Promise<DualHighlightLines | null> {
  if (typeof window === 'undefined' || !code || code.length > 300_000) return null;
  const [lightLines, darkLines] = await Promise.all([
    highlightCodeTokens(code, language, 'light'),
    highlightCodeTokens(code, language, 'dark'),
  ]);
  if (!lightLines && !darkLines) return null;
  const primary = darkLines ?? lightLines!;
  const secondary = lightLines ?? darkLines!;
  return primary.map((line, lineIndex) => {
    const otherLine = secondary[lineIndex];
    if (otherLine && otherLine.length === line.length) {
      let sameBoundaries = true;
      for (let i = 0; i < line.length; i += 1) {
        if (line[i].text !== otherLine[i].text) {
          sameBoundaries = false;
          break;
        }
      }
      if (sameBoundaries) {
        return line.map((tok, i) => ({
          text: tok.text,
          dark: tok.color || '',
          light: otherLine[i].color || tok.color || '',
        }));
      }
    }
    return line.map((tok) => ({
      text: tok.text,
      dark: tok.color || '',
      light: tok.color || '',
    }));
  });
}

export interface IncrementalHighlightSession {
  update(code: string): HighlightLines | null;
  dispose(): void;
}

/**
 * Streaming line-by-line WASM tokenizer keeping completed line references
 * stable so React memoized rows never re-render while the tail line grows.
 */
export async function createIncrementalHighlightSession(
  language: string,
  theme: HighlightTheme,
): Promise<IncrementalHighlightSession | null> {
  if (typeof window === 'undefined') return null;
  const lang = highlighterLanguageOf(language);
  const themeName = THEME_NAMES[theme];
  try {
    const highlighter = await getHighlightsInstance(lang);
    let tokenizer: ReturnType<DiffsHighlighter['createStreamTokenizer']> | undefined;
    let previous = '';
    const completedLines: HighlightLine[] = [];

    const dispose = () => {
      tokenizer?.dispose();
      tokenizer = undefined;
      previous = '';
      completedLines.length = 0;
    };

    const fullFallback = (code: string): HighlightLines => {
      try {
        return normalizeTokenLines(highlighter.codeToTokens(code, { lang, theme: themeName }).tokens);
      } catch {
        return normalizeTokenLines(highlighter.codeToTokens(code, { lang: 'text', theme: themeName }).tokens);
      }
    };

    return {
      update(code: string) {
        if (!code) return [];
        if (lang === 'ansi' || code.includes('\r')) {
          dispose();
          return fullFallback(code);
        }
        if (!code.startsWith(previous)) dispose();
        try {
          tokenizer ??= highlighter.createStreamTokenizer({ lang, theme: themeName });
          const delta = tokenizer.enqueue(code.slice(previous.length));
          if (delta instanceof Promise) {
            dispose();
            void delta.catch(() => {});
            return fullFallback(code);
          }
          previous = code;
          let current: HighlightToken[] = [];
          for (const tok of delta.stable) {
            if (tok.content === '\n') {
              completedLines.push(current);
              current = [];
            } else {
              current.push({
                text: tok.content,
                ...(tok.color ? { color: tok.color } : {}),
                ...(tok.fontStyle ? { fontStyle: tok.fontStyle } : {}),
              });
            }
          }
          const unstable: HighlightLine = delta.unstable.map((tok) => ({
            text: tok.content,
            ...(tok.color ? { color: tok.color } : {}),
            ...(tok.fontStyle ? { fontStyle: tok.fontStyle } : {}),
          }));
          if (current.length > 0) {
            return [...completedLines, [...current, ...unstable]];
          }
          return [...completedLines, unstable];
        } catch {
          dispose();
          return fullFallback(code);
        }
      },
      dispose,
    };
  } catch {
    return null;
  }
}
