'use client';

/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import { MessageCircle, Trash2 } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';

interface CommentSubmitShortcutEvent {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

export function isCommentSubmitShortcut(
  event: CommentSubmitShortcutEvent,
  value: string,
  pending = false,
): boolean {
  return (
    !pending &&
    (event.metaKey || event.ctrlKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.key === 'Enter' &&
    value.trim().length > 0
  );
}

interface DiffCommentAnnotationProps {
  kind: 'draft' | 'comment';
  rangeLabel: string;
  text: string;
  onTextChange?: (text: string) => void;
  onCancel: () => void;
  onComment: (text: string) => void;
  onDelete?: () => void;
}

export function DiffCommentAnnotation({
  kind,
  rangeLabel,
  text,
  onTextChange,
  onCancel,
  onComment,
  onDelete,
}: DiffCommentAnnotationProps) {
  const [localText, setLocalText] = useState('');
  const displayedText = kind === 'draft' && !onTextChange ? localText : text;
  const trimmedText = displayedText.trim();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    if (kind !== 'draft') return;
    const frame = window.requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [kind]);

  if (kind === 'comment') {
    return (
      <div
        data-diff-comment-annotation
        className="eterx-diff-comment-row"
        contentEditable={false}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <MessageCircle size={13} className="eterx-diff-comment-icon" aria-hidden="true" />
        <div className="eterx-diff-comment-body">
          <span className="eterx-diff-comment-range">Line {rangeLabel}</span>
          <p>{displayedText}</p>
        </div>
        {onDelete && (
          <button
            type="button"
            className="eterx-diff-comment-delete"
            aria-label="Delete comment"
            onClick={onDelete}
          >
            <Trash2 size={13} />
          </button>
        )}
      </div>
    );
  }

  const shortcut =
    typeof navigator !== 'undefined' && /mac/i.test(navigator.platform) ? '⌘ + Enter' : 'Ctrl + Enter';

  return (
    <div
      data-diff-comment-annotation
      className="eterx-diff-comment-draft"
      contentEditable={false}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <textarea
        ref={textareaRef}
        rows={3}
        value={displayedText}
        placeholder={`Add a review comment on line ${rangeLabel}…`}
        aria-label={`Comment on line ${rangeLabel}`}
        onChange={(event) => (onTextChange ?? setLocalText)(event.target.value)}
        onFocus={(event) => {
          const end = event.currentTarget.value.length;
          event.currentTarget.setSelectionRange(end, end);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) {
            event.stopPropagation();
            return;
          }
          if (isCommentSubmitShortcut(event, trimmedText)) {
            event.preventDefault();
            onComment(trimmedText);
          }
        }}
      />
      <div className="eterx-diff-comment-actions">
        <span>{shortcut} to add</span>
        <button type="button" className="eterx-diff-comment-cancel" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="eterx-diff-comment-submit"
          disabled={!trimmedText}
          onClick={() => trimmedText && onComment(trimmedText)}
        >
          Add comment
        </button>
      </div>
    </div>
  );
}
