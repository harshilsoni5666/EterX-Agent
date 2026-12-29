'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef } from 'react';
import dynamic from 'next/dynamic';
import * as Tooltip from '@radix-ui/react-tooltip';
import { Cable, CalendarCheck2, CircleAlert, Download, Gauge, GitPullRequest, House, RotateCcw, Users, type LucideProps } from 'lucide-react';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import {
  resolveDesktopUpdateControl,
  type DesktopUpdateState,
  type UpdateAction,
} from '../../lib/desktop-updates';
import { developmentViewNames, type DevelopmentView } from '../../lib/development/types';
import { preloadAppPanel } from '../../lib/preload-app-panel';
import { IdentityAvatar } from '../ui/identity-avatar';
import { ComputerUseLogo } from '../ui/computer-use-logo';
import styles from './workspace-navigation.module.css';

const ComputerUseDialog = dynamic(() => import('./computer-use-dialog'), { ssr: false });

export type ActiveView = 'chat' | 'projects' | 'agents' | 'channels' | DevelopmentView;

export type WorkspaceUpdateProps = {
  state: DesktopUpdateState;
  actionError?: string;
  actionPending?: UpdateAction | null;
  onRunAction: (action: UpdateAction) => Promise<void> | void;
  onMarkViewed: (successfulInstallCompletedAt?: string) => void;
};

const profileSettingsKey = 'eterx_settings';
const defaultProfileName = 'Developer';
const subscribeProfile = (onChange: () => void) => subscribeAppStorageKeys([profileSettingsKey], onChange);
const readDefaultName = () => defaultProfileName;

function readComputerShortcut() {
  try { return JSON.parse(appStorage.getItem(profileSettingsKey) || '{}')?.computerControl?.standalone === true; }
  catch { return false; }
}

type ComputerBarLauncherApi = {
  openComputerBar?: () => Promise<{ open?: boolean; error?: string }>;
  closeComputerBar?: () => Promise<{ open?: boolean }>;
  getComputerBarState?: () => Promise<{ open?: boolean }>;
  onComputerBarVisibility?: (callback: (visible: boolean) => void) => () => void;
};

function ComputerShortcut({ settings }: { settings: (tab: string) => void }) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [barOpen, setBarOpen] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    const api = (window as Window & { electronAPI?: ComputerBarLauncherApi }).electronAPI;
    if (!api?.onComputerBarVisibility) return;
    let active = true;
    let receivedVisibility = false;
    void api.getComputerBarState?.().then(state => {
      if (active && !receivedVisibility) setBarOpen(Boolean(state?.open));
    }).catch(() => {});
    const unsubscribe = api.onComputerBarVisibility(visible => {
      receivedVisibility = true;
      setBarOpen(Boolean(visible));
      if (visible) setDialogOpen(false);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  const handleClick = () => {
    const api = (window as Window & { electronAPI?: ComputerBarLauncherApi }).electronAPI;
    if (api?.openComputerBar) {
      if (pending.current) return;
      pending.current = true;
      const change = barOpen ? api.closeComputerBar?.() : api.openComputerBar();
      void change?.then(result => {
        if (!barOpen && result?.open === false) setDialogOpen(true);
      }).catch(() => {
        if (!barOpen) setDialogOpen(true);
      }).finally(() => { pending.current = false; });
      if (!change) pending.current = false;
      return;
    }
    setDialogOpen(true);
  };
  return <>
    <NavigationButton label="Computer Use" aria-haspopup="dialog" aria-pressed={barOpen || dialogOpen}
      aria-controls={dialogOpen ? 'eterx-computer-use' : undefined} onClick={handleClick}>
      <ComputerUseLogo size={24} className={styles.computerLogo} />
    </NavigationButton>
    {dialogOpen && !barOpen && <ComputerUseDialog close={() => setDialogOpen(false)} openSettings={tab => { setDialogOpen(false); settings(tab); }} />}
  </>;
}

function readProfileName() {
  try {
    const name: unknown = JSON.parse(appStorage.getItem(profileSettingsKey) || '{}')?.userName;
    if (typeof name === 'string') return name.trim() || 'User';
  } catch {
    return defaultProfileName;
  }
  return defaultProfileName;
}

function HomeIcon(props: LucideProps) {
  return (
    <House {...props} className={styles.homeIcon}>
      <rect key="door" className={styles.homeDoor} x="9" y="12" width="6" height="10" rx="1.4" />
    </House>
  );
}

const primaryViews = [
  { view: 'chat', label: 'Home', Icon: HomeIcon },
  { view: 'projects', label: 'Tasks', Icon: CalendarCheck2 },
  { view: 'agents', label: 'Agents', Icon: Users },
  { view: 'channels', label: 'Channels', Icon: Cable },
] as const;

const developmentViews = [
  { view: 'pull-requests', Icon: GitPullRequest },
  { view: 'issues', Icon: CircleAlert },
] as const;
const navigationIconProps = { size: 20, strokeWidth: 1.75, 'aria-hidden': true } as const;
const preloadDevelopment = () => preloadAppPanel('development');

function NavigationButton({ label, children, ...props }: ComponentPropsWithoutRef<'button'> & { label: string }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger {...props} type="button" className={styles.button} aria-label={label}>
        {children}
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className={styles.tooltip} side="left" sideOffset={8} collisionPadding={10} hideWhenDetached>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function DesktopUpdateRing({
  ring,
  progress,
}: {
  ring: ReturnType<typeof resolveDesktopUpdateControl>['ring'];
  progress: number;
}) {
  const r = 15.5;
  if (ring === 'none') return null;

  const isError = ring === 'error' || ring === 'error-progress' || ring === 'error-full';
  const trackTone = isError ? 'error' : ring === 'verifying' ? 'verifying' : undefined;

  return (
    <svg className={styles.updateRing} viewBox="0 0 36 36" aria-hidden="true">
      {ring !== 'full' && ring !== 'error-full' && (
        <circle
          className={styles.updateRingTrack}
          data-tone={trackTone}
          cx="18"
          cy="18"
          r={r}
        />
      )}
      {ring === 'determinate' && (
        <circle
          className={styles.updateRingProgress}
          cx="18"
          cy="18"
          r={r}
          pathLength={100}
          strokeDasharray="100 100"
          strokeDashoffset={Math.max(0, 100 - progress)}
          transform="rotate(-90 18 18)"
        />
      )}
      {ring === 'error-progress' && (
        <circle
          className={styles.updateRingProgress}
          data-tone="error"
          cx="18"
          cy="18"
          r={r}
          pathLength={100}
          strokeDasharray="100 100"
          strokeDashoffset={Math.max(0, 100 - progress)}
          transform="rotate(-90 18 18)"
        />
      )}
      {(ring === 'full' || ring === 'error-full') && (
        <circle
          className={styles.updateRingProgress}
          data-tone={ring === 'error-full' ? 'error' : undefined}
          cx="18"
          cy="18"
          r={r}
          pathLength={100}
          strokeDasharray="100 100"
          strokeDashoffset={0}
          transform="rotate(-90 18 18)"
        />
      )}
      {(ring === 'indeterminate' || ring === 'verifying') && (
        <circle
          className={styles.updateRingSpin}
          cx="18"
          cy="18"
          r={r}
          pathLength={100}
          strokeDasharray={ring === 'verifying' ? '24 76' : '26 74'}
        />
      )}
    </svg>
  );
}

function DesktopUpdateShortcut({
  update,
  onOpenSettings,
}: {
  update: WorkspaceUpdateProps;
  onOpenSettings: (tab: string) => void;
}) {
  const { state, actionError = '', actionPending = null, onRunAction, onMarkViewed } = update;
  const control = useMemo(
    () => resolveDesktopUpdateControl(state, actionPending, actionError),
    [state, actionPending, actionError],
  );
  const [hoverOpen, setHoverOpen] = useState(false);
  const [transientOpen, setTransientOpen] = useState(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const tooltipTimerRef = useRef<number | null>(null);
  const previousModeRef = useRef(control.mode);

  const clearTimer = (ref: { current: number | null }) => {
    if (ref.current !== null) {
      window.clearTimeout(ref.current);
      ref.current = null;
    }
  };

  const showTransientTooltip = useCallback((durationMs: number) => {
    clearTimer(tooltipTimerRef);
    setTransientOpen(true);
    tooltipTimerRef.current = window.setTimeout(() => {
      tooltipTimerRef.current = null;
      setTransientOpen(false);
    }, durationMs);
  }, []);

  useEffect(() => () => {
    clearTimer(tooltipTimerRef);
  }, []);

  useEffect(() => {
    const previousMode = previousModeRef.current;
    previousModeRef.current = control.mode;
    if (previousMode === control.mode) return;

    if (previousMode === 'checking' && (control.mode === 'available' || control.mode === 'error')) {
      showTransientTooltip(control.mode === 'error' ? 3800 : 3400);
      setLiveAnnouncement(control.ariaLabel);
      return;
    }

    if ((previousMode === 'downloading' || previousMode === 'verifying') && control.mode === 'ready') {
      showTransientTooltip(3600);
      setLiveAnnouncement(control.ariaLabel);
      return;
    }

    if ((previousMode === 'downloading' || previousMode === 'verifying' || previousMode === 'installing') && control.mode === 'error') {
      showTransientTooltip(4000);
      setLiveAnnouncement(control.ariaLabel);
    }
  }, [control.mode, control.ariaLabel, showTransientTooltip]);

  const hasRing = control.ring !== 'none';

  const handleClick = () => {
    if (control.action === 'downloadUpdate') {
      onMarkViewed();
      void onRunAction('downloadUpdate');
      return;
    }
    if (control.action === 'installUpdate') {
      onMarkViewed();
      showTransientTooltip(4000);
      setLiveAnnouncement('Restarting to update');
      void onRunAction('installUpdate');
      return;
    }
    if (control.action === 'openSettings') {
      onOpenSettings('updates');
      return;
    }
    showTransientTooltip(2400);
  };

  const handleTooltipOpenChange = (open: boolean) => {
    setHoverOpen(open);
    if (!open && transientOpen) {
      clearTimer(tooltipTimerRef);
      setTransientOpen(false);
    }
  };

  const preloadSettings = control.action === 'openSettings' ? () => preloadAppPanel('settings') : undefined;
  const iconSize = hasRing ? 17 : 20;
  const Icon = control.icon === 'restart' ? RotateCcw : Download;
  const iconClassName = control.mode === 'installing' ? styles.updateIconSpin : undefined;

  return (
    <>
      <Tooltip.Root open={hoverOpen || transientOpen} onOpenChange={handleTooltipOpenChange}>
        <Tooltip.Trigger asChild>
          <button
            type="button"
            className={`${styles.button} ${styles.updateButton}`}
            aria-label={control.ariaLabel}
            aria-busy={control.busy || undefined}
            aria-disabled={control.action ? undefined : true}
            data-update-mode={control.mode}
            data-update-ring={hasRing ? 'true' : undefined}
            onPointerEnter={preloadSettings}
            onFocus={preloadSettings}
            onClick={handleClick}
          >
            <DesktopUpdateRing ring={control.ring} progress={control.progress} />
            <span className={styles.updateIconWrap}>
              <Icon size={iconSize} strokeWidth={hasRing ? 2 : 1.75} className={iconClassName} aria-hidden="true" />
            </span>
            {control.showDot && (
              <span
                className={styles.updateDot}
                data-tone={control.mode === 'error' ? 'error' : undefined}
                aria-hidden="true"
              />
            )}
          </button>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            className={`${styles.tooltip} ${styles.updateTooltip}`}
            side="left"
            sideOffset={10}
            collisionPadding={10}
            hideWhenDetached
          >
            <span className={styles.updateTooltipHeader}>
              <span>{control.label}</span>
              {control.progressText && <span className={styles.updateTooltipMeta}>{control.progressText}</span>}
            </span>
            {control.detail && <span className={styles.updateTooltipDetail}>{control.detail}</span>}
            {control.note && (
              <span className={styles.updateTooltipNote} data-tone={control.mode === 'error' ? 'error' : undefined}>
                {control.note}
              </span>
            )}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
      {liveAnnouncement && <span className={styles.srOnly} role="status" aria-live="polite">{liveAnnouncement}</span>}
    </>
  );
}

export const WorkspaceNavigation = memo(function WorkspaceNavigation({
  activeView, usageOpen, profileOpen, onNavigate, onToggleUsage, onOpenProfile, onOpenSettings, update,
}: {
  activeView: ActiveView | null;
  usageOpen: boolean;
  profileOpen: boolean;
  onNavigate: (view: ActiveView) => void;
  onToggleUsage: () => void;
  onOpenProfile: () => void;
  onOpenSettings: (tab: string) => void;
  update?: WorkspaceUpdateProps;
}) {
  const profileName = useSyncExternalStore(subscribeProfile, readProfileName, readDefaultName);
  const showComputer = useSyncExternalStore(subscribeProfile, readComputerShortcut, () => false);

  return (
    <Tooltip.Provider delayDuration={350}>
      <nav aria-label="Workspace navigation" className={styles.rail}>
        {primaryViews.map(({ view, label, Icon }) => {
          const preload = view !== 'chat' ? () => preloadAppPanel(view) : undefined;
          return (
            <NavigationButton key={view} label={label}
              aria-current={activeView === view ? 'page' : undefined}
              onPointerEnter={preload} onFocus={preload} onClick={() => onNavigate(view)}>
              <Icon {...navigationIconProps} />
            </NavigationButton>
          );
        })}
        <div className={styles.divider} role="separator" />
        {developmentViews.map(({ view, Icon }) => (
          <NavigationButton key={view} label={developmentViewNames[view]}
            aria-current={activeView === view ? 'page' : undefined}
            onPointerEnter={preloadDevelopment} onFocus={preloadDevelopment} onClick={() => onNavigate(view)}>
            <Icon {...navigationIconProps} />
          </NavigationButton>
        ))}
        <div className={styles.utility}>
          {update && <DesktopUpdateShortcut update={update} onOpenSettings={onOpenSettings} />}
          {showComputer && <ComputerShortcut settings={onOpenSettings} />}
          <NavigationButton label="Usage" aria-pressed={usageOpen}
            aria-controls={usageOpen ? 'eterx-usage-dashboard' : undefined} onClick={onToggleUsage}>
            <Gauge {...navigationIconProps} />
          </NavigationButton>
          <NavigationButton label={`Profile settings · ${profileName}`} aria-haspopup="dialog"
            aria-current={profileOpen ? 'page' : undefined} onClick={onOpenProfile}
            onPointerEnter={() => preloadAppPanel('settings')} onFocus={() => preloadAppPanel('settings')}>
            <IdentityAvatar identity="local-user-profile" name={profileName} size={27} />
          </NavigationButton>
        </div>
      </nav>
    </Tooltip.Provider>
  );
});
