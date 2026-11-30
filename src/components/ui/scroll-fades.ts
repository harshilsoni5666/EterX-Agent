import { useLayoutEffect, type RefObject } from 'react';

export function updateVerticalScrollFades(element: HTMLElement) {
  const range = element.scrollHeight - element.clientHeight;
  element.toggleAttribute('data-fade-top', range > 1 && element.scrollTop > 1);
  element.toggleAttribute('data-fade-bottom', range > 1 && range - element.scrollTop > 1);
}

function updateHorizontalScrollFades(element: HTMLElement) {
  const range = element.scrollWidth - element.clientWidth;
  const offset = getComputedStyle(element).direction === 'rtl' ? range + element.scrollLeft : element.scrollLeft;
  element.toggleAttribute('data-fade-left', range > 1 && offset > 1);
  element.toggleAttribute('data-fade-right', range > 1 && range - offset > 1);
}

export function useScrollFades(
  viewportRef: RefObject<HTMLElement | null>,
  contentRef?: RefObject<HTMLElement | null>,
  horizontal = false,
) {
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const update = () => (horizontal ? updateHorizontalScrollFades : updateVerticalScrollFades)(viewport);
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    if (contentRef?.current) observer.observe(contentRef.current);
    viewport.addEventListener('scroll', update, { passive: true });
    update();

    return () => {
      observer.disconnect();
      viewport.removeEventListener('scroll', update);
    };
  }, [contentRef, horizontal, viewportRef]);
}
