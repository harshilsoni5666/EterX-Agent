import assert from 'node:assert/strict';
import { globalToolRegistry } from '../src/lib/agent/tools/registry';
import { normalizeRegistryToolArgs, validateRegistryToolArgs } from '../src/lib/agent/tools/tool-args';
import '../src/lib/agent/tools';
import {
  buildSubAgentPinnedContext,
  normalizeSubAgentRuntimeSettings,
} from '../src/lib/agent/sub-agent-settings';

function testFullSurfacePreservesEveryRealTool(): void {
  const expectedTools = [
    'workspace_edit_file',
    'workspace_run_command',
    'spawn_sub_agent',
    'web_search',
    'preview_open', 'preview_snapshot', 'preview_act',
    'scheduled_tasks',
  ];
  const tools = globalToolRegistry.getAllTools();
  const names = tools.map(tool => tool.name);
  assert.ok(!names.includes('browser_control'));
  assert.equal(new Set(names).size, names.length, 'the curated registry must not contain duplicate tool names');
  for (const name of expectedTools) {
    assert.ok(names.includes(name), `curated registry should expose ${name}`);
  }

  const declarations = globalToolRegistry.getGeminiFunctionDeclarations();
  assert.deepEqual(
    declarations.map(declaration => declaration.name),
    names,
    'the schema declaration surface must preserve every registered tool in order',
  );
  for (const declaration of declarations) {
    assert.equal(declaration.parameters.type, 'object');
    assert.equal(typeof declaration.description, 'string');
  }

  assert.equal(globalToolRegistry.getFunctionDeclaration('workspace_edit_file')?.name, 'workspace_edit_file');
  assert.equal(globalToolRegistry.getFunctionDeclaration('missing_tool'), undefined);
}

function testSettingsRelayIsFreshAndBounded(): void {
  const settings = normalizeSubAgentRuntimeSettings({
    autoSubAgents: false,
    maxSubAgents: 2.9,
    maxRetries: 99,
  });
  assert.deepEqual(buildSubAgentPinnedContext(settings), {
    disableSubAgents: true,
    allowAgentSpawning: false,
    maxSubAgents: 2,
    maxRetries: 3,
  });

  const enabled = normalizeSubAgentRuntimeSettings({
    autoSubAgents: true,
    maxSubAgents: 3,
    maxRetries: 1,
  });
  assert.deepEqual(buildSubAgentPinnedContext(enabled), {
    disableSubAgents: false,
    allowAgentSpawning: true,
    maxSubAgents: 3,
    maxRetries: 1,
  });
}

function testDeclarationsDescribeAcceptedInput(): void {
  const search = globalToolRegistry.getFunctionDeclaration('web_search')!;
  assert.ok(!search.parameters.required?.includes('action'), 'tools with a default accept an omitted argument');
  assert.equal(search.parameters.properties.action.default, 'search');

  const connector = globalToolRegistry.getFunctionDeclaration('connector_mcp')!;
  assert.ok(connector.parameters.required.includes('action'), 'fields without a default stay required');

  const result = validateRegistryToolArgs(globalToolRegistry.getTool('web_search')!, { query: 'documentation', action: null });
  assert.equal(result.success, true);
  assert.equal(result.args.action, 'search');
}

function testMalformedArgumentsAreNotTreatedAsMissing(): void {
  const tool = globalToolRegistry.getTool('wait_timer')!;
  for (const args of ['{"seconds":', '[]', 42, false]) {
    const normalized = normalizeRegistryToolArgs(tool.name, args);
    assert.equal(validateRegistryToolArgs(tool, normalized).success, false);
  }

  assert.equal(validateRegistryToolArgs(tool, undefined).success, true);
  assert.deepEqual(validateRegistryToolArgs(tool, '{"seconds":2}').args, { seconds: 2 });
}

function testInvalidWorkspaceEditTargetsRejectTheEntireBatch(): void {
  const tool = globalToolRegistry.getTool('workspace_edit_file')!;
  assert.equal(validateRegistryToolArgs(tool, { files: { 'a.txt': 'new text', 'b.txt': 42 } }).success, false);
  assert.equal(validateRegistryToolArgs(tool, { filename: 'a.txt', delete: true, files: [null] }).success, false);
  assert.equal(validateRegistryToolArgs(tool, { files: { 'a.txt': 'new text', 'b.txt': 'other text' } }).success, true);
}

testFullSurfacePreservesEveryRealTool();
testSettingsRelayIsFreshAndBounded();
testDeclarationsDescribeAcceptedInput();
testMalformedArgumentsAreNotTreatedAsMissing();
testInvalidWorkspaceEditTargetsRejectTheEntireBatch();
console.log('tool schema registry integration tests passed');
