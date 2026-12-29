'use client';

import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Quote } from 'lucide-react';
import {
  parseUserMessageRichSegments,
  type SerializedAssistantQuote,
} from '../../lib/chat-citations/citation-format';

function compactQuotePreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 180 ? `${flat.slice(0, 177)}…` : flat;
}

export const UserMessageText = React.memo(({
  text,
  onJumpToCitation,
}: {
  text: string;
  onJumpToCitation?: (quote: SerializedAssistantQuote) => void;
}) => {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const id = useId();
  const segments = useMemo(() => parseUserMessageRichSegments(text), [text]);
  const hasRichCards = segments.some((segment) => segment.kind !== 'text');

  useLayoutEffect(() => {
    const node = content.current;
    if (!node) return;
    const measure = () => setOverflows(node.scrollHeight > 280);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);

  useEffect(() => {
    const node = content.current;
    if (!node || expanded || !overflows) return;
    const handleBeforeMatch = () => setExpanded(true);
    node.addEventListener('beforematch', handleBeforeMatch);
    return () => node.removeEventListener('beforematch', handleBeforeMatch);
  }, [expanded, overflows]);

  return (
    <div className="eterx-user-query-text min-w-0 w-full text-left" data-thread-find-text="true">
      <div
        id={id}
        ref={content}
        data-thread-find-fold={!expanded && overflows ? 'true' : undefined}
        className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
        style={{
          maxHeight: expanded ? undefined : 280,
          overflow: 'hidden',
          maskImage: !expanded && overflows ? 'linear-gradient(black calc(100% - 28px), transparent)' : undefined,
        }}
      >
        {hasRichCards ? (
          <div className="eterx-user-review-comments">
            {segments.map((segment, index) => {
              if (segment.kind === 'text') {
                return (
                  <div key={index} className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                    {segment.text}
                  </div>
                );
              }
              if (segment.kind === 'assistant_quote') {
                const { quote } = segment;
                const preview = compactQuotePreview(quote.text);
                const canJump = Boolean(onJumpToCitation && quote.sourceId);
                const sourceLabel = quote.sourceLabel || 'Reply';
                const cardBody = (
                  <>
                    <span className="eterx-user-citation-accent" aria-hidden="true" />
                    <span className="eterx-user-citation-body">
                      <span className="eterx-user-citation-meta">
                        <Quote className="eterx-user-citation-icon" strokeWidth={2} aria-hidden="true" />
                        <span className="eterx-user-citation-source">{sourceLabel}</span>
                        {canJump && (
                          <ArrowUpRight className="eterx-user-citation-jump" strokeWidth={2} aria-hidden="true" />
                        )}
                      </span>
                      <span className="eterx-user-citation-text">{preview}</span>
                    </span>
                  </>
                );
                return (
                  <div
                    key={index}
                    data-thread-find-ignore="true"
                    className="eterx-user-citation-card"
                  >
                    {canJump ? (
                      <button
                        type="button"
                        className="eterx-user-citation-card-btn"
                        aria-label={`Jump to quoted ${sourceLabel.toLowerCase()}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          onJumpToCitation?.(quote);
                        }}
                      >
                        {cardBody}
                      </button>
                    ) : (
                      <div className="eterx-user-citation-card-inner">
                        {cardBody}
                      </div>
                    )}
                  </div>
                );
              }
              return (
                <article key={index} className="eterx-user-review-comment-card">
                  <header className="eterx-user-review-comment-head">
                    <strong title={segment.comment.filePath}>{segment.comment.filePath || 'File'}</strong>
                    <span>{segment.comment.rangeLabel || segment.comment.sectionTitle}</span>
                  </header>
                  {segment.comment.text && (
                    <p className="eterx-user-review-comment-text">{segment.comment.text}</p>
                  )}
                  {segment.comment.diff && (
                    <details className="eterx-user-review-comment-diff">
                      <summary>Show diff excerpt</summary>
                      <pre>{segment.comment.diff}</pre>
                    </details>
                  )}
                </article>
              );
            })}
          </div>
        ) : text}
      </div>
      {overflows && (
        <button
          type="button"
          data-thread-find-ignore="true"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => {
            if (expanded && content.current) {
              const scroll = content.current.closest<HTMLElement>('.eterx-chat-feed-scroll');
              if (scroll) {
                const offset = content.current.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
                if (offset < 0) scroll.scrollTop += offset - 16;
              }
            }
            setExpanded((value) => !value);
          }}
          className="mt-2 rounded-md px-1 py-1 text-[12px] font-medium text-[var(--muted-foreground)] hover:text-[var(--foreground)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-current"
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
});
