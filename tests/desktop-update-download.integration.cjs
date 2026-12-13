const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

const updaterEntry = require.resolve('electron-updater');
const updaterRequire = createRequire(updaterEntry);
const runtimeModule = updaterRequire('builder-util-runtime');
const { CancellationToken, HttpExecutor, configureRequestOptionsFromUrl } = runtimeModule;
const { createDesktopUpdateProvider } = require('../electron/update-provider');
const {
  FastProgressTransform,
  enhanceUpdateHttpExecutor,
  enhanceUpdaterDownloadPipeline,
  evaluateDifferentialPlan,
  resolveGithubPreviousBlockMapBaseUrl,
} = require('../electron/update-http-executor');

class NodeTestExecutor extends HttpExecutor {
  createRequest(options, callback) {
    const request = http.request(options, callback);
    request.on('redirect', () => {});
    return request;
  }

  addRedirectHandlers() {}
}

async function testUpdateProviderParallelAndSize() {
  const ProviderClass = createDesktopUpdateProvider(updaterEntry);
  const requests = [];
  const executor = {
    async request(options) {
      const reqPath = String(options.path || '');
      requests.push(reqPath);
      if (reqPath.endsWith('/releases/latest')) {
        return JSON.stringify({ tag_name: 'v0.2.0' });
      }
      if (reqPath.endsWith('/latest.yml')) {
        await new Promise((r) => setTimeout(r, 40));
        return [
          'version: 0.2.0',
          'releaseDate: "2026-12-09T00:00:00.000Z"',
          'files:',
          '  - url: EterX-0.2.0-win-x64.exe',
          `    sha512: ${'a'.repeat(128)}`,
          '    size: 1295399917',
        ].join('\n');
      }
      if (reqPath.endsWith('/release-notes.json')) {
        await new Promise((r) => setTimeout(r, 40));
        return JSON.stringify({
          version: '0.2.0',
          summary: 'Faster updater and reliable restarts.',
          sections: [{ kind: 'fixed', items: [{ title: 'Updates', description: 'Improved download resume.' }] }],
        });
      }
      if (reqPath.endsWith('/SHA256SUMS.txt')) {
        return `${'b'.repeat(64)}  EterX-0.2.0-win-x64.exe\n`;
      }
      throw Object.assign(new Error(`Unexpected request: ${reqPath}`), { statusCode: 404 });
    },
    createRequest(options, callback) {
      const req = new EventEmitter();
      req.end = () => {
        setImmediate(() => {
          const code = String(options.path || '').includes('redirect-target') ? 200 : 302;
          const res = new EventEmitter();
          res.statusCode = code;
          res.headers = code === 302
            ? { location: 'https://cdn.example.com/redirect-target/EterX-0.2.0-win-x64.exe' }
            : { 'content-length': '123456789' };
          res.resume = () => {};
          callback(res);
        });
      };
      req.abort = () => {};
      return req;
    },
  };

  const updater = {
    currentVersion: '0.1.59',
    httpExecutor: executor,
    disableDifferentialDownload: false,
  };
  const provider = new ProviderClass(
    { provider: 'github', owner: 'harshilsoni5666', repo: 'EterX-Agent' },
    updater,
    { platform: 'win32', isUseMultipleRangeRequest: false, executor },
  );

  // Override arch lookup reliably for Windows x64 assertion.
  const originalArchDescriptor = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
  try {
    const info = await provider.getLatestVersion();
    assert.equal(info.version, '0.2.0');
    assert.equal(info.files[0].size, 1295399917);
    assert.equal(info.releaseHighlights.summary, 'Faster updater and reliable restarts.');
    assert.ok(requests.some((r) => r.endsWith('/latest.yml')));
    assert.ok(requests.some((r) => r.endsWith('/release-notes.json')));

    // Verify SHA256SUMS.txt fallback resolves package size via HEAD redirect.
    const originalRequest = executor.request;
    executor.request = async (options) => {
      const reqPath = String(options.path || '');
      if (reqPath.endsWith('/latest.yml')) {
        throw Object.assign(new Error('Not found'), { statusCode: 404 });
      }
      return originalRequest(options);
    };
    provider.releaseHighlightsCache.clear();
    const fallbackInfo = await provider.getLatestVersion();
    assert.equal(fallbackInfo.files[0].size, 123456789);
    assert.equal(fallbackInfo.files[0].sha2, 'b'.repeat(64));
  } finally {
    Object.defineProperty(process, 'arch', originalArchDescriptor);
  }
}

async function testHttpExecutorIdleTimeoutAndRangeResume() {
  const payload = Buffer.concat([
    crypto.randomBytes(128 * 1024),
    Buffer.from('eterx-update-payload-middle'),
    crypto.randomBytes(128 * 1024),
  ]);
  const expectedSha512 = crypto.createHash('sha512').update(payload).digest('base64');

  let assetRequestCount = 0;
  let sawRangeHeader = false;
  let firstResumeOffset = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: `http://127.0.0.1:${server.address().port}/asset.exe` });
      res.end();
      return;
    }
    assetRequestCount += 1;
    const range = req.headers.range;
    if (assetRequestCount === 1) {
      // Simulate mid-stream connection drop after sending the first 100 KB.
      const cutAt = 100 * 1024;
      res.writeHead(200, { 'Content-Length': String(payload.length) });
      res.write(payload.subarray(0, cutAt));
      setTimeout(() => {
        res.socket.destroy();
      }, 25);
      return;
    }
    if (assetRequestCount === 2) {
      // Simulate a stalled range response that sends 1 chunk then stalls past idle timeout.
      assert.ok(typeof range === 'string' && range.startsWith('bytes='));
      sawRangeHeader = true;
      const start = parseInt(range.slice('bytes='.length), 10);
      firstResumeOffset = start;
      assert.ok(start > 0 && start <= 100 * 1024);
      res.writeHead(206, {
        'Content-Length': String(payload.length - start),
        'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
      });
      res.write(payload.subarray(start, start + 16 * 1024));
      return;
    }
    // A socket reset can discard part of the first write. Resume from the
    // bytes actually saved plus the chunk received before the stall.
    const start = range ? parseInt(range.slice('bytes='.length), 10) : 0;
    if (assetRequestCount === 3) {
      assert.equal(start, firstResumeOffset + 16 * 1024);
      // Some proxies cap a range response before the end of the file.
      res.writeHead(206, {
        'Content-Length': 4096,
        'Content-Range': `bytes ${start}-${start + 4095}/${payload.length}`,
      });
      res.end(payload.subarray(start, start + 4096));
      return;
    }
    assert.equal(start, firstResumeOffset + 16 * 1024 + 4096);
    res.writeHead(206, {
      'Content-Length': String(payload.length - start),
      'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
    });
    res.end(payload.subarray(start));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eterx-dl-test-'));
  try {
    const dest = path.join(tmpDir, 'update.exe');
    const executor = new NodeTestExecutor();
    enhanceUpdateHttpExecutor(executor, {
      updaterRequire,
      runtimeModule,
      // Allow the loopback redirect and disk writes to finish on busy CI
      // workers. The second response intentionally stays open indefinitely.
      downloadIdleTimeoutMs: 1500,
      progressIntervalMs: 50,
      maxRetries: 4,
      logger: { info() {}, warn() {}, error() {} },
    });

    const progressEvents = [];
    const url = new URL(`http://127.0.0.1:${server.address().port}/redirect`);
    const token = new CancellationToken();
    await executor.download(url, dest, {
      cancellationToken: token,
      sha512: expectedSha512,
      onProgress: (p) => progressEvents.push(p),
    });

    assert.equal(assetRequestCount, 4);
    assert.equal(sawRangeHeader, true);
    assert.deepEqual(fs.readFileSync(dest), payload);
    assert.ok(progressEvents.length >= 2);
    assert.equal(progressEvents[0].total, payload.length);
    assert.equal(progressEvents[0].transferred, 0);
    assert.equal(progressEvents[progressEvents.length - 1].percent, 100);
    assert.equal(progressEvents[progressEvents.length - 1].transferred, payload.length);

    // Also verify checksum mismatch rejection on corrupted full payload.
    const badServer = http.createServer((_req, res) => {
      const bad = Buffer.from('corrupted-binary-payload');
      res.writeHead(200, { 'Content-Length': String(bad.length) });
      res.end(bad);
    });
    await new Promise((resolve) => badServer.listen(0, '127.0.0.1', resolve));
    try {
      await assert.rejects(
        () => executor.download(
          new URL(`http://127.0.0.1:${badServer.address().port}/bad.exe`),
          path.join(tmpDir, 'bad.exe'),
          { cancellationToken: new CancellationToken(), sha512: expectedSha512 },
        ),
        (err) => err && err.code === 'ERR_CHECKSUM_MISMATCH',
      );
    } finally {
      badServer.close();
    }
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testDifferentialSkipAndThreshold() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eterx-diff-test-'));
  try {
    let networkCalls = 0;
    const emitter = Object.assign(new EventEmitter(), {
      app: { version: '0.1.58' },
      downloadedUpdateHelper: { cacheDir: tmpDir, cacheDirForPendingUpdate: tmpDir },
      httpExecutor: {
        downloadToBuffer: async () => {
          networkCalls += 1;
          return Buffer.alloc(0);
        },
        download: async () => {},
      },
      differentialDownloadInstaller: async () => false,
    });
    enhanceUpdaterDownloadPipeline(emitter, { updaterRequire, runtimeModule, logger: { info() {}, warn() {}, error() {} } });

    const progress = [];
    emitter.on('download-progress', (p) => progress.push(p));

    // Missing old installer file skips differential immediately with 0 network calls.
    const shouldFallback = await emitter.differentialDownloadInstaller(
      { url: new URL('https://github.com/harshilsoni5666/EterX-Agent/releases/download/v0.1.59/EterX-0.1.59-win-x64.exe'), info: { size: 1_200_000_000 } },
      { updateInfoAndProvider: { provider: { isUseMultipleRangeRequest: false }, info: { version: '0.1.59' } }, cancellationToken: new CancellationToken() },
      path.join(tmpDir, 'new.exe'),
      {},
      'installer.exe',
    );
    assert.equal(shouldFallback, true);
    assert.equal(networkCalls, 0);
    assert.equal(progress[0].total, 1_200_000_000);
    assert.equal(progress[0].percent, 0);

    // GitHub tag URL resolution for previous version blockmaps.
    assert.equal(
      resolveGithubPreviousBlockMapBaseUrl(
        'https://github.com/harshilsoni5666/EterX-Agent/releases/download/v0.1.59/EterX-0.1.59-win-x64.exe',
        '0.1.58',
      ),
      'https://github.com/harshilsoni5666/EterX-Agent/releases/download/v0.1.58/',
    );

    // Evaluate diff ratio & range count threshold.
    assert.equal(
      evaluateDifferentialPlan([{ kind: 1, start: 0, end: 500_000_000 }], 1_000_000_000),
      false,
    );
    assert.equal(
      evaluateDifferentialPlan(Array.from({ length: 130 }, (_, i) => ({ kind: 1, start: i * 100, end: i * 100 + 50 })), 1_000_000_000),
      false,
    );
    assert.equal(
      evaluateDifferentialPlan([{ kind: 1, start: 0, end: 50_000_000 }], 1_000_000_000),
      true,
    );

    // Ending a partial response must not display a completed download.
    const events = [];
    const tx = new FastProgressTransform(1000, new CancellationToken(), (e) => events.push(e), { initialTransferred: 250 });
    tx.write(Buffer.alloc(250));
    tx.end();
    await new Promise((r) => tx.on('finish', r));
    assert.equal(events[events.length - 1].percent, 50);
    assert.equal(events[events.length - 1].transferred, 500);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

(async () => {
  await testUpdateProviderParallelAndSize();
  await testHttpExecutorIdleTimeoutAndRangeResume();
  await testDifferentialSkipAndThreshold();
  console.log('Desktop update download tests passed: parallel metadata/size resolution, idle timeouts, range resume, checksum verification, and differential bypass.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
