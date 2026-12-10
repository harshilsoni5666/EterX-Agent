import assert from 'node:assert/strict';
import {
  parsePosixLsofListeners,
  parseWindowsNetstatTcpListeners,
} from '../src/lib/preview/port-scanner';
import {
  clampMiniPlayerGeometry,
  computeDefaultMiniPlayerGeometry,
} from '../src/lib/preview-mini-player-layout';
import { previewMiniPlayerStore } from '../src/lib/preview-mini-player-store';
import { PreviewAutomationBroker } from '../src/lib/preview/broker';
import { getToolDisplayLabel } from '../src/lib/agent/tool-trace';
import { getControlToolSurface } from '../src/lib/control-tool-surface';
import { CODING_HEAVY_TOOLS } from '../src/lib/code/coding-modes';
import { CODE_AGENT_TOOLS } from '../src/lib/code/code-agent-tools';
import { PREVIEW_TOOLS } from '../src/lib/agent/tools/core/preview_tools';
import {
  ensureAgentPreviewWorkspaceTab,
  useSideWorkspace,
} from '../src/lib/side-workspace-store';

// 1. Cross-platform OS socket parser tests
{
  const winSample = `
  Active Connections

    Proto  Local Address          Foreign Address        State           PID
    TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1024
    TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       45120
    TCP    [::1]:5173             [::]:0                 LISTENING       49812
    TCP    192.168.1.40:8080      0.0.0.0:0              LISTENING       5000
    TCP    127.0.0.1:3000         127.0.0.1:51234        ESTABLISHED     45120
  `;
  const parsed = parseWindowsNetstatTcpListeners(winSample);
  assert.deepEqual(
    parsed.map((x) => ({ port: x.port, pid: x.pid })),
    [
      { port: 3000, pid: 45120 },
      { port: 5173, pid: 49812 },
    ],
  );

  const posixSample = `p24100\nn127.0.0.1:3000\np24101\nn[::1]:8000\np24102\nn*:22\n`;
  const posixParsed = parsePosixLsofListeners(posixSample);
  assert.deepEqual(
    posixParsed.map((x) => ({ port: x.port, pid: x.pid })),
    [
      { port: 3000, pid: 24100 },
      { port: 8000, pid: 24101 },
    ],
  );
}

// 2. Floating mini player obstacle-avoidance & clamping
{
  const container = { width: 1200, height: 800 };
  const obstacles = [
    { left: 200, top: 680, right: 1000, bottom: 790 }, // Composer dock
    { left: 1020, top: 40, right: 1190, bottom: 760 }, // Work panel
  ];
  const def = computeDefaultMiniPlayerGeometry(container, obstacles);
  assert.ok(def.y + def.height <= 680 - 12, 'Mini player should avoid overlapping composer dock');
  assert.ok(def.x + def.width <= 1020 - 12, 'Mini player should avoid overlapping right work panel');

  const clamped = clampMiniPlayerGeometry({ x: 950, y: 620, width: 320, height: 220 }, container, obstacles);
  assert.ok(clamped.y + clamped.height <= 680);
}

// 3. Auto-reveal & auto-float store behavior + SideWorkspace browser tab sync
{
  previewMiniPlayerStore.activateChat('chat_1', false);
  previewMiniPlayerStore.applyPreviewEvent({
    type: 'opened',
    revision: 1,
    reveal: true,
    session: {
      id: 'prev_agent_demo',
      chatId: 'chat_1',
      title: 'Local Dev App',
      url: 'http://localhost:3000',
      runtime: 'server',
      navStatus: 'ready',
      canGoBack: false,
      canGoForward: false,
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false, preset: 'desktop' },
      zoom: 1,
      colorScheme: 'system',
      control: { owner: 'agent', agentSessionId: 'a1', generation: 1, sinceIso: new Date().toISOString() },
      profileName: 'default',
      incognito: false,
      recording: false,
      lastUpdatedAt: Date.now(),
      openedBy: 'agent',
    },
  });
  assert.equal(previewMiniPlayerStore.getSnapshot().miniPlayerOpen, true);
  assert.equal(previewMiniPlayerStore.getSnapshot().activePreviewId, 'prev_agent_demo');

  // Side workspace tab sync helper creates synchronized browser tab
  const createdTabId = ensureAgentPreviewWorkspaceTab('chat_1', {
    previewId: 'prev_agent_demo',
    url: 'http://localhost:3000',
    title: 'Local Dev App',
    runtime: 'server',
    focusTab: false,
  });
  assert.equal(createdTabId, 'prev_agent_demo');
  assert.equal(typeof useSideWorkspace, 'function');
  previewMiniPlayerStore.setSidePanelOpen(true, 'prev_agent_demo');
  previewMiniPlayerStore.setSidePanelOpen(false, 'prev_agent_demo');
  assert.equal(previewMiniPlayerStore.getSnapshot().activePreviewId, 'prev_agent_demo');
  previewMiniPlayerStore.activateChat('chat_2', false);
  assert.equal(previewMiniPlayerStore.getSnapshot().sessions.length, 0);
}

// 4. Preview tools registry, icon surface, & code agent allowlist
{
  const names = new Set(PREVIEW_TOOLS.map((t) => t.name));
  for (const required of ['preview_status', 'preview_open', 'preview_snapshot', 'preview_act', 'preview_close']) {
    assert.ok(names.has(required), `Missing tool ${required}`);
    assert.ok(CODE_AGENT_TOOLS.includes(required as any), `${required} missing from CODE_AGENT_TOOLS`);
    assert.ok((CODING_HEAVY_TOOLS as readonly string[]).includes(required));
    assert.equal(getControlToolSurface(required), 'browser');
  }
  assert.equal(getToolDisplayLabel('preview_open'), 'Opening browser preview');
  assert.equal(getToolDisplayLabel('preview_act'), 'Interacting with preview');
  assert.equal(typeof PreviewAutomationBroker, 'function');
}

console.log('tests/preview-ports-and-ui.integration.ts PASS');
