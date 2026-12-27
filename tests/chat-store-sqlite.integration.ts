import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';

async function main(): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eterx-chat-sqlite-'));
  const dataRoot = path.join(root, 'data');
  const workspaceRoot = path.join(root, 'workspace');
  process.env.ETERX_DATA_DIR = dataRoot;
  process.env.ETERX_WORKSPACE_ROOT = workspaceRoot;
  process.env.ETERX_CHAT_STORE_BACKEND = 'sqlite';

  try {
    var closeStore: (() => void) | undefined;
    const chatDir = path.join(dataRoot, 'chats');
    await fs.ensureDir(chatDir);
    const jsonPrimary = path.join(chatDir, 'chats.json');
    const sqlitePath = path.join(chatDir, 'chats.sqlite');

    // 1. Test streaming JSON snapshot parser across object/array roots, escapes, unicode, and malformed input.
    const { streamReadSnapshotFile } = await import('../src/lib/chat-store-sqlite');
    const escapedText = 'Line 1 "quoted" \\ slash Café 🛠 {braces} [brackets]\n'.repeat(1200);
    const fixtureChats = [
      {
        id: 'chat-alpha',
        title: 'Alpha "Chat"',
        updatedAt: 100,
        traceLogs: [
          { id: 'u1', type: 'user_action', text: 'Count usage', runId: 'r1', turnId: 'r1', timestamp: 100 },
          { id: 'm1', type: 'model_usage', provider: 'gemini', model: 'gemini-2.5-flash', inputTokens: 120, outputTokens: 45, timestamp: 110 },
          { id: 'a1', type: 'answer', text: escapedText, runId: 'r1', turnId: 'r1', timestamp: 120 },
        ],
      },
      {
        id: 'chat-beta',
        title: 'Beta Chat',
        updatedAt: 200,
        traceLogs: [{ id: 'b1', type: 'command', output: 'x'.repeat(25_000), timestamp: 200 }],
      },
    ];
    await fs.writeJson(jsonPrimary, { version: 1, savedAt: 500, lastMutationId: 'mut-init', chats: fixtureChats });

    const streamedObj = await streamReadSnapshotFile(jsonPrimary);
    assert.equal(streamedObj.savedAt, 500);
    assert.equal(streamedObj.lastMutationId, 'mut-init');
    assert.equal(streamedObj.chats.length, 2);
    assert.equal((streamedObj.chats[0] as any).traceLogs[2].text, escapedText);

    const arrayFile = path.join(root, 'array-snapshot.json');
    await fs.writeJson(arrayFile, fixtureChats);
    const streamedArr = await streamReadSnapshotFile(arrayFile);
    assert.equal(streamedArr.chats.length, 2);

    const badFile = path.join(root, 'bad-snapshot.json');
    await fs.writeFile(badFile, '{"version":1,"chats":[{"id":"cut');
    await assert.rejects(() => streamReadSnapshotFile(badFile), SyntaxError);

    const trailingFile = path.join(root, 'trailing-snapshot.json');
    await fs.writeFile(trailingFile, '{"version":1,"chats":[]} garbage');
    await assert.rejects(() => streamReadSnapshotFile(trailingFile), SyntaxError);

    // 2. Auto-migrate chats.json -> chats.sqlite, keeping original chats.json untouched.
    const originalJsonBytes = await fs.readFile(jsonPrimary, 'utf8');
    const store = await import('../src/lib/chat-store');
    closeStore = store.closeChatStore;
    const { update: summaryInit } = await store.loadChatHistory(undefined, { summary: true });
    assert.equal(await fs.pathExists(sqlitePath), true, 'SQLite chat store must be created on migration');
    assert.equal(await fs.readFile(jsonPrimary, 'utf8'), originalJsonBytes, 'original chats.json must remain untouched as archive');
    assert.equal(summaryInit.savedAt, 500);
    assert.equal(summaryInit.chats.length, 2);
    assert.equal((summaryInit.chats[0] as any).summaryOnly, true);

    // 3. loadChatSummaries preserves model_usage traces for /api/usage while trimming large command outputs.
    const usageSummaries = await store.loadChatSummaries();
    const alphaSummary = (usageSummaries.chats as any[]).find(c => c.id === 'chat-alpha');
    assert.ok(alphaSummary.traceLogs.some((l: any) => l.type === 'model_usage'), 'summary must retain model_usage');
    const betaSummary = (usageSummaries.chats as any[]).find(c => c.id === 'chat-beta');
    assert.ok(JSON.stringify(betaSummary).length < 2_000, 'summary must trim large command outputs');

    // 4. loadChatById reads full transcript for a single chat.
    const alphaFull = await store.loadChatById('chat-alpha') as any;
    assert.equal(alphaFull.traceLogs[2].text, escapedText);
    assert.equal(await store.loadChatById('does-not-exist'), null);

    // 5. patchChatSnapshot preserves full transcript when given summaryOnly: true, respects baseRevision, handles deletion.
    const stalePatch = await store.patchChatSnapshot(
      [{ id: 'chat-alpha', title: 'Stale Rename', traceLogs: [], summaryOnly: true }],
      ['chat-alpha', 'chat-beta'],
      600,
      [],
      'stale-mut',
      999,
    );
    assert.equal(stalePatch.applied, false);

    const renamedPatch = await store.patchChatSnapshot(
      [{ id: 'chat-alpha', title: 'Renamed Alpha', traceLogs: [], summaryOnly: true }],
      ['chat-beta', 'chat-alpha'],
      600,
      [],
      'mut-rename',
      500,
    );
    assert.equal(renamedPatch.applied, true);
    const reloadedAlpha = await store.loadChatById('chat-alpha') as any;
    assert.equal(reloadedAlpha.title, 'Renamed Alpha');
    assert.equal(reloadedAlpha.summaryOnly, undefined);
    assert.equal(reloadedAlpha.traceLogs[2].text, escapedText);

    // Idempotent replay with same mutationId.
    const replayPatch = await store.patchChatSnapshot(
      [{ id: 'chat-alpha', title: 'Should Not Apply', traceLogs: [], summaryOnly: true }],
      ['chat-beta', 'chat-alpha'],
      601,
      [],
      'mut-rename',
      500,
    );
    assert.equal(replayPatch.applied, true);
    assert.equal(((await store.loadChatById('chat-alpha')) as any).title, 'Renamed Alpha');

    // Delta history read returns only changed rows.
    const { update: deltaUpdate } = await store.loadChatHistory(500, { summary: true });
    assert.equal(deltaUpdate.chats.length, 1);
    assert.equal((deltaUpdate.chats[0] as any).id, 'chat-alpha');

    // Exact same revision returns empty chat list (so API returns 204).
    const { snapshot: unchangedSnap } = await store.loadChatHistory(renamedPatch.savedAt, { summary: true });
    assert.equal(unchangedSnap.savedAt, renamedPatch.savedAt);
    assert.equal(unchangedSnap.chats.length, 0);

    // 6. Non-serializable payload (BigInt) must reject without corrupting SQLite.
    await assert.rejects(
      store.saveChatSnapshot([{ id: 'bad-bigint', traceLogs: [], bad: BigInt(1) }], 900),
      TypeError,
    );
    assert.equal(await store.loadChatById('bad-bigint'), null);
    assert.equal(((await store.loadChatById('chat-alpha')) as any).title, 'Renamed Alpha');

    // 7. Delete via patchChatSnapshot + verify prepareStoredChat and copyStoredChat.
    const prepared = await store.prepareStoredChat('chat-alpha', { id: 'chat-alpha', title: 'Prepared Alpha', updatedAt: 999 });
    assert.equal(prepared.chat.title, 'Prepared Alpha');
    const copied = await store.copyStoredChat('chat-alpha', undefined, '11111111-1111-4111-8111-111111111111');
    assert.equal(copied.chat.id, '11111111-1111-4111-8111-111111111111');
    const deleted = await store.patchChatSnapshot([], ['chat-alpha'], 1200, ['chat-beta'], 'mut-delete', copied.savedAt);
    assert.equal(deleted.applied, true);
    assert.equal(await store.loadChatById('chat-beta'), null);
    assert.ok(await store.loadChatById('chat-alpha'));

    // 8. Verify file revision reflects SQLite backend.
    const fileRev = await store.getChatStoreFileRevision();
    assert.equal(fileRev.sqlite, true);
    assert.ok(fileRev.signature.startsWith('sqlite:'));

    console.log('SQLite chat store integration checks passed.');
  } finally {
    closeStore?.();
    await fs.rm(root, { recursive: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

main().then(() => {
  process.exit(process.exitCode ?? 0);
}).catch(error => {
  console.error(error);
  process.exit(1);
});
