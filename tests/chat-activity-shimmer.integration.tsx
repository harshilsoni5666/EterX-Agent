import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const moduleLoader = Module as typeof Module & {
  _extensions: Record<string, (module: NodeModule, filename: string) => void>;
};
const cssModuleStub = { cursorLight: 'cursorLight', cursorDark: 'cursorDark' };
moduleLoader._extensions['.css'] = module => {
  module.exports = { __esModule: true, default: cssModuleStub, ...cssModuleStub };
};

type FakeAnimation = {
  animationName: string;
  currentTime: number;
};

type FakeElement = {
  dataset: Record<string, string>;
  style: {
    values: Map<string, string>;
    setProperty: (key: string, value: string) => void;
    removeProperty: (key: string) => void;
    getPropertyValue: (key: string) => string;
  };
  classList: { contains: (name: string) => boolean };
  overlay?: FakeElement;
  animations: FakeAnimation[];
  querySelector: (selector: string) => FakeElement | null;
  closest: () => FakeElement | null;
  getBoundingClientRect: () => { width: number };
  getAnimations: () => FakeAnimation[];
  removeAttribute: (attr: string) => void;
};

function createFakeShimmerElement(initialWidth: number): {
  root: FakeElement;
  overlay: FakeElement;
  sweepAnim: FakeAnimation;
  counterAnim: FakeAnimation;
} {
  const sweepAnim: FakeAnimation = { animationName: 'eterx-activity-shimmer-sweep', currentTime: 0 };
  const counterAnim: FakeAnimation = { animationName: 'eterx-activity-shimmer-counter', currentTime: 0 };
  const styleValues = new Map<string, string>();
  let overlayWidth = initialWidth;

  const overlay: FakeElement = {
    dataset: {},
    style: {
      values: new Map<string, string>(),
      setProperty: () => {},
      removeProperty: () => {},
      getPropertyValue: () => '',
    },
    classList: { contains: name => name === 'eterx-activity-shimmer-overlay' },
    animations: [],
    querySelector: () => null,
    closest: () => root,
    getBoundingClientRect: () => ({ width: overlayWidth }),
    getAnimations: () => [],
    removeAttribute: () => {},
  };

  const root: FakeElement = {
    dataset: {},
    style: {
      values: styleValues,
      setProperty: (key, value) => styleValues.set(key, value),
      removeProperty: key => {
        styleValues.delete(key);
      },
      getPropertyValue: key => styleValues.get(key) ?? '',
    },
    classList: { contains: name => name === 'eterx-activity-shimmer' },
    overlay,
    animations: [sweepAnim, counterAnim],
    querySelector: selector => (selector === '.eterx-activity-shimmer-overlay' ? overlay : null),
    closest: () => null,
    getBoundingClientRect: () => ({ width: overlayWidth }),
    getAnimations: () => [sweepAnim, counterAnim],
    removeAttribute: attr => {
      if (attr === 'data-shimmer-visible') delete root.dataset.shimmerVisible;
      if (attr === 'data-shimmer-ready') delete root.dataset.shimmerReady;
    },
  };

  return { root, overlay, sweepAnim, counterAnim };
}

async function main() {
  const { ActivityShimmer, computeActivityShimmerMetrics, observeActivityShimmer } = await import(
    '../src/components/ui/shimmer'
  );
  const { FilePanelProvider } = await import('../src/contexts/FilePanelContext');
  const { LivePendingIndicator } = await import('../src/components/chat/live-pending-indicator');
  const { ThinkingProcess } = await import('../src/components/chat/thought-sequence');

  // 1. Short labels receive a proportional band narrower than the word so the sweep
  //    moves across characters instead of flashing the entire label at once.
  const tiny = computeActivityShimmerMetrics(24);
  const smallSubAgent = computeActivityShimmerMetrics(42);
  const thinking = computeActivityShimmerMetrics(58);
  const medium = computeActivityShimmerMetrics(145);
  const longHeading = computeActivityShimmerMetrics(450);
  const ultraWide = computeActivityShimmerMetrics(900);

  assert.equal(tiny.bandPx, 18);
  assert.ok(smallSubAgent.bandPx < 42, 'small sub-agent Thinking band must stay narrower than text');
  assert.ok(thinking.bandPx < 58, 'Thinking band must stay narrower than 58px label');
  assert.ok(thinking.bandPx >= 22 && thinking.bandPx <= 32);
  assert.equal(thinking.durationMs, 1250);
  assert.ok(medium.durationMs > thinking.durationMs && medium.durationMs < longHeading.durationMs);
  assert.equal(longHeading.bandPx, 80);
  assert.equal(ultraWide.bandPx, 80);
  assert.equal(ultraWide.durationMs, 2200);

  // 2. Observer lifecycle measures overlay width, preserves animation phase on resize,
  //    synchronizes both sweep and counter layers on visibility change, and cleans up.
  const prevIntersectionObserver = (globalThis as any).IntersectionObserver;
  const prevResizeObserver = (globalThis as any).ResizeObserver;
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;

  const callbacks: {
    onIntersect?: (entries: Array<{ target: unknown; isIntersecting: boolean }>) => void;
    onResize?: (entries: Array<{ target: unknown; contentRect: { width: number } }>) => void;
  } = {};
  const observedVisibility = new Set<unknown>();
  const observedSizes = new Set<unknown>();

  (globalThis as any).IntersectionObserver = class {
    constructor(cb: NonNullable<typeof callbacks.onIntersect>) {
      callbacks.onIntersect = cb;
    }
    observe(target: unknown) {
      observedVisibility.add(target);
    }
    unobserve(target: unknown) {
      observedVisibility.delete(target);
    }
    disconnect() {
      observedVisibility.clear();
    }
  };
  (globalThis as any).ResizeObserver = class {
    constructor(cb: NonNullable<typeof callbacks.onResize>) {
      callbacks.onResize = cb;
    }
    observe(target: unknown) {
      observedSizes.add(target);
    }
    unobserve(target: unknown) {
      observedSizes.delete(target);
    }
    disconnect() {
      observedSizes.clear();
    }
  };
  (globalThis as any).document = {
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as any).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  try {
    const fake = createFakeShimmerElement(58);
    const cleanup = observeActivityShimmer(fake.root as unknown as HTMLSpanElement);
    assert.ok(cleanup, 'observeActivityShimmer should return a cleanup handler');
    assert.equal(fake.root.style.getPropertyValue('--activity-shimmer-width'), '58px');
    assert.equal(fake.root.style.getPropertyValue('--activity-shimmer-band'), '26.1px');
    assert.equal(fake.root.style.getPropertyValue('--activity-shimmer-duration'), '1250ms');
    assert.ok(observedVisibility.has(fake.root));
    assert.ok(observedSizes.has(fake.overlay));

    // Entering the viewport sets data-shimmer-visible and locks sweep + counter to one phase.
    callbacks.onIntersect?.([{ target: fake.root, isIntersecting: true }]);
    assert.equal(fake.root.dataset.shimmerVisible, 'true');
    assert.equal(fake.sweepAnim.currentTime, fake.counterAnim.currentTime);

    // Mid-sweep text resize (e.g., "Thinking" -> long command) preserves normalized progress
    // across duration updates so the highlight never jumps or desyncs.
    fake.sweepAnim.currentTime = 625; // exact 50% of 1250ms
    fake.counterAnim.currentTime = 625;
    callbacks.onResize?.([{ target: fake.overlay, contentRect: { width: 450 } }]);
    assert.equal(fake.root.style.getPropertyValue('--activity-shimmer-width'), '450px');
    assert.equal(fake.root.style.getPropertyValue('--activity-shimmer-band'), '80px');
    assert.equal(fake.root.style.getPropertyValue('--activity-shimmer-duration'), '2110ms');
    assert.equal(Math.round(fake.sweepAnim.currentTime), 1055);
    assert.equal(fake.sweepAnim.currentTime, fake.counterAnim.currentTime);

    // Leaving viewport pauses shimmer; returning resyncs both animations.
    callbacks.onIntersect?.([{ target: fake.root, isIntersecting: false }]);
    assert.equal(fake.root.dataset.shimmerVisible, 'false');
    callbacks.onIntersect?.([{ target: fake.root, isIntersecting: true }]);
    assert.equal(fake.root.dataset.shimmerVisible, 'true');
    assert.equal(fake.sweepAnim.currentTime, fake.counterAnim.currentTime);

    // Cleanup strips inline custom properties, visibility flags, and observers.
    cleanup();
    assert.equal(fake.root.dataset.shimmerVisible, undefined);
    assert.equal(fake.root.style.getPropertyValue('--activity-shimmer-width'), '');
    assert.equal(fake.root.style.getPropertyValue('--activity-shimmer-band'), '');
    assert.equal(fake.root.style.getPropertyValue('--activity-shimmer-duration'), '');
    assert.equal(observedVisibility.size, 0);
    assert.equal(observedSizes.size, 0);
  } finally {
    (globalThis as any).IntersectionObserver = prevIntersectionObserver;
    (globalThis as any).ResizeObserver = prevResizeObserver;
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }

  // 3. Markup rendering covers active/inactive states and avoids flex-1 stretching on short labels.
  const activeHtml = renderToStaticMarkup(<ActivityShimmer>Thinking</ActivityShimmer>);
  assert.match(activeHtml, /eterx-activity-shimmer-overlay/);
  assert.match(activeHtml, /eterx-activity-shimmer-mask/);
  assert.match(activeHtml, /eterx-activity-shimmer-counter/);
  assert.match(activeHtml, /eterx-activity-shimmer-copy/);

  const inactiveHtml = renderToStaticMarkup(<ActivityShimmer active={false}>Thought</ActivityShimmer>);
  assert.doesNotMatch(inactiveHtml, /eterx-activity-shimmer/);

  const pendingHtml = renderToStaticMarkup(<LivePendingIndicator />);
  assert.match(pendingHtml, /eterx-activity-shimmer/);
  assert.match(pendingHtml, />Working</);

  const browserControlHtml = renderToStaticMarkup(
    <FilePanelProvider>
      <ThinkingProcess
        logs={[
          { type: 'tool_call', toolName: 'browser_click', currentAction: 'Clicking button', isStreaming: true },
        ]}
        isThinking
        isLast
        showLiveIndicator
      />
    </FilePanelProvider>,
  );
  assert.match(browserControlHtml, /eterx-browser-activity-header/);
  assert.match(browserControlHtml, />Browser use</);
  assert.doesNotMatch(
    browserControlHtml,
    /eterx-activity-shimmer[^"]*flex-1/,
    'ControlActivityGroup shimmer must shrink to text width instead of flex-1 stretching',
  );

  const thinkingActionSequenceHtml = renderToStaticMarkup(
    <FilePanelProvider>
      <ThinkingProcess
        logs={[
          { type: 'command', toolName: 'workspace_run_command', command: 'echo hi', isStreaming: false, exitCode: 0 },
          { type: 'thought_stream', text: 'Planning next step.', uiOnly: true, isStreaming: true, streamState: 'open' },
        ]}
        isThinking
        isLast
        showLiveIndicator
      />
    </FilePanelProvider>,
  );
  assert.match(thinkingActionSequenceHtml, /eterx-sequence-heading/);
  assert.match(thinkingActionSequenceHtml, /eterx-activity-shimmer/);

  // 4. CSS eliminates W + 2B dead travel, steps(30), and row-wide heading stretching.
  const activityFeedCss = fs.readFileSync(path.join(process.cwd(), 'src/app/activity-feed.css'), 'utf8');
  assert.match(activityFeedCss, /\.eterx-activity-shimmer-mask\s*\{[\s\S]*width:\s*calc\(100%\s*\+\s*var\(--activity-shimmer-band\)\)/);
  assert.doesNotMatch(activityFeedCss, /2\s*\*\s*var\(--activity-shimmer-band\)/);
  assert.match(activityFeedCss, /\.eterx-activity-shimmer-copy\s*\{[\s\S]*margin-left:\s*var\(--activity-shimmer-band\)/);
  assert.match(activityFeedCss, /animation-timing-function:\s*linear/);
  assert.doesNotMatch(activityFeedCss, /steps\(30\)/);
  assert.match(activityFeedCss, /\.eterx-sequence-heading\s*\{[\s\S]*container-type:\s*inline-size/);
  assert.match(activityFeedCss, /\.eterx-sequence-heading\s+\.eterx-activity-shimmer\s*\{[\s\S]*position:\s*relative/);
  assert.match(activityFeedCss, /\.eterx-sequence-heading\s+\.eterx-activity-shimmer-overlay\s*\{[\s\S]*width:\s*min\(100%,\s*100cqi\)/);
  assert.match(activityFeedCss, /\.eterx-browser-activity-header\s*>\s*\.eterx-activity-shimmer\s*\{[\s\S]*flex:\s*0\s+1\s+auto[\s\S]*margin-inline-end:\s*auto/);
  assert.match(activityFeedCss, /\.eterx-activity-shimmer:not\(\.eterx-thinking-shimmer\)\s*\{[\s\S]*color:\s*var\(--activity-live-ink/);

  console.log('chat-activity-shimmer integration checks passed');
}

void main();
