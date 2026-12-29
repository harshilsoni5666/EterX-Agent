import { useLayoutEffect, useMemo, type RefObject } from 'react';
import { isAppVisible } from '../../lib/app-visibility';

/** Follow a growing scroll range with one frame loop that idles at the end. */
export function createBottomFollow(ref: RefObject<HTMLElement | null>) {
  let frame: number | null = null;
  let lastTime: number | undefined;
  let previousTop: number | undefined;
  let reducedMotion: MediaQueryList | undefined;

  const step = (time: number) => {
    frame = null;
    const from = previousTop;
    previousTop = undefined;
    const viewport = ref.current;
    if (!viewport?.isConnected || !isAppVisible()) {
      lastTime = undefined;
      return;
    }

    const top = viewport.scrollTop;
    const bottom = viewport.scrollHeight - viewport.clientHeight;
    const remaining = bottom - top;
    // Fractional zoom and very tall documents can clamp scrollTop short of
    // the reported end. Stop if the previous write made no progress. Resize
    // or another arrival can start a fresh pass when the range grows.
    if (remaining > 0.5 && top !== from) {
      reducedMotion ??= window.matchMedia('(prefers-reduced-motion: reduce)');
      const elapsed = lastTime === undefined ? 1000 / 60 : time - lastTime;
      const movement = remaining <= 2 || reducedMotion.matches
        ? remaining
        : Math.min(remaining, Math.max(1, Math.round(remaining * (1 - Math.exp(-elapsed / 34)))));
      viewport.scrollTo({ top: top + movement, behavior: 'instant' });
      if (movement < remaining) {
        lastTime = time;
        previousTop = top;
        frame = window.requestAnimationFrame(step);
        return;
      }
    }
    lastTime = undefined;
  };

  return {
    schedule() {
      if (frame === null && isAppVisible()) frame = window.requestAnimationFrame(step);
    },
    cancel() {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = null;
      lastTime = undefined;
      previousTop = undefined;
    },
    isPending: () => frame !== null,
  };
}

export function useBottomFollow(ref: RefObject<HTMLElement | null>) {
  const follow = useMemo(() => createBottomFollow(ref), [ref]);
  useLayoutEffect(() => follow.cancel, [follow]);

  return follow;
}
