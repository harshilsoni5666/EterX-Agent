const encoder = new TextEncoder();
const decoder = new TextDecoder();

const IDLE_TUNNEL_MS = 14 * 24 * 60 * 60 * 1000;
const OAUTH_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const LOOPBACK_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/eterx-connect\/callback$/;
const CUSTOM_REDIRECT_RE = /^(?:eterx-agent|eterx(?:-dev|-preview)?):\/\/connect$/;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      ...extraHeaders,
    },
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    },
  });
}

function b64urlEncode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function randomSecret(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return b64urlEncode(buf);
}

async function sha256Bytes(value) {
  const buf = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return new Uint8Array(buf);
}

async function sha256Hex(value) {
  const bytes = await sha256Bytes(value);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Base64Url(value) {
  return b64urlEncode(await sha256Bytes(value));
}

async function importAesKey(secretBase64) {
  const keyBytes = await sha256Bytes(secretBase64);
  return crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptSecret(plaintext, keyMaterial) {
  const key = await importAesKey(keyMaterial);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext));
  return `v1.${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(encrypted))}`;
}

async function decryptSecret(payload, keyMaterial) {
  if (!payload || typeof payload !== 'string' || !payload.startsWith('v1.')) return null;
  const parts = payload.split('.');
  if (parts.length !== 3) return null;
  const key = await importAesKey(keyMaterial);
  const iv = b64urlDecode(parts[1]);
  const ciphertext = b64urlDecode(parts[2]);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return decoder.decode(decrypted);
}

function isAllowedRedirect(uri) {
  if (!uri || typeof uri !== 'string' || uri.length > 256) return false;
  if (CUSTOM_REDIRECT_RE.test(uri)) return true;
  const match = LOOPBACK_RE.exec(uri);
  if (!match) return false;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderStatusPage({ ok, platform, email, name, redirectUri, code, errorMessage }) {
  const safeEmail = escapeHtml(email);
  const safeName = escapeHtml(name);
  const safeError = escapeHtml(errorMessage);
  const isMobile = platform === 'mobile';
  const targetUrl = ok && redirectUri
    ? `${redirectUri}${redirectUri.includes('?') ? '&' : '?'}code=${encodeURIComponent(code)}`
    : '';
  const isLoopback = targetUrl && LOOPBACK_RE.test(redirectUri || '');
  const isDeepLink = targetUrl && CUSTOM_REDIRECT_RE.test(redirectUri || '');

  const primaryAction = ok && isDeepLink
    ? `<a id="open-btn" class="btn" href="${escapeHtml(targetUrl)}">Open EterX Remote</a>`
    : ok && platform === 'desktop'
      ? `<a id="open-btn" class="btn" href="eterx-agent://connect">Return to EterX Agent</a>`
      : '';

  const subtitle = ok
    ? isMobile
      ? 'Your phone is ready to link automatically with your EterX Agent computer.'
      : 'Your desktop session is authenticated. You can return to EterX Agent now.'
    : safeError || 'Authentication did not complete. Return to the app and try again.';

  const script = ok
    ? `<script>
(function() {
  var isLoopback = ${JSON.stringify(Boolean(isLoopback))};
  var isDeepLink = ${JSON.stringify(Boolean(isDeepLink))};
  var targetUrl = ${JSON.stringify(targetUrl)};
  var note = document.getElementById('redirect-note');
  if (isLoopback && targetUrl) {
    fetch(targetUrl, { mode: 'no-cors' }).then(function() {
      if (note) note.textContent = 'Connected to EterX Agent on this computer. You can close this tab.';
    }).catch(function() {
      if (note) note.textContent = 'Synced via EterX-Connect. Return to the EterX Agent window.';
    });
  } else if (isDeepLink && targetUrl) {
    setTimeout(function() { window.location.href = targetUrl; }, 1050);
  }
})();
</script>`
    : '';

  return html(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<meta name="theme-color" content="#000000" />
<title>EterX-Connect · ${ok ? 'Signed in' : 'Sign-in failed'}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100svh;
    background: #000000;
    color: #f4f4f5;
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .card {
    width: 100%;
    max-width: 420px;
    background: #0b0c0f;
    border: 1px solid rgba(255,255,255,0.11);
    border-radius: 24px;
    padding: 34px 28px;
    text-align: center;
    box-shadow: 0 24px 80px rgba(0,0,0,0.7);
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    font-size: 14px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: #a1a1aa;
    margin-bottom: 24px;
  }
  .badge {
    width: 58px;
    height: 58px;
    border-radius: 18px;
    margin: 0 auto 18px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: ${ok ? 'rgba(50,155,112,0.14)' : 'rgba(239,68,68,0.14)'};
    border: 1px solid ${ok ? 'rgba(50,155,112,0.4)' : 'rgba(239,68,68,0.4)'};
    color: ${ok ? '#34d399' : '#f87171'};
  }
  h1 {
    margin: 0 0 8px;
    font-size: 22px;
    line-height: 1.25;
    font-weight: 650;
    color: #ffffff;
  }
  .brand-title {
    font-size: 13px;
    font-weight: 600;
    color: #60a5fa;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    margin-bottom: 14px;
  }
  p {
    margin: 0;
    font-size: 14.5px;
    line-height: 1.55;
    color: #a1a1aa;
  }
  .account-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-top: 18px;
    padding: 8px 14px;
    border-radius: 999px;
    background: rgba(255,255,255,0.05);
    border: 1px solid rgba(255,255,255,0.09);
    font-size: 13px;
    color: #e4e4e7;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #34d399;
    flex: none;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    margin-top: 24px;
    padding: 13px 18px;
    border-radius: 14px;
    background: #ffffff;
    color: #000000;
    font-size: 14.5px;
    font-weight: 600;
    text-decoration: none;
    transition: opacity .15s ease;
  }
  .btn:active { opacity: .82; }
  .note {
    margin-top: 14px;
    font-size: 12.5px;
    color: #71717a;
  }
</style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="20" height="20" rx="6" fill="#18181b" stroke="rgba(255,255,255,0.22)" />
        <path d="M7.5 14.5L10.8 9.2L13.5 12.6L16.5 8.5" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <span>EterX</span>
    </div>
    <div class="badge" aria-hidden="true">
      ${ok
        ? '<svg width="28" height="28" viewBox="0 0 24 24" fill="none"><path d="M5 13l4 4L19 7" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        : '<svg width="28" height="28" viewBox="0 0 24 24" fill="none"><path d="M18 6L6 18M6 6l12 12" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>'}
    </div>
    <h1>${ok ? 'You are successfully signed in' : 'Sign-in could not complete'}</h1>
    <div class="brand-title">EterX-Connect</div>
    <p>${subtitle}</p>
    ${ok && safeEmail ? `<div class="account-pill" title="${safeEmail}"><span class="dot"></span><span>${safeName ? `${safeName} · ${safeEmail}` : safeEmail}</span></div>` : ''}
    ${primaryAction}
    <div id="redirect-note" class="note">${ok ? (isMobile ? 'Redirecting back to EterX Remote…' : 'Completing connection with EterX Agent…') : ''}</div>
  </main>
  ${script}
</body>
</html>`, ok ? 200 : 400);
}

async function cfApi(env, route, method = 'GET', body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.CF_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    const code = data?.errors?.[0]?.code;
    if (method === 'DELETE' && (code === 81044 || (code === 1002 && res.status === 404))) return null;
    const msg = data?.errors?.[0]?.message || `Cloudflare HTTP ${res.status}`;
    throw new Error(`Cloudflare error: ${msg}`);
  }
  return data.result;
}

async function removeCloudflareTunnel(env, row) {
  const accountId = env.CF_ACCOUNT_ID;
  const zoneId = env.CF_ZONE_ID;
  if (row.dns_record_id) {
    await cfApi(env, `/zones/${zoneId}/dns_records/${row.dns_record_id}`, 'DELETE').catch(() => null);
  }
  if (row.tunnel_id) {
    await cfApi(env, `/accounts/${accountId}/cfd_tunnel/${row.tunnel_id}/connections`, 'DELETE').catch(() => null);
    await cfApi(env, `/accounts/${accountId}/cfd_tunnel/${row.tunnel_id}`, 'DELETE').catch(() => null);
  }
}

async function cleanupExpired(env, now = Date.now()) {
  const cutoff = now - IDLE_TUNNEL_MS;
  await env.DB.prepare('DELETE FROM oauth_transactions WHERE expires_at < ?').bind(now).run();
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now).run();

  const stale = await env.DB.prepare(
    'SELECT user_sub, tunnel_id, dns_record_id FROM tunnels WHERE last_active_at < ? LIMIT 25',
  ).bind(cutoff).all();

  let removed = 0;
  for (const row of stale.results || []) {
    try {
      await removeCloudflareTunnel(env, row);
      await env.DB.prepare('DELETE FROM tunnels WHERE user_sub = ?').bind(row.user_sub).run();
      removed++;
    } catch {
      // Leave row in place so next scheduled pass can retry.
    }
  }
  return removed;
}

async function authenticateSession(request, env) {
  const header = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+([\w-]{32,128})$/.exec(header);
  if (!match) return null;
  const tokenHash = await sha256Hex(match[1]);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT s.token_hash, s.user_sub, s.client_type, s.device_name, s.expires_at,
            u.email, u.name, u.picture
     FROM sessions s
     JOIN users u ON u.google_sub = s.user_sub
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).bind(tokenHash, now).first();
  if (!row) return null;
  await env.DB.prepare('UPDATE sessions SET last_used_at = ? WHERE token_hash = ?').bind(now, tokenHash).run();
  await env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE google_sub = ?').bind(now, row.user_sub).run();
  return row;
}

async function readJsonBody(request, maxBytes = 8192) {
  const text = await request.text();
  if (text.length > maxBytes) throw new Error('Request payload too large.');
  return text ? JSON.parse(text) : {};
}

async function provisionTunnelForUser(env, session, body) {
  const port = Number(body?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return json({ error: 'Valid local gateway port is required.' }, 400);
  }
  const desktopName = typeof body?.desktopName === 'string' && body.desktopName.trim()
    ? body.desktopName.trim().slice(0, 80)
    : 'EterX Computer';
  const desktopId = typeof body?.desktopId === 'string' && body.desktopId.trim()
    ? body.desktopId.trim().slice(0, 80)
    : 'default';
  const connectSecret = typeof body?.connectSecret === 'string' && body.connectSecret.trim().length >= 32
    ? body.connectSecret.trim().slice(0, 128)
    : '';
  if (!connectSecret) {
    return json({ error: 'Valid desktop connectSecret is required.' }, 400);
  }

  const now = Date.now();
  const accountId = env.CF_ACCOUNT_ID;
  const zoneId = env.CF_ZONE_ID;
  const rootDomain = env.CONNECT_ROOT_DOMAIN;

  const existing = await env.DB.prepare('SELECT * FROM tunnels WHERE user_sub = ?').bind(session.user_sub).first();
  const shortTag = (await sha256Hex(`${session.user_sub}:${rootDomain}`)).slice(0, 10);
  const hostname = existing?.hostname || `c-${shortTag}.${rootDomain}`;
  const tunnelName = existing?.tunnel_name || `eterx-u-${shortTag}`;

  let tunnelId = existing?.tunnel_id || '';
  if (tunnelId) {
    const check = await cfApi(env, `/accounts/${accountId}/cfd_tunnel/${tunnelId}`).catch(() => null);
    if (!check || check.deleted_at) tunnelId = '';
  }

  if (!tunnelId) {
    const matching = await cfApi(env, `/accounts/${accountId}/cfd_tunnel?is_deleted=false&name=${encodeURIComponent(tunnelName)}`);
    const reused = Array.isArray(matching) ? matching.find((t) => t.name === tunnelName && !t.deleted_at) : null;
    if (reused) {
      tunnelId = reused.id;
    } else {
      const created = await cfApi(env, `/accounts/${accountId}/cfd_tunnel`, 'POST', {
        name: tunnelName,
        config_src: 'cloudflare',
      });
      tunnelId = created.id;
    }
  }

  await cfApi(env, `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`, 'PUT', {
    config: {
      ingress: [
        { hostname, service: `http://127.0.0.1:${port}` },
        { service: 'http_status:404' },
      ],
    },
  });

  let dnsRecordId = existing?.dns_record_id || '';
  const dnsMatches = await cfApi(env, `/zones/${zoneId}/dns_records?name=${encodeURIComponent(hostname)}`);
  const targetCname = `${tunnelId}.cfargotunnel.com`;
  const matchingDns = Array.isArray(dnsMatches) ? dnsMatches.find((r) => r.type === 'CNAME') : null;
  if (matchingDns) {
    dnsRecordId = matchingDns.id;
    if (matchingDns.content !== targetCname || !matchingDns.proxied) {
      await cfApi(env, `/zones/${zoneId}/dns_records/${dnsRecordId}`, 'PATCH', {
        type: 'CNAME',
        name: hostname,
        content: targetCname,
        proxied: true,
        comment: `eterx-connect:${shortTag}`,
      });
    }
  } else {
    const createdDns = await cfApi(env, `/zones/${zoneId}/dns_records`, 'POST', {
      type: 'CNAME',
      name: hostname,
      content: targetCname,
      proxied: true,
      comment: `eterx-connect:${shortTag}`,
    });
    dnsRecordId = createdDns.id;
  }

  const tunnelToken = await cfApi(env, `/accounts/${accountId}/cfd_tunnel/${tunnelId}/token`);
  const tunnelTokenEnc = await encryptSecret(tunnelToken, env.TOKEN_ENCRYPTION_KEY);
  const connectSecretEnc = await encryptSecret(connectSecret, env.TOKEN_ENCRYPTION_KEY);

  await env.DB.prepare(
    `INSERT INTO tunnels (
       user_sub, tunnel_id, tunnel_name, hostname, dns_record_id,
       tunnel_token_enc, connect_secret_enc, desktop_name, desktop_id,
       desktop_port, online, last_active_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(user_sub) DO UPDATE SET
       tunnel_id = excluded.tunnel_id,
       tunnel_name = excluded.tunnel_name,
       hostname = excluded.hostname,
       dns_record_id = excluded.dns_record_id,
       tunnel_token_enc = excluded.tunnel_token_enc,
       connect_secret_enc = excluded.connect_secret_enc,
       desktop_name = excluded.desktop_name,
       desktop_id = excluded.desktop_id,
       desktop_port = excluded.desktop_port,
       online = 1,
       last_active_at = excluded.last_active_at`,
  ).bind(
    session.user_sub,
    tunnelId,
    tunnelName,
    hostname,
    dnsRecordId,
    tunnelTokenEnc,
    connectSecretEnc,
    desktopName,
    desktopId,
    port,
    now,
    existing?.created_at || now,
  ).run();

  return json({
    tunnelId,
    hostname,
    url: `https://${hostname}`,
    tunnelToken,
    user: {
      sub: session.user_sub,
      email: session.email,
      name: session.name,
      picture: session.picture,
    },
  });
}

async function handleGoogleStart(request, env, url) {
  const platform = url.searchParams.get('platform') === 'mobile' ? 'mobile' : 'desktop';
  const redirect = url.searchParams.get('redirect') || '';
  if (redirect && !isAllowedRedirect(redirect)) {
    return json({ error: 'Invalid redirect URI.' }, 400);
  }
  const pollToken = url.searchParams.get('poll') || '';
  const pollTokenHash = pollToken.length >= 24 ? await sha256Hex(pollToken) : null;

  const state = randomSecret(24);
  const codeVerifier = randomSecret(32);
  const codeChallenge = await sha256Base64Url(codeVerifier);
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO oauth_transactions (state, platform, code_verifier, poll_token_hash, redirect_uri, status, expires_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
  ).bind(state, platform, codeVerifier, pollTokenHash, redirect || null, now + OAUTH_TTL_MS).run();

  const backendOrigin = env.CONNECT_BACKEND_ORIGIN || url.origin;
  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', `${backendOrigin}/auth/google/callback`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'openid email profile');
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('prompt', 'select_account');
  authUrl.searchParams.set('state', state);

  return Response.redirect(authUrl.toString(), 302);
}

async function handleGoogleCallback(request, env, url) {
  const oauthError = url.searchParams.get('error');
  const state = url.searchParams.get('state') || '';
  const code = url.searchParams.get('code') || '';
  const now = Date.now();

  const tx = state
    ? await env.DB.prepare('SELECT * FROM oauth_transactions WHERE state = ?').bind(state).first()
    : null;

  const platform = tx?.platform || 'desktop';
  if (!tx || tx.expires_at <= now || tx.status !== 'pending') {
    return renderStatusPage({
      ok: false,
      platform,
      errorMessage: 'Sign-in link expired or already used. Start sign-in again.',
    });
  }

  if (oauthError || !code) {
    const message = oauthError === 'access_denied' ? 'Google sign-in was canceled.' : 'Google sign-in failed.';
    await env.DB.prepare(
      `UPDATE oauth_transactions SET status = 'error', error_message = ? WHERE state = ?`,
    ).bind(message, state).run();
    return renderStatusPage({ ok: false, platform, errorMessage: message });
  }

  const backendOrigin = env.CONNECT_BACKEND_ORIGIN || url.origin;
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      code,
      code_verifier: tx.code_verifier,
      grant_type: 'authorization_code',
      redirect_uri: `${backendOrigin}/auth/google/callback`,
    }),
  });
  const tokenJson = await tokenRes.json().catch(() => null);
  if (!tokenRes.ok || !tokenJson?.access_token) {
    await env.DB.prepare(
      `UPDATE oauth_transactions SET status = 'error', error_message = ? WHERE state = ?`,
    ).bind('Could not verify Google sign-in token.', state).run();
    return renderStatusPage({
      ok: false,
      platform,
      errorMessage: 'Could not verify Google sign-in token. Please try again.',
    });
  }

  const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${tokenJson.access_token}` },
  });
  const userJson = await userRes.json().catch(() => null);
  if (!userRes.ok || !userJson?.sub || !userJson?.email) {
    await env.DB.prepare(
      `UPDATE oauth_transactions SET status = 'error', error_message = ? WHERE state = ?`,
    ).bind('Could not load Google account profile.', state).run();
    return renderStatusPage({
      ok: false,
      platform,
      errorMessage: 'Could not read your Google email profile.',
    });
  }

  if (userJson.email_verified === false) {
    return renderStatusPage({
      ok: false,
      platform,
      errorMessage: 'Please verify your Google email address before using EterX-Connect.',
    });
  }

  await env.DB.prepare(
    `INSERT INTO users (google_sub, email, name, picture, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(google_sub) DO UPDATE SET
       email = excluded.email,
       name = excluded.name,
       picture = excluded.picture,
       last_seen_at = excluded.last_seen_at`,
  ).bind(
    String(userJson.sub),
    String(userJson.email).toLowerCase(),
    userJson.name ? String(userJson.name).slice(0, 120) : null,
    userJson.picture ? String(userJson.picture).slice(0, 500) : null,
    now,
    now,
  ).run();

  const exchangeCode = randomSecret(32);
  const exchangeCodeHash = await sha256Hex(exchangeCode);
  await env.DB.prepare(
    `UPDATE oauth_transactions
     SET status = 'completed', exchange_code_hash = ?, user_sub = ?, expires_at = ?
     WHERE state = ? AND status = 'pending'`,
  ).bind(exchangeCodeHash, String(userJson.sub), now + 5 * 60 * 1000, state).run();

  return renderStatusPage({
    ok: true,
    platform,
    email: String(userJson.email).toLowerCase(),
    name: userJson.name ? String(userJson.name) : '',
    redirectUri: tx.redirect_uri,
    code: exchangeCode,
  });
}

async function issueSession(env, userSub, clientType, deviceName) {
  const sessionToken = randomSecret(32);
  const tokenHash = await sha256Hex(sessionToken);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO sessions (token_hash, user_sub, client_type, device_name, created_at, expires_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(tokenHash, userSub, clientType, deviceName || null, now, now + SESSION_TTL_MS, now).run();
  return sessionToken;
}

async function loadUser(env, userSub) {
  return env.DB.prepare('SELECT google_sub AS sub, email, name, picture FROM users WHERE google_sub = ?')
    .bind(userSub)
    .first();
}

async function handlePoll(request, env) {
  const body = await readJsonBody(request);
  const pollToken = typeof body?.pollToken === 'string' ? body.pollToken : '';
  if (pollToken.length < 24) return json({ error: 'Invalid poll token.' }, 400);
  const pollHash = await sha256Hex(pollToken);
  const now = Date.now();
  const tx = await env.DB.prepare(
    'SELECT * FROM oauth_transactions WHERE poll_token_hash = ? AND expires_at > ?',
  ).bind(pollHash, now).first();
  if (!tx) return json({ status: 'expired' }, 404);
  if (tx.status === 'pending') return json({ status: 'pending' });
  if (tx.status === 'error') {
    await env.DB.prepare('DELETE FROM oauth_transactions WHERE state = ?').bind(tx.state).run();
    return json({ status: 'error', error: tx.error_message || 'Sign-in failed.' });
  }
  const claimed = await env.DB.prepare(
    `UPDATE oauth_transactions SET status = 'used' WHERE state = ? AND status = 'completed'`,
  ).bind(tx.state).run();
  if (!claimed.meta?.changes) return json({ status: 'expired' }, 409);
  const sessionToken = await issueSession(env, tx.user_sub, 'desktop', body?.deviceName);
  const user = await loadUser(env, tx.user_sub);
  return json({ status: 'completed', sessionToken, user });
}

async function handleExchange(request, env) {
  const body = await readJsonBody(request);
  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  const clientType = body?.clientType === 'desktop' ? 'desktop' : 'mobile';
  const deviceName = typeof body?.deviceName === 'string' ? body.deviceName.trim().slice(0, 80) : '';
  if (code.length < 24) return json({ error: 'Invalid sign-in code.' }, 400);

  const codeHash = await sha256Hex(code);
  const now = Date.now();
  const tx = await env.DB.prepare(
    `SELECT state, user_sub, status, expires_at FROM oauth_transactions WHERE exchange_code_hash = ?`,
  ).bind(codeHash).first();

  if (!tx || tx.expires_at <= now || tx.status !== 'completed' || !tx.user_sub) {
    return json({ error: 'Sign-in code expired or already used.' }, 401);
  }
  const claimed = await env.DB.prepare(
    `UPDATE oauth_transactions SET status = 'used' WHERE state = ? AND status = 'completed'`,
  ).bind(tx.state).run();
  if (!claimed.meta?.changes) {
    return json({ error: 'Sign-in code already consumed.' }, 409);
  }

  const sessionToken = await issueSession(env, tx.user_sub, clientType, deviceName);
  const user = await loadUser(env, tx.user_sub);
  return json({ sessionToken, user });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204 });
    }

    try {
      if (pathname === '/health' && request.method === 'GET') {
        return json({ ok: true, service: 'eterx-connect', domain: env.CONNECT_ROOT_DOMAIN, time: Date.now() });
      }
      if (pathname === '/auth/google/start' && request.method === 'GET') {
        return handleGoogleStart(request, env, url);
      }
      if (pathname === '/auth/google/callback' && request.method === 'GET') {
        return handleGoogleCallback(request, env, url);
      }
      if (pathname === '/api/auth/poll' && request.method === 'POST') {
        return handlePoll(request, env);
      }
      if (pathname === '/api/auth/exchange' && request.method === 'POST') {
        return handleExchange(request, env);
      }

      const session = await authenticateSession(request, env);
      if (!session) return json({ error: 'Unauthorized. Sign in with EterX-Connect.' }, 401);

      if (pathname === '/api/me' && request.method === 'GET') {
        const tunnel = await env.DB.prepare(
          'SELECT hostname, desktop_name, online, last_active_at FROM tunnels WHERE user_sub = ?',
        ).bind(session.user_sub).first();
        return json({
          user: { sub: session.user_sub, email: session.email, name: session.name, picture: session.picture },
          tunnel: tunnel
            ? {
                hostname: tunnel.hostname,
                url: `https://${tunnel.hostname}`,
                desktopName: tunnel.desktop_name,
                online: Boolean(tunnel.online),
                lastActiveAt: tunnel.last_active_at,
              }
            : null,
        });
      }

      if (pathname === '/api/auth/signout' && request.method === 'POST') {
        await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(session.token_hash).run();
        return json({ ok: true });
      }

      if (pathname === '/api/desktop/provision' && request.method === 'POST') {
        if (session.client_type !== 'desktop') return json({ error: 'Desktop session required.' }, 403);
        const body = await readJsonBody(request);
        ctx.waitUntil(cleanupExpired(env).catch(() => {}));
        return provisionTunnelForUser(env, session, body);
      }

      if (pathname === '/api/desktop/heartbeat' && request.method === 'POST') {
        if (session.client_type !== 'desktop') return json({ error: 'Desktop session required.' }, 403);
        const body = await readJsonBody(request).catch(() => ({}));
        const now = Date.now();
        await env.DB.prepare(
          'UPDATE tunnels SET online = 1, last_active_at = ?, desktop_name = COALESCE(?, desktop_name) WHERE user_sub = ?',
        ).bind(now, typeof body?.desktopName === 'string' && body.desktopName.trim() ? body.desktopName.trim() : null, session.user_sub).run();
        return json({ ok: true, lastActiveAt: now });
      }

      if (pathname === '/api/desktop/offline' && request.method === 'POST') {
        if (session.client_type !== 'desktop') return json({ error: 'Desktop session required.' }, 403);
        const now = Date.now();
        await env.DB.prepare('UPDATE tunnels SET online = 0, last_active_at = ? WHERE user_sub = ?')
          .bind(now, session.user_sub).run();
        return json({ ok: true });
      }

      if (pathname === '/api/desktop/tunnel' && request.method === 'DELETE') {
        if (session.client_type !== 'desktop') return json({ error: 'Desktop session required.' }, 403);
        const row = await env.DB.prepare('SELECT user_sub, tunnel_id, dns_record_id FROM tunnels WHERE user_sub = ?')
          .bind(session.user_sub).first();
        if (row) {
          await removeCloudflareTunnel(env, row);
          await env.DB.prepare('DELETE FROM tunnels WHERE user_sub = ?').bind(session.user_sub).run();
        }
        return json({ ok: true });
      }

      if (pathname === '/api/mobile/endpoint' && request.method === 'GET') {
        const tunnel = await env.DB.prepare('SELECT * FROM tunnels WHERE user_sub = ?').bind(session.user_sub).first();
        if (!tunnel) {
          return json({
            connected: false,
            user: { sub: session.user_sub, email: session.email, name: session.name, picture: session.picture },
            tunnel: null,
          });
        }
        const connectSecret = tunnel.connect_secret_enc
          ? await decryptSecret(tunnel.connect_secret_enc, env.TOKEN_ENCRYPTION_KEY).catch(() => null)
          : null;
        return json({
          connected: true,
          user: { sub: session.user_sub, email: session.email, name: session.name, picture: session.picture },
          tunnel: {
            hostname: tunnel.hostname,
            url: `https://${tunnel.hostname}`,
            desktopName: tunnel.desktop_name || 'EterX Computer',
            desktopId: tunnel.desktop_id || tunnel.tunnel_id,
            online: Boolean(tunnel.online),
            lastActiveAt: tunnel.last_active_at,
            ...(connectSecret ? { connectSecret } : {}),
          },
        });
      }

      return json({ error: 'Not found.' }, 404);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : 'Internal server error' }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(cleanupExpired(env));
  },
};
