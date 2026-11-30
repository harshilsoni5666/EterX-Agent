import assert from 'node:assert/strict';
import { applyRuntimeSearchSettings, executeSearchWithFailover, getNativeModelSearchCapability } from '../src/lib/search/search-runtime';

const originalFetch = globalThis.fetch;

async function run() {
try {
  assert.equal(getNativeModelSearchCapability({ selectedModelProvider: 'gemini', selectedModelName: 'gemini-3.5-flash' }).status, 'supported');
  assert.equal(getNativeModelSearchCapability({ selectedModelProvider: 'ollama', selectedModelName: 'llama3.2' }).status, 'unsupported');

  globalThis.fetch = (async () => new Response(JSON.stringify({
    output_text: 'Native model result',
    output: [{ type: 'message', content: [{ type: 'output_text', annotations: [{ type: 'url_citation', url: 'https://example.com/native', title: 'Native source' }] }] }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  applyRuntimeSearchSettings({
    preferModelSearch: true,
    provider: 'brave',
    apiKeys: { brave: ['external-key'] },
    baseURLs: { brave: 'https://api.search.brave.com/res/v1' },
  });
  const native = await executeSearchWithFailover(
    { action: 'search', query: 'native search test', numResults: 1 },
    { selectedModelProvider: 'openai', selectedModelName: 'gpt-5', runtimeSettings: { apiKeys: { openai: ['model-key'] } } },
  );
  assert.equal(native.provider, 'model');
  assert.equal(native.modelProvider, 'openai');
  assert.equal(native.results[0]?.url, 'https://example.com/native');

  let braveCalls = 0;
  const braveHeaders: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    braveCalls += 1;
    braveHeaders.push(new Headers(init?.headers).get('X-Subscription-Token') || '');
    if (braveCalls === 1) {
      return new Response(JSON.stringify({ error: 'rate limited' }), { status: 429, statusText: 'Too Many Requests' });
    }
    return new Response(JSON.stringify({ web: { results: [{ title: 'Recovered result', url: 'https://example.com/recovered' }] } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  applyRuntimeSearchSettings({
    provider: 'brave',
    fallbackProviders: [],
    apiKeys: { brave: ['first-key', 'second-key'] },
    baseURLs: { brave: 'https://api.search.brave.com/res/v1' },
  });
  const rotated = await executeSearchWithFailover({ action: 'search', query: 'rotation test', numResults: 1 });
  assert.equal(rotated.provider, 'brave');
  assert.equal(rotated.results[0]?.url, 'https://example.com/recovered');
  assert.equal(braveCalls, 2, 'the second key should be tried after the first key fails');
  assert.deepEqual(braveHeaders, ['first-key', 'second-key'], 'the entered provider key pool must be sent to the provider adapter');

  const providerCalls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const host = new URL(String(input)).hostname;
    providerCalls.push(host);
    if (host === 'api.search.brave.com') return new Response('primary rate limited', { status: 429, headers: { 'Retry-After': '3' } });
    return new Response(JSON.stringify({ results: [{ title: 'Fallback result', url: 'https://example.com/fallback' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  applyRuntimeSearchSettings({
    provider: 'brave',
    fallbackProviders: ['searxng'],
    apiKeys: { brave: ['primary-key'] },
    baseURLs: { brave: 'https://api.search.brave.com/res/v1', searxng: 'https://search.example.com' },
  });
  const retryContext = { runtimeSettings: { apiRetries: 1 } };
  const failedOver = await executeSearchWithFailover({ action: 'search', query: 'provider failover test', numResults: 1 }, retryContext);
  assert.equal(failedOver.provider, 'searxng');
  assert.equal(failedOver.results[0]?.url, 'https://example.com/fallback');
  assert.deepEqual(providerCalls, ['api.search.brave.com', 'search.example.com'], 'fallback should run before retrying the primary');
  assert.equal(failedOver.failedProviders?.some(item => item.provider === 'brave'), true);

  providerCalls.length = 0;
  await assert.rejects(
    () => executeSearchWithFailover({ query: 'pinned search', provider: 'brave' }, { runtimeSettings: { apiRetries: 0 } }),
    /No configured search route completed/,
  );
  assert.deepEqual(providerCalls, ['api.search.brave.com']);

  providerCalls.length = 0;
  globalThis.fetch = async input => {
    const host = new URL(String(input)).hostname;
    providerCalls.push(host);
    if (providerCalls.length === 1) return new Response('temporarily unavailable', { status: 503 });
    if (host === 'search.example.com') return new Response('invalid request', { status: 400 });
    return Response.json({ web: { results: [{ title: 'Retried result', url: 'https://example.com/retried' }] } });
  };
  const retried = await executeSearchWithFailover({ action: 'search', query: 'retry after fallbacks' }, retryContext);
  assert.equal(retried.provider, 'brave');
  assert.deepEqual(providerCalls, ['api.search.brave.com', 'search.example.com', 'api.search.brave.com']);

  await testStalledNativeSearch();

  let selfHostedURL = '';
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    selfHostedURL = String(input);
    return new Response(JSON.stringify({ data: { web: [{ title: 'Self-hosted result', url: 'https://example.com/self-hosted' }] } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  applyRuntimeSearchSettings({
    provider: 'firecrawl_selfhosted',
    fallbackProviders: [],
    baseURLs: { firecrawl_selfhosted: 'http://localhost:3002' },
  });
  const selfHosted = await executeSearchWithFailover({ action: 'search', query: 'self hosted test', numResults: 1 });
  assert.equal(selfHosted.provider, 'firecrawl_selfhosted');
  assert.equal(selfHosted.results[0]?.url, 'https://example.com/self-hosted');
  assert.equal(selfHostedURL, 'http://localhost:3002/v2/search');
  assert.deepEqual(selfHosted.providerCapabilities, ['search', 'read', 'crawl', 'map']);

  applyRuntimeSearchSettings({
    provider: 'brave',
    fallbackProviders: [],
    apiKeys: { brave: ['primary-key'] },
    baseURLs: { brave: 'https://api.search.brave.com/res/v1' },
    enabledServices: { brave: ['search'] },
  });
  await assert.rejects(
    () => executeSearchWithFailover({ action: 'extract', urls: ['https://example.com'] }),
    /read service is disabled/,
  );

  applyRuntimeSearchSettings({ enabled: false, provider: 'brave', apiKeys: { brave: ['primary-key'] } });
  await assert.rejects(
    () => executeSearchWithFailover({ action: 'search', query: 'disabled search test', numResults: 1 }),
    /disabled in External service settings/,
  );

  console.log('Search runtime failover integration checks passed.');
} finally {
  globalThis.fetch = originalFetch;
}
}

async function testStalledNativeSearch(): Promise<void> {
  applyRuntimeSearchSettings({
    preferModelSearch: true,
    provider: 'brave',
    fallbackProviders: [],
    apiKeys: { brave: ['external-key'] },
    baseURLs: { brave: 'https://api.search.brave.com/res/v1' },
  });
  const originalTimeout = AbortSignal.timeout;
  const deadline = new AbortController();
  const request = new AbortController();
  const watchdog = setTimeout(() => request.abort(), 2_000);
  let nativeAborted = false;
  const providerCalls: string[] = [];
  AbortSignal.timeout = milliseconds => milliseconds === 12_000 ? deadline.signal : originalTimeout(milliseconds);
  globalThis.fetch = async (input, init) => {
    const host = new URL(String(input)).hostname;
    providerCalls.push(host);
    if (host === 'api.openai.com') {
      const signal = init?.signal;
      assert.ok(signal);
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          nativeAborted = true;
          reject(signal.reason);
        }, { once: true });
        deadline.abort(new DOMException('Search route deadline reached.', 'TimeoutError'));
      });
    }
    return Response.json({ web: { results: [{ title: 'External result', url: 'https://example.com/external' }] } });
  };
  try {
    const result = await executeSearchWithFailover({ query: 'stalled native search' }, {
      abortSignal: request.signal,
      selectedModelProvider: 'openai',
      selectedModelName: 'gpt-5',
      runtimeSettings: { apiKeys: { openai: ['model-key'] } },
    });
    assert.equal(result.provider, 'brave');
    assert.match(result.modelSearch?.error || '', /timed out/);
    assert.equal(nativeAborted, true);
    assert.deepEqual(providerCalls, ['api.openai.com', 'api.search.brave.com']);
  } finally {
    clearTimeout(watchdog);
    AbortSignal.timeout = originalTimeout;
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
