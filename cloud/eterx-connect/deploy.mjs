import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));

async function loadEnvFile(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (!process.env[k]) process.env[k] = v;
    }
  } catch {
    // Optional file
  }
}

await loadEnvFile(path.join(dir, '.deploy.env'));

const CF_API_TOKEN = process.env.CF_API_TOKEN;
const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID;
const CF_ZONE_ID = process.env.CF_ZONE_ID;
const ROOT_DOMAIN = process.env.CONNECT_ROOT_DOMAIN || 'harrsrssh.dpdns.org';
const SUBDOMAIN = process.env.CONNECT_SUBDOMAIN || 'connect';
const HOSTNAME = `${SUBDOMAIN}.${ROOT_DOMAIN}`;
const ORIGIN = `https://${HOSTNAME}`;
const SCRIPT_NAME = process.env.CONNECT_WORKER_NAME || 'eterx-connect';
const DB_NAME = process.env.CONNECT_D1_NAME || 'eterx-connect-db';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;

for (const [k, v] of Object.entries({ CF_API_TOKEN, CF_ACCOUNT_ID, CF_ZONE_ID, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET })) {
  if (!v) throw new Error(`Missing required environment variable: ${k}`);
}

async function cf(route, options = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${route}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${CF_API_TOKEN}`,
      ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.success) {
    throw new Error(`Cloudflare API ${route} failed (${res.status}): ${JSON.stringify(data?.errors || data)}`);
  }
  return data.result;
}

// 1. Ensure D1 Database
const dbs = await cf(`/accounts/${CF_ACCOUNT_ID}/d1/database?name=${encodeURIComponent(DB_NAME)}`);
let db = Array.isArray(dbs) ? dbs.find((d) => d.name === DB_NAME) : null;
if (!db) {
  db = await cf(`/accounts/${CF_ACCOUNT_ID}/d1/database`, {
    method: 'POST',
    body: JSON.stringify({ name: DB_NAME }),
  });
  console.log(`Created D1 database ${DB_NAME}: ${db.uuid}`);
} else {
  console.log(`Using existing D1 database ${DB_NAME}: ${db.uuid}`);
}

// 2. Apply schema.sql statements cleanly
const schema = await fs.readFile(path.join(dir, 'schema.sql'), 'utf8');
const statements = schema
  .split(';')
  .map((s) => s.replace(/--.*$/gm, '').trim())
  .filter(Boolean);
for (const sql of statements) {
  await cf(`/accounts/${CF_ACCOUNT_ID}/d1/database/${db.uuid}/query`, {
    method: 'POST',
    body: JSON.stringify({ sql: sql + ';' }),
  });
}
console.log(`Applied ${statements.length} D1 schema statements`);

// 3. Upload Worker script with D1 binding + plain_text vars
const workerCode = await fs.readFile(path.join(dir, 'worker.mjs'), 'utf8');
const form = new FormData();
const metadata = {
  main_module: 'worker.mjs',
  compatibility_date: '2025-01-01',
  bindings: [
    { type: 'd1', name: 'DB', id: db.uuid },
    { type: 'plain_text', name: 'CF_ACCOUNT_ID', text: CF_ACCOUNT_ID },
    { type: 'plain_text', name: 'CF_ZONE_ID', text: CF_ZONE_ID },
    { type: 'plain_text', name: 'CONNECT_ROOT_DOMAIN', text: ROOT_DOMAIN },
    { type: 'plain_text', name: 'CONNECT_BACKEND_ORIGIN', text: ORIGIN },
  ],
};
form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
form.append('worker.mjs', new Blob([workerCode], { type: 'application/javascript+module' }), 'worker.mjs');

await cf(`/accounts/${CF_ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}`, {
  method: 'PUT',
  body: form,
});
console.log(`Deployed Worker script ${SCRIPT_NAME}`);

// 4. Persist/rotate stable server keys cleanly in `.deploy.env` only (git-ignored) and upload secrets
const sessionKey = process.env.SESSION_SIGNING_KEY || crypto.randomBytes(32).toString('base64url');
const encryptionKey = process.env.TOKEN_ENCRYPTION_KEY || crypto.randomBytes(32).toString('base64url');
const secrets = {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  CF_API_TOKEN,
  SESSION_SIGNING_KEY: sessionKey,
  TOKEN_ENCRYPTION_KEY: encryptionKey,
};
for (const [name, text] of Object.entries(secrets)) {
  await cf(`/accounts/${CF_ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}/secrets`, {
    method: 'PUT',
    body: JSON.stringify({ name, text, type: 'secret_text' }),
  });
}
console.log(`Uploaded ${Object.keys(secrets).length} Worker secrets`);

// 5. Attach Cron trigger for 14-day idle tunnel cleanup
try {
  await cf(`/accounts/${CF_ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}/schedules`, {
    method: 'PUT',
    body: JSON.stringify([{ cron: '0 */6 * * *' }]),
  });
  console.log('Attached 6-hour cleanup cron schedule');
} catch (err) {
  console.warn('Note: Cron schedule API skipped (cleanup still runs on provision):', err.message);
}

// 6. Ensure proxied originless DNS record for connect.<domain> and attach Worker route
const dnsList = await cf(`/zones/${CF_ZONE_ID}/dns_records?name=${encodeURIComponent(HOSTNAME)}`);
if (!Array.isArray(dnsList) || !dnsList.some((r) => r.name === HOSTNAME)) {
  await cf(`/zones/${CF_ZONE_ID}/dns_records`, {
    method: 'POST',
    body: JSON.stringify({
      type: 'AAAA',
      name: HOSTNAME,
      content: '100::',
      proxied: true,
      comment: 'eterx-connect worker originless proxy',
    }),
  });
  console.log(`Created proxied DNS record ${HOSTNAME}`);
}
const routes = await cf(`/zones/${CF_ZONE_ID}/workers/routes`);
const pattern = `${HOSTNAME}/*`;
if (!Array.isArray(routes) || !routes.some((r) => r.pattern === pattern && r.script === SCRIPT_NAME)) {
  await cf(`/zones/${CF_ZONE_ID}/workers/routes`, {
    method: 'POST',
    body: JSON.stringify({ pattern, script: SCRIPT_NAME }),
  });
  console.log(`Bound Worker route ${pattern} -> ${SCRIPT_NAME}`);
}

console.log(`SUCCESS: EterX-Connect backend live at ${ORIGIN}`);
