export interface ChatComposerAutoFocusVisibility {
  startupReady: boolean;
  activeView: string;
  documentVisible: boolean;
  isUsageOpen: boolean;
  isSettingsOpen: boolean;
  cmdPaletteOpen: boolean;
  feedbackOpen: boolean;
  isEditingChatTitle: boolean;
  headerSearchOpen: boolean;
  headerMenuOpen: boolean;
  chatActionMenuOpen: boolean;
  githubDropdownOpen: boolean;
  hasTopbarMenu: boolean;
  hasFocusQuestion: boolean;
  sideWorkspaceExpanded: boolean;
}

export function readChatComposerAutoFocusEnabled(
  visibility: ChatComposerAutoFocusVisibility,
): boolean {
  return (
    visibility.startupReady &&
    visibility.activeView === 'chat' &&
    visibility.documentVisible &&
    !visibility.isUsageOpen &&
    !visibility.isSettingsOpen &&
    !visibility.cmdPaletteOpen &&
    !visibility.feedbackOpen &&
    !visibility.isEditingChatTitle &&
    !visibility.headerSearchOpen &&
    !visibility.headerMenuOpen &&
    !visibility.chatActionMenuOpen &&
    !visibility.githubDropdownOpen &&
    !visibility.hasTopbarMenu &&
    !visibility.hasFocusQuestion &&
    !visibility.sideWorkspaceExpanded
  );
}

export interface ComposerFocusGuardState {
  autoFocusRequest: number;
  lastHandledRequest: number;
  autoFocusEnabled: boolean;
  workspaceVisible: boolean;
  liveState: string;
  dictationPhase: string;
  hasOpenPopover: boolean;
}

const PROTECTED_ANCESTOR_SELECTOR = [
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '[role="spinbutton"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  'dialog[open]',
  '.monaco-editor',
  '.cm-editor',
  '.xterm',
  '[data-terminal-surface]',
].join(', ');

const MODAL_OVERLAY_SELECTOR =
  '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], dialog[open]';

export function shouldAutoFocusComposer(state: ComposerFocusGuardState): boolean {
  return (
    state.autoFocusRequest > 0 &&
    state.autoFocusRequest > state.lastHandledRequest &&
    state.autoFocusEnabled &&
    state.workspaceVisible &&
    state.liveState === 'idle' &&
    state.dictationPhase === 'idle' &&
    !state.hasOpenPopover
  );
}

export function isProtectedFocusTarget(
  activeElement: Element | null,
  composerTextarea: Element | null,
): boolean {
  if (!activeElement || activeElement === composerTextarea) return false;
  const tagName = activeElement.tagName?.toUpperCase();
  if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') {
    return true;
  }
  const asHtml = activeElement as HTMLElement;
  if (asHtml.isContentEditable) return true;
  if (typeof activeElement.closest === 'function') {
    if (activeElement.closest('[contenteditable="true"], [contenteditable=""]')) {
      return true;
    }
    if (activeElement.closest(PROTECTED_ANCESTOR_SELECTOR)) {
      return true;
    }
  }
  return false;
}

export function hasActiveModalOverlay(doc: Document | null | undefined): boolean {
  return Boolean(doc?.querySelector?.(MODAL_OVERLAY_SELECTOR));
}

export function hasExternalTextSelection(
  selection: Pick<Selection, 'isCollapsed' | 'toString' | 'anchorNode'> | null | undefined,
  composerContainer: Element | null,
): boolean {
  if (!selection || selection.isCollapsed) return false;
  if (selection.toString().trim().length === 0) return false;
  if (composerContainer && selection.anchorNode && typeof composerContainer.contains === 'function') {
    try {
      if (composerContainer.contains(selection.anchorNode)) return false;
    } catch {
      return true;
    }
  }
  return true;
}

export function isComposerTextareaFocusable(textarea: HTMLTextAreaElement | null): boolean {
  if (!textarea || !textarea.isConnected || textarea.disabled || textarea.readOnly) {
    return false;
  }
  if (typeof textarea.closest === 'function' && textarea.closest('[inert], [aria-hidden="true"]')) {
    return false;
  }
  const win = textarea.ownerDocument?.defaultView;
  if (win && typeof win.getComputedStyle === 'function') {
    const style = win.getComputedStyle(textarea);
    if (style.visibility === 'hidden' || style.display === 'none') {
      return false;
    }
  }
  return true;
}

export function focusComposerTextarea(
  textarea: HTMLTextAreaElement | null,
  doc: Document | null | undefined,
  win?: Window | null,
): boolean {
  if (!textarea || !doc || doc.hidden) return false;
  if (!isComposerTextareaFocusable(textarea)) return false;
  if (hasActiveModalOverlay(doc)) return false;
  if (isProtectedFocusTarget(doc.activeElement, textarea)) return false;
  const activeWindow = win ?? doc.defaultView;
  if (hasExternalTextSelection(activeWindow?.getSelection?.(), textarea.parentElement)) {
    return false;
  }

  const wasFocused = doc.activeElement === textarea;
  textarea.focus({ preventScroll: true });
  // Place caret at the end of a restored draft when arriving from outside the textarea.
  if (!wasFocused && textarea.value.length > 0 && textarea.selectionStart === 0 && textarea.selectionEnd === 0) {
    const end = textarea.value.length;
    textarea.setSelectionRange(end, end);
  }
  return true;
}
