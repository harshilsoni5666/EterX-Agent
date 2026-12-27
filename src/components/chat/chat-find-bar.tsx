'use client';

/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import React, { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import {
  formatThreadFindCount,
  nextThreadFindAnnouncement,
  type ThreadFindAnnouncement,
} from '../../lib/chat-find/find-state';

export interface ChatFindBarProps {
  readonly open: boolean;
  readonly query: string;
  readonly matchCount: number;
  readonly activeIndex: number;
  readonly navigationId: number;
  readonly focusRequestId: number;
  readonly onQueryChange: (query: string) => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onClose: () => void;
}

export function ChatFindBar({
  open,
  query,
  matchCount,
  activeIndex,
  navigationId,
  focusRequestId,
  onQueryChange,
  onNext,
  onPrevious,
  onClose,
}: ChatFindBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusRequestId, open]);

  const hasQuery = query.trim().length > 0;
  const noResults = hasQuery && matchCount === 0;
  const label = hasQuery ? formatThreadFindCount(activeIndex, matchCount) : '';

  const [storedAnnouncement, setStoredAnnouncement] = useState<ThreadFindAnnouncement | null>(null);
  const announcement = nextThreadFindAnnouncement(storedAnnouncement, {
    navigationId,
    text: label,
    settled: true,
  });
  if (announcement !== storedAnnouncement) {
    setStoredAnnouncement(announcement);
  }

  if (!open) return null;

  const navigationDisabled = matchCount === 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) onPrevious();
      else onNext();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  return (
    <div
      data-thread-find-bar="true"
      data-thread-find-ignore="true"
      className="eterx-chat-find-bar"
      onContextMenu={(event) => event.stopPropagation()}
      role="search"
      aria-label="Find in conversation"
    >
      <input
        ref={inputRef}
        type="search"
        value={query}
        className="eterx-chat-find-input"
        aria-label="Find in conversation"
        placeholder="Find in chat"
        maxLength={200}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={handleKeyDown}
      />
      <span aria-live="polite" className="sr-only">
        {announcement.text}
      </span>
      <span
        aria-hidden="true"
        className={`eterx-chat-find-count ${noResults ? 'is-empty' : ''}`}
      >
        {label}
      </span>
      <button
        type="button"
        className="eterx-chat-find-btn"
        aria-label="Previous match"
        title="Previous match (Shift+Enter)"
        disabled={navigationDisabled}
        onClick={onPrevious}
      >
        <ChevronUp className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        className="eterx-chat-find-btn"
        aria-label="Next match"
        title="Next match (Enter)"
        disabled={navigationDisabled}
        onClick={onNext}
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        className="eterx-chat-find-btn"
        aria-label="Close find"
        title="Close (Esc)"
        onClick={onClose}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
