'use strict';

const http = require('node:http');
const { randomBytes } = require('node:crypto');
const wait = require('node:timers/promises').setTimeout;

const DEFAULT_CONNECT_ORIGIN = (process.env.ETERX_CONNECT_URL || 'https://connect.harrsrssh.dpdns.org').replace(/\/+$/, '');

function randomSecret(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

async function callBackend(route, { method = 'GET', sessionToken, body, timeoutMs = 20_000, signal } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers = { 'Cache-Control': 'no-store' };
  if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${DEFAULT_CONNECT_ORIGIN}${route}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: combined,
    redirect: 'error',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `EterX-Connect request failed (${res.status}).`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * Opens Google sign-in via the user's browser, listens on a one-shot loopback
 * callback, and polls EterX-Connect concurrently so desktop auth succeeds even
 * if a browser blocks loopback fetches.
 */
async function signIn({ openExternal, desktopName, signal }) {
  if (typeof openExternal !== 'function') {
    throw new Error('Browser sign-in handler is unavailable.');
  }
  const pollToken = randomSecret(32);
  let resolved = false;
  let server = null;
  let resolveCode;
  let rejectCode;
  const loopbackPromise = new Promise((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  server = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/eterx-connect/callback' && req.method === 'GET') {
        const code = reqUrl.searchParams.get('code') || '';
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Access-Control-Allow-Origin': DEFAULT_CONNECT_ORIGIN,
          'Cache-Control': 'no-store',
        });
        res.end('<!doctype html><meta charset="utf-8"><body style="background:#000;color:#fff;font-family:sans-serif;display:grid;place-items:center;min-height:100vh"><div>Signed in to EterX-Connect. You can close this window.</div></body>');
        if (code && !resolved) resolveCode(code);
        return;
      }
      res.writeHead(404).end();
    } catch {
      res.writeHead(400).end();
    }
  });

  const port = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });

  const cleanup = () => {
    resolved = true;
    try { server.close(); server.closeAllConnections?.(); } catch {}
  };

  const onAbort = () => {
    cleanup();
    rejectCode(new DOMException('Aborted', 'AbortError'));
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const startUrl = new URL(`${DEFAULT_CONNECT_ORIGIN}/auth/google/start`);
    startUrl.searchParams.set('platform', 'desktop');
    if (port) startUrl.searchParams.set('redirect', `http://127.0.0.1:${port}/eterx-connect/callback`);
    startUrl.searchParams.set('poll', pollToken);
    await openExternal(startUrl.toString());

    const deadline = Date.now() + 5 * 60 * 1000;
    const loopbackSession = loopbackPromise.then(async (code) => {
      return callBackend('/api/auth/exchange', {
        method: 'POST',
        body: { code, clientType: 'desktop', deviceName: desktopName },
        signal,
      });
    });

    const pollSession = (async () => {
      while (Date.now() < deadline && !resolved) {
        signal?.throwIfAborted();
        await wait(1600, undefined, { signal });
        if (resolved) break;
        const result = await callBackend('/api/auth/poll', {
          method: 'POST',
          body: { pollToken, deviceName: desktopName },
          timeoutMs: 12_000,
          signal,
        }).catch((err) => (err?.status === 404 || err?.status === 409 ? { status: 'pending' } : Promise.reject(err)));
        if (result?.status === 'completed' && result.sessionToken) return result;
        if (result?.status === 'error') throw new Error(result.error || 'Google sign-in failed.');
      }
      throw new Error('Google sign-in timed out. Try again.');
    })();

    return await Promise.race([loopbackSession, pollSession]);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    cleanup();
  }
}

function provision({ sessionToken, port, desktopId, desktopName, connectSecret, signal }) {
  return callBackend('/api/desktop/provision', {
    method: 'POST',
    sessionToken,
    body: { port, desktopId, desktopName, connectSecret },
    timeoutMs: 30_000,
    signal,
  });
}

function heartbeat({ sessionToken, desktopName }) {
  return callBackend('/api/desktop/heartbeat', {
    method: 'POST',
    sessionToken,
    body: { desktopName },
    timeoutMs: 10_000,
  });
}

function offline({ sessionToken }) {
  return callBackend('/api/desktop/offline', {
    method: 'POST',
    sessionToken,
    timeoutMs: 6_000,
  });
}

function removeTunnel({ sessionToken }) {
  return callBackend('/api/desktop/tunnel', {
    method: 'DELETE',
    sessionToken,
    timeoutMs: 20_000,
  });
}

function signOut({ sessionToken }) {
  return callBackend('/api/auth/signout', {
    method: 'POST',
    sessionToken,
    timeoutMs: 10_000,
  });
}

module.exports = {
  DEFAULT_CONNECT_ORIGIN,
  signIn,
  provision,
  heartbeat,
  offline,
  removeTunnel,
  signOut,
};
