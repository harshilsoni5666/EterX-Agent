import assert from 'node:assert/strict';
import { availableCliUpdate } from '../src/lib/agent/cli-download';
import {
  applyRuntimeProviderBaseURLs,
  getProviderBaseURL,
  normalizeProviderBaseURL,
} from '../src/lib/agent/provider-runtime';

function testLocalBaseURLNormalization(): void {
  assert.equal(
    normalizeProviderBaseURL('ollama', 'http://localhost:11434'),
    'http://localhost:11434/v1',
  );
  assert.equal(
    normalizeProviderBaseURL('ollama', 'http://localhost:11434/api/tags'),
    'http://localhost:11434/v1',
  );
  assert.equal(
    normalizeProviderBaseURL('lmstudio', 'http://127.0.0.1:1234/v1/chat/completions'),
    'http://127.0.0.1:1234/v1',
  );
  assert.equal(
    normalizeProviderBaseURL('lmstudio', 'http://127.0.0.1:1234/api/v1/models'),
    'http://127.0.0.1:1234/v1',
  );
  assert.equal(
    normalizeProviderBaseURL('vllm', 'http://gpu-box:8000/v1/models'),
    'http://gpu-box:8000/v1',
  );
  assert.equal(
    normalizeProviderBaseURL('llamacpp', 'http://127.0.0.1:8080'),
    'http://127.0.0.1:8080/v1',
  );
}

function testRemoteAndCustomPaths(): void {
  assert.equal(
    normalizeProviderBaseURL('openrouter', 'https://openrouter.ai/api/v1/chat/completions'),
    'https://openrouter.ai/api/v1',
  );
  assert.equal(
    normalizeProviderBaseURL('custom', 'https://gateway.example/openai/v1/models'),
    'https://gateway.example/openai/v1',
  );
  assert.equal(
    normalizeProviderBaseURL('custom', 'https://gateway.example/api/openai'),
    'https://gateway.example/api/openai',
  );
}

function testRuntimeOverrideUsesTheNormalizedPath(): void {
  applyRuntimeProviderBaseURLs({ ollama: 'http://localhost:11434/api/tags' });
  assert.equal(getProviderBaseURL('ollama'), 'http://localhost:11434/v1');

  applyRuntimeProviderBaseURLs({});
  assert.equal(getProviderBaseURL('ollama'), 'http://127.0.0.1:11434/v1');
}

function testSubscriptionCliUpdateOffers(): void {
  assert.equal(availableCliUpdate('1.0.9', '1.0.100'), '1.0.100');
  assert.equal(availableCliUpdate('2.1.332-rc.1', '2.1.332'), '2.1.332');
  assert.equal(availableCliUpdate('2.1.332+local', '2.1.332'), null);
  assert.equal(availableCliUpdate('2.1.335', '2.1.332'), null);
  assert.equal(availableCliUpdate('2.1.332', '2.1.335-rc.1'), null);
  assert.equal(availableCliUpdate(null, '2.1.335'), null);
}

testLocalBaseURLNormalization();
testRemoteAndCustomPaths();
testRuntimeOverrideUsesTheNormalizedPath();
testSubscriptionCliUpdateOffers();
console.log('provider-runtime integration tests passed');
