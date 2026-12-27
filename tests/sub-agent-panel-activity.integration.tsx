import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getToolDisplayLabel, normalizeToolTraceText } from '../src/lib/agent/tool-trace';
import {
  applyTraceToSubAgentTracker,
  clearAgentLiveAction,
  clearSubAgentActivityTracker,
  createSubAgentActivityTracker,
  formatSubAgentLiveAction,
  normalizeSubAgentLiveActionText,
  updateAgentLiveAction,
} from '../src/lib/sub-agent-live-action';

const moduleLoader = Module as typeof Module & {
  _extensions: Record<string, (module: NodeModule, filename: string) => void>;
};
const cssModuleStub = { cursorLight: 'cursorLight', cursorDark: 'cursorDark' };
moduleLoader._extensions['.css'] = module => {
  module.exports = { __esModule: true, default: cssModuleStub, ...cssModuleStub };
};

async function main() {
  const { AgentRow, resolveSubAgentRowLiveDetail } = await import('../src/components/chat/workspace-sub-agents');

// 1. All raw tool identifiers normalize to clean live labels without leaking snake_case or prefixes.
const expectedToolLabels: Array<[string, string]> = [
  ['workspace_run_command', 'Running command'],
  ['functions.workspace_run_command', 'Running command'],
  ['default_api:exec_command', 'Running command'],
  ['run_terminal_command', 'Running command'],
  ['manage_terminal_task', 'Managing process'],
  ['write_stdin', 'Sending input'],
  ['workspace_edit_file', 'Editing file'],
  ['write_file', 'Writing file'],
  ['create_file', 'Creating file'],
  ['delete_file', 'Deleting file'],
  ['apply_patch', 'Applying patch'],
  ['read_file', 'Reading file'],
  ['search_codebase', 'Searching codebase'],
  ['code_intelligence', 'Analyzing code'],
  ['git_operations', 'Running Git operation'],
  ['db_query', 'Querying database'],
  ['web_search', 'Searching the web'],
  ['web_fetch', 'Reading web sources'],
  ['deep_research', 'Researching the web'],
  ['crawl_website', 'Exploring website'],
  ['map_website', 'Mapping website'],
  ['browser_control', 'Using browser'],
  ['computer', 'Using computer'],
  ['screenshot_capture', 'Taking screenshot'],
  ['desktop_notification', 'Sending notification'],
  ['image_generator', 'Generating image'],
  ['video_generator', 'Generating video'],
  ['task_decomposer', 'Preparing plan'],
  ['task_checkpoint', 'Updating plan'],
  ['spawn_sub_agent', 'Managing agent work'],
  ['agent_communicate', 'Messaging agent'],
  ['ask_user', 'Waiting for input'],
  ['wait_timer', 'Waiting'],
  ['scheduled_tasks', 'Managing schedule'],
  ['context_memory', 'Checking memory'],
  ['get_skill_guidelines', 'Reading skill guide'],
  ['gateway_bridge', 'Using Gateway service'],
  ['connector_mcp', 'Using connected service'],
  ['channel_agent', 'Managing channel'],
  ['mcp__eterx__workspace_run_command', 'Running command'],
  ['mcp__playwright__browser_click', 'Using browser'],
  ['mcp__github__search_repositories', 'Github: Search repositories'],
];

for (const [toolName, expected] of expectedToolLabels) {
  assert.equal(getToolDisplayLabel(toolName), expected, `Expected clean label for ${toolName}`);
  assert.equal(normalizeToolTraceText(toolName), expected, `Expected normalized trace text for ${toolName}`);
  assert.equal(
    formatSubAgentLiveAction({ type: 'tool_call', toolName, isStreaming: true }),
    expected,
    `Expected live action label for ${toolName}`,
  );
  assert.doesNotMatch(expected, /workspace_|mcp__|functions\./, `Label ${expected} must not leak raw tool names`);
}

// 2. console_output, file_preview, web activity, and tool_result_preview behavior.
assert.equal(
  formatSubAgentLiveAction({ type: 'console_output', toolName: 'workspace_run_command', isStreaming: true, streamState: 'open' }),
  'Running command',
);
assert.equal(
  formatSubAgentLiveAction({ type: 'console_output', toolName: 'workspace_run_command', isStreaming: false, streamState: 'closed' }),
  undefined,
);
assert.equal(
  formatSubAgentLiveAction({ type: 'file_preview', toolName: 'workspace_edit_file', action: 'create', isStreaming: true, streamState: 'open' }),
  'Creating file',
);
assert.equal(
  formatSubAgentLiveAction({ type: 'file_preview', toolName: 'workspace_edit_file', action: 'delete', isStreaming: true, streamState: 'open' }),
  'Deleting file',
);
assert.equal(
  formatSubAgentLiveAction({ type: 'file_preview', toolName: 'workspace_edit_file', action: 'edit', isStreaming: false, streamState: 'closed' }),
  undefined,
);
assert.equal(
  formatSubAgentLiveAction({ type: 'tool_result_preview', toolName: 'workspace_run_command' }),
  undefined,
  'tool_result_preview must never be formatted as an active running action',
);
assert.equal(
  formatSubAgentLiveAction({ type: 'exploration', toolName: 'web_search', toolArgs: { action: 'research' }, isStreaming: true }),
  'Researching the web',
);
assert.equal(normalizeToolTraceText('Running bash'), 'Running command');
assert.equal(normalizeToolTraceText('Inspecting my computer'), 'Inspecting my computer');

// 3. Open thought_stream maps to "Thinking" regardless of raw prose and clears when closed.
assert.equal(
  formatSubAgentLiveAction({
    type: 'thought_stream',
    isStreaming: true,
    streamState: 'open',
    text: 'I need to inspect src/app/page.tsx and verify all edge cases.',
  }),
  'Thinking',
);
assert.equal(
  formatSubAgentLiveAction({
    type: 'thought_stream',
    isStreaming: false,
    streamState: 'closed',
    final: true,
    text: 'Finished reasoning.',
  }),
  undefined,
);

// 4. Lifecycle tracking clears stale actions when tools finish, pause, stop, or complete.
const agentState: any = { id: 'sub-1', name: 'UI-Review', status: 'working', currentAction: undefined };

updateAgentLiveAction(agentState, {
  type: 'thought_stream',
  isStreaming: true,
  streamState: 'open',
  text: 'Planning checks...',
});
assert.equal(agentState.currentAction, 'Thinking');

updateAgentLiveAction(agentState, {
  type: 'command',
  id: 'cmd-1',
  toolName: 'workspace_run_command',
  isStreaming: true,
});
assert.equal(agentState.currentAction, 'Running command');

// Settling via unpaired tool_result_preview clears the active command cleanly.
updateAgentLiveAction(agentState, {
  type: 'tool_result_preview',
  id: 'trp-1',
  toolName: 'workspace_run_command',
});
assert.equal(agentState.currentAction, undefined);

// Poll noise and status strings never leak; clean tool progress still shows while active unless a direct tool is open.
updateAgentLiveAction(agentState, {
  type: 'sub_agent_action',
  _teamPollSignature: 'poll-1',
  text: 'Working...',
});
assert.equal(agentState.currentAction, undefined);

updateAgentLiveAction(agentState, {
  type: 'sub_agent_action',
  _teamPollSignature: 'poll-2',
  text: 'workspace_run_command',
});
assert.equal(agentState.currentAction, 'Running command');

agentState.status = 'closed';
clearAgentLiveAction(agentState);
assert.equal(agentState.currentAction, undefined);

// Concurrent tool calls settle independently by call id.
const tracker = createSubAgentActivityTracker();
assert.equal(
  applyTraceToSubAgentTracker(tracker, { type: 'tool_call', toolCallId: 'tc-1', toolName: 'web_search', isStreaming: true }, 'working'),
  'Searching the web',
);
assert.equal(
  applyTraceToSubAgentTracker(tracker, { type: 'tool_call', toolCallId: 'tc-2', toolName: 'workspace_edit_file', isStreaming: true }, 'working'),
  'Editing file',
);
assert.equal(
  applyTraceToSubAgentTracker(tracker, { type: 'tool_call', toolCallId: 'tc-2', toolName: 'workspace_edit_file', isStreaming: false, status: 'completed' }, 'working'),
  'Searching the web',
);
assert.equal(
  applyTraceToSubAgentTracker(tracker, { type: 'tool_result_preview', toolCallId: 'tc-1', toolName: 'web_search' }, 'working'),
  undefined,
);
clearSubAgentActivityTracker(tracker);

// 5. Noise filter rejects status labels and long sentences.
for (const noisy of ['Working...', 'Done', 'Idle', 'Stopped', 'Stopped by user', 'Closed by main control', 'Starting execution...', 'A very long multi-word sentence explaining everything the agent wants to do next in the repository']) {
  assert.equal(normalizeSubAgentLiveActionText(noisy), undefined, `Expected noise filtered for: ${noisy}`);
}

// 6. Inactive / idle / stopped rows hide the live action detail completely, never falling back to task or status.
for (const status of ['closed', 'cancelled', 'stopped', 'completed', 'done', 'paused', 'error', 'failed', 'blocked', 'idle', 'queued', 'planned', 'waiting']) {
  assert.equal(
    resolveSubAgentRowLiveDetail({ status, currentAction: 'workspace_run_command' }),
    undefined,
    `Expected hidden live action detail for status=${status}`,
  );
}
assert.equal(resolveSubAgentRowLiveDetail({ status: 'working', currentAction: 'workspace_run_command' }), 'Running command');
assert.equal(resolveSubAgentRowLiveDetail({ status: 'running', currentAction: 'Thinking' }), 'Thinking');

// 7. Rendered AgentRow HTML uses ActivityShimmer for active actions and omits detail row when idle/stopped.
const activeThinkingDetail = resolveSubAgentRowLiveDetail({ status: 'working', currentAction: 'Thinking' });
const activeThinkingHtml = renderToStaticMarkup(
  <AgentRow
    name="UI-Review"
    detail={activeThinkingDetail}
    live={Boolean(activeThinkingDetail)}
    status="working"
    selected={false}
    icon={<span />}
    onSelect={() => {}}
  />,
);
assert.match(activeThinkingHtml, /eterx-activity-shimmer/);
assert.match(activeThinkingHtml, />Thinking</);

const activeCommandDetail = resolveSubAgentRowLiveDetail({ status: 'working', currentAction: 'workspace_run_command' });
const activeCommandHtml = renderToStaticMarkup(
  <AgentRow
    name="Architecture-Review"
    detail={activeCommandDetail}
    live={Boolean(activeCommandDetail)}
    status="working"
    selected={false}
    icon={<span />}
    onSelect={() => {}}
  />,
);
assert.match(activeCommandHtml, /eterx-activity-shimmer/);
assert.match(activeCommandHtml, />Running command</);
assert.doesNotMatch(activeCommandHtml, /workspace_run_command/);

const stoppedDetail = resolveSubAgentRowLiveDetail({ status: 'closed', currentAction: 'workspace_run_command' });
const stoppedHtml = renderToStaticMarkup(
  <AgentRow
    name="Workflow-Review"
    detail={stoppedDetail}
    live={Boolean(stoppedDetail)}
    status="closed"
    selected={false}
    icon={<span />}
    onSelect={() => {}}
  />,
);
assert.doesNotMatch(stoppedHtml, /eterx-workspace-agent-detail/);
assert.doesNotMatch(stoppedHtml, /eterx-activity-shimmer/);
assert.doesNotMatch(stoppedHtml, /workspace_run_command/);

// Main chat row stays static without shimmer.
const mainChatHtml = renderToStaticMarkup(
  <AgentRow
    name="Main chat"
    detail="Code Review Discussion"
    live={false}
    status="working"
    selected
    icon={<span />}
    onSelect={() => {}}
  />,
);
assert.match(mainChatHtml, /eterx-workspace-agent-detail/);
assert.match(mainChatHtml, />Code Review Discussion</);
assert.doesNotMatch(mainChatHtml, /eterx-activity-shimmer/);

// 8. CSS defines matching chat-feed live shimmer theme variables and ellipsis class.
const sideWorkspaceCss = fs.readFileSync(path.join(process.cwd(), 'src/app/side-workspace.css'), 'utf8');
assert.match(sideWorkspaceCss, /--activity-live-ink:\s*#a7a8a4/);
assert.match(sideWorkspaceCss, /--activity-live-highlight:\s*#e8e9e6/);
assert.match(sideWorkspaceCss, /:root\[data-theme="light"\]\s+\.eterx-workspace-agents/);
assert.match(sideWorkspaceCss, /\.eterx-workspace-agent-detail-shimmer/);

console.log('sub-agent-panel-activity integration checks passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
