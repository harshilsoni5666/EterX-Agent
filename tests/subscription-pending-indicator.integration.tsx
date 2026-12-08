import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SUBSCRIPTION_PROVIDER_NAMES, type SubscriptionProvider } from '../src/lib/native-provider-contract';
import { projectSubAgentFeed } from '../src/lib/sub-agent-feed';
import {
  getSubscriptionStartingLabel,
  resolveStartupPromptGroupIndex,
  resolveTurnSubscriptionProvider,
} from '../src/lib/subscription-pending';

// Allow TSX server rendering of UI components that import CSS Modules.
const moduleLoader = Module as typeof Module & {
  _extensions: Record<string, (module: NodeModule, filename: string) => void>;
};
const cssModuleStub = { cursorLight: 'cursorLight', cursorDark: 'cursorDark' };
moduleLoader._extensions['.css'] = module => {
  module.exports = { __esModule: true, default: cssModuleStub, ...cssModuleStub };
};

async function main() {
  const { LivePendingIndicator } = await import('../src/components/chat/live-pending-indicator');
  const { ThinkingProcess } = await import('../src/components/chat/thought-sequence');

  // 1. Startup group resolution strictly selects the first visible user prompt's assistant slot.
  const turn1 = { id: 'u1', type: 'user_action', text: 'First prompt', selectedModelProvider: 'antigravity' };
  const turn2 = { id: 'u2', type: 'user_action', text: 'Second prompt', selectedModelProvider: 'antigravity' };
  const steer = { id: 's1', type: 'steering_received', text: 'Steer first prompt', runId: 'run-1' };

  assert.equal(resolveStartupPromptGroupIndex([[turn1], []]), 1);
  assert.equal(
    resolveStartupPromptGroupIndex([[turn1], [{ type: 'answer', text: 'Done' }], [turn2], []]),
    1,
    'second prompt must never reclaim the startup indicator slot',
  );
  assert.equal(
    resolveStartupPromptGroupIndex([[turn1], [], [steer], []]),
    1,
    'steering must never receive the startup indicator slot',
  );
  assert.equal(
    resolveStartupPromptGroupIndex([
      [{ type: 'user_action', text: '', _recoveredBoundary: true, _hiddenRecoveredBoundary: true }],
      [{ type: 'work_note', text: 'Recovered preamble' }],
      [turn1],
      [],
    ]),
    3,
    'hidden recovered boundaries must not steal the first visible prompt slot',
  );
  assert.equal(
    resolveStartupPromptGroupIndex([[{ type: 'user_action', text: '' }], [turn1], []]),
    2,
    'empty boundary placeholders must not steal the first visible prompt slot',
  );

  // 2. Provider resolution honors every subscription provider and stays scoped to the first prompt.
  const providers: SubscriptionProvider[] = ['codex', 'antigravity', 'cursor', 'grok-build', 'claude-code'];
  for (const provider of providers) {
    const resolved = resolveTurnSubscriptionProvider({
      isStartupGroup: true,
      boundary: { type: 'user_action', text: 'Hello', selectedModelProvider: provider },
      fallbackModelSelection: 'openai:gpt-5',
    });
    assert.equal(resolved, provider);
    assert.equal(getSubscriptionStartingLabel(provider), `Starting ${SUBSCRIPTION_PROVIDER_NAMES[provider]}`);

    assert.equal(
      resolveTurnSubscriptionProvider({
        isStartupGroup: false,
        boundary: { type: 'user_action', text: 'Follow-up', selectedModelProvider: provider },
        fallbackModelSelection: `${provider}:default`,
      }),
      undefined,
      `later turns must never show startup label for ${provider}`,
    );
  }

  // Non-subscription API providers never produce a subscription startup provider.
  assert.equal(
    resolveTurnSubscriptionProvider({
      isStartupGroup: true,
      boundary: { type: 'user_action', text: 'Hi', selectedModelProvider: 'openai', modelSelection: 'openai:gpt-5' },
      fallbackModelSelection: 'antigravity:claude-sonnet',
    }),
    undefined,
  );

  // Auxiliary traces (like title generation) never override the startup provider.
  assert.equal(
    resolveTurnSubscriptionProvider({
      isStartupGroup: true,
      boundary: { type: 'user_action', text: 'Hi' },
      group: [
        { type: 'model_selection', provider: 'gemini', model: 'gemini-2.5-flash', auxiliaryRuntime: true },
        { type: 'model_usage', provider: 'gemini', model: 'gemini-2.5-flash', phase: 'chat_title' },
        { type: 'model_selection', provider: 'codex', model: 'gpt-5.3-codex' },
      ],
    }),
    'codex',
  );

  // Live voice sessions never display subscription startup placeholders.
  assert.equal(
    resolveTurnSubscriptionProvider({
      isStartupGroup: true,
      boundary: { type: 'user_action', text: 'Voice', isLive: true },
      fallbackModelSelection: 'antigravity:claude-sonnet',
    }),
    undefined,
  );

  // 3. Subagent spawn metadata preserves the worker's subscription provider on its synthetic boundary.
  const subFeed = projectSubAgentFeed(
    [
      {
        type: 'sub_agent_spawn',
        subAgentId: 'worker-1',
        subAgent: 'Researcher',
        task: 'Inspect workspace',
        selectedModelProvider: 'claude-code',
        selectedModelName: 'claude-sonnet-4-6',
        timestamp: 1000,
      },
    ],
    { id: 'worker-1', name: 'Researcher', task: 'Inspect workspace', startedAt: 1000 },
    'chat-1',
  );
  assert.equal(subFeed[0]?.type, 'user_action');
  assert.equal(subFeed[0]?.selectedModelProvider, 'claude-code');
  assert.equal(
    resolveTurnSubscriptionProvider({ isStartupGroup: true, boundary: subFeed[0] }),
    'claude-code',
  );

  // 4. Rendered markup matches existing pending indicator sizing/shimmer and swaps cleanly per provider.
  const workingHtml = renderToStaticMarkup(<LivePendingIndicator />);
  assert.match(workingHtml, /eterx-live-working-indicator/);
  assert.match(workingHtml, /eterx-activity-shimmer/);
  assert.match(workingHtml, /eterx-thinking-shimmer/);
  assert.match(workingHtml, /text-\[15px\]/);
  assert.match(workingHtml, />Working</);
  assert.doesNotMatch(workingHtml, /eterx-live-working-icon/);

  for (const provider of providers) {
    const html = renderToStaticMarkup(<LivePendingIndicator subscriptionProvider={provider} />);
    const expectedLabel = `Starting ${SUBSCRIPTION_PROVIDER_NAMES[provider]}`;
    assert.match(html, /eterx-live-working-indicator/);
    assert.match(html, /eterx-live-working-icon/);
    assert.match(html, /eterx-model-provider-icon/);
    assert.match(html, /eterx-activity-shimmer/);
    assert.match(html, /eterx-thinking-shimmer/);
    assert.match(html, /text-\[15px\]/);
    assert.ok(html.includes(`>${expectedLabel}<`), `expected label ${expectedLabel}`);
  }

  // 5. ThinkingProcess clears the subscription startup placeholder once real-time traces arrive.
  const pendingHtml = renderToStaticMarkup(
    <ThinkingProcess
      logs={[]}
      isThinking
      isLast
      showLiveIndicator
      showInitialPendingIndicator
      subscriptionProvider="antigravity"
    />,
  );
  assert.ok(pendingHtml.includes('Starting Antigravity'));

  const emptyThoughtShellHtml = renderToStaticMarkup(
    <ThinkingProcess
      logs={[{ type: 'thought_stream', text: '   ', uiOnly: true, isStreaming: true, streamState: 'open' }]}
      isThinking
      isLast
      showLiveIndicator
      showInitialPendingIndicator
      subscriptionProvider="antigravity"
    />,
  );
  assert.ok(
    emptyThoughtShellHtml.includes('Starting Antigravity'),
    'empty reasoning shell must not clear the startup placeholder prematurely',
  );

  const liveThoughtHtml = renderToStaticMarkup(
    <ThinkingProcess
      logs={[{ type: 'thought_stream', text: 'Inspecting project files.', uiOnly: true, isStreaming: true, streamState: 'open' }]}
      isThinking
      isLast
      showLiveIndicator
      showInitialPendingIndicator
      subscriptionProvider="antigravity"
    />,
  );
  assert.ok(!liveThoughtHtml.includes('Starting Antigravity'), 'live reasoning must replace startup placeholder');

  const liveNoteHtml = renderToStaticMarkup(
    <ThinkingProcess
      logs={[{ type: 'work_note', text: 'Checking the layout.' }]}
      isThinking
      isLast
      showLiveIndicator
      showInitialPendingIndicator
      subscriptionProvider="antigravity"
    />,
  );
  assert.ok(!liveNoteHtml.includes('Starting Antigravity'), 'work note must replace startup placeholder');

  // 6. CSS defines adaptive monochrome icon contrast and compressed sizing.
  const activityFeedCss = fs.readFileSync(path.join(process.cwd(), 'src/app/activity-feed.css'), 'utf8');
  assert.match(activityFeedCss, /\.eterx-live-working-icon\s*\{[\s\S]*--provider-icon-neutral:\s*currentColor/);
  assert.match(activityFeedCss, /\.eterx-live-working-icon\s*>\s*\.eterx-model-provider-icon/);

  console.log('subscription-pending-indicator integration checks passed');
}

void main();
