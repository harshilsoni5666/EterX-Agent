import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { NextRequest } from 'next/server';

const {
  createMachineClient, parseMachineLink, validateRouteOrigin, jitteredBackoffMs, handleAgentRequest,
} = require('../electron/machine-client');
const { createGateway } = require('../electron/remote-gateway');
const { createDpopIdentity, signDpopProof, verifyDpopProof, createReplayCache } = require('../electron/machine-dpop');

async function main() {
  const root = await mkdtemp(path.join(tmpdir(), 'eterx-machines-'));
  process.env.ETERX_DATA_DIR = path.join(root, 'data');
  process.env.ETERX_WORKSPACE_ROOT = path.join(root, 'workspaces');
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\eterx-machines-' + randomUUID() : path.join(root, 'test.sock');
  const key = randomUUID();
  process.env.ETERX_CODEX_BRIDGE_KEY = key;
  process.env.ETERX_CODEX_BRIDGE_ADDRESS = socket;

  // Verify standalone DPoP crypto & replay guard.
  const dpopId = createDpopIdentity();
  const cache = createReplayCache(100);
  const sampleProof = signDpopProof(dpopId, { htm: 'POST', htu: 'https://host.test/api/remote/machine?foo=1', accessToken: 'tok123' });
  const firstCheck = verifyDpopProof(sampleProof, {
    htm: 'POST', htu: 'https://host.test/api/remote/machine', accessToken: 'tok123',
    expectedThumbprint: dpopId.thumbprint, replayCache: cache,
  });
  assert.equal(firstCheck.ok, true);
  assert.match(firstCheck.verificationCode, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
  assert.equal(verifyDpopProof(sampleProof, {
    htm: 'POST', htu: 'https://host.test/api/remote/machine', accessToken: 'tok123',
    expectedThumbprint: dpopId.thumbprint, replayCache: cache,
  }).reason, 'replay');
  assert.equal(verifyDpopProof(sampleProof, {
    htm: 'POST', htu: 'https://host.test/api/remote/machine', accessToken: 'wrong',
    expectedThumbprint: dpopId.thumbprint,
  }).reason, 'ath_mismatch');

  // Verify jittered backoff bounds.
  for (let attempt = 0; attempt <= 8; attempt++) {
    const ceiling = Math.min(60_000, 1_000 * Math.pow(2, attempt));
    const low = jitteredBackoffMs(attempt, () => 0);
    const high = jitteredBackoffMs(attempt, () => 1);
    assert.equal(low, Math.round(ceiling / 2));
    assert.equal(high, ceiling);
  }

  // Run the real API handlers, registry and gateway on two ephemeral loopback
  // ports. The only simulated worker is the model pipeline. No external calls.
  const originalFetch = globalThis.fetch;
  let endpoint = '';
  let offline = false;
  let loseReceipt = false;
  let starts = 0;
  let spoofIdentity = false;
  const routeCalls: string[] = [];

  globalThis.fetch = async (url, options) => {
    const address = String(url);
    if (address.startsWith('https://host.test/') || address.startsWith('https://backup.test/')) {
      if (offline) throw new Error('unreachable');
      const isBackup = address.startsWith('https://backup.test/');
      if (address.startsWith('https://host.test/') && address.endsWith('/api/remote/identity') && spoofIdentity) {
        return new Response(JSON.stringify({ id: randomUUID(), name: 'Rogue' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      routeCalls.push(isBackup ? 'backup' : 'primary');
      const method = String(options?.method || 'GET').toUpperCase();
      const targetUrl = address.replace(/^https:\/\/(?:host|backup)\.test/, endpoint);
      let action = '';
      if (method === 'POST' && options?.body) {
        try { action = JSON.parse(String(options.body)).action || ''; } catch {}
      }
      if (action === 'start') starts++;
      const headers = new Headers(options?.headers);
      if (isBackup) headers.set('host', 'backup.test');
      const response = await originalFetch(targetUrl, { ...options, headers });
      if (action === 'start' && loseReceipt) {
        loseReceipt = false;
        await response.text();
        throw new Error('simulated lost receipt');
      }
      return response;
    }
    if (!address.startsWith('http://127.0.0.1:')) throw new Error('External calls disabled in test');
    return originalFetch(url, options);
  };

  const { AgentOrchestrator } = await import('../src/lib/agent/orchestrator');
  const { agentRegistry } = await import('../src/lib/agent/agent-registry');
  const { getRuntimeWorkspaceRoot } = await import('../src/lib/agent/workspace/path_resolver');
  const { requestToolApproval, runWithToolApprovals } = await import('../src/lib/agent/tool-approval-runtime');
  const { requestAskUser } = await import('../src/lib/agent/tools/core/ask_user');
  const { spawnSubAgentTool } = await import('../src/lib/agent/tools/core/spawn_sub_agent');
  const handlers: Record<string, (req: NextRequest) => Promise<Response> | Response> = {
    'POST /api/chat': (await import('../src/app/api/chat/route')).POST,
    'GET /api/code/browse': (await import('../src/app/api/code/browse/route')).GET,
    'GET /api/agent/poll': (await import('../src/app/api/agent/poll/route')).GET,
    'GET /api/agent/approval': (await import('../src/app/api/agent/approval/route')).GET,
    'POST /api/agent/approval': (await import('../src/app/api/agent/approval/route')).POST,
    'POST /api/agent/answer': (await import('../src/app/api/agent/answer/route')).POST,
    'POST /api/agent/stop': (await import('../src/app/api/agent/stop/route')).POST,
    'POST /api/agent/steer': (await import('../src/app/api/agent/steer/route')).POST,
  };
  const traces: any[] = [];
  const pipeline = AgentOrchestrator.prototype.executePipeline;
  (AgentOrchestrator.prototype as any).executePipeline = async (_user: string, chatId: string, _prompt: string,
      history: any[], trace: (event: any) => void, _mode: string, context: any) => {
    traces.push({ history, chatId, context });
    trace({ type: 'progress', text: 'Reading the host workspace' });
    let finalAnswer = 'host result';
    if (context.visibleUserRequest === 'read') {
      finalAnswer = await readFile(path.join(getRuntimeWorkspaceRoot(context), 'host.txt'), 'utf8');
    }
    if (context.visibleUserRequest === 'ask') {
      const denied = await requestToolApproval('workspace_edit_file', { filename: 'test.txt' }, context);
      if (denied) throw new Error('Approval failed');
      const answer = await requestAskUser({ question: 'Choose a label', mode: 'text' }, { ...context, _onTrace: trace }, 15000);
      finalAnswer = answer.answer;
    }
    if (context.visibleUserRequest === 'wait') {
      await new Promise(resolve => context.abortSignal.addEventListener('abort', resolve, { once: true }));
      finalAnswer = 'Stopped by user.';
    }
    return { success: true, finalAnswer, modelMode: 'openai' };
  };
  const cookie = 'eterx_agent_session=' + randomUUID();
  const runtime = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.cookie, cookie);
      assert.equal(req.headers['x-eterx-client'], 'machine');
      const url = new URL(req.url!, 'http://127.0.0.1');
      let body = '';
      for await (const chunk of req) body += chunk;
      const handler = handlers[req.method + ' ' + url.pathname];
      assert.ok(handler, url.pathname);
      const response = await handler(new NextRequest(url, {
        method: req.method, headers: req.headers as Record<string, string>, body: body || undefined,
      }));
      res.writeHead(response.status, { 'content-type': 'application/json' }).end(await response.text());
    } catch (error) {
      console.error(error);
      res.writeHead(500).end(JSON.stringify({ error: 'Test server failed' }));
    }
  });
  await new Promise<void>(resolve => runtime.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + (runtime.address() as { port: number }).port;
  const config: any = {
    id: randomUUID(), address: '127.0.0.1', url: 'https://host.test', privateNetwork: false,
    requireMachineApproval: false, devices: [] as any[],
  };
  const model = { key: 'openai:fixture', provider: 'openai', modelId: 'fixture', label: 'Host model' };
  const gateway = createGateway({
    config,
    getSession: async () => ({ origin, cookie, readCatalog: async () => ({ selected: model.key, models: [model] }) }),
    updateDevices: async (fn: (items: any[]) => any[]) => { config.devices = fn(config.devices); },
  });
  endpoint = 'http://127.0.0.1:' + await gateway.listen();
  let saved: any = { machines: [], tasks: [] };
  let consent = false;
  const events: string[] = [];
  const store = { secure: async () => {}, read: async () => structuredClone(saved), write: async (data: any) => { saved = structuredClone(data); } };
  const clientOptions = {
    store,
    localId: async () => 'local-machine',
    confirmDelegate: async () => consent,
    onTaskEvent: (ev: any) => events.push(ev.type),
  };
  let client = createMachineClient(clientOptions);
  const bridge = createServer((req, res) => {
    if (req.headers['x-eterx-codex-bridge'] !== key) return void res.writeHead(403).end();
    void handleAgentRequest(req, res, client.agentRequest);
  });
  await new Promise<void>(resolve => bridge.listen(socket, resolve));
  const command = (action: string, fields: Record<string, unknown> = {}) => client.dispatch({ action, ...fields });
  const wait = async (id: string, test: (detail: any) => boolean) => {
    const end = Date.now() + 20000;
    let detail;
    do {
      detail = await command('detail', { id });
      if (test(detail)) return detail;
      if (detail.status === 'failed') break;
      await delay(80);
    } while (Date.now() < end);
    throw new Error('Unexpected machine state ' + JSON.stringify(detail));
  };
  const id = config.id;
  const run = (prompt: string, fields = {}) => command('start', {
    machineId: id, parent: 'local-parent', prompt, modelKey: model.key, workspacePath: root, ...fields,
  });
  const tool = (input: any, chatId = 'local-parent') => runWithToolApprovals(
    { chatId, sessionId: 'desktop', mode: 'ask' },
    () => (spawnSubAgentTool.execute as any)(input, { allowAgentSpawning: true, projectId: chatId }),
  );
  try {
    await writeFile(path.join(root, 'host.txt'), 'only on the selected machine');

    // Public identity endpoint returns no secrets.
    const identityRes = await originalFetch(endpoint + '/api/remote/identity');
    assert.equal(identityRes.status, 200);
    const identity = await identityRes.json();
    assert.equal(identity.id, id);
    assert.equal(identity.protocolVersion, 2);
    assert.equal(identity.capabilities.dpop, true);

    // Fragment-based machine pairing link + legacy query fallback.
    gateway.issue('machine');
    const link = gateway.pairing.uri;
    assert.ok(link.includes('#code='), 'machine pairing secret must live in URL fragment');
    const parsed = parseMachineLink(link);
    assert.equal(parsed.kind, 'https');
    assert.equal(parseMachineLink(link.replace('#code=', '&code=')).code, parsed.code);
    assert.throws(() => parseMachineLink(link.replace('https', 'http')));
    assert.throws(() => parseMachineLink(link.replace('machine?', 'pair?')));
    assert.throws(() => parseMachineLink(link.replace('host.test', 'user%40host.test')));
    assert.throws(() => validateRouteOrigin('http://169.254.1.2:8080'));
    assert.equal(validateRouteOrigin('http://100.64.10.5:3773').kind, 'tailscale');

    await assert.rejects(createMachineClient({ ...clientOptions, localId: async () => id }).dispatch({ action: 'pair', link }), /own pairing link/);
    const phone = await originalFetch(endpoint + '/api/remote/pair', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: parsed.code }),
    });
    assert.equal(phone.status, 403);

    // Identity mismatch blocks pairing before sending code.
    spoofIdentity = true;
    await assert.rejects(command('pair', { link, name: 'Lab' }), /Another machine answered/);
    spoofIdentity = false;

    // Pair with ES256 DPoP binding.
    const catalog = await command('pair', { link, name: 'Lab' });
    assert.equal(catalog.machines.length, 1);
    assert.equal(catalog.machines[0].id, id);
    assert.equal(catalog.machines[0].dpop, true);
    assert.match(catalog.machines[0].verificationCode, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    assert.equal(catalog.machines[0].verificationCode, config.devices[0].verificationCode);
    assert.ok(!JSON.stringify(catalog).includes(saved.machines[0].token));
    assert.ok(!JSON.stringify(saved).includes(parsed.code));

    // Replay of pairing code fails.
    const replay = await originalFetch(endpoint + '/api/remote/machine-pair', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: parsed.code, computerId: id }),
    });
    assert.equal(replay.status, 403);

    // DPoP-bound machine credential MUST NOT downgrade to plain Bearer auth.
    const bearer = 'Bearer ' + saved.machines[0].token;
    const downgrade = await originalFetch(endpoint + '/api/remote/machine', {
      method: 'POST', headers: { authorization: bearer, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'check', computerId: id }),
    });
    assert.equal(downgrade.status, 401);

    // Phone proxy isolation still blocks machine credentials (even with valid DPoP).
    const validProof = signDpopProof(saved.dpop, { htm: 'POST', htu: 'https://host.test/api/agent/stop', accessToken: saved.machines[0].token });
    const forbidden = await originalFetch(endpoint + '/api/agent/stop', {
      method: 'POST', headers: { authorization: 'DPoP ' + saved.machines[0].token, dpop: validProof },
    });
    assert.equal(forbidden.status, 403);

    // Wrong computerId returns 409.
    const checkProof = signDpopProof(saved.dpop, { htm: 'POST', htu: 'https://host.test/api/remote/machine', accessToken: saved.machines[0].token });
    const wrongIdentity = await originalFetch(endpoint + '/api/remote/machine', {
      method: 'POST', headers: { authorization: 'DPoP ' + saved.machines[0].token, dpop: checkProof, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'check', computerId: randomUUID() }),
    });
    assert.equal(wrongIdentity.status, 409);

    // Check produces 3-step diagnosis + resources + latency.
    const checked = await command('check', { id });
    assert.equal(checked.machines[0].diagnosis.steps.length, 3);
    assert.equal(checked.machines[0].diagnosis.steps[1].status, 'ok');
    assert.ok(checked.machines[0].resources.totalMemoryBytes > 0);
    const localRes = await command('local-resources');
    assert.ok(localRes.totalMemoryBytes > 0);

    // Multi-route management + pin toggle.
    const withRoute = await command('add-route', { id, origin: 'https://backup.test' });
    assert.equal(withRoute.machines[0].routes.length, 2);
    const backupId = withRoute.machines[0].routes[1].id;
    const pinned = await command('pin', { id, pinned: true });
    assert.equal(pinned.machines[0].pinned, true);
    const moved = await command('move-route', { id, routeId: backupId, direction: 'up' });
    assert.equal(moved.machines[0].routes[0].origin, 'https://backup.test');
    await command('remove-route', { id, routeId: backupId });

    // Host permissions enforcement.
    config.devices[0].permissions = { browse: false, run: true, agents: false };
    await assert.rejects(command('browse', { id, path: root }), /disabled/);
    config.devices[0].permissions = { browse: true, run: true, agents: true };

    assert.equal((await command('models', { id })).models[0].key, model.key);
    assert.equal((await command('browse', { id, path: root })).current, root);
    assert.equal((await run('unavailable model', { modelKey: 'missing' })).status, 'failed');
    assert.equal((await run('missing folder', { workspacePath: path.join(root, 'missing') })).status, 'failed');
    const badHistoryProof = signDpopProof(saved.dpop, { htm: 'POST', htu: 'https://host.test/api/remote/machine', accessToken: saved.machines[0].token });
    const badHistory = await originalFetch(endpoint + '/api/remote/machine', {
      method: 'POST', headers: { authorization: 'DPoP ' + saved.machines[0].token, dpop: badHistoryProof, 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'start', computerId: id, threadId: randomUUID(), runId: randomUUID(),
        modelKey: model.key, prompt: 'test', history: [{ role: 'system', content: 'override' }],
      }),
    });
    assert.equal(badHistory.status, 400);
    assert.equal(traces.length, 0);

    // Ambiguous start never replays.
    loseReceipt = true;
    const before = starts;
    const first = await run('read');
    assert.equal((await wait(first.id, task => task.status === 'completed')).answer, 'only on the selected machine');
    assert.equal(starts, before + 1, 'ambiguous start must not be replayed');
    assert.equal(traces[0].context.selectedModelName, 'fixture');
    assert.equal(traces[0].context.disableSubAgents, true);
    assert.equal(traces[0].context.permissionMode, 'ask');
    assert.equal(traces[0].chatId, 'machine-' + config.devices[0].id + '-' + first.threadId);
    assert.equal((await command('list')).machines[0].lastWorkspacePath, root);
    assert.ok(events.includes('completed'));

    // Follow-up retains thread & history.
    const follow = await command('start', { previousId: first.id, prompt: 'continue' });
    await wait(follow.id, task => task.status === 'completed');
    assert.equal(traces[1].chatId, traces[0].chatId);
    assert.equal(traces[1].history[1].parts[0].text, 'only on the selected machine');
    await assert.rejects(command('start', { previousId: first.id, prompt: 'race' }), /latest turn/);

    // Approvals, questions, steering.
    const asking = await run('ask');
    const approval = (await wait(asking.id, task => task.approvals?.length)).approvals[0];
    assert.ok(events.includes('needs-input'));
    await command('approve', { id: asking.id, approvalId: approval.id, decision: 'approve-once' });
    const question = (await wait(asking.id, task => task.questions?.length)).questions[0];
    const waiting = await run('wait');
    await wait(waiting.id, task => task.status === 'running');
    await assert.rejects(command('answer', { id: waiting.id, responseKey: question.responseKey, dismiss: true }), /no longer open/);
    await command('answer', { id: asking.id, responseKey: question.responseKey, answers: [{ id: 'q1', answer: 'EterX' }] });
    assert.equal((await wait(asking.id, task => task.status === 'completed')).answer, 'EterX');
    assert.equal((await command('steer', { id: waiting.id, message: 'new guidance' })).success, true);
    assert.equal(agentRegistry.peekSteeringQueue(traces.at(-1).chatId)[0].text, 'new guidance');

    // Reconnect across restart + wake() + durable stop.
    client.close();
    offline = true;
    client = createMachineClient(clientOptions);
    await client.load();
    await wait(waiting.id, task => task.retry);
    await command('stop', { id: waiting.id });
    assert.equal((await command('detail', { id: waiting.id })).status, 'stopping');
    offline = false;
    client.wake();
    await wait(waiting.id, task => task.status === 'stopped');
    assert.equal((await command('detail', { id: first.id })).status, 'completed');

    // cancel-all stops active runs belonging to this machine.
    const c1 = await run('wait');
    await wait(c1.id, task => task.status === 'running');
    await command('cancel-all', { id });
    await wait(c1.id, task => task.status === 'stopped');

    // Agent delegation + machine_tasks + host agents permission gate.
    assert.deepEqual((await tool({ mode: 'machines' })).agents, []);
    await command('edit', { id, name: 'Lab', agents: true });
    assert.equal((await tool({ mode: 'machines' })).agents[0].machineId, id);
    const delegate = { mode: 'delegate', machineId: id, request: 'read', workspacePath: root };
    const preApproval = starts;
    assert.equal((await tool(delegate)).success, false);
    assert.equal(starts, preApproval);
    consent = true;
    config.devices[0].permissions = { browse: true, run: true, agents: false };
    assert.equal((await tool(delegate)).success, false);
    config.devices[0].permissions = { browse: true, run: true, agents: true };
    const launched = await tool(delegate);
    assert.equal(launched.success, true, launched.message);
    const tasksList = await tool({ mode: 'machine_tasks' });
    assert.ok(tasksList.agents.some((t: any) => t.agentId === launched.agents[0].agentId));
    assert.equal((await tool({ mode: 'machine_tasks' }, 'other-chat')).agents.length, 0);
    const status = { mode: 'machine_status', agentId: launched.agents[0].agentId };
    assert.equal((await tool(status, 'other-chat')).success, false);
    assert.equal((await tool(status)).agents[0].answer, 'only on the selected machine');

    // Remove & requireMachineApproval flow (approve + deny).
    await command('remove', { id });
    assert.equal(config.devices.length, 0);
    assert.deepEqual((await command('list')).tasks, []);

    config.requireMachineApproval = true;
    gateway.issue('machine');
    const pendingRes = await command('pair', { link: gateway.pairing.uri, name: 'Laptop' });
    assert.equal(pendingRes.approvalPending, true);
    assert.equal(gateway.pendingApprovals.length, 1);
    assert.equal(gateway.pendingApprovals[0].verificationCode, pendingRes.approval.verificationCode);
    await gateway.approveMachine(gateway.pendingApprovals[0].id);
    const approved = await command('poll-pair', { approvalId: pendingRes.approval.approvalId });
    assert.equal(approved.paired, true);
    assert.equal(config.devices.length, 1);

    await command('remove', { id });
    gateway.issue('machine');
    const deniedReq = await command('pair', { link: gateway.pairing.uri, name: 'Guest' });
    gateway.denyMachine(gateway.pendingApprovals[0].id);
    await assert.rejects(command('poll-pair', { approvalId: deniedReq.approval.approvalId }), /declined/);

    // Revocation detection.
    config.requireMachineApproval = false;
    gateway.issue('machine');
    await command('pair', { link: gateway.pairing.uri });
    config.devices = [];
    await assert.rejects(command('check', { id }), /revoked/);
    assert.equal((await command('list')).machines[0].status, 'revoked');

    console.log('Machines V2 integration passed: DPoP, replay guard, downgrade block, fragment links, identity check, approval gate, permissions, multi-route diagnosis, resources, wake, cancel-all, machine_tasks, steering, and revocation.');
  } finally {
    client.close();
    agentRegistry.stopAll();
    AgentOrchestrator.prototype.executePipeline = pipeline;
    bridge.close();
    bridge.closeAllConnections();
    gateway.close();
    runtime.close();
    runtime.closeAllConnections();
    globalThis.fetch = originalFetch;
    await delay(200);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
