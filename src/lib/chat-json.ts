/**
 * The on-disk snapshots and the HTTP API use the same JSON envelopes. Split
 * at chat and trace boundaries so neither side needs a history-sized string.
 * JSON.parse still handles each individual value, including all escaping.
 */
const BLOCK_CHARS = 128 * 1024;
const isSpace = (code: number) => code === 32 || code === 9 || code === 10 || code === 13;

export async function parseChatJson(
  input: AsyncIterable<Uint8Array>,
  onChat?: (chat: any) => void,
): Promise<Record<string, any>> {
  const iterator = input[Symbol.asyncIterator]();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let chunk = '';
  let offset = 0;
  let ended = false;

  async function advance(): Promise<boolean> {
    while (offset >= chunk.length && !ended) {
      const next = await iterator.next();
      ended = Boolean(next.done);
      try {
        chunk = ended ? decoder.decode() : decoder.decode(next.value, { stream: true });
      } catch {
        throw new SyntaxError('Invalid UTF-8 in chat JSON');
      }
      offset = 0;
    }
    return offset < chunk.length;
  }

  async function peek(): Promise<string> {
    do {
      while (offset < chunk.length && isSpace(chunk.charCodeAt(offset))) offset++;
      if (offset < chunk.length) return chunk[offset];
    } while (await advance());
    return '';
  }

  async function expect(token: string) {
    if (await peek() !== token) throw new SyntaxError('Unexpected token in chat JSON, expected ' + token);
    offset++;
  }

  // Called at the first non-whitespace character. Delimiters at depth zero
  // belong to the caller. Keep escape state across UTF-8 stream boundaries.
  async function value(): Promise<any> {
    let depth = 0;
    let quoted = false;
    let escaped = false;
    let prefix = '';
    do {
      const start = offset;
      for (; offset < chunk.length; offset++) {
        const code = chunk.charCodeAt(offset);
        if (quoted) {
          if (escaped) escaped = false;
          else if (code === 92) escaped = true;
          else if (code === 34) quoted = false;
        } else if (code === 34) quoted = true;
        else if (code === 123 || code === 91) depth++;
        else if (!depth && (code === 44 || code === 58 || code === 93 || code === 125)) {
          return JSON.parse(prefix + chunk.slice(start, offset));
        } else if (code === 125 || code === 93) depth--;
      }
      prefix += chunk.slice(start);
    } while (await advance());
    throw new SyntaxError('Incomplete chat JSON value');
  }

  async function array(chats: boolean): Promise<any[]> {
    const result: any[] = [];
    await expect('[');
    if (await peek() !== ']') {
      for (;;) {
        if (chats) {
          const chat = await object(false);
          if (onChat) onChat(chat);
          else result.push(chat);
        } else {
          await peek();
          result.push(await value());
        }
        if (await peek() === ']') break;
        await expect(',');
      }
    }
    offset++;
    return result;
  }

  async function object(root: boolean): Promise<Record<string, any>> {
    const result: Record<string, any> = Object.create(null);
    await expect('{');
    if (await peek() !== '}') {
      for (;;) {
        if (await peek() !== '"') throw new SyntaxError('Expected a JSON property name');
        const key: string = await value();
        if (Object.hasOwn(result, key)) throw new SyntaxError('Duplicate chat JSON property');
        await expect(':');
        const token = await peek();
        if (root && ['chats', 'sessions', 'chatHistory'].includes(key) && token === '[') {
          if (Object.hasOwn(result, 'chats')) throw new SyntaxError('Multiple chat lists in snapshot');
          result.chats = await array(true);
        } else if (root && (key === 'chat' || key === 'source') && token === '{') {
          result[key] = await object(false);
        } else if (!root && ['traceLogs', 'logs', 'messages'].includes(key) && token === '[') {
          result[key] = await array(false);
        } else {
          result[key] = await value();
        }
        if (await peek() === '}') break;
        await expect(',');
      }
    }
    offset++;
    return result;
  }

  try {
    const result = await peek() === '[' ? { chats: await array(true) } : await object(true);
    if (await peek()) throw new SyntaxError('Trailing data in chat JSON');
    return result;
  } finally {
    if (!ended) await iterator.return?.();
  }
}

export async function readChatBody(body: ReadableStream<Uint8Array> | null) {
  if (!body) throw new SyntaxError('Missing chat body');
  const reader = body.getReader();
  async function* bytes() {
    let complete = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          complete = true;
          return;
        }
        yield value;
      }
    } finally {
      if (!complete) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  return parseChatJson(bytes());
}

/** Each block is a complete JSON array. A trace is never cut or truncated. */
export function* traceBlocks(logs: readonly unknown[]): Generator<string> {
  let block = '';
  for (const log of logs) {
    const entry = JSON.stringify(log) ?? 'null';
    if (block && block.length + entry.length >= BLOCK_CHARS) {
      yield '[' + block + ']';
      block = '';
    }
    block += (block ? ',' : '') + entry;
  }
  if (block) yield '[' + block + ']';
}

function* chatParts(chat: any): Generator<string> {
  if (!chat || !Array.isArray(chat.traceLogs)) {
    yield JSON.stringify(chat) ?? 'null';
    return;
  }
  const { traceLogs, ...metadata } = chat;
  const head = JSON.stringify(metadata).slice(0, -1);
  yield head + (head.length > 1 ? ',' : '') + '"traceLogs":[';
  let separator = '';
  for (const block of traceBlocks(traceLogs)) {
    yield separator + block.slice(1, -1);
    separator = ',';
  }
  yield ']}';
}

export function* chatJsonParts(envelope: Record<string, any>): Generator<string> {
  const { chats, chat, source, ...metadata } = envelope;
  const head = JSON.stringify(metadata).slice(0, -1);
  let separator = head.length > 1 ? ',' : '';
  yield head;
  if (chats !== undefined) {
    yield separator + '"chats":[';
    let first = true;
    for (const item of chats) {
      if (!first) yield ',';
      yield* chatParts(item);
      first = false;
    }
    yield ']';
    separator = ',';
  }
  if (chat !== undefined) {
    yield separator + '"chat":';
    yield* chatParts(chat);
    separator = ',';
  }
  if (source !== undefined) {
    yield separator + '"source":';
    yield* chatParts(source);
  }
  yield '}';
}

/** Coalesce small fragments without joining large chats or splitting Unicode. */
export function* chatJsonBlocks(envelope: Record<string, any>): Generator<string> {
  let block = '';
  for (const part of chatJsonParts(envelope)) {
    if (block && block.length + part.length > BLOCK_CHARS) {
      yield block;
      block = '';
    }
    block += part;
  }
  if (block) yield block;
}
