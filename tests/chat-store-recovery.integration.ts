import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import fs from 'fs-extra';

async function main(): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eterx-chat-recovery-'));
  const dataRoot = path.join(root, 'data');
  const workspaceRoot = path.join(root, 'workspace');
  process.env.ETERX_DATA_DIR = dataRoot;
  process.env.ETERX_WORKSPACE_ROOT = workspaceRoot;

  try {
    const otherInstallation = path.join(root, 'other-installation');
    const legacyChats = [{ id: 'local-legacy', title: 'Old conversation', messages: [] }];
    await fs.outputJson(path.join(otherInstallation, 'data', 'chats', 'chats.json'), { savedAt: 1, chats: legacyChats });
    const workingDirectory = process.cwd();
    try {
      process.chdir(otherInstallation);
      const { loadChatSnapshot } = await import('../src/lib/chat-store');
      assert.deepEqual((await loadChatSnapshot()).chats, [], 'an empty custom profile should ignore another installation');
      await fs.outputJson(path.join(dataRoot, 'chats.json'), legacyChats);
      assert.deepEqual((await loadChatSnapshot()).chats.map(chat => (chat as { id: string }).id), ['local-legacy']);
    } finally {
      process.chdir(workingDirectory);
    }

    await fs.ensureDir(path.join(dataRoot, 'chats'));
  await fs.writeJson(path.join(dataRoot, 'chats', 'chats.json'), {
    version: 1,
    savedAt: 1,
    chats: [],
  });

  // These modules resolve their durable roots at import time, after the test
  // has isolated them from the user's real application data.
  const [{ ContextFabric }, { loadChatById, loadChatHistory, loadChatSnapshot, patchChatSnapshot, saveChatSnapshot }, { stableScopeSegment }] = await Promise.all([
    import('../src/lib/agent/context-fabric'),
    import('../src/lib/chat-store'),
    import('../src/lib/agent/context-scope'),
  ]);

  const firstChatId = 'recovery-terminal-gap';
  const firstRunId = 'run-terminal-gap';
  const exactRequest = `Continue the existing task with the exact marker request_${'x'.repeat(2_200)}.`;
  const exactAnswer = `Recovered exact terminal answer answer_${'y'.repeat(4_500)}.`;
  const firstFabric = new ContextFabric(firstChatId);
  await firstFabric.initialize();
  firstFabric.observeUserRequest(exactRequest, 'continuation', firstRunId);
  firstFabric.recordAssistantResponse(exactAnswer, 'completed', firstRunId);
  await firstFabric.flush();

  const firstStored = await saveChatSnapshot([{
    id: firstChatId,
    title: 'Recovery terminal gap',
    updatedAt: 10,
    traceLogs: [
      {
        id: `user-turn-${firstRunId}`,
        type: 'user_action',
        text: exactRequest,
        runId: firstRunId,
        turnId: firstRunId,
        timestamp: 10,
      },
      {
        id: `run-terminal:${firstRunId}:${firstRunId}:done`,
        type: 'done',
        status: 'completed',
        mainTurnTerminal: true,
        runId: firstRunId,
        turnId: firstRunId,
        timestamp: 20,
      },
    ],
  }], 100);
  const firstSavedChat = (firstStored.chats as any[]).find(chat => chat.id === firstChatId);
  assert.equal(
    firstSavedChat.traceLogs.some((log: any) => log.type === 'answer'),
    false,
    'saving the transcript should not wait for dialogue recovery',
  );
  const firstChat = await loadChatById(firstChatId, true) as any;
  assert.ok(firstChat, 'opening a chat should load its persisted snapshot');
  const recoveredAnswers = firstChat.traceLogs.filter((log: any) => log.type === 'answer');
  assert.equal(recoveredAnswers.length, 1, 'a missing terminal answer should be reconstructed exactly once');
  assert.equal(recoveredAnswers[0].text, exactAnswer);
  assert.equal(recoveredAnswers[0].runId, firstRunId);
  assert.equal(recoveredAnswers[0]._recoveredExactText, true);

  const secondChatId = 'recovery-whole-turn-gap';
  const secondRunId = 'run-whole-turn-gap';
  const secondRequest = 'A continuation request whose whole optimistic snapshot was lost.';
  const secondAnswer = 'The whole turn was restored from the append-only context journal.';
  const secondFabric = new ContextFabric(secondChatId);
  await secondFabric.initialize();
  secondFabric.observeUserRequest(secondRequest, 'continuation', secondRunId);
  secondFabric.recordAssistantResponse(secondAnswer, 'completed', secondRunId);
  await secondFabric.flush();

  const secondStored = await saveChatSnapshot([
    firstChat,
    {
      id: secondChatId,
      title: 'Recovery whole turn gap',
      updatedAt: 30,
      traceLogs: [],
    },
  ], 200);
  const secondSavedChat = (secondStored.chats as any[]).find(chat => chat.id === secondChatId);
  assert.deepEqual(secondSavedChat.traceLogs, [], 'saving a new chat should not run dialogue recovery');
  const secondChat = await loadChatById(secondChatId, true) as any;
  assert.ok(secondChat, 'opening a new chat should load its persisted snapshot');
  assert.deepEqual(
    secondChat.traceLogs.filter((log: any) => ['user_action', 'answer'].includes(log.type)).map((log: any) => log.text),
    [secondRequest, secondAnswer],
    'continuation episodes should rebuild a wholly missing visible turn in order',
  );

  const corruptChatId = 'recovery-corrupt-page';
  const corruptRunId = 'run-corrupt-page';
  const corruptFabric = new ContextFabric(corruptChatId);
  await corruptFabric.initialize();
  corruptFabric.observeUserRequest('Do not accept a bounded preview as exact transcript text.', 'continuation', corruptRunId);
  corruptFabric.recordAssistantResponse(`never-recover-preview-${'z'.repeat(3_000)}`, 'completed', corruptRunId);
  await corruptFabric.flush();
  const responseEpisode = corruptFabric.listEpisodes().find(episode =>
    episode.originId === `assistant-run:${corruptRunId}`,
  );
  assert.ok(responseEpisode);
  await fs.writeFile(
    path.join(workspaceRoot, '.context', 'fabric', stableScopeSegment(corruptChatId), responseEpisode!.pageRef),
    Buffer.from('corrupt context page'),
  );

  const corruptStored = await saveChatSnapshot([
    firstChat,
    secondChat,
    {
      id: corruptChatId,
      title: 'Recovery corrupt page',
      updatedAt: 40,
      traceLogs: [{
        id: `user-turn-${corruptRunId}`,
        type: 'user_action',
        text: 'Do not accept a bounded preview as exact transcript text.',
        runId: corruptRunId,
        turnId: corruptRunId,
        timestamp: 40,
      }, {
        id: `run-terminal:${corruptRunId}:${corruptRunId}:done`,
        type: 'done',
        status: 'completed',
        mainTurnTerminal: true,
        runId: corruptRunId,
        turnId: corruptRunId,
        timestamp: 50,
      }],
    },
  ], 300);
  const corruptChat = await loadChatById(corruptChatId, true) as any;
  assert.ok(corruptChat, 'opening a chat with a corrupt recovery page should preserve the snapshot');
  assert.equal(
    corruptChat.traceLogs.some((log: any) => log.type === 'answer'),
    false,
    'a corrupt exact page must not fall back to its bounded preview',
  );

    const chatDirectory = path.join(dataRoot, 'chats');
    const primary = path.join(chatDirectory, 'chats.json');
    const backup = path.join(chatDirectory, 'chats.backup.json');
    const originalBackup = await fs.readFile(backup, 'utf8');
    const failedCopy = mock.method(fs, 'copyFile', async (_source: string, target: string) => {
      await fs.writeFile(target, 'Incomplete backup');
      throw Object.assign(new Error('Simulated backup write failure'), { code: 'EIO' });
    });
    const backupWarning = mock.method(console, 'warn', () => {});
    try {
      const saved = await saveChatSnapshot(corruptStored.chats, 400);
      assert.equal(saved.applied, true);
      assert.equal(failedCopy.mock.callCount(), 1);
      assert.equal(backupWarning.mock.callCount(), 1);
      assert.equal(await fs.readFile(backup, 'utf8'), originalBackup);
      assert.equal((await fs.readJson(primary)).savedAt, 400);
      assert.equal((await fs.readdir(chatDirectory)).some(file => file.endsWith('.tmp')), false);
    } finally {
      failedCopy.mock.restore();
      backupWarning.mock.restore();
    }

    await fs.writeJson(primary, { version: 1, savedAt: 0, chats: [] });
    const recovered = await loadChatSnapshot();
    assert.equal(recovered.savedAt, JSON.parse(originalBackup).savedAt);
    assert.ok(await loadChatById(firstChatId), 'the existing backup outranks an unsaved empty marker');
    await saveChatSnapshot(recovered.chats, 500);
    assert.equal((await fs.readJson(primary)).savedAt, 500);
    assert.equal(await fs.readFile(backup, 'utf8'), originalBackup);

    const longChat = {
      id: 'large-snapshot', title: 'Large snapshot',
      traceLogs: [{ id: 'large-answer', type: 'answer', text: 'Café 🛠 "quoted"\n'.repeat(20_000) }],
    };
    const { applied, ...expectedSnapshot } = await saveChatSnapshot([
      longChat, { id: 'after-large-snapshot', traceLogs: [] },
    ], 600, 'large-snapshot-save');
    assert.ok(applied);
    const largeSnapshot = await fs.readFile(primary, 'utf8');
    assert.deepEqual(JSON.parse(largeSnapshot), JSON.parse(JSON.stringify(expectedSnapshot)));

    await assert.rejects(saveChatSnapshot([
      longChat, { id: 'invalid-snapshot-chat', traceLogs: [], value: BigInt(1) },
    ], 700), TypeError);
    assert.equal(await fs.readFile(primary, 'utf8'), largeSnapshot, 'a partially written snapshot must stay temporary');
    assert.equal((await fs.readdir(chatDirectory)).some(file => file.endsWith('.tmp')), false);

    const { update: summaryUpdate } = await loadChatHistory(undefined, { summary: true });
    const summaryLargeChat = (summaryUpdate.chats as any[]).find(chat => chat.id === 'large-snapshot');
    assert.equal(summaryLargeChat?.summaryOnly, true);
    assert.ok(summaryLargeChat.traceLogs.length > 0, 'non-empty chats must retain a summary trace marker');
    assert.ok(JSON.stringify(summaryLargeChat).length < largeSnapshot.length / 10, 'summary listing should trim large transcript payloads');

    const renamed = await patchChatSnapshot(
      [{ id: 'large-snapshot', title: 'Renamed summary chat', traceLogs: [], summaryOnly: true }],
      ['large-snapshot', 'after-large-snapshot'],
      800,
      [],
      'summary-patch',
      expectedSnapshot.savedAt,
    );
    assert.equal(renamed.applied, true);
    const reloadedFull = await loadChatById('large-snapshot') as any;
    assert.equal(reloadedFull?.title, 'Renamed summary chat');
    assert.equal(reloadedFull?.summaryOnly, undefined, 'persisted snapshot entries must never retain summaryOnly');
    assert.equal(reloadedFull?.traceLogs?.[0]?.text, longChat.traceLogs[0].text, 'summary-only metadata saves must preserve durable transcripts');

    console.log('Chat store checks passed: exact dialogue recovery and safe snapshot backup.');
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('eterx-chat-recovery-'));
    // A debounced context checkpoint can finish during Windows cleanup.
    await fs.rm(root, { recursive: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
