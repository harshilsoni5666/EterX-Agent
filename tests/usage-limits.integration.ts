import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

async function main() {
  const root = await mkdtemp(path.join(tmpdir(), 'eterx-usage-limits-test-'));
  try {
    const {
      antigravityWindowGroupRank,
      clampPercent,
      formatResetsIn,
      paceOf,
      poolProviderWindows,
      remainingPercent,
      sortProviderWindows,
    } = await import('../src/lib/usage/provider-limits');
    const {
      antigravityUsageEnvironment,
      isAntigravityUsageSupported,
      parseAntigravityUsagePayload,
      probeAntigravityUsageLimits,
    } = await import('../src/lib/agent/antigravity/limits');
    const {
      antigravityLimitFailureDetails,
      parseAntigravityResetTimestamp,
    } = await import('../src/lib/agent/antigravity/turn');
    const {
      buildCodexLimitsSnapshot,
      formatChatGptPlanLabel,
      matchesCodexAccount,
      normalizeResetCredits,
    } = await import('../src/lib/usage/codex-limits');
    const { normalizeClaudeRateWindows } = await import('../src/lib/usage/claude-limits');

    // 1. Core percent, pace, reset formatting, and pooling helpers.
    {
      assert.equal(clampPercent(120), 100);
      assert.equal(clampPercent(-5), 0);
      assert.equal(clampPercent(42.34), 42.3);
      assert.equal(remainingPercent(37.4), 62.6);

      const now = 1_700_000_000_000;
      const fiveHoursMs = 5 * 60 * 60_000;
      // Halfway through window (2.5h left)
      const resetsAt = now + fiveHoursMs / 2;
      const ahead = paceOf({ usedPercent: 78, resetsAt, windowDurationMins: 300 }, now);
      assert.equal(ahead?.status, 'ahead');
      assert.equal(ahead?.expectedRemainingPercent, 50);

      const onPace = paceOf({ usedPercent: 52, resetsAt, windowDurationMins: 300 }, now);
      assert.equal(onPace?.status, 'on');

      const underPace = paceOf({ usedPercent: 18, resetsAt, windowDurationMins: 300 }, now);
      assert.equal(underPace?.status, 'under');

      assert.equal(formatResetsIn(now + 2 * 3_600_000 + 15 * 60_000, now), 'Resets in 2h 15m');
      assert.equal(formatResetsIn(now + 30_000, now), 'Resets soon');
      assert.equal(formatResetsIn(now - 1000, now), 'Reset due');

      const pooled = poolProviderWindows('antigravity', [
        {
          id: 'acct-1',
          limits: {
            status: 'ready',
            checkedAt: now,
            windows: [
              { id: 'gemini:5h', kind: 'session', label: '5-hour', modelFamily: 'Gemini', usedPercent: 20, windowDurationMins: 300, resetsAt: now + 3_600_000 },
              { id: '3p:5h', kind: 'session', label: '5-hour', modelFamily: 'Claude / GPT', usedPercent: 100, windowDurationMins: 300, resetsAt: now + 7_200_000 },
            ],
          },
        },
        {
          id: 'acct-2',
          limits: {
            status: 'ready',
            checkedAt: now,
            windows: [
              { id: 'gemini:5h', kind: 'session', label: '5-hour', modelFamily: 'Gemini', usedPercent: 60, windowDurationMins: 300, resetsAt: now + 5_400_000 },
              { id: '3p:5h', kind: 'session', label: '5-hour', modelFamily: 'Claude / GPT', usedPercent: 40, windowDurationMins: 300, resetsAt: now + 1_800_000 },
            ],
          },
        },
      ]);
      assert.equal(pooled.length, 2);
      assert.equal(pooled[0]!.modelFamily, 'Gemini');
      assert.equal(pooled[0]!.averageUsedPercent, 40);
      assert.equal(pooled[0]!.averageRemainingPercent, 60);
      assert.equal(pooled[0]!.bestRemainingPercent, 80);
      assert.equal(pooled[0]!.earliestResetAt, now + 3_600_000);
      assert.equal(pooled[1]!.modelFamily, 'Claude / GPT');
      assert.equal(pooled[1]!.exhaustedCount, 1);
    }

    // 2. Antigravity version gating, isolated env, family sorting, epoch-0 guard, and token copy.
    {
      assert.equal(isAntigravityUsageSupported('1.5.21'), false);
      assert.equal(isAntigravityUsageSupported('1.5.22'), true);
      assert.equal(isAntigravityUsageSupported('1.6.0'), true);

      const usageHome = path.join(root, 'agy-usage-home');
      const env = antigravityUsageEnvironment(
        {
          PATH: process.env.PATH,
          GEMINI_HOME: 'C:\\stale-gemini-home',
          GEMINI_API_KEY: 'should-be-stripped',
        },
        usageHome,
      );
      assert.equal(env.HOME, usageHome);
      assert.equal(env.USERPROFILE, usageHome);
      assert.equal(env.GEMINI_HOME, undefined);
      assert.equal(env.GEMINI_API_KEY, undefined);
      assert.equal(env.AGY_ACP_FORCE_FILE_STORAGE, '1');
      assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      assert.ok(env.SSH_CONNECTION);

      const payload = parseAntigravityUsagePayload({
        command: 'usage',
        status: 'ok',
        data: {
          groups: [
            {
              id: '3p-claude-gpt',
              label: 'Claude / GPT',
              buckets: [
                { window_type: 'weekly', remaining_fraction: 0.75, reset_time: { seconds: 0 } },
                { window_type: '5h', remaining_fraction: 0.4, reset_time: { seconds: 1_800_001_000 } },
              ],
            },
            {
              id: 'gemini-models',
              label: 'Gemini',
              buckets: [
                { window_type: 'weekly', remaining_fraction: 0.9 },
                { window_type: '5h', remaining_fraction: 0.85, reset_time: { seconds: 1_800_000_000 } },
              ],
            },
          ],
        },
      }, 1_750_000_000_000);

      assert.equal(payload.status, 'ready');
      assert.equal(payload.windows.length, 4);
      assert.equal(payload.windows[0]!.modelFamily, 'Gemini');
      assert.equal(payload.windows[0]!.kind, 'session');
      assert.equal(payload.windows[0]!.usedPercent, 15);
      assert.equal(payload.windows[1]!.modelFamily, 'Gemini');
      assert.equal(payload.windows[1]!.kind, 'weekly');
      assert.equal(payload.windows[2]!.modelFamily, 'Claude / GPT');
      assert.equal(payload.windows[2]!.kind, 'session');
      assert.equal(payload.windows[2]!.usedPercent, 60);
      assert.equal(payload.windows[3]!.resetsAt, undefined, 'epoch-0 reset_time must be omitted');

      assert.equal(antigravityWindowGroupRank(payload.windows[0]!), 0);
      assert.equal(antigravityWindowGroupRank(payload.windows[2]!), 1);

      const profileDir = path.join(root, 'agy-profile');
      const appDataDir = path.join(profileDir, 'antigravity-acp');
      await mkdir(appDataDir, { recursive: true });
      await writeFile(path.join(appDataDir, 'antigravity-oauth-token'), 'oauth-token-fixture', 'utf8');

      let capturedCommand: { command: string; args: string[]; env: NodeJS.ProcessEnv } | undefined;
      const probed = await probeAntigravityUsageLimits({
        binaryPath: '/fake/agy',
        cliVersion: '1.5.22',
        profileDir,
        appDataDir,
        runCommand: async (command, args, opts) => {
          capturedCommand = { command, args, env: opts.env };
          return {
            code: 0,
            stdout: JSON.stringify({
              status: 'SUCCESS',
              command: {
                name: 'usage',
                data: {
                  groups: [{
                    name: 'Gemini Models',
                    buckets: [
                      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '1970-01-01T00:00:00Z' },
                      { id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_time: '2026-12-13T12:30:00.123456Z' },
                      { id: 'missing-fraction', window: 'weekly' },
                    ],
                  }],
                },
              },
            }),
          };
        },
      });
      assert.equal(probed.status, 'ready');
      assert.deepEqual(probed.windows, [
        { id: 'gemini-5h', modelFamily: 'Gemini Models', kind: 'session', label: '5-hour',
          usedPercent: 100, windowDurationMins: 300, resetsAt: Date.parse('2026-12-13T12:30:00.123Z') },
        { id: 'gemini-weekly', modelFamily: 'Gemini Models', kind: 'weekly', label: 'Weekly',
          usedPercent: 25, windowDurationMins: 10080 },
      ]);
      assert.deepEqual(capturedCommand?.args, ['usage', '--json']);
      const copiedToken = path.join(profileDir, 'usage-home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      assert.equal(existsSync(copiedToken), true);
      assert.equal(await readFile(copiedToken, 'utf8'), 'oauth-token-fixture');

      const oldCli = await probeAntigravityUsageLimits({
        binaryPath: '/fake/agy',
        cliVersion: '1.5.10',
        profileDir,
        appDataDir,
      });
      assert.equal(oldCli.status, 'unavailable');
      assert.equal(oldCli.unavailable?.reason, 'old_cli');

      const sorted = sortProviderWindows('antigravity', payload.windows);
      assert.equal(sorted[0]!.modelFamily, 'Gemini');
    }

    // 3. Antigravity diagnostic limit extraction.
    {
      const now = 1_750_000_000_000;
      const fromDelay = parseAntigravityResetTimestamp({ validationRequired: false, invalidThinkingSignature: false, tlsError: false, http404: false, resetDelay: '2h 10m' }, now);
      assert.equal(fromDelay, now + (2 * 60 + 10) * 60_000);

      const details = antigravityLimitFailureDetails('acct-1', 'refusal', 'QUOTA_EXHAUSTED', {
        validationRequired: false,
        invalidThinkingSignature: false,
        tlsError: false,
        http404: false,
        resetAt: '2026-12-10T10:00:00.000Z',
      });
      assert.equal(details?.class, 'usage_limit');
      assert.equal(details?.provider, 'antigravity');
      assert.equal(details?.accountId, 'acct-1');
      assert.equal(details?.resetAt, Date.parse('2026-12-10T10:00:00.000Z'));
    }

    // 4. OpenAI/ChatGPT subscription snapshot, reset credits, and multi-account matching.
    {
      assert.equal(formatChatGptPlanLabel('plus'), 'Plus');
      assert.equal(formatChatGptPlanLabel('team'), 'Team');

      const now = 1_750_000_000_000;
      const credits = normalizeResetCredits([
        { id: 'c2', status: 'available', reset_type: 'codex_rate_limits', expires_at: new Date(now + 200_000).toISOString() },
        { id: 'c1', status: 'available', reset_type: 'codex_rate_limits', expires_at: new Date(now + 100_000).toISOString() },
        { id: 'c-used', status: 'redeemed', reset_type: 'codex_rate_limits', expires_at: new Date(now + 50_000).toISOString() },
      ], now);
      assert.equal(credits?.availableCount, 2);
      assert.equal(credits?.nextCreditId, 'c1');

      const snap = buildCodexLimitsSnapshot({
        planType: 'plus',
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: Math.floor((now + 3_600_000) / 1000) },
        secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: Math.floor((now + 86_400_000) / 1000) },
        resetCredits: credits,
        checkedAt: now,
      });
      assert.equal(snap.status, 'ready');
      assert.equal(snap.planLabel, 'Plus');
      assert.equal(snap.windows.length, 2);
      assert.equal(snap.windows[0]!.label, 'Session');
      assert.equal(snap.windows[1]!.label, 'Weekly');
      assert.equal(snap.windows[1]!.usedPercent, 100);

      // UUID-based accounts must match by email, and NOT bleed onto second accounts with a different email!
      assert.equal(
        matchesCodexAccount({ id: '9f8e7d6c-1234-4321-abcd-111122223333', email: 'Alice@Example.com' }, { accountId: 'acct_abc', email: 'alice@example.com' }, 2),
        true,
      );
      assert.equal(
        matchesCodexAccount({ id: '11111111-1234-4321-abcd-111122223333', email: 'bob@example.com' }, { accountId: 'acct_abc', email: 'alice@example.com' }, 2),
        false,
      );
      assert.equal(
        matchesCodexAccount({ id: 'user1:acct_other', email: 'alice@example.com' }, { accountId: 'acct_abc', email: 'alice@example.com' }, 2),
        false,
      );

      const { codexUsageAccountId, codexAccountLimits } = await import('../src/lib/usage/codex-account');
      const first = { id: 'one', label: 'One', email: 'Alice@example.com', status: 'connected' as const };
      const second = { ...first, id: 'two', label: 'Two', email: 'bob@example.com', usage: null };
      const cli = { accountId: 'workspace', email: 'alice@example.com' };
      assert.equal(codexUsageAccountId([first, second], cli), 'one');
      assert.equal(codexUsageAccountId([first, { ...second, email: cli.email }], cli), undefined);
      assert.equal(codexUsageAccountId([{ ...first, id: 'one:other' }], cli), undefined);
      assert.equal(codexUsageAccountId([first, { ...second, id: 'two:workspace' }], cli), 'two:workspace');
      assert.equal(codexUsageAccountId([{ ...first, email: null }], { accountId: 'other' }), undefined);
      const observed = { status: 'completed' as const, observedAt: now + 1, windows: snap.windows };
      assert.equal(codexAccountLimits(first, 'one', observed, { limits: snap }).snapshot?.checkedAt, now + 1);
      assert.equal(codexAccountLimits(second, 'one', observed, null).snapshot, null);
      assert.equal(codexAccountLimits(second, 'two', observed, null).snapshot, null);
      assert.equal(codexAccountLimits(second, 'one', observed, { limits: snap }).snapshot, snap);
    }

    // 5. Claude rate windows normalization.
    {
      const windows = normalizeClaudeRateWindows({
        five_hour: { utilization: 34, resets_at: '2026-12-08T21:00:00Z' },
        seven_day: { utilization: 61, resets_at: '2026-12-12T00:00:00Z' },
        model_scoped: [{ display_name: 'Opus', utilization: 40, resets_at: '2026-12-12T00:00:00Z' }],
      });
      assert.equal(windows.length, 3);
      assert.equal(windows[0]!.kind, 'session');
      assert.equal(windows[1]!.kind, 'weekly');
      assert.equal(windows[2]!.label, 'Weekly (Opus)');
    }

    console.log('usage-limits.integration: PASS');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

void main();
