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
    connectedAntigravityAccounts,
    GroupedQuotaWindows,
    PooledSummaryStrip,
    QuotaWindowRow,
    ResetCreditsNotice,
    UsageLimits,
  } = await import('../src/components/usage/usage-limits');

  const now = 1_750_000_000_000;

  // A refresh can finish before the desktop watcher delivers its next state.
  {
    const account = { id: 'a', label: 'A', connected: true, runningTurns: 0, lastTurn: null };
    const stale = { status: 'unavailable' as const, checkedAt: now - 1, windows: [] };
    const fresh = { status: 'ready' as const, checkedAt: now, windows: [
      { id: 'gemini-5h', label: '5-hour', kind: 'session' as const, usedPercent: 50 },
    ] };
    const desktop = { version: '1.5.30', activeAccountId: 'b', accounts: [
      { ...account, limits: stale }, { ...account, id: 'b' },
    ] };
    const remote = { ...desktop, accounts: [{ ...account, limits: fresh }] };
    const accounts = connectedAntigravityAccounts(desktop, remote);
    assert.deepEqual(accounts.map(item => item.id), ['b', 'a']);
    assert.equal(accounts[0].limits, undefined);
    assert.equal(accounts[1].limits, fresh);
    assert.equal(connectedAntigravityAccounts(remote, desktop)[0].limits, fresh);
    assert.equal(connectedAntigravityAccounts(null, remote)[0].limits, fresh);
    assert.deepEqual(connectedAntigravityAccounts({ ...desktop, accounts: [] }, remote), []);
  }

  // 1. QuotaWindowRow renders remaining-first view, used breakdown, pace chip/tick, and reset countdown.
  {
    const html = renderToStaticMarkup(
      React.createElement(QuotaWindowRow, {
        window: {
          id: 'primary',
          kind: 'session',
          label: 'Session',
          usedPercent: 25,
          resetsAt: now + 90 * 60_000,
          windowDurationMins: 300,
        },
        mode: 'remaining',
        now,
      }),
    );
    assert.ok(html.includes('Session'));
    assert.ok(html.includes('75% left'));
    assert.ok(html.includes('25% used'));
    assert.ok(html.includes('Resets in 1h 30m'));
    assert.ok(html.includes('quotaPaceTick'));
    assert.ok(html.includes('role="progressbar"'));

    const usedHtml = renderToStaticMarkup(
      React.createElement(QuotaWindowRow, {
        window: {
          id: 'weekly',
          kind: 'weekly',
          label: 'Weekly',
          usedPercent: 100,
          resetsAt: now + 2 * 86_400_000,
          windowDurationMins: 10080,
        },
        mode: 'used',
        now,
      }),
    );
    assert.ok(usedHtml.includes('100% used'));
    assert.ok(usedHtml.includes('Limit reached'));
  }

  // 2. GroupedQuotaWindows orders Antigravity Gemini models before Claude / GPT models.
  {
    const html = renderToStaticMarkup(
      React.createElement(GroupedQuotaWindows, {
        provider: 'antigravity',
        snapshot: {
          status: 'ready',
          checkedAt: now,
          windows: [
            { id: '3p:5h', kind: 'session', label: '5-hour', modelFamily: 'Claude / GPT', usedPercent: 60, windowDurationMins: 300 },
            { id: 'gemini:5h', kind: 'session', label: '5-hour', modelFamily: 'Gemini', usedPercent: 10, windowDurationMins: 300 },
          ],
        },
        mode: 'remaining',
        now,
      }),
    );
    const geminiIdx = html.indexOf('Gemini models');
    const claudeIdx = html.indexOf('Claude / GPT models');
    assert.ok(geminiIdx >= 0 && claudeIdx > geminiIdx, 'Gemini group should render before Claude / GPT');
  }

  // 3. PooledSummaryStrip & ResetCreditsNotice render multi-account averages and credit metadata.
  {
    const poolHtml = renderToStaticMarkup(
      React.createElement(PooledSummaryStrip, {
        provider: 'codex',
        accounts: [
          {
            id: 'a1',
            limits: {
              status: 'ready',
              checkedAt: now,
              windows: [{ id: 'primary', kind: 'session', label: 'Session', usedPercent: 20, windowDurationMins: 300, resetsAt: now + 3_600_000 }],
            },
          },
          {
            id: 'a2',
            limits: {
              status: 'ready',
              checkedAt: now,
              windows: [{ id: 'primary', kind: 'session', label: 'Session', usedPercent: 60, windowDurationMins: 300, resetsAt: now + 1_800_000 }],
            },
          },
        ],
        mode: 'remaining',
        now,
      }),
    );
    assert.ok(poolHtml.includes('Session pool'));
    assert.ok(poolHtml.includes('60% avg left'));
    assert.ok(poolHtml.includes('Best 80% left'));

    const creditsHtml = renderToStaticMarkup(
      React.createElement(ResetCreditsNotice, {
        credits: { availableCount: 2, nextCreditId: 'c1', nextExpiresAt: now + 7_200_000 },
        now,
      }),
    );
    assert.ok(creditsHtml.includes('rate-limit reset credits available'));
  }

  // 4. Full UsageLimits shell renders cleanly in SSR without desktop globals.
  {
    const shell = renderToStaticMarkup(
      React.createElement(UsageLimits, {
        onManageSubscription: () => {},
      }),
    );
    assert.ok(shell.includes('ChatGPT subscription'));
    assert.ok(shell.includes('Antigravity'));
    assert.ok(shell.includes('Claude Code'));
    assert.ok(shell.includes('Refresh limits'));
  }

  console.log('usage-limits-ui.integration: PASS');
}

void main();
