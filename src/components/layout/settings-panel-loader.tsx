'use client';

import * as Dialog from '@radix-ui/react-dialog';
import { LoaderCircle, X } from 'lucide-react';
import { loadSettingsPanel } from '../../lib/preload-app-panel';
import { createLazyPanel } from '../ui/lazy-panel';
import type { SettingsPanelProps } from './settings-panel';
import styles from './settings-panel.module.css';

// Settings also initializes preferences and registers its save handlers while closed.
export const SettingsPanelLoader = createLazyPanel<SettingsPanelProps>('Settings', loadSettingsPanel, {
  retryKey: ({ isOpen }) => isOpen,
  renderFallback: ({ isOpen, onClose, standalone }, { failed, slow, reloading, retry, reload }) => {
    if (!isOpen) return null;

    const status = (
      <div className="max-w-xs text-center">
        {!failed && <LoaderCircle className="mx-auto mb-3 size-5 text-[var(--settings-muted)] motion-safe:animate-spin" aria-hidden="true" />}
        <p role="status" className="text-sm font-medium">{failed ? 'Settings couldn’t open' : 'Opening Settings…'}</p>
        {(slow || failed) && (
          <>
            <p className="mt-2 text-xs leading-relaxed text-[var(--settings-muted)]">
              {failed ? 'The download was interrupted. Try opening Settings again or reload the app.' : 'Settings is taking longer than usual to load.'}
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              {failed && <button type="button" className={styles.softButton} onClick={retry}>Try again</button>}
              <button type="button" className={styles.softButton} disabled={reloading} onClick={reload}>
                {reloading ? 'Reloading…' : 'Reload app'}
              </button>
            </div>
          </>
        )}
      </div>
    );

    if (standalone) {
      return <div className={`${styles.standaloneShell} ${styles.loadState}`}>{status}</div>;
    }

    return (
      <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
        <Dialog.Portal>
          <div className="eterx-settings-panel fixed inset-0 z-[99999] grid place-items-center">
            <Dialog.Overlay className={styles.backdrop} />
            <Dialog.Content className={`${styles.dialog} ${styles.loadState}`} data-standalone="false" aria-describedby={undefined}>
              <Dialog.Title className="sr-only">Settings</Dialog.Title>
              <Dialog.Close className={`${styles.closeButton} ${styles.loadClose}`} aria-label="Close settings">
                <X size={16} aria-hidden="true" />
              </Dialog.Close>
              {status}
            </Dialog.Content>
          </div>
        </Dialog.Portal>
      </Dialog.Root>
    );
  },
});
