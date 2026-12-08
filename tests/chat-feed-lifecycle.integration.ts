import assert from 'node:assert/strict';
import {
  agentIdentitiesOverlap,
  isInternalProgressNoise,
  isInternalWorkNoteNoise,
  isSettledAnswerTrace,
  isTerminalWorkTrace,
  isTurnWorkActive,
  mergeUserTurnBoundaries,
  orderFeedTimelineLogs,
  settleFeedTraceLifecycles,
  shouldRenderContextCompactionEvent,
  shouldRenderProgressTrace,
  shouldShowWorkflowSequence,
} from '../src/lib/chat-feed-lifecycle';
import { isSteeredUserMessage, projectSteeringDelivery } from '../src/lib/steering-delivery';
import { projectChatModelHandoffs } from '../src/lib/chat-model-handoff';
import { createNativeTraceSession } from '../src/lib/agent/native-provider/turn';

assert.equal(
  agentIdentitiesOverlap(
    { id: 'chat-a::sub-agent::worker-7', name: 'Researcher' },
    { subAgentId: 'worker-7', agentName: 'Researcher' },
  ),
  true,
  'full child-chat IDs and short sub-agent IDs must route to the same tab',
);

assert.equal(
  agentIdentitiesOverlap(
    { subAgentId: 'worker-old', agentName: 'Researcher' },
    { subAgentId: 'worker-new', agentName: 'Researcher' },
  ),
  false,
  'reused display names must not merge distinct worker runs',
);

assert.equal(
  agentIdentitiesOverlap(
    { agentName: 'Legacy Worker', subAgent: 'Legacy Worker' },
    'legacy worker',
  ),
  true,
  'legacy name-only traces must remain selectable',
);

assert.equal(
  agentIdentitiesOverlap(
    { id: 'comm-event-42', type: 'inter_agent_message', agentName: 'Legacy Worker' },
    { id: 'legacy-worker-tab', name: 'Legacy Worker' },
  ),
  true,
  'event IDs must not be mistaken for exact worker-run IDs',
);

assert.equal(
  isInternalWorkNoteNoise('I will inspect the relevant files.'),
  false,
  'natural first-person intent must remain visible as a work note',
);
assert.equal(
  isInternalWorkNoteNoise('I am following the work note communication style for this workspace.'),
  true,
  'protocol commentary must remain hidden',
);
assert.equal(
  isInternalProgressNoise('Processed 3 tool calls (iteration 2/20)'),
  true,
  'tool-loop telemetry must not become a visible feed row',
);
assert.equal(
  isInternalProgressNoise('X poster is thinking...'),
  true,
  'the initial thinking status must not duplicate the live work pill',
);
assert.equal(
  shouldRenderProgressTrace({ type: 'progress', text: 'Processed 3 tool calls (iteration 2/20)' }),
  false,
  'internal progress telemetry must be filtered from the feed',
);
assert.equal(
  shouldRenderProgressTrace({ type: 'work_note', text: 'X poster processed 3 tool calls (iteration 2/20)' }),
  false,
  'builder status notes must use the same telemetry filter',
);
assert.equal(
  shouldRenderProgressTrace({ type: 'progress', text: 'Rotating API key' }),
  true,
  'meaningful progress remains visible',
);

const action = { type: 'command', text: 'Running tests' };

assert.equal(shouldShowWorkflowSequence(0), false, 'a simple send must not show an empty work sequence');
assert.equal(shouldShowWorkflowSequence(1), true, 'the first real action should reveal the work sequence');
assert.equal(shouldShowWorkflowSequence(2), true, 'later actions should keep the work sequence visible');

assert.equal(isTurnWorkActive(true, false, [action]), true, 'an active turn should keep timing');
assert.equal(isTurnWorkActive(false, false, [action]), false, 'a cleared running flag should stop timing');
assert.equal(isTurnWorkActive(true, true, [action]), false, 'a final answer should beat a stale running flag');

{
  const owner = { runId: 'failed-run', turnId: 'failed-turn' };
  const user = { ...owner, type: 'user_action', text: 'Check the model', timestamp: 1_000 };
  const detail = 'ChatGPT limited this request.';
  const legacyFailure = { ...owner, type: 'answer', text: `Agent Execution Failed: ${detail}`, final: true, timestamp: 3_000 };
  const failure = { ...owner, type: 'agent_status', status: 'failed', text: detail, timestamp: 3_001 };
  assert.equal(isSettledAnswerTrace(legacyFailure), false);
  assert.equal(isSettledAnswerTrace({ type: 'answer', status: 'error', text: detail }), false);
  assert.equal(isTerminalWorkTrace(legacyFailure), true);
  assert.equal(isTurnWorkActive(true, false, [legacyFailure]), false);

  const notices = orderFeedTimelineLogs([user, legacyFailure, failure]).slice(1);
  assert.deepEqual(notices.map(log => [log.type, log.status, log.text]), [['agent_status', 'failed', detail]]);

  const interrupted = { ...owner, type: 'answer', isStreaming: true, text: 'I started checking', timestamp: 2_000 };
  const settled = settleFeedTraceLifecycles([user, interrupted, failure]);
  assert.equal(settled[1].type, 'answer');
  assert.equal(settled[1].text, interrupted.text);
  assert.equal(isSettledAnswerTrace(settled[1]), true, 'interrupted reply text can still be the final visible answer');

  const answer = { ...interrupted, isStreaming: false, final: true, text: 'The server returned an error, then recovered.' };
  assert.equal(settleFeedTraceLifecycles([user, answer, failure]).some(isSettledAnswerTrace), true);
}

assert.equal(
  isTurnWorkActive(true, false, [
    action,
    { type: 'thought', text: 'Generation stopped by user.' },
    { type: 'work_note', text: 'Cleaning up resources' },
  ]),
  false,
  'a late cleanup trace must not restart timing after a stop',
);

assert.equal(
  isTurnWorkActive(true, false, [
    action,
    { type: 'thought', status: 'failed', text: 'Agent stopped: provider failed' },
    { type: 'console_output', text: 'process closed' },
  ]),
  false,
  'a failure should remain terminal when traces arrive out of order',
);

assert.equal(
  isTerminalWorkTrace({ type: 'thought', text: 'Could not stop the agent: network error' }),
  false,
  'a rejected stop request must not pretend the still-running agent stopped',
);

assert.equal(
  isTerminalWorkTrace({ type: 'error', subAgent: 'Researcher', text: 'Recoverable worker error' }),
  false,
  'a sub-agent error must not stop the main turn counter',
);

assert.equal(
  isTerminalWorkTrace({ type: 'tool_error', status: 'error', text: 'Command failed; agent will recover' }),
  false,
  'a recoverable tool error must not stop the main turn counter',
);

assert.equal(
  isTerminalWorkTrace({ type: 'agent_status', status: 'failed', text: 'No API key is available' }),
  true,
  'a structured main-run failure should stop the counter',
);

assert.equal(
  isTerminalWorkTrace({ type: 'done' }),
  true,
  'a main-agent done trace should be terminal',
);

assert.equal(
  isTerminalWorkTrace({ type: 'thought', subAgent: 'Researcher', text: 'Agent stopped: provider failed' }),
  false,
  'terminal-looking worker text must not stop the main turn counter',
);

assert.equal(
  isTerminalWorkTrace({ type: 'thought', agentName: 'Worker', text: 'Generation stopped by user.' }),
  false,
  'terminal-looking delegated text must remain scoped to its worker',
);

assert.equal(
  isTerminalWorkTrace({ type: 'work_note', subAgent: 'Researcher', text: 'Agent stopped: provider failed' }),
  false,
  'terminal-looking delegated work-note text must not stop the main turn counter',
);

assert.equal(
  isTerminalWorkTrace({ type: 'agent_status', status: 'failed', agentName: 'Main' }),
  true,
  'explicit Main terminal status should remain terminal even when agentName is present',
);

const compacting = { type: 'context_compaction', phase: 'compacting', compactionId: 'ctx-a' };
const compacted = { type: 'context_compaction', phase: 'compacted', compactionId: 'ctx-a' };
const failedCompaction = { type: 'context_compaction', phase: 'failed', compactionId: 'ctx-b' };
assert.equal(
  shouldRenderContextCompactionEvent(compacting, 0, [compacting], true),
  true,
  'the active compaction start is visible while the turn is running',
);
assert.equal(
  shouldRenderContextCompactionEvent(compacting, 0, [compacting, action], true),
  true,
  'the active compaction remains visible alongside later work',
);
assert.equal(
  shouldRenderContextCompactionEvent(compacting, 0, [compacting], false),
  false,
  'an unfinished historical start must not remain visible',
);
assert.equal(
  shouldRenderContextCompactionEvent(compacting, 0, [compacting, compacted], true),
  false,
  'the start phase must be replaced by its terminal phase',
);
assert.equal(
  shouldRenderContextCompactionEvent(compacted, 1, [compacting, compacted], false),
  true,
  'a completed compaction remains as the single settled lifecycle row',
);
assert.equal(
  shouldRenderContextCompactionEvent(failedCompaction, 0, [failedCompaction], false),
  true,
  'a failed compaction remains visible with its recovery message',
);

{
  // Polling may deliver a previous run's action after the newer run has
  // already painted. It must be restored to its owning user turn.
  const ordered = orderFeedTimelineLogs([
    { type: 'user_action', text: 'First request', runId: 'run-a', turnId: 'run-a', _traceIdx: 0, timestamp: 1000 },
    { type: 'command', text: 'First answer-building action', runId: 'run-a', turnId: 'run-a', _traceIdx: 1 },
    { type: 'user_action', text: 'Second request', runId: 'run-b', turnId: 'run-b', _traceIdx: 0, timestamp: 2000 },
    { type: 'answer', text: 'Second answer', runId: 'run-b', turnId: 'run-b', _traceIdx: 1 },
    { type: 'command', text: 'Late first action', runId: 'run-a', _traceIdx: 2, timestamp: 1500 },
  ]);

  assert.deepEqual(
    ordered.map(log => log.text),
    ['First request', 'First answer-building action', 'Late first action', 'Second request', 'Second answer'],
    'late traces must not be interleaved into a newer answer turn',
  );

  const withLateBoundary = orderFeedTimelineLogs([
    { type: 'user_action', text: 'Newer request', runId: 'run-new', turnId: 'run-new', timestamp: 2000 },
    { type: 'answer', text: 'Newer answer', runId: 'run-new', turnId: 'run-new', timestamp: 2100 },
    { type: 'user_action', text: 'Delayed older request', runId: 'run-old', turnId: 'run-old', timestamp: 1000 },
    { type: 'command', text: 'Older action', runId: 'run-old', turnId: 'run-old', timestamp: 1100 },
  ]);

  assert.deepEqual(
    withLateBoundary.map(log => log.text),
    ['Delayed older request', 'Older action', 'Newer request', 'Newer answer'],
    'a delayed user boundary must not create a new turn after the current answer',
  );
}

{
  const ordered = orderFeedTimelineLogs([
    { type: 'user_action', text: 'Proxy request one', runId: 'run-proxy', turnId: 'run-proxy', _traceIdx: 0 },
    { type: 'user_action', text: 'Proxy request two', runId: 'run-proxy', turnId: 'run-proxy', _traceIdx: 3 },
    { type: 'command', text: 'Second request action', runId: 'run-proxy', turnId: 'run-proxy', _traceIdx: 4 },
    { type: 'command', text: 'Late first request action', runId: 'run-proxy', turnId: 'run-proxy', _traceIdx: 1 },
  ]);

  assert.deepEqual(
    ordered.map(log => log.text),
    ['Proxy request one', 'Late first request action', 'Proxy request two', 'Second request action'],
    'reused Proxy turn IDs must still route late events by their trace position',
  );
}

{
  // A single run can contain multiple Proxy user boundaries. When no explicit
  // turn ID is present, the monotonic trace index selects the correct boundary.
  const ordered = orderFeedTimelineLogs([
    { type: 'user_action', text: 'Proxy request one', runId: 'run-proxy', _traceIdx: 0 },
    { type: 'user_action', text: 'Proxy request two', runId: 'run-proxy', _traceIdx: 3 },
    { type: 'command', text: 'Second request action', runId: 'run-proxy', _traceIdx: 4 },
    { type: 'command', text: 'First request action', runId: 'run-proxy', _traceIdx: 1 },
  ]);

  assert.deepEqual(
    ordered.map(log => log.text),
    ['Proxy request one', 'First request action', 'Proxy request two', 'Second request action'],
    'same-run Proxy boundaries must keep their own action sequences',
  );
}

{
  // A normal Send is first mounted locally and can accumulate live work before
  // a delayed full task snapshot repeats the same canonical trace-zero user
  // event. The snapshot must replace that stale prefix rather than create a
  // second Working group for the first (and only) request.
  const eventId = 'user-turn-normal-run';
  const ordered = orderFeedTimelineLogs([
    {
      type: 'user_action', text: 'Build the report', ownerChatId: 'chat',
      runId: 'normal-run', turnId: 'normal-run', id: eventId, startTime: 1000,
    },
    {
      type: 'work_note', text: 'Stale optimistic note', ownerChatId: 'chat',
      runId: 'normal-run', turnId: 'normal-run', noteId: 'work-1', _traceIdx: 8,
    },
    {
      type: 'user_action', text: 'Build the report', ownerChatId: 'chat',
      runId: 'normal-run', turnId: 'normal-run', id: eventId, startTime: 1000,
      timestamp: 1200, _traceIdx: 0, _originTraceIdx: 0,
    },
    {
      type: 'thought_stream', text: 'Authoritative thought', ownerChatId: 'chat',
      runId: 'normal-run', turnId: 'normal-run', _traceIdx: 3,
    },
    {
      type: 'work_note', text: 'Authoritative note', ownerChatId: 'chat',
      runId: 'normal-run', turnId: 'normal-run', noteId: 'work-1', _traceIdx: 8,
    },
    {
      type: 'command', text: 'Authoritative command', ownerChatId: 'chat',
      runId: 'normal-run', turnId: 'normal-run', toolCallId: 'tool-1', _traceIdx: 12,
    },
  ]);

  assert.deepEqual(
    ordered.map(log => log.text),
    ['Build the report', 'Authoritative thought', 'Authoritative note', 'Authoritative command'],
    'the canonical normal-query snapshot must replace its optimistic partial prefix',
  );
  assert.equal(
    ordered.filter(log => log.type === 'user_action').length,
    1,
    'one normal query must mount exactly one user boundary',
  );
  assert.ok(
    ordered.every(log => log._feedBoundaryId === ordered[0]._feedBoundaryId),
    'all canonical work must remain inside the surviving query group',
  );
}

{
  // Some long-lived providers recycle every local identity on the next Send,
  // including a boundary that an older client already stamped. Trace position
  // must still keep the two work-note/action lifecycles in separate requests.
  const reusedBoundaryId = 'feed-boundary:chat:user:reused-turn';
  const ordered = orderFeedTimelineLogs([
    {
      type: 'user_action', text: 'First request', ownerChatId: 'chat', runId: 'run-proxy',
      turnId: 'reused-turn', id: 'reused-turn', _feedBoundaryId: reusedBoundaryId, _traceIdx: 0,
    },
    {
      type: 'work_note', text: 'Inspecting the workspace', ownerChatId: 'chat', runId: 'run-proxy',
      turnId: 'reused-turn', noteId: 'provider-note-1', _feedBoundaryId: reusedBoundaryId, _traceIdx: 1,
    },
    {
      type: 'command', text: 'First command', ownerChatId: 'chat', runId: 'run-proxy',
      turnId: 'reused-turn', toolCallId: 'provider-tool-1', _feedBoundaryId: reusedBoundaryId, _traceIdx: 2,
    },
    {
      type: 'user_action', text: 'Second request', ownerChatId: 'chat', runId: 'run-proxy',
      turnId: 'reused-turn', id: 'reused-turn', _feedBoundaryId: reusedBoundaryId, _traceIdx: 3,
    },
    {
      type: 'work_note', text: 'Inspecting the workspace', ownerChatId: 'chat', runId: 'run-proxy',
      turnId: 'reused-turn', noteId: 'provider-note-1', _traceIdx: 4,
    },
    {
      type: 'command', text: 'Second command', ownerChatId: 'chat', runId: 'run-proxy',
      turnId: 'reused-turn', toolCallId: 'provider-tool-1', _traceIdx: 5,
    },
  ]);

  assert.deepEqual(
    ordered.map(log => log.text),
    [
      'First request', 'Inspecting the workspace', 'First command',
      'Second request', 'Inspecting the workspace', 'Second command',
    ],
    'recycled boundary and event IDs must not mix successive Proxy queries',
  );
  const firstBoundaryId = ordered[0]._feedBoundaryId;
  const secondBoundaryId = ordered[3]._feedBoundaryId;
  assert.notEqual(firstBoundaryId, secondBoundaryId, 'each surviving query needs a unique feed boundary');
  assert.equal(ordered[1]._feedBoundaryId, firstBoundaryId);
  assert.equal(ordered[2]._feedBoundaryId, firstBoundaryId);
  assert.equal(ordered[4]._feedBoundaryId, secondBoundaryId);
  assert.equal(ordered[5]._feedBoundaryId, secondBoundaryId);
}

{
  const ordered = orderFeedTimelineLogs([
    { type: 'user_action', id: 'newer', text: 'Newer turn', timestamp: 3_000 },
    { type: 'user_action', id: 'older', text: 'First turn', timestamp: 1_000 },
    { type: 'user_action', id: 'same-time', text: 'Second turn', timestamp: 1_000 },
    { type: 'command', id: 'legacy-event', timestamp: 1_500 },
    { type: 'sub_agent_complete', id: 'legacy-worker', startTime: 500, endTime: 3_500 },
  ]);
  assert.deepEqual(ordered.map(log => log.id), ['older', 'same-time', 'legacy-event', 'newer', 'legacy-worker']);
  assert.equal(ordered[2]._feedBoundaryId, ordered[1]._feedBoundaryId, 'equal timestamps keep the last matching boundary');
  assert.equal(ordered[4]._feedBoundaryId, ordered[3]._feedBoundaryId, 'legacy worker completion is owned by its end time');
}

{
  const queued = { type: 'user_action', turnId: 'queued', _queuedFollowUp: true };
  const admitted = { type: 'user_action', turnId: 'admitted', _queuedFollowUp: true };
  const answer = { type: 'answer', turnId: 'admitted' };
  const cancelled = { type: 'steering_cancelled', steeringId: 'cancelled' };
  const { timeline, pending } = projectSteeringDelivery([queued, admitted, answer, cancelled]);
  assert.deepEqual(pending, []);
  assert.deepEqual(timeline, [{ ...admitted, isSteered: true, _queuedFollowUp: false, _hiddenRecoveredBoundary: undefined }, answer]);
}

assert.equal(isSteeredUserMessage({ type: 'steering_received' }), true);
assert.equal(isSteeredUserMessage({ type: 'user_action', steeringId: 'legacy-steer' }), true);
assert.equal(isSteeredUserMessage({ type: 'user_action', runId: 'steering-turn-legacy' }), true);
assert.equal(isSteeredUserMessage({ type: 'user_action', runId: 'queued_legacy' }), true);
assert.equal(isSteeredUserMessage({ type: 'user_action', runId: 'normal' }), false);

{
  const optimistic = { type: 'user_action', runId: 'queued-draft', _queuedFollowUp: true };
  const admitted = { type: 'user_action', runId: 'queued-draft', _queuedFollowUp: false };
  const merged = mergeUserTurnBoundaries(optimistic, admitted);
  assert.equal(merged._queuedFollowUp, false);
  assert.equal(isSteeredUserMessage(merged), true, 'polling should retain the queued origin of an admitted follow-up');
}

{
  const chatId = 'model-handoff-chat';
  const firstModel = { provider: 'openai', modelId: 'gpt-example' };
  const unusedModel = { provider: 'gemini', modelId: 'gemini-example' };
  const nextModel = { provider: 'anthropic', modelId: 'claude-example' };
  const prompt = (model: typeof firstModel) => ({ type: 'user_action', ownerChatId: chatId,
    selectedModelProvider: model.provider, selectedModelName: model.modelId });
  const usage = (model: typeof firstModel) => ({ type: 'model_usage', ownerChatId: chatId,
    provider: model.provider, model: model.modelId });
  const selection = (model: typeof firstModel) => ({ ...usage(model), type: 'model_selection', source: 'turn-scoped' });
  const answer = { type: 'answer', text: 'A reply', ownerChatId: chatId };
  const liveThought = { type: 'thought_stream', text: 'Checking the request', uiOnly: true, isStreaming: true, ownerChatId: chatId };
  const oldPickerNotice = { type: 'model_handoff', fromModel: 'openai:gpt-example', toModel: 'gemini:gemini-example' };
  const project = (groups: any[][], worker = false) => Array.from(projectChatModelHandoffs(groups, chatId, worker));
  const firstTurn = [[prompt(firstModel)], [answer]];

  assert.deepEqual(project([[oldPickerNotice]]), [], 'picker changes in a fresh chat produce no divider');
  assert.deepEqual(project([[oldPickerNotice], [prompt(nextModel)], [usage(nextModel)]]), [],
    'the first real model run establishes the baseline');
  assert.deepEqual(project([...firstTurn, [oldPickerNotice]]), [], 'an unused pick after an executed turn produces no divider');
  assert.deepEqual(project([...firstTurn, [prompt(firstModel)], [answer]]), [],
    'returning to the model that already ran produces no divider');

  const failedTurn = [[prompt(unusedModel)], [selection(unusedModel), { ...answer, status: 'failed' }]];
  const queuedTurn = [[{ ...prompt(unusedModel), _queuedFollowUp: true }]];
  const admittedNext = [...firstTurn, ...failedTurn, ...queuedTurn, [prompt(nextModel)]];
  const preflight = [selection(nextModel), { ...usage(unusedModel), type: 'context_usage' },
    { ...usage(unusedModel), phase: 'chat_title' }, { ...usage(unusedModel), auxiliaryRuntime: true },
    { ...usage(unusedModel), subAgentId: 'worker' }, { ...usage(unusedModel), ownerChatId: 'another-chat' }];
  assert.deepEqual(project([...admittedNext, preflight]), [], 'preflight, title, worker, and unrelated usage cannot start a handoff');

  const expected = [[5, { fromModel: firstModel, toModel: nextModel }]];
  const streaming = [...admittedNext, [...preflight, liveThought]];
  assert.deepEqual(project(streaming), expected, 'only the model that produced live output appears in the handoff');
  assert.deepEqual(project([...firstTurn, [prompt(unusedModel)], [usage(nextModel)]]),
    [[2, { fromModel: firstModel, toModel: nextModel }]], 'a provider receipt identifies the model that ran');
  const staleLegacyGroups = streaming.map(group => group.map(log => ({ ...log, ownerChatId: undefined })));
  assert.equal(projectChatModelHandoffs(staleLegacyGroups, null, false).size, 0,
    'a fresh composer cannot inherit handoffs from ownerless legacy rows');
  const restored = [...admittedNext, [...preflight, oldPickerNotice, usage(nextModel), usage(nextModel), answer],
    [prompt(nextModel)], [usage(nextModel)]];
  assert.deepEqual(project(restored), expected, 'saved picker changes and replayed usage do not repeat the real handoff');
  assert.deepEqual(project([...restored, [prompt(firstModel)], [usage(firstModel)]]),
    [...expected, [9, { fromModel: nextModel, toModel: firstModel }]], 'a subsequent model run can switch back');

  const workerTurns = [[prompt(firstModel)], [liveThought, { ...selection(unusedModel), source: 'direct-user' }],
    [{ ...prompt(nextModel), requestedModelProvider: unusedModel.provider, requestedModelName: unusedModel.modelId }],
    [liveThought]];
  assert.deepEqual(project(workerTurns, true), [[2, { fromModel: firstModel, toModel: nextModel }]],
    'a live worker uses the applied model for its own turn and skips the unexecuted selection');
}

{
  const chatId = 'native-segmentation-chat';
  const rawTraces: any[] = [];
  let now = 1_700_000_100_000;
  const pushTrace = (event: Record<string, unknown>) => {
    now += 10;
    rawTraces.push({ ownerChatId: chatId, runId: 'run-seg', timestamp: now, ...event });
  };
  const session = createNativeTraceSession('antigravity:native-seg', pushTrace);
  session.beginPass(0);

  session.onThought('Planning multi-phase codebase scan');
  session.onText('I will start by inspecting frontend and runtime files.');
  session.onToolActivity();
  session.traceEvent({ type: 'command', id: 'phase1-cmd', command: 'rg -n "Agent" src/lib', status: 'running', startTime: now + 5 });
  session.traceEvent({ type: 'command', id: 'phase1-cmd', command: 'rg -n "Agent" src/lib', status: 'completed', endTime: now + 15 });

  session.onThought('Switching to direct checks');
  session.onText('Continuing directly without extra subagents.');
  session.traceEvent({ type: 'exploration', id: 'phase2-exp', title: 'Inspect store', status: 'running', startTime: now + 20 });

  session.onText('Here is the final architectural review.');
  // Late completed update from an earlier step must not convert the active final answer.
  session.traceEvent({ type: 'exploration', id: 'phase2-exp', title: 'Inspect store', status: 'completed', endTime: now + 25 });
  session.finalizeAnswer('Here is the final architectural review.');

  const settledRaw = orderFeedTimelineLogs(
    settleFeedTraceLifecycles(rawTraces.map((entry, idx) => ({ ...entry, _traceIdx: idx }))),
  );
  const rawWorkNotes = settledRaw.filter(item => item.type === 'work_note');
  assert.deepEqual(
    rawWorkNotes.map(item => item.text),
    [
      'I will start by inspecting frontend and runtime files.',
      'Continuing directly without extra subagents.',
    ],
    'late completed updates from earlier actions must not turn the final answer into a duplicate work note',
  );

  // Merge repeated live snapshots by id/answerId (matching TaskStore/feed reduction)
  // and verify clean phase-by-phase segmentation without mixed command blocks.
  const reduced = rawTraces.reduce<any[]>((acc, item, idx) => {
    const entry = { ...item, _traceIdx: idx };
    if (entry.type === 'answer_cancel') {
      const targetIdx = acc.findIndex(row => row.type === 'answer' && row.answerId === entry.answerId);
      if (targetIdx >= 0 && entry.replacementNoteId) {
        acc[targetIdx] = {
          ...acc[targetIdx],
          type: 'work_note',
          noteId: entry.replacementNoteId,
          text: entry.replacementText,
          isStreaming: false,
          isLiveTyping: false,
          streamState: 'closed',
          status: 'completed',
        };
      }
      return acc;
    }
    if (entry.type === 'work_note' && entry.noteId) {
      const existing = acc.findIndex(row => row.type === 'work_note' && row.noteId === entry.noteId);
      if (existing >= 0) {
        acc[existing] = { ...acc[existing], ...entry, _traceIdx: acc[existing]._traceIdx };
        return acc;
      }
    }
    if (entry.id && ['command', 'exploration'].includes(entry.type)) {
      const existing = acc.findIndex(row => row.type === entry.type && row.id === entry.id);
      if (existing >= 0) {
        acc[existing] = { ...acc[existing], ...entry, _traceIdx: acc[existing]._traceIdx };
        return acc;
      }
    }
    if (entry.type === 'answer' && entry.answerId) {
      const existing = acc.findIndex(row => row.type === 'answer' && row.answerId === entry.answerId);
      if (existing >= 0) {
        acc[existing] = { ...acc[existing], ...entry, _traceIdx: acc[existing]._traceIdx };
        return acc;
      }
    }
    acc.push(entry);
    return acc;
  }, []);

  const settled = orderFeedTimelineLogs(settleFeedTraceLifecycles(reduced));
  const visibleSequence = settled
    .filter(item => item.type !== 'thought_stream')
    .map(item => ({ type: item.type, id: item.id, text: item.text }));

  assert.deepEqual(visibleSequence, [
    { type: 'work_note', id: undefined, text: 'I will start by inspecting frontend and runtime files.' },
    { type: 'command', id: 'phase1-cmd', text: undefined },
    { type: 'work_note', id: undefined, text: 'Continuing directly without extra subagents.' },
    { type: 'exploration', id: 'phase2-exp', text: undefined },
    { type: 'answer', id: undefined, text: 'Here is the final architectural review.' },
  ]);
  const answers = settled.filter(item => item.type === 'answer');
  assert.equal(answers.length, 1);
  assert.equal(answers[0].final, true);
  assert.equal(settled.some(item => item.type === 'thought_stream' && item.streamState !== 'closed'), false);

  const staleCompletionOut = settleFeedTraceLifecycles([
    { type: 'exploration', id: 'exp-1', status: 'running', ownerChatId: chatId, _traceIdx: 0 },
    { type: 'answer', answerId: 'ans-1', text: 'Final answer body.', isStreaming: true, streamState: 'open', ownerChatId: chatId, _traceIdx: 1 },
    { type: 'exploration', id: 'exp-1', status: 'completed', ownerChatId: chatId, _traceIdx: 2 },
    { type: 'answer', answerId: 'ans-1', text: 'Final answer body.', isStreaming: false, streamState: 'closed', final: true, ownerChatId: chatId, _traceIdx: 3 },
  ]);
  assert.equal(
    staleCompletionOut.some(row => row.type === 'work_note'),
    false,
    'a completed action started before an answer must not turn the streaming final answer into a work note',
  );
}

console.log('Chat feed lifecycle integration checks passed.');
