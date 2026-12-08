import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { parseJsonLines } from '../src/lib/imports/parsers';
import { IMPORT_PRESENTATION_VERSION } from '../src/lib/imports/presentation';

async function main(): Promise<void> {
  // 1. Parser extracts latest model, thinking level, and fast tier across session records.
  {
    const warnings: string[] = [];
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-05T10:00:00.000Z',
        payload: { id: 'session-model-track', cwd: os.tmpdir(), model: 'gpt-6-luna', effort: 'medium', service_tier: 'default' },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-05T10:00:01.000Z',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: {
            model: 'gpt-6.2-sol',
            reasoning_effort: 'xhigh',
            service_tier: 'priority',
            collaboration_mode: { mode: 'default', settings: { model: 'gpt-6.2-sol', reasoning_effort: 'xhigh' } },
          },
        },
      }),
      JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-05T10:00:02.000Z',
        // turn_context often omits service_tier; priority speed from thread_settings_applied must stay intact.
        payload: { model: 'gpt-6.2-sol', effort: 'max' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-05T10:00:03.000Z',
        payload: { type: 'message', id: 'u1', role: 'user', content: [{ type: 'input_text', text: 'Check this module' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-05T10:00:04.000Z',
        payload: { type: 'message', id: 'a1', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
      }),
    ].join('\n');

    const [item] = parseJsonLines('codex', lines, 'rollout-session-model-track.jsonl', 1796000000000, warnings);
    assert.ok(item);
    assert.equal(warnings.length, 0);
    assert.equal(item.sourceModel, 'gpt-6.2-sol');
    assert.equal(item.sourceThinkingLevel, 'max');
    assert.equal(item.sourceFast, true);
  }

  // 2. Subsequent speed/thinking changes override earlier values, including turning fast off and thinking off/minimal.
  {
    const warnings: string[] = [];
    const lines = [
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-05T11:00:00.000Z',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: { model: 'gpt-6.2-astra', reasoning_effort: 'high', service_tier: 'priority' },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-05T11:00:01.000Z',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: { model: 'gpt-5.4-mini', reasoning_effort: 'none', service_tier: 'default' },
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-05T11:00:02.000Z',
        payload: { type: 'message', id: 'u1', role: 'user', content: [{ type: 'input_text', text: 'Quick check' }] },
      }),
    ].join('\n');

    const [item] = parseJsonLines('codex', lines, 'rollout-reset-tier.jsonl', 1796000001000, warnings);
    assert.ok(item);
    assert.equal(item.sourceModel, 'gpt-5.4-mini');
    assert.equal(item.sourceThinkingLevel, 'off');
    assert.equal(item.sourceFast, false);
  }

  // 3. Minimal thinking level and omission of service_tier default fast to false.
  {
    const warnings: string[] = [];
    const lines = [
      JSON.stringify({
        type: 'turn_context',
        timestamp: '2026-12-05T12:00:00.000Z',
        payload: { model: 'gpt-5', effort: 'minimal' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-05T12:00:01.000Z',
        payload: { type: 'message', id: 'u1', role: 'user', content: [{ type: 'input_text', text: 'Minimal test' }] },
      }),
    ].join('\n');
    const [item] = parseJsonLines('codex', lines, 'rollout-minimal.jsonl', 1796000002000, warnings);
    assert.ok(item);
    assert.equal(item.sourceModel, 'gpt-5');
    assert.equal(item.sourceThinkingLevel, 'minimal');
    assert.equal(item.sourceFast, false);
  }

  // 4. Import pipeline persists source settings, summary listing retains importedFrom, and repair backfills older imports.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eterx-import-settings-'));
  const dataRoot = path.join(root, 'data');
  const workspaceRoot = path.join(root, 'workspace');
  const sourceRoot = path.join(root, 'source-root');
  process.env.ETERX_DATA_DIR = dataRoot;
  process.env.ETERX_WORKSPACE_ROOT = workspaceRoot;

  try {
    const sessionUuid = '01a246ac-0c93-75c1-877d-a6412d83cab7';
    const sessionFile = path.join(sourceRoot, 'sessions', '2026', '12', '05', `rollout-2026-12-05T20-16-51-${sessionUuid}.jsonl`);
    await fs.outputFile(sessionFile, [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-05T14:46:56.000Z',
        payload: { id: sessionUuid, cwd: workspaceRoot },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-05T14:46:57.000Z',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: { model: 'gpt-6.2-sol', reasoning_effort: 'high', service_tier: 'priority' },
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-05T14:46:58.000Z',
        payload: { type: 'message', id: 'u1', role: 'user', content: [{ type: 'input_text', text: 'Inspect import metadata' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-05T14:46:59.000Z',
        payload: { type: 'message', id: 'a1', role: 'assistant', content: [{ type: 'output_text', text: 'Inspected.' }] },
      }),
    ].join('\n'));
    await fs.ensureDir(workspaceRoot);

    const [{ applyImport, getImportJob, getImportStatus, scanImport }, { loadChatHistory, loadChatSnapshot, saveChatSnapshot, summarizeChatForListing }] = await Promise.all([
      import('../src/lib/imports/service'),
      import('../src/lib/chat-store'),
    ]);

    const scanJob = scanImport('codex', [sourceRoot]);
    let finishedScan = getImportJob(scanJob.id);
    while (finishedScan?.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 25));
      finishedScan = getImportJob(scanJob.id);
    }
    assert.equal(finishedScan?.status, 'complete');
    assert.ok(finishedScan?.preview?.id);

    const importJob = applyImport(finishedScan.preview.id, {
      chats: true, instructions: false, skills: false, agents: false, mcp: false, chatIds: null,
    });
    let finishedImport = getImportJob(importJob.id);
    while (finishedImport?.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 25));
      finishedImport = getImportJob(importJob.id);
    }
    assert.equal(finishedImport?.status, 'complete');
    assert.equal(finishedImport?.report?.created, 1);

    const importedId = finishedImport.report!.chatIds[0];
    const snapshot = await loadChatSnapshot();
    const importedChat = (snapshot.chats as any[]).find(chat => chat.id === importedId);
    assert.ok(importedChat);
    assert.equal(importedChat.importPresentationVersion, IMPORT_PRESENTATION_VERSION);
    assert.equal(importedChat.importOrigin.sourceModel, 'gpt-6.2-sol');
    assert.equal(importedChat.importOrigin.sourceThinkingLevel, 'high');
    assert.equal(importedChat.importOrigin.sourceFast, true);

    const summarized = summarizeChatForListing(importedChat);
    assert.equal(summarized.importOrigin.sourceModel, 'gpt-6.2-sol');
    const summaryBoundary = summarized.traceLogs.findLast((log: any) => log.type === 'user_action');
    assert.equal(summaryBoundary?.importedFrom, 'codex');

    // Simulate an older import snapshot missing sourceModel/sourceThinkingLevel/sourceFast
    // and ensure repairPreviousImport backfills it while keeping local continuations.
    const downgradedChat = {
      ...importedChat,
      importPresentationVersion: IMPORT_PRESENTATION_VERSION - 1,
      importOrigin: {
        provider: 'codex',
        sourceId: sessionUuid,
        importedAt: importedChat.importOrigin.importedAt,
        syncedAt: importedChat.importOrigin.syncedAt,
        sourceUpdatedAt: importedChat.importOrigin.sourceUpdatedAt,
        sourceTitle: importedChat.importOrigin.sourceTitle,
        sourceWorkspace: workspaceRoot,
      },
      traceLogs: [
        ...importedChat.traceLogs,
        { id: 'local-u2', type: 'user_action', text: 'Follow up locally', timestamp: Date.now() },
      ],
    };
    await saveChatSnapshot([downgradedChat], snapshot.savedAt + 10);
    delete (globalThis as any).__eterxImports?.repairAttempted;

    const status = await getImportStatus();
    if (status.activeJob) {
      let repairJob = getImportJob(status.activeJob.id);
      while (repairJob?.status === 'running') {
        await new Promise(resolve => setTimeout(resolve, 25));
        repairJob = getImportJob(status.activeJob.id);
      }
      assert.equal(repairJob?.status, 'complete');
    }

    const { update: repairedSummary } = await loadChatHistory(undefined, { summary: true });
    const repairedChatSummary = (repairedSummary.chats as any[]).find(chat => chat.id === importedId);
    assert.equal(repairedChatSummary.importPresentationVersion, IMPORT_PRESENTATION_VERSION);
    assert.equal(repairedChatSummary.importOrigin.sourceModel, 'gpt-6.2-sol');
    assert.equal(repairedChatSummary.importOrigin.sourceThinkingLevel, 'high');
    assert.equal(repairedChatSummary.importOrigin.sourceFast, true);
    assert.equal(
      repairedChatSummary.traceLogs.findLast((log: any) => log.type === 'user_action')?.importedFrom,
      undefined,
      'local continuation user boundary must stay distinguishable from imported boundaries in summary listing',
    );

    console.log('Import source settings integration checks passed.');
  } finally {
    await fs.rm(root, { recursive: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
