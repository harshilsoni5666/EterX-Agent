'use client';

import { memo, useSyncExternalStore, type ComponentPropsWithoutRef } from 'react';
import { CalendarCheck, CircleDot, Gauge, GitPullRequest, House, Plug, Users } from 'lucide-react';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import { developmentViewNames, type DevelopmentView } from '../../lib/development/types';
import { preloadAppPanel } from '../../lib/preload-app-panel';
import { IdentityAvatar } from '../ui/identity-avatar';
import { Tooltip } from '../ui/tooltip';
import styles from './workspace-navigation.module.css';

export type ActiveView = 'chat' | 'projects' | 'agents' | 'channels' | DevelopmentView;

const profileSettingsKey = 'eterx_settings';
const defaultProfileName = 'Developer';
const subscribeProfile = (onChange: () => void) => subscribeAppStorageKeys([profileSettingsKey], onChange);
const readDefaultName = () => defaultProfileName;

function readProfileName() {
  try {
    const name: unknown = JSON.parse(appStorage.getItem(profileSettingsKey) || '{}')?.userName;
    if (typeof name === 'string') return name.trim() || 'User';
  } catch {
    return defaultProfileName;
  }
  return defaultProfileName;
}

const primaryViews = [
  {
    view: 'chat',
    label: 'Home',
    icon: <House size={20} strokeWidth={1.8} aria-hidden="true" className={styles.home}>
      <rect key="door" className={styles.homeDoor} x="9" y="12" width="6" height="10" rx="1.4" />
    </House>,
  },
  { view: 'projects', label: 'Tasks', icon: <CalendarCheck size={20} strokeWidth={1.8} aria-hidden="true" /> },
  { view: 'agents', label: 'Agents', icon: <Users size={20} strokeWidth={1.8} aria-hidden="true" /> },
  {
    view: 'channels',
    label: 'Channels',
    icon: <span className={styles.plug} aria-hidden="true"><Plug size={13} strokeWidth={2} /></span>,
  },
] as const;

const developmentViews = [
  { view: 'pull-requests', Icon: GitPullRequest },
  { view: 'issues', Icon: CircleDot },
] as const;
const preloadDevelopment = () => preloadAppPanel('development');

function NavigationButton({ label, children, ...props }: ComponentPropsWithoutRef<'button'> & { label: string }) {
  return (
    <Tooltip text={label} side="right" delay={350} showOnFocus dismissOnClick cardClassName={styles.tooltip}>
      <button {...props} type="button" className={styles.button} aria-label={label}>
        {children}
      </button>
    </Tooltip>
  );
}

export const WorkspaceNavigation = memo(function WorkspaceNavigation({
  activeView, usageOpen, profileOpen, onNavigate, onToggleUsage, onOpenProfile,
}: {
  activeView: ActiveView | null;
  usageOpen: boolean;
  profileOpen: boolean;
  onNavigate: (view: ActiveView) => void;
  onToggleUsage: () => void;
  onOpenProfile: () => void;
}) {
  const profileName = useSyncExternalStore(subscribeProfile, readProfileName, readDefaultName);

  return (
    <nav aria-label="Workspace navigation" className={styles.rail}>
      {primaryViews.map(({ view, label, icon }) => {
        const preload = view !== 'chat' ? () => preloadAppPanel(view) : undefined;
        return (
          <NavigationButton key={view} label={label}
            aria-current={activeView === view ? 'page' : undefined}
            onPointerEnter={preload} onFocus={preload} onClick={() => onNavigate(view)}>
            {icon}
          </NavigationButton>
        );
      })}
      <div className={styles.divider} role="separator" />
      {developmentViews.map(({ view, Icon }) => (
        <NavigationButton key={view} label={developmentViewNames[view]}
          aria-current={activeView === view ? 'page' : undefined}
          onPointerEnter={preloadDevelopment} onFocus={preloadDevelopment} onClick={() => onNavigate(view)}>
          <Icon size={20} strokeWidth={1.8} aria-hidden="true" />
        </NavigationButton>
      ))}
      <div className={styles.utility}>
        <NavigationButton label="Usage" aria-pressed={usageOpen}
          aria-controls={usageOpen ? 'eterx-usage-dashboard' : undefined} onClick={onToggleUsage}>
          <Gauge size={20} strokeWidth={1.8} aria-hidden="true" />
        </NavigationButton>
        <NavigationButton label={`Profile settings · ${profileName}`} aria-haspopup="dialog"
          aria-current={profileOpen ? 'page' : undefined} onClick={onOpenProfile}
          onPointerEnter={() => preloadAppPanel('settings')} onFocus={() => preloadAppPanel('settings')}>
          <IdentityAvatar identity="local-user-profile" name={profileName} size={27} />
        </NavigationButton>
      </div>
    </nav>
  );
});
