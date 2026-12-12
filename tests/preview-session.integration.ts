import assert from 'node:assert/strict';
import http from 'node:http';
import {
  PreviewOwnershipError,
  normalizePreviewUrl,
  resolveNavigationTargetUrl,
} from '../src/lib/preview/contracts';
import { PreviewManager } from '../src/lib/preview/manager';
import { SessionControlRegistry } from '../src/lib/preview/session-control';
import { previewStreamPacket, readPreviewStream } from '../src/lib/preview/stream-packets';
import { PreviewAutomationBroker } from '../src/lib/preview/broker';
import { getServerBrowserService } from '../src/lib/preview/server-browser';

async function run() {
  // 1. URL normalization & target resolution
  assert.equal(normalizePreviewUrl('localhost:3000'), 'http://localhost:3000/');
  assert.equal(normalizePreviewUrl(':5173/app'), 'http://localhost:5173/app');
  assert.equal(normalizePreviewUrl('example.com'), 'https://example.com/');
  assert.equal(
    resolveNavigationTargetUrl({ kind: 'environment-port', port: 4100, path: '/health' }),
    'http://localhost:4100/health',
  );
  assert.throws(() => normalizePreviewUrl('javascript:alert(1)'));

  // 2. Single-writer SessionControlRegistry state machine
  const control = new SessionControlRegistry();
  const s1 = control.init('prev_1', 'agent', 'agent_a');
  assert.equal(s1.owner, 'agent');
  assert.equal(s1.generation, 1);

  assert.throws(() => control.claimForAgent('prev_1', 'agent_b'), PreviewOwnershipError);

  const taken = control.takeHumanControl('prev_1', 'viewer_a');
  assert.equal(taken.owner, 'human');
  assert.equal(taken.generation, 2);

  assert.throws(() => control.assertAgentGeneration('prev_1', 'agent_a', 1), PreviewOwnershipError);
  assert.throws(() => control.claimForAgent('prev_1', 'agent_a'), PreviewOwnershipError);

  assert.throws(() => control.takeHumanControl('prev_1', 'viewer_b'), PreviewOwnershipError);
  assert.equal(control.releaseHuman('prev_1', 'viewer_b'), null);
  const released = control.releaseHuman('prev_1', 'viewer_a');
  assert.equal(released?.owner, 'unclaimed');
  assert.equal(released?.generation, 3);

  const reclaimed = control.claimForAgent('prev_1', 'agent_a');
  assert.equal(reclaimed.owner, 'agent');
  assert.equal(reclaimed.generation, 4);

  // 3. PreviewManager event stream & monotonic revision
  const manager = new PreviewManager();
  const events: string[] = [];
  const unsub = manager.subscribe((ev) => events.push(ev.type));
  const created = manager.createOrGetSession({
    chatId: 'chat_test',
    url: 'http://localhost:3000',
    openedBy: 'agent',
    agentSessionId: 'agent_1',
  });
  assert.equal(created.chatId, 'chat_test');
  assert.ok(manager.getRevision() >= 1);
  manager.emitReveal(created.id, 'test');
  manager.closeSession(created.id);
  unsub();
  assert.deepEqual(events, ['opened', 'reveal', 'closed']);

  const packet = previewStreamPacket('json', new TextEncoder().encode('{"type":"ready"}'));
  const frame = previewStreamPacket('frame', Uint8Array.of(255, 216, 255, 217));
  const packets: [string, number][] = [];
  await readPreviewStream(new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(packet.slice(0, 2));
      stream.enqueue(packet.slice(2));
      stream.enqueue(frame);
      stream.close();
    },
  }), (kind, bytes) => packets.push([kind, bytes.length]));
  assert.deepEqual(packets, [['json', 16], ['frame', 4]]);

  if (process.env.ETERX_TEST_REAL_PREVIEW === '1') await checkChromium();
  console.log('Browser preview session checks passed');
}

async function checkChromium() {
  const server = http.createServer((req, res) => {
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.write('<!doctype html><html><head><title>Slow Preview</title></head><body>Loading');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html>
        <head><title>Preview Fixture</title></head>
        <body>
          <h1>Hello Preview</h1>
          <input id="name" placeholder="Your name" />
          <button onclick="document.getElementById('out').textContent='Hi ' + document.getElementById('name').value">Greet</button>
          <div id="out"></div>
        </body>
      </html>`);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    const broker = new PreviewAutomationBroker();
    const { session, pageWrapper } = await broker.openOrReuseForAgent({
      chatId: 'chat_live_test',
      agentSessionId: 'agent_live',
      target: { kind: 'environment-port', port },
    });
    const service = getServerBrowserService();
    const sibling = await service.openOrEnsureTab({
      chatId: 'chat_live_test',
      url: 'http://127.0.0.1:' + port + '/sibling',
      openedBy: 'user',
    });
    const snap = await pageWrapper.takeSnapshot();
    assert.equal(snap.title, 'Preview Fixture');
    const inputNode = snap.nodes.find((n) => n.role === 'textbox');
    const btnNode = snap.nodes.find((n) => n.role === 'button' && n.name === 'Greet');
    assert.ok(inputNode, 'Expected textbox node in snapshot');
    assert.ok(btnNode, 'Expected Greet button node in snapshot');

    await pageWrapper.act({ kind: 'fill', ref: inputNode.ref, value: 'Harshil' });
    await pageWrapper.act({ kind: 'click', ref: btnNode.ref });
    const outText = await pageWrapper.evaluate(`document.getElementById('out').textContent`);
    assert.equal(outText, 'Hi Harshil');
    const stoppedNavigation = pageWrapper.navigate('http://127.0.0.1:' + port + '/slow').catch(() => {});
    await pageWrapper.page.waitForURL('**/slow', { waitUntil: 'commit', timeout: 5000 });
    await pageWrapper.stopNavigation();
    await stoppedNavigation;
    assert.equal(sibling.pageWrapper.page.isClosed(), false, 'Stopping one preview navigation must not stop its sibling tab');
    assert.equal((await sibling.pageWrapper.takeSnapshot()).title, 'Preview Fixture');

    // Verify CDP screencast yields real JPEG bytes
    const frames: number[] = [];
    const sink = {
      sendFrame: (jpeg: Buffer) => frames.push(jpeg.byteLength),
      sendEvent: () => {},
    };
    await service.attachSink(session.id, sink);
    assert.ok(frames.length >= 1 && frames[0] > 500, 'Expected non-empty JPEG screencast frame');
    await service.detachSink(session.id, sink);
    await service.closeTab(session.id);
    assert.equal(sibling.pageWrapper.page.isClosed(), false, 'Closing one preview must not stop its sibling tab');
    assert.equal((await sibling.pageWrapper.takeSnapshot()).title, 'Preview Fixture');
    await service.closeTab(sibling.session.id);
    console.log('Chromium preview checks passed');
  } catch (err: any) {
    if (err?.code === 'PREVIEW_UNAVAILABLE') {
      console.log('Skipping live Chromium check (no local Chrome/Chromium installed in test env):', err.message);
    } else {
      throw err;
    }
  } finally {
    await getServerBrowserService().shutdown().catch(() => {});
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
