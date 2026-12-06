import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

async function main() {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'eterx-agy-conn-test-'));
  process.env.ETERX_DATA_DIR = dataDir;
  process.env.ETERX_CODEX_BRIDGE_ADDRESS = path.join(dataDir, 'bridge.sock');
  process.env.ETERX_CODEX_BRIDGE_KEY = 'test-bridge-key';

  try {
    const { AntigravityAcpClient, AntigravityRpcError } = await import('../src/lib/agent/antigravity/acp');
    const { openAntigravityClient } = await import('../src/lib/agent/antigravity/provider');
    const { ANTIGRAVITY_AGENT, prepareAntigravityTurnWorkspace } = await import('../src/lib/agent/antigravity/profiles');

    // 1. Workspace prep avoids nonexistent call_mcp_tool and prunes stale turn-* workspaces.
    {
      const first = await prepareAntigravityTurnWorkspace('Follow EterX instructions.');
      const agentFile = await readFile(path.join(first.cwd, '.agents', 'agents', ANTIGRAVITY_AGENT, 'agent.md'), 'utf8');
      assert.ok(agentFile.includes('tools: [view_file]'), 'agent.md should only enable valid built-in view_file');
      assert.equal(agentFile.includes('call_mcp_tool'), false, 'must not reference unknown call_mcp_tool component');
      assert.ok(agentFile.includes('Follow EterX instructions.'));

      const stale = path.join(path.dirname(first.cwd), 'turn-stale-cleanup');
      await mkdir(stale, { recursive: true });
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000);
      await utimes(stale, twoDaysAgo, twoDaysAgo);

      const second = await prepareAntigravityTurnWorkspace('Next turn.');
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(existsSync(stale), false, 'stale turn-* workspaces older than 24h should be pruned');
      assert.equal(existsSync(first.cwd), true, 'fresh turn workspaces should remain untouched');

      await first.dispose();
      await second.dispose();
    }

    // 2. ACP client handshake, config updates, auth banners, and stderr diagnosis.
    const mockScript = path.join(dataDir, 'mock-acp-handshake.mjs');
    await writeFile(mockScript, `
      import { createInterface } from 'node:readline';
      const mode = process.argv[2] || 'v1-nomcp';
      createInterface({ input: process.stdin }).on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          if (mode === 'v2') {
            console.log(JSON.stringify({
              jsonrpc: '2.0', id: msg.id,
              result: {
                protocolVersion: 2,
                info: { name: 'Antigravity ACP Server', version: '1.5.23' },
                capabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
              },
            }));
          } else {
            const version = mode === 'legacy-1.5.0' ? '1.5.0' : '1.5.23';
            console.log(JSON.stringify({
              jsonrpc: '2.0', id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version },
                agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: true }, _meta: { antigravity: { systemPrompt: { append: mode !== 'no-append' } } } },
              },
            }));
          }
        } else if (msg.method === 'authenticate') {
          if (mode === 'stdout-auth') {
            console.log('Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/auth');
            return;
          }
          if (mode === 'ipv6-exit') {
            console.error('F0000 enforce_kernel_ipv6_support failed for AF_INET6 at https://accounts.google.com/o/oauth2/auth?secret=1 Bearer tok_123');
            process.exit(1);
          }
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        } else if (msg.method === 'session/new') {
          console.log(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: {
              sessionId: 'sess-1',
              receivedMcp: msg.params?.mcpServers ?? [],
              receivedMeta: msg.params?._meta ?? null,
              configOptions: [{ id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] }],
            },
          }));
          console.log(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: {
              sessionId: 'sess-1',
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: [{ id: 'thought_level', category: 'thought_level', currentValue: 'xhigh', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] }],
              },
            },
          }));
        }
      });
    `, 'utf8');

    const v2Client = new AntigravityAcpClient({
      command: process.execPath, args: [mockScript, 'v2'], cwd: dataDir, env: process.env, signal: AbortSignal.timeout(10_000),
    });
    try {
      const info = await v2Client.initialize();
      assert.equal(info.agentInfo?.version, '1.5.23');
      assert.equal(info.agentCapabilities?._meta?.antigravity?.systemPrompt?.append, true);
      await v2Client.newSession();
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.equal(v2Client.configOptions?.[0]?.currentValue, 'xhigh');
    } finally {
      await v2Client.dispose();
    }

    const authBannerClient = new AntigravityAcpClient({
      command: process.execPath, args: [mockScript, 'stdout-auth'], cwd: dataDir, env: process.env, signal: AbortSignal.timeout(10_000),
    });
    try {
      await authBannerClient.initialize();
      await assert.rejects(
        () => authBannerClient.request('authenticate', { methodId: 'oauth-personal' }, 5_000),
        error => error instanceof AntigravityRpcError && error.code === -32000 && /sign-in/i.test(error.message),
      );
    } finally {
      await authBannerClient.dispose();
    }

    const ipv6Client = new AntigravityAcpClient({
      command: process.execPath, args: [mockScript, 'ipv6-exit'], cwd: dataDir, env: process.env, signal: AbortSignal.timeout(10_000),
    });
    try {
      await ipv6Client.initialize();
      await assert.rejects(
        () => ipv6Client.request('authenticate', { methodId: 'oauth-personal' }, 5_000),
        error => {
          assert.match(String(error), /IPv6 loopback support/i);
          assert.equal(String(error).includes('tok_123'), false);
          assert.equal(String(error).includes('accounts.google.com'), false);
          return true;
        },
      );
    } finally {
      await ipv6Client.dispose();
    }

    // 3. openAntigravityClient accepts HTTP MCP when mcpCapabilities is omitted (agy 1.5.22/1.5.23) and rejects < 1.5.1.
    const accountId = '11111111-1111-4111-8111-111111111111';
    const profileDir = path.join(dataDir, 'antigravity', 'profiles', accountId, 'antigravity-acp');
    await mkdir(profileDir, { recursive: true });
    await writeFile(path.join(profileDir, 'antigravity-oauth-token'), '{"token":"dummy"}', 'utf8');

    const unadvertisedClient = new AntigravityAcpClient({
      command: process.execPath, args: [mockScript, 'v1-nomcp'], cwd: dataDir, env: process.env, signal: AbortSignal.timeout(10_000),
    });
    try {
      const setup = await openAntigravityClient(unadvertisedClient, accountId, {
        systemPromptAppend: 'Use EterX tools.',
        mcpServers: [{ type: 'http', name: 'eterx', url: 'http://127.0.0.1:4321/mcp', headers: [{ name: 'Authorization', value: 'Bearer x' }] }],
        readToolSchema: () => undefined,
        onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
      });
      assert.equal(setup.appended, true);
      assert.equal(setup.session.receivedMcp.length, 1);
      assert.equal(setup.session.receivedMeta?.antigravity?.systemPrompt?.append, 'Use EterX tools.');
    } finally {
      await unadvertisedClient.dispose();
    }

    const noAppendClient = new AntigravityAcpClient({
      command: process.execPath, args: [mockScript, 'no-append'], cwd: dataDir, env: process.env, signal: AbortSignal.timeout(10_000),
    });
    try {
      const setup = await openAntigravityClient(noAppendClient, accountId, {
        systemPromptAppend: 'Fallback.', mcpServers: [], readToolSchema: () => undefined, onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
      });
      assert.equal(setup.appended, false);
      assert.equal(setup.session.receivedMeta, null);
    } finally {
      await noAppendClient.dispose();
    }

    const legacyClient = new AntigravityAcpClient({
      command: process.execPath, args: [mockScript, 'legacy-1.5.0'], cwd: dataDir, env: process.env, signal: AbortSignal.timeout(10_000),
    });
    try {
      await assert.rejects(
        () => openAntigravityClient(legacyClient, accountId, {
          mcpServers: [], readToolSchema: () => undefined, onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
        }),
        /Update the Antigravity runtime/i,
      );
    } finally {
      await legacyClient.dispose();
    }

    // 4. Optional live check against installed agy.exe on host when available.
    const hostAgy = [
      path.join(process.env.LOCALAPPDATA || '', 'EterX', 'data', 'antigravity', 'runtime', 'agy.exe'),
    ].find(candidate => candidate && existsSync(candidate));
    if (hostAgy) {
      const client = new AntigravityAcpClient({
        command: hostAgy,
        args: ['acp', '--gemini-dir', path.join(dataDir, 'real-probe'), '--app-data-dir', 'antigravity-acp'],
        cwd: dataDir,
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: '1', AGY_ACP_FORCE_FILE_STORAGE: '1' },
        signal: AbortSignal.timeout(45_000),
      });
      try {
        const info = await client.initialize();
        assert.equal(info.agentInfo?.name, 'Antigravity ACP Server');
        assert.ok(typeof info.agentInfo?.version === 'string' && info.agentInfo.version.length > 0);
        assert.equal(info.agentCapabilities?._meta?.antigravity?.systemPrompt?.append, true);
      } finally {
        await client.dispose();
      }
    }

    console.log('antigravity connection integration tests passed');
  } finally {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

void main();
