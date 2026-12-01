import assert from 'node:assert/strict';
import {
  executeParallelToolCalls,
  isParallelSafeToolCall,
  splitLeadingParallelToolCalls,
} from '../src/lib/agent/parallel-tool-calls';

const calls = [
  { name: 'workspace_run_command', args: { command: 'Get-Content src/app/page.tsx' } },
  { name: 'workspace_run_command', args: { command: 'rg --files src' } },
  { name: 'workspace_edit_file', args: { filename: 'out.txt', edits: [] } },
  { name: 'workspace_run_command', args: { command: 'Get-Content out.txt' } },
];

assert.equal(isParallelSafeToolCall(calls[0]), true);
assert.equal(isParallelSafeToolCall(calls[1]), true);
assert.equal(isParallelSafeToolCall(calls[2]), false);
assert.equal(isParallelSafeToolCall(calls[3]), true);
assert.equal(isParallelSafeToolCall({
  name: 'workspace_run_command',
  args: { command: 'Get-ChildItem src' },
}), true);
assert.equal(isParallelSafeToolCall({
  name: 'workspace_run_command',
  args: { command: 'npm run build' },
}), false);

const batches = splitLeadingParallelToolCalls(calls);
assert.deepEqual(batches.parallel, calls.slice(0, 2));
assert.deepEqual(batches.ordered, calls.slice(2));

const communication = (action: string) => ({ name: 'agent_communicate', args: { action } });
assert.equal(isParallelSafeToolCall(communication('history')), true);
assert.equal(isParallelSafeToolCall(communication('thread')), true);
assert.equal(isParallelSafeToolCall(communication('check')), false);
assert.equal(isParallelSafeToolCall(communication('mark_read')), false);

async function testCommunicationReadsShareTheBatch(): Promise<void> {
  const calls = [
    communication('status'),
    { name: 'context_memory', args: { action: 'search' } },
    { name: 'web_search', args: { action: 'search' } },
    communication('send'),
    communication('history'),
  ];
  let finishStatus!: () => void;
  const statusPending = new Promise<void>(resolve => { finishStatus = resolve; });
  const started: number[] = [];
  const batch = executeParallelToolCalls(calls, async (_call, index) => {
    started.push(index);
    if (index === 0) await statusPending;
    return index;
  });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(started, [0, 1, 2], 'independent reads should start while status is pending');
  } finally {
    finishStatus();
    await batch;
  }
  assert.deepEqual(started, [0, 1, 2, 3, 4]);
  assert.deepEqual(await batch, [0, 1, 2, 3, 4], 'results should retain provider order');
}

async function testGroupedWaitsKeepTaskOrder(): Promise<void> {
  const calls = [
    { name: 'workspace_run_command', args: { mode: 'wait', taskId: 'first' } },
    { name: 'workspace_run_command', args: { mode: 'wait', tasks: [{ taskId: 'first' }, { taskId: 'second' }] } },
    { name: 'workspace_run_command', args: { mode: 'check', taskId: 'second' } },
    { name: 'workspace_run_command', args: { mode: 'check', taskId: 'independent' } },
  ];
  let finishFirst!: () => void;
  let finishGroup!: () => void;
  const firstPending = new Promise<void>(resolve => { finishFirst = resolve; });
  const groupPending = new Promise<void>(resolve => { finishGroup = resolve; });
  const started: number[] = [];
  const batch = executeParallelToolCalls(calls, async (_call, index) => {
    started.push(index);
    if (index === 0) await firstPending;
    if (index === 1) await groupPending;
    return index;
  });

  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(started, [0, 3], 'unrelated reads can start while the earlier group waits for its slot');
    finishFirst();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(started, [0, 3, 1], 'the grouped wait has the next turn for both tasks');
    finishGroup();
    assert.deepEqual(await batch, [0, 1, 2, 3]);
    assert.deepEqual(started, [0, 3, 1, 2]);
  } finally {
    finishFirst();
    finishGroup();
    await batch;
  }
}

void testCommunicationReadsShareTheBatch().then(testGroupedWaitsKeepTaskOrder).then(() => {
  console.log('Parallel tool-call scheduling checks passed.');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
