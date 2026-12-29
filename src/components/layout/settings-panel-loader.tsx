'use client';

import * as Dialog from '@radix-ui/react-dialog';
import { LoaderCircle, X } from 'lucide-react';
import { loadSettingsPanel } from '../../lib/preload-app-panel';
import { useSettingsNativeChrome } from '../../lib/settings-window-chrome';
import { createLazyPanel } from '../ui/lazy-panel';
import type { SettingsPanelProps } from './settings-panel';
import styles from './settings-panel.module.css';

function SettingsLoaderFallback({
  onClose,
  standalone,
  failed,
  slow,
  reloading,
  retry,
  reload,
}: {
  onClose: () => void;
  standalone?: boolean;
  failed: boolean;
  slow: boolean;
  reloading: boolean;
  retry: () => void;
  reload: () => void;
}) {
  const chrome = useSettingsNativeChrome();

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
    return (
      <div
        className={`eterx-settings-panel ${styles.standaloneShell} ${styles.loadState}`}
        data-standalone="true"
        data-native={chrome.isNative ? 'true' : 'false'}
        data-platform={chrome.platform}
        style={chrome.style}
      >
        {chrome.isNative && <div className={styles.modalDragStrip} data-settings-drag="true" aria-hidden="true" />}
        {status}
      </div>
    );
  }

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <div
          className={`eterx-settings-panel ${styles.modalOverlay}`}
          data-standalone="false"
          data-native={chrome.isNative ? 'true' : 'false'}
          data-platform={chrome.platform}
          style={chrome.style}
        >
          <Dialog.Overlay className={styles.backdrop} />
          {chrome.isNative && <div className={styles.modalDragStrip} data-settings-drag="true" aria-hidden="true" />}
          <Dialog.Content
            className={`eterx-settings-dialog ${styles.dialog} ${styles.loadState}`}
            data-standalone="false"
            data-native={chrome.isNative ? 'true' : 'false'}
            data-platform={chrome.platform}
            aria-describedby={undefined}
          >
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
}

// Settings also initializes preferences and registers its save handlers while closed.
export const SettingsPanelLoader = createLazyPanel<SettingsPanelProps>('Settings', loadSettingsPanel, {
  retryKey: ({ isOpen }) => isOpen,
  renderFallback: ({ isOpen, onClose, standalone }, state) => {
    if (!isOpen) return null;
    return <SettingsLoaderFallback onClose={onClose} standalone={standalone} {...state} />;
  },
});
