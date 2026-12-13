'use client';

import { useLayoutEffect, useRef } from 'react';
import { isAccountModelProvider } from '../../lib/agent/model-selector-store';
import { useAntigravity } from '../../lib/antigravity-client';
import { useChatGptSubscription } from '../../lib/chatgpt-subscription-client';
import { useNativeProviders } from '../../lib/native-provider-client';
import { isNativeProvider, type NativeUsageWindow } from '../../lib/native-provider-contract';
import {
  formatResetsIn, paceOf, remainingPercent, sortProviderWindows, type ProviderUsageWindow,
} from '../../lib/usage/provider-limits';
import { syncWorkPanelOverflows } from './work-panel-layout';

export type WorkPanelUsageState = {
  isSubscription: boolean;
  accountId: string | null;
  windows?: ProviderUsageWindow[];
};

function normalizeNativeWindows(windows: readonly NativeUsageWindow[] | undefined): ProviderUsageWindow[] | undefined {
  if (!windows?.length) return undefined;
  return windows.map((window, index) => {
    const isSession = /five|5[\s-]*h|session/i.test(window.label);
    const isWeekly = !isSession && /week|7[\s-]*d/i.test(window.label);
    return {
      id: window.id || `${window.label.toLowerCase().replace(/\s+/g, '-')}:${index}`,
      kind: window.kind ?? (isSession ? 'session' : isWeekly ? 'weekly' : 'monthly'),
      label: window.label,
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt ?? null,
      windowDurationMins: window.windowDurationMins
        ?? (isSession ? 300 : isWeekly ? 10080 : null),
      ...(window.modelFamily ? { modelFamily: window.modelFamily } : {}),
    };
  });
}

type UsageSources = {
  subscription: ReturnType<typeof useChatGptSubscription>;
  antigravity: ReturnType<typeof useAntigravity>;
  native: ReturnType<typeof useNativeProviders>;
};

export function resolveWorkPanelUsage(provider: string | undefined, sources: UsageSources): WorkPanelUsageState {
  const { subscription, antigravity, native } = sources;

  if (!provider || !isAccountModelProvider(provider)) {
    return { isSubscription: false, accountId: null };
  }
  if (provider === 'codex') {
    if (subscription?.status !== 'connected') return { isSubscription: false, accountId: null };
    const account = subscription.accounts.find(item => item.id === subscription.activeAccountId);
    if (account) {
      if (account.status !== 'connected') return { isSubscription: false, accountId: null };
      const windows = account.usage?.windows;
      return {
        isSubscription: true,
        accountId: account.id,
        windows: windows?.length ? sortProviderWindows('codex', windows) : undefined,
      };
    }
    if (!subscription.accounts.length) {
      const windows = subscription.usage?.windows;
      return {
        isSubscription: true,
        accountId: subscription.activeAccountId ?? null,
        windows: windows?.length ? sortProviderWindows('codex', windows) : undefined,
      };
    }
    return { isSubscription: false, accountId: null };
  }
  if (provider === 'antigravity') {
    const account = antigravity?.accounts.find(item => item.connected && item.id === antigravity.activeAccountId);
    if (!account) return { isSubscription: false, accountId: null };
    const windows = account.limits?.status === 'ready' ? account.limits.windows : undefined;
    return {
      isSubscription: true,
      accountId: account.id,
      windows: windows?.length ? sortProviderWindows('antigravity', windows) : undefined,
    };
  }
  if (isNativeProvider(provider)) {
    const state = native?.providers[provider];
    const account = state?.accounts.find(item => item.connected && item.id === state.activeAccountId);
    if (!account || account.method === 'api-key') return { isSubscription: false, accountId: null };
    const windows = normalizeNativeWindows(account.limits);
    return {
      isSubscription: true,
      accountId: account.id,
      windows: windows?.length ? sortProviderWindows(provider, windows) : undefined,
    };
  }
  return { isSubscription: false, accountId: null };
}

// Reuse account updates already delivered to the app. Opening the panel shouldn't start a quota probe.
export function useWorkPanelUsage(provider?: string): WorkPanelUsageState {
  const subscription = useChatGptSubscription();
  const antigravity = useAntigravity();
  const native = useNativeProviders();
  return resolveWorkPanelUsage(provider, { subscription, antigravity, native });
}

export function WorkPanelUsage({ windows }: { windows: ProviderUsageWindow[] }) {
  const sectionRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    syncWorkPanelOverflows(sectionRef.current);
  }, [windows]);

  return <section ref={sectionRef} className="eterx-work-panel-limits" aria-label="Usage limits">
    {windows.map((item, index) => {
      const remaining = Math.round(remainingPercent(item.usedPercent));
      const pace = paceOf(item);
      const label = item.modelFamily ? item.modelFamily + ' ' + item.label : item.label;
      const description = label + ', ' + remaining + '% remaining';
      return <div key={item.id ?? index} title={[description, formatResetsIn(item.resetsAt)].filter(Boolean).join('\n')}>
        <span className="eterx-work-panel-label" data-work-panel-fade="">{label}</span>
        <div className="eterx-work-panel-track" role="meter" aria-label={label + ' remaining'} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining}>
          <span style={{ width: remaining + '%' }} />
          {pace && pace.expectedRemainingPercent > 0 && pace.expectedRemainingPercent < 100 && <i style={{ left: pace.expectedRemainingPercent + '%' }} />}
        </div>
        <span>{remaining}%</span>
      </div>;
    })}
  </section>;
}
