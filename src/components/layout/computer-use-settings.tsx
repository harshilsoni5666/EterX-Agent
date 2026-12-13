'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { previewMiniPlayerStore, usePreviewState } from '../../lib/preview-mini-player-store';
import { ChevronRight, LockKeyhole, RefreshCw } from 'lucide-react';
import styles from './computer-use-settings.module.css';

type AccessSetting = 'browserAccess' | 'computerUse' | 'autoReview';

interface DesktopRuntimeStatus {
  platform?: string;
  driver?: {
    healthy?: boolean; installed?: boolean; version?: string; daemonRunning?: boolean;
    overall?: string; message?: string;
    health?: { checks?: Array<{ name?: string; status?: string; message?: string; hint?: string }> };
  };
}

interface ComputerUseSettingsProps {
  settings: Record<AccessSetting, boolean>;
  runtimeMessage: string;
  accessError?: string;
  platform: string;
  onSettingChange: (key: AccessSetting, value: boolean) => void;
}

function AccessRow({
  id,
  title,
  description,
  enabled,
  onChange,
}: {
  id: string;
  title: string;
  description: string;
  enabled: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div data-settings-search-target={id} tabIndex={-1} className={styles.row}>
      <div className={styles.copy}>
        <label className={styles.label} htmlFor={id}>{title}</label>
        <p className={styles.description} id={`${id}-description`}>{description}</p>
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={title}
        aria-describedby={`${id}-description`}
        className={styles.toggle}
        onClick={() => onChange(!enabled)}
      >
        <span className={styles.toggleThumb} />
      </button>
    </div>
  );
}

export function ComputerUseSettings({
  settings,
  runtimeMessage,
  accessError,
  platform,
  onSettingChange,
}: ComputerUseSettingsProps) {
  const [refreshing, setRefreshing] = useState(false);
  const preview = usePreviewState();
  useEffect(() => previewMiniPlayerStore.initialize(), []);
  const [desktopBusy, setDesktopBusy] = useState(false);
  const [desktopMessage, setDesktopMessage] = useState('');
  const [desktopRuntime, setDesktopRuntime] = useState<DesktopRuntimeStatus | null>(null);
  const [statusError, setStatusError] = useState('');
  const statusRequest = useRef(0);
  const hasStatus = useRef(false);
  const driver = desktopRuntime?.driver;
  const sharedCount = preview.sessions.filter(session => session.runtime === 'server').length;
  const platformId = desktopRuntime?.platform || platform;
  const platformLabel: Record<string, string> = {
    win32: 'Windows', windows: 'Windows', darwin: 'macOS', mac: 'macOS', linux: 'Linux', unknown: 'Detecting…',
  };
  const browserState = !settings.browserAccess ? 'Off' : sharedCount ? 'Active' : 'On';
  const unavailable = Boolean(statusError) || driver?.overall === 'unavailable';
  const checkingDesktop = !unavailable && (!driver || driver.overall === 'checking');
  const desktopState = !settings.computerUse ? 'Off' : desktopBusy ? 'Setting up\u2026' : unavailable ? 'Unavailable'
    : checkingDesktop ? 'Checking\u2026' : driver?.healthy ? 'Ready' : driver?.daemonRunning ? 'Needs attention'
      : driver?.installed ? 'Stopped' : 'Setup required';
  const driverState = unavailable ? 'Unavailable' : checkingDesktop ? 'Checking\u2026'
    : driver?.healthy ? (driver.version ? 'Cua ' + driver.version : 'Ready')
      : driver?.daemonRunning ? 'Needs attention' : driver?.installed ? 'Stopped' : 'Not installed';
  const platformHints: Record<string, string> = {
    darwin: 'Check Accessibility and Screen Recording access for Cua Driver, then refresh status.',
    win32: 'Use an unlocked Windows desktop in the same signed-in session as EterX.',
    linux: 'Check access to your graphical session. On Wayland, review the screen sharing and remote desktop prompts.',
  };
  const checks = driver?.health?.checks?.filter(check => !/^(pass|ok|healthy|ready)$/i.test(check.status || '')) || [];
  const firstHint = checks.find(check => check.hint)?.hint || (driver?.daemonRunning && platformHints[platformId]);

  const refreshDesktop = useCallback(async (force = false, signal?: AbortSignal) => {
    const request = ++statusRequest.current;
    try {
      const response = await fetch(`/api/computer/status${force ? '?refresh=1' : ''}`, {
        cache: 'no-store', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
      });
      const payload = await response.json();
      if (!response.ok || !payload.success || !payload.driver) throw new Error(payload.error || 'Desktop status is unavailable.');
      if (!signal?.aborted && request === statusRequest.current) {
        hasStatus.current = true;
        setDesktopRuntime(payload);
        setStatusError('');
      }
    } catch (error: any) {
      if (!signal?.aborted && request === statusRequest.current) setStatusError(error?.message || 'Could not refresh desktop status.');
    }
  }, []);

  useEffect(() => {
    if (desktopBusy || refreshing) return;
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true;
      try { await refreshDesktop(false, controller.signal); } finally { pending = false; }
    };
    // Manual requests already returned the latest driver state. Resume on
    // the next poll instead of immediately starting another probe.
    if (!hasStatus.current) void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 8000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [refreshDesktop, desktopBusy, refreshing]);

  const setupDesktop = async (action: 'start' | 'permissions') => {
    statusRequest.current += 1;
    setDesktopBusy(true);
    setDesktopMessage(action === 'start' ? 'Starting desktop service…' : 'Opening macOS permissions…');
    try {
      const response = await fetch('/api/computer/status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }), signal: AbortSignal.timeout(45_000),
      });
      const payload = await response.json();
      if (payload.driver) {
        hasStatus.current = true;
        setDesktopRuntime(payload);
        setStatusError('');
      }
      setDesktopMessage(response.ok && payload.success ? (action === 'permissions' ? payload.message : '')
        : payload.driver ? '' : payload.error || 'Desktop setup could not finish.');
    } catch {
      setDesktopMessage('Could not finish desktop setup. Refresh status to see the current state.');
    } finally {
      setDesktopBusy(false);
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    try {
      setDesktopMessage('');
      await refreshDesktop(true);
    } catch {
      setDesktopMessage('Could not refresh desktop status. Try Refresh again.');
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className={styles.root}>
      <div className={styles.intro}>
        <p>Manage browser and desktop access on this device.</p>
        <button type="button" className={styles.refreshButton} onClick={() => void refresh()} disabled={refreshing || desktopBusy}>
          <RefreshCw size={13} aria-hidden="true" />
          {refreshing ? 'Refreshing…' : 'Refresh status'}
        </button>
      </div>

      <section className={styles.section} aria-labelledby="computer-browser-heading">
        <div className={styles.sectionHeader}>
          <h4 id="computer-browser-heading">Browser control</h4>
          <span className={styles.status} data-ready={settings.browserAccess}>{browserState}</span>
        </div>
        <AccessRow
          id="computer-browser-access"
          title="Allow browser control"
          description="Let EterX navigate pages and interact with browser tabs."
          enabled={settings.browserAccess}
          onChange={value => onSettingChange('browserAccess', value)}
        />
        <AccessRow
          id="computer-floating-preview"
          title="Floating browser preview"
          description="Show an agent’s browser preview anywhere in the app when the side workspace is closed."
          enabled={preview.autoShowFloatingPreview}
          onChange={value => previewMiniPlayerStore.setAutoShowFloatingPreview(value)}
        />
        <div className={styles.session}>
          <label htmlFor="computer-preview-runtime" className={styles.label}>Default browser for new tabs</label>
          <p className={styles.description}>Agents use shared, isolated tabs. This setting applies to tabs you open manually.</p>
          <select id="computer-preview-runtime" className={styles.button} value={preview.defaultPreviewRuntime}
            onChange={event => previewMiniPlayerStore.setDefaultPreviewRuntime(
              event.target.value as typeof preview.defaultPreviewRuntime,
            )}>
            <option value="auto">Automatic</option>
            <option value="desktop">Desktop browser</option>
            <option value="server">Isolated browser</option>
          </select>
        </div>
        <div data-settings-search-target="browser-session" tabIndex={-1} className={styles.session}>
          <span className={styles.label}>Shared browser</span>
          <p className={styles.description}>The browser starts when an agent opens a page. Use Take control in the preview to interact, then release it to continue.</p>
          <p className={styles.runtimeMessage} role="status">{runtimeMessage || (sharedCount ? sharedCount + ' shared tabs in this chat' : 'No shared tabs open')}</p>
        </div>
      </section>

      <section className={styles.section} aria-labelledby="computer-desktop-heading">
        <div className={styles.sectionHeader}>
          <h4 id="computer-desktop-heading">Desktop control</h4>
          <span className={styles.status} data-ready={settings.computerUse && !unavailable && driver?.healthy}>{desktopState}</span>
        </div>
        <AccessRow
          id="computer-desktop-access"
          title="Allow computer actions"
          description="Let General and Coding Heavy view the screen and interact with native apps. Agent tool settings and task access also apply."
          enabled={settings.computerUse}
          onChange={value => onSettingChange('computerUse', value)}
        />
        {accessError && <p className={styles.notice} role="alert">{accessError}</p>}
        <p className={styles.hint}>Desktop work uses screenshots with your selected model. Choose a model that accepts images and tools. The agent captures the screen, acts, and captures the result automatically. The blue border stays active between actions until the agent ends desktop control or the task finishes. Press Escape to stop it. Browser control has its own connection and access setting.</p>
        {statusError && <p className={styles.notice} role="status">{statusError} Try Refresh status.</p>}
        {!statusError && !checkingDesktop && !driver?.healthy && (
          <div className={styles.session}>
            <p className={styles.description}>{driver?.message || 'Set up desktop access on this device.'}</p>
            {firstHint && firstHint !== driver?.message && <p className={styles.hint}>{firstHint}</p>}
            <div className={styles.actions}>
              {driver?.installed && !driver.daemonRunning && (
                <button type="button" className={styles.button} disabled={desktopBusy || refreshing} onClick={() => void setupDesktop('start')}>Start desktop service</button>
              )}
              {driver?.installed && ['darwin', 'mac'].includes(platformId) && (
                <button type="button" className={styles.button} disabled={desktopBusy || refreshing} onClick={() => void setupDesktop('permissions')}>Open macOS permissions</button>
              )}
              {!driver?.installed && <a className={styles.button} href="https://cua.ai/docs/cua-driver/quickstart" target="_blank" rel="noopener noreferrer">Desktop setup guide</a>}
            </div>
          </div>
        )}
        {desktopMessage && <p className={styles.runtimeMessage} role="status">{desktopMessage}</p>}
        <details className={styles.details}>
          <summary data-settings-search-target="computer-connection-details">
            <ChevronRight className={styles.disclosureIcon} size={14} aria-hidden="true" />
            <span>Connection details</span>
            <span className={styles.runtimeSummary}>{unavailable ? 'Status unavailable' : driver?.healthy ? 'Desktop runtime ready' : driver?.installed ? 'Setup required' : 'Runtime information'}</span>
          </summary>
          <dl className={styles.metadata}>
            {[
              ['Operating system', platformLabel[platformId] || platformId],
              ['Shared browser', browserState],
              ['Desktop driver', driverState],
              ['Service', unavailable ? 'Unknown' : checkingDesktop ? 'Checking…' : driver?.daemonRunning ? 'Running' : 'Stopped'],
              ['Screen provider', unavailable ? 'Unknown' : driver?.installed ? 'Cua Driver' : desktopRuntime ? 'Not configured' : 'Checking…'],
              ['Input provider', unavailable ? 'Unknown' : driver?.installed ? 'Cua Driver' : desktopRuntime ? 'Not configured' : 'Checking…'],
            ].map(([label, value]) => (
              <div className={styles.metadataRow} key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {!statusError && checks.map((check, index) => (
            <p key={`${check.name}-${index}`} className={styles.notice}>{check.message || check.name}{check.hint ? ` ${check.hint}` : ''}</p>
          ))}
        </details>
      </section>

      <section className={styles.section} aria-labelledby="computer-permissions-heading">
        <div className={styles.sectionHeader}>
          <h4 id="computer-permissions-heading">Safety & permissions</h4>
        </div>
        <AccessRow
          id="computer-permission-review"
          title="Permission review"
          description="Review sensitive desktop actions before they run."
          enabled={settings.autoReview}
          onChange={value => onSettingChange('autoReview', value)}
        />
        <p className={styles.permissionNote}>
          <LockKeyhole size={13} aria-hidden="true" />
          <span>Desktop actions follow the active task’s access permissions and this device’s operating-system permissions.</span>
        </p>
      </section>
    </div>
  );
}
