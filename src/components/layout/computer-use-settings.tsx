'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import * as Select from '@radix-ui/react-select';
import { isAppVisible, subscribeVisibleInterval } from '../../lib/app-visibility';
import { previewMiniPlayerStore, usePreviewSelector } from '../../lib/preview-mini-player-store';
import {
  AppWindow,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Globe,
  LockKeyhole,
  Monitor,
  RefreshCw,
  ScanEye,
  Shield,
  Sparkles,
  Video,
  type LucideIcon,
} from 'lucide-react';
import type { ComputerControl } from '../../lib/computer-control';
import { ComputerModelPicker } from './computer-model-picker';
import { useComputerConnections } from './use-computer-connections';
import settingsPanelStyles from './settings-panel.module.css';
import styles from './computer-use-settings.module.css';

type AccessSetting = 'browserAccess' | 'computerUse';

interface DesktopRuntimeStatus {
  platform?: string;
  driver?: {
    healthy?: boolean; installed?: boolean; version?: string; daemonRunning?: boolean;
    overall?: string; message?: string;
    health?: { checks?: Array<{ name?: string; status?: string; message?: string; hint?: string }> };
  };
}

interface ComputerUseSettingsProps {
  settings: Record<AccessSetting, boolean> & { computerControl: ComputerControl; liveConvoModel: string; liveConvoProvider: string };
  onControlChange: (settings: ComputerControl) => void;
  runtimeMessage: string;
  accessError?: string;
  platform: string;
  onSettingChange: (key: AccessSetting, value: boolean) => void;
}

type SelectOption = {
  value: string;
  label: string;
  description?: string;
  Icon?: LucideIcon;
};

function ModernSettingsSelect({
  id,
  value,
  options,
  onChange,
  ariaLabel,
  className,
}: {
  id: string;
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  className?: string;
}) {
  const selected = options.find(option => option.value === value);
  const SelectedIcon = selected?.Icon;
  return (
    <Select.Root value={value} onValueChange={onChange}>
      <Select.Trigger
        id={id}
        aria-label={ariaLabel}
        className={className ? `${styles.selectTrigger} ${className}` : styles.selectTrigger}
      >
        <span className={styles.selectValue}>
          {SelectedIcon && <SelectedIcon size={14} className={styles.selectOptionIcon} aria-hidden="true" />}
          <Select.Value>{selected?.label}</Select.Value>
        </span>
        <Select.Icon asChild>
          <ChevronDown size={14} className={styles.selectChevron} aria-hidden="true" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          position="popper"
          sideOffset={6}
          collisionPadding={12}
          align="end"
          data-settings-select-menu="true"
          className={styles.selectMenu}
        >
          <Select.Viewport className={styles.selectViewport}>
            {options.map(option => {
              const Icon = option.Icon;
              const active = option.value === value;
              return (
                <Select.Item
                  key={option.value}
                  value={option.value}
                  data-active={active}
                  className={styles.selectOption}
                >
                  {Icon && <Icon size={14} className={styles.selectOptionIcon} aria-hidden="true" />}
                  <span className={styles.selectOptionCopy}>
                    <Select.ItemText>{option.label}</Select.ItemText>
                    {option.description && (
                      <span className={styles.selectOptionDescription}>{option.description}</span>
                    )}
                  </span>
                  <Select.ItemIndicator className={styles.selectCheck}>
                    <Check size={14} aria-hidden="true" />
                  </Select.ItemIndicator>
                </Select.Item>
              );
            })}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}

const BROWSER_RUNTIME_OPTIONS: readonly SelectOption[] = [
  { value: 'auto', label: 'Automatic', description: 'Pick the best browser runtime', Icon: Sparkles },
  { value: 'desktop', label: 'Desktop browser', description: 'Open inside EterX desktop window', Icon: AppWindow },
  { value: 'server', label: 'Isolated browser', description: 'Use a sandboxed server browser', Icon: Shield },
];

const SCREENSHOT_DRIVER_OPTIONS: readonly SelectOption[] = [
  { value: 'native', label: 'EterX built-in', description: 'Primary display · no extra driver', Icon: Monitor },
  { value: 'cua', label: 'Cua Driver', description: 'Window targeting and UI controls', Icon: Cpu },
];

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
        className={settingsPanelStyles.toggle}
        onClick={() => onChange(!enabled)}
      >
        <span aria-hidden="true" className={settingsPanelStyles.toggleThumb} />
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
  onControlChange,
}: ComputerUseSettingsProps) {
  const control = settings.computerControl;
  const showScreenshots = control.mode !== 'live';
  const usesDesktopModel = (settings.computerUse && control.mode !== 'screenshots') || control.standalone;
  const supportsNative = ['win32', 'windows', 'mac', 'darwin', 'linux'].includes(platform);
  const builtIn = supportsNative && control.screenshotDriver === 'native';
  const showCua = showScreenshots && !builtIn;
  const connection = useComputerConnections(true, control.liveModel);
  const native = connection.native;
  const [resetError, setResetError] = useState('');
  const resetAccess = async (kind: 'bar' | 'agent') => {
    const api = (window as Window & { electronAPI?: { forgetComputerAccess?: (scope: 'bar' | 'agent') => Promise<boolean> } }).electronAPI;
    try {
      if (!await api?.forgetComputerAccess?.(kind)) throw Error();
      setResetError('');
      await connection.permissions();
    } catch {
      setResetError('Could not reset access on this device. Try again after reopening EterX.');
    }
  };
  const modelState = !usesDesktopModel ? 'Optional'
    : !native || connection.loading ? 'Checking…'
    : !native.ready ? 'Needs setup'
    : !connection.current && connection.choices.length ? 'Choose model'
    : connection.error ? 'Needs setup'
    : 'Ready';
  const liveSelection = settings.liveConvoModel !== 'auto' ? settings.liveConvoModel
    : settings.liveConvoProvider === 'agent-live-convo' ? 'auto'
    : settings.liveConvoProvider === 'openai-realtime' ? connection.choices.find(item => item.input === 'realtime')?.key
    : settings.liveConvoProvider === 'model-voice' ? connection.chat?.key : undefined;
  const modes = [
    { id: 'auto', title: 'Automatic', Icon: Monitor, detail: 'The agent chooses per task' },
    { id: 'screenshots', title: 'Screenshots', Icon: ScanEye, detail: 'Your current model acts' },
    { id: 'live', title: 'Dedicated model', Icon: Video, detail: 'Delegate desktop steps' },
  ] as const;
  const [refreshing, setRefreshing] = useState(false);
  const autoShowFloatingPreview = usePreviewSelector(state => state.autoShowFloatingPreview);
  const defaultPreviewRuntime = usePreviewSelector(state => state.defaultPreviewRuntime);
  const sessions = usePreviewSelector(state => state.sessions);
  useEffect(() => previewMiniPlayerStore.initialize(), []);
  const [desktopBusy, setDesktopBusy] = useState(false);
  const [desktopMessage, setDesktopMessage] = useState('');
  const [desktopRuntime, setDesktopRuntime] = useState<DesktopRuntimeStatus | null>(null);
  const [statusError, setStatusError] = useState('');
  const statusRequest = useRef(0);
  const hasStatus = useRef(false);
  const driver = desktopRuntime?.driver;
  const sharedCount = sessions.filter(session => session.runtime === 'server').length;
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
    if (!showCua || desktopBusy || refreshing) return;
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || !isAppVisible()) return;
      pending = true;
      try { await refreshDesktop(false, controller.signal); } finally { pending = false; }
    };
    // Manual requests already returned the latest driver state. Resume on
    // the next poll instead of immediately starting another probe.
    if (!hasStatus.current) void refresh();
    const stopPolling = subscribeVisibleInterval(refresh, 8000);
    return () => {
      controller.abort();
      stopPolling();
    };
  }, [refreshDesktop, desktopBusy, refreshing, showCua]);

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
      connection.refresh();
      if (showCua) await refreshDesktop(true);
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
          <RefreshCw size={13} className={refreshing ? styles.spin : undefined} aria-hidden="true" />
          {refreshing ? 'Refreshing…' : 'Refresh status'}
        </button>
      </div>

      <section className={styles.section} aria-labelledby="computer-browser-heading">
        <div className={styles.sectionHeader}>
          <h4 id="computer-browser-heading">Browser control</h4>
          <span className={styles.status} data-ready={settings.browserAccess} data-tone={settings.browserAccess ? 'ready' : 'neutral'}>{browserState}</span>
        </div>
        <div className={styles.card}>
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
            enabled={autoShowFloatingPreview}
            onChange={value => previewMiniPlayerStore.setAutoShowFloatingPreview(value)}
          />
          <div className={styles.selectRow}>
            <div className={styles.copy}>
              <label htmlFor="computer-preview-runtime" className={styles.label}>Default browser for new tabs</label>
              <p className={styles.description}>Agents use shared, isolated tabs. This setting applies to tabs you open manually.</p>
            </div>
            <ModernSettingsSelect
              id="computer-preview-runtime"
              ariaLabel="Default browser for new tabs"
              value={defaultPreviewRuntime}
              options={BROWSER_RUNTIME_OPTIONS}
              onChange={value => previewMiniPlayerStore.setDefaultPreviewRuntime(value as typeof defaultPreviewRuntime)}
            />
          </div>
          <div data-settings-search-target="browser-session" tabIndex={-1} className={styles.rowStack}>
            <div className={styles.sessionHeading}>
              <span className={styles.label}>Shared browser</span>
              <span className={styles.sessionBadge} data-active={sharedCount > 0}>
                <Globe size={11} aria-hidden="true" />
                {sharedCount ? `${sharedCount} active` : 'Idle'}
              </span>
            </div>
            <p className={styles.description}>The browser starts when an agent opens a page. Use Take control in the preview to interact, then release it to continue.</p>
            <p className={styles.runtimeMessage} role="status">{runtimeMessage || (sharedCount ? sharedCount + ' shared tabs in this chat' : 'No shared tabs open')}</p>
          </div>
        </div>
      </section>

      <section className={styles.section} aria-labelledby="computer-desktop-heading">
        <div className={styles.sectionHeader}>
          <h4 id="computer-desktop-heading">Agent desktop control</h4>
          <span className={styles.status} data-ready={settings.computerUse} data-tone={settings.computerUse ? 'ready' : 'neutral'}>{settings.computerUse ? 'On' : 'Off'}</span>
        </div>
        <div className={styles.card}>
          <AccessRow
            id="computer-desktop-access"
            title="Allow computer actions"
            description="Allow General and Coding Heavy to operate native apps. Agent tools and task permissions still apply."
            enabled={settings.computerUse}
            onChange={value => onSettingChange('computerUse', value)}
          />
          {accessError && <div className={styles.rowNotice}><p className={styles.notice} role="alert">{accessError}</p></div>}
          <div data-settings-search-target="computer-agent-mode" tabIndex={-1} className={styles.rowStack}>
            <span className={styles.label} id="computer-mode-label">Agent control mode</span>
            <div className={styles.modes} role="group" aria-labelledby="computer-mode-label">
              {modes.map(({ id, title, detail, Icon }) => {
                const active = control.mode === id;
                return (
                  <button key={id} type="button" aria-pressed={active} className={styles.mode}
                    onClick={() => onControlChange({ ...control, mode: id })}>
                    <span className={styles.modeTop}>
                      <span className={styles.modeIcon}><Icon size={15} aria-hidden="true" /></span>
                      {active && <span className={styles.modeCheck} aria-hidden="true"><Check size={12} /></span>}
                    </span>
                    <span className={styles.modeTitle}>{title}</span>
                    <small>{detail}</small>
                  </button>
                );
              })}
            </div>
            <p className={styles.hint}>{control.mode === 'auto'
              ? 'The agent chooses between reading screenshots itself and asking the Computer Use model to handle desktop steps.'
              : control.mode === 'live' ? 'Your main model keeps the coding task. The Computer Use model handles desktop steps and reports the result or where it stopped.'
              : 'Your current model reads a screenshot after each action. Choose a model that supports images and tools.'}</p>
            <p className={styles.subtleHint}>The separate Computer Use button above Usage is <strong>{control.standalone ? 'on' : 'off'}</strong>. Change it in General. It works independently of agent access.</p>
          </div>
        </div>
      </section>

      <section className={styles.section} aria-labelledby="computer-bar-heading">
        <div className={styles.sectionHeader}>
          <h4 id="computer-bar-heading">Floating bar</h4>
        </div>
        <div className={styles.card}>
          <div className={styles.rowStack}>
            <span className={styles.label}>Ask about your screen</span>
            <p className={styles.description}>Ask EterX to explain an error, point to a setting or make a change. Choose Allow and remember on first use to skip future access prompts on this device.</p>
          </div>
          <div className={styles.rowStack} data-settings-search-target="computer-voice" tabIndex={-1}>
            <span className={styles.label}>Voice and screen sharing</span>
            <p className={styles.description}>Use the microphone to talk with Gemini Live or OpenAI Realtime. Gemini receives changing screen frames. OpenAI receives a screenshot with each request and after actions. Other models use dictation.</p>
            <p className={styles.hint}>Click Listening to mute and type in the same session. Click the task title to pause and give new directions. Press Escape to stop. Choose devices in Voice and a reply voice in Live Convo.</p>
          </div>

          <div className={styles.rowStack} data-settings-search-target="computer-instructions" tabIndex={-1}>
            <label className={styles.label} htmlFor="computer-preferences">Custom instructions</label>
            <textarea id="computer-preferences" className={styles.instructions} rows={3} maxLength={1000}
              placeholder="Use short directions. Prefer keyboard shortcuts when possible."
              key={control.instructions} defaultValue={control.instructions}
              onBlur={event => {
                const instructions = event.target.value.trim();
                if (instructions !== control.instructions) onControlChange({ ...control, instructions });
              }} />
            <p className={styles.hint}>Shared with the selected model on each floating bar task. Leave out passwords and other private information.</p>
          </div>
        </div>
      </section>

      <section className={styles.section} aria-labelledby="computer-live-heading" data-settings-search-target="computer-model" tabIndex={-1}>
        <div className={styles.sectionHeader}>
          <h4 id="computer-live-heading">Computer Use model</h4>
          <span
            className={styles.status}
            data-ready={modelState === 'Ready'}
            data-tone={modelState === 'Ready' ? 'ready' : modelState === 'Needs setup' ? 'warning' : 'neutral'}
          >
            {modelState}
          </span>
        </div>
        <div className={`${styles.card} ${styles.cardOverflow}`}>
          <div className={styles.rowStack}>
            <p className={styles.description}>Choose the default for the agent and floating bar. Connect models in API, Subscription or Live Convo settings. To override just the bar, open its model picker before starting a task. Close and reopen the bar to change it again.</p>
            <ComputerModelPicker connection={connection} liveSelection={liveSelection}
              onChange={liveModel => onControlChange({ ...control, liveModel })} />
            {control.mode === 'auto' && connection.input === 'text' && <p className={styles.hint}>
              Automatic mode also allows your chat model to take screenshots directly. Choose Dedicated model to use only screen text for delegated control.
            </p>}
            {connection.error && usesDesktopModel && <p className={styles.notice} role="status">{connection.error}</p>}
            {native && (usesDesktopModel || builtIn) && <p className={native.ready ? styles.hint : styles.notice}>{native.message}</p>}
            {(native?.accessibility === false || native?.recording === false) && <div className={styles.actions}>
              {native.accessibility === false && <button className={styles.button} type="button" onClick={() => void connection.permissions('accessibility')}>Open Accessibility</button>}
              {native.recording === false && <button className={styles.button} type="button" onClick={() => void connection.permissions('screen')}>Open Screen Recording</button>}
            </div>}
          </div>
        </div>
      </section>

      {showScreenshots && <section className={styles.section} aria-labelledby="computer-driver-heading">
        <div className={styles.sectionHeader}>
          <h4 id="computer-driver-heading">Screenshot control</h4>
          {builtIn ? (
            <span className={styles.status} data-ready={native?.ready} data-tone={native?.ready ? 'ready' : native ? 'warning' : 'neutral'}>
              {native?.ready ? 'Ready' : native ? 'Needs setup' : 'Checking…'}
            </span>
          ) : (
            <span
              className={styles.status}
              data-ready={settings.computerUse && !unavailable && driver?.healthy}
              data-tone={settings.computerUse && !unavailable && driver?.healthy ? 'ready' : unavailable || (driver?.installed && !driver?.healthy) ? 'warning' : 'neutral'}
            >
              {desktopState}
            </span>
          )}
        </div>
        <div className={styles.card}>
          {supportsNative && (
            <div data-settings-search-target="computer-screenshot-driver" tabIndex={-1} className={styles.selectRow}>
              <div className={styles.copy}>
                <label className={styles.label} htmlFor="screenshot-driver">Screenshot provider</label>
                <p className={styles.description}>
                  {builtIn
                    ? 'Primary display control without installing an external driver.'
                    : 'Window targeting and accessibility controls via Cua Driver.'}
                </p>
              </div>
              <ModernSettingsSelect
                id="screenshot-driver"
                ariaLabel="Screenshot provider"
                value={control.screenshotDriver}
                options={SCREENSHOT_DRIVER_OPTIONS}
                className={styles.driverSelect}
                onChange={value => onControlChange({ ...control, screenshotDriver: value === 'native' ? 'native' : 'cua' })}
              />
            </div>
          )}
          <div className={styles.rowStack}>
            {builtIn ? (
              <p className={styles.description}>EterX shares the primary display with the current model after approval. The model uses screenshot pixels to control the mouse and keyboard. No driver installation is required.</p>
            ) : (
              <>
                <p className={styles.description}>Cua Driver captures the selected window and supplies its controls. The driver starts on demand when installed.</p>
                {statusError && <p className={styles.notice} role="status">{statusError} Try Refresh status.</p>}
                {!statusError && !checkingDesktop && !driver?.healthy && (
                  <div className={styles.inlineAlert}>
                    <p className={styles.description}>{driver?.message || 'Set up desktop access on this device.'}</p>
                    {firstHint && firstHint !== driver?.message && <p className={styles.hint}>{firstHint}</p>}
                    <div className={styles.actions}>
                      {supportsNative && <button type="button" className={`${styles.button} ${styles.primaryButton}`} onClick={() => onControlChange({ ...control, screenshotDriver: 'native' })}>Use EterX built-in</button>}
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
              </>
            )}
          </div>
        </div>
      </section>}

      <section className={styles.section} aria-labelledby="computer-permissions-heading">
        <div className={styles.sectionHeader} data-settings-search-target="computer-access">
          <h4 id="computer-permissions-heading">Safety & permissions</h4>
        </div>
        <div className={styles.card}>
          {!native?.agentAccess && <AccessRow
            id="computer-permission-review"
            title="Review inputs when allowing once"
            description="Ask before a chat agent presses Enter, saves or uses a sensitive input during a one-time native session."
            enabled={control.review}
            onChange={review => onControlChange({ ...control, review })}
          />}
          {native?.barAccess && <div className={styles.rowStack}>
            <span className={styles.label}>Floating bar access</span>
            <p className={styles.description}>This device remembers access for tasks you start from the bar. Resetting stops the current bar session.</p>
            <div className={styles.actions}>
              <button type="button" className={styles.button} onClick={() => void resetAccess('bar')}>Reset bar access</button>
            </div>
          </div>}
          {native?.agentAccess && <div className={styles.rowStack}>
            <span className={styles.label}>Chat agent access</span>
            <p className={styles.description}>Enabled agents can use the built-in desktop controls without additional prompts. Resetting stops the active agent on this desktop.</p>
            <div className={styles.actions}>
              <button type="button" className={styles.button} onClick={() => void resetAccess('agent')}>Reset agent access</button>
            </div>
          </div>}
          {resetError && <p role="alert" className={styles.notice}>{resetError}</p>}
          <div className={styles.permissionRow}>
            <p className={styles.permissionNote}>
              <LockKeyhole size={13} aria-hidden="true" />
              <span>The blue border marks screen sharing. Press Escape to stop. Access for the bar and chat agents is separate. Allow and remember skips all further input prompts for that choice on this device.</span>
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
