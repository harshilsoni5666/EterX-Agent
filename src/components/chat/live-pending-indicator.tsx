'use client';

import { useEffect, useState } from 'react';
import { Shimmer } from '../ui/shimmer';

export function LivePendingIndicator({ className = '' }: { className?: string }) {
  return (
    <div
      className={`eterx-live-working-indicator eterx-live-feed-arrival flex w-fit max-w-full items-center ${className}`}
      role="status"
      aria-atomic="true"
    >
      <span className="eterx-thought-state-label">
        <Shimmer
          stableSweep
          durationMs={3000}
          className="eterx-thinking-shimmer min-w-0 truncate text-[15px] font-medium tracking-[-0.01em] text-[var(--eterx-ui-working-text)]"
        >
          Working
        </Shimmer>
      </span>
    </div>
  );
}

export function WorkNotePendingIndicator() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    // Give the note room to speak for the current activity before showing a status again.
    const timeout = setTimeout(() => setShow(true), 1500);
    return () => clearTimeout(timeout);
  }, []);

  return show ? <LivePendingIndicator className="mt-3" /> : null;
}
