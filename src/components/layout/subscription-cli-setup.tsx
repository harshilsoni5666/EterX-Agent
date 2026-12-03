'use client';

import { useId, useState, type ReactNode } from 'react';
import { FolderOpen, LoaderCircle, Search, Terminal } from 'lucide-react';
import styles from './subscription-providers.module.css';

type Props = {
  name: string;
  version: string | null;
  updateVersion?: string | null;
  executable: string;
  checked: boolean;
  checking: boolean;
  installing?: boolean;
  disabled: boolean;
  onFind: () => void;
  onUsePath: (path: string) => void;
  installAction?: ReactNode;
};

export function SubscriptionCliSetup({
  name, version, updateVersion, executable, checked, checking, installing, disabled, onFind, onUsePath, installAction,
}: Props) {
  const inputId = useId();
  const [draft, setDraft] = useState<string>();
  const [choosing, setChoosing] = useState(false);
  const [pickerError, setPickerError] = useState(false);
  const path = draft ?? executable;
  const selectFile = (typeof window === 'undefined' ? undefined : window as Window & {
    electronAPI?: { selectSubscriptionCli?: () => Promise<string | null> };
  })?.electronAPI?.selectSubscriptionCli;
  const scanning = checking || (!checked && !version);
  const detail = installing ? 'Downloading the CLI…' : scanning ? 'Checking installed locations…'
    : version ? 'Version ' + version + (updateVersion ? ' · ' + updateVersion + ' available' : '')
    : 'CLI not found. Install it or choose the executable.';

  async function browse() {
    if (!selectFile) return;
    setChoosing(true);
    setPickerError(false);
    try {
      const selected = await selectFile();
      if (selected) setDraft(selected);
    } catch {
      setPickerError(true);
    } finally {
      setChoosing(false);
    }
  }

  return <div className={styles.cliSetup}>
    <div className={styles.cliHeader}>
      <span className={styles.cliIcon} aria-hidden="true">
        {scanning || installing ? <LoaderCircle size={16} className="animate-spin" /> : <Terminal size={16} />}
      </span>
      <div className={styles.cliCopy}>
        <p className={styles.rowTitle}>{name} CLI</p>
        <p className={styles.bodyText} role="status">{detail}</p>
        {version && executable && <p className={styles.cliPath} title={executable}>{executable}</p>}
      </div>
      <div className={styles.cliActions}>
        <button type="button" className={styles.button} disabled={disabled || choosing} onClick={() => {
          setDraft(undefined);
          setPickerError(false);
          onFind();
        }}><Search size={14} aria-hidden="true" />Find CLI</button>
        {installAction}
      </div>
    </div>
    <details className={styles.cliDetails}>
      <summary>Executable path</summary>
      <form className={styles.cliForm} onSubmit={event => {
        event.preventDefault();
        setPickerError(false);
        onUsePath(path.trim());
      }}>
        <label className="sr-only" htmlFor={inputId}>{name} executable path</label>
        <input id={inputId} className={styles.field} value={path} onChange={event => setDraft(event.target.value)}
          disabled={disabled || choosing} maxLength={1024} placeholder="Absolute path to the CLI" autoComplete="off" spellCheck={false} />
        {selectFile && <button type="button" className={styles.button} disabled={disabled || choosing} onClick={() => void browse()}>
          <FolderOpen size={14} aria-hidden="true" />Browse…
        </button>}
        <button type="submit" className={styles.button} disabled={disabled || choosing || !path.trim()}>Use path</button>
      </form>
      {pickerError && <p role="alert" className={styles.bodyText}>Could not open the file picker. Enter the executable path above.</p>}
    </details>
  </div>;
}
