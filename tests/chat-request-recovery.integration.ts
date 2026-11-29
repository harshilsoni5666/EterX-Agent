import assert from 'node:assert/strict';
import { isRequestUnavailable, isRequestTimeout, requestJson } from '../src/lib/request-json';
import { reconcileChatSnapshot } from '../src/lib/chat-snapshot-sync';

function testSnapshotReconciliation() {
  const localEdit = { id: 'edited', rows: ['local edit'] };
  const otherWindowDeleted = { id: 'removed', rows: ['stale local edit'] };
  const localDraft = { id: 'draft', rows: ['unsaved prompt'] };
  const incoming = { id: 'restored', rows: ['imported reply'] };
  const result = reconcileChatSnapshot({
    localChats: [localEdit, otherWindowDeleted, localDraft, { id: 'restored', rows: [] }],
    storedChats: [incoming, { id: 'edited', rows: ['saved reply'] }, { id: 'pending-delete', rows: [] }],
    storedIds: new Set(['restored', 'edited', 'pending-delete']),
    previousStoredIds: new Set(['edited', 'removed', 'restored']),
    pendingDeletions: new Set(['pending-delete']),
    isDirty: chat => chat === localEdit || chat === otherWindowDeleted,
    merge: (stored, local) => ({ ...stored, rows: [...stored.rows, ...local.rows] }),
  });
  assert.deepEqual(result.chats, [{ id: 'edited', rows: ['saved reply', 'local edit'] }, localDraft, incoming]);
  assert.equal(result.chats[1], localDraft);
  assert.equal(result.restored[0], incoming);
  assert.deepEqual([...result.removedIds], ['removed']);
}

async function main() {
  testSnapshotReconciliation();
  const originalFetch = globalThis.fetch;
  try {
    const networkError = new TypeError('Failed to fetch');
    globalThis.fetch = async () => { throw networkError; };
    await assert.rejects(requestJson('/api/chats'), error => isRequestUnavailable(error));
    assert.equal(isRequestUnavailable(new SyntaxError('Invalid JSON')), false);
    assert.equal(isRequestUnavailable(new TypeError('Unexpected application bug')), false);
    globalThis.fetch = async (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
    await assert.rejects(requestJson('/api/chats', {}, 5), error => isRequestTimeout(error));
    globalThis.fetch = async () => new Response(JSON.stringify({ chats: [] }), { status: 200 });
    assert.deepEqual(await (await requestJson('/api/chats')).json(), { chats: [] });
    console.log('Chat request checks passed: network recovery, cross-window deletions and unsaved edits.');
  } finally { globalThis.fetch = originalFetch; }
}
void main();
