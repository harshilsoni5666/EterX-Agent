'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export type DesktopReleaseNotes = {
  version: string;
  summary: string;
  sections: Array<{
    kind: 'new' | 'improved' | 'fixed' | 'security';
    items: Array<{ title: string; description: string }>;
  }>;
};

export type DesktopUpdateState = {
  revision?: number;
  status: 'idle' | 'development' | 'unsupported' | 'checking' | 'pending' | 'available' | 'downloading' | 'current' | 'ready' | 'installing' | 'error';
  currentVersion: string;
  availableVersion?: string | null;
  percent: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  downloadReady?: boolean;
  message: string;
  supported?: boolean;
  automaticChecks?: boolean;
  manualInstall?: boolean;
  lastCheckedAt?: string | null;
  lastCheckAttemptAt?: string | null;
  nextCheckAt?: string | null;
  checkError?: string | null;
  checkErrorVisible?: boolean;
  checking?: boolean;
  openSettingsRequest?: number | null;
  platform?: string;
  architecture?: string;
  packageType?: string;
  updateHost?: string;
  releasePage?: string;
  releaseName?: string | null;
  releaseDate?: string | null;
  releaseNotes?: DesktopReleaseNotes | null;
  updateAvailableUnread?: boolean;
  lastInstall?: {
    status: 'succeeded' | 'incomplete';
    version: string;
    completedAt: string;
    message: string;
  } | null;
};

export type UpdateAction = 'checkForUpdates' | 'downloadUpdate' | 'installUpdate';
export type UpdateControlAction = UpdateAction | 'openSettings';

export type DesktopUpdateControlMode =
  | 'unavailable'
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error';

export type DesktopUpdateRingVariant =
  | 'none'
  | 'available'
  | 'indeterminate'
  | 'determinate'
  | 'verifying'
  | 'full'
  | 'error'
  | 'error-progress'
  | 'error-full';

export type DesktopUpdateControl = {
  mode: DesktopUpdateControlMode;
  action: UpdateControlAction | null;
  busy: boolean;
  progress: number;
  ring: DesktopUpdateRingVariant;
  icon: 'download' | 'restart';
  showDot: boolean;
  label: string;
  progressText?: string;
  detail?: string;
  note?: string;
  ariaLabel: string;
};

export function formatUpdateBytes(value?: number): string {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let size = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && size >= 1024; index += 1) {
    size /= 1024;
    unit = units[index];
  }
  return `${size >= 100 ? size.toFixed(0) : size.toFixed(1)} ${unit}`;
}

export function formatUpdateEta(transferred = 0, total = 0, bytesPerSecond = 0): string {
  const remaining = Math.max(0, Number(total) - Number(transferred));
  const rate = Number(bytesPerSecond) || 0;
  if (remaining <= 0 || rate <= 0) return '';
  const seconds = Math.max(1, Math.round(remaining / rate));
  if (seconds < 60) return `${seconds}s left`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60) return remSeconds > 0 ? `${minutes}m ${remSeconds}s left` : `${minutes}m left`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m left` : `${hours}h left`;
}

function clampUpdatePercent(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, Math.min(100, numeric));
}

function formatVersionLabel(version?: string | null): string {
  const trimmed = typeof version === 'string' ? version.trim() : '';
  if (!trimmed || trimmed === 'development') return '';
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`;
}

export function resolveDesktopUpdateControl(
  state: DesktopUpdateState,
  actionPending: UpdateAction | null = null,
  actionError = '',
): DesktopUpdateControl {
  const percent = clampUpdatePercent(state.percent);
  const availableLabel = formatVersionLabel(state.availableVersion);
  const currentLabel = formatVersionLabel(state.currentVersion);
  const trimmedActionError = actionError.trim();
  const totalBytes = Number(state.total) || 0;
  const transferredBytes = Number(state.transferred) || 0;
  const speedBytes = Number(state.bytesPerSecond) || 0;
  const hasAvailable = Boolean(state.availableVersion);

  if (state.status === 'installing' || actionPending === 'installUpdate') {
    return {
      mode: 'installing',
      action: null,
      busy: true,
      progress: 100,
      ring: 'verifying',
      icon: 'restart',
      showDot: false,
      label: 'Restarting to update…',
      detail: state.message || (availableLabel ? `Preparing ${availableLabel}` : 'EterX will reopen automatically'),
      ariaLabel: availableLabel ? `Restarting to install EterX ${availableLabel}` : 'Restarting to update',
    };
  }

  if (state.status === 'downloading' || actionPending === 'downloadUpdate') {
    if (percent >= 100) {
      return {
        mode: 'verifying',
        action: null,
        busy: true,
        progress: 100,
        ring: 'verifying',
        icon: 'download',
        showDot: false,
        label: 'Verifying update',
        progressText: '100%',
        detail: availableLabel ? `EterX ${availableLabel} · Checking integrity` : 'Checking package integrity',
        ariaLabel: availableLabel ? `Verifying EterX ${availableLabel}` : 'Verifying update',
      };
    }

    if (percent > 0) {
      const rounded = Math.floor(percent);
      const transferPart = totalBytes > 0
        ? `${formatUpdateBytes(transferredBytes)} / ${formatUpdateBytes(totalBytes)}`
        : transferredBytes > 0
          ? formatUpdateBytes(transferredBytes)
          : '';
      const speedPart = speedBytes > 0 ? `${formatUpdateBytes(speedBytes)}/s` : '';
      const etaPart = totalBytes > 0 ? formatUpdateEta(transferredBytes, totalBytes, speedBytes) : '';
      const detail = [availableLabel, transferPart, speedPart, etaPart].filter(Boolean).join(' · ') || undefined;
      return {
        mode: 'downloading',
        action: null,
        busy: true,
        progress: percent,
        ring: 'determinate',
        icon: 'download',
        showDot: false,
        label: 'Downloading update',
        progressText: `${rounded}%`,
        detail,
        ariaLabel: availableLabel
          ? `Downloading EterX ${availableLabel}, ${rounded}%`
          : `Downloading update, ${rounded}%`,
      };
    }

    const sizePart = totalBytes > 0 ? formatUpdateBytes(totalBytes) : '';
    return {
      mode: 'downloading',
      action: null,
      busy: true,
      progress: 0,
      ring: 'indeterminate',
      icon: 'download',
      showDot: false,
      label: 'Starting download…',
      detail: [availableLabel ? `EterX ${availableLabel}` : '', sizePart || 'Connecting…'].filter(Boolean).join(' · '),
      ariaLabel: availableLabel ? `Starting download for EterX ${availableLabel}` : 'Starting update download',
    };
  }

  if (state.downloadReady && hasAvailable) {
    if (state.status === 'error') {
      const errorText = trimmedActionError || state.message || 'Could not restart to finish updating.';
      return {
        mode: 'error',
        action: 'installUpdate',
        busy: false,
        progress: 100,
        ring: 'error-full',
        icon: 'restart',
        showDot: true,
        label: 'Restart failed',
        detail: errorText,
        note: 'Click to retry restart and update',
        ariaLabel: `Restart failed for EterX ${availableLabel || 'update'}, click to retry`,
      };
    }

    return {
      mode: 'ready',
      action: 'installUpdate',
      busy: false,
      progress: 100,
      ring: 'full',
      icon: 'restart',
      showDot: false,
      label: 'Restart to update',
      progressText: availableLabel || undefined,
      detail: 'Downloaded and verified · Click to restart',
      ariaLabel: availableLabel
        ? `EterX ${availableLabel} is ready, click to restart and update`
        : 'Update is ready, click to restart and update',
    };
  }

  if (state.checking || state.status === 'checking' || actionPending === 'checkForUpdates') {
    return {
      mode: 'checking',
      action: 'openSettings',
      busy: true,
      progress: 0,
      ring: 'indeterminate',
      icon: 'download',
      showDot: false,
      label: 'Checking for updates…',
      detail: currentLabel ? `Current version ${currentLabel}` : undefined,
      note: 'Click to open updates',
      ariaLabel: 'Checking for updates, click to open application updates',
    };
  }

  if (state.status === 'error' && hasAvailable) {
    const errorText = trimmedActionError || state.message || 'Download could not finish.';
    return {
      mode: 'error',
      action: 'downloadUpdate',
      busy: false,
      progress: percent,
      ring: percent > 0 ? 'error-progress' : 'error',
      icon: 'download',
      showDot: true,
      label: 'Download failed',
      progressText: percent > 0 ? `${Math.floor(percent)}%` : undefined,
      detail: errorText,
      note: 'Click to retry download',
      ariaLabel: `Download failed for EterX ${availableLabel || 'update'}, click to retry`,
    };
  }

  if (hasAvailable && state.status === 'available') {
    const sizePart = totalBytes > 0 ? formatUpdateBytes(totalBytes) : '';
    const detail = [sizePart, 'Click to download'].filter(Boolean).join(' · ');
    const note = trimmedActionError || (state.checkErrorVisible && state.checkError ? state.checkError : undefined);
    return {
      mode: 'available',
      action: 'downloadUpdate',
      busy: false,
      progress: 0,
      ring: 'none',
      icon: 'download',
      showDot: true,
      label: 'Update available',
      progressText: availableLabel || undefined,
      detail,
      note,
      ariaLabel: availableLabel
        ? `EterX ${availableLabel} available, click to download`
        : 'Update available, click to download',
    };
  }

  if (state.status === 'error' || (trimmedActionError && state.status !== 'development' && state.status !== 'unsupported')) {
    const errorText = trimmedActionError || state.message || 'Could not check for updates.';
    return {
      mode: 'error',
      action: 'openSettings',
      busy: false,
      progress: 0,
      ring: 'error',
      icon: 'download',
      showDot: true,
      label: 'Update check failed',
      detail: errorText,
      note: 'Click to open updates',
      ariaLabel: 'Update check failed, click to open application updates',
    };
  }

  if (state.status === 'development' || state.status === 'unsupported') {
    return {
      mode: 'unavailable',
      action: 'openSettings',
      busy: false,
      progress: 0,
      ring: 'none',
      icon: 'download',
      showDot: false,
      label: state.status === 'unsupported' ? 'Updates unavailable' : 'Updates',
      detail: trimmedActionError || (state.status === 'unsupported'
        ? state.message || 'In-app updates are unavailable for this package.'
        : 'Open application updates'),
      ariaLabel: state.status === 'unsupported' ? 'Updates unavailable, open application updates' : 'Open application updates',
    };
  }

  if (state.status === 'pending') {
    return {
      mode: 'idle',
      action: 'openSettings',
      busy: false,
      progress: 0,
      ring: 'none',
      icon: 'download',
      showDot: false,
      label: 'Preparing release',
      detail: state.message || 'Open application updates',
      ariaLabel: 'Release is being prepared, open application updates',
    };
  }

  if (state.status === 'current') {
    return {
      mode: 'idle',
      action: 'openSettings',
      busy: false,
      progress: 0,
      ring: 'none',
      icon: 'download',
      showDot: false,
      label: 'Up to date',
      detail: currentLabel ? `EterX ${currentLabel} · Open updates` : 'Open application updates',
      ariaLabel: currentLabel ? `EterX ${currentLabel} is up to date, open application updates` : 'Up to date, open application updates',
    };
  }

  return {
    mode: 'idle',
    action: 'openSettings',
    busy: false,
    progress: 0,
    ring: 'none',
    icon: 'download',
    showDot: false,
    label: 'Updates',
    detail: currentLabel ? `EterX ${currentLabel} · Open updates` : 'Open application updates',
    ariaLabel: 'Open application updates',
  };
}
const initialState: DesktopUpdateState = {
  revision: 0,
  status: 'development',
  currentVersion: 'development',
  percent: 0,
  automaticChecks: false,
  message: 'Desktop updates are available in the installed application.',
};

export function useDesktopUpdates(enabled = true) {
  const [updateState, setUpdateState] = useState(initialState);
  const [updateActionError, setUpdateActionError] = useState('');
  const [updateActionPending, setUpdateActionPending] = useState<UpdateAction | null>(null);
  const actionInFlight = useRef(false);
  const latestRevision = useRef(0);
  const applyDesktopUpdateState = useCallback((incoming: DesktopUpdateState | null | undefined) => {
    if (!incoming || typeof incoming !== 'object' || typeof incoming.status !== 'string') return;
    if (typeof incoming.revision === 'number' && Number.isFinite(incoming.revision)) {
      if (incoming.revision < latestRevision.current) return;
      latestRevision.current = incoming.revision;
    }
    // State broadcasts (including viewed acknowledgements) must not erase an
    // IPC action failure before the user has a chance to read and retry it.
    setUpdateState(incoming);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const api = (window as any).electronAPI;
    if (typeof api?.getUpdateState !== 'function') return;
    let active = true;
    const apply = (incoming: DesktopUpdateState) => {
      if (active) applyDesktopUpdateState(incoming);
    };
    const unsubscribe = api.onUpdateState?.(apply);
    api.getUpdateState().then((incoming: DesktopUpdateState) => {
      if (active) setUpdateActionError('');
      apply(incoming);
    }).catch(() => {
      if (active) setUpdateActionError('Could not read the desktop update status. Reopen Settings to try again.');
    });
    return () => { active = false; unsubscribe?.(); };
  }, [enabled, applyDesktopUpdateState]);

  const runUpdateAction = useCallback(async (action: UpdateAction) => {
    if (actionInFlight.current) return;
    const api = (window as any).electronAPI;
    setUpdateActionError('');
    if (typeof api?.[action] !== 'function') {
      setUpdateActionError('This action is available in the installed EterX desktop application.');
      return;
    }
    actionInFlight.current = true;
    setUpdateActionPending(action);
    try {
      const result = await api[action]();
      if (result && typeof result === 'object') applyDesktopUpdateState(result);
      else if (result === false) {
        // Older desktop bridges return a boolean for a declined installation.
        if (typeof api.getUpdateState === 'function') applyDesktopUpdateState(await api.getUpdateState());
        setUpdateActionError('The update action could not finish. Review the status above and try again.');
      }
    } catch {
      setUpdateActionError('Could not complete the update action. Please try again.');
    } finally {
      actionInFlight.current = false;
      setUpdateActionPending(null);
    }
  }, [applyDesktopUpdateState]);

  const markUpdateViewed = useCallback((successfulInstallCompletedAt?: string) => {
    const api = (window as any).electronAPI;
    if (typeof api?.markUpdateViewed !== 'function') return;
    // A failed acknowledgement must not block downloading or erase availability.
    void api.markUpdateViewed(successfulInstallCompletedAt).then(applyDesktopUpdateState).catch(() => {});
  }, [applyDesktopUpdateState]);

  return { updateState, updateActionError, updateActionPending, runUpdateAction, markUpdateViewed };
}
