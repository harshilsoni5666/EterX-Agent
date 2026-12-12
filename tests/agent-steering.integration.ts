import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import fs from 'fs-extra';
import { NextRequest } from 'next/server';
import { AgentOrchestrator } from '../src/lib/agent/orchestrator';
import { agentRegistry } from '../src/lib/agent/agent-registry';
import { enqueueProxyTask } from '../src/lib/agent/autonomy/proxy-control-plane';
import { GET as getPoll, POST as postPoll } from '../src/app/api/agent/poll/route';
import { POST as postSteer } from '../src/app/api/agent/steer/route';
import { POST as postStop } from '../src/app/api/agent/stop/route';

type ControlledRun = {
  chatId: string;
  runId: string;
  release: () => void;
  gateKeys: string[];
};

type ControlledRunOptions = {
  history?: any[];
  pinnedContext?: Record<string, any>;
  mediaAttachments?: any[];
};

const originalExecutePipeline = AgentOrchestrator.prototype.executePipeline;
const gates = new Map<string, { entered: Promise<void>; resolveEntered: () => void; release: Promise<void>; resolveRelease: () => void }>();

(AgentOrchestrator.prototype as any).executePipeline = async (_userId: string, projectId: string) => {
  const gate = gates.get(projectId);
  if (!gate) throw new Error(`Missing test gate for ${projectId}`);
  gate.resolveEntered();
  await gate.release;
  return { success: true, finalAnswer: 'controlled test answer', modelMode: 'think' };
};

async function startControlledRun(
  chatId: string,
  runId: string,
  telegramChatId?: string,
  options: ControlledRunOptions = {},
): Promise<ControlledRun> {
  let resolveEntered!: () => void;
  let resolveRelease!: () => void;
  const gate = {
    entered: new Promise<void>(resolve => { resolveEntered = resolve; }),
    resolveEntered,
    release: new Promise<void>(resolve => { resolveRelease = resolve; }),
    resolveRelease,
  };
  const gateKeys = [chatId];
  if (telegramChatId) gateKeys.push(`telegram-${telegramChatId}`);
  gateKeys.forEach(key => gates.set(key, gate));

  const result = agentRegistry.startAgent(
    chatId,
    'controlled steering test',
    options.history || [],
    'think',
    'test-user',
    {
      disableTaskStore: true,
      disableWorkspaceInit: true,
      disableMemoryHydration: true,
      disableLongTermMemory: true,
      persistSession: false,
      exportTranscript: false,
      selectedModelProvider: 'openai',
      selectedModelName: 'test-model',
      ...options.pinnedContext,
      ...(telegramChatId ? { telegram: { chatId: telegramChatId } } : {}),
    },
    options.mediaAttachments || [],
    'Test User',
    undefined,
    undefined,
    runId,
  );
  assert.equal(result.status, 'started');
  await gate.entered;
  return { chatId, runId, release: resolveRelease, gateKeys };
}

async function settle(run: ControlledRun): Promise<void> {
  agentRegistry.stopAgent(run.chatId, 'test cleanup', undefined, run.runId);
  run.release();
  await agentRegistry.waitForStoppedRunToSettle(run.chatId, 2_000);
  run.gateKeys.forEach(key => gates.delete(key));
}

async function testRunOwnershipAndRuntimeAliasIsolation(): Promise<void> {
  const runA = await startControlledRun(`steering-a-${Date.now()}`, `run-a-${Date.now()}`);
  const runB = await startControlledRun(`steering-b-${Date.now()}`, `run-b-${Date.now()}`);
  try {
    assert.equal(
      agentRegistry.addSteeringMessage(runA.chatId, 'wrong run', 'wrong-run-id', undefined, runB.runId),
      false,
      'a steering message for another run must be rejected',
    );
    assert.deepEqual(agentRegistry.peekSteeringQueue(runA.chatId), []);

    assert.equal(
      agentRegistry.addSteeringMessage(runB.chatId, 'right run', 'right-run-id', undefined, runB.runId),
      true,
    );
    assert.deepEqual(agentRegistry.peekSteeringQueue(runB.chatId).map(item => item.text), ['right run']);
  } finally {
    await settle(runA);
    await settle(runB);
  }

  const alias = `telegram-alias-${Date.now()}`;
  const aliasedRun = await startControlledRun(`steering-owner-${Date.now()}`, `run-alias-${Date.now()}`, alias);
  try {
    assert.equal(
      agentRegistry.addSteeringMessage(alias, 'must not cross chats', 'alias-id'),
      false,
      'a runtime alias must not admit steering into a different chat key',
    );
  } finally {
    await settle(aliasedRun);
  }
}

async function testRouteBindsLegacyAdmissionToCurrentRun(): Promise<void> {
  const run = await startControlledRun(`steering-route-${Date.now()}`, `run-route-${Date.now()}`);
  try {
    const staleResponse = await postSteer(new NextRequest('http://localhost/api/agent/steer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: run.chatId, message: 'stale route guidance', runId: 'different-run' }),
    }));
    assert.equal(staleResponse.status, 409);
    assert.deepEqual(agentRegistry.peekSteeringQueue(run.chatId), []);
    const sessionCookie = staleResponse.headers.get('set-cookie')?.split(';', 1)[0] || '';

    // Older clients may omit runId. The route must bind that request to the
    // run it observed, rather than allowing a later successor to receive it.
    const legacyResponse = await postSteer(new NextRequest('http://localhost/api/agent/steer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(sessionCookie ? { cookie: sessionCookie } : {}) },
      body: JSON.stringify({ chatId: run.chatId, message: 'legacy route guidance' }),
    }));
    assert.equal(legacyResponse.status, 200);
    assert.deepEqual(agentRegistry.peekSteeringQueue(run.chatId).map(item => item.text), ['legacy route guidance']);
  } finally {
    await settle(run);
  }
}

async function testDuplicateSteeringIdsAreIdempotent(): Promise<void> {
  const run = await startControlledRun(`steering-duplicate-${Date.now()}`, `run-duplicate-${Date.now()}`);
  try {
    assert.equal(agentRegistry.addSteeringMessage(run.chatId, 'original guidance', 'same-id', undefined, run.runId), true);
    assert.equal(agentRegistry.addSteeringMessage(run.chatId, 'rewritten guidance', 'same-id', undefined, run.runId), true);
    assert.deepEqual(
      agentRegistry.peekSteeringQueue(run.chatId).map(item => item.text),
      ['original guidance'],
      'a retry must not rewrite or duplicate an already-admitted message',
    );

    const queuedBeforeDrain = agentRegistry.getTraces(run.chatId, -1).traces.filter(trace => trace.type === 'steering_queued');
    assert.equal(queuedBeforeDrain.length, 1);
    assert.equal(agentRegistry.drainSteeringQueue(run.chatId).length, 1);
    assert.equal(agentRegistry.addSteeringMessage(run.chatId, 'late duplicate', 'same-id', undefined, run.runId), true);
    assert.deepEqual(agentRegistry.peekSteeringQueue(run.chatId), [], 'an applied ID must remain idempotent');
    const queuedAfterRetry = agentRegistry.getTraces(run.chatId, -1).traces.filter(trace => trace.type === 'steering_queued');
    assert.equal(queuedAfterRetry.length, 1);
  } finally {
    await settle(run);
  }
}

async function testQueuePromotionAndStopRace(): Promise<void> {
  const run = await startControlledRun(`steering-queue-${Date.now()}`, `run-queue-${Date.now()}`);
  const { chatId, runId } = run;
  try {
    agentRegistry.queueUserFollowUp(chatId, 'first', [], 'z-first', 100);
    agentRegistry.queueUserFollowUp(chatId, 'second', [], 'a-second', 100);
    assert.deepEqual(agentRegistry.getQueuedFollowUps(chatId).map(item => item.id), ['z-first', 'a-second']);
    assert.equal(agentRegistry.hasPendingHumanSteering(chatId), false);
    assert.equal(agentRegistry.steerQueuedFollowUp(chatId, 'a-second'), true);
    assert.equal(agentRegistry.steerQueuedFollowUp(chatId, 'a-second'), true);
    assert.equal(agentRegistry.hasPendingHumanSteering(chatId), true);
    assert.deepEqual(agentRegistry.getQueuedFollowUps(chatId).map(item => item.id), ['z-first']);
    const batch = agentRegistry.readSteeringBatch(chatId);
    assert.deepEqual(batch.map(item => item.id), ['a-second']);
    agentRegistry.addSteeringMessage(chatId, 'later correction', 'third', undefined, runId);
    agentRegistry.acknowledgeSteeringBatch(chatId, batch.map(item => item.id));
    assert.deepEqual(agentRegistry.readSteeringBatch(chatId).map(item => item.id), ['third']);
    assert.equal(agentRegistry.getActiveRunId(chatId), runId);
    const response = await postStop(new NextRequest('http://localhost/api/agent/stop', {
      method: 'POST', body: JSON.stringify({ chatId, runId, pendingFollowUpIds: ['delayed'] }),
    }));
    assert.equal(response.status, 200);
    assert.equal(agentRegistry.hasPendingHumanSteering(chatId), false);
    assert.equal(agentRegistry.queueUserFollowUp(chatId, 'late retry', [], 'delayed').status, 'cancelled');
    assert.deepEqual(agentRegistry.getQueuedFollowUps(chatId), []);
    assert.ok((await response.json()).terminalState.traces.some((trace: any) =>
      trace.type === 'steering_cancelled' && trace.steeringIds.includes('third')));
  } finally {
    await settle(run);
  }
}

async function testStopDropsUndrainedGuidance(): Promise<void> {
  const run = await startControlledRun(`steering-stop-${Date.now()}`, `run-stop-${Date.now()}`);
  try {
    assert.equal(agentRegistry.addSteeringMessage(run.chatId, 'stale after stop', 'stop-id', undefined, run.runId), true);
    assert.equal(agentRegistry.stopAgent(run.chatId, 'test stop', undefined, run.runId), true);
    assert.deepEqual(agentRegistry.peekSteeringQueue(run.chatId), [], 'stop must discard undrained guidance');
    assert.deepEqual(agentRegistry.drainSteeringQueue(run.chatId), [], 'a stopped run must not drain guidance');
    assert.equal(agentRegistry.addSteeringMessage(run.chatId, 'too late', 'late-id', undefined, run.runId), false);
    run.release();
    await agentRegistry.waitForStoppedRunToSettle(run.chatId, 2_000);
    run.gateKeys.forEach(key => gates.delete(key));
  } finally {
    if (gates.has(run.chatId)) await settle(run);
  }
}

async function testArchivedRunReleasesConversationPayloads(): Promise<void> {
  const chatId = `archive-retention-${Date.now()}`;
  const firstRunId = `archive-first-${Date.now()}`;
  const secondRunId = `archive-second-${Date.now()}`;
  const originalHistory = [{ role: 'user', parts: [{ text: 'old history '.repeat(20_000) }] }];
  const originalAttachment = { name: 'large-image.png', data: 'a'.repeat(100_000) };
  const contextCompaction = { enabled: true, threshold: 0.8 };
  const proxyTaskPrompt = 'Review the archived proxy task exactly.';
  const first = await startControlledRun(chatId, firstRunId, undefined, {
    history: originalHistory,
    mediaAttachments: [originalAttachment],
    pinnedContext: {
      contextCompaction,
      selectedModelProvider: 'openai',
      selectedModelName: 'test-model',
      thinkingLevel: 'high',
      autonomy: { origin: 'proxy_manager', proxyTaskId: 'proxy-archive-test', proxyTaskPrompt },
      largeUnusedContext: 'release me '.repeat(10_000),
    },
  });
  const firstExecution = (agentRegistry as any).executions.get(chatId);
  try {
    first.release();
    await firstExecution.promise;
    assert.equal(firstExecution.status, 'completed');

    const successorHistory = [{ role: 'user', parts: [{ text: 'successor history' }] }];
    const successorAttachment = { name: 'successor.txt', data: 'keep this active payload' };
    const second = await startControlledRun(chatId, secondRunId, undefined, {
      history: successorHistory,
      mediaAttachments: [successorAttachment],
    });
    try {
      const archived = (agentRegistry as any).archivedExecutions.get(chatId)
        .find((execution: any) => execution.runId === firstRunId);
      assert.ok(archived, 'the completed predecessor should remain pollable after a successor starts');
      assert.deepEqual(archived.launchSpec.history, []);
      assert.deepEqual(archived.launchSpec.mediaAttachments, []);
      assert.deepEqual(archived.launchSpec.pinnedContext, {
        contextCompaction,
        selectedModelProvider: 'openai',
        selectedModelName: 'test-model',
        thinkingLevel: 'high',
        autonomy: { origin: 'proxy_manager', proxyTaskId: 'proxy-archive-test', proxyTaskPrompt },
      });

      const archivedPoll = agentRegistry.getTraces(chatId, -1, firstRunId);
      assert.equal(archivedPoll.status, 'completed');
      assert.equal(archivedPoll.finalAnswer, 'controlled test answer');
      const recoveredUserAction = archivedPoll.traces.find((trace: any) => trace.type === 'user_action');
      assert.equal(recoveredUserAction?.text, proxyTaskPrompt);
      assert.equal(recoveredUserAction?.selectedModelProvider, 'openai');
      assert.equal(recoveredUserAction?.selectedModelName, 'test-model');

      const active = (agentRegistry as any).executions.get(chatId);
      assert.equal(active.launchSpec.history[0], successorHistory[0]);
      assert.equal(active.launchSpec.mediaAttachments[0], successorAttachment);
    } finally {
      await settle(second);
    }
  } finally {
    if (gates.has(first.chatId)) await settle(first);
  }
}

async function testSlowQueueReadDoesNotHoldOtherLiveChats(): Promise<void> {
  const workspace = await mkdtemp(path.join(tmpdir(), 'eterx-parallel-polls-'));
  const previousWorkspace = process.env.ETERX_WORKSPACE_ROOT;
  process.env.ETERX_WORKSPACE_ROOT = workspace;
  const runs: ControlledRun[] = [];
  const readJson = fs.readJson;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  const slowRead = Promise.withResolvers<void>();
  let restoreRead: (() => void) | undefined;
  try {
    const suffix = Date.now();
    for (let index = 0; index < 3; index++) {
      runs.push(await startControlledRun(`parallel-poll-${index}-${suffix}`, `parallel-run-${index}-${suffix}`));
    }
    const [slow, second, third] = runs;
    enqueueProxyTask(slow.chatId, 'First queued task');
    enqueueProxyTask(slow.chatId, 'Second queued task');
    await fs.writeFile(path.join(workspace, 'autonomy', 'proxy-control', `${slow.chatId}.json`), '{');
    enqueueProxyTask(third.chatId, 'Third chat queued task');

    const mockedRead = mock.method(fs, 'readJson', async (file: string, options?: Parameters<typeof fs.readJson>[1]) => {
      if (path.basename(file) === `${slow.chatId}.json`) await slowRead.promise;
      return readJson(file, options);
    });
    restoreRead = () => mockedRead.mock.restore();
    const response = await postPoll(new NextRequest('http://localhost/api/agent/poll', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify({ requests: runs.map(({ chatId, runId }) => ({ chatId, runId, after: -1 })) }),
      signal: controller.signal,
    }));
    assert.equal(response.status, 200);
    const decoder = new TextDecoder();
    const reader = response.body!.getReader();
    const readRecord = async () => {
      const { value, done } = await reader.read();
      assert.ok(!done && value, 'expected a live poll record before the deadline');
      return JSON.parse(decoder.decode(value));
    };
    const fastRecords = [await readRecord(), await readRecord()].sort((a, b) => a.index - b.index);
    assert.deepEqual(fastRecords.map(({ index, result }) => [index, result.runId, result.pendingProxyTaskCount]), [
      [1, second.runId, 0],
      [2, third.runId, 1],
    ]);

    slowRead.resolve();
    const recovered = await readRecord();
    assert.equal(recovered.index, 0);
    assert.equal(recovered.result.runId, slow.runId);
    assert.equal(recovered.result.pendingProxyTaskCount, 1, 'the live poll should recover the count from the backup');

    const cookie = response.headers.get('set-cookie')?.split(';', 1)[0] || '';
    await settle(third);
    enqueueProxyTask(third.chatId, 'Pending after the stopped run');
    const finalResponse = await getPoll(new NextRequest(
      `http://localhost/api/agent/poll?chatId=${third.chatId}&runId=${third.runId}`,
      { headers: { cookie } },
    ));
    assert.equal(finalResponse.status, 200);
    const final = await finalResponse.json();
    assert.equal(final.status, 'stopped');
    assert.equal(final.pendingProxyTaskCount, 1);
    assert.equal(final.pendingFollowUpCount, 0);
    assert.ok(Number.isFinite(final.queueRevision));
  } finally {
    slowRead.resolve();
    controller.abort();
    clearTimeout(timeout);
    restoreRead?.();
    await Promise.all(runs.filter(run => gates.has(run.chatId)).map(settle));
    if (previousWorkspace === undefined) delete process.env.ETERX_WORKSPACE_ROOT;
    else process.env.ETERX_WORKSPACE_ROOT = previousWorkspace;
    await rm(workspace, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  try {
    await testRunOwnershipAndRuntimeAliasIsolation();
    await testRouteBindsLegacyAdmissionToCurrentRun();
    await testDuplicateSteeringIdsAreIdempotent();
    await testQueuePromotionAndStopRace();
    await testStopDropsUndrainedGuidance();
    await testArchivedRunReleasesConversationPayloads();
    await testSlowQueueReadDoesNotHoldOtherLiveChats();
    console.log('Agent steering integration checks passed.');
  } finally {
    (AgentOrchestrator.prototype as any).executePipeline = originalExecutePipeline;
    gates.clear();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
