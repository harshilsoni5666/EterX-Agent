import assert from 'node:assert/strict';
import Module from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const moduleLoader = Module as typeof Module & {
  _extensions: Record<string, (module: NodeModule, filename: string) => void>;
};
const styleProxy: Record<string, string> = new Proxy(
  {},
  {
    get: (_target, prop) => (typeof prop === 'symbol' ? undefined : String(prop)),
  },
);
moduleLoader._extensions['.css'] = module => {
  module.exports = { __esModule: true, default: styleProxy, ...styleProxy };
};

async function main() {
  const {
    buildProviderSessionSignature,
    classifyLimitFailureTrace,
    evaluateAccountChangeAutoResume,
    extractLatestLimitFailureFromLogs,
    inferProviderFromLimitText,
    listProviderSwitchCandidates,
    parseResetTimestampFromMessage,
    resolveProviderResetAt,
    shouldAutoResumeOnReset,
  } = await import('../src/lib/usage/limit-recovery');
  const { attachLimitDetailsToError, parseProviderRetryResetAt } = await import('../src/lib/agent/limit-error');
  const { UsageLimitRecoveryBanner } = await import('../src/components/chat/usage-limit-recovery-banner');

  const now = 1_750_000_000_000;

  // 1. Structured and fallback classification + newer-turn clearing.
  {
    const sharing = classifyLimitFailureTrace({
      id: 'run-terminal:r1:t1:error',
      type: 'error',
      runId: 'r1',
      text: 'ChatGPT limited this request.',
      limitDetails: {
        class: 'usage_limit',
        code: 'subscription_sharing_usage_limit_exceeded',
        provider: 'codex',
      },
      endTime: now - 5_000,
    });
    assert.equal(sharing?.limitClass, 'usage_limit');
    assert.equal(sharing?.isWorkspaceSharingLimit, true);
    assert.equal(sharing?.provider, 'codex');

    const agyQuota = classifyLimitFailureTrace({
      type: 'agent_status',
      status: 'failed',
      mainTurnTerminal: true,
      runId: 'r2',
      text: 'The active Google account reached its Antigravity quota (resets in 2h 30m).',
      endTime: now - 10_000,
    });
    assert.equal(agyQuota?.provider, 'antigravity');
    assert.equal(agyQuota?.limitClass, 'usage_limit');
    assert.equal(agyQuota?.limitCode, 'QUOTA_EXHAUSTED');
    assert.equal(agyQuota?.resetAt, now - 10_000 + (2 * 60 + 30) * 60_000);

    // Subagent failure must not masquerade as main run failure; newer user boundary clears recovery.
    assert.equal(
      extractLatestLimitFailureFromLogs([
        { type: 'user_action', text: 'Do work' },
        { type: 'agent_status', status: 'failed', mainTurnTerminal: true, subAgentId: 'worker-1', text: 'QUOTA_EXHAUSTED' },
      ]),
      null,
    );
    assert.equal(
      extractLatestLimitFailureFromLogs([
        { type: 'user_action', text: 'First try' },
        { type: 'agent_status', status: 'failed', mainTurnTerminal: true, runId: 'r1', text: 'QUOTA_EXHAUSTED' },
        { type: 'user_action', text: 'Manual retry' },
      ]),
      null,
    );
    assert.equal(
      extractLatestLimitFailureFromLogs([
        { type: 'user_action', text: 'First try' },
        { type: 'agent_status', status: 'failed', mainTurnTerminal: true, runId: 'r1', text: 'QUOTA_EXHAUSTED' },
      ])?.failedRunId,
      'r1',
    );

    // API providers retain their real provider identity and reset hints.
    assert.equal(
      inferProviderFromLimitText('429 RESOURCE_EXHAUSTED: Please retry in 30s.', 'gemini'),
      'gemini',
    );
    const anthropicRate = classifyLimitFailureTrace(
      {
        type: 'agent_status',
        status: 'failed',
        mainTurnTerminal: true,
        runId: 'r-anth',
        text: '429 rate_limit_error: Please retry in 45s.',
        endTime: now - 2_000,
      },
      { defaultProvider: 'anthropic' },
    );
    assert.equal(anthropicRate?.provider, 'anthropic');
    assert.equal(anthropicRate?.limitClass, 'rate_limit');
    assert.equal(anthropicRate?.resetAt, now - 2_000 + 45_000);

    // Clock-time reset messages parse cleanly into future timestamps.
    const refDate = new Date(2026, 11, 13, 18, 0, 0, 0).getTime();
    const parsedClock = parseResetTimestampFromMessage('Usage limit reached. Resets at 6:39 pm.', refDate);
    assert.equal(parsedClock, new Date(2026, 11, 13, 18, 39, 0, 0).getTime());

    // Structured error limit attachment extracts headers across API providers.
    const headerResetAt = parseProviderRetryResetAt(
      {
        status: 429,
        headers: new Headers({ 'x-codex-primary-reset-after-seconds': '120' }),
      },
      now,
    );
    assert.equal(headerResetAt, now + 120_000);

    const anthropicErr = attachLimitDetailsToError(
      Object.assign(new Error('Rate limit reached'), {
        status: 429,
        headers: { 'retry-after': '90' },
      }),
      'anthropic',
      now,
    ) as { limitDetails?: { provider?: string; class?: string; resetAt?: number } };
    assert.equal(anthropicErr.limitDetails?.provider, 'anthropic');
    assert.equal(anthropicErr.limitDetails?.class, 'rate_limit');
    assert.equal(anthropicErr.limitDetails?.resetAt, now + 90_000);
  }

  // 2. Timer-based auto-resume respects autoResume, snooze, resetAt, and single-dispatch guard.
  {
    const baseRecord = {
      chatId: 'chat-1',
      failedRunId: 'run-1',
      provider: 'antigravity',
      accountId: 'agy-1',
      limitClass: 'usage_limit' as const,
      limitCode: 'QUOTA_EXHAUSTED',
      message: 'Quota exhausted',
      failedAt: now - 60_000,
      resetAt: now - 1_000,
      autoResume: false,
      snoozedUntil: null,
    };
    assert.equal(shouldAutoResumeOnReset(baseRecord, now), false, 'disarmed autoResume must not fire');
    assert.equal(shouldAutoResumeOnReset({ ...baseRecord, autoResume: true }, now), true);
    assert.equal(
      shouldAutoResumeOnReset({ ...baseRecord, autoResume: true, snoozedUntil: now + 60_000 }, now),
      false,
      'snoozed chat must stay paused until snooze expires',
    );
    assert.equal(
      shouldAutoResumeOnReset({ ...baseRecord, autoResume: true, dispatchedForRunId: 'run-1' }, now),
      false,
      'already dispatched failure must not re-fire',
    );
    assert.equal(
      shouldAutoResumeOnReset({ ...baseRecord, autoResume: true, resetAt: now + 30_000 }, now),
      false,
    );
  }

  // 3. Automatic account/session-change auto-resume detector across providers.
  {
    const codexBeforeSwitch = {
      chatgpt: {
        activeAccountId: 'cgpt-1',
        accounts: [
          {
            id: 'cgpt-1',
            label: 'Connection 1',
            email: 'one@example.com',
            status: 'connected' as const,
            usage: { status: 'plan-limit' as const, observedAt: now - 5_000, retryAt: now + 3_600_000 },
          },
          {
            id: 'cgpt-2',
            label: 'Connection 2',
            email: 'two@example.com',
            status: 'connected' as const,
            usage: null,
          },
        ],
      },
    };

    const sig1 = buildProviderSessionSignature('codex', codexBeforeSwitch, now);
    assert.equal(sig1, 'codex:cgpt-1:connected:limited');

    const candidates = listProviderSwitchCandidates('codex', codexBeforeSwitch, now);
    assert.equal(candidates.length, 2);
    assert.equal(candidates[0]!.healthy, false);
    assert.equal(candidates[1]!.healthy, true);

    const armedRecord = {
      chatId: 'chat-cgpt',
      failedRunId: 'run-cgpt',
      provider: 'codex',
      accountId: 'cgpt-1',
      limitClass: 'usage_limit' as const,
      limitCode: 'subscription_sharing_usage_limit_exceeded',
      message: 'Limit reached',
      failedAt: now - 5_000,
      resetAt: now + 3_600_000,
      autoResume: true,
      snoozedUntil: now + 3_600_000, // Even "Snooze until reset" wakes when user switches to healthy account.
      armedSessionSignature: sig1,
    };

    // Disarmed must NOT auto-resume even when account changes.
    assert.equal(
      evaluateAccountChangeAutoResume({
        recovery: { ...armedRecord, autoResume: false },
        sources: { chatgpt: { ...codexBeforeSwitch.chatgpt, activeAccountId: 'cgpt-2' } },
        nowMs: now,
      }).shouldResume,
      false,
    );

    // Switching from limited cgpt-1 -> healthy cgpt-2 with autoResume active resumes immediately.
    const switchedHealthy = evaluateAccountChangeAutoResume({
      recovery: armedRecord,
      sources: { chatgpt: { ...codexBeforeSwitch.chatgpt, activeAccountId: 'cgpt-2' } },
      nowMs: now,
    });
    assert.equal(switchedHealthy.shouldResume, true);
    assert.equal(switchedHealthy.newAccountId, 'cgpt-2');

    // Switching to another ALREADY exhausted account must NOT resume prematurely.
    const switchedToLimited = evaluateAccountChangeAutoResume({
      recovery: armedRecord,
      sources: {
        chatgpt: {
          activeAccountId: 'cgpt-3',
          accounts: [
            ...codexBeforeSwitch.chatgpt.accounts,
            {
              id: 'cgpt-3',
              label: 'Connection 3',
              email: 'three@example.com',
              status: 'connected' as const,
              usage: { status: 'rate-limited' as const, observedAt: now - 1_000, retryAt: now + 900_000 },
            },
          ],
        },
      },
      nowMs: now,
    });
    assert.equal(switchedToLimited.shouldResume, false);

    // Same-slot reconnect / Antigravity transition from limited -> connected healthy also triggers resume.
    const agyRecovery = {
      chatId: 'chat-agy',
      failedRunId: 'run-agy',
      provider: 'antigravity',
      accountId: 'agy-1',
      limitClass: 'usage_limit' as const,
      limitCode: 'QUOTA_EXHAUSTED',
      message: 'Quota reached',
      failedAt: now - 10_000,
      resetAt: null,
      autoResume: true,
      snoozedUntil: null,
      armedSessionSignature: 'antigravity:agy-1:connected:limited',
    };
    const agyReauthed = evaluateAccountChangeAutoResume({
      recovery: agyRecovery,
      sources: {
        antigravity: {
          revision: '1:2',
          usageRevision: '1:2',
          supported: true,
          version: '1.5.22',
          binaryPath: '/agy',
          cliChecked: true,
          managedCli: false,
          cliUpdateVersion: null,
          connected: true,
          activeAccountId: 'agy-2',
          accounts: [
            { id: 'agy-1', label: 'Google 1', connected: true, runningTurns: 0, lastTurn: null },
            { id: 'agy-2', label: 'Google 2', connected: true, runningTurns: 0, lastTurn: null },
          ],
          models: [],
          capabilities: { image: false, audio: false, embeddedContext: false },
          activity: null,
          activityAccountId: null,
          download: null,
          authorizationUrl: null,
          error: null,
        },
      },
      nowMs: now,
    });
    assert.equal(agyReauthed.shouldResume, true);
    assert.equal(agyReauthed.newAccountId, 'agy-2');

    // Live provider usage snapshots backfill missing reset timestamps.
    assert.equal(
      resolveProviderResetAt(
        'codex',
        'cgpt-1',
        {
          chatgpt: {
            activeAccountId: 'cgpt-1',
            accounts: [
              {
                id: 'cgpt-1',
                label: 'Connection 1',
                email: 'one@example.com',
                status: 'connected',
                usage: {
                  status: 'plan-limit',
                  observedAt: now - 5_000,
                  retryAt: now + 60_000,
                  windows: [
                    { id: 'primary', kind: 'session', label: 'Session', usedPercent: 100, resetsAt: now + 5_400_000 },
                  ],
                },
              },
            ],
          },
        },
        now,
      ),
      now + 5_400_000,
    );
  }

  // 4. Docked banner UI SSR rendering with provider icons, compact actions, snooze, and details popover.
  {
    const html = renderToStaticMarkup(
      React.createElement(UsageLimitRecoveryBanner, {
        recovery: {
          chatId: 'chat-1',
          failedRunId: 'run-1',
          provider: 'codex',
          accountId: 'cgpt-1',
          limitClass: 'usage_limit',
          limitCode: 'subscription_sharing_usage_limit_exceeded',
          message: 'ChatGPT limited this request.',
          failedAt: now - 1_000,
          resetAt: now + 3_600_000,
          autoResume: false,
          snoozedUntil: null,
        },
        now,
        switchCandidates: [
          { provider: 'codex', accountId: 'cgpt-1', label: 'Connection 1', active: true, healthy: false },
          { provider: 'codex', accountId: 'cgpt-2', label: 'Connection 2', active: false, healthy: true },
        ],
        onToggleAutoResume: () => {},
        onResumeNow: () => {},
        onSnoozeUntilReset: () => {},
        onWakeNow: () => {},
        onSwitchAccountAndResume: () => {},
        onManageSubscription: () => {},
        onDismiss: () => {},
      }),
    );
    assert.ok(html.includes('aria-label="ChatGPT sharing limit reached"'));
    assert.ok(html.includes('Usage limit reached'));
    assert.ok(html.includes('Resets '));
    assert.ok(html.includes('<svg') && html.includes('fill="currentColor"') && html.includes('viewBox="0 0 24 24"'));
    assert.ok(html.includes('Resume at reset'));
    assert.ok(html.includes('Snooze until reset'));
    assert.ok(html.includes('Switch to Connection 2'));
    assert.ok(!html.includes('eterx-composer-popout'));

    const armedAndExpandedHtml = renderToStaticMarkup(
      React.createElement(UsageLimitRecoveryBanner, {
        recovery: {
          chatId: 'chat-1',
          failedRunId: 'run-1',
          provider: 'codex',
          accountId: 'cgpt-1',
          limitClass: 'usage_limit',
          limitCode: 'subscription_sharing_usage_limit_exceeded',
          message: 'ChatGPT limited this request.',
          failedAt: now - 1_000,
          resetAt: now + 3_600_000,
          autoResume: true,
          snoozedUntil: null,
        },
        now,
        switchCandidates: [
          { provider: 'codex', accountId: 'cgpt-1', label: 'Connection 1', active: true, healthy: false },
          { provider: 'codex', accountId: 'cgpt-2', label: 'Connection 2', active: false, healthy: true },
        ],
        onToggleAutoResume: () => {},
        onResumeNow: () => {},
        onSnoozeUntilReset: () => {},
        onWakeNow: () => {},
        onSwitchAccountAndResume: () => {},
        onManageSubscription: () => {},
        onDismiss: () => {},
        defaultDetailsOpen: true,
      }),
    );
    assert.ok(armedAndExpandedHtml.includes('Cancel auto-resume'));
    assert.ok(armedAndExpandedHtml.includes('Switch to Connection 2 &amp; resume'));
    assert.ok(armedAndExpandedHtml.includes('Copy admin request'));
    assert.ok(armedAndExpandedHtml.includes('Manage accounts'));

    const snoozedHtml = renderToStaticMarkup(
      React.createElement(UsageLimitRecoveryBanner, {
        recovery: {
          chatId: 'chat-1',
          failedRunId: 'run-1',
          provider: 'codex',
          accountId: 'cgpt-1',
          limitClass: 'usage_limit',
          limitCode: 'usage_limit',
          message: 'Usage limit reached.',
          failedAt: now - 1_000,
          resetAt: now + 3_600_000,
          autoResume: false,
          snoozedUntil: now + 3_600_000,
        },
        now,
        switchCandidates: [],
        onToggleAutoResume: () => {},
        onResumeNow: () => {},
        onSnoozeUntilReset: () => {},
        onWakeNow: () => {},
        onSwitchAccountAndResume: () => {},
        onManageSubscription: () => {},
        onDismiss: () => {},
      }),
    );
    assert.ok(snoozedHtml.includes('Snoozed · Resets'));
    assert.ok(snoozedHtml.includes('Wake now'));

    const anthropicHtml = renderToStaticMarkup(
      React.createElement(UsageLimitRecoveryBanner, {
        recovery: {
          chatId: 'chat-2',
          failedRunId: 'run-2',
          provider: 'anthropic',
          limitClass: 'rate_limit',
          limitCode: 'rate_limit_exceeded',
          message: 'Rate limit exceeded.',
          failedAt: now - 1_000,
          resetAt: null,
          autoResume: false,
          snoozedUntil: null,
        },
        now,
        switchCandidates: [],
        onToggleAutoResume: () => {},
        onResumeNow: () => {},
        onSnoozeUntilReset: () => {},
        onWakeNow: () => {},
        onSwitchAccountAndResume: () => {},
        onManageSubscription: () => {},
        onManageApiKeys: () => {},
        onDismiss: () => {},
        defaultDetailsOpen: true,
      }),
    );
    assert.ok(anthropicHtml.includes('<svg') && anthropicHtml.includes('M17.3041 3.541') && anthropicHtml.includes('#D97757'));
    assert.ok(!anthropicHtml.includes('M22.2819 9.8211'));
    assert.ok(anthropicHtml.includes('Rate limit reached'));
    assert.ok(anthropicHtml.includes('Anthropic rate limit reached'));
    assert.ok(anthropicHtml.includes('Resume now'));
    assert.ok(anthropicHtml.includes('API key settings'));
  }

  console.log('limit-recovery.integration: PASS');
}

void main();
