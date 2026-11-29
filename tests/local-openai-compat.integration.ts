import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const readBody = async (request: http.IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
};

async function main(): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eterx-local-openai-'));
  process.env.ETERX_DATA_DIR = path.join(root, 'data');
  process.env.ETERX_WORKSPACE_ROOT = path.join(root, 'workspace');
  const chatsDir = path.join(process.env.ETERX_DATA_DIR, 'chats');
  await mkdir(chatsDir, { recursive: true });
  await writeFile(path.join(chatsDir, 'chats.json'), JSON.stringify({ version: 1, savedAt: 1, chats: [] }));
  const [{ applyRuntimeProviderBaseURLs }, { runDirectChat }, { patchChatSnapshot }] = await Promise.all([
    import('../src/lib/agent/provider-runtime'),
    import('../src/lib/chat/direct-chat'),
    import('../src/lib/chat-store'),
  ]);
  let sawAuthorization = '';
  let sawPath = '';
  let sawStreamingRequest = false;
  let messages: Array<{ role: string; content: unknown }> = [];
  const server = http.createServer(async (request, response) => {
    sawAuthorization = String(request.headers.authorization || '');
    sawPath = String(request.url || '');
    const body = JSON.parse(await readBody(request));
    sawStreamingRequest = body.stream === true;
    messages = body.messages;
    response.setHeader('content-type', 'text/event-stream');
    const chunk = (choice: unknown) => `data: ${JSON.stringify({
      id: 'chatcmpl-local-test', object: 'chat.completion.chunk', choices: [choice],
    })}\n\n`;
    response.write(chunk({ index: 0, delta: { role: 'assistant', content: 'local connector ok' }, finish_reason: null }));
    response.write(chunk({ index: 0, delta: {}, finish_reason: 'stop' }));
    response.end('data: [DONE]\n\n');
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not expose a port');

  try {
    applyRuntimeProviderBaseURLs({ vllm: `http://127.0.0.1:${address.port}` });
    const chatId = 'local-instructions-test';
    const instructions = [
      { id: 'format', title: 'Response format', text: 'Use the heading format_marker.' },
      { id: 'tone', title: 'Response tone', text: 'Use the tone tone_marker.' },
    ];
    const chat = { id: chatId, title: 'Test chat', traceLogs: [], chatInstructions: instructions };
    const send = (prompt: string, owner = chatId) => runDirectChat({
      chatId: owner, prompt, chatInstructions: owner === chatId ? instructions : undefined,
      selectedModel: { provider: 'vllm', modelId: 'local-test-model' },
      runtimeSettings: { apiKeys: { vllm: ['local-token'] } } as any,
    });
    const systemText = () => JSON.stringify(messages.filter(message => message.role === 'system'));
    const userText = () => JSON.stringify(messages.filter(message => message.role === 'user'));
    const result = await send('test local connector');

    assert.equal(result.text, 'local connector ok');
    assert.equal(sawPath, '/v1/chat/completions');
    assert.equal(sawAuthorization, 'Bearer local-token');
    assert.equal(sawStreamingRequest, true);
    assert.match(systemText(), /format_marker.*tone_marker/s);
    assert.doesNotMatch(userText(), /format_marker|tone_marker/);

    let snapshot = await patchChatSnapshot([chat], [chatId], Date.now());
    await send('follow up in the same chat');
    assert.match(systemText(), /format_marker.*tone_marker/s);
    assert.doesNotMatch(userText(), /format_marker|tone_marker/);

    snapshot = await patchChatSnapshot([{ ...chat, chatInstructions: [instructions[1]] }], [chatId], snapshot.savedAt + 1);
    await send('after cancelling one instruction');
    assert.doesNotMatch(systemText(), /format_marker/);
    assert.match(systemText(), /tone_marker/);

    snapshot = await patchChatSnapshot([{ ...chat, chatInstructions: [] }], [chatId], snapshot.savedAt + 1);
    await patchChatSnapshot([chat], [chatId], snapshot.savedAt + 1);
    await send('after cancelling all instructions');
    assert.doesNotMatch(systemText(), /format_marker|tone_marker/);

    await send('a separate chat', 'other-chat');
    assert.doesNotMatch(systemText(), /format_marker|tone_marker/);
  } finally {
    applyRuntimeProviderBaseURLs({});
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
      // Windows may hold the process-wide usage ledger open until exit.
      if (error.code !== 'EBUSY') throw error;
    });
  }

  console.log('local OpenAI-compatible connector integration tests passed');
}

void main();
