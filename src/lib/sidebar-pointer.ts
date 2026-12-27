const MOVED_ROW_PRESS_DELAY_MS = 500;
const OWN_INPUT_WINDOW_MS = 500;
const MAX_FADED_ROWS_PER_UPDATE = 40;
const THREAD_ROW_SELECTOR = '[data-sidebar-row="thread"]:not([inert], [inert] *)';

export interface SidebarShiftGuard {
  recordInput: (at?: number) => void;
  recordLayout: (at?: number) => void;
  shouldSuppressPress: (target: EventTarget | null, now?: number) => boolean;
  reset: () => void;
}

/**
 * Drop accidental clicks and context menus briefly after background status changes shift a row under a resting cursor.
 */
export function createSidebarShiftGuard(list: HTMLElement): SidebarShiftGuard {
  const previousTops = new Map<string, number>();
  const movedAt = new Map<string, number>();
  let lastInputAt = -Infinity;

  const rowKeyForElement = (el: Element): string | null =>
    el.getAttribute('data-chat-id') ?? el.getAttribute('data-row-key');

  const recordInput = (at = performance.now()) => {
    lastInputAt = at;
  };

  const recordLayout = (at = performance.now()) => {
    const ownMove = previousTops.size === 0 || at - lastInputAt < OWN_INPUT_WINDOW_MS;
    const rows = list.querySelectorAll<HTMLElement>(THREAD_ROW_SELECTOR);
    const seen = new Set<string>();
    for (const row of rows) {
      const key = rowKeyForElement(row);
      if (!key) continue;
      seen.add(key);
      if (row.offsetParent === null) continue;
      const top = Math.round(row.getBoundingClientRect().top);
      const oldTop = previousTops.get(key);
      if (!ownMove && (oldTop === undefined || Math.abs(oldTop - top) > 2)) {
        movedAt.set(key, at);
      }
      previousTops.set(key, top);
    }
    for (const key of previousTops.keys()) {
      if (!seen.has(key)) {
        previousTops.delete(key);
        movedAt.delete(key);
      }
    }
  };

  const shouldSuppressPress = (target: EventTarget | null, now = performance.now()) => {
    if (!(target instanceof Element)) return false;
    const row = target.closest(THREAD_ROW_SELECTOR);
    if (!row) return false;
    const key = rowKeyForElement(row);
    if (!key) return false;
    const timestamp = movedAt.get(key);
    return timestamp !== undefined && now - timestamp < MOVED_ROW_PRESS_DELAY_MS;
  };

  const reset = () => {
    previousTops.clear();
    movedAt.clear();
    lastInputAt = -Infinity;
  };

  return { recordInput, recordLayout, shouldSuppressPress, reset };
}

export interface SidebarListMotion {
  capture: () => void;
  play: (listKeyChanged?: boolean) => void;
  cancel: () => void;
}

/**
 * FLIP row transitions using the Web Animations API, avoiding per-row AnimatePresence mount overhead for large lists.
 */
export function createSidebarListMotion(parent: HTMLElement): SidebarListMotion {
  let snapshots = new Map<string, { top: number; height: number }>();
  const activeAnimations: Animation[] = [];

  const cancel = () => {
    while (activeAnimations.length > 0) {
      activeAnimations.pop()?.cancel();
    }
  };

  const capture = () => {
    snapshots = new Map();
    for (const row of parent.querySelectorAll<HTMLElement>(THREAD_ROW_SELECTOR)) {
      const key = row.getAttribute('data-row-key') ?? row.getAttribute('data-chat-id');
      if (!key) continue;
      const rect = row.getBoundingClientRect();
      if (rect.height > 0) snapshots.set(key, { top: rect.top, height: rect.height });
    }
  };

  const play = (listKeyChanged = false) => {
    cancel();
    const previous = snapshots;
    capture();
    if (listKeyChanged || typeof window === 'undefined' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    if (previous.size === 0) return;

    const currentRows = Array.from(parent.querySelectorAll<HTMLElement>(THREAD_ROW_SELECTOR));
    let animatedCount = 0;
    for (const row of currentRows) {
      if (animatedCount >= MAX_FADED_ROWS_PER_UPDATE) break;
      const key = row.getAttribute('data-row-key') ?? row.getAttribute('data-chat-id');
      if (!key) continue;
      const layout = snapshots.get(key);
      if (!layout) continue;
      const prev = previous.get(key);
      if (!prev) {
        if (typeof row.animate === 'function') {
          const anim = row.animate(
            [{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'translateY(0)' }],
            { duration: 160, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
          );
          activeAnimations.push(anim);
          animatedCount += 1;
        }
        continue;
      }
      const deltaY = prev.top - layout.top;
      if (Math.abs(deltaY) < 2 || Math.abs(deltaY) > parent.clientHeight) continue;
      if (typeof row.animate === 'function') {
        const anim = row.animate(
          [{ transform: `translateY(${deltaY}px)` }, { transform: 'translateY(0)' }],
          { duration: 200, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
        );
        activeAnimations.push(anim);
        animatedCount += 1;
      }
    }
  };

  return { capture, play, cancel };
}

/** Reveal an element inside its nearest sidebar scroll container without scrolling ancestor panes. */
export function scrollSidebarItemIntoView(
  element: HTMLElement | null,
  containerSelector = '[data-sidebar-chat-scroll]',
): void {
  if (!element || element.getClientRects().length === 0) return;
  const container = element.closest<HTMLElement>(containerSelector);
  if (!container || container.clientHeight <= 0) return;
  const itemRect = element.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  const top = itemRect.top - containerRect.top + container.scrollTop;
  const bottom = top + itemRect.height;
  if (top < container.scrollTop) container.scrollTop = top;
  else if (bottom > container.scrollTop + container.clientHeight) {
    container.scrollTop = bottom - container.clientHeight;
  }
}

/** Move keyboard focus across navigable sidebar items (rows, section toggles, project folders) with Home/End/Arrow keys. */
export function handleSidebarTreeKeyDown(
  event: React.KeyboardEvent<HTMLElement>,
  container: HTMLElement | null,
): boolean {
  if (!container) return false;
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  if (event.target instanceof Element && (
    !container.contains(event.target) || event.target.closest('input, textarea, select, [role="menu"], [contenteditable="true"]')
  )) return false;
  const key = event.key;
  if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End' && key !== 'ArrowLeft' && key !== 'ArrowRight') {
    return false;
  }

  const items = Array.from(container.querySelectorAll<HTMLElement>(
    '[data-sidebar-tree-item="true"]:not([hidden]):not([aria-disabled="true"])',
  )).filter(el => el.offsetParent !== null);
  if (items.length === 0) return false;

  const activeEl = document.activeElement instanceof HTMLElement
    ? document.activeElement.closest<HTMLElement>('[data-sidebar-tree-item="true"]')
    : null;
  const currentIndex = activeEl ? items.indexOf(activeEl) : -1;

  if (key === 'ArrowRight' && activeEl?.getAttribute('aria-expanded') === 'false') {
    event.preventDefault();
    activeEl.click();
    return true;
  }
  if (key === 'ArrowRight') return false;
  if (key === 'ArrowLeft') {
    if (activeEl?.getAttribute('aria-expanded') === 'true') {
      event.preventDefault();
      activeEl.click();
      return true;
    }
    const parentGroup = activeEl?.closest('[data-sidebar-section-group]')?.querySelector<HTMLElement>('[data-sidebar-tree-item="true"][aria-expanded]');
    if (parentGroup && parentGroup !== activeEl) {
      event.preventDefault();
      parentGroup.focus({ preventScroll: true });
      scrollSidebarItemIntoView(parentGroup);
      return true;
    }
    return false;
  }

  let nextIndex = 0;
  if (key === 'Home') nextIndex = 0;
  else if (key === 'End') nextIndex = items.length - 1;
  else if (key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : Math.min(items.length - 1, currentIndex + 1);
  else if (key === 'ArrowUp') nextIndex = currentIndex < 0 ? items.length - 1 : Math.max(0, currentIndex - 1);

  if (nextIndex === currentIndex && currentIndex >= 0) {
    event.preventDefault();
    return true;
  }
  const next = items[nextIndex];
  if (!next) return false;
  event.preventDefault();
  next.focus({ preventScroll: true });
  scrollSidebarItemIntoView(next);
  return true;
}

/** Restore keyboard focus when a focused row transitions across shelves inside the sidebar container. */
export function observeSidebarFocusRecovery(
  container: HTMLElement | null,
  getFocusedKey: () => string | null,
): () => void {
  if (!container || typeof MutationObserver === 'undefined') return () => {};
  const observer = new MutationObserver(() => {
    const key = getFocusedKey();
    if (!key) return;
    if (document.activeElement !== document.body && document.activeElement !== container) return;
    const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(key) : key.replace(/["\\]/g, '\\$&');
    const replacement = container.querySelector<HTMLElement>(
      `${THREAD_ROW_SELECTOR}[data-chat-id="${escaped}"], ${THREAD_ROW_SELECTOR}[data-row-key="${escaped}"]`,
    );
    if (replacement?.offsetParent) replacement.focus({ preventScroll: true });
  });
  observer.observe(container, { childList: true, subtree: true });
  return () => observer.disconnect();
}

export const CHAT_MENU_INSET = 8;
export const CHAT_MENU_GAP = 4;
export const CHAT_SUBMENU_WIDTH = 224;
export const CHAT_SUBMENU_MAX_HEIGHT = 360;

export type ChatSubmenuPlacement = {
  side: 'right' | 'left' | 'stacked';
  left: number;
  top: number;
  width: number;
  maxHeight: number;
};

/** Compute viewport-safe side flyout (or narrow-screen stacked) coordinates for a sidebar menu submenu. */
export function getChatSubmenuPlacement(
  parent: Pick<DOMRect, 'left' | 'right' | 'top' | 'width'>,
  triggerTop: number,
  panelHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  preferredWidth = CHAT_SUBMENU_WIDTH,
): ChatSubmenuPlacement {
  const availableWidth = Math.max(0, viewportWidth - 2 * CHAT_MENU_INSET);
  const flyoutWidth = Math.min(preferredWidth, availableWidth);
  const rightStart = parent.right + CHAT_MENU_GAP;
  const leftStart = parent.left - CHAT_MENU_GAP - flyoutWidth;
  const side = rightStart + flyoutWidth <= viewportWidth - CHAT_MENU_INSET
    ? 'right' : leftStart >= CHAT_MENU_INSET ? 'left' : 'stacked';
  const width = side === 'stacked' ? Math.min(parent.width, availableWidth) : flyoutWidth;
  const stackedLeft = Math.max(CHAT_MENU_INSET, Math.min(parent.left, viewportWidth - width - CHAT_MENU_INSET));
  const left = side === 'right' ? rightStart : side === 'left' ? leftStart : stackedLeft;
  const maxHeight = Math.max(0, Math.min(CHAT_SUBMENU_MAX_HEIGHT, viewportHeight - 2 * CHAT_MENU_INSET));
  const height = Math.min(panelHeight, maxHeight);
  const preferredTop = side === 'stacked' ? parent.top : triggerTop - 5;
  const top = Math.max(CHAT_MENU_INSET, Math.min(preferredTop, viewportHeight - height - CHAT_MENU_INSET));
  return { side, left, top, width, maxHeight };
}
