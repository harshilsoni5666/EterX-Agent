'use client';

import { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { GitFork, LoaderCircle, Paperclip, RotateCcw } from 'lucide-react';
import type { RewindPreview } from '../../lib/chat-rewind';

export type PendingRewind = {
  id: string;
  messageKey: string;
  rewindVersion: number;
  hasDraft: boolean;
  preview?: RewindPreview;
  error?: string;
  applying?: 'chat' | 'files';
};

export function RewindDialog({ pending, onClose, onConfirm, onFork }: {
  pending: PendingRewind;
  onClose: () => void;
  onConfirm: (restoreFiles: boolean) => void;
  onFork?: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();
  const { preview, error, applying, hasDraft } = pending;
  useEffect(() => {
    const node = ref.current!;
    const trigger = document.activeElement;
    node.showModal();
    node.querySelector('button')?.focus({ preventScroll: true });
    return () => {
      node.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  const button = 'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-[9px] border px-3 text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-default disabled:opacity-45';
  const spinner = <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />;
  const count = preview?.turnCount || 0;
  return createPortal(
    <dialog ref={ref} role="alertdialog" aria-labelledby={title} aria-describedby={description}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[min(510px,calc(100vw-32px))] overflow-y-auto rounded-[16px] border border-[var(--composer-menu-line)] bg-[var(--composer-menu-surface)] text-[var(--composer-menu-ink)] shadow-[var(--composer-menu-shadow)] backdrop:bg-black/55"
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); if (!applying) onClose(); }}
      onClick={event => { event.stopPropagation(); if (!applying && event.target === event.currentTarget) onClose(); }}>
      <div className="p-5">
        <h2 id={title} className="flex items-center gap-2 text-[17px] font-semibold tracking-[-0.02em]">
          <RotateCcw size={17} aria-hidden="true" />Edit from here?
        </h2>
        <p id={description} className="mt-2 text-[13px] leading-5 text-[var(--muted-foreground)]">
          Rewind the chat to just before this message. Your prompt and attachments will return to the composer{hasDraft ? ', replacing your current draft' : ''}.
        </p>
        {preview ? (
          <>
            <div className="my-3 rounded-[10px] bg-[var(--composer-menu-active)] px-3 py-2.5 text-[13px]">
              {preview.prompt && <p dir="auto" className="line-clamp-3 whitespace-pre-wrap break-words leading-5">{preview.prompt}</p>}
              {preview.attachments.length > 0 && <div className="mt-1 flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]">
                <Paperclip size={13} className="shrink-0" aria-hidden="true" />
                <span className="truncate">{preview.attachments.map(item => item.name).join(', ')}</span>
              </div>}
            </div>
            <p className="text-[13px] leading-5">
              {count === 1 ? 'This turn will be removed.' : `This turn and ${count - 1} later ${count === 2 ? 'turn' : 'turns'} will be removed.`} This can’t be undone.
            </p>
            {preview.filesUnavailable ? (
              <p className="mt-1 text-xs leading-5 text-[var(--muted-foreground)]">{preview.filesUnavailable}</p>
            ) : (
              <details className="mt-1.5 text-[12px] leading-5">
                <summary className="cursor-pointer text-[var(--chat-notice-accent)]">
                  Reverting {preview.fileCount === 1 ? '1 file' : `${preview.fileCount} files`} can also undo your own edits.
                </summary>
                <ul className="mt-1 max-h-36 overflow-auto rounded-lg bg-[var(--composer-menu-active)] px-3 py-2 font-mono">
                  {preview.paths.map(name => <li className="break-all" key={name}>{name}</li>)}
                  {preview.fileCount > preview.paths.length && <li>+ {preview.fileCount - preview.paths.length} more</li>}
                </ul>
              </details>
            )}
          </>
        ) : !error && <p className="mt-4 flex items-center gap-2 text-[13px] text-[var(--muted-foreground)]" role="status">{spinner} Preparing rewind…</p>}
        {error && <p role="alert" className="mt-3 break-words text-[13px] leading-5 text-[var(--chat-notice-accent)]">{error}</p>}
        <div className="mt-5 flex flex-col-reverse justify-end gap-2 min-[510px]:flex-row">
          <button type="button" disabled={!!applying} onClick={onClose}
            className={button + ' border-[var(--composer-menu-line)] enabled:hover:bg-[var(--composer-menu-active)]'}>Cancel</button>
          {onFork && (
            <button type="button" disabled={!!applying || !preview} onClick={onFork}
              className={button + ' border-[var(--composer-menu-line)] enabled:hover:bg-[var(--composer-menu-active)]'}>
              <GitFork size={14} aria-hidden="true" />Fork instead
            </button>
          )}
          <button type="button" disabled={!!applying || !preview?.fileToken} onClick={() => onConfirm(true)}
            className={button + ' border-[var(--chat-notice-border)] text-[var(--chat-notice-accent)] enabled:hover:bg-[var(--chat-notice-hover)]'}>
            {applying === 'files' && spinner}Revert files too
          </button>
          <button type="button" disabled={!!applying || !preview} onClick={() => onConfirm(false)}
            className={button + ' border-transparent bg-[var(--foreground)] text-[var(--background)] enabled:hover:opacity-85'}>
            {applying === 'chat' && spinner}Revert and keep changes
          </button>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
