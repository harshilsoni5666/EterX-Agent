/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import {
  escapeReviewCommentAttribute,
  parseUserMessageReviewComments,
  type SerializedReviewComment,
} from '../diff/review-comment-format';
import type { AssistantCitation, AssistantTextSelector } from './text-selection';

function unescapeAttr(value: string): string {
  return value
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

function escapeQuoteBody(text: string): string {
  return text.replace(/<\/assistant_quote>/gi, '<\\/assistant_quote>');
}

function unescapeQuoteBody(text: string): string {
  return text.replace(/<\\\/assistant_quote>/gi, '</assistant_quote>');
}

export interface SerializedAssistantQuote extends AssistantTextSelector {
  readonly sourceId: string;
  readonly sourceLabel?: string;
}

export function formatAssistantQuoteBlock(
  quote: Pick<AssistantCitation, 'sourceId' | 'sourceLabel' | 'text' | 'start' | 'end' | 'prefix' | 'suffix'>,
): string {
  const labelAttr = quote.sourceLabel
    ? ` sourceLabel="${escapeReviewCommentAttribute(quote.sourceLabel)}"`
    : '';
  return [
    [
      '<assistant_quote',
      ` sourceId="${escapeReviewCommentAttribute(quote.sourceId)}"`,
      labelAttr,
      ` start="${Math.max(0, Math.trunc(quote.start || 0))}"`,
      ` end="${Math.max(0, Math.trunc(quote.end || 0))}"`,
      ` prefix="${escapeReviewCommentAttribute(quote.prefix)}"`,
      ` suffix="${escapeReviewCommentAttribute(quote.suffix)}"`,
      '>',
    ].join(''),
    escapeQuoteBody(quote.text.trim()),
    '</assistant_quote>',
  ].join('\n');
}

const ASSISTANT_QUOTE_BLOCK_RE =
  /<assistant_quote\s+([^>]*?)>\r?\n([\s\S]*?)\r?\n<\/assistant_quote>/g;

function readAttr(attrs: string, name: string): string {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return match ? unescapeAttr(match[1]) : '';
}

export type UserMessageRichSegment =
  | { kind: 'text'; text: string }
  | { kind: 'review_comment'; comment: SerializedReviewComment }
  | { kind: 'assistant_quote'; quote: SerializedAssistantQuote };

function parseAssistantQuotesFromText(input: string): UserMessageRichSegment[] {
  if (!input.includes('<assistant_quote ')) {
    return input ? [{ kind: 'text', text: input }] : [];
  }
  const segments: UserMessageRichSegment[] = [];
  let lastIndex = 0;
  for (const match of input.matchAll(ASSISTANT_QUOTE_BLOCK_RE)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      const before = input.slice(lastIndex, index).trim();
      if (before) segments.push({ kind: 'text', text: before });
    }
    const attrs = match[1];
    const startRaw = Number(readAttr(attrs, 'start'));
    const endRaw = Number(readAttr(attrs, 'end'));
    const sourceLabel = readAttr(attrs, 'sourceLabel');
    segments.push({
      kind: 'assistant_quote',
      quote: {
        sourceId: readAttr(attrs, 'sourceId'),
        ...(sourceLabel ? { sourceLabel } : {}),
        start: Number.isFinite(startRaw) ? startRaw : 0,
        end: Number.isFinite(endRaw) ? endRaw : 0,
        prefix: readAttr(attrs, 'prefix'),
        suffix: readAttr(attrs, 'suffix'),
        text: unescapeQuoteBody(match[2]),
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

/**
 * Splits a user prompt into plain text, `<review_comment>` cards, and
 * `<assistant_quote>` cards in document order.
 */
export function parseUserMessageRichSegments(input: string): UserMessageRichSegment[] {
  const reviewSegments = parseUserMessageReviewComments(input);
  const result: UserMessageRichSegment[] = [];
  for (const segment of reviewSegments) {
    if (segment.kind === 'review_comment') {
      result.push(segment);
    } else {
      result.push(...parseAssistantQuotesFromText(segment.text));
    }
  }
  return result.length ? result : [{ kind: 'text', text: input }];
}
