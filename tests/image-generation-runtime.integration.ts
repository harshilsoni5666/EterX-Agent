import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyRuntimeImageSettings,
  executeImageGeneration,
  getImageGenerationRouteBrief,
  testImageProvider,
} from '../src/lib/image/image-generation-runtime';
import { IMAGE_PROVIDER_IDS } from '../src/lib/image/image-generation-config';
import { imageGenTool } from '../src/lib/agent/tools/core/imagegen';

const originalFetch = globalThis.fetch;
const originalAppUpdatesEnabled = process.env.ETERX_APP_UPDATES_ENABLED;
process.env.ETERX_APP_UPDATES_ENABLED = 'false';
const onePixelPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function run() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eterx-image-runtime-'));
  try {
    assert.equal(IMAGE_PROVIDER_IDS.includes('openai_codex' as never), false);

    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer openai-test-key');
      const body = JSON.parse(String(init?.body || '{}'));
      assert.equal(body.model, 'gpt-image-2');
      assert.equal(body.prompt, 'a test image');
      return new Response(JSON.stringify({ data: [{ b64_json: onePixelPng }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    applyRuntimeImageSettings({
      enabled: true,
      provider: 'openai',
      fallbackProviders: [],
      modelByProvider: { openai: 'gpt-image-2' },
      apiKeys: { openai: ['openai-test-key'] },
      baseURLs: { openai: 'https://openai.test/v1' },
    });
    const output = path.join(directory, 'generated.png');
    const generated = await executeImageGeneration({ prompt: 'a test image', width: 1024, height: 1024, filePath: output });
    assert.equal(generated.success, true);
    assert.equal(generated.provider, 'openai');
    assert.equal(generated.model, 'gpt-image-2');
    assert.deepEqual(await fs.readFile(output), Buffer.from(onePixelPng, 'base64'));
    assert.equal(calls[0], 'https://openai.test/v1/images/generations');
    assert.match(getImageGenerationRouteBrief(), /Active provider: OpenAI/);
    assert.match(getImageGenerationRouteBrief(), /gpt-image-2/);

    let fallbackCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fallbackCalls += 1;
      const url = String(input);
      if (url.includes('openai.test')) return new Response('primary failed', { status: 503, statusText: 'Unavailable' });
      assert.equal(url, 'https://xai.test/v1/images/generations');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer xai-test-key');
      return new Response(JSON.stringify({ data: [{ b64_json: onePixelPng }] }), { status: 200 });
    }) as typeof fetch;
    applyRuntimeImageSettings({
      enabled: true,
      provider: 'openai',
      fallbackProviders: ['xai'],
      modelByProvider: { openai: 'gpt-image-2', xai: 'grok-imagine-image-quality' },
      apiKeys: { openai: ['primary-key'], xai: ['xai-test-key'] },
      baseURLs: { openai: 'https://openai.test/v1', xai: 'https://xai.test/v1' },
    });
    const fallbackOutput = path.join(directory, 'fallback.png');
    const failedOver = await executeImageGeneration({ prompt: 'fallback image', filePath: fallbackOutput });
    assert.equal(failedOver.success, true);
    assert.equal(failedOver.provider, 'xai');
    assert.equal(fallbackCalls, 2);

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      assert.equal(String(input), 'https://openrouter.test/api/v1/images');
      return new Response(JSON.stringify({ data: [{ b64_json: onePixelPng }] }), { status: 200 });
    }) as typeof fetch;
    applyRuntimeImageSettings({
      provider: 'openrouter',
      fallbackProviders: [],
      modelByProvider: { openrouter: 'google/gemini-3.1-flash-image' },
      apiKeys: { openrouter: ['router-key'] },
      baseURLs: { openrouter: 'https://openrouter.test/api/v1' },
    });
    const openRouterOutput = path.join(directory, 'openrouter.png');
    const openRouter = await executeImageGeneration({ prompt: 'router image', filePath: openRouterOutput });
    assert.equal(openRouter.success, true);
    assert.equal(openRouter.provider, 'openrouter');

    applyRuntimeImageSettings({
      provider: 'openai',
      fallbackProviders: [],
      modelByProvider: { openai: 'gpt-image-2' },
      apiKeys: { openai: ['test-key'] },
      baseURLs: { openai: 'https://openai.test/v1' },
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(input), 'https://openai.test/v1/models');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-key');
      return new Response(JSON.stringify({ data: [{ id: 'gpt-image-2' }] }), { status: 200 });
    }) as typeof fetch;
    const probe = await testImageProvider('openai', 'test-key', 'gpt-image-2');
    assert.equal(probe.model, 'gpt-image-2');

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://krea.test/generate/image/krea/krea-2/medium') {
        assert.equal(JSON.parse(String(init?.body || '{}')).aspect_ratio, '1:1');
        return new Response(JSON.stringify({ result: { urls: ['https://media.example/krea.png'] } }), { status: 200 });
      }
      if (url === 'https://media.example/krea.png') return new Response(Buffer.from(onePixelPng, 'base64'), { status: 200, headers: { 'content-type': 'image/png' } });
      throw new Error(`Unexpected Krea request: ${url}`);
    }) as typeof fetch;
    applyRuntimeImageSettings({
      provider: 'krea',
      fallbackProviders: [],
      modelByProvider: { krea: 'krea/krea-2/medium' },
      apiKeys: { krea: ['krea-test-key'] },
      baseURLs: { krea: 'https://krea.test' },
    });
    const kreaOutput = path.join(directory, 'krea.png');
    const krea = await executeImageGeneration({ prompt: 'krea image', filePath: kreaOutput });
    assert.equal(krea.success, true);
    assert.equal(krea.provider, 'krea');

    applyRuntimeImageSettings({ provider: 'openai', fallbackProviders: [], apiKeys: { openai: ['test-key'] } });
    const progress: Array<{ ownerTraceId: string; result: { requestedCount: number; images: unknown[] } }> = [];
    const prompts: string[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      prompts.push(JSON.parse(String(init?.body)).prompt);
      return new Response(JSON.stringify({ data: [{ b64_json: onePixelPng }] }), { status: 200 });
    }) as typeof fetch;
    const batch = await imageGenTool.execute({
      prompt: 'Three ceramic cups in blue, green, and white in that order.',
      filename: path.join(directory, 'cup.png'), count: 3, enhancePrompt: false,
    }, { allowNetwork: true, ownerTraceId: 'image-batch', _onTrace: (event: typeof progress[number]) => progress.push(event) });
    assert.equal(batch.success, true);
    assert.equal(batch.requestedCount, 3);
    assert.deepEqual(batch.images.map((image: { name: string }) => image.name), ['cup.png', 'cup-2.png', 'cup-3.png']);
    assert.deepEqual(progress.map(event => [event.ownerTraceId, event.result.images.length]), [['image-batch', 1], ['image-batch', 2]]);
    assert.match(prompts[2], /image 3 of 3/);
    await Promise.all(batch.filesCreated.map(async (file: string) => {
      assert.deepEqual(await fs.readFile(file), Buffer.from(onePixelPng, 'base64'));
    }));

    let partialCalls = 0;
    globalThis.fetch = (async () => {
      partialCalls++;
      return partialCalls === 1
        ? new Response(JSON.stringify({ data: [{ b64_json: onePixelPng }] }), { status: 200 })
        : new Response('generation rejected', { status: 400 });
    }) as typeof fetch;
    const partial = await imageGenTool.execute({
      prompt: 'Two images', filename: path.join(directory, 'partial.png'), count: 2,
    }, { allowNetwork: true, runtimeSettings: { apiRetries: { maxRetries: 0 } } });
    assert.equal(partial.success, false);
    assert.equal(partial.images.length, 1);
    assert.match(partial.message, /Created 1 of 2 images/);
    assert.equal(partial.filesCreated[0], path.join(directory, 'partial.png'));

    let apiRequestsDuringCodex = 0;
    globalThis.fetch = (async () => {
      apiRequestsDuringCodex++;
      throw new Error('The Codex route must not submit an API-billed request.');
    }) as typeof fetch;
    const configuredCli = process.env.ETERX_CODEX_CLI_PATH;
    process.env.ETERX_CODEX_CLI_PATH = path.join(directory, 'missing-codex');
    try {
      const context = { selectedModelProvider: 'codex' };
      assert.match(getImageGenerationRouteBrief(context), /local Codex CLI/);
      const codex = await executeImageGeneration({ prompt: 'subscription image', filePath: output }, context);
      assert.equal(codex.success, false);
      assert.equal(codex.provider, 'codex');
      assert.match(codex.message, /codex login/);
      assert.equal(apiRequestsDuringCodex, 0);
      applyRuntimeImageSettings({ provider: 'krea', useCodexForPlanModels: false });
      assert.match(getImageGenerationRouteBrief(context), /Active provider: Krea/);
    } finally {
      if (configuredCli === undefined) delete process.env.ETERX_CODEX_CLI_PATH;
      else process.env.ETERX_CODEX_CLI_PATH = configuredCli;
    }

    applyRuntimeImageSettings({ enabled: false });
    const disabled = await executeImageGeneration({ prompt: 'disabled', filePath: path.join(directory, 'disabled.png') });
    assert.equal(disabled.success, false);
    assert.match(disabled.message, /disabled in External service settings/);
    console.log('Image generation runtime integration checks passed.');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalAppUpdatesEnabled === undefined) delete process.env.ETERX_APP_UPDATES_ENABLED;
    else process.env.ETERX_APP_UPDATES_ENABLED = originalAppUpdatesEnabled;
    await fs.rm(directory, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
