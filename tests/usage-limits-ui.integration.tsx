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

  // Looking at another login must be distinct from switching the runtime.
  {
    const { SubscriptionAccountControls } = await import('../src/components/layout/subscription-shared-ui');
    const options = [
      { id: 'a', label: 'Work', avatarName: 'Work' },
      { id: 'b', label: 'Home', avatarName: 'Home' },
    ];
    const render = (viewedId: string, activeId?: string) => renderToStaticMarkup(
      <SubscriptionAccountControls providerName="Antigravity" options={options} activeId={activeId}
        viewedId={viewedId} disabled={false} runningTurns={activeId ? 1 : 0}
        viewedInUse={viewedId === activeId} onSignOut={() => assert.fail()}
        onView={() => assert.fail()} onActivate={() => assert.fail()} />,
    );
    const active = render('a', 'a');
    assert.match(active, /View Antigravity account, Work, active/);
    assert.doesNotMatch(active, /Use account/);
    const preview = render('b', 'a');
    assert.match(preview, /View Antigravity account, Home/);
    assert.match(preview, /Work<\/strong> is still active/);
    assert.match(preview, /Back to active/);
    assert.match(preview, /Use account/);
    assert.match(preview, /Running turns keep their accounts/);
    const unassigned = render('a');
    assert.match(unassigned, /No active account/);
    assert.match(unassigned, /Use account/);
    assert.doesNotMatch(unassigned, /Back to active/);
  }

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

  // The bar, marker and accessible value follow the selected display mode.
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
    assert.match(html, /quotaPrimaryStat">75%<\/span><span>left/);
    assert.match(html, /quotaFill" style="width:75%"/);
    assert.match(html, /quotaPaceTick" style="left:30%"/);
    assert.match(html, /quotaCountdown".*1h 30m<\/time>/);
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
    assert.match(usedHtml, /quotaPrimaryStat">100%<\/span><span>used/);
    assert.match(usedHtml, /quotaFill" style="width:100%"/);
    assert.match(usedHtml, /quotaPaceTick" style="left:71.4%"/);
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
            { id: 'gemini:5h', kind: 'session', label: '5-hour', modelFamily: 'Gemini Models', usedPercent: 100, windowDurationMins: 300, resetsAt: now + 34 * 60_000 },
          ],
        },
        mode: 'remaining',
        now,
      }),
    );
    const geminiIdx = html.indexOf('Gemini Models · 5-hour');
    const claudeIdx = html.indexOf('Claude / GPT · 5-hour');
    assert.ok(geminiIdx >= 0 && claudeIdx > geminiIdx, 'Gemini group should render before Claude / GPT');
    assert.ok(html.includes('data-provider="antigravity"'));
    assert.match(html, /quotaFill" style="width:0%"/);
    assert.match(html, /34m<\/time>/);
    assert.equal(html.match(/<time /g)?.length, 1, 'Only started windows should show a countdown');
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
    assert.ok(shell.includes('<h2>Codex</h2>'));
    assert.ok(shell.includes('Antigravity'));
    assert.ok(shell.includes('Claude Code'));
    assert.ok(shell.includes('Refresh limits'));
  }

  console.log('usage-limits-ui.integration: PASS');
}

void main();
