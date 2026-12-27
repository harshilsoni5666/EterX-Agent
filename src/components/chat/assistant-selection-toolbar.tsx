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
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
} from '../../lib/chat-citations/selection-actions';

export interface AssistantSelectionToolbarProps {
  readonly viewport: HTMLElement | null;
  readonly onCite: (sourceId: string, selector: AssistantTextSelector) => boolean;
}

export function AssistantSelectionToolbar({
  viewport,
  onCite,
}: AssistantSelectionToolbarProps) {
  const [selection, setSelection] = useState<{
    sourceId: string;
    selector: AssistantTextSelector;
    placement: {
      bounds: DOMRect;
      selection: DOMRect;
      anchorLeft: number;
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
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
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
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      // Verify at least one selected text fragment is visible inside clipping ancestors.
      const common = captured.range.commonAncestorContainer;
      const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === 'none') {
          continue;
        }
        const fragment = document.createRange();
        fragment.selectNodeContents(node);
        if (node === captured.range.startContainer) {
          fragment.setStart(node, captured.range.startOffset);
        }
        if (node === captured.range.endContainer) {
          fragment.setEnd(node, captured.range.endOffset);
        }
        if (!fragment.toString().trim()) continue;
        const lines = Array.from(fragment.getClientRects());
        if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
        const clips: Array<{ left: number; right: number; top: number; bottom: number }> = [viewportRect];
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
          clips.push({
            left: clipX ? left : -Infinity,
            right: clipX ? left + element.clientWidth : Infinity,
            top: clipY ? top : -Infinity,
            bottom: clipY ? top + element.clientHeight : Infinity,
          });
        }
        visible = lines.some((line) => isSelectionRectVisible(line, clips));
      }
      if (!visible) {
        clear();
        return;
      }
      setCopied(false);
      setSelection({
        sourceId,
        selector: captured.selector,
        placement: {
          bounds: viewportRect,
          selection: rect,
          anchorLeft: captured.source.getBoundingClientRect().left,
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
    if (!onCite(selection.sourceId, selection.selector)) return;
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
      }, 450);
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
        className="eterx-selection-toolbar-btn is-primary"
        disabled={tooLong}
        aria-label={tooLong ? 'Selection is too long to quote' : 'Quote selection in composer'}
        onClick={handleCite}
      >
        <Quote className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{tooLong ? 'Shorten selection' : 'Quote'}</span>
      </button>
      <button
        type="button"
        className="eterx-selection-toolbar-btn"
        aria-label={copied ? 'Copied' : 'Copy selected text'}
        onClick={() => void handleCopy()}
      >
        {copied ? (
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
        )}
        <span>{copied ? 'Copied' : 'Copy'}</span>
      </button>
    </div>,
    document.body,
  );
}
