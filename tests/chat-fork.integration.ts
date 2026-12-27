import assert from 'node:assert/strict';
import {
  buildForkedChat,
  nextForkChatTitle,
  sliceTraceLogsBeforeMessage,
  sliceTraceLogsThroughAnswer,
} from '../src/lib/chat-fork';

// Fork title numbering
assert.equal(nextForkChatTitle('Auth refactor', []), 'Auth refactor (fork)');
assert.equal(nextForkChatTitle('Auth refactor', ['Auth refactor (fork)']), 'Auth refactor (fork 2)');
assert.equal(
  nextForkChatTitle('Auth refactor (fork)', ['Auth refactor (fork)']),
  'Auth refactor (fork 2)',
);
assert.equal(
  nextForkChatTitle('Auth refactor (fork 2)', ['Auth refactor (fork)', 'Auth refactor (fork 2)']),
  'Auth refactor (fork 3)',
);

// Slice strictly through selected answer (leaving later turns behind + stripping live/task fields)
const logs = [
  { id: 'u1', type: 'user_action', text: 'First', runId: 'r1', timestamp: 1 },
  { id: 'a1', answerId: 'ans-1', type: 'answer', text: 'Answer 1', runId: 'r1', isStreaming: true, scheduledTaskId: 't1', timestamp: 2 },
  { id: 'm1', type: 'model_usage', runId: 'r1', inputTokens: 10, timestamp: 3 },
  { id: 'u2', type: 'user_action', text: 'Second', runId: 'r2', timestamp: 4 },
  { id: 'a2', answerId: 'ans-2', type: 'answer', text: 'Answer 2', runId: 'r2', isLive: true, timestamp: 5 },
];
const originalSnapshot = JSON.stringify(logs);

const firstBranch = sliceTraceLogsThroughAnswer(logs, 'ans-1');
assert.ok(firstBranch);
assert.deepEqual(firstBranch.map((entry) => entry.id), ['u1', 'a1', 'm1']);
assert.equal('isStreaming' in firstBranch[1], false);
assert.equal('scheduledTaskId' in firstBranch[1], false);
assert.equal(JSON.stringify(logs), originalSnapshot, 'source logs must not be mutated');

// Fallback slice by runId
const byRun = sliceTraceLogsThroughAnswer(logs, 'r2');
assert.ok(byRun);
assert.deepEqual(byRun.map((entry) => entry.id), ['u1', 'a1', 'm1', 'u2', 'a2']);
assert.equal('isLive' in byRun[4], false);

// Unknown answer key returns null
assert.equal(sliceTraceLogsThroughAnswer(logs, 'missing-key'), null);

// Slice before user message (matching rewind semantics)
const beforeSecond = sliceTraceLogsBeforeMessage(logs, 'run:r2');
assert.ok(beforeSecond);
assert.deepEqual(beforeSecond.map((entry) => entry.id), ['u1', 'a1', 'm1']);
assert.equal(sliceTraceLogsBeforeMessage(logs, 'run:missing'), null);

// Shared steering run retains earlier turn while removing later user setup rows
const steeredLogs = [
  { id: 'setup-r1', type: 'progress', runId: 'r1', text: 'start' },
  { id: 'u1', type: 'user_action', runId: 'r1', text: 'First' },
  { id: 'u2', type: 'steering_received', id_extra: 1, runId: 'r1', text: 'Steer' },
  { id: 'a1', type: 'answer', runId: 'r1', text: 'Done' },
];
const beforeSteer = sliceTraceLogsBeforeMessage(steeredLogs, 'message:u2');
assert.ok(beforeSteer);
assert.deepEqual(beforeSteer.map((entry) => entry.id), ['setup-r1', 'u1']);

// buildForkedChat creates detached branch metadata & rewrites source IDs/media paths
const sourceChat = {
  id: 'chat-orig',
  title: 'Auth refactor',
  workspacePath: 'C:/repo',
  runLocation: 'local',
  isFavorite: true,
  modelSelection: 'openai:gpt-5',
  traceLogs: logs,
};
const replacements = new Map([['/api/chat-media/chat-orig/1', '/api/chat-media/chat-fork/1']]);
const forked = buildForkedChat(
  sourceChat,
  'chat-fork',
  'Auth refactor (fork)',
  [{ id: 'u1', ownerChatId: 'chat-orig', url: '/api/chat-media/chat-orig/1' }],
  replacements,
  123456,
);
assert.equal(forked.id, 'chat-fork');
assert.equal(forked.title, 'Auth refactor (fork)');
assert.equal(forked.isFavorite, false);
assert.equal(forked.forkedFromChatId, 'chat-orig');
assert.equal(forked.forkedFromTitle, 'Auth refactor');
assert.equal(forked.traceLogs[0].ownerChatId, 'chat-fork');
assert.equal(forked.traceLogs[0].url, '/api/chat-media/chat-fork/1');
assert.equal(sourceChat.isFavorite, true);

console.log('chat-fork.integration: ok');
