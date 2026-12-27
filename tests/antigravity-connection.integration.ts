import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

async function postMcp(url: string, authorization: string, body: unknown) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authorization },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: response.headers.get('content-type')?.includes('application/json') ? await response.json() as any : null };
}

function collectInvalidSchemaKeys(value: unknown, trail = '$'): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => collectInvalidSchemaKeys(item, `${trail}[${index}]`));
  if (!value || typeof value !== 'object') return [];
  const obj = value as Record<string, unknown>;
  const issues: string[] = [];
  for (const forbidden of ['$schema', '$id', '$defs', 'definitions', 'dependentRequired', 'propertyNames']) {
    if (Object.hasOwn(obj, forbidden)) issues.push(`${trail}.${forbidden}`);
  }
  if (typeof obj.type === 'string' && obj.type !== obj.type.toLowerCase()) issues.push(`${trail}.type(${obj.type})`);
  if (typeof obj.exclusiveMinimum === 'boolean') issues.push(`${trail}.exclusiveMinimum(boolean)`);
  if (typeof obj.exclusiveMaximum === 'boolean') issues.push(`${trail}.exclusiveMaximum(boolean)`);
  if (typeof obj.pattern === 'string') issues.push(`${trail}.pattern(string)`);
  for (const [key, child] of Object.entries(obj)) {
    if (child && typeof child === 'object') issues.push(...collectInvalidSchemaKeys(child, `${trail}.${key}`));
  }
  return issues;
}

async function main() {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'eterx-agy-conn-test-'));
  process.env.ETERX_DATA_DIR = dataDir;
  process.env.ETERX_CODEX_BRIDGE_ADDRESS = path.join(dataDir, 'bridge.sock');
  process.env.ETERX_CODEX_BRIDGE_KEY = 'test-bridge-key';

  try {
    const { AntigravityAcpClient, AntigravityRpcError } = await import('../src/lib/agent/antigravity/acp');
    const {
      isSupportedAntigravityCliVersion,
      openAntigravityClient,
    } = await import('../src/lib/agent/antigravity/provider');
    const {
      installAntigravity,
      renameAntigravityBinaryWithRetry,
    } = await import('../src/lib/agent/antigravity/installation');
    const { ANTIGRAVITY_AGENT, prepareAntigravityTurnWorkspace } = await import('../src/lib/agent/antigravity/profiles');
    const {
      modelThinking,
      resolveOfferedAntigravityModel,
      resolveAntigravityWireThinking,
      selectSessionModel,
      selectSessionThinking,
      setSessionMode,
      thinkingOption,
    } = await import('../src/lib/agent/antigravity/session-config');
    const {
      antigravityInputSchema,
      antigravityMeasuredUsage,
      antigravityPermission,
      antigravityTurnFailure,
      canReadAntigravityClientFile,
      createAntigravityResponseTracker,
      evaluateAntigravityPromptContinuation,
      isAntigravityPermissionRejected,
      readAntigravityClientTextFile,
      readAntigravityToolSchema,
    } = await import('../src/lib/agent/antigravity/turn');
    const {
      createNativeTraceSession,
    } = await import('../src/lib/agent/native-provider/turn');
    const {
      parseAntigravityDiagnostic,
      readAntigravityTurnError,
      readAntigravityTurnOutcome,
    } = await import('../src/lib/agent/antigravity/usage');
    const { acpNativeMcp, openNativeMcp, searchNativeMcpTools } = await import('../src/lib/agent/native-provider/tools');
    const { globalToolRegistry } = await import('../src/lib/agent/tools/registry');
    await import('../src/lib/agent/tools');

    // 1. Workspace prep avoids custom agent.md lockout, reuses selected workspace, and prunes stale turn-* folders.
    {
      const sessionsDir = path.join(dataDir, 'antigravity', 'sessions');
      const stale = path.join(sessionsDir, 'turn-stale-cleanup');
      await mkdir(stale, { recursive: true });
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000);
      await utimes(stale, twoDaysAgo, twoDaysAgo);

      const first = await prepareAntigravityTurnWorkspace();
      assert.equal(first.isolated, true);
      assert.equal(existsSync(path.join(first.cwd, '.agents', 'agents', ANTIGRAVITY_AGENT, 'agent.md')), false, 'must not generate custom agent.md that hides MCP tools');

      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal(existsSync(stale), false, 'stale turn-* workspaces older than 24h should be pruned');
      assert.equal(existsSync(first.cwd), true, 'fresh turn workspaces should remain untouched');

      const pinnedDir = path.join(dataDir, 'pinned-workspace');
      await mkdir(pinnedDir, { recursive: true });
      const pinned = await prepareAntigravityTurnWorkspace(pinnedDir);
      assert.equal(pinned.isolated, false);
      assert.equal(pinned.cwd, path.resolve(pinnedDir));
      await pinned.dispose();
      assert.equal(existsSync(pinnedDir), true, 'disposing non-isolated workspace must never remove user workspace');

      await first.dispose();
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
      for (let i = 0; i < 40 && v2Client.configOptions?.[0]?.currentValue !== 'xhigh'; i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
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

    // 4. Schema sanitization across all registered EterX core tools and Draft-4 edge cases.
    {
      const coreTools = globalToolRegistry.getAllTools();
      assert.ok(coreTools.length >= 40, `expected core EterX tools to be registered, got ${coreTools.length}`);
      for (const tool of coreTools) {
        const rawSchema = z.toJSONSchema(tool.inputSchema, { unrepresentable: 'any' });
        const sanitized = antigravityInputSchema(rawSchema);
        const issues = collectInvalidSchemaKeys(sanitized, tool.name);
        assert.deepEqual(issues, [], `unexpected incompatible schema keys for ${tool.name}: ${issues.join(', ')}`);
      }

      const weirdSchema = antigravityInputSchema({
        $schema: 'http://json-schema.org/draft-07/schema#',
        $id: 'https://example.test/schema',
        $defs: { unused: { type: 'string' } },
        definitions: { legacy: { type: 'string' } },
        dependentRequired: { a: ['b'] },
        type: 'OBJECT',
        propertyNames: { type: 'STRING' },
        properties: {
          count: { type: 'number', minimum: 1, exclusiveMinimum: true, maximum: 9, exclusiveMaximum: true },
          pattern: { type: 'string', pattern: '^[^\\u0000-\\u001f\\u007f]+$' },
          meta: { type: 'OBJECT', propertyNames: { type: 'STRING' }, additionalProperties: { type: 'STRING' } },
        },
        patternProperties: { '^x-': { type: 'string', pattern: '^[a-z]+$' } },
        dependentSchemas: { count: { properties: { label: { type: 'string', pattern: '\\w+' } } } },
        unevaluatedProperties: { type: 'string', pattern: '^[0-9]+$' },
      }) as Record<string, any>;
      assert.deepEqual(collectInvalidSchemaKeys(weirdSchema), []);
      assert.equal(weirdSchema.type, 'object');
      assert.equal(weirdSchema.properties.meta.type, 'object');
      assert.equal(weirdSchema.properties.meta.propertyNames, undefined);
      assert.equal(weirdSchema.properties.count.exclusiveMinimum, 1);
      assert.equal(weirdSchema.properties.count.minimum, undefined);
      assert.equal(weirdSchema.properties.count.exclusiveMaximum, 9);
      assert.equal(weirdSchema.properties.count.maximum, undefined);
      assert.match(weirdSchema.properties.pattern.description, /Constraints: pattern=/);
      assert.equal(weirdSchema.properties.pattern.pattern, undefined);
    }

    // 5. Deferred proxy MCP server exposes only tool_search + tool_call and dispatches EterX tools.
    {
      const coreMcpTools = globalToolRegistry.getAllTools().map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: antigravityInputSchema(z.toJSONSchema(tool.inputSchema, { unrepresentable: 'any' })) as Record<string, any>,
        async execute(args: unknown) {
          return JSON.stringify({ echoedTool: tool.name, args });
        },
      }));
      const giantTool = {
        name: 'giant_xyzzy_probe',
        description: 'Huge operation for budget truncation checks.',
        inputSchema: {
          type: 'object',
          properties: Object.fromEntries(Array.from({ length: 80 }, (_, index) => [`field_${index}`, { type: 'string', description: 'x'.repeat(120) }])),
          required: ['field_0'],
        },
        async execute() { return 'ok'; },
      };

      const compact = searchNativeMcpTools([...coreMcpTools, giantTool], { query: 'giant_xyzzy_probe', limit: 5 }, 2_000);
      assert.equal(compact.matches.length, 1);
      assert.equal(compact.matches[0].name, 'giant_xyzzy_probe');
      assert.ok(Array.isArray(compact.matches[0].parameterNames), 'oversized schema should downgrade to parameterNames');
      assert.ok((compact.matches[0].parameterNames as string[]).includes('field_0'));

      // All heavy core tools (preview_act, spawn_sub_agent, screen_agent) keep full inputSchema under default budget.
      for (const heavyTool of ['preview_act', 'spawn_sub_agent', 'screen_agent']) {
        const res = searchNativeMcpTools(coreMcpTools, { query: heavyTool, limit: 1 });
        assert.equal(res.matches[0]?.name, heavyTool);
        assert.ok(res.matches[0]?.inputSchema, `${heavyTool} should include full inputSchema without downgrading`);
      }

      // Small/focused profiles (Coding Lite, focused custom agents) expose tools directly via autoDirectLimit.
      const smallAbort = new AbortController();
      const smallMcp = await openNativeMcp(coreMcpTools.slice(0, 3), smallAbort.signal, {
        exposure: 'deferred-proxy',
        autoDirectLimit: 10,
      });
      assert.ok(smallMcp);
      try {
        assert.equal(smallMcp.toolNames.length, 3);
        assert.equal(smallMcp.toolNames.includes('tool_search'), false);
        const calledDirect = await postMcp(smallMcp.url, smallMcp.authorization, {
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: smallMcp.toolNames[0], arguments: { action: 'ping', toolSummary: 'Synthetic summary' } },
        });
        assert.equal(JSON.parse(calledDirect.json.result.content[0].text).args.toolSummary, undefined);
      } finally {
        smallMcp.dispose();
        smallAbort.abort();
      }

      const mcpController = new AbortController();
      const mcp = await openNativeMcp(coreMcpTools, mcpController.signal, {
        exposure: 'deferred-proxy',
        directToolNames: ['workspace_run_command', 'workspace_edit_file'],
      });
      assert.ok(mcp);
      try {
        assert.deepEqual(mcp.toolNames, ['workspace_edit_file', 'workspace_run_command', 'tool_search', 'tool_call']);
        const unauthorized = await fetch(mcp.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        assert.equal(unauthorized.status, 403);
        const wellKnown = await fetch(mcp.url.replace('/mcp', '/.well-known/oauth-authorization-server'));
        assert.equal(wellKnown.status, 404);

        const listed = await postMcp(mcp.url, mcp.authorization, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
        assert.equal(listed.status, 200);
        assert.deepEqual(listed.json.result.tools.map((t: any) => t.name), ['workspace_edit_file', 'workspace_run_command', 'tool_search', 'tool_call']);
        assert.equal(await mcp.waitForToolsList(1_000), true);

        const recursiveProxy = await postMcp(mcp.url, mcp.authorization, {
          jsonrpc: '2.0', id: 10, method: 'tools/call',
          params: { name: 'tool_call', arguments: { name: 'tool_search', arguments: {} } },
        });
        assert.equal(recursiveProxy.json.result.isError, true);

        const searched = await postMcp(mcp.url, mcp.authorization, {
          jsonrpc: '2.0', id: 2, method: 'tools/call',
          params: { name: 'tool_search', arguments: { query: 'workspace_run_command', limit: 3 } },
        });
        const searchPayload = JSON.parse(searched.json.result.content[0].text);
        assert.equal(searchPayload.totalTools, coreMcpTools.length);
        assert.equal(searchPayload.matches[0].name, 'workspace_run_command');

        const calledObj = await postMcp(mcp.url, mcp.authorization, {
          jsonrpc: '2.0', id: 3, method: 'tools/call',
          params: { name: 'tool_call', arguments: { name: 'workspace_run_command', arguments: { action: 'status' } } },
        });
        assert.deepEqual(JSON.parse(calledObj.json.result.content[0].text), { echoedTool: 'workspace_run_command', args: { action: 'status' } });

        const calledStr = await postMcp(mcp.url, mcp.authorization, {
          jsonrpc: '2.0', id: 4, method: 'tools/call',
          params: { name: 'tool_call', arguments: { name: 'workspace_run_command', arguments: '{"action":"ping"}' } },
        });
        assert.deepEqual(JSON.parse(calledStr.json.result.content[0].text), { echoedTool: 'workspace_run_command', args: { action: 'ping' } });

        const badJson = await postMcp(mcp.url, mcp.authorization, {
          jsonrpc: '2.0', id: 5, method: 'tools/call',
          params: { name: 'tool_call', arguments: { name: 'workspace_run_command', arguments: '{not-json' } },
        });
        assert.equal(badJson.json.result.isError, true);

        const missingTool = await postMcp(mcp.url, mcp.authorization, {
          jsonrpc: '2.0', id: 6, method: 'tools/call',
          params: { name: 'tool_call', arguments: { name: 'nonexistent_tool', arguments: {} } },
        });
        assert.equal(missingTool.json.result.isError, true);
      } finally {
        mcp.dispose();
        mcpController.abort();
      }
    }

    // 6. Session model suffix resolution, thinking fallbacks, permissions, and usage calculation.
    {
      const schemaDir = path.join(dataDir, 'SchemaDir');
      await mkdir(schemaDir, { recursive: true });
      const toolMap = new Map([
        ['workspace_run_command', { name: 'workspace_run_command', description: 'Run command', inputSchema: { type: 'object' }, async execute() { return 'ok'; } }],
      ]);
      const options = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }];

      assert.deepEqual(
        antigravityPermission({ options, toolCall: { rawInput: { ServerName: ANTIGRAVITY_AGENT, ToolName: 'tool_search' } } }, schemaDir, toolMap, AbortSignal.timeout(1000)),
        { outcome: { outcome: 'selected', optionId: 'allow' } },
      );
      assert.deepEqual(
        antigravityPermission({ options, toolCall: { title: 'MCP Tool: mcp_eterx_tool_call' } }, schemaDir, toolMap, AbortSignal.timeout(1000)),
        { outcome: { outcome: 'selected', optionId: 'allow' } },
      );
      assert.deepEqual(
        antigravityPermission({ options, toolCall: { title: 'Run client_view_file?', rawInput: { AbsolutePath: path.join(dataDir, 'schemadir', 'workspace_run_command.json') } } }, schemaDir, toolMap, AbortSignal.timeout(1000)),
        { outcome: { outcome: 'selected', optionId: 'allow' } },
      );
      assert.deepEqual(
        antigravityPermission({ options, toolCall: { title: 'Run client_view_file?', rawInput: { AbsolutePath: path.join(schemaDir, '..', 'secret.json') } } }, schemaDir, toolMap, AbortSignal.timeout(1000)),
        { outcome: { outcome: 'selected', optionId: 'deny' } },
      );
      assert.equal(readAntigravityToolSchema(schemaDir, { path: path.join(schemaDir, 'sub', 'workspace_run_command.json') }, toolMap), undefined);

      // Workspace-scoped client file reads, BOM handling, line slicing, attachment whitelist, and traversal guards.
      const wsDir = path.join(dataDir, 'ws-files');
      const outsideDir = path.join(dataDir, 'outside-secret');
      await mkdir(path.join(wsDir, 'sub'), { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(path.join(wsDir, 'package.json'), '\ufeffline1\nline2\nline3\n', 'utf8');
      await writeFile(path.join(outsideDir, 'secret.txt'), 'nope', 'utf8');
      const attachedFile = path.join(outsideDir, 'attached.txt');
      await writeFile(attachedFile, 'allowed-attachment', 'utf8');
      await writeFile(path.join(wsDir, 'binary.bin'), Buffer.from([0x61, 0x00, 0x62]));

      const scope = { cwd: wsDir, allowedRoots: [wsDir], allowedFiles: [attachedFile] };
      assert.deepEqual(
        antigravityPermission({ options, toolCall: { title: 'Run client_view_file?', rawInput: { path: 'package.json' } } }, schemaDir, toolMap, AbortSignal.timeout(1000), scope),
        { outcome: { outcome: 'selected', optionId: 'allow' } },
      );
      assert.equal(canReadAntigravityClientFile({ ...scope, schemaDirectory: schemaDir, requestPath: attachedFile, tools: toolMap }), true);
      assert.equal(canReadAntigravityClientFile({ ...scope, schemaDirectory: schemaDir, requestPath: path.join(outsideDir, 'secret.txt'), tools: toolMap }), false);

      assert.deepEqual(
        await readAntigravityClientTextFile({ ...scope, schemaDirectory: schemaDir, request: { path: 'package.json', line: 2, limit: 1 }, tools: toolMap }),
        { content: 'line2' },
      );
      assert.deepEqual(
        await readAntigravityClientTextFile({ ...scope, schemaDirectory: schemaDir, request: { path: attachedFile }, tools: toolMap }),
        { content: 'allowed-attachment' },
      );
      assert.equal(
        await readAntigravityClientTextFile({ ...scope, schemaDirectory: schemaDir, request: { path: 'binary.bin' }, tools: toolMap }),
        undefined,
      );
      assert.equal(
        await readAntigravityClientTextFile({ ...scope, schemaDirectory: schemaDir, request: { path: path.join(wsDir, '..', 'outside-secret', 'secret.txt') }, tools: toolMap }),
        undefined,
      );

      // Plan mode permission gating & ACP mode selection.
      const planTools = new Map([
        ['workspace_edit_file', { name: 'workspace_edit_file', description: 'Edit', inputSchema: { type: 'object' }, async execute() { return 'ok'; } }],
        ['workspace_run_command', { name: 'workspace_run_command', description: 'Run', inputSchema: { type: 'object' }, async execute() { return 'ok'; } }],
      ]);
      const planScope = { ...scope, planMode: true };
      const deniedDirectEdit = antigravityPermission(
        { options, toolCall: { rawInput: { ServerName: ANTIGRAVITY_AGENT, ToolName: 'workspace_edit_file' } } },
        schemaDir, planTools, AbortSignal.timeout(1000), planScope,
      );
      assert.equal(isAntigravityPermissionRejected({ options }, deniedDirectEdit), true);
      const deniedProxiedEdit = antigravityPermission(
        { options, toolCall: { rawInput: { ServerName: ANTIGRAVITY_AGENT, ToolName: 'tool_call', Arguments: { name: 'workspace_edit_file', arguments: {} } } } },
        schemaDir, planTools, AbortSignal.timeout(1000), planScope,
      );
      assert.equal(isAntigravityPermissionRejected({ options }, deniedProxiedEdit), true);
      const allowedPlanInspect = antigravityPermission(
        { options, toolCall: { rawInput: { ServerName: ANTIGRAVITY_AGENT, ToolName: 'workspace_run_command', mode: 'inspect' } } },
        schemaDir, planTools, AbortSignal.timeout(1000), planScope,
      );
      assert.equal(isAntigravityPermissionRejected({ options }, allowedPlanInspect), false);
      assert.deepEqual(
        antigravityPermission({ options, toolCall: { title: 'Run client_view_file?', rawInput: { path: 'package.json' } } }, schemaDir, planTools, AbortSignal.timeout(1000), planScope),
        { outcome: { outcome: 'selected', optionId: 'allow' } },
      );

      const modeUpdates: string[] = [];
      await setSessionMode({
        sessionId: 'sess-mode',
        async request(method: string, params: any) {
          if (method === 'session/set_mode') modeUpdates.push(params.modeId);
          return {};
        },
      } as any, { modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] } }, 'plan');
      assert.deepEqual(modeUpdates, ['plan']);

      // Continuation loop refuses spurious CONTINUE after permission denial or tool failure without progress.
      assert.deepEqual(
        evaluateAntigravityPromptContinuation({
          stopReason: 'end_turn',
          hasPendingInput: false,
          promptTextAdded: true,
          toolActivityChangedSinceLastText: true,
          progressed: false,
          hadRejection: true,
          hadFailedTool: false,
          continuedWithoutProgress: false,
        }),
        { action: 'break', nextContinuedWithoutProgress: false },
      );
      assert.throws(
        () => evaluateAntigravityPromptContinuation({
          stopReason: 'end_turn',
          hasPendingInput: false,
          promptTextAdded: false,
          toolActivityChangedSinceLastText: true,
          progressed: false,
          hadRejection: true,
          hadFailedTool: false,
          continuedWithoutProgress: false,
        }),
        /permission was denied/i,
      );
      assert.throws(
        () => evaluateAntigravityPromptContinuation({
          stopReason: 'end_turn',
          hasPendingInput: false,
          promptTextAdded: false,
          toolActivityChangedSinceLastText: true,
          progressed: false,
          hadRejection: false,
          hadFailedTool: true,
          continuedWithoutProgress: false,
        }),
        /tool execution failure/i,
      );
      assert.deepEqual(
        evaluateAntigravityPromptContinuation({
          stopReason: 'end_turn',
          hasPendingInput: false,
          promptTextAdded: false,
          toolActivityChangedSinceLastText: true,
          progressed: true,
          hadRejection: false,
          hadFailedTool: false,
          continuedWithoutProgress: true,
        }),
        { action: 'continue', nextContinuedWithoutProgress: false },
      );

      const configUpdates: Array<{ configId: string; value: string }> = [];
      const mockConfigClient = {
        sessionId: 'sess-cfg',
        configOptions: undefined as any,
        async request(method: string, params: any) {
          if (method === 'session/set_config_option') {
            configUpdates.push({ configId: params.configId, value: params.value });
            return {
              configOptions: [
                { id: 'model', category: 'model', currentValue: 'gemini-3-pro', options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }] },
                { id: 'reasoning_effort', currentValue: 'medium', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] },
              ],
            };
          }
          return {};
        },
      } as any;
      const initialSession = {
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'other', options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }] },
          { id: 'reasoning_effort', currentValue: 'medium', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] },
        ],
      };
      assert.equal(resolveOfferedAntigravityModel([{ id: 'gemini-3-pro' }], 'gemini-3-pro-high'), 'gemini-3-pro');
      const updatedSession = await selectSessionModel(mockConfigClient, initialSession, 'gemini-3-pro-high');
      assert.equal(resolveAntigravityWireThinking(updatedSession, 'gemini-3-pro', 'max')?.value, 'xhigh');
      await selectSessionThinking(mockConfigClient, updatedSession, 'gemini-3-pro-high', undefined);
      assert.deepEqual(configUpdates, [
        { configId: 'model', value: 'gemini-3-pro' },
        { configId: 'reasoning_effort', value: 'high' },
      ]);

      assert.deepEqual(antigravityMeasuredUsage({
        usage: { inputTokens: 120, cachedReadTokens: 800, cachedWriteTokens: 40, outputTokens: 55, totalTokens: 1015, thoughtTokens: 12 },
      }), {
        prompt_tokens: 960,
        completion_tokens: 55,
        total_tokens: 1015,
        cached_tokens: 800,
        cache_write_tokens: 40,
        reasoning_tokens: 12,
      });
    }

    // 7. SQLite turn outcome scanning, protobuf/error decoding, and rich diagnostics.
    {
      const dbPath = path.join(dataDir, 'session-steps.sqlite');
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, step_payload BLOB);');
        const insert = db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)');
        insert.run(1, 15, Buffer.from('\x08\x01planner-response', 'utf8'));
        insert.run(2, 17, Buffer.from('\x12\x40QUOTA_EXHAUSTED quotaResetTimeStamp: 2026-12-06T20:00:00Z', 'utf8'));
        insert.run(3, 99, Buffer.from('trailing-status-step', 'utf8'));
        insert.run(4, 15, Buffer.from('second-turn-planner', 'utf8'));
        insert.run(5, 17, Buffer.from('{"error":{"code":404,"message":"Requested entity was not found"}}', 'utf8'));
      } finally {
        db.close();
      }

      const latestOutcome = readAntigravityTurnOutcome(dbPath, 0);
      assert.ok(latestOutcome);
      assert.equal(latestOutcome.reachedModel, true);
      assert.equal(latestOutcome.http404, true);
      assert.ok(readAntigravityTurnError(dbPath, 0)?.includes('404'));

      // Emulate querying only the first turn slice (idx 1..3) by testing a clean quota DB too.
      const quotaDbPath = path.join(dataDir, 'quota-only.sqlite');
      const quotaDb = new DatabaseSync(quotaDbPath);
      try {
        quotaDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, step_payload BLOB);');
        const insert = quotaDb.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)');
        insert.run(1, 15, Buffer.from('planner', 'utf8'));
        insert.run(2, 17, Buffer.from('QUOTA_EXHAUSTED quotaResetTimeStamp: 2026-12-06T20:00:00Z', 'utf8'));
      } finally {
        quotaDb.close();
      }
      const quotaOutcome = readAntigravityTurnOutcome(quotaDbPath, 0);
      assert.ok(quotaOutcome);
      assert.equal(quotaOutcome.reachedModel, true);
      assert.equal(quotaOutcome.resetAt, '2026-12-06T20:00:00Z');
      assert.equal(
        antigravityTurnFailure(undefined, quotaOutcome.errorPayload, quotaOutcome),
        'The active Google account reached its Antigravity quota (resets at 2026-12-06T20:00:00Z).',
      );
      const recoveredQuotaDb = new DatabaseSync(quotaDbPath);
      try {
        recoveredQuotaDb.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(3, 99, Buffer.from('trailing-row', 'utf8'));
      } finally {
        recoveredQuotaDb.close();
      }
      assert.equal(readAntigravityTurnOutcome(quotaDbPath, 0)?.errorPayload, undefined);
      assert.equal(readAntigravityTurnOutcome(quotaDbPath, 3)?.errorPayload, undefined);

      const safeValidation = parseAntigravityDiagnostic('VALIDATION_REQUIRED please visit https://accounts.google.com/v3/signin/confirm');
      assert.equal(safeValidation.validationRequired, true);
      assert.equal(safeValidation.verificationUrl, 'https://accounts.google.com/v3/signin/confirm');
      assert.ok(antigravityTurnFailure(undefined, 'VALIDATION_REQUIRED', safeValidation)?.includes('https://accounts.google.com/v3/signin/confirm'));

      const unsafeValidation = parseAntigravityDiagnostic('VALIDATION_REQUIRED https://evil.example.com/phish');
      assert.equal(unsafeValidation.verificationUrl, undefined);

      const thinkingSig = parseAntigravityDiagnostic('INVALID_THINKING_SIGNATURE');
      assert.equal(thinkingSig.invalidThinkingSignature, true);
      assert.match(antigravityTurnFailure(undefined, 'INVALID_THINKING_SIGNATURE', thinkingSig) || '', /thinking signature/i);

      const tls = parseAntigravityDiagnostic('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
      assert.equal(tls.tlsError, true);
      assert.match(antigravityTurnFailure(undefined, 'tls', tls) || '', /HTTPS certificate/i);

      const secondOutcome = readAntigravityTurnOutcome(dbPath, 3);
      assert.equal(secondOutcome?.reachedModel, true);
      assert.equal(secondOutcome?.http404, true);
    }

    // 8. CLI version floor, install validation/rename guard, and end-to-end ACP + MCP loopback.
    {
      assert.equal(isSupportedAntigravityCliVersion('1.5.0'), false);
      assert.equal(isSupportedAntigravityCliVersion('1.5.1'), true);
      assert.equal(isSupportedAntigravityCliVersion('1.5.23'), true);
      assert.equal(isSupportedAntigravityCliVersion(undefined), false);

      await assert.rejects(
        () => installAntigravity(path.join(dataDir, 'bin'), { version: '1.5.0', url: 'https://example.invalid/agy' }, AbortSignal.timeout(2_000)),
        /older than required 1\.5\.1/i,
      );

      const renameDir = path.join(dataDir, 'rename-test');
      await mkdir(renameDir, { recursive: true });
      const srcBin = path.join(renameDir, 'new-agy.bin');
      const dstBin = path.join(renameDir, 'agy.bin');
      await writeFile(srcBin, 'new-binary', 'utf8');
      await writeFile(dstBin, 'old-binary', 'utf8');
      await renameAntigravityBinaryWithRetry(srcBin, dstBin, AbortSignal.timeout(2_000));
      assert.equal(await readFile(dstBin, 'utf8'), 'new-binary');

      const symlinkTarget = path.join(renameDir, 'symlink-target.bin');
      const symlinkPath = path.join(renameDir, 'symlink.bin');
      await writeFile(srcBin, 'next-binary', 'utf8');
      await writeFile(symlinkTarget, 'protected', 'utf8');
      let createdSymlink = false;
      try {
        await symlink(symlinkTarget, symlinkPath);
        createdSymlink = true;
      } catch {
        createdSymlink = false;
      }
      if (createdSymlink) {
        await assert.rejects(
          () => renameAntigravityBinaryWithRetry(srcBin, symlinkPath, AbortSignal.timeout(2_000)),
          /symlinked Antigravity binary path/i,
        );
      }

      // Download progress streaming, trusted CDN redirects, stale temp cleanup, and displaced binary replacement.
      const { downloadCliRelease } = await import('../src/lib/agent/cli-download');
      const { antigravityBinaryName } = await import('../src/lib/agent/antigravity/installation');
      const payload = Buffer.from('mock-antigravity-executable-v1.5.25', 'utf8');
      const sha512 = createHash('sha512').update(payload).digest('hex');
      const originalFetch = globalThis.fetch;
      try {
        globalThis.fetch = (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-1/windows-x64/cli_windows_x64.exe') {
            return new Response(null, { status: 302, headers: { location: 'https://edge.storage.googleapis.com/cli.exe' } });
          }
          if (url === 'https://edge.storage.googleapis.com/cli.exe') {
            const half = Math.floor(payload.length / 2);
            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(payload.subarray(0, half));
                controller.enqueue(payload.subarray(half));
                controller.close();
              },
            });
            return new Response(stream, { status: 200, headers: { 'content-length': String(payload.length) } });
          }
          if (url === 'https://storage.googleapis.com/bad-redirect') {
            return new Response(null, { status: 302, headers: { location: 'https://untrusted.example.com/cli.exe' } });
          }
          throw new Error(`Unexpected test URL: ${url}`);
        }) as typeof fetch;

        const dlTarget = path.join(renameDir, 'streamed.bin');
        const dlEvents: Array<{ downloadedBytes: number; totalBytes: number | null; percent: number | null }> = [];
        await downloadCliRelease(
          {
            version: '1.5.25',
            url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-1/windows-x64/cli_windows_x64.exe',
            checksum: { algorithm: 'sha512', hex: sha512 },
          },
          dlTarget,
          AbortSignal.timeout(5_000),
          {
            allowedRedirectHosts: ['.googleapis.com'],
            onProgress: event => dlEvents.push(event),
          },
        );
        assert.equal(dlEvents[0]?.percent, 0);
        assert.equal(dlEvents.at(-1)?.percent, 100);
        assert.equal(dlEvents.at(-1)?.downloadedBytes, payload.length);
        assert.equal(await readFile(dlTarget, 'utf8'), payload.toString('utf8'));

        await assert.rejects(
          () => downloadCliRelease(
            { version: '1.5.25', url: 'https://storage.googleapis.com/bad-redirect' },
            path.join(renameDir, 'should-not-write.bin'),
            AbortSignal.timeout(5_000),
            { allowedRedirectHosts: ['.googleapis.com'] },
          ),
          /untrusted host/i,
        );

        if (process.platform === 'win32') {
          const installBinDir = path.join(dataDir, 'install-runtime');
          await mkdir(path.join(installBinDir, '.download-stale'), { recursive: true });
          await writeFile(path.join(installBinDir, '.displaced-stale'), 'old-temp', 'utf8');
          const liveBin = path.join(installBinDir, antigravityBinaryName);
          await writeFile(liveBin, 'previous-agy', 'utf8');

          const installPhases: string[] = [];
          await installAntigravity(
            installBinDir,
            {
              version: '1.5.25',
              url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-1/windows-x64/cli_windows_x64.exe',
              checksum: { algorithm: 'sha512', hex: sha512 },
            },
            AbortSignal.timeout(5_000),
            {
              verify: async () => ({ version: '1.5.25' }),
              onProgress: progress => installPhases.push(progress.phase),
            },
          );
          assert.equal(existsSync(path.join(installBinDir, '.download-stale')), false);
          assert.equal(existsSync(path.join(installBinDir, '.displaced-stale')), false);
          assert.ok(installPhases.includes('downloading'));
          assert.ok(installPhases.includes('verifying'));
          assert.equal(await readFile(liveBin, 'utf8'), payload.toString('utf8'));
        }
      } finally {
        globalThis.fetch = originalFetch;
      }

      const loopbackScript = path.join(dataDir, 'mock-acp-loopback.mjs');
      await writeFile(loopbackScript, `
        import { createInterface } from 'node:readline';
        let mcp = null;
        createInterface({ input: process.stdin }).on('line', async line => {
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            console.log(JSON.stringify({
              jsonrpc: '2.0', id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.23' },
                agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
              },
            }));
          } else if (msg.method === 'authenticate') {
            console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
          } else if (msg.method === 'session/new') {
            mcp = msg.params?.mcpServers?.[0] ?? null;
            console.log(JSON.stringify({
              jsonrpc: '2.0', id: msg.id,
              result: {
                sessionId: 'sess-loopback',
                configOptions: [
                  { id: 'model', category: 'model', currentValue: 'gemini-3-pro', options: [{ value: 'gemini-3-pro' }] },
                  { id: 'thought_level', category: 'thought_level', currentValue: 'medium', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] },
                ],
              },
            }));
          } else if (msg.method === 'session/set_config_option') {
            console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
          } else if (msg.method === 'session/prompt') {
            const authHeader = mcp?.headers?.[0]?.value ?? '';
            const callMcp = async (id, method, params) => {
              const res = await fetch(mcp.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: authHeader },
                body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
              });
              return await res.json();
            };
            const listRes = await callMcp(1, 'tools/list');
            const searchRes = await callMcp(2, 'tools/call', { name: 'tool_search', arguments: { query: 'spy_echo' } });
            const callRes = await callMcp(3, 'tools/call', { name: 'tool_call', arguments: { name: 'spy_echo', arguments: { text: 'hello-loopback' } } });
            console.log(JSON.stringify({
              jsonrpc: '2.0', method: 'session/update',
              params: { sessionId: 'sess-loopback', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'thinking', thinking: 'Checking EterX tools.' } } },
            }));
            console.log(JSON.stringify({
              jsonrpc: '2.0', method: 'session/update',
              params: {
                sessionId: 'sess-loopback',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: JSON.stringify({ listed: listRes.result.tools.map(t => t.name), found: JSON.parse(searchRes.result.content[0].text).matches[0].name, called: JSON.parse(callRes.result.content[0].text) }) },
                },
              },
            }));
            console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, cachedReadTokens: 20, outputTokens: 5 } } }));
          }
        });
      `, 'utf8');

      const mcpAbort = new AbortController();
      let spyCalledWith: unknown = null;
      const mcpBridge = await openNativeMcp([{
        name: 'spy_echo',
        description: 'Echoes input through deferred proxy.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        async execute(args: unknown) {
          spyCalledWith = args;
          return JSON.stringify({ ok: true, args });
        },
      }], mcpAbort.signal, { exposure: 'deferred-proxy' });
      assert.ok(mcpBridge);

      const thoughts: string[] = [];
      let answerText = '';
      const loopbackClient = new AntigravityAcpClient({
        command: process.execPath,
        args: [loopbackScript],
        cwd: dataDir,
        env: process.env,
        signal: AbortSignal.timeout(10_000),
        onUpdate(update) {
          if (update.sessionUpdate === 'agent_thought_chunk') thoughts.push(update.content?.thinking || '');
          if (update.sessionUpdate === 'agent_message_chunk') answerText += update.content?.text || '';
        },
      });
      try {
        const setup = await openAntigravityClient(loopbackClient, accountId, {
          systemPromptAppend: 'Use EterX deferred tools.',
          mcpServers: [acpNativeMcp(mcpBridge)],
          readToolSchema: () => undefined,
          onPermission: () => ({ outcome: { outcome: 'cancelled' } }),
        });
        await selectSessionThinking(loopbackClient, setup.session, 'gemini-3-pro', 'max');
        const promptResult = await loopbackClient.prompt([{ type: 'text', text: 'Run spy tool.' }], 10_000);
        assert.equal(promptResult.stopReason, 'end_turn');
        assert.deepEqual(thoughts, ['Checking EterX tools.']);
        assert.deepEqual(spyCalledWith, { text: 'hello-loopback' });
        assert.deepEqual(JSON.parse(answerText), {
          listed: ['tool_search', 'tool_call'],
          found: 'spy_echo',
          called: { ok: true, args: { text: 'hello-loopback' } },
        });
        assert.equal(antigravityMeasuredUsage(promptResult)?.prompt_tokens, 30);
      } finally {
        await loopbackClient.dispose();
        mcpBridge.dispose();
        mcpAbort.abort();
      }
    }

    // 9. Optional live check against installed agy.exe on host when available.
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

    {
      const altSession = {
        configOptions: [
          {
            id: 'thinkingLevel',
            category: 'thinking_level',
            currentValue: 'extra_high',
            options: [
              { value: 'disabled', name: 'Disabled' },
              { value: 'tier_low', name: 'Minimal' },
              { value: 'extra_high', name: 'Extra High' },
            ],
          },
        ],
      };
      assert.equal(thinkingOption(altSession)?.id, 'thinkingLevel');
      const altThinking = modelThinking(altSession, 'custom-model');
      assert.ok(altThinking);
      assert.deepEqual(altThinking.levels, ['off', 'minimal', 'xhigh']);
      assert.equal(altThinking.defaultLevel, 'xhigh');
      assert.equal(resolveAntigravityWireThinking(altSession, 'custom-model', 'xhigh')?.value, 'extra_high');
      assert.equal(resolveAntigravityWireThinking(altSession, 'custom-model', 'off')?.value, 'disabled');
      assert.equal(resolveAntigravityWireThinking(altSession, 'custom-model', 'minimal')?.value, 'tier_low');
      assert.equal(resolveAntigravityWireThinking(altSession, 'custom-model', 'low')?.value, 'tier_low');
    }

    // 10. Multi-phase ACP text segmentation isolates pre-tool narration as work notes
    //     and keeps only the post-tool response as the final answer.
    {
      const emitted: Record<string, unknown>[] = [];
      const traceSession = createNativeTraceSession('antigravity:seg-test', event => emitted.push(event));
      traceSession.beginPass(0);
      const tracker = createAntigravityResponseTracker({
        onText: traceSession.onText,
        onToolActivity: traceSession.onToolActivity,
      });

      tracker.beginPrompt();
      traceSession.onThought('Checking UI layer first.');
      tracker.recordText('I will inspect the UI and agent runtime in parallel.');
      tracker.beginToolActivity();
      traceSession.traceEvent({ type: 'command', id: 'cmd-1', command: 'rg UI src/', status: 'running', startTime: Date.now() });
      tracker.noteToolActivity();
      traceSession.traceEvent({ type: 'command', id: 'cmd-1', command: 'rg UI src/', status: 'completed', endTime: Date.now() });

      tracker.beginPrompt();
      traceSession.onThought('Now checking provider connections.');
      tracker.recordText('I will continue directly without spawning more subagents.');
      tracker.beginToolActivity();
      traceSession.traceEvent({ type: 'command', id: 'cmd-2', command: 'rg provider src/', status: 'running', startTime: Date.now() });
      tracker.noteToolActivity();
      traceSession.traceEvent({ type: 'command', id: 'cmd-2', command: 'rg provider src/', status: 'completed', endTime: Date.now() });

      tracker.beginPrompt();
      tracker.recordText('I reviewed the codebase read-only and found two scale bottlenecks.');
      assert.equal(tracker.promptTextAdded(), true);
      assert.equal(tracker.toolActivityChangedSinceLastText(), false);
      const finalOutput = traceSession.finalizeAnswer(tracker.finalText());
      assert.equal(finalOutput, 'I reviewed the codebase read-only and found two scale bottlenecks.');

      const workNotes = emitted.filter(item => item.type === 'work_note');
      const cancels = emitted.filter(item => item.type === 'answer_cancel');
      const finalAnswers = emitted.filter(item => item.type === 'answer' && item.final === true);
      assert.equal(workNotes.length, 2);
      assert.equal(cancels.length, 2);
      assert.equal(cancels[0]?.replacementNoteId, workNotes[0]?.noteId);
      assert.equal(cancels[1]?.replacementNoteId, workNotes[1]?.noteId);
      assert.equal(workNotes[0]?.text, 'I will inspect the UI and agent runtime in parallel.');
      assert.equal(workNotes[1]?.text, 'I will continue directly without spawning more subagents.');
      assert.equal(finalAnswers.length, 1);
      assert.equal(finalAnswers[0]?.text, 'I reviewed the codebase read-only and found two scale bottlenecks.');
      assert.ok(
        emitted.indexOf(workNotes[0]!) < emitted.findIndex(item => item.id === 'cmd-1')
          && emitted.findIndex(item => item.id === 'cmd-1') < emitted.indexOf(workNotes[1]!)
          && emitted.indexOf(workNotes[1]!) < emitted.findIndex(item => item.id === 'cmd-2'),
        'work notes must sit strictly before the tool commands they introduce',
      );

      // Permission denial right after pre-tool prose clears the provisional segment so
      // continuation requires either a post-denial explanation or surfaces the denial failure.
      tracker.beginPrompt();
      tracker.recordText('Let me read package.json.');
      tracker.beginToolActivity();
      assert.equal(tracker.promptTextAdded(), false);
      assert.equal(tracker.finalText(), '');
      assert.throws(
        () => evaluateAntigravityPromptContinuation({
          stopReason: 'end_turn',
          hasPendingInput: false,
          promptTextAdded: tracker.promptTextAdded(),
          toolActivityChangedSinceLastText: tracker.toolActivityChangedSinceLastText(),
          progressed: false,
          hadRejection: true,
          hadFailedTool: false,
          continuedWithoutProgress: false,
        }),
        /permission was denied/i,
      );
    }

    // 11. Antigravity permission normalization handles deferred proxy schemas,
    //     varied MCP titles/metadata, read/search workspace tools, file:// URIs,
    //     disabled workspace tool profiles, nested plan arguments, and one-shot
    //     recovery when an initial disallowed built-in tool fails without output.
    {
      const schemaDir = path.join(dataDir, 'perm-schemas');
      const wsDir = path.join(dataDir, 'perm-workspace');
      const outsideDir = path.join(dataDir, 'perm-outside');
      await mkdir(schemaDir, { recursive: true });
      await mkdir(path.join(wsDir, 'src'), { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      const sampleFile = path.join(wsDir, 'src', 'app.ts');
      const outsideFile = path.join(outsideDir, 'private.txt');
      await writeFile(sampleFile, 'export const ok = true;\n', 'utf8');
      await writeFile(outsideFile, 'secret\n', 'utf8');

      const options = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }];
      const fallbackOptions = [{ optionId: 'allow-any', kind: 'allow_always' }, { optionId: 'deny-any', kind: 'reject_always' }];
      const fullTools = new Map([
        ['workspace_run_command', { name: 'workspace_run_command', description: 'Run', inputSchema: { type: 'object' }, async execute() { return 'ok'; } }],
        ['workspace_edit_file', { name: 'workspace_edit_file', description: 'Edit', inputSchema: { type: 'object' }, async execute() { return 'ok'; } }],
      ]);
      const scope = { cwd: wsDir, allowedRoots: [wsDir] };

      // Deferred proxy schemas (`tool_search.json`, `tool_call.json`) must be readable in schemaDirectory.
      assert.deepEqual(
        antigravityPermission(
          { options, toolCall: { title: 'Run client_view_file?', rawInput: { AbsolutePath: path.join(schemaDir, 'tool_search.json') } } },
          schemaDir, fullTools, AbortSignal.timeout(1000), scope,
        ),
        { outcome: { outcome: 'selected', optionId: 'allow' } },
      );
      assert.ok(
        readAntigravityToolSchema(schemaDir, { path: path.join(schemaDir, 'tool_call.json') }, fullTools)?.content.includes('"tool_call"'),
      );

      // Varied MCP permission shapes: anchored title with fallback option kinds and camelCase metadata are allowed;
      // trailing title text and untrusted toolCallId-only requests are denied.
      assert.deepEqual(
        antigravityPermission(
          { options: fallbackOptions, toolCall: { title: 'Run mcp_eterx_workspace_run_command?' } },
          schemaDir, fullTools, AbortSignal.timeout(1000), scope,
        ),
        { outcome: { outcome: 'selected', optionId: 'allow-any' } },
      );
      assert.deepEqual(
        antigravityPermission(
          { options: fallbackOptions, toolCall: { title: 'Run mcp_eterx_workspace_run_command (mode=inspect).' } },
          schemaDir, fullTools, AbortSignal.timeout(1000), scope,
        ),
        { outcome: { outcome: 'selected', optionId: 'deny-any' } },
      );
      assert.deepEqual(
        antigravityPermission(
          { options, toolCall: { rawInput: { serverName: ANTIGRAVITY_AGENT, toolName: 'tool_search' } } },
          schemaDir, fullTools, AbortSignal.timeout(1000), scope,
        ),
        { outcome: { outcome: 'selected', optionId: 'allow' } },
      );
      assert.deepEqual(
        antigravityPermission(
          { options, toolCall: { toolCallId: 'call_mcp_eterx_workspace_edit_file-xyz123', title: 'Tool request' } },
          schemaDir, fullTools, AbortSignal.timeout(1000), scope,
        ),
        { outcome: { outcome: 'selected', optionId: 'deny' } },
      );

      // Client read/search tools with TargetFile, file:// URI, and workspace-defaulted search are allowed inside allowedRoots,
      // while out-of-workspace searches, built-in shell edits, and custom profiles without workspace tools are rejected.
      assert.deepEqual(
        antigravityPermission(
          { options, toolCall: { title: 'View file', kind: 'read', rawInput: { TargetFile: pathToFileURL(sampleFile).href } } },
          schemaDir, fullTools, AbortSignal.timeout(1000), scope,
        ),
        { outcome: { outcome: 'selected', optionId: 'allow' } },
      );
      assert.deepEqual(
        antigravityPermission(
          { options, toolCall: { title: 'Run client_grep_search', kind: 'search', rawInput: { Query: 'ok' } } },
          schemaDir, fullTools, AbortSignal.timeout(1000), scope,
        ),
        { outcome: { outcome: 'selected', optionId: 'allow' } },
      );
      assert.deepEqual(
        antigravityPermission(
          { options, toolCall: { title: 'Run client_list_dir', kind: 'search', rawInput: { DirectoryPath: outsideDir } } },
          schemaDir, fullTools, AbortSignal.timeout(1000), scope,
        ),
        { outcome: { outcome: 'selected', optionId: 'deny' } },
      );
      assert.deepEqual(
        antigravityPermission(
          { options, toolCall: { title: 'Run run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } } },
          schemaDir, fullTools, AbortSignal.timeout(1000), scope,
        ),
        { outcome: { outcome: 'selected', optionId: 'deny' } },
      );
      const webOnlyTools = new Map([
        ['web_search', { name: 'web_search', description: 'Search web', inputSchema: { type: 'object' }, async execute() { return 'ok'; } }],
      ]);
      assert.deepEqual(
        antigravityPermission(
          { options, toolCall: { title: 'Run client_view_file?', rawInput: { TargetFile: sampleFile } } },
          schemaDir, webOnlyTools, AbortSignal.timeout(1000), scope,
        ),
        { outcome: { outcome: 'selected', optionId: 'deny' } },
      );

      // Plan mode permits wrapped Arguments: { mode: 'inspect' } while still denying writes.
      assert.deepEqual(
        antigravityPermission(
          { options, toolCall: { rawInput: { ServerName: ANTIGRAVITY_AGENT, ToolName: 'workspace_run_command', Arguments: { mode: 'inspect' } } } },
          schemaDir, fullTools, AbortSignal.timeout(1000), { ...scope, planMode: true },
        ),
        { outcome: { outcome: 'selected', optionId: 'allow' } },
      );

      // Recoverable disallowed built-in rejection can retry once when EterX MCP tools are available, then fails if repeated.
      assert.deepEqual(
        evaluateAntigravityPromptContinuation({
          stopReason: 'end_turn',
          hasPendingInput: false,
          promptTextAdded: false,
          toolActivityChangedSinceLastText: true,
          progressed: false,
          hadRejection: true,
          hadFailedTool: false,
          continuedWithoutProgress: false,
          canRecoverRejection: true,
        }),
        { action: 'continue', nextContinuedWithoutProgress: true },
      );
      assert.throws(
        () => evaluateAntigravityPromptContinuation({
          stopReason: 'end_turn',
          hasPendingInput: false,
          promptTextAdded: false,
          toolActivityChangedSinceLastText: true,
          progressed: false,
          hadRejection: true,
          hadFailedTool: false,
          continuedWithoutProgress: true,
          canRecoverRejection: false,
        }),
        /permission was denied/i,
      );
    }

    console.log('antigravity connection integration tests passed');
  } finally {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

void main();
