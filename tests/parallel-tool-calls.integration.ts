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

void testCommunicationReadsShareTheBatch().then(() => {
  console.log('Parallel tool-call scheduling checks passed.');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
