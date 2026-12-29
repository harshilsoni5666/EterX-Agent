'use client';

/* Adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.) */

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Quote } from 'lucide-react';
import { safeCopyTextToClipboard } from '../ui/copy-button';
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  captureAssistantTextSelection,
  type AssistantTextSelector,
} from '../../lib/chat-citations/text-selection';
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionAnchorRects,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from '../../lib/chat-citations/selection-actions';

export interface AssistantSelectionToolbarProps {
  readonly viewport: HTMLElement | null;
  readonly onCite: (
    sourceId: string,
    selector: AssistantTextSelector,
    sourceLabel?: string,
  ) => boolean;
}

type RectLike = { left: number; top: number; right: number; bottom: number };

function collectVisibleSelectionLines(
  range: Range,
  viewport: HTMLElement,
  viewportRect: DOMRect,
): { lines: RectLike[]; clips: RectLike[] } {
  const lines: RectLike[] = [];
  const allClips: RectLike[] = [viewportRect];
  const common = range.commonAncestorContainer;
  const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
  let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();

  for (; node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    if (node.parentElement && getComputedStyle(node.parentElement).userSelect === 'none') {
      continue;
    }
    const fragment = document.createRange();
    fragment.selectNodeContents(node);
    if (node === range.startContainer) {
      fragment.setStart(node, range.startOffset);
    }
    if (node === range.endContainer) {
      fragment.setEnd(node, range.endOffset);
    }
    if (!fragment.toString().trim()) continue;
    const nodeClips: RectLike[] = [viewportRect];
    for (
      let element = node.parentElement;
      element && element !== viewport;
      element = element.parentElement
    ) {
      const style = getComputedStyle(element);
      const clipX = style.overflowX !== 'visible';
      const clipY = style.overflowY !== 'visible';
      if (!clipX && !clipY) continue;
      const bounds = element.getBoundingClientRect();
      const left = bounds.left + element.clientLeft;
      const top = bounds.top + element.clientTop;
      nodeClips.push({
        left: clipX ? left : -Infinity,
        right: clipX ? left + element.clientWidth : Infinity,
        top: clipY ? top : -Infinity,
        bottom: clipY ? top + element.clientHeight : Infinity,
      });
    }
    for (const raw of fragment.getClientRects()) {
      if (raw.width < 0.5 || raw.height < 0.5) continue;
      if (isSelectionRectVisible(raw, nodeClips)) {
        lines.push({ left: raw.left, top: raw.top, right: raw.right, bottom: raw.bottom });
      }
    }
  }
  return { lines, clips: allClips };
}

export function AssistantSelectionToolbar({
  viewport,
  onCite,
}: AssistantSelectionToolbarProps) {
  const [selection, setSelection] = useState<{
    sourceId: string;
    sourceLabel?: string;
    selector: AssistantTextSelector;
    placement: {
      bounds: RectLike;
      selection: { top: number; bottom: number };
      anchorLeft: number;
      anchorCenterX: number;
      belowSelection: { bottom: number; centerX: number };
    };
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const screen = { width: window.innerWidth, height: window.innerHeight };
    toolbar.style.left = '0px';
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport: screen })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport: screen,
    });
    toolbar.style.left = `${Math.round(position.x)}px`;
    toolbar.style.top = `${Math.round(position.y)}px`;
    toolbar.dataset.placement = position.placement;
  });

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    if (!viewport) return;
    const clear = () => {
      setSelection(null);
      setCopied(false);
    };
    const update = () => {
      const nativeSelection = window.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection);
      const sourceId = captured?.source.dataset.assistantCitationSource;
      if (!captured || !sourceId) {
        clear();
        return;
      }
      const viewportRect = viewport.getBoundingClientRect();
      const { lines, clips } = collectVisibleSelectionLines(captured.range, viewport, viewportRect);
      const anchor = resolveSelectionAnchorRects(lines, clips);
      if (!anchor) {
        clear();
        return;
      }
      const sourceLabel = captured.source.dataset.assistantCitationLabel?.trim() || undefined;
      setCopied(false);
      setSelection({
        sourceId,
        sourceLabel,
        selector: captured.selector,
        placement: {
          bounds: viewportRect,
          selection: { top: anchor.firstLine.top, bottom: anchor.lastLine.bottom },
          anchorLeft: anchor.firstLine.left,
          anchorCenterX: anchor.firstCenterX,
          belowSelection: { bottom: anchor.lastLine.bottom, centerX: anchor.lastCenterX },
        },
      });
    };

    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;

    const focusActions = (event: KeyboardEvent) => {
      const toolbar = toolbarRef.current;
      if (
        event.key !== 'Tab' ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.defaultPrevented ||
        !toolbar ||
        toolbar.contains(event.target as Node)
      ) {
        return;
      }
      const action = toolbar.querySelector<HTMLButtonElement>('button:enabled');
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      action.focus({ preventScroll: true });
    };

    document.addEventListener('keydown', focusActions, true);
    document.addEventListener('selectionchange', actions.selectionChanged);
    return () => {
      document.removeEventListener('keydown', focusActions, true);
      document.removeEventListener('selectionchange', actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [viewport]);

  if (!selection || typeof document === 'undefined') return null;

  const tooLong = selection.selector.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;

  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
    setCopied(false);
  };

  const handleCite = () => {
    if (tooLong) return;
    if (!onCite(selection.sourceId, selection.selector, selection.sourceLabel)) return;
    window.getSelection()?.removeAllRanges();
    dismiss();
  };

  const handleCopy = async () => {
    const ok = await safeCopyTextToClipboard(selection.selector.text);
    if (ok) {
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        dismiss();
      }, 420);
    }
  };

  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      data-thread-find-ignore="true"
      aria-label="Selection actions"
      className="eterx-selection-toolbar"
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <button
        type="button"
        className="eterx-selection-toolbar-btn"
        disabled={tooLong}
        aria-label={tooLong ? 'Selection is too long to quote' : 'Quote selection in composer'}
        onClick={handleCite}
      >
        <Quote className="h-[13px] w-[13px] shrink-0" strokeWidth={2} aria-hidden="true" />
        <span>{tooLong ? 'Shorten selection' : 'Quote'}</span>
      </button>
      <span className="eterx-selection-toolbar-divider" aria-hidden="true" />
      <button
        type="button"
        className="eterx-selection-toolbar-btn"
        aria-label={copied ? 'Copied' : 'Copy selected text'}
        onClick={() => void handleCopy()}
      >
        {copied ? (
          <Check className="h-[13px] w-[13px] shrink-0" strokeWidth={2.2} aria-hidden="true" />
        ) : (
          <Copy className="h-[13px] w-[13px] shrink-0" strokeWidth={1.9} aria-hidden="true" />
        )}
        <span>{copied ? 'Copied' : 'Copy'}</span>
      </button>
    </div>,
    document.body,
  );
}
