import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const signal = new AbortController().signal;
const accounts = [first, second].map((id, index) => ({
  id, connected: true, method: 'browser', label: index ? 'Second' : 'First',
  models: [{ id: 'shared', label: 'Shared' }, { id, label: id }],
}));

async function main() {
  const root = await mkdtemp(path.join(tmpdir(), 'eterx-subscription-accounts-'));
  const previousRoot = process.env.ETERX_DATA_DIR;
  const originalFetch = globalThis.fetch;
  process.env.ETERX_DATA_DIR = root;
  try {
    const requests: string[] = [];
    globalThis.fetch = async (_url, init) => {
      requests.push(new Headers(init?.headers).get('Authorization') ?? '');
      return Response.json({ five_hour: { utilization: 23 } });
    };
    const { nativeProviderAction, readNativeProviderSnapshot, runWithNativeAccount } =
      await import('../src/lib/agent/native-provider/accounts');
    const providers = ['claude-code', 'grok-build', 'cursor'] as const;
    for (const provider of providers) {
      const dir = path.join(root, 'native-providers', provider);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'accounts.json'), JSON.stringify({ activeAccountId: first, accounts }));
      if (provider === 'claude-code') {
        for (const id of [first, second]) {
          const profile = path.join(dir, 'profiles', id);
          await mkdir(profile, { recursive: true });
          await writeFile(path.join(profile, '.credentials.json'), JSON.stringify({ access_token: 'fixture-' + id }));
        }
      }
    }

    for (const provider of providers) {
      const status = () => readNativeProviderSnapshot().providers[provider];
      const running = () => status().accounts.filter(account => account.runningTurns).map(account => account.id);
      await runWithNativeAccount(provider, 'shared', async () => {
        assert.deepEqual(running(), [first]);
        await assert.rejects(nativeProviderAction({ provider, action: 'sign-out', accountId: first }, signal), /active turns/);
        await assert.rejects(nativeProviderAction({ provider, action: 'refresh', accountId: first }, signal), /active turns/);
        if (provider === 'claude-code') {
          await assert.rejects(nativeProviderAction({ provider, action: 'refresh-usage' }, signal), /connected/);
          await nativeProviderAction({ provider, action: 'refresh-usage', accountId: second }, signal);
          assert.deepEqual(requests, ['Bearer fixture-' + second]);
          assert.equal(status().accounts[0].limits, undefined);
          assert.equal(status().accounts[1].limits?.[0]?.usedPercent, 23);
          assert.equal(status().activity, null);
          assert.equal(status().activeAccountId, first);
        }
        await nativeProviderAction({ provider, action: 'switch', accountId: second }, signal);
        assert.equal(status().activeAccountId, second);
        await runWithNativeAccount(provider, 'shared', async () => assert.deepEqual(running(), [first]));
      });
      assert.deepEqual(running(), []);
      await runWithNativeAccount(provider, 'shared', async () => assert.deepEqual(running(), [second]));
      if (provider !== 'claude-code') {
        await runWithNativeAccount(provider, first, async () => assert.deepEqual(running(), [first]));
      }
    }

    const { supportsAntigravity } = await import('../src/lib/agent/antigravity/installation');
    if (supportsAntigravity) {
      const dir = path.join(root, 'antigravity');
      for (const account of accounts) {
        const profile = path.join(dir, 'profiles', account.id, 'antigravity-acp');
        await mkdir(profile, { recursive: true });
        await writeFile(path.join(profile, 'acp_token.json'), '{}');
      }
      await writeFile(path.join(dir, 'connection.json'), JSON.stringify({
        version: '1.5.30', binaryPath: process.execPath, activeAccountId: first, accounts,
      }));
      const { antigravityAction, antigravityConversationIdentity, runWithAntigravityAccount } =
        await import('../src/lib/agent/antigravity/provider');
      const identity = () => antigravityConversationIdentity().id;
      const release = Promise.withResolvers<void>();
      const ongoing = runWithAntigravityAccount(async () => {
        assert.equal(identity(), first);
        await release.promise;
        assert.equal(identity(), first);
      });
      try {
        await assert.rejects(antigravityAction({ action: 'refresh', accountId: first }, signal), /turns to finish/);
        const switched = await antigravityAction({ action: 'switch', accountId: second }, signal);
        assert.equal(switched.accounts[0].runningTurns, 1);
        for (let attempt = 0; attempt < 100 && identity() !== second; attempt++) await delay(20);
        assert.equal(identity(), second);
      } finally {
        release.resolve();
        await ongoing;
      }
    }
    console.log('subscription-account.integration: PASS');
  } finally {
    globalThis.fetch = originalFetch;
    if (previousRoot === undefined) delete process.env.ETERX_DATA_DIR;
    else process.env.ETERX_DATA_DIR = previousRoot;
    assert.equal(path.dirname(path.resolve(root)), path.resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  }
}

void main();
