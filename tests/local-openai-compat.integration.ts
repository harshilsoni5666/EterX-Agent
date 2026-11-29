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
  const [
    { applyRuntimeProviderBaseURLs },
    { streamDirectChat },
    { patchChatSnapshot, loadChatById },
    { openPinnedChatInstructions },
    { readChatContextUsage },
    { sumContextUsageBreakdown },
  ] = await Promise.all([
    import('../src/lib/agent/provider-runtime'),
    import('../src/lib/chat/direct-chat'),
    import('../src/lib/chat-store'),
    import('../src/lib/chat-instructions.server'),
    import('../src/lib/chat-context-usage'),
    import('../src/lib/context-usage-breakdown'),
  ]);
  let sawAuthorization = '';
  let sawPath = '';
  let sawStreamingRequest = false;
  let messages: Array<{ role: string; content: unknown }> = [];
  const compactionRequests: string[] = [];
  const capsule = [
    'Active objective', 'Binding constraints', 'Current execution state', 'Completed work and evidence',
    'Files, artifacts, and exact references', 'Decisions and rationale', 'Failures, risks, and unresolved questions',
    'Next actions', 'Recent interaction continuity',
  ].map(heading => `# ${heading}\n${'Keep the ordinary conversation state and continue from the latest human request. '.repeat(3)}`).join('\n\n');
  const server = http.createServer(async (request, response) => {
    sawAuthorization = String(request.headers.authorization || '');
    sawPath = String(request.url || '');
    const raw = await readBody(request);
    const body = JSON.parse(raw);
    sawStreamingRequest = body.stream === true;
    const isCompaction = String(body.messages?.[0]?.content).includes('loss-aware agent state transfer');
    if (isCompaction) compactionRequests.push(raw);
    else messages = body.messages;
    response.setHeader('content-type', 'text/event-stream');
    const chunk = (choice: unknown) => `data: ${JSON.stringify({
      id: 'chatcmpl-local-test', object: 'chat.completion.chunk', choices: [choice],
    })}\n\n`;
    response.write(chunk({ index: 0, delta: { role: 'assistant', content: isCompaction ? capsule : 'local connector ok' }, finish_reason: null }));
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
    let traces: Record<string, unknown>[] = [];
    const send = (prompt: string, options: Partial<Parameters<typeof streamDirectChat>[0]> = {}) => {
      traces = [];
      return streamDirectChat({
        chatId, prompt, useChatInstructions: true,
        selectedModel: { provider: 'vllm', modelId: 'local-test-model' },
        runtimeSettings: { apiKeys: { vllm: ['local-token'] } } as any,
        ...options,
      }, event => traces.push(event));
    };
    const systemText = () => JSON.stringify(messages.filter(message => message.role === 'system'));
    const userText = () => JSON.stringify(messages.filter(message => message.role === 'user'));
    const pinReader = await openPinnedChatInstructions(chatId, instructions, true);
    const firstPin = pinReader();
    const result = await send('test local connector', { chatInstructions: instructions });

    assert.equal(result.text, 'local connector ok');
    assert.equal(sawPath, '/v1/chat/completions');
    assert.equal(sawAuthorization, 'Bearer local-token');
    assert.equal(sawStreamingRequest, true);
    assert.match(systemText(), /format_marker.*tone_marker/s);
    assert.doesNotMatch(userText(), /format_marker|tone_marker/);
    assert.match(systemText(), /\[CHAT INSTRUCTIONS\]/);
    assert.equal(systemText().match(/\[CHAT INSTRUCTIONS\]/g)?.length, 1);

    let snapshot = await patchChatSnapshot([chat], [chatId], Date.now());
    assert.equal(pinReader(), firstPin, 'persisting the first request should keep the same instruction block');
    await send('follow up in the same chat');
    assert.match(systemText(), /format_marker.*tone_marker/s);
    assert.doesNotMatch(userText(), /format_marker|tone_marker/);

    const longHistory = Array.from({ length: 28 }, (_, index) => ({
      role: index % 2 ? 'model' as const : 'user' as const,
      parts: [{ text: `Conversation message ${index}. ${'Ordinary discussion and task context. '.repeat(85)}` }],
    }));
    await send('continue after reducing the old history', {
      history: longHistory,
      contextCompaction: { enabled: true, activeContextWindow: 16_000 },
    });
    assert.ok(compactionRequests.length > 0, 'the fixture must invoke the compaction model');
    assert.ok(traces.some(trace => trace.type === 'context_compaction' && trace.phase === 'compacted'));
    assert.doesNotMatch(compactionRequests.join('\n'), /format_marker|tone_marker|\[CHAT INSTRUCTIONS\]/);
    assert.match(systemText(), /format_marker.*tone_marker/s);
    assert.equal(systemText().match(/\[CHAT INSTRUCTIONS\]/g)?.length, 1);
    assert.doesNotMatch(userText(), /format_marker|tone_marker/);
    const selectedModel = { provider: 'vllm', modelId: 'local-test-model' };
    const measure = (selected: typeof instructions) => readChatContextUsage({ logs: traces, selectedModel, chatInstructions: selected });
    const measured = measure(instructions)!;
    assert.ok(measured.breakdown!.instructions > 0);
    assert.equal(sumContextUsageBreakdown(measured.breakdown!), measured.usedTokens);

    snapshot = await patchChatSnapshot([{ ...chat, chatInstructions: [instructions[1]] }], [chatId], snapshot.savedAt + 1);
    assert.doesNotMatch(pinReader().prompt, /format_marker/);
    assert.match(pinReader().prompt, /tone_marker/);
    assert.ok(measure([instructions[1]])!.breakdown!.instructions < measure(instructions)!.breakdown!.instructions);
    assert.equal(measure([])?.breakdown?.instructions, 0, 'the meter should hide a cancelled category before another turn');
    await send('after cancelling one instruction');
    assert.doesNotMatch(systemText(), /format_marker/);
    assert.match(systemText(), /tone_marker/);

    snapshot = await patchChatSnapshot([{ ...chat, chatInstructions: [] }], [chatId], snapshot.savedAt + 1);
    await patchChatSnapshot([chat], [chatId], snapshot.savedAt + 1);
    assert.deepEqual((await loadChatById(chatId) as typeof chat).chatInstructions, []);
    assert.equal(pinReader().prompt, '');
    await send('after cancelling all instructions', { chatInstructions: instructions });
    assert.doesNotMatch(systemText(), /format_marker|tone_marker/);

    await send('a separate chat', { chatId: 'other-chat' });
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
