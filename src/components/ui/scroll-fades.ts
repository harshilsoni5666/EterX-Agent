import { useLayoutEffect, type RefObject } from 'react';

export function updateVerticalScrollFades(element: HTMLElement) {
  const range = element.scrollHeight - element.clientHeight;
  element.toggleAttribute('data-fade-top', range > 1 && element.scrollTop > 1);
  element.toggleAttribute('data-fade-bottom', range > 1 && range - element.scrollTop > 1);
}

export function useVerticalScrollFades(
  viewportRef: RefObject<HTMLElement | null>,
  contentRef?: RefObject<HTMLElement | null>,
) {
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const update = () => updateVerticalScrollFades(viewport);
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    if (contentRef?.current) observer.observe(contentRef.current);
    viewport.addEventListener('scroll', update, { passive: true });
    update();

    return () => {
      observer.disconnect();
      viewport.removeEventListener('scroll', update);
    };
  }, [contentRef, viewportRef]);
}
