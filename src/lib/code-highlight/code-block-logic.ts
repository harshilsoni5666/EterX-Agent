/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

const LANGUAGE_ALIASES: Record<string, string> = {
  gitignore: 'ini',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  py: 'python',
  md: 'markdown',
  yml: 'yaml',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  rs: 'rust',
  cc: 'cpp',
  c: 'c',
  h: 'cpp',
  txt: 'text',
  plaintext: 'text',
};

export function highlighterLanguageOf(language: string): string {
  const normalized = (language || 'text').trim().toLowerCase();
  return LANGUAGE_ALIASES[normalized] || normalized || 'text';
}

export function workspaceLanguage(filePath: string, language?: string): string {
  const extension = filePath.split('.').pop()?.toLowerCase() || '';
  if (extension && LANGUAGE_ALIASES[extension]) return LANGUAGE_ALIASES[extension];
  if (language) return highlighterLanguageOf(language);
  return extension || 'text';
}

const FENCE_TITLE_ATTR_REGEX = /(?:^|\s)(?:title|file(?:name)?)=(?:"([^"]+)"|'([^']+)'|(\S+))/i;
const FENCE_FILENAME_TOKEN_REGEX = /^[\w@][\w@./-]*\.[A-Za-z0-9]+$/;

export function extractFenceTitle(meta: string | undefined): string | null {
  if (!meta) return null;
  const attrMatch = FENCE_TITLE_ATTR_REGEX.exec(meta);
  const attrTitle = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3];
  if (attrTitle) return attrTitle;
  return meta.split(/\s+/).find((candidate) => FENCE_FILENAME_TOKEN_REGEX.test(candidate)) ?? null;
}

/**
 * Exact-source cache key so two distinct snippets never collide on a hash.
 * Length-prefixing `language` keeps names containing `:` unambiguous.
 */
export function createHighlightCacheKey(
  code: string,
  language: string,
  themeName: string,
): string {
  return `${language.length}:${language}:${themeName}:${code}`;
}

export function estimateHighlightedTokensSize(
  lines: ReadonlyArray<ReadonlyArray<{ text: string; color?: string }>>,
  cacheKey: string,
): number {
  let chars = cacheKey.length;
  for (const line of lines) {
    for (const token of line) chars += token.text.length + (token.color?.length ?? 0) + 8;
  }
  return chars * 2;
}
