'use client';

import { useEffect, useRef, useState } from 'react';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';

/** Decorative animation only needs to run while its surface can be seen. */
export function useAnimationVisibility<T extends Element>() {
  const ref = useRef<T>(null);
  const [visible, setVisible] = useState(true);
  const [motionAllowed, setMotionAllowed] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncMotion = () => setMotionAllowed(!reduced.matches);
    syncMotion();
    reduced.addEventListener('change', syncMotion);
    let intersecting = true;
    const syncVisibility = () => setVisible(intersecting && isAppVisible());
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      intersecting = entries.at(-1)?.isIntersecting ?? false;
      syncVisibility();
    });
    observer?.observe(element);
    const unsubscribeVisibility = subscribeAppVisibility(syncVisibility);
    syncVisibility();
    return () => {
      observer?.disconnect();
      reduced.removeEventListener('change', syncMotion);
      unsubscribeVisibility();
    };
  }, []);

  return { ref, visible, motionAllowed };
}
