'use client';

import { useLayoutEffect, useRef } from 'react';
import { isAppVisible, subscribeAppVisibility } from '../../lib/app-visibility';

export function DesktopPreviewSlot({ tabId, x, y }: { tabId: string; x: number; y: number }) {
  const slot = useRef<HTMLDivElement>(null);
  const schedule = useRef<() => void>(undefined);
  useLayoutEffect(() => { schedule.current?.(); }, [x, y]);
  useLayoutEffect(() => {
    const api = (window as any).electronAPI;
    const node = slot.current;
    if (!api?.workspaceBrowserBounds || !node) return;
    let pending = 0;
    const update = () => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(() => {
        const rect = node.getBoundingClientRect();
        api.workspaceBrowserBounds(tabId,
          isAppVisible() && rect.width > 0 && rect.height > 0 ? rect.toJSON() : null, 'mini');
      });
    };
    schedule.current = update;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    const stopVisibility = subscribeAppVisibility(update);
    window.addEventListener('resize', update);
    update();
    return () => {
      cancelAnimationFrame(pending);
      schedule.current = undefined;
      observer.disconnect();
      stopVisibility();
      window.removeEventListener('resize', update);
      api.workspaceBrowserBounds(tabId, null, 'mini');
    };
  }, [tabId]);
  return <div ref={slot} className="eterx-preview-native-slot" aria-label="Desktop browser preview" />;
}
