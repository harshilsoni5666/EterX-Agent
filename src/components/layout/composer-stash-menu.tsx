'use client';

/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import React, { useEffect, useRef, useState } from 'react';
import { Archive, MessageSquareCode, Quote, Trash2, X } from 'lucide-react';
import {
  formatRelativeStashTime,
  type PromptStashEntry,
} from '../../lib/prompt-stash-store';

export interface ComposerStashMenuProps {
  readonly open: boolean;
  readonly entries: ReadonlyArray<PromptStashEntry>;
  readonly hasCurrentDraft: boolean;
  readonly anchorRef: React.RefObject<HTMLButtonElement | null>;
  readonly onRestore: (entryId: string) => void;
  readonly onDelete: (entryId: string) => void;
  readonly onClearAll: () => void;
  readonly onClose: () => void;
}

export function ComposerStashMenu({
  open,
  entries,
  hasCurrentDraft,
  anchorRef,
  onRestore,
  onDelete,
  onClearAll,
  onClose,
}: ComposerStashMenuProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [confirmingClear, setConfirmingClear] = useState(false);

  useEffect(() => {
    if (!open) {
      setConfirmingClear(false);
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (panelRef.current?.contains(target) || anchorRef.current?.contains(target))
      ) {
        return;
      }
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        anchorRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [anchorRef, onClose, open]);

  useEffect(() => {
    if (open && entries.length === 0) onClose();
  }, [entries.length, onClose, open]);

  if (!open || entries.length === 0) return null;

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="Stashed drafts"
      className="eterx-stash-popover"
    >
      <div className="eterx-stash-header">
        <div className="eterx-stash-title">
          <Archive className="h-3.5 w-3.5 opacity-70" aria-hidden="true" />
          <span>Stashed drafts</span>
          <span className="eterx-stash-count">{entries.length}</span>
        </div>
        {entries.length > 1 && (
          <button
            type="button"
            className={`eterx-stash-clear ${confirmingClear ? 'is-confirm' : ''}`}
            onClick={() => {
              if (!confirmingClear) {
                setConfirmingClear(true);
                return;
              }
              setConfirmingClear(false);
              onClearAll();
            }}
          >
            {confirmingClear ? 'Confirm clear' : 'Clear all'}
          </button>
        )}
      </div>
      {hasCurrentDraft && (
        <div className="eterx-stash-hint">
          Restoring saves your current draft into the stash automatically.
        </div>
      )}
      <div className="eterx-stash-list eterx-scrollbar" role="list">
        {entries.map((entry) => {
          const preview = entry.prompt.replace(/\s+/g, ' ').trim();
          const quoteCount = entry.citations.length;
          const commentCount = entry.reviewComments.length;
          return (
            <div key={entry.id} role="listitem" className="eterx-stash-row">
              <button
                type="button"
                className="eterx-stash-restore"
                onClick={() => onRestore(entry.id)}
                title={entry.prompt || 'Restore stashed chips'}
              >
                <span className={`eterx-stash-preview ${preview ? '' : 'is-muted'}`}>
                  {preview || 'Attached context only'}
                </span>
                <span className="eterx-stash-meta">
                  {quoteCount > 0 && (
                    <span className="eterx-stash-tag is-quote">
                      <Quote className="h-2.5 w-2.5" aria-hidden="true" />
                      {quoteCount} {quoteCount === 1 ? 'quote' : 'quotes'}
                    </span>
                  )}
                  {commentCount > 0 && (
                    <span className="eterx-stash-tag is-comment">
                      <MessageSquareCode className="h-2.5 w-2.5" aria-hidden="true" />
                      {commentCount} {commentCount === 1 ? 'comment' : 'comments'}
                    </span>
                  )}
                  <span className="eterx-stash-time">
                    {formatRelativeStashTime(entry.createdAt)}
                  </span>
                </span>
              </button>
              <button
                type="button"
                className="eterx-stash-delete"
                aria-label="Delete stashed draft"
                title="Delete"
                onClick={(event) => {
                  event.stopPropagation();
                  setConfirmingClear(false);
                  onDelete(entry.id);
                }}
              >
                {entries.length === 1 ? (
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
