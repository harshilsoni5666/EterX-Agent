import { useState } from 'react';
import {
  ArrowRightLeft,
  ArrowUpRight,
  BellOff,
  Check,
  Clock3,
  Copy,
  Play,
  Settings2,
  X,
} from 'lucide-react';
import { CHATGPT_USAGE_URL } from '../../lib/usage/provider-limits';
import {
  formatLimitFailureHeadline,
  formatResetSummary,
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
  onDismiss: () => void;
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
  onDismiss,
}: UsageLimitRecoveryBannerProps) {
  const [copiedAdmin, setCopiedAdmin] = useState(false);

  const headline = formatLimitFailureHeadline(recovery);
  const resetText = formatResetSummary(recovery.resetAt, now);
  const hasFutureReset = Boolean(recovery.resetAt && recovery.resetAt > now);
  const isSnoozed = Boolean(recovery.snoozedUntil && recovery.snoozedUntil > now);
  const snoozeText = isSnoozed ? formatResetSummary(recovery.snoozedUntil, now) : null;
  const isWorkspaceSharing =
    recovery.limitCode === 'subscription_sharing_usage_limit_exceeded';

  const healthyAlternate = switchCandidates.find(
    candidate => !candidate.active && candidate.healthy,
  );
  const subscriptionProvider: SubscriptionProvider = isSubscriptionProvider(recovery.provider)
    ? recovery.provider
    : 'codex';

  const handleCopyAdminRequest = () => {
    try {
      void navigator.clipboard?.writeText(ADMIN_COPY_REQUEST);
      setCopiedAdmin(true);
      window.setTimeout(() => setCopiedAdmin(false), 1800);
    } catch {
      // Clipboard unavailable.
    }
  };

  return (
    <section
      role="status"
      aria-live="polite"
      aria-label={headline}
      className="eterx-composer-popout eterx-limit-recovery-banner mb-2.5 w-full rounded-[16px] border border-white/[0.10] bg-[#242424] px-3.5 py-3 text-[#F2F0EC]"
    >
      <div className="flex items-start gap-2.5">
        <div
          className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] border border-[#e5b77b]/25 bg-[#e5b77b]/12"
          aria-hidden="true"
        >
          <ProviderIconAsset
            provider={isSubscriptionProvider(recovery.provider) ? recovery.provider : 'codex'}
            className="h-4 w-4"
          />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="truncate text-[13px] font-semibold tracking-[-0.01em] text-white">
                {headline}
              </h3>

              {isSnoozed ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-[#e5b77b]/30 bg-[#e5b77b]/10 px-2 py-0.5 text-[11px] font-medium text-[#e5b77b]">
                  <BellOff className="h-3 w-3" aria-hidden="true" />
                  {snoozeText ? `Snoozed · ${snoozeText.replace(/^Resets /i, 'wakes ')}` : 'Snoozed'}
                </span>
              ) : recovery.autoResume ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[#78d2b5]/30 bg-[#78d2b5]/10 px-2 py-0.5 text-[11px] font-medium text-[#78d2b5]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#78d2b5] animate-pulse" aria-hidden="true" />
                  {hasFutureReset ? 'Auto-resume at reset & on session switch' : 'Auto-resume on session switch'}
                </span>
              ) : null}
            </div>

            <button
              type="button"
              onClick={onDismiss}
              aria-label="Dismiss limit notice"
              className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-[#8C8984] transition-colors hover:bg-white/[0.06] hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <p className="mt-1 text-[12px] leading-[1.45] text-[#A7A39E]">
            {recovery.message}
          </p>

          {(resetText || !hasFutureReset) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[#8C8984]">
              {resetText ? (
                <span className="inline-flex items-center gap-1 text-[#D7D4CE]">
                  <Clock3 className="h-3.5 w-3.5 text-[#e5b77b]" aria-hidden="true" />
                  <span>{resetText}</span>
                </span>
              ) : (
                <span>
                  {recovery.autoResume
                    ? 'Switch to another connected account to continue automatically.'
                    : 'Enable auto-resume to continue automatically once you switch accounts or after the limit clears.'}
                </span>
              )}
            </div>
          )}

          {error && (
            <p role="alert" className="mt-1.5 text-[11.5px] font-medium text-[#e5b77b]">
              {error}
            </p>
          )}

          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {isSnoozed ? (
              <button
                type="button"
                onClick={onWakeNow}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#F2EFEA] px-2.5 py-1.5 text-[11.5px] font-semibold text-black transition-colors hover:bg-white"
              >
                <Play className="h-3 w-3" aria-hidden="true" />
                Wake now
              </button>
            ) : (
              <button
                type="button"
                disabled={isResuming}
                onClick={onResumeNow}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#F2EFEA] px-2.5 py-1.5 text-[11.5px] font-semibold text-black transition-colors hover:bg-white disabled:opacity-50"
              >
                <Play className="h-3 w-3" aria-hidden="true" />
                {isResuming ? 'Resuming…' : 'Resume now'}
              </button>
            )}

            <button
              type="button"
              onClick={() => onToggleAutoResume(!recovery.autoResume)}
              aria-pressed={recovery.autoResume}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition-colors ${
                recovery.autoResume
                  ? 'border-[#78d2b5]/35 bg-[#78d2b5]/10 text-[#78d2b5] hover:bg-[#78d2b5]/18'
                  : 'border-white/[0.10] bg-white/[0.04] text-[#D7D4CE] hover:bg-white/[0.08] hover:text-white'
              }`}
            >
              <Clock3 className="h-3 w-3" aria-hidden="true" />
              {recovery.autoResume
                ? 'Cancel auto-resume'
                : hasFutureReset
                  ? 'Resume at reset'
                  : 'Auto-resume on switch'}
            </button>

            {healthyAlternate && (
              <button
                type="button"
                disabled={Boolean(switchingAccountId)}
                onClick={() => onSwitchAccountAndResume(healthyAlternate.accountId)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-white/[0.06] px-2.5 py-1.5 text-[11.5px] font-medium text-white transition-colors hover:bg-white/[0.11] disabled:opacity-50"
              >
                <ArrowRightLeft className="h-3 w-3" aria-hidden="true" />
                {switchingAccountId === healthyAlternate.accountId
                  ? `Switching to ${healthyAlternate.label}…`
                  : `Switch to ${healthyAlternate.label} & resume`}
              </button>
            )}

            {!isSnoozed && hasFutureReset && (
              <button
                type="button"
                onClick={onSnoozeUntilReset}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-transparent px-2.5 py-1.5 text-[11.5px] font-medium text-[#A7A39E] transition-colors hover:bg-white/[0.05] hover:text-white"
              >
                <BellOff className="h-3 w-3" aria-hidden="true" />
                Snooze until reset
              </button>
            )}

            <button
              type="button"
              onClick={() => onManageSubscription(subscriptionProvider)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-transparent px-2.5 py-1.5 text-[11.5px] font-medium text-[#A7A39E] transition-colors hover:bg-white/[0.05] hover:text-white"
            >
              <Settings2 className="h-3 w-3" aria-hidden="true" />
              Manage accounts
            </button>

            {isWorkspaceSharing && (
              <>
                <a
                  href={CHATGPT_USAGE_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] px-2.5 py-1.5 text-[11.5px] font-medium text-[#A7A39E] transition-colors hover:bg-white/[0.05] hover:text-white"
                >
                  ChatGPT usage
                  <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                </a>
                <button
                  type="button"
                  onClick={handleCopyAdminRequest}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] px-2.5 py-1.5 text-[11.5px] font-medium text-[#A7A39E] transition-colors hover:bg-white/[0.05] hover:text-white"
                >
                  {copiedAdmin ? (
                    <>
                      <Check className="h-3 w-3 text-[#78d2b5]" aria-hidden="true" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" aria-hidden="true" />
                      Copy admin request
                    </>
                  )}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
