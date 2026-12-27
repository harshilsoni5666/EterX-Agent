'use client';

import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import styles from './device.module.css';

/** Clean geometric platform glyph balanced to Lucide's optical weight. */
export function AndroidMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M17.523 15.34a.937.937 0 1 1 0-1.874.937.937 0 0 1 0 1.874m-11.046 0a.937.937 0 1 1 0-1.874.937.937 0 0 1 0 1.874m11.405-6.02 1.997-3.46a.416.416 0 0 0-.152-.567.416.416 0 0 0-.568.152L17.136 8.95a12.1 12.1 0 0 0-5.136-1.12 12.1 12.1 0 0 0-5.136 1.12L4.841 5.445a.416.416 0 0 0-.568-.152.416.416 0 0 0-.152.567l1.997 3.46C2.688 11.186.343 14.658 0 18.76h24c-.343-4.102-2.688-7.574-6.118-9.44" />
    </svg>
  );
}

/** Clean minimal iOS platform glyph balanced to Lucide's optical weight. */
export function AppleMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43m4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45" />
    </svg>
  );
}

export function CopyChip({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <button
      type="button"
      className={styles.copyChip}
      title={copied ? 'Copied' : label}
      aria-label={copied ? 'Copied' : label}
      data-copied={copied ? 'true' : undefined}
      onClick={event => {
        event.stopPropagation();
        void navigator.clipboard?.writeText(value).then(() => setCopied(true)).catch(() => {});
      }}
    >
      {copied ? <Check /> : <Copy />}
    </button>
  );
}
