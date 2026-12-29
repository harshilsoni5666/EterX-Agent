'use client';

import { useMemo } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { SettingsPanelLoader } from '../../components/layout/settings-panel-loader';
import { isAccountModelProvider } from '../../lib/agent/model-selector-store';

type SettingsTab =
  | 'general'
  | 'profile'
  | 'voice'
  | 'appearance'
  | 'configuration'
  | 'personalization'
  | 'shortcuts'
  | 'hooks'
  | 'subscription'
  | 'api'
  | 'live-convo'
  | 'git'
  | 'environments'
  | 'connections'
  | 'worktrees'
  | 'browser'
  | 'computer'
  | 'updates'
  | 'remote'
  | 'machines'
  | 'archives';

const TAB_ALIASES: Record<string, SettingsTab> = {
  account: 'profile',
  agent: 'configuration',
  advanced: 'environments',
  models: 'api',
  live: 'live-convo',
  liveconvo: 'live-convo',
};

const VALID_TABS = new Set<SettingsTab>([
  'general',
  'profile',
  'voice',
  'appearance',
  'configuration',
  'personalization',
  'shortcuts',
  'hooks',
  'subscription',
  'api',
  'live-convo',
  'git',
  'environments',
  'connections',
  'worktrees',
  'browser',
  'computer',
  'updates',
  'remote',
  'machines',
  'archives',
]);

export default function SettingsPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const subscriptionProvider = searchParams.get('provider');
  const initialTab = useMemo<SettingsTab>(() => {
    const requested = String(searchParams.get('tab') || 'general').toLowerCase();
    const tab = (TAB_ALIASES[requested] || requested) as SettingsTab;
    return VALID_TABS.has(tab) ? tab : 'general';
  }, [searchParams]);

  return (
    <SettingsPanelLoader
      isOpen
      initialTab={initialTab}
      initialSubscriptionProvider={isAccountModelProvider(subscriptionProvider) ? subscriptionProvider : 'codex'}
      standalone
      onClose={() => {
        if (window.opener) {
          window.close();
          return;
        }
        router.push('/');
      }}
    />
  );
}
