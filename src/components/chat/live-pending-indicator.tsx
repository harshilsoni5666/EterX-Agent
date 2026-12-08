'use client';

import { useEffect, useState } from 'react';
import type { SubscriptionProvider } from '../../lib/native-provider-contract';
import { getSubscriptionStartingLabel } from '../../lib/subscription-pending';
import { ModelProviderIconAsset } from '../ui/provider-icon';
import { ActivityShimmer } from '../ui/shimmer';

export function LivePendingIndicator({
  className = '',
  subscriptionProvider,
}: {
  className?: string;
  subscriptionProvider?: SubscriptionProvider;
}) {
  const label = subscriptionProvider
    ? getSubscriptionStartingLabel(subscriptionProvider)
    : 'Working';

  return (
    <div
      className={[
        'eterx-live-working-indicator eterx-live-feed-arrival flex w-fit max-w-full items-center',
        subscriptionProvider && 'gap-2',
        className,
      ].filter(Boolean).join(' ')}
      role="status"
      aria-atomic="true"
    >
      {subscriptionProvider && (
        <span className="eterx-live-working-icon inline-flex shrink-0 items-center justify-center" aria-hidden="true">
          <ModelProviderIconAsset
            provider={subscriptionProvider}
            className="eterx-model-provider-icon size-4 shrink-0"
          />
        </span>
      )}
      <span className="eterx-thought-state-label">
        <ActivityShimmer className="eterx-thinking-shimmer min-w-0 truncate text-[15px] font-medium tracking-[-0.01em] text-[var(--eterx-ui-working-text)]">
          {label}
        </ActivityShimmer>
      </span>
    </div>
  );
}

export function WorkNotePendingIndicator() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    // Give the note room to speak for the current activity before showing a status again.
    const timeout = setTimeout(() => setShow(true), 1500);
    return () => clearTimeout(timeout);
  }, []);

  return show ? <LivePendingIndicator className="mt-3" /> : null;
}
