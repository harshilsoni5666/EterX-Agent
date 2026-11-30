import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, open, realpath, rmdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import appPackage from '../../../package.json';
import { providerCliEnvironment } from '../agent/native-provider/cli';

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_RPC_LINE = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 64 * 1024;
const UPDATE_CODEX = 'Update the official Codex CLI to a version with built-in image generation.';
const CLIENT_INFO = { name: 'eterx', title: 'EterX', version: appPackage.version };
export const CODEX_IMAGE_MODEL = 'codex-imagegen';

function resolveCodexExecutable() {
  const windows = process.platform === 'win32';
  const executable = windows ? 'codex.exe' : 'codex';
  const { APPDATA, CODEX_HOME, ETERX_CODEX_CLI_PATH, PATH } = process.env;
  const home = homedir();
  const directories = [
    ...(PATH || '').split(path.delimiter),
    path.join(home, '.local', 'bin'),
    path.join(CODEX_HOME || path.join(home, '.codex'), 'bin'),
    ...(!windows ? ['/usr/local/bin', '/opt/homebrew/bin'] : APPDATA ? [path.join(APPDATA, 'npm')] : []),
  ].filter(directory => path.isAbsolute(directory));

  const candidates = directories.flatMap(directory => {
    const direct = path.join(directory, executable);
    if (!windows) return [direct];
    const architecture = process.arch === 'arm64' ? 'arm64' : 'x64';
    const triple = architecture === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    const npm = path.join(directory, 'node_modules', '@openai');
    const nativePackage = `codex-win32-${architecture}`;
    return [
      direct,
      ...[path.join(npm, 'codex', 'node_modules', '@openai', nativePackage), path.join(npm, nativePackage), path.join(npm, 'codex')]
        .map(root => path.join(root, 'vendor', triple, 'bin', executable)),
    ];
  });

  return (ETERX_CODEX_CLI_PATH ? [ETERX_CODEX_CLI_PATH] : candidates).find(candidate => {
    if (!path.isAbsolute(candidate) || (windows && path.extname(candidate).toLowerCase() !== '.exe')) return false;
    try {
      accessSync(candidate, windows ? constants.R_OK : constants.X_OK);
      return statSync(candidate).isFile();
    } catch { return false; }
  });
}

type RpcMessage = {
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: { code?: number; message?: string };
};

type CodexImageSession = {
  cwd: string;
  codexHome: string;
  request<T>(method: string, params: Record<string, unknown>): Promise<T>;
  onNotification(handler: (message: RpcMessage) => void): void;
};

async function withCodexImageSession<T>(
  operation: (session: CodexImageSession) => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const executable = resolveCodexExecutable();
  if (!executable) throw new Error('Install the official Codex CLI, make it available on PATH, and run codex login.');

  const cwd = await mkdtemp(path.join(tmpdir(), 'eterx-image-'));
  const env = providerCliEnvironment();
  if (process.env.CODEX_HOME) env.CODEX_HOME = process.env.CODEX_HOME;
  const child = spawn(executable, [
    'app-server', '--listen', 'stdio://',
    '--disable', 'hooks', '--disable', 'plugins', '--disable', 'shell_tool',
    '-c', 'model_provider="openai"', '-c', 'web_search="disabled"', '-c', 'mcp_servers={}',
  ], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const stopped = Promise.withResolvers<never>();
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<any>>>();
  let id = 0;
  let notify: ((message: RpcMessage) => void) | undefined;
  const abort = () => stopped.reject(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timeout = setTimeout(() => stopped.reject(new Error('Codex did not finish in time. Check the local Codex connection before retrying.')), timeoutMs);
  timeout.unref();
  child.on('error', () => stopped.reject(new Error('Could not start the official Codex CLI. Check your installation and try again.')));
  child.on('exit', () => stopped.reject(new Error('Codex app-server closed before completing the request.')));
  child.stdin.on('error', stopped.reject);
  child.stderr.resume();

  const send = (message: RpcMessage) => child.stdin.write(JSON.stringify(message) + '\n');
  const request: CodexImageSession['request'] = (method, params) => {
    const reply = Promise.withResolvers<any>();
    pending.set(++id, reply);
    send({ id, method, params });
    return reply.promise;
  };

  const receive = (line: string) => {
    let message: RpcMessage;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.id === undefined) {
      notify?.(message);
    } else if (message.method) {
      // The image turn has no permission to call client tools or request approvals.
      send({ id: message.id, error: { code: -32601, message: 'Only built-in image generation is available for this turn.' } });
    } else if (typeof message.id === 'number') {
      const reply = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reply?.reject(Object.assign(new Error(message.error.message || 'Codex rejected the request.'), { code: message.error.code }));
      else reply?.resolve(message.result);
    }
  };

  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let start = 0;
    let end: number;
    while ((end = buffer.indexOf('\n', start)) !== -1) {
      if (end - start > MAX_RPC_LINE) break;
      receive(buffer.slice(start, end));
      start = end + 1;
    }
    buffer = buffer.slice(start);
    if (buffer.length > MAX_RPC_LINE) {
      buffer = '';
      stopped.reject(new Error('Codex returned an image response that exceeds the size limit.'));
    }
  });

  try {
    return await Promise.race([stopped.promise, (async () => {
      const init = await request<{ codexHome?: string }>('initialize', {
        clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true },
      });
      send({ method: 'initialized' });
      const { account } = await request<{ account?: { type: string } }>('account/read', { refreshToken: false });
      if (account?.type !== 'chatgpt') throw new Error('Run codex login and sign in with ChatGPT to generate images using your plan.');
      const capabilities = await request<{ imageGeneration?: boolean }>('modelProvider/capabilities/read', {}).catch((error: Error & { code?: number }) => {
        if (error.code === -32601) throw new Error(UPDATE_CODEX);
        throw error;
      });
      if (!capabilities?.imageGeneration) throw new Error('The local Codex connection does not report image generation support.');
      return operation({ cwd, codexHome: init?.codexHome || '', request, onNotification: handler => { notify = handler; } });
    })()]);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
    child.stdin.end();
    child.kill();
    await closed;
    await rmdir(cwd).catch(() => undefined);
  }
}

type ImageItem = {
  type: 'imageGeneration';
  status: string;
  result?: string;
  savedPath?: string;
  failure?: { type?: string } | null;
};

async function readImageItem(item: ImageItem, codexHome: string, threadId: string): Promise<Buffer> {
  if (item.result) {
    const bytes = Buffer.from(item.result, 'base64');
    if (bytes.length <= MAX_IMAGE_BYTES) return bytes;
    throw new Error('Codex returned an image that exceeds the size limit.');
  }
  if (codexHome && path.isAbsolute(item.savedPath || '') && /^[a-z0-9-]+$/i.test(threadId)) {
    const directory = await realpath(path.join(codexHome, 'generated_images', threadId));
    const file = await realpath(item.savedPath!);
    if (path.dirname(file) === directory) {
      const handle = await open(file, 'r');
      try {
        const stat = await handle.stat();
        if (stat.isFile() && stat.size <= MAX_IMAGE_BYTES) return await handle.readFile();
      } finally {
        await handle.close();
      }
    }
  }
  throw new Error('Codex completed image generation but did not return a readable raster file.');
}

export function testCodexImageConnection(signal?: AbortSignal) {
  return withCodexImageSession(async () => ({
    model: CODEX_IMAGE_MODEL,
    message: 'Codex is signed in with ChatGPT and reports image generation support. The account’s access and limits are checked when generating.',
  }), 15_000, signal);
}

export function generateCodexImage(prompt: string, width: number, height: number, signal?: AbortSignal): Promise<Buffer> {
  return withCodexImageSession(async session => {
    const { thread } = await session.request<{ thread: { id: string } }>('thread/start', {
      cwd: session.cwd,
      ephemeral: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      environments: [],
      developerInstructions: 'Create exactly one image using the built-in image generation tool. Do not use other tools, run commands, or write workspace files. Finish once the tool returns.',
    });
    const finished = Promise.withResolvers<ImageItem>();
    let image: ImageItem | undefined;
    let limited = false;
    session.onNotification(({ method, params }) => {
      if (params?.threadId !== thread.id) return;
      if (method === 'item/completed' && params.item?.type === 'imageGeneration') {
        const item: ImageItem = params.item;
        if (item.status === 'completed') image ??= item;
        limited ||= item.failure?.type === 'usageLimitExceeded';
      }
      if (method === 'turn/completed') {
        if (image) finished.resolve(image);
        else if (limited) finished.reject(new Error('The signed-in ChatGPT account has reached its image generation limit.'));
        else if (params.turn?.error?.message) finished.reject(new Error(String(params.turn.error.message).slice(0, 500)));
        else finished.reject(new Error('Codex finished without generating an image. Check that image generation is enabled in Codex and available to the signed-in account.'));
      }
    });
    const composition = width > height ? 'landscape' : width < height ? 'portrait' : 'square';
    const [item] = await Promise.all([
      finished.promise,
      session.request('turn/start', {
        threadId: thread.id,
        effort: 'low',
        input: [{
          type: 'text',
          text: `Generate one raster image with a ${composition} composition, targeting ${width} × ${height} pixels.\n\nImage brief:\n${prompt}`,
          text_elements: [],
        }],
      }),
    ]);
    return readImageItem(item, session.codexHome, thread.id);
  }, 5 * 60_000, signal);
}
