import { useLayoutEffect, useRef, type RefObject } from 'react';
import { isAppVisible } from '../../lib/app-visibility';

const LIVE_TURN = '.eterx-chat-message-group[data-live="true"]';
// Markdown and paced text can replace many inline elements per frame. Tool
// arrivals are siblings of these prose roots, never descendants of them.
const PROSE = '.eterx-assistant-answer, .professional-thought';

/** Arrival polish only: never stage, buffer, fade out, or reorder content. */
export function useLiveFeedFlow(ref: RefObject<HTMLDivElement | null>, active: boolean, conversationIdentity: string) {
  const actionIdsByTurn = useRef(new WeakMap<Element, Set<string>>());

  useLayoutEffect(() => {
    const root = ref.current;
    if (!active || !root || typeof MutationObserver === 'undefined') return;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const seen = new WeakSet<Element>();
    const animations = new Set<Animation>();
    // Notes and thoughts already own their entrance. Include explicit action
    // wrappers so file, browser, progress, and generic tools arrive alike.
    const rowSelector = '[data-feed-arrival-group], [data-feed-action-id], .eterx-terminal-trace-row';
    const rememberAction = (row: Element, turn: Element) => {
      const id = row.getAttribute('data-feed-action-id');
      if (!id) return true;
      let ids = actionIdsByTurn.current.get(turn);
      if (!ids) {
        ids = new Set();
        actionIdsByTurn.current.set(turn, ids);
      }
      if (ids.has(id)) return false;
      ids.add(id);
      return true;
    };
    // Restored history is already present. Never replay entrances on opening
    // a conversation, changing its activity flag, or receiving another token.
    root.querySelectorAll(LIVE_TURN).forEach(turn => turn.querySelectorAll(rowSelector).forEach(row => {
      seen.add(row);
      rememberAction(row, turn);
    }));
    const observer = new MutationObserver(records => {
      const arrivals = new Set<Element>();
      for (const record of records) {
        if (!record.addedNodes.length || (record.target instanceof Element && record.target.closest(PROSE))) continue;
        for (const node of record.addedNodes) {
          if (!(node instanceof Element) || !root.contains(node)) continue;
          if (node.matches(rowSelector)) arrivals.add(node);
          if (node.childElementCount && !node.matches(PROSE)) {
            node.querySelectorAll(rowSelector).forEach(row => arrivals.add(row));
          }
        }
      }
      if (!arrivals.size) return;
      const allowMotion = isAppVisible() && !reducedMotion.matches;
      const animated = new Set<Element>();
      for (const row of arrivals) {
        const turn = row.closest(LIVE_TURN);
        if (!turn || seen.has(row)) continue;
        seen.add(row);
        if (!rememberAction(row, turn)) continue;
        if (row.matches('.eterx-terminal-trace-row') && row.closest('[data-feed-action-id]')) continue;
        if (!allowMotion || !row.isConnected || row.closest('.eterx-live-feed-arrival, [inert]')) continue;
        // Do not compound motion when both a group and its children arrive.
        let parent = row.parentElement;
        let parentArrived = false;
        while (parent && parent !== root) {
          if (animated.has(parent)) { parentArrived = true; break; }
          parent = parent.parentElement;
        }
        if (parentArrived || animations.size >= 3 || typeof row.animate !== 'function') continue;
        // A compositor-only entrance lets the activity viewport follow the new row.
        const animation = row.animate(
          [{ opacity: 0.88, transform: 'translateY(2px)' }, { opacity: 1, transform: 'translateY(0)' }],
          { duration: 130, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        );
        animated.add(row);
        animations.add(animation);
        void animation.finished.then(() => animations.delete(animation), () => animations.delete(animation));
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    const cancelMotion = () => { if (reducedMotion.matches) animations.forEach(animation => animation.cancel()); };
    reducedMotion.addEventListener('change', cancelMotion);
    return () => {
      observer.disconnect();
      reducedMotion.removeEventListener('change', cancelMotion);
      animations.forEach(animation => animation.cancel());
    };
  }, [active, conversationIdentity, ref]);
}
