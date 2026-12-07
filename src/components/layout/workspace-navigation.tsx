'use client';

import { memo, useSyncExternalStore, type ComponentPropsWithoutRef } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { Cable, CalendarCheck2, CircleAlert, Gauge, GitPullRequest, House, Users, type LucideProps } from 'lucide-react';
import { appStorage, subscribeAppStorageKeys } from '../../lib/client-storage';
import { developmentViewNames, type DevelopmentView } from '../../lib/development/types';
import { preloadAppPanel } from '../../lib/preload-app-panel';
import { IdentityAvatar } from '../ui/identity-avatar';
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
