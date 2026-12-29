'use client';

import { useId, useState, type ReactNode } from 'react';
import { ChevronRight, FolderOpen, LoaderCircle, Search, Terminal } from 'lucide-react';
import type { AntigravityDownloadProgress } from '../../lib/antigravity-contract';
import styles from './subscription-providers.module.css';

type Props = {
  name: string;
  version: string | null;
  updateVersion?: string | null;
  executable: string;
  checked: boolean;
  checking: boolean;
  installing?: boolean;
  download?: AntigravityDownloadProgress | null;
  disabled: boolean;
  onFind: () => void;
  onUsePath: (path: string) => void;
  installAction?: ReactNode;
};

function formatDownloadPhase(phase?: AntigravityDownloadProgress['phase']): string {
  switch (phase) {
    case 'checking': return 'Checking latest release…';
    case 'extracting': return 'Extracting runtime…';
    case 'verifying': return 'Verifying runtime…';
    default: return 'Downloading update…';
  }
}

function formatDownloadBytes(progress?: AntigravityDownloadProgress | null): string | null {
  if (!progress) return null;
  const mb = (bytes: number) => (bytes / 1_000_000).toFixed(1);
  if (progress.totalBytes != null && progress.totalBytes > 0) {
    return `${mb(progress.downloadedBytes)} / ${mb(progress.totalBytes)} MB`;
  }
  if (progress.downloadedBytes > 0) {
    return `${mb(progress.downloadedBytes)} MB`;
  }
  return null;
}

export function SubscriptionCliSetup({
  name, version, updateVersion, executable, checked, checking, installing, download, disabled, onFind, onUsePath, installAction,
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
  const phaseDetail = formatDownloadPhase(download?.phase);
  const bytesDetail = formatDownloadBytes(download);
  const percent = download?.percent != null ? Math.max(0, Math.min(100, download.percent)) : null;
  const detail = installing ? phaseDetail : scanning ? 'Checking installed locations…'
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
    {installing && <div className={styles.cliProgress}>
      <div className={styles.cliProgressMeta}>
        <span className={styles.cliProgressBytes}>{bytesDetail ?? phaseDetail}</span>
        <span className={styles.cliProgressPercent}>{percent !== null ? `${percent}%` : '…'}</span>
      </div>
      <div
        className={styles.progressTrack}
        role="progressbar"
        aria-label={`Downloading ${name} CLI`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
      >
        <div
          className={percent === null ? `${styles.progressFill} ${styles.progressIndeterminate}` : styles.progressFill}
          style={percent !== null ? { width: `${percent}%` } : undefined}
        />
      </div>
    </div>}
    <details className={styles.cliDetails}>
      <summary className={styles.cliSummary}>
        <ChevronRight size={13} className={styles.cliSummaryChevron} aria-hidden="true" />
        <span>Executable path</span>
      </summary>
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
      {pickerError && <p role="alert" className={styles.bodyText} style={{ color: 'var(--settings-danger)' }}>Could not open the file picker. Enter the executable path above.</p>}
    </details>
  </div>;
}
