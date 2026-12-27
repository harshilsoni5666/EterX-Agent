import { randomBytes, randomUUID } from 'node:crypto';
import { AsyncResource } from 'node:async_hooks';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { openCodexSubscriptionSession } from '../codex-subscription-runtime';
import { parseProviderRetryResetAt } from '../limit-error';
import { requestedCodexFastAccount } from '../model-fast-mode';
import { isInlineImage, isInlineText, readNativeAttachment } from './shared';
import { acpTokenCounts, mergeNativeTotals, sumNativeCalls, type NativeCounts } from './usage';
import { NativeProviderSetupError, type NativeAttachment, type NativeTurn } from './types';

export type CodexPlan = NonNullable<Awaited<ReturnType<typeof openCodexSubscriptionSession>>>;
export type CodexInput = { type: 'text'; text: string; text_elements: never[] } | { type: 'image'; url: string };
export const PLAN_KEY_ENV = 'ETERX_TURN_PLAN_KEY';
const MAX_BODY = 100 * 1024 * 1024;
const text = (value: string): CodexInput => ({ type: 'text', text: value, text_elements: [] });

/** Some app-server versions omit cache details from thread/tokenUsage.
 * Observe the terminal Responses receipt before forwarding it to the CLI.
 * Never consume the stream twice or count a partial set of calls as a turn. */
function codexReceipts() {
  let requests = 0, measured = 0;
  let totals: NativeCounts | undefined;
  return {
    observe(stream: Readable) {
      requests++;
      let pending = '';
      let oversized = false;
      let seen = false;
      const inspect = (line: string) => {
        if (seen || !line.startsWith('data:') || !line.includes('"usage"')) return;
        try {
          const event = JSON.parse(line.slice(5));
          if (event?.type !== 'response.completed' && event?.type !== 'response.incomplete') return;
          const usage = acpTokenCounts(event.response?.usage);
          if (usage?.prompt_tokens === undefined) return;
          seen = true;
          measured++;
          totals = sumNativeCalls(totals, usage);
          stream.off('data', read);
          stream.off('end', finish);
        } catch { /* A malformed receipt must never interrupt delivery. */ }
      };
      const finish = () => { if (!oversized && pending) inspect(pending); };
      const read = (chunk: Buffer) => {
        // Only JSON keys and integer fields are needed. A one-byte decoding
        // keeps split UTF-8 sequences in unrelated text out of the parser.
        const lines = chunk.toString('latin1').split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!oversized && pending.length + lines[i].length <= 2 * 1024 * 1024) pending += lines[i];
          else oversized = true;
          if (i === lines.length - 1) break;
          if (!oversized) inspect(pending);
          pending = '';
          oversized = false;
        }
      };
      stream.on('data', read);
      stream.once('end', finish);
    },
    turnUsage(thread?: NativeCounts) {
      return requests && requests === measured ? mergeNativeTotals(totals, thread) : thread;
    },
  };
}

function bindCodexPlan(plan: CodexPlan, turn: NativeTurn) {
  const capabilities = (turn.context as { modelWireCapabilities?: string[] } | undefined)?.modelWireCapabilities;
  const fastAccount = requestedCodexFastAccount(plan.model.id, capabilities ?? []);
  return {
    plan, fastAccount, signal: turn.signal, cacheKey: turn.conversation?.cacheKey, receipts: codexReceipts(),
    fetch: AsyncResource.bind(async (url: string, init: RequestInit) => {
      await turn.beforeModelRequest?.(init.signal ?? turn.signal);
      return plan.fetch(url, init);
    }),
    pdfs: new Map<string, { type: 'input_file'; filename: string; file_data: string }>(),
  };
}

/** The CLI speaks HTTP Responses. Give it a short-lived local endpoint, never
 * Electron's socket secret, ChatGPT refresh token, or a reusable access token.
 * Each model call follows the very same lease, handoff and usage observer as
 * the direct client, even when several CLI sessions run concurrently. */
export async function openCodexTransport(plan: CodexPlan, turn: NativeTurn) {
  const transport = await listenCodexTransport(turn.conversation?.signal ?? turn.signal, Boolean(plan.catalog));
  transport.attach(plan, turn);
  return transport;
}

async function listenCodexTransport(lifetime: AbortSignal, hasCatalog: boolean) {
  const token = randomBytes(32).toString('base64url');
  lifetime.throwIfAborted();
  let binding: ReturnType<typeof bindCodexPlan> | undefined;
  let lastFailure: { status: number; retryAt?: number; planLimit?: boolean } | undefined;
  const server = createServer(async (request, response) => {
    const fail = (status: number) => {
      if (response.destroyed) return;
      if (response.headersSent) return response.destroy();
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ error: { message: 'Codex plan request unavailable.', type: 'invalid_request_error' } }));
    };
    const active = binding;
    if (!active || lifetime.aborted || active.signal.aborted || request.headers.origin || request.headers.authorization !== 'Bearer ' + token) {
      fail(403);
      return;
    }
    const { plan, signal, fastAccount, pdfs } = active;
    const endpoint = request.url?.split('?')[0];
    if (request.method === 'GET' && endpoint === '/v1/models' && plan.catalog) {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(plan.catalog));
      return;
    }
    if (request.method !== 'POST' || endpoint !== '/v1/responses') { fail(404); return; }
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    const requestSignal = AbortSignal.any([signal, controller.signal]);
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > MAX_BODY) { fail(413); return; }
        chunks.push(chunk);
      }
      if (binding !== active || signal.aborted) { fail(403); return; }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body?.model !== plan.model.id || body.stream !== true || !Array.isArray(body.input)) {
        fail(400);
        return;
      }
      body.store = false;
      // CLI-generated keys normally follow a random ephemeral thread ID.
      // Preserve routing across clean restarts without exposing chat IDs.
      if (process.env.ETERX_DISABLE_CONTEXT_CACHE === '1') {
        delete body.prompt_cache_key;
        delete body.prompt_cache_retention;
        delete body.prompt_cache_options;
      } else if (active.cacheKey) body.prompt_cache_key = active.cacheKey;
      // The bridge strips priority if the user resumes on a different profile.
      delete body.service_tier;
      if (plan.model.fast && fastAccount === plan.accountId) body.service_tier = 'priority';
      if (pdfs.size) {
        for (const item of body.input) {
          if (item?.role !== 'user' || !Array.isArray(item.content)) continue;
          item.content = item.content.flatMap((part: any) => {
            if (part?.type !== 'input_text' || typeof part.text !== 'string') return [part];
            return part.text.split(/(\[eterx-pdf:[a-f0-9-]{36}\])/g).filter(Boolean).map((value: string) =>
              pdfs.get(value) ?? { ...part, text: value });
          });
        }
      }
      const upstream = await active.fetch('https://api.openai.com/v1/responses', {
        method: 'POST', signal: requestSignal, body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', ...(fastAccount && { 'x-eterx-codex-fast-profile': fastAccount }) },
      });
      if (binding !== active || signal.aborted) { fail(403); return; }
      lastFailure = upstream.ok ? undefined : { status: upstream.status, retryAt: parseProviderRetryResetAt(upstream) };
      response.writeHead(upstream.status, { ...Object.fromEntries(upstream.headers), 'Cache-Control': 'no-store' });
      if (!upstream.body) { response.end(); return; }
      const stream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
      if (upstream.ok) active.receipts.observe(stream);
      if (upstream.status === 429 && lastFailure) {
        // A generic CLI rate-limit error can obscure the plan quota or reset time.
        const failure = lastFailure;
        let detail = '';
        stream.on('data', chunk => { if (detail.length < 65536) detail += chunk.toString('utf8').slice(0, 65536 - detail.length); });
        stream.once('end', () => {
          try {
            const error = JSON.parse(detail)?.error;
            failure.planLimit = error?.code === 'subscription_sharing_usage_limit_exceeded';
            failure.retryAt ??= parseProviderRetryResetAt({ error });
          } catch { /* Streaming errors are reported by the app-server. */ }
        });
      }
      await pipeline(stream, response, { signal: requestSignal });
    } catch {
      fail(502);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  server.unref();
  const detach = () => {
    binding?.pdfs.clear();
    binding = undefined;
    lastFailure = undefined;
  };
  const close = () => {
    lifetime.removeEventListener('abort', close);
    server.close();
    server.closeAllConnections();
    detach();
  };
  if (lifetime.aborted) { close(); lifetime.throwIfAborted(); }
  lifetime.addEventListener('abort', close, { once: true });
  return {
    token, url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
    hasCatalog, close, detach, failure: () => lastFailure,
    turnUsage: (thread?: NativeCounts) => binding?.receipts.turnUsage(thread) ?? thread,
    attach(plan: CodexPlan, turn: NativeTurn) { binding = bindCodexPlan(plan, turn); },
    async input(message: string, files: NativeAttachment[] = []): Promise<CodexInput[]> {
      if (!binding) throw new NativeProviderSetupError('Codex has no active turn.');
      const { plan, signal, pdfs } = binding;
      const parts = [text(message)];
      for (const file of files) {
        signal.throwIfAborted();
        const { name, mimeType, bytes } = await readNativeAttachment(file,
          (file.mimeType === 'application/pdf' ? 50 : 20) * 1024 * 1024);
        if (isInlineText(mimeType)) parts.push(text('Attachment ' + name + '\n' + bytes.toString('utf8')));
        else if (plan.model.imageInput !== false && isInlineImage(mimeType)) {
          parts.push({ type: 'image', url: 'data:' + mimeType + ';base64,' + bytes.toString('base64') });
        } else if (plan.model.imageInput !== false && mimeType === 'application/pdf') {
          // UserInput lacks a PDF variant. Expand only this turn's random
          // handles to the original bytes on every Responses replay.
          const id = '[eterx-pdf:' + randomUUID() + ']';
          pdfs.set(id, { type: 'input_file', filename: name, file_data: 'data:application/pdf;base64,' + bytes.toString('base64') });
          parts.push(text(id));
        } else throw new NativeProviderSetupError('The selected Codex model cannot open ' + name + '.');
      }
      return parts;
    },
  };
}
export type CodexTransport = Awaited<ReturnType<typeof openCodexTransport>>;
