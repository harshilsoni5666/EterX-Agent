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
    listProviderSwitchCandidates,
    shouldAutoResumeOnReset,
  } = await import('../src/lib/usage/limit-recovery');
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
  }

  // 4. Banner UI SSR rendering for recovery controls & multi-account quick switch.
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
      }),
    );
    assert.ok(html.includes('ChatGPT sharing limit reached'));
    assert.ok(html.includes('Auto-resume at reset &amp; on session switch'));
    assert.ok(html.includes('Cancel auto-resume'));
    assert.ok(html.includes('Switch to Connection 2 &amp; resume'));
    assert.ok(html.includes('Copy admin request'));
    assert.ok(html.includes('Snooze until reset'));
  }

  console.log('limit-recovery.integration: PASS');
}

void main();
