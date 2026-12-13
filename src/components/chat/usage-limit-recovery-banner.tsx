'use client';

import { useEffect, useRef, useState } from 'react';
import {
  ArrowRightLeft,
  ArrowUpRight,
  BellOff,
  Check,
  Copy,
  Gauge,
  MoreHorizontal,
  Play,
  Settings2,
  X,
} from 'lucide-react';
import { CHATGPT_USAGE_URL } from '../../lib/usage/provider-limits';
import {
  formatLimitCompactTitle,
  formatLimitFailureHeadline,
  formatLimitProviderName,
  formatResetClockLabel,
  formatResetSummary,
  normalizeLimitProvider,
  type ChatLimitRecoveryRecord,
  type ProviderAccountOption,
} from '../../lib/usage/limit-recovery';
import { isSubscriptionProvider, type SubscriptionProvider } from '../../lib/native-provider-contract';
import { ProviderIconAsset } from '../ui/provider-icon';

export interface UsageLimitRecoveryBannerProps {
  recovery: ChatLimitRecoveryRecord;
  now: number;
  switchCandidates: readonly ProviderAccountOption[];
  isResuming?: boolean;
  switchingAccountId?: string | null;
  error?: string | null;
  onToggleAutoResume: (enabled: boolean) => void;
  onResumeNow: () => void;
  onSnoozeUntilReset: () => void;
  onWakeNow: () => void;
  onSwitchAccountAndResume: (accountId: string) => void;
  onManageSubscription: (provider: SubscriptionProvider) => void;
  onManageApiKeys?: () => void;
  onDismiss: () => void;
  defaultDetailsOpen?: boolean;
}

const ADMIN_COPY_REQUEST =
  'Hi — could you check my OpenAI / ChatGPT workspace sharing allowance? My current coding task paused with subscription_sharing_usage_limit_exceeded.';

export function UsageLimitRecoveryBanner({
  recovery,
  now,
  switchCandidates,
  isResuming = false,
  switchingAccountId = null,
  error = null,
  onToggleAutoResume,
  onResumeNow,
  onSnoozeUntilReset,
  onWakeNow,
  onSwitchAccountAndResume,
  onManageSubscription,
  onManageApiKeys,
  onDismiss,
  defaultDetailsOpen = false,
}: UsageLimitRecoveryBannerProps) {
  const [detailsOpen, setDetailsOpen] = useState(defaultDetailsOpen);
  const [copiedAdmin, setCopiedAdmin] = useState(false);
  const bannerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!detailsOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && bannerRef.current?.contains(target)) return;
      setDetailsOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDetailsOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [detailsOpen]);

  const headline = formatLimitFailureHeadline(recovery);
  const compactTitle = formatLimitCompactTitle(recovery);
  const resetClockLabel = formatResetClockLabel(recovery.resetAt, now);
  const resetSummary = formatResetSummary(recovery.resetAt, now);
  const hasFutureReset = Boolean(recovery.resetAt && recovery.resetAt > now);
  const isSnoozed = Boolean(recovery.snoozedUntil && recovery.snoozedUntil > now);
  const snoozeClockLabel = isSnoozed ? formatResetClockLabel(recovery.snoozedUntil, now) : null;
  const isWorkspaceSharing =
    recovery.limitCode === 'subscription_sharing_usage_limit_exceeded';

  const normalizedProvider = normalizeLimitProvider(recovery.provider);
  const hasKnownProvider = Boolean(normalizedProvider);
  const providerDisplayName = formatLimitProviderName(normalizedProvider);
  const subscriptionProvider = isSubscriptionProvider(normalizedProvider) ? normalizedProvider : null;

  const healthyAlternates = switchCandidates.filter(
    candidate => !candidate.active && candidate.healthy,
  );
  const healthyAlternate = healthyAlternates[0];

  const statusText = isSnoozed
    ? (snoozeClockLabel ? `Snoozed · ${snoozeClockLabel}` : 'Snoozed')
    : hasFutureReset
      ? resetClockLabel
      : recovery.resetAt && recovery.resetAt <= now
        ? 'Reset window passed'
        : recovery.autoResume
          ? 'Auto-resume on switch'
          : healthyAlternate
            ? `${healthyAlternate.label} ready`
            : null;

  const handleCopyAdminRequest = () => {
    try {
      void navigator.clipboard?.writeText(ADMIN_COPY_REQUEST);
      setCopiedAdmin(true);
      window.setTimeout(() => setCopiedAdmin(false), 1800);
    } catch {
      // Clipboard unavailable.
    }
  };

  const handleManageProvider = () => {
    setDetailsOpen(false);
    if (subscriptionProvider) {
      onManageSubscription(subscriptionProvider);
    } else if (onManageApiKeys) {
      onManageApiKeys();
    } else {
      onManageSubscription('codex');
    }
  };

  const summaryTooltip = [
    headline,
    resetSummary,
    recovery.message,
  ]
    .filter(Boolean)
    .join(' — ');

  return (
    <section
      ref={bannerRef}
      role="status"
      aria-live="polite"
      aria-label={headline}
      data-details-open={detailsOpen ? 'true' : undefined}
      data-snoozed={isSnoozed ? 'true' : undefined}
      data-armed={recovery.autoResume ? 'true' : undefined}
      className="eterx-limit-recovery-banner"
    >
      <div className="eterx-limit-recovery-row">
        <div className="eterx-limit-recovery-summary" title={summaryTooltip}>
          <span
            className="eterx-limit-recovery-icon"
            aria-hidden="true"
            title={providerDisplayName || undefined}
          >
            {hasKnownProvider && normalizedProvider ? (
              <ProviderIconAsset provider={normalizedProvider} className="h-[14px] w-[14px]" />
            ) : (
              <Gauge className="h-[14px] w-[14px]" strokeWidth={1.85} />
            )}
          </span>
          <span className="eterx-limit-recovery-title">{compactTitle}</span>
          {statusText && (
            <span className="eterx-limit-recovery-meta">{statusText}</span>
          )}
        </div>

        <div className="eterx-limit-recovery-actions">
          {isSnoozed ? (
            <>
              <button
                type="button"
                onClick={onWakeNow}
                className="eterx-limit-recovery-action is-primary"
              >
                Wake now
              </button>
              {hasFutureReset && (
                <button
                  type="button"
                  onClick={() => onToggleAutoResume(!recovery.autoResume)}
                  aria-pressed={recovery.autoResume}
                  className={`eterx-limit-recovery-action ${recovery.autoResume ? 'is-armed' : ''}`}
                >
                  {recovery.autoResume && (
                    <span className="eterx-limit-recovery-armed-dot" aria-hidden="true" />
                  )}
                  <span>{recovery.autoResume ? 'Cancel auto-resume' : 'Resume at reset'}</span>
                </button>
              )}
            </>
          ) : hasFutureReset ? (
            <>
              {healthyAlternate && (
                <button
                  type="button"
                  disabled={Boolean(switchingAccountId)}
                  onClick={() => onSwitchAccountAndResume(healthyAlternate.accountId)}
                  className="eterx-limit-recovery-action"
                >
                  {switchingAccountId === healthyAlternate.accountId
                    ? 'Switching…'
                    : `Switch to ${healthyAlternate.label}`}
                </button>
              )}
              <button
                type="button"
                onClick={() => onToggleAutoResume(!recovery.autoResume)}
                aria-pressed={recovery.autoResume}
                className={`eterx-limit-recovery-action ${recovery.autoResume ? 'is-armed' : ''}`}
              >
                {recovery.autoResume && (
                  <span className="eterx-limit-recovery-armed-dot" aria-hidden="true" />
                )}
                <span>{recovery.autoResume ? 'Cancel auto-resume' : 'Resume at reset'}</span>
              </button>
              <button
                type="button"
                onClick={onSnoozeUntilReset}
                className="eterx-limit-recovery-action"
              >
                Snooze until reset
              </button>
            </>
          ) : (
            <>
              {healthyAlternate && (
                <button
                  type="button"
                  disabled={Boolean(switchingAccountId)}
                  onClick={() => onSwitchAccountAndResume(healthyAlternate.accountId)}
                  className="eterx-limit-recovery-action"
                >
                  {switchingAccountId === healthyAlternate.accountId
                    ? 'Switching…'
                    : `Switch to ${healthyAlternate.label}`}
                </button>
              )}
              <button
                type="button"
                disabled={isResuming}
                onClick={onResumeNow}
                className="eterx-limit-recovery-action is-primary"
              >
                {isResuming ? 'Resuming…' : 'Resume now'}
              </button>
              {subscriptionProvider && (
                <button
                  type="button"
                  onClick={() => onToggleAutoResume(!recovery.autoResume)}
                  aria-pressed={recovery.autoResume}
                  className={`eterx-limit-recovery-action ${recovery.autoResume ? 'is-armed' : ''}`}
                >
                  {recovery.autoResume && (
                    <span className="eterx-limit-recovery-armed-dot" aria-hidden="true" />
                  )}
                  <span>{recovery.autoResume ? 'Cancel auto-resume' : 'Auto-resume on switch'}</span>
                </button>
              )}
            </>
          )}

          <div className="eterx-limit-recovery-utils">
            <button
              type="button"
              onClick={() => setDetailsOpen(open => !open)}
              aria-expanded={detailsOpen}
              aria-haspopup="dialog"
              aria-label="Limit details and actions"
              title="Limit details and more actions"
              className="eterx-limit-recovery-icon-btn"
            >
              <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Dismiss limit notice"
              title="Dismiss"
              className="eterx-limit-recovery-icon-btn"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      {error && (
        <p role="alert" className="eterx-limit-recovery-error">
          {error}
        </p>
      )}

      {detailsOpen && (
        <div
          role="dialog"
          aria-label="Limit recovery details"
          className="eterx-limit-recovery-popover"
        >
          <div className="eterx-limit-recovery-popover-head">
            <span className="eterx-limit-recovery-popover-badge">
              {hasKnownProvider && normalizedProvider ? (
                <ProviderIconAsset provider={normalizedProvider} className="h-3.5 w-3.5" />
              ) : (
                <Gauge className="h-3.5 w-3.5" strokeWidth={1.85} />
              )}
              <span>{headline}</span>
            </span>
            {resetSummary && (
              <span className="eterx-limit-recovery-popover-reset">{resetSummary}</span>
            )}
          </div>

          <p className="eterx-limit-recovery-popover-copy">{recovery.message}</p>

          <div className="eterx-limit-recovery-popover-actions">
            {!isSnoozed && (
              <button
                type="button"
                disabled={isResuming}
                onClick={() => {
                  setDetailsOpen(false);
                  onResumeNow();
                }}
                className="eterx-limit-recovery-popover-btn"
              >
                <Play className="h-3 w-3" aria-hidden="true" />
                <span>{isResuming ? 'Resuming…' : 'Resume now'}</span>
              </button>
            )}

            {healthyAlternates.map(candidate => (
              <button
                key={candidate.accountId}
                type="button"
                disabled={Boolean(switchingAccountId)}
                onClick={() => {
                  setDetailsOpen(false);
                  void onSwitchAccountAndResume(candidate.accountId);
                }}
                className="eterx-limit-recovery-popover-btn"
              >
                <ArrowRightLeft className="h-3 w-3" aria-hidden="true" />
                <span>
                  {switchingAccountId === candidate.accountId
                    ? `Switching to ${candidate.label}…`
                    : `Switch to ${candidate.label} & resume`}
                </span>
              </button>
            ))}

            {(subscriptionProvider || onManageApiKeys) && (
              <button
                type="button"
                onClick={handleManageProvider}
                className="eterx-limit-recovery-popover-btn"
              >
                <Settings2 className="h-3 w-3" aria-hidden="true" />
                <span>{subscriptionProvider ? 'Manage accounts' : 'API key settings'}</span>
              </button>
            )}

            {isWorkspaceSharing && (
              <>
                <a
                  href={CHATGPT_USAGE_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="eterx-limit-recovery-popover-btn"
                >
                  <span>ChatGPT usage</span>
                  <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                </a>
                <button
                  type="button"
                  onClick={handleCopyAdminRequest}
                  className="eterx-limit-recovery-popover-btn"
                >
                  {copiedAdmin ? (
                    <>
                      <Check className="h-3 w-3" aria-hidden="true" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" aria-hidden="true" />
                      <span>Copy admin request</span>
                    </>
                  )}
                </button>
              </>
            )}

            {!isSnoozed && hasFutureReset && (
              <button
                type="button"
                onClick={() => {
                  setDetailsOpen(false);
                  onSnoozeUntilReset();
                }}
                className="eterx-limit-recovery-popover-btn"
              >
                <BellOff className="h-3 w-3" aria-hidden="true" />
                <span>Snooze until reset</span>
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
