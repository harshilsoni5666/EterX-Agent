'use client';

import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, AudioLines, LoaderCircle, MicOff, RotateCw, X } from 'lucide-react';
import { getClientPlatform } from '../../lib/platform';
import type { MicrophoneIssue } from '../../lib/microphone';
import styles from './microphone-help-dialog.module.css';

type SettingsBridge = { openMicrophoneSettings?: (panel: 'privacy' | 'input') => Promise<boolean> };

const accessSteps = {
  windows: [
    'Open Settings → Privacy & security → Microphone. On Windows 10, choose Privacy.',
    'Turn on Microphone access and Let desktop apps access your microphone.',
  ],
  macos: [
    'Open System Settings → Privacy & Security → Microphone.',
    'Turn on EterX. If macOS asks, quit EterX and reopen it.',
  ],
  linux: [
    'Allow EterX to use the microphone in Privacy or app permissions, if available.',
    'In Sound → Input, select your microphone and unmute it.',
  ],
  web: [
    'Open the site permissions beside the address bar.',
    'Allow the microphone for this site, then try again.',
  ],
};

const deviceHelp = {
  selected: ['Selected microphone unavailable', 'Reconnect your microphone or choose System default in Settings → Voice.'],
  missing: ['No microphone found', 'Connect a microphone and select it as an input in your sound settings.'],
  busy: ['Microphone unavailable', 'Close other apps that may be using this microphone. Check the input device and its permissions.'],
  disconnected: ['Microphone disconnected', 'Your draft is still here. Reconnect the device or select another input in Settings → Voice.'],
  silent: ['No microphone signal', 'Unmute your microphone and check that the input level moves when you speak.'],
};

export function MicrophoneHelpDialog({ issue, onDismiss, onRetry, onVoiceSettings, disabled }: {
  issue: MicrophoneIssue;
  onDismiss: () => void;
  onRetry: () => void;
  onVoiceSettings?: () => void;
  disabled?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const outside = useRef(false);
  const titleId = useId();
  const detailId = useId();
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const privacy = issue === 'denied' || issue === 'restricted';
  const [title, detail] = privacy
    ? issue === 'restricted'
      ? ['Microphone access is restricted', 'If the switch is locked, ask the person who manages this device to allow microphone access.']
      : ['Microphone access is off', 'Allow microphone access, then return here and try again.']
    : deviceHelp[issue];
  const api = (window as Window & { electronAPI?: SettingsBridge }).electronAPI;
  const platform = api ? getClientPlatform() : 'web';
  const voiceSettings = !privacy && onVoiceSettings;
  const canOpen = voiceSettings || api?.openMicrophoneSettings;

  useLayoutEffect(() => {
    const node = dialog.current!;
    const previous = document.activeElement;
    node.showModal();
    return () => {
      node.close();
      if (previous instanceof HTMLElement && previous.isConnected && !previous.closest('[inert]')) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  const openSettings = async () => {
    if (voiceSettings) {
      onDismiss();
      voiceSettings();
      return;
    }
    setOpening(true);
    setFailed(false);
    try {
      const opened = await api?.openMicrophoneSettings?.(privacy ? 'privacy' : 'input');
      if (dialog.current) setFailed(!opened);
    } catch {
      if (dialog.current) setFailed(true);
    } finally {
      if (dialog.current) setOpening(false);
    }
  };

  return createPortal(
    <dialog
      ref={dialog}
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={detailId}
      className={styles.dialog}
      onCancel={event => { event.preventDefault(); onDismiss(); }}
      onKeyDown={event => event.stopPropagation()}
      onPointerDown={event => {
        event.stopPropagation();
        outside.current = event.target === event.currentTarget;
      }}
      onClick={event => {
        event.stopPropagation();
        if (outside.current && event.target === event.currentTarget) onDismiss();
      }}
    >
      <div className={styles.card}>
        <div className={styles.header}>
          <span className={styles.icon} aria-hidden="true">
            {privacy ? <MicOff size={21} /> : <AudioLines size={21} />}
          </span>
          <button type="button" className={styles.close} aria-label="Close microphone help" onClick={onDismiss}>
            <X size={17} aria-hidden="true" />
          </button>
        </div>
        <h2 id={titleId}>{title}</h2>
        <div id={detailId} className={styles.detail}>
          <p>{detail}</p>
          {privacy && <ol className={styles.steps}>
            {accessSteps[platform].map(step => <li key={step}>{step}</li>)}
          </ol>}
        </div>
        {failed && <p className={styles.failure} role="alert">
          {privacy ? 'Settings couldn’t open automatically. Follow the steps above.' : 'Open your system sound settings and check the input device.'}
        </p>}
        <div className={styles.actions}>
          <button type="button" className={canOpen ? styles.secondary : styles.primary} disabled={disabled || opening}
            onClick={() => { onDismiss(); onRetry(); }}>
            <RotateCw size={14} aria-hidden="true" /> Try again
          </button>
          {canOpen && <button type="button" className={styles.primary} disabled={opening}
            onClick={() => void openSettings()} aria-busy={opening}>
            {voiceSettings ? 'Voice settings' : 'Open settings'}
            {opening ? <LoaderCircle className="motion-safe:animate-spin" size={15} aria-hidden="true" />
              : <ArrowUpRight size={15} aria-hidden="true" />}
          </button>}
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
