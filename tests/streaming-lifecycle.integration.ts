import assert from 'node:assert/strict';
import {
  extractProviderText,
  isStreamFinalEvent,
  mergeStreamingText,
  normalizeStreamTimestamp,
} from '../src/lib/streaming-lifecycle';
import { isTerminalTraceStreaming } from '../src/lib/terminal-lifecycle';
import { ensureStableFeedPresentationIds, hasSettledFeedAnswer, orderFeedTimelineLogs } from '../src/lib/chat-feed-lifecycle';
import { LiveFeedFrame } from '../src/lib/live-feed-frame';
import { createBottomFollow } from '../src/components/chat/use-bottom-follow';
import { hasRunnableSuccessor } from '../src/lib/steering-delivery';
import { StoppingQuestions } from '../src/lib/stopping-questions';
import { AskUserInbox } from '../src/lib/agent/ask-user-inbox';
import { ClaudeSteerTools } from '../src/lib/agent/native-provider/claude-steering';
import { AntigravityAcpClient } from '../src/lib/agent/antigravity/acp';

assert.equal(
  mergeStreamingText('', 'Hel', true),
  'Hel',
  'the first live delta should establish the answer',
);
assert.equal(
  mergeStreamingText('Hel', 'Hello', true),
  'Hello',
  'a cumulative provider snapshot must not duplicate the existing prefix',
);
assert.equal(
  mergeStreamingText('Hello', 'Hel', true),
  'Hello',
  'a late shorter snapshot must not roll the answer backwards',
);
assert.equal(
  mergeStreamingText('Hello', ' world', true),
  'Hello world',
  'a real delta should append even when it starts with a repeated boundary character',
);
assert.equal(
  extractProviderText({ content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] }),
  'AB',
  'provider content arrays should flatten into answer text',
);
assert.equal(extractProviderText([{ text: 'A' }, { content: 'B' }]), 'AB');
assert.equal(isStreamFinalEvent({ streamState: 'closed' }), true);
assert.equal(isStreamFinalEvent({ isStreaming: true }), false);

const normalizedSeconds = normalizeStreamTimestamp(1_700_000_000);
assert.ok(normalizedSeconds > 1_000_000_000_000, 'second-based provider timestamps should normalize to milliseconds');
assert.equal(normalizeStreamTimestamp('not-a-time', 1234), 1234);

assert.equal(
  isTerminalTraceStreaming({
    log: { isStreaming: true },
    preview: { isStreaming: false, exitCode: 0 },
    isLiveChip: true,
  }),
  false,
  'a newer settled console trace must override an older running command flag',
);
assert.equal(
  isTerminalTraceStreaming({ preview: { isStreaming: true }, log: { isStreaming: false } }),
  true,
  'the newest live console trace must remain live until it settles',
);

function checkLiveFrame() {
  const owner = { ownerChatId: 'chat', runId: 'run', turnId: 'turn' };
  const history = Array.from({ length: 500 }, (_, i) => ({
    type: 'answer', text: String(i), streamState: 'closed', runId: 'old-' + i,
  }));
  const turn = orderFeedTimelineLogs(ensureStableFeedPresentationIds([
    { ...owner, type: 'user_action', text: 'Question', timestamp: 1_700_000_000_000 },
    { ...owner, type: 'answer', answerId: 'answer', text: 'Live', isStreaming: true,
      streamState: 'open', timestamp: 1_700_000_000_001 },
  ], 'chat'));
  const base = [...history, ...turn];
  const frame = new LiveFeedFrame(base);
  let paints = 0;
  const tail = turn[1];
  const prefix = base.slice(0, -1);
  assert.ok(frame.owns({ ...tail }));
  assert.ok(!frame.owns({ ...tail, turnId: 'another' }));
  assert.ok(!frame.paint([...prefix, { ...tail, text: 'Live update' }]), 'unmounted groups must fall back');
  const unsubscribe = frame.subscribe(() => paints++);
  for (let i = 1; i <= 100; i++) {
    const next = { ...tail, text: 'Live' + '.'.repeat(i), timestamp: tail.timestamp + i, _pollIdx: i };
    assert.equal(frame.paint([...prefix, next]), true);
    assert.equal(frame.getSnapshot(), next);
    const group = frame.projectGroup([{ ...tail, _feedBoundaryOrder: 42 }], next);
    assert.equal(group[0].text, next.text);
    assert.equal(group[0]._feedBoundaryOrder, 42);
  }
  assert.equal(frame.logs, base);
  assert.equal(tail.text, 'Live');
  const last = frame.getSnapshot();
  for (const change of [
    { text: 'edited' }, { ownerChatId: 'different' }, { turnId: 'other' }, { runId: 'other' },
    { answerId: 'new' }, { final: true }, { status: 'stopped' }, { streamState: 'closed' },
    { visibility: 'internal' }, { subAgentId: 'worker' }, { _feedPresentationId: 'replacement' },
  ]) assert.equal(frame.paint([...prefix, { ...last, ...change }]), false, JSON.stringify(change));
  assert.equal(frame.paint([{ ...prefix[0] }, ...prefix.slice(1), { ...last }]), false);
  assert.equal(frame.paint([...prefix, last, { type: 'steering_received' }]), false);
  assert.equal(paints, 100);
  unsubscribe();
  assert.ok(!frame.paint([...prefix, { ...last, text: last.text + '!' }]));

  const closed = { ...tail, isStreaming: false, streamState: 'closed' };
  const stale = [{ ...owner, type: 'inter_agent_message', unreadCount: 1 }, { ...owner, type: 'status', status: 'running' }];
  assert.ok(hasSettledFeedAnswer([closed, ...stale], false));
  assert.ok(!hasSettledFeedAnswer([closed, ...stale], true), 'live work can still follow provisional text');
  for (const type of ['command', 'ask_user', 'tool_call', 'thought_stream', 'answer']) {
    assert.ok(!hasSettledFeedAnswer([closed, { ...tail, type }], false), type);
  }
  assert.ok(!hasRunnableSuccessor({ queueHeld: true, pendingFollowUpCount: 1, pendingProxyTaskCount: 1 }));
  assert.ok(hasRunnableSuccessor({ pendingProxyTaskCount: 1 }));
  assert.ok(hasRunnableSuccessor({ pendingFollowUpCount: 1 }));
  assert.ok(!hasRunnableSuccessor({}));
}

function checkBottomFollow() {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const frames = new Map<number, FrameRequestCallback>();
  let time = 0;
  const tick = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    time += 16;
    for (const step of callbacks) step(time);
  };
  let id = 0;
  const media = { matches: false };
  const viewport = {
    isConnected: true, scrollTop: 0, scrollHeight: 5_000_000, clientHeight: 500,
    scrollTo({ top }: { top: number }) { this.scrollTop = Math.min(top, 4_999_490); },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    matchMedia: () => media,
    requestAnimationFrame(step: FrameRequestCallback) { frames.set(++id, step); return id; },
    cancelAnimationFrame(key: number) { frames.delete(key); },
  } });
  try {
    const follow = createBottomFollow({ current: viewport as unknown as HTMLElement });
    for (let i = 0; i < 100; i++) follow.schedule();
    assert.equal(frames.size, 1);
    for (let i = 0; i < 80 && frames.size; i++) tick();
    assert.equal(viewport.scrollTop, 4_999_490);
    assert.ok(!follow.isPending(), 'clamped scroll range must settle');
    viewport.scrollTop = 0;
    follow.schedule();
    follow.cancel();
    tick();
    assert.equal(viewport.scrollTop, 0);
    media.matches = true;
    follow.schedule();
    tick();
    assert.ok(!follow.isPending());
    assert.equal(viewport.scrollTop, 4_999_490);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

async function checkStop() {
  const questions = new StoppingQuestions();
  const log = { type: 'ask_user', question: 'Which file?', responseKey: 'q', ownerChatId: 'chat', runId: 'run' };
  const answers = [{ id: 'q1', question: log.question, mode: 'text' as const, answer: 'index.ts', selectedOption: null }];
  const queued: string[][] = [];
  const queue = async (text: string, id: string) => { queued.push([text, id]); return true; };
  const stop = Promise.withResolvers<boolean>();
  questions.track('chat', 'run', [log, { ...log, responseKey: 'other', runId: 'old' },
    { ...log, responseKey: 'closed', questionStatus: 'answered' }], stop.promise, queue);
  for (const key of ['other', 'closed']) assert.equal(questions.reply('chat', key, answers), undefined);
  assert.equal(questions.reply('another', 'q', answers), undefined);
  const reply = questions.reply('chat', 'q', answers);
  assert.equal(questions.reply('chat', 'q', answers), reply);
  assert.equal(queued.length, 0);
  stop.resolve(true);
  assert.equal(await reply, true);
  assert.deepEqual(queued, [['Reply to “Which file?”\nindex.ts', 'reply-q']]);
  assert.equal(questions.reply('chat', 'q', answers), undefined);
  questions.track('chat', 'run', [log], Promise.resolve(false), queue);
  assert.equal(await questions.reply('chat', 'q', answers), false, 'a failed Stop leaves the original question active');
  assert.equal(queued.length, 1);

  const inbox = new AskUserInbox();
  const late = Promise.withResolvers<string>();
  let cancelled = 0;
  inbox.track(late.promise, () => cancelled++);
  const waiting = inbox.waitForReply();
  inbox.close();
  inbox.close();
  assert.equal(cancelled, 1);
  assert.equal(inbox.hasWork, false);
  assert.equal(await waiting, '');
  late.resolve('late answer');
  await Promise.resolve();
  assert.equal(inbox.hasWork, false);
}

async function checkSteering() {
  const attempted: string[] = [];
  const first = Promise.withResolvers<boolean>();
  const tools = new ClaudeSteerTools(async id => {
    attempted.push(id);
    return attempted.length === 1 ? first.promise : false;
  });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  tools.start('a', 'Bash');
  tools.start('b', 'PowerShell');
  tools.start('c', 'Read');
  tools.setPriority('queued');
  assert.deepEqual(attempted, []);
  tools.setPriority('direct');
  tools.ready('a', 'task-a', 'run');
  tools.ready('a', 'task-a', 'run');
  assert.deepEqual(attempted, ['a', 'b'], 'only one in-flight request per blocker');
  first.resolve(false);
  await flush();
  assert.deepEqual(attempted, ['a', 'b', 'a'], 'ready event wakes a failed in-flight attempt');
  tools.finishTask('task-a', 'previous');
  assert.equal(attempted.length, 3);
  tools.finishTask('task-a', 'run');
  assert.deepEqual(attempted, ['a', 'b', 'a', 'b'], 'the next command wakes without waiting for a retry');
  tools.finish('b');
  tools.start('a', 'Bash');
  tools.setPriority(undefined);
  tools.close();
  tools.start('late', 'Task');
  tools.setPriority('direct');
  await flush();
  assert.equal(attempted.length, 4);
}

async function checkPromptCompletion() {
  // A single stdout batch has a previous turn's stale idle, the real answer,
  // terminal idle without a prompt RPC reply, and late worker notifications.
  const script = `
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const req = JSON.parse(line);
      if (req.method !== 'session/prompt') return;
      const update = (promptId, update) => JSON.stringify({jsonrpc:'2.0', method:'session/update',
        params:{sessionId:'s', _meta:{promptId}, update}});
      const idle = {sessionUpdate:'state_update', state:'idle', stopReason:'end_turn'};
      console.log([
        update('old', {...idle, stopReason:'cancelled'}),
        update('new', {sessionUpdate:'agent_message_chunk', content:{text:'hello'}}),
        update('new', idle),
        update('new', {sessionUpdate:'tool_call'}),
        update('new', {sessionUpdate:'state_update', state:'running'}),
        update('new', {sessionUpdate:'usage_update'}),
      ].join('\\n'));
    });
  `;
  const updates: string[] = [];
  const client = new AntigravityAcpClient({
    command: process.execPath, args: ['-e', script], cwd: process.cwd(), env: process.env,
    signal: new AbortController().signal, onUpdate: update => updates.push(update.sessionUpdate),
  });
  try {
    client.sessionId = 's';
    const result = await client.prompt([], 5_000, { meta: { promptId: 'new' } });
    assert.equal(result.stopReason, 'end_turn');
    assert.deepEqual(updates, ['agent_message_chunk', 'state_update', 'usage_update']);
    assert.ok(client.available);
  } finally { await client.dispose(); }
}

async function checkStreaming() {
  checkLiveFrame();
  checkBottomFollow();
  await checkStop();
  await checkSteering();
  await checkPromptCompletion();
  console.log('Streaming lifecycle integration checks passed.');
}
void checkStreaming().catch(error => { console.error(error); process.exitCode = 1; });
