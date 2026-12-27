'use client';

import { workspaceLanguage } from './code-highlight/code-block-logic';
import {
  highlightDualThemeTokens,
  type DualHighlightLines,
  type DualHighlightToken,
} from './code-highlight/highlights-client';

export type WorkspaceToken = DualHighlightToken;
export type WorkspaceTokens = DualHighlightLines;
export { workspaceLanguage };

/**
 * Shared WASM highlighter adapter backing both `diff-syntax.tsx` (`turn-changes.tsx`)
 * and `workspace-files.tsx`, retiring the separate Shiki regex worker.
 */
export function highlightWorkspaceCode(
  content: string,
  language: string,
): Promise<WorkspaceTokens | null> {
  return highlightDualThemeTokens(content, language);
}
