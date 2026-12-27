import assert from 'node:assert/strict';
import Module from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Brain } from 'lucide-react';

const moduleLoader = Module as typeof Module & {
  _extensions: Record<string, (module: NodeModule, filename: string) => void>;
};
const cssModuleStub = { cursorLight: 'cursorLight', cursorDark: 'cursorDark' };
moduleLoader._extensions['.css'] = module => {
  module.exports = { __esModule: true, default: cssModuleStub, ...cssModuleStub };
};

async function main() {
  const { resolveToolTraceIcon } = await import('../src/components/chat/tool-trace-icons');
  const { FilePanelProvider } = await import('../src/contexts/FilePanelContext');
  const {
    ShowThinkingInContainerContext,
    ThinkingProcess,
    getRecentThoughtHeading,
    getThoughtEventHeading,
  } = await import('../src/components/chat/thought-sequence');

  // 1. Thought trace events always resolve to the Brain icon rather than a generic list or prior tool.
  assert.equal(resolveToolTraceIcon({ type: 'thought_stream' }), Brain);
  assert.equal(resolveToolTraceIcon({ type: 'thought' }), Brain);

  // 2. Only explicit Markdown titles and provider title fields become headings;
  //    raw reasoning prose stays out of single-line headers.
  assert.equal(
    getThoughtEventHeading({
      type: 'thought_stream',
      text: '**Inspecting stylesheet order**\nThe current stylesheet import order places component-level styles after global definitions.',
      isStreaming: true,
    }),
    'Inspecting stylesheet order',
  );

  assert.equal(
    getThoughtEventHeading({
      type: 'thought_stream',
      text: 'The current stylesheet import order places component-level styles after global definitions, potentially causing specificity collisions.',
      isStreaming: true,
    }),
    '',
  );

  // Code fences, plain prose lines, and short fragments do not become noisy headings.
  assert.equal(
    getThoughtEventHeading({
      type: 'thought_stream',
      text: 'Let',
      isStreaming: true,
    }),
    '',
  );
  assert.equal(
    getThoughtEventHeading({
      type: 'thought_stream',
      text: 'Inspecting CSS rules:\n```css\n.eterx-activity-shimmer { width: 100%; }\n```',
      isStreaming: true,
    }),
    '',
  );
  assert.equal(
    getThoughtEventHeading({
      type: 'thought_stream',
      text: '```json\n{"ok":true}\n```',
      isStreaming: true,
    }),
    '',
  );

  // Snake_case identifiers inside explicit titles stay intact while inline code backticks are stripped.
  assert.equal(
    getThoughtEventHeading({
      type: 'thought_stream',
      text: '**Checking `thought_stream_lifecycle` and activity_feed_rules next**',
      isStreaming: true,
    }),
    'Checking thought_stream_lifecycle and activity_feed_rules next',
  );
  assert.equal(
    getThoughtEventHeading({
      type: 'thought_stream',
      text: 'Checking `thought_stream_lifecycle` and activity_feed_rules next.',
      isStreaming: true,
    }),
    '',
  );

  // Provider metadata still wins when no Markdown heading is present.
  assert.equal(
    getThoughtEventHeading({
      type: 'thought_stream',
      thinkingTitle: 'Auditing CSS cascade',
      text: 'Looking at stylesheet imports in layout.',
      isStreaming: true,
    }),
    'Auditing CSS cascade',
  );

  assert.equal(
    getRecentThoughtHeading([
      { type: 'command', toolName: 'workspace_run_command', command: 'git status', isStreaming: false, exitCode: 0 },
      {
        type: 'thought_stream',
        text: 'The current stylesheet import order places component-level styles after global definitions.',
        isStreaming: true,
      },
    ]),
    '',
  );
  assert.equal(
    getRecentThoughtHeading([
      { type: 'command', toolName: 'workspace_run_command', command: 'git status', isStreaming: false, exitCode: 0 },
      {
        type: 'thought_stream',
        text: '**Auditing CSS cascade**\nThe current stylesheet import order places component-level styles after global definitions.',
        isStreaming: true,
      },
    ]),
    'Auditing CSS cascade',
  );

  // 3. In action groups, active thinking uses the Brain icon instead of the previous tool icon,
  //    both when the thinking container setting is enabled and when it is hidden.
  for (const showThinkingInContainer of [true, false]) {
    const groupThinkingHtml = renderToStaticMarkup(
      <FilePanelProvider>
        <ShowThinkingInContainerContext.Provider value={showThinkingInContainer}>
          <ThinkingProcess
            logs={[
              { type: 'command', toolName: 'workspace_run_command', command: 'npm test', isStreaming: false, exitCode: 0 },
              {
                type: 'thought_stream',
                text: 'The current stylesheet import order places component-level styles after global definitions, potentially overriding base styles.',
                uiOnly: true,
                isStreaming: true,
                streamState: 'open',
              },
            ]}
            isThinking
            isLast
            showLiveIndicator
          />
        </ShowThinkingInContainerContext.Provider>
      </FilePanelProvider>,
    );

    const headerMatch = groupThinkingHtml.match(/class="eterx-action-sequence-header[\s\S]*?<\/button>/);
    assert.ok(headerMatch, 'ActionSequenceSummary header should render');
    assert.match(headerMatch[0], /lucide-brain/, `Group header must show Brain icon when thinking (showThinkingInContainer=${showThinkingInContainer})`);
    assert.doesNotMatch(headerMatch[0], /lucide-square-terminal|lucide-list-tree/, 'Group header must not keep previous tool or list icon while thinking');
    assert.match(headerMatch[0], />Thinking</);
    assert.doesNotMatch(headerMatch[0], /The current stylesheet import order places component-level styles/);
  }

  // Explicit Markdown titles still surface in the active group header.
  const explicitTitleGroupHtml = renderToStaticMarkup(
    <FilePanelProvider>
      <ShowThinkingInContainerContext.Provider value={false}>
        <ThinkingProcess
          logs={[
            { type: 'command', toolName: 'workspace_run_command', command: 'npm test', isStreaming: false, exitCode: 0 },
            {
              type: 'thought_stream',
              text: '**Auditing CSS cascade**\nThe current stylesheet import order places component-level styles after global definitions.',
              uiOnly: true,
              isStreaming: true,
              streamState: 'open',
            },
          ]}
          isThinking
          isLast
          showLiveIndicator
        />
      </ShowThinkingInContainerContext.Provider>
    </FilePanelProvider>,
  );
  const explicitHeader = explicitTitleGroupHtml.match(/class="eterx-action-sequence-header[\s\S]*?<\/button>/);
  assert.ok(explicitHeader);
  assert.match(explicitHeader[0], /lucide-brain/);
  assert.match(explicitHeader[0], />Auditing CSS cascade</);

  // Once the group settles, the summary header returns to the tool icon rather than Brain.
  const settledGroupHtml = renderToStaticMarkup(
    <FilePanelProvider>
      <ShowThinkingInContainerContext.Provider value={false}>
        <ThinkingProcess
          logs={[
            { type: 'command', toolName: 'workspace_run_command', command: 'npm test', isStreaming: false, exitCode: 0 },
            {
              type: 'thought_stream',
              text: 'The current stylesheet import order places component-level styles after global definitions.',
              uiOnly: true,
              isStreaming: false,
              streamState: 'closed',
              final: true,
            },
          ]}
          isThinking={false}
          isLast
        />
      </ShowThinkingInContainerContext.Provider>
    </FilePanelProvider>,
  );
  const settledHeader = settledGroupHtml.match(/class="eterx-action-sequence-header[\s\S]*?<\/button>/);
  assert.ok(settledHeader);
  assert.match(settledHeader[0], /lucide-square-terminal/);
  assert.doesNotMatch(settledHeader[0], /lucide-brain/);

  // 4. When thinking container is hidden, standalone reasoning without a title renders the
  //    Brain icon with the clean "Thinking" fallback rather than raw prose.
  const hiddenContainerLiveThoughtHtml = renderToStaticMarkup(
    <FilePanelProvider>
      <ShowThinkingInContainerContext.Provider value={false}>
        <ThinkingProcess
          logs={[
            {
              type: 'thought_stream',
              text: 'The current stylesheet import order places component-level styles after global definitions, potentially causing issues.',
              uiOnly: true,
              isStreaming: true,
              streamState: 'open',
            },
          ]}
          isThinking
          isLast
          showLiveIndicator
        />
      </ShowThinkingInContainerContext.Provider>
    </FilePanelProvider>,
  );
  assert.match(hiddenContainerLiveThoughtHtml, /eterx-live-working-indicator/);
  assert.match(hiddenContainerLiveThoughtHtml, /lucide-brain/);
  assert.match(hiddenContainerLiveThoughtHtml, /eterx-activity-shimmer/);
  assert.match(hiddenContainerLiveThoughtHtml, />Thinking</);
  assert.doesNotMatch(hiddenContainerLiveThoughtHtml, /The current stylesheet import order places component-level styles after global definitions/);

  console.log('thought-heading-presentation integration checks passed');
}

void main();
