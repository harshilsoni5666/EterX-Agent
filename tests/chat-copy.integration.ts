import assert from 'node:assert/strict';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { nextChatCopyTitle } from '../src/lib/chat-copy';

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eterx-chat-copy-'));
  process.env.ETERX_DATA_DIR = path.join(root, 'data');
  process.env.ETERX_WORKSPACE_ROOT = path.join(root, 'workspace');
  try {
    await fs.outputJson(path.join(root, 'data', 'chats', 'chats.json'), { version: 1, savedAt: 1, chats: [] });
    const store = await import('../src/lib/chat-store');
    const media = await import('../src/lib/chat-media-store');
    const { GET, PUT } = await import('../src/app/api/chats/route');
    const sourceFile = path.join(root, 'attachment.txt');
    await fs.writeFile(sourceFile, 'Independent attachment bytes');
    const [attachment] = await media.registerChatMediaAttachments('original', [{ id: 'file-one', name: 'attachment.txt', path: sourceFile }]);
    const source = {
      id: 'original', title: 'Project notes', updatedAt: 10, workspacePath: 'C:\\Projects\\Example',
      modelSelection: 'test-model', runLocation: 'local', importFolder: 'Imported folder',
      traceLogs: [
        { id: 'request', type: 'user_action', text: 'Read this file', chatId: 'original', ownerChatId: 'original', timestamp: 1, attachments: [{ id: attachment.id, path: attachment.path, name: attachment.name }] },
        { id: 'answer', type: 'answer', text: `The file: ${media.chatMediaHref('original', attachment.id)}`, timestamp: 2 },
      ],
    };
    await store.saveChatSnapshot([source, { id: 'recent', title: 'Recent chat', updatedAt: 9, traceLogs: [] }], Date.now());
    const [first, second] = await Promise.all([store.copyStoredChat('original'), store.copyStoredChat('original')]);
    assert.equal(first.chat.title, 'Project notes (1)');
    assert.equal(second.chat.title, 'Project notes (2)');
    assert.notEqual(first.chat.id, second.chat.id);
    assert.equal(first.chat.workspacePath, source.workspacePath);
    assert.equal(first.chat.importFolder, source.importFolder);
    assert.equal(first.chat.traceLogs.length, source.traceLogs.length);
    assert.equal(first.chat.traceLogs[0].ownerChatId, first.chat.id);
    assert.equal(first.chat.traceLogs[0].chatId, first.chat.id);
    assert.equal(first.chat.traceLogs[0].text, source.traceLogs[0].text);
    assert.ok(first.chat.traceLogs[1].text.includes(encodeURIComponent(first.chat.id)));
    const third = await store.copyStoredChat(first.chat.id);
    assert.equal(third.chat.title, 'Project notes (3)');
    const recent = await store.copyStoredChat('recent');
    assert.equal(recent.chat.workspacePath, null);
    assert.equal(nextChatCopyTitle('Project notes (2)', ['Project notes (1)', 'Project notes (2)']), 'Project notes (3)');
    await media.removeChatMedia(['original']);
    const copiedMedia = await media.getChatMediaAttachment(first.chat.id, attachment.id);
    assert.ok(copiedMedia);
    assert.equal(await fs.readFile(copiedMedia.path, 'utf8'), 'Independent attachment bytes');
    first.chat.traceLogs[0].text = 'Changed copy';
    assert.equal((await store.loadChatById('original') as any).traceLogs[0].text, 'Read this file');
    const snapshot = await store.loadChatSnapshot();
    const chatIds = (snapshot.chats as any[]).map(chat => chat.id);
    const deleted = await store.patchChatSnapshot([], chatIds, snapshot.savedAt + 1, ['original'], 'delete-original', snapshot.savedAt);
    assert.equal(deleted.applied, true);
    const apiUrl = 'http://localhost/api/chats';
    const stale = await PUT(new NextRequest(apiUrl, {
      method: 'PUT',
      body: JSON.stringify({
        chats: [source], chatIds, savedAt: deleted.savedAt + 10_000,
        partial: true, mutationId: 'stale-save', baseRevision: snapshot.savedAt,
      }),
    }));
    assert.deepEqual(await stale.json(), { ok: true, applied: false, savedAt: deleted.savedAt },
      'a newer client timestamp must not bypass a stale base revision');
    const replay = await store.patchChatSnapshot([], chatIds, snapshot.savedAt + 1, ['original'], 'delete-original', snapshot.savedAt);
    assert.equal(replay.applied, true, 'retrying an acknowledged mutation is idempotent');
    assert.equal(replay.savedAt, deleted.savedAt);
    const firstCopy = await store.loadChatById(first.chat.id);
    assert.ok(firstCopy);
    assert.equal(await store.loadChatById('original'), null);
    const deletionUpdate = await store.loadChatHistory(snapshot.savedAt);
    assert.deepEqual(deletionUpdate.update.chats, [], 'a deletion can be synchronized without sending any transcripts');
    assert.ok('chatIds' in deletionUpdate.update);
    assert.ok(!deletionUpdate.update.chatIds.includes('original'));

    const changed = await store.patchChatSnapshot([
      { id: 'recent', title: 'Updated recent chat', updatedAt: 11, traceLogs: [] },
    ], chatIds, deleted.savedAt + 1, [], 'rename-recent', deleted.savedAt);
    assert.equal(changed.applied, true);
    const delta = await GET(new NextRequest(`${apiUrl}?delta=1&knownRevision=${snapshot.savedAt}`));
    const deltaBody = await delta.json();
    assert.deepEqual(deltaBody.chats.map((chat: { id: string }) => chat.id), ['recent']);
    assert.ok(!deltaBody.chatIds.includes('original'));
    const unchanged = await GET(new NextRequest(`${apiUrl}?delta=1&knownRevision=${changed.savedAt}`));
    assert.equal(unchanged.status, 204);
    assert.equal(await store.loadChatById(first.chat.id), firstCopy, 'unrelated saved chat objects should be reused');
    const full = await store.loadChatHistory(snapshot.savedAt - 0.5);
    assert.equal('chatIds' in full.update, false, 'an unobserved revision requires a complete snapshot');
    assert.equal(full.update.chats.length, changed.chats.length);
    await assert.rejects(store.copyStoredChat('missing'), /no longer exists/);
    console.log('Chat copy checks passed: independent copies, revision conflicts, idempotent deletion and incremental refresh.');
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('eterx-chat-copy-'));
    await fs.remove(root);
  }
}
void main();
