const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createChatGptCallbackPage } = require('./chatgpt-subscription-page');
const { observeChatGptUsage, usageWindowsFromHeaders, formatPlanLabel } = require('./chatgpt-subscription-usage');

// Sign in with ChatGPT for open-source local applications. The OAuth grant and
// model catalog follow the same direct token sharing flow.
const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
const CALLBACK_PATH = '/auth/callback';
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const MAX_BRIDGE_BODY = 100 * 1024 * 1024;
const PLAN_LIMIT_CODE = 'subscription_sharing_usage_limit_exceeded';
const DEFAULT_LIMIT_BACKOFF_MS = 60_000;
const HANDOFF_DRAIN_MS = 90_000;
const CATALOG_REFRESH_MS = 5 * 60_000;
const TOKEN_RENEWAL_MARGIN_MS = 3 * 60_000;
const JWKS_CACHE_TTL_MS = 10 * 60_000;
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const MAX_RECOVERY_ARCHIVES = 5;
const STALE_TEMP_MS = 5 * 60_000;
const RETRYABLE_FS_CODES = new Set(['EACCES', 'EBUSY', 'EPERM', 'EAGAIN']);
const FS_RETRY_DELAYS_MS = [60, 120, 240, 480];
const UNUSABLE_REFRESH_CODES = new Set([
  'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused',
]);

function randomSecret() {
  return crypto.randomBytes(32).toString('base64url');
}

function errorCodeTag(error) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/i.test(code)) return code;
  const name = error && typeof error === 'object' ? error.name : undefined;
  if (typeof name === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(name)) return name;
  return 'Error';
}

function isRetryableFsError(error) {
  return RETRYABLE_FS_CODES.has(error?.code);
}

async function delayMs(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function isSymlink(filePath) {
  try {
    return (await fs.lstat(filePath)).isSymbolicLink();
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function readFileWithRetry(filePath) {
  if (await isSymlink(filePath)) {
    throw Object.assign(new Error('Refusing to follow a symlinked credential store.'), { code: 'ELOOP' });
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.readFile(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT' || !isRetryableFsError(error) || attempt >= FS_RETRY_DELAYS_MS.length) throw error;
      await delayMs(FS_RETRY_DELAYS_MS[attempt]);
    }
  }
}

async function renameWithRetry(from, to) {
  if (await isSymlink(to)) {
    throw Object.assign(new Error('Refusing to overwrite a symlinked credential store.'), { code: 'ELOOP' });
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (!isRetryableFsError(error) || attempt >= FS_RETRY_DELAYS_MS.length) throw error;
      await delayMs(FS_RETRY_DELAYS_MS[attempt]);
    }
  }
}

async function writeFileDurable(filePath, contents) {
  const handle = await fs.open(filePath, 'wx', 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function cleanupStaleTempFiles(directory, baseName) {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  const cutoff = Date.now() - STALE_TEMP_MS;
  const prefix = `${baseName}.`;
  await Promise.allSettled(entries.map(async entry => {
    if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.tmp')) return;
    const candidate = path.join(directory, entry.name);
    const info = await fs.lstat(candidate).catch(() => null);
    if (info?.isFile() && info.mtimeMs < cutoff) await fs.unlink(candidate).catch(() => {});
  }));
}

async function pruneRecoveryArchives(directory, baseName) {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  const prefix = `${baseName}.recovery-`;
  const archives = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix) || !entry.name.endsWith('.bak')) continue;
    const candidate = path.join(directory, entry.name);
    const info = await fs.lstat(candidate).catch(() => null);
    if (info?.isFile()) archives.push({ path: candidate, mtimeMs: info.mtimeMs });
  }
  archives.sort((a, b) => b.mtimeMs - a.mtimeMs);
  await Promise.allSettled(archives.slice(MAX_RECOVERY_ARCHIVES).map(item => fs.unlink(item.path).catch(() => {})));
}

function unixSocketTempRoot() {
  if (process.platform === 'darwin') return '/tmp';
  const candidate = os.tmpdir();
  const sample = path.join(candidate, 'eterx-codex-XXXXXX', 'responses.sock');
  return Buffer.byteLength(sample, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES ? candidate : '/tmp';
}

async function createCodexBridgeEnvironment() {
  const key = randomSecret();
  const address = process.platform === 'win32'
    ? `\\\\.\\pipe\\eterx-codex-${randomSecret()}`
    : path.join(await fs.mkdtemp(path.join(unixSocketTempRoot(), 'eterx-codex-')), 'responses.sock');
  return { ETERX_CODEX_BRIDGE_ADDRESS: address, ETERX_CODEX_BRIDGE_KEY: key };
}

async function disposeCodexBridgeEnvironment(env) {
  if (!env?.ETERX_CODEX_BRIDGE_ADDRESS || process.platform === 'win32') return;
  const address = env.ETERX_CODEX_BRIDGE_ADDRESS;
  await fs.unlink(address).catch(() => {});
  await fs.rmdir(path.dirname(address)).catch(() => {});
}

function subscriptionError(message, code = 'chatgpt_connection_error', status = 503, extra = null) {
  return Object.assign(new Error(message), { code, status, ...(extra || {}) });
}

function equalSecret(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function listen(server, address) {
  await new Promise((resolve, reject) => {
    const onError = error => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(address);
  });
}

function oauthForm(fields) {
  return {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  };
}

function oauthErrorCode(body) {
  const code = typeof body?.error === 'string' ? body.error : body?.error?.code ?? body?.detail?.code ?? body?.code;
  return typeof code === 'string' && /^[a-z][a-z0-9_-]{0,79}$/i.test(code) ? code : null;
}

function isIssuedClientId(value) {
  return typeof value === 'string' && /^oaiapp_[a-zA-Z0-9_-]{1,193}$/.test(value);
}

function hasPlanAccess(tokens) {
  return Boolean(tokens?.accessToken && tokens.scopes.includes(PLAN_SCOPE));
}

function planLabelFromClaim(claim) {
  const authClaim = claim && typeof claim['https://api.openai.com/auth'] === 'object'
    ? claim['https://api.openai.com/auth']
    : null;
  const planType = (typeof authClaim?.chatgpt_plan_type === 'string' && authClaim.chatgpt_plan_type.trim())
    || (typeof authClaim?.plan_type === 'string' && authClaim.plan_type.trim())
    || null;
  return formatPlanLabel(planType) ?? null;
}

function planLabelFromIdToken(idToken) {
  if (typeof idToken !== 'string') return null;
  const parts = idToken.split('.');
  if (parts.length < 2) return null;
  try {
    const claim = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return planLabelFromClaim(claim);
  } catch {
    return null;
  }
}

function newProfile(profiles, clientId) {
  const number = profiles.reduce((maximum, profile) => Math.max(maximum, profile.number), 0) + 1;
  return { id: crypto.randomUUID(), number, clientId, subject: null, email: null, planLabel: null, tokens: null };
}

function sanitizeTokens(rawTokens, hasSubject) {
  if (rawTokens === null || rawTokens === undefined) return { tokens: null, repaired: rawTokens === undefined };
  if (!hasSubject || typeof rawTokens !== 'object' || !Array.isArray(rawTokens.scopes)) {
    return { tokens: null, repaired: true };
  }
  const scopes = rawTokens.scopes.filter(scope => typeof scope === 'string' && scope.trim().length > 0);
  const accessToken = typeof rawTokens.accessToken === 'string' && rawTokens.accessToken ? rawTokens.accessToken : null;
  const refreshToken = typeof rawTokens.refreshToken === 'string' && rawTokens.refreshToken ? rawTokens.refreshToken : null;
  const idToken = typeof rawTokens.idToken === 'string' && rawTokens.idToken ? rawTokens.idToken : null;
  const expiresAt = typeof rawTokens.expiresAt === 'number' && Number.isFinite(rawTokens.expiresAt) ? rawTokens.expiresAt : null;
  const earliestRefreshAt = typeof rawTokens.earliestRefreshAt === 'number' && Number.isFinite(rawTokens.earliestRefreshAt)
    ? rawTokens.earliestRefreshAt : null;
  if (!accessToken && !refreshToken) return { tokens: null, repaired: true };
  const repaired = scopes.length !== rawTokens.scopes.length
    || rawTokens.accessToken !== accessToken
    || rawTokens.refreshToken !== refreshToken
    || rawTokens.idToken !== idToken
    || rawTokens.expiresAt !== expiresAt
    || rawTokens.earliestRefreshAt !== earliestRefreshAt;
  return { tokens: { accessToken, refreshToken, scopes, idToken, expiresAt, earliestRefreshAt }, repaired };
}

function sanitizeProfileCatalog(catalog) {
  if (!Array.isArray(catalog) || !catalog.length) return undefined;
  const valid = catalog.every(model =>
    typeof model?.id === 'string' && model.id && typeof model.label === 'string' &&
    Array.isArray(model.efforts) && model.efforts.every(effort => typeof effort === 'string') &&
    (model.defaultEffort === null || typeof model.defaultEffort === 'string') &&
    (model.imageInput === null || typeof model.imageInput === 'boolean') && typeof model.fast === 'boolean'
  );
  return valid ? catalog : undefined;
}

function recoverProfiles(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    throw new Error('Invalid ChatGPT store');
  }
  let repaired = false;
  const hostId = typeof saved.hostId === 'string' && saved.hostId.trim()
    ? saved.hostId
    : (repaired = true, `urn:uuid:${crypto.randomUUID()}`);

  if (Object.hasOwn(saved, 'profiles')) {
    if (!Array.isArray(saved.profiles)) throw new Error('Invalid saved ChatGPT accounts');
    const profiles = [];
    const seenIds = new Set();
    const seenClients = new Set();
    const usedNumbers = new Set();
    let nextNumber = 1;
    for (const raw of saved.profiles) {
      if (!raw || typeof raw !== 'object' || !isIssuedClientId(raw.clientId) || seenClients.has(raw.clientId)) {
        repaired = true;
        continue;
      }
      const id = typeof raw.id === 'string' && raw.id.trim() && !seenIds.has(raw.id)
        ? raw.id
        : (repaired = true, crypto.randomUUID());
      let number = Number.isSafeInteger(raw.number) && raw.number > 0 && !usedNumbers.has(raw.number) ? raw.number : null;
      if (number === null) {
        while (usedNumbers.has(nextNumber)) nextNumber++;
        number = nextNumber++;
        repaired = true;
      }
      const subject = typeof raw.subject === 'string' && raw.subject.trim() ? raw.subject : null;
      if (raw.subject !== subject) repaired = true;
      const email = typeof raw.email === 'string' ? raw.email : null;
      if (raw.email !== email) repaired = true;
      const { tokens, repaired: tokensRepaired } = sanitizeTokens(raw.tokens, Boolean(subject));
      if (tokensRepaired) repaired = true;
      const savedPlanLabel = typeof raw.planLabel === 'string' && raw.planLabel.trim() ? raw.planLabel.trim().slice(0, 80) : null;
      const planLabel = tokens ? (savedPlanLabel ?? planLabelFromIdToken(tokens.idToken)) : null;
      if (raw.planLabel !== undefined && raw.planLabel !== null && typeof raw.planLabel !== 'string') repaired = true;
      const catalog = sanitizeProfileCatalog(raw.catalog);
      if (raw.catalog !== undefined && !catalog) repaired = true;
      seenIds.add(id);
      seenClients.add(raw.clientId);
      usedNumbers.add(number);
      profiles.push({ id, number, clientId: raw.clientId, subject, email, planLabel, tokens, ...(catalog ? { catalog } : {}) });
    }
    if (saved.profiles.length > 0 && profiles.length === 0) {
      throw new Error('No recoverable ChatGPT accounts');
    }
    let activeProfileId = typeof saved.activeProfileId === 'string' && profiles.some(profile => profile.id === saved.activeProfileId && profile.subject)
      ? saved.activeProfileId
      : null;
    if (saved.activeProfileId !== activeProfileId) {
      const fallback = profiles.find(profile => profileStatus(profile) === 'connected')
        ?? profiles.find(profile => profile.subject)
        ?? null;
      activeProfileId = fallback?.id ?? null;
      repaired = true;
    }
    const planWelcome = saved.planWelcome === 'pending' || saved.planWelcome === 'dismissed' || saved.planWelcome === null
      ? saved.planWelcome
      : (repaired = true, null);
    return { record: { hostId, activeProfileId, profiles, planWelcome }, repaired };
  }

  const profiles = [];
  let activeProfileId = null;
  if (saved.registration && typeof saved.registration === 'object' && isIssuedClientId(saved.registration.clientId)) {
    const subject = typeof saved.registration.subject === 'string' && saved.registration.subject.trim()
      ? saved.registration.subject : null;
    const email = typeof saved.registration.email === 'string' ? saved.registration.email : null;
    const { tokens } = sanitizeTokens(saved.tokens, Boolean(subject));
    const planLabel = tokens ? planLabelFromIdToken(tokens.idToken) : null;
    const profile = { ...newProfile(profiles, saved.registration.clientId), subject, email, planLabel, tokens };
    profiles.push(profile);
    if (subject) activeProfileId = profile.id;
  }
  if (isIssuedClientId(saved.pendingClientId) && saved.pendingClientId !== saved.registration?.clientId) {
    profiles.push(newProfile(profiles, saved.pendingClientId));
  }
  return {
    record: {
      hostId,
      activeProfileId,
      profiles,
      planWelcome: hasPlanAccess(profiles[0]?.tokens) ? 'dismissed' : null,
    },
    repaired: true,
  };
}

function profileStatus(profile) {
  if (!profile?.subject) return profile ? 'pending' : 'disconnected';
  if (!profile.tokens) return 'disconnected';
  if (!hasPlanAccess(profile.tokens)) return 'consent-required';
  return 'connected';
}

function retryAfterTime(headers, now, windows, bodyResetsAt) {
  const milliseconds = Number(headers?.get?.('retry-after-ms'));
  if (Number.isSafeInteger(milliseconds) && milliseconds > 0) return now + milliseconds;
  const retryAfter = headers?.get?.('retry-after');
  if (retryAfter && /^\d+$/.test(retryAfter)) {
    const seconds = Number(retryAfter);
    if (Number.isSafeInteger(seconds * 1000) && seconds > 0) return now + seconds * 1000;
  }
  const date = Date.parse(retryAfter || '');
  if (date > now) return date;
  if (Number.isFinite(bodyResetsAt) && bodyResetsAt > now) return Math.round(bodyResetsAt);
  const windowResets = (windows || [])
    .filter(w => w?.usedPercent >= 100 && typeof w.resetsAt === 'number' && w.resetsAt > now)
    .map(w => w.resetsAt);
  if (windowResets.length > 0) return Math.min(...windowResets);
  const primaryReset = windows?.[0]?.resetsAt;
  if (typeof primaryReset === 'number' && primaryReset > now) return primaryReset;
  return now + DEFAULT_LIMIT_BACKOFF_MS;
}

function signInExchangeMessage(status, code) {
  switch (code) {
    case 'invalid_grant':
      return 'OpenAI could not use this one-time code. Start a new sign-in in EterX.';
    case 'invalid_client':
    case 'unauthorized_client':
      return 'OpenAI rejected the app registration for this ChatGPT account.';
    case 'access_denied':
      return 'ChatGPT sign-in was declined. Sign in again when you are ready.';
    case 'subscription_sharing_v2_client_not_enabled':
      return 'OpenAI has not enabled ChatGPT plan usage for this app registration.';
    case 'subscription_sharing_user_not_eligible':
    case 'subscription_sharing_v2_user_not_eligible':
      return 'ChatGPT plan usage is unavailable for this account or workspace.';
    case 'unsupported_country_region_territory':
      return 'OpenAI reported that ChatGPT sign-in is unavailable from this network region.';
    default:
      return status >= 500 || status === 429
        ? 'OpenAI’s sign-in service is temporarily unavailable. Try again in a moment.'
        : 'OpenAI could not finish ChatGPT sign-in. Try again in EterX.';
  }
}

function normalizeTokens(body, current, startedAtMs = Date.now()) {
  if (typeof body?.scope !== 'string') {
    throw subscriptionError('ChatGPT returned an invalid session. Try signing in again.');
  }
  const scopes = body.scope.split(/\s+/).filter(Boolean);
  const accessToken = typeof body.access_token === 'string' && body.access_token ? body.access_token : null;
  const refreshToken = typeof body.refresh_token === 'string' && body.refresh_token
    ? body.refresh_token
    : (current?.refreshToken ?? null);
  const needsRefreshToken = Boolean(current?.refreshToken || scopes.includes('offline_access'));
  const expiresAt = typeof body.expires_in === 'number' ? startedAtMs + body.expires_in * 1000 : NaN;
  if ((!accessToken && (needsRefreshToken || scopes.includes(PLAN_SCOPE)))
    || (accessToken && (typeof body.token_type !== 'string' || body.token_type.toLowerCase() !== 'bearer'
      || !Number.isFinite(expiresAt) || body.expires_in <= 0))
    || (needsRefreshToken && !refreshToken)) {
    throw subscriptionError('ChatGPT returned incomplete credentials. Try signing in again.');
  }
  const refresh = body.earliest_refresh_at;
  const earliest = typeof refresh === 'number' ? (refresh < 1e12 ? refresh * 1000 : refresh)
    : typeof refresh === 'string' ? Date.parse(refresh) : NaN;
  return {
    accessToken, refreshToken, scopes,
    // Preserve the ID token verified when this account was connected.
    idToken: current?.idToken ?? (typeof body.id_token === 'string' ? body.id_token : null),
    expiresAt: accessToken ? expiresAt : null,
    earliestRefreshAt: Number.isFinite(earliest) ? earliest : null,
  };
}

function normalizeCatalog(payload) {
  if (!Array.isArray(payload?.models)) {
    throw subscriptionError('ChatGPT returned an unavailable model catalog. Try refreshing it.');
  }
  const models = new Map();
  for (const model of payload.models) {
    if (model?.visibility !== 'list' || typeof model.slug !== 'string' || !model.slug.trim() || models.has(model.slug)) continue;
    models.set(model.slug, {
      id: model.slug,
      label: typeof model.display_name === 'string' && model.display_name.trim() ? model.display_name : model.slug,
      defaultEffort: typeof model.default_reasoning_level === 'string' ? model.default_reasoning_level : null,
      efforts: Array.isArray(model.supported_reasoning_levels)
        ? model.supported_reasoning_levels.map(level => level?.effort).filter(effort => typeof effort === 'string') : [],
      imageInput: Array.isArray(model.input_modalities) ? model.input_modalities.includes('image') : null,
      fast: (Array.isArray(model.service_tiers) && model.service_tiers.some(tier => {
        const id = typeof tier === 'string' ? tier : tier?.id;
        return id === 'fast' || id === 'priority';
      })) || (Array.isArray(model.additional_speed_tiers) && model.additional_speed_tiers.includes('fast')),
    });
  }
  return [...models.values()];
}

// A missing or damaged optional catalog must never make a saved login unusable.
function savedCatalog(profile) {
  if (profileStatus(profile) !== 'connected') return null;
  const catalog = profile.catalog;
  if (!Array.isArray(catalog) || !catalog.length || !catalog.every(model =>
    typeof model?.id === 'string' && model.id && typeof model.label === 'string' &&
    Array.isArray(model.efforts) && model.efforts.every(effort => typeof effort === 'string') &&
    (model.defaultEffort === null || typeof model.defaultEffort === 'string') &&
    (model.imageInput === null || typeof model.imageInput === 'boolean') && typeof model.fast === 'boolean'
  )) return null;
  return catalog;
}

function sendBridgeError(response, error) {
  if (response.destroyed) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const known = typeof error?.code === 'string' && Number.isInteger(error?.status);
  const retryAt = known && typeof error?.retryAt === 'number' && Number.isFinite(error.retryAt) && error.retryAt > Date.now()
    ? Math.round(error.retryAt)
    : undefined;
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (retryAt !== undefined) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)));
  }
  response.writeHead(known ? error.status : 503, headers);
  response.end(JSON.stringify({ error: {
    code: known ? error.code : 'chatgpt_connection_error',
    message: known ? error.message : 'Could not reach ChatGPT. Try again in a moment.',
    ...(retryAt !== undefined ? { resets_at: Math.round(retryAt / 1000) } : {}),
  } }));
}

function createChatGptSubscription({
  machineRequest,
  directory, safeStorage, canEncrypt, getStorageBackend = () => null, openBrowser, onChange, fetchRemote = fetch, log = () => {}, callbackAssets, requestHandoff,
  canRefreshCatalog = () => true, platform = process.platform,
}) {
  const storeName = 'chatgpt-subscription.enc';
  const store = path.join(directory, storeName);
  const storeBackup = `${store}.backup`;
  const callbackPage = createChatGptCallbackPage(callbackAssets);
  let record = null;
  let available = false;
  let storeTrusted = false;
  let storageIssue = null;
  let bridgeEnv;
  let bridgeReady = false;
  let bridgeStartPromise;
  let metadata;
  let jwksCache = null;
  let activeFlow;
  let bridge;
  let loadPromise;
  let mutation = Promise.resolve();
  let catalogRequest;
  let catalogTimer;
  let catalogForeground = false;
  let nextCatalogRefresh = 0;
  let catalogFailures = 0;
  let profileAction;
  let models = [];
  // Preserve the original Codex model metadata only in the desktop process.
  // The renderer and encrypted profile store continue using the compact list.
  const nativeCatalogs = new WeakMap();
  let catalogReady = false;
  let catalogRevision = 0;
  let signInError = '';
  let catalogError = '';
  let resetting = false;
  const refreshFailureUntil = new Map();
  const refreshFailures = new Map();
  const observedUsage = new Map();
  const streamingRequests = new Set();
  let bridgeHold;
  let connection = { id: crypto.randomUUID(), controller: new AbortController(), resumable: new Set() };

  const findProfile = id => record?.profiles.find(profile => profile.id === id);
  const activeProfile = () => findProfile(record?.activeProfileId);

  function readBackend() {
    try {
      const backend = getStorageBackend();
      return typeof backend === 'string' && backend ? backend : null;
    } catch {
      return null;
    }
  }

  async function safeCanEncrypt() {
    try {
      return Boolean(await canEncrypt());
    } catch (error) {
      log(`[subscription] Secure storage availability check failed (${errorCodeTag(error)}).`);
      return false;
    }
  }

  function buildStorageIssue(kind, { hasBackup = false } = {}) {
    const backend = platform === 'linux' ? readBackend() : null;
    switch (kind) {
      case 'unavailable':
        return {
          kind,
          canRetry: true,
          canReset: false,
          hasBackup,
          ...(backend ? { backend } : {}),
          message: platform === 'linux'
            ? (backend === 'basic_text' || backend === 'unknown'
              ? 'Secure storage requires an active Linux keyring (GNOME Keyring or KWallet). Start or unlock your keyring, then click Retry.'
              : 'Your Linux keyring is locked or unavailable. Unlock it, then click Retry.')
            : platform === 'darwin'
              ? 'macOS Keychain is locked or unavailable. Unlock your Keychain, allow EterX access if prompted, then click Retry.'
              : 'Windows secure credential storage is temporarily unavailable. Wait a moment or restart Windows, then click Retry.',
        };
      case 'read-failed':
        return {
          kind,
          canRetry: true,
          canReset: true,
          hasBackup,
          message: 'Could not read the saved ChatGPT accounts file. Another app or security scanner may be holding it open. Click Retry, or reset saved storage to reconnect.',
        };
      case 'decrypt-failed':
        return {
          kind,
          canRetry: true,
          canReset: true,
          hasBackup,
          ...(backend ? { backend } : {}),
          message: platform === 'darwin'
            ? 'Could not unlock the saved ChatGPT accounts with macOS Keychain. Allow access if prompted and click Retry, or reset saved storage to reconnect.'
            : platform === 'linux'
              ? 'Could not decrypt the saved ChatGPT accounts with your Linux keyring. Unlock the original keyring and click Retry, or reset saved storage to reconnect.'
              : 'Could not decrypt the saved ChatGPT accounts with Windows secure storage. This can happen after a profile change or Key reset. Click Retry, or reset saved storage to reconnect.',
        };
      case 'corrupt':
        return {
          kind,
          canRetry: true,
          canReset: true,
          hasBackup,
          message: 'The saved ChatGPT accounts file appears damaged or incomplete. Click Retry, or reset saved storage to archive the damaged file and reconnect.',
        };
      case 'bridge-unavailable':
        return {
          kind,
          canRetry: true,
          canReset: false,
          hasBackup,
          message: 'Could not start the local Codex bridge in this desktop session. Click Retry to start it again.',
        };
      default:
        return null;
    }
  }

  function publicUsage(profile) {
    const usage = profileStatus(profile) === 'connected' ? observedUsage.get(profile.id) : null;
    return usage ? {
      status: usage.status,
      observedAt: usage.observedAt,
      retryAt: usage.pausedUntil || undefined,
      ...(usage.pauseCode ? { pauseCode: usage.pauseCode } : {}),
      ...(usage.planLabel ? { planLabel: usage.planLabel } : {}),
      ...(usage.windows?.length ? { windows: usage.windows } : {}),
    } : null;
  }

  function state() {
    const profile = activeProfile();
    const status = profileStatus(profile);
    const activeIssue = storageIssue
      ?? (!available ? buildStorageIssue('unavailable') : !bridgeReady ? buildStorageIssue('bridge-unavailable') : null);
    return {
      available: available && bridgeReady,
      status,
      accounts: (record?.profiles || []).map(account => {
        const usage = publicUsage(account);
        return {
          id: account.id,
          label: `Connection ${account.number}`,
          email: account.email,
          planLabel: usage?.planLabel ?? (account.tokens ? account.planLabel ?? null : null),
          status: profileStatus(account),
          usage,
        };
      }),
      activeAccountId: profile?.id ?? null,
      authorizing: Boolean(activeFlow),
      authorizingAccountId: activeFlow?.profileId ?? null,
      canCancel: Boolean(activeFlow && !activeFlow.committing),
      accountAction: profileAction?.kind ?? (resetting ? 'resetting' : null),
      models: status === 'connected' ? models : [],
      catalogReady,
      catalogRevision,
      refreshing: Boolean(catalogRequest && catalogForeground),
      catalogError: catalogError || null,
      usage: publicUsage(profile),
      planWelcomePending: status === 'connected' && record?.planWelcome === 'pending',
      storageIssue: available && bridgeReady ? null : activeIssue,
      error: signInError || null,
    };
  }

  const publish = () => {
    try { onChange(state()); } catch { log('[subscription] Could not publish connection status.'); }
  };

  function serialize(operation) {
    const result = mutation.then(operation, operation);
    mutation = result.catch(() => {});
    return result;
  }

  async function archiveUnreadableFile(filePath) {
    try {
      if (await isSymlink(filePath)) return false;
      const info = await fs.lstat(filePath).catch(error => {
        if (error?.code === 'ENOENT') return null;
        throw error;
      });
      if (!info?.isFile()) return false;
      const archivePath = `${filePath}.recovery-${Date.now()}-${randomSecret().slice(0, 8)}.bak`;
      await renameWithRetry(filePath, archivePath);
      await pruneRecoveryArchives(directory, path.basename(filePath));
      log(`[subscription] Archived unreadable store file to ${path.basename(archivePath)}.`);
      return true;
    } catch (error) {
      log(`[subscription] Could not archive unreadable store file (${errorCodeTag(error)}).`);
      return false;
    }
  }

  async function tryLoadCandidate(filePath) {
    let encrypted;
    try {
      encrypted = await readFileWithRetry(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT') return { kind: 'missing' };
      return { kind: 'read-failed', error };
    }
    if (!encrypted || encrypted.length === 0) {
      return { kind: 'corrupt', error: new Error('Empty encrypted store file.') };
    }
    let decrypted;
    try {
      decrypted = await safeStorage.decryptStringAsync(encrypted);
    } catch (error) {
      return { kind: 'decrypt-failed', error };
    }
    if (typeof decrypted?.result !== 'string' || !decrypted.result.trim()) {
      return { kind: 'corrupt', error: new Error('Empty decrypted store payload.') };
    }
    try {
      const saved = JSON.parse(decrypted.result);
      const { record: recovered, repaired } = recoverProfiles(saved);
      const legacy = !Object.hasOwn(saved, 'profiles');
      return {
        kind: 'ok',
        record: recovered,
        needsResave: Boolean(decrypted.shouldReEncrypt || repaired || legacy),
        shouldReEncrypt: Boolean(decrypted.shouldReEncrypt),
        repaired,
        legacy,
      };
    } catch (error) {
      return { kind: 'corrupt', error };
    }
  }

  async function hasExistingFile(filePath) {
    try {
      return (await fs.lstat(filePath)).isFile();
    } catch {
      return false;
    }
  }

  function load() {
    loadPromise ??= (async () => {
      const canUseEncryption = await safeCanEncrypt();
      if (!canUseEncryption) {
        available = false;
        storeTrusted = false;
        storageIssue = buildStorageIssue('unavailable', { hasBackup: await hasExistingFile(storeBackup) });
        signInError = storageIssue.message;
        loadPromise = undefined;
        return;
      }

      const primary = await tryLoadCandidate(store);
      if (primary.kind === 'ok') {
        record = primary.record;
        available = true;
        storeTrusted = true;
        storageIssue = null;
        signInError = '';
        const cached = savedCatalog(activeProfile());
        if (cached) {
          models = cached;
          catalogReady = true;
          catalogRevision++;
        }
        if (primary.needsResave) {
          // Never fail loading if an optional migration/re-encryption write hits a transient lock.
          try {
            if (primary.repaired) log('[subscription] Repaired saved ChatGPT account metadata.');
            await save(record, { updateBackup: !primary.shouldReEncrypt });
            if (primary.shouldReEncrypt) {
              // Refresh the backup with ciphertext from the new key once primary succeeds.
              const refreshed = await readFileWithRetry(store);
              const backupTmp = `${storeBackup}.${randomSecret()}.tmp`;
              try {
                await writeFileDurable(backupTmp, refreshed);
                await renameWithRetry(backupTmp, storeBackup);
                if (platform !== 'win32') await fs.chmod(storeBackup, 0o600).catch(() => {});
              } finally {
                await fs.unlink(backupTmp).catch(() => {});
              }
            }
          } catch (error) {
            log(`[subscription] Could not rewrite migrated/re-encrypted ChatGPT store (${errorCodeTag(error)}).`);
          }
        }
        return;
      }

      const backup = await tryLoadCandidate(storeBackup);
      if (backup.kind === 'ok') {
        log('[subscription] Recovered saved ChatGPT accounts from backup copy.');
        if (primary.kind !== 'missing') await archiveUnreadableFile(store);
        record = backup.record;
        available = true;
        storeTrusted = false;
        storageIssue = null;
        signInError = '';
        const cached = savedCatalog(activeProfile());
        if (cached) {
          models = cached;
          catalogReady = true;
          catalogRevision++;
        }
        try {
          await save(record, { updateBackup: false });
          storeTrusted = true;
        } catch (error) {
          log(`[subscription] Could not restore primary ChatGPT store from backup (${errorCodeTag(error)}).`);
        }
        return;
      }

      if (primary.kind === 'missing' && backup.kind === 'missing') {
        available = true;
        storeTrusted = false;
        storageIssue = null;
        signInError = '';
        return;
      }

      const failureKind = primary.kind !== 'missing' ? primary.kind : backup.kind;
      const failureError = primary.kind !== 'missing' ? primary.error : backup.error;
      log(`[subscription] Could not load saved ChatGPT accounts (${failureKind}, ${errorCodeTag(failureError)}).`);
      available = false;
      storeTrusted = false;
      storageIssue = buildStorageIssue(failureKind, { hasBackup: backup.kind !== 'missing' });
      signInError = storageIssue.message;
      loadPromise = undefined;
    })();
    return loadPromise;
  }

  async function save(next, { updateBackup = true } = {}) {
    const temporary = `${store}.${randomSecret()}.tmp`;
    const backupTemporary = `${storeBackup}.${randomSecret()}.tmp`;
    try {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await cleanupStaleTempFiles(directory, storeName);
      const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(next));
      if (!encrypted || encrypted.length === 0) {
        throw new Error('Secure storage returned empty ciphertext.');
      }
      await writeFileDurable(temporary, encrypted);
      if (updateBackup && storeTrusted && await hasExistingFile(store)) {
        try {
          const previous = await readFileWithRetry(store);
          if (previous.length > 0) {
            await writeFileDurable(backupTemporary, previous);
            await renameWithRetry(backupTemporary, storeBackup);
            if (platform !== 'win32') await fs.chmod(storeBackup, 0o600).catch(() => {});
          }
        } catch (error) {
          log(`[subscription] Could not update ChatGPT store backup (${errorCodeTag(error)}).`);
        }
      }
      await renameWithRetry(temporary, store);
      if (platform !== 'win32') await fs.chmod(store, 0o600).catch(() => {});
      record = next;
      storeTrusted = true;
    } catch (error) {
      log(`[subscription] Could not save ChatGPT store (${errorCodeTag(error)}).`);
      throw subscriptionError('Could not save the ChatGPT connection in secure storage.');
    } finally {
      await fs.unlink(temporary).catch(() => {});
      await fs.unlink(backupTemporary).catch(() => {});
    }
  }

  function saveProfile(profile, { activeProfileId = record.activeProfileId, planWelcome = record.planWelcome } = {}) {
    const profiles = record.profiles.some(entry => entry.id === profile.id)
      ? record.profiles.map(entry => entry.id === profile.id ? profile : entry)
      : [...record.profiles, profile];
    return save({ ...record, profiles, activeProfileId, planWelcome });
  }

  function changeAccount({ resume = false, catalog = null } = {}) {
    const resumable = resume ? new Set([...[...connection.resumable].slice(-7), connection.id]) : new Set();
    connection.controller.abort();
    connection = { id: crypto.randomUUID(), controller: new AbortController(), resumable };
    models = catalog ?? [];
    catalogReady = catalog !== null;
    catalogRevision++;
    catalogRequest = undefined;
    catalogForeground = false;
    catalogFailures = 0;
    nextCatalogRefresh = catalog === null ? 0 : Date.now() + CATALOG_REFRESH_MS;
    catalogError = '';
    scheduleCatalogRefresh();
  }

  async function fetchJson(url, options, signal) {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetchRemote(url, {
      ...options,
      redirect: 'error',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    const body = await response.json().catch(() => null);
    return { response, body };
  }

  async function fetchCatalog(tokens, signal) {
    const { response, body } = await fetchJson(`${RESOURCE}/models`, {
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
    }, signal);
    if (!response.ok) {
      const code = oauthErrorCode(body);
      if (code === 'subscription_sharing_user_not_eligible' || code === 'subscription_sharing_v2_user_not_eligible') {
        throw subscriptionError('ChatGPT plan usage is unavailable for this account or workspace.');
      }
      throw subscriptionError(`Could not load the ChatGPT model catalog (HTTP ${response.status}).`);
    }
    const normalized = normalizeCatalog(body);
    nativeCatalogs.set(normalized, { models: body.models });
    return normalized;
  }

  async function discover(signal) {
    if (metadata) return metadata;
    const { response, body } = await fetchJson(`${ISSUER}/.well-known/openid-configuration`, {}, signal);
    const endpoints = [body?.authorization_endpoint, body?.token_endpoint, body?.jwks_uri,
      ...(body?.revocation_endpoint ? [body.revocation_endpoint] : [])];
    if (!response.ok || body?.issuer !== ISSUER || endpoints.some(endpoint => {
      if (typeof endpoint !== 'string' || !URL.canParse(endpoint)) return true;
      const url = new URL(endpoint);
      return url.origin !== ISSUER || Boolean(url.username || url.password);
    })) throw subscriptionError('Could not verify ChatGPT sign-in configuration. Try again.');
    metadata = body;
    return metadata;
  }

  async function fetchJwksKeys(jwksUri, signal, force = false) {
    if (!force && jwksCache && jwksCache.uri === jwksUri && jwksCache.expiresAt > Date.now()) {
      return jwksCache.keys;
    }
    const { response, body } = await fetchJson(jwksUri, {}, signal);
    const keys = response.ok && Array.isArray(body?.keys) ? body.keys : null;
    if (!keys) throw new Error('Invalid JWKS');
    jwksCache = { uri: jwksUri, keys, expiresAt: Date.now() + JWKS_CACHE_TTL_MS };
    return keys;
  }

  async function verifyIdentity(idToken, clientId, nonce, endpoints, signal) {
    try {
      const parts = idToken?.split('.') || [];
      if (parts.length !== 3) throw new Error();
      const [header, payload, signature] = parts;
      const protectedHeader = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
      const { alg, kid } = protectedHeader;
      if (!kid || (alg !== 'RS256' && alg !== 'ES256')) throw new Error();
      const findJwk = keys => keys.find(key => key?.kid === kid
        && (!key.use || key.use === 'sig') && (!key.alg || key.alg === alg)
        && key.kty === (alg === 'ES256' ? 'EC' : 'RSA'));
      let jwk = findJwk(await fetchJwksKeys(endpoints.jwks_uri, signal, false));
      if (!jwk) jwk = findJwk(await fetchJwksKeys(endpoints.jwks_uri, signal, true));
      if (!jwk || (alg === 'ES256' && jwk.crv !== 'P-256')) throw new Error();
      const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      if (!crypto.verify('sha256', Buffer.from(`${header}.${payload}`),
        alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key, Buffer.from(signature, 'base64url'))) throw new Error();
      const claim = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      const aud = Array.isArray(claim.aud) ? claim.aud : [claim.aud];
      const now = Date.now() / 1000;
      if (claim.iss !== ISSUER || !aud.includes(clientId) || (aud.length > 1 && claim.azp !== clientId)
        || (claim.azp !== undefined && claim.azp !== clientId) || !Number.isFinite(claim.exp) || claim.exp < now - 5
        || (claim.nbf !== undefined && (!Number.isFinite(claim.nbf) || claim.nbf > now + 5))
        || !equalSecret(claim.nonce, nonce) || typeof claim.sub !== 'string' || !claim.sub) throw new Error();
      return {
        clientId,
        subject: claim.sub,
        email: typeof claim.email === 'string' ? claim.email : null,
        planLabel: planLabelFromClaim(claim),
      };
    } catch {
      throw subscriptionError('ChatGPT sign-in could not be verified. Start again.');
    }
  }

  function signInFailureMessage(error) {
    return error?.status ? error.message : 'Could not complete ChatGPT sign-in. Try again in EterX.';
  }

  async function exchangeCallback(flow, endpoints, { params, redirectUri, verifier, nonce }) {
    const { signal } = flow.abort;
    signal.throwIfAborted();
    if (params.has('iss') && (params.getAll('iss').length !== 1 || params.get('iss') !== endpoints.issuer)) {
      throw subscriptionError('ChatGPT returned an unexpected sign-in provider. Start again.');
    }
    if (params.has('error')) {
      if (params.get('error') === 'access_denied') {
        throw subscriptionError('ChatGPT sign-in was declined. Sign in again when you are ready.', 'access_denied');
      }
      throw subscriptionError('OpenAI could not authorize ChatGPT sign-in. Start again in EterX.');
    }
    const returnedId = params.get('client_id');
    const clientId = flow.clientId ?? returnedId;
    const code = params.get('code');
    if (!code || params.getAll('code').length !== 1 || !isIssuedClientId(clientId)
      || params.getAll('client_id').length > 1 || (returnedId !== null && returnedId !== clientId)) {
      throw subscriptionError('ChatGPT returned incomplete sign-in details. Start again.');
    }
    if (!flow.clientId) {
      await serialize(async () => {
        signal.throwIfAborted();
        let profile = record.profiles.find(entry => entry.clientId === clientId);
        if (!profile) {
          // Keep an issued registration recoverable even if its code exchange fails.
          profile = newProfile(record.profiles, clientId);
          await saveProfile(profile);
        }
        flow.profileId = profile.id;
        flow.clientId = profile.clientId;
        publish();
      });
    }

    signal.throwIfAborted();
    const exchangeStartedAt = Date.now();
    const { response, body } = await fetchJson(endpoints.token_endpoint, oauthForm({
      grant_type: 'authorization_code', client_id: clientId, code,
      code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE,
    }), signal).catch(() => {
      signal.throwIfAborted();
      log('[subscription] Could not reach the OpenAI token endpoint during sign-in.');
      throw subscriptionError('Could not reach OpenAI to finish ChatGPT sign-in. Try again.');
    });
    if (!response.ok) {
      const failure = oauthErrorCode(body);
      const details = failure ? `HTTP ${response.status}, ${failure}` : `HTTP ${response.status}`;
      const requestId = response.headers.get('x-request-id');
      const reference = /^[a-zA-Z0-9_-]{1,128}$/.test(requestId || '') ? ` Request ID: ${requestId}.` : '';
      log(`[subscription] OpenAI sign-in exchange failed (${details}).${reference}`);
      const message = signInExchangeMessage(response.status, failure);
      throw subscriptionError(`${message} (${details})`, failure || 'chatgpt_token_exchange_failed', response.status);
    }

    const tokens = normalizeTokens(body, undefined, exchangeStartedAt);
    const identity = await verifyIdentity(tokens.idToken, clientId, nonce, endpoints, signal);
    const sharePlan = hasPlanAccess(tokens);
    await serialize(async () => {
      signal.throwIfAborted();
      const profile = findProfile(flow.profileId);
      if (!profile || profile.clientId !== clientId || (profile.subject && profile.subject !== identity.subject)) {
        throw subscriptionError('ChatGPT returned a different account. Use “Add account” to connect it.');
      }

      const previous = activeProfile();
      // Adding or reconnecting a different profile must not switch running work.
      const activate = !previous || previous.id === profile.id;
      flow.committing = true;
      clearTimeout(flow.timer);
      publish();
      const updatedProfile = { ...profile, ...identity, tokens, catalog: undefined };
      await saveProfile(updatedProfile, {
        activeProfileId: activate ? profile.id : record.activeProfileId,
        planWelcome: sharePlan && !record.planWelcome ? 'pending' : record.planWelcome,
      });
      refreshFailureUntil.delete(profile.id);
      refreshFailures.delete(profile.id);
      if (activate) changeAccount();
      signInError = '';
    });
    signal.throwIfAborted();
    return sharePlan;
  }

  async function authorize(flow, endpoints, allowRetry) {
    const { signal } = flow.abort;
    signal.throwIfAborted();
    const expectedState = randomSecret();
    const nonce = randomSecret();
    const verifier = crypto.randomBytes(64).toString('base64url');
    const callback = Promise.withResolvers();
    const abortCallback = () => callback.reject(signal.reason);
    let redirect;
    let browserResponse;
    let received = false;
    const listener = http.createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (request, response) => {
      const url = redirect && URL.parse(request.url || '/', redirect);
      if (!url || request.method !== 'GET' || request.headers.host !== redirect.host
        || url.origin !== redirect.origin || url.pathname !== CALLBACK_PATH) {
        response.writeHead(404).end();
      } else if (url.searchParams.getAll('state').length !== 1 || !equalSecret(url.searchParams.get('state'), expectedState)) {
        callbackPage(response, {
          status: 400,
          heading: 'This tab belongs to another sign-in',
          detail: 'Continue in the browser tab opened by EterX.',
        });
      } else if (received || signal.aborted) {
        callbackPage(response, {
          status: 410,
          heading: 'This sign-in is no longer active',
          detail: 'Return to EterX to see your connection status.',
        });
      } else {
        received = true;
        callback.resolve({ params: url.searchParams, response });
      }
    });

    try {
      await listen(listener, { port: 0, host: '127.0.0.1' }).catch(() => {
        throw subscriptionError('Could not start the local ChatGPT sign-in callback. Try again.');
      });
      signal.throwIfAborted();
      redirect = new URL(`http://127.0.0.1:${listener.address().port}${CALLBACK_PATH}`);
      const url = new URL(endpoints.authorization_endpoint);
      url.search = new URLSearchParams({
        client_id: flow.clientId || 'dynamic_agent_client',
        ...(flow.clientId ? {} : { agent_name_hint: 'EterX' }),
        ...(flow.email ? { login_hint: flow.email } : {}),
        ...(flow.idTokenHint ? { id_token_hint: flow.idTokenHint } : {}),
        ...(flow.needsConsent ? { prompt: 'consent' } : {}),
        ext_agent_host_id: record.hostId, response_type: 'code', redirect_uri: redirect.href,
        scope: SCOPES, resource: RESOURCE, state: expectedState, nonce,
        code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      }).toString();

      listener.once('error', () => callback.reject(subscriptionError('The local ChatGPT sign-in callback stopped. Try again.')));
      signal.addEventListener('abort', abortCallback, { once: true });
      void Promise.resolve().then(() => {
        signal.throwIfAborted();
        return openBrowser(url.toString());
      }).catch(() => callback.reject(subscriptionError('Could not open ChatGPT sign-in. Try again.')));
      const { params, response } = await callback.promise;
      browserResponse = response;
      const connected = await exchangeCallback(flow, endpoints, { params, redirectUri: redirect.href, verifier, nonce });
      callbackPage(browserResponse, connected
        ? { heading: 'Successfully connected to EterX', connected: true }
        : { heading: 'Enable ChatGPT plan usage', detail: 'Return to Settings → Subscription in EterX to use your ChatGPT plan.' });
      return true;
    } catch (error) {
      if (allowRetry && !signal.aborted && error?.code === 'invalid_grant') {
        callbackPage(browserResponse, {
          heading: 'Continue signing in',
          detail: 'Use the new ChatGPT tab to finish connecting to EterX.',
        });
        return false;
      }
      if (signal.aborted) {
        callbackPage(browserResponse, {
          heading: 'ChatGPT sign-in ended',
          detail: signInFailureMessage(signal.reason),
        });
      } else if (error?.code === 'access_denied') {
        callbackPage(browserResponse, {
          heading: 'ChatGPT access wasn’t approved',
          detail: 'Return to EterX to start a new sign-in whenever you’re ready.',
        });
      } else {
        callbackPage(browserResponse, {
          heading: 'Couldn’t connect to ChatGPT',
          detail: 'Return to Settings → Subscription in EterX for details and to try again.',
        });
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', abortCallback);
      listener.close();
    }
  }

  function finishFlow() {
    const flow = activeFlow;
    if (!flow) return;
    activeFlow = undefined;
    clearTimeout(flow.timer);
    flow.abort.abort(subscriptionError(signInError || 'ChatGPT sign-in was cancelled.'));
    publish();
  }

  function startSignInTimer(flow) {
    clearTimeout(flow.timer);
    flow.timer = setTimeout(() => {
      signInError = 'ChatGPT sign-in timed out. Start again.';
      finishFlow();
    }, SIGN_IN_TIMEOUT_MS);
  }

  async function completeSignIn(flow) {
    const { signal } = flow.abort;
    try {
      await serialize(async () => {
        signal.throwIfAborted();
        if (!record) {
          await save({ hostId: `urn:uuid:${crypto.randomUUID()}`, activeProfileId: null, profiles: [], planWelcome: null });
        }
        if (flow.profileId === null) return;
        const profile = findProfile(flow.profileId);
        if (!profile) throw subscriptionError('This ChatGPT account is no longer saved in EterX.');
        flow.clientId = profile.clientId;
        flow.email = profile.email;
        flow.idTokenHint = profile.tokens?.idToken;
        flow.needsConsent = profileStatus(profile) === 'consent-required';
      });
      signal.throwIfAborted();
      const endpoints = await discover(signal);
      if (!(await authorize(flow, endpoints, true))) {
        // OpenAI issued this client ID in the first callback. Use it with fresh PKCE and state.
        signal.throwIfAborted();
        startSignInTimer(flow);
        await authorize(flow, endpoints, false);
      }
    } catch (error) {
      if (activeFlow === flow) signInError = signInFailureMessage(error);
    } finally {
      if (activeFlow === flow) {
        finishFlow();
        if (!catalogReady) void refreshModels();
      }
    }
  }

  async function signIn(profileId = null) {
    await load();
    if (!available || !bridgeReady || activeFlow || profileAction || resetting) return state();
    if (profileId !== null && !findProfile(profileId)) {
      signInError = 'This ChatGPT account is no longer saved in EterX.';
      publish();
      return state();
    }
    signInError = '';
    const flow = { abort: new AbortController(), profileId };
    activeFlow = flow;
    startSignInTimer(flow);
    publish();
    void completeSignIn(flow);
    return state();
  }

  function noteRefreshBackoff(profileId) {
    const count = refreshFailures.get(profileId) ?? 0;
    const delay = Math.min(5 * 60_000, 15_000 * 2 ** count);
    refreshFailures.set(profileId, Math.min(5, count + 1));
    refreshFailureUntil.set(profileId, Date.now() + delay);
  }

  async function requireProfileTokens(profile) {
    const current = profile?.tokens;
    if (!hasPlanAccess(current)) {
      throw subscriptionError('Connect ChatGPT plan usage in Settings → Subscription.', 'chatgpt_sign_in_required', 401);
    }
    const now = Date.now();
    if (current.expiresAt - now > TOKEN_RENEWAL_MARGIN_MS || (!current.refreshToken && current.expiresAt > now)) return current;
    if (current.earliestRefreshAt > now || refreshFailureUntil.get(profile.id) > now) {
      if (current.expiresAt > now) return current;
      throw subscriptionError('ChatGPT could not renew the connection yet. Try again shortly.', 'chatgpt_refresh_unavailable');
    }
    if (current.refreshToken) {
      const refreshStartedAt = Date.now();
      let result;
      try {
        const settings = await discover();
        result = await fetchJson(settings.token_endpoint, oauthForm({
          grant_type: 'refresh_token', client_id: profile.clientId,
          refresh_token: current.refreshToken, resource: RESOURCE,
        }));
      } catch { /* Temporary failures leave the saved account intact. */ }
      if (result?.response.ok) {
        let renewed;
        try {
          renewed = normalizeTokens(result.body, current, refreshStartedAt);
          if (renewed.expiresAt !== null && renewed.expiresAt <= Date.now()) {
            throw new Error('expired_after_renewal');
          }
        } catch (error) {
          log(`[subscription] OpenAI returned an unusable token refresh response (${errorCodeTag(error)}).`);
          noteRefreshBackoff(profile.id);
          if (current.expiresAt > Date.now()) return current;
          throw subscriptionError('Could not renew the ChatGPT connection. Try again shortly.', 'chatgpt_refresh_unavailable');
        }
        refreshFailures.delete(profile.id);
        refreshFailureUntil.delete(profile.id);
        const updated = { ...profile, tokens: renewed, catalog: hasPlanAccess(renewed) ? profile.catalog : undefined };
        try {
          await saveProfile(updated);
        } catch {
          // Keep rotated single-use refresh tokens in memory even if the disk write hit a transient failure.
          record = {
            ...record,
            profiles: record.profiles.map(entry => entry.id === profile.id ? updated : entry),
          };
          log('[subscription] Rotated ChatGPT token kept in memory after a transient storage failure.');
        }
        if (hasPlanAccess(renewed)) return renewed;
        if (profile.id === record.activeProfileId) changeAccount();
        publish();
        throw subscriptionError('Enable ChatGPT plan usage in Settings → Subscription.', 'chatgpt_sign_in_required', 401);
      }
      const code = oauthErrorCode(result?.body);
      if (!UNUSABLE_REFRESH_CODES.has(code)) {
        noteRefreshBackoff(profile.id);
        if (current.expiresAt > Date.now()) return current;
        throw subscriptionError('Could not renew the ChatGPT connection. Try again shortly.', 'chatgpt_refresh_unavailable');
      }
    }
    await saveProfile({ ...profile, tokens: null, catalog: undefined });
    const message = 'The ChatGPT connection expired. Reconnect this account in Settings → Subscription.';
    if (profile.id === record.activeProfileId) {
      changeAccount();
      signInError = message;
    }
    publish();
    throw subscriptionError(message, 'chatgpt_sign_in_required', 401);
  }

  function isDisconnecting(profileId) {
    return profileAction?.kind === 'disconnecting'
      && (profileAction.profileId === null || profileAction.profileId === profileId);
  }

  function requireTokens(expectedConnection, forInference = false, onLease) {
    return serialize(async () => {
      const profile = activeProfile();
      const lease = connection;
      const validConnection = expectedConnection === lease.id || (forInference && lease.resumable.has(expectedConnection));
      if (!validConnection || lease.controller.signal.aborted || isDisconnecting(profile?.id)) {
        throw subscriptionError('The ChatGPT connection changed. Start a new request.', 'chatgpt_connection_changed', 409);
      }
      if (profile) onLease?.(profile.id, lease.id);
      const usage = observedUsage.get(profile?.id);
      if (forInference && usage?.pausedUntil > Date.now()) {
        throw subscriptionError('ChatGPT limited this account’s requests. Review usage in ChatGPT settings.', usage.pauseCode, 429, {
          retryAt: usage.pausedUntil,
        });
      }
      const tokens = await requireProfileTokens(profile);
      return { tokens, lease, profileId: profile.id };
    });
  }

  function scheduleCatalogRefresh() {
    clearTimeout(catalogTimer);
    catalogTimer = undefined;
    if (!bridgeReady || catalogRequest || !hasPlanAccess(activeProfile()?.tokens)) return;
    // Avoid a tight 15s wake loop when the window is hidden or offline.
    const dueIn = nextCatalogRefresh - Date.now();
    const baseDelay = dueIn <= 0 && !canRefreshCatalog() ? 60_000 : Math.max(15_000, dueIn);
    const jitter = Math.floor(Math.random() * 5_000);
    catalogTimer = setTimeout(() => {
      catalogTimer = undefined;
      refreshModelsIfDue();
      if (!catalogRequest && !catalogTimer) scheduleCatalogRefresh();
    }, baseDelay + jitter);
    catalogTimer.unref?.();
  }

  function refreshModelsIfDue(reconnected = false) {
    if (!bridgeReady || catalogRequest || profileAction || activeFlow || resetting || !hasPlanAccess(activeProfile()?.tokens)) return;
    if (Date.now() < nextCatalogRefresh && !(reconnected && catalogFailures)) return;
    if (canRefreshCatalog()) void refreshModels(true);
  }

  function refreshModels(background = false) {
    if (catalogRequest) {
      // A manual refresh can join an existing silent request.
      if (!background && !catalogForeground) {
        catalogForeground = true;
        catalogError = '';
        publish();
      }
      return catalogRequest;
    }
    const profile = activeProfile();
    if (!bridgeReady || resetting || !hasPlanAccess(profile?.tokens) || isDisconnecting(profile.id)) return Promise.resolve(state());
    const lease = connection;
    const { signal } = lease.controller;
    catalogForeground = !background || (!catalogReady && !catalogError);
    if (catalogForeground) catalogError = '';
    const refresh = (async () => {
      let changed = false;
      try {
        const { tokens } = await requireTokens(lease.id);
        const catalog = await fetchCatalog(tokens, signal);
        if (signal.aborted || isDisconnecting(profile.id)) return state();
        if (!catalog.length && models.length && background) {
          throw subscriptionError('ChatGPT returned an empty model catalog. Try refreshing it.');
        }
        catalogFailures = 0;
        nextCatalogRefresh = Date.now() + CATALOG_REFRESH_MS;
        changed = Boolean(catalogError);
        catalogError = '';
        const serializedCatalog = JSON.stringify(catalog);
        if (!catalogReady || JSON.stringify(models) !== serializedCatalog) {
          models = catalog;
          catalogReady = true;
          catalogRevision++;
          changed = true;
        } else nativeCatalogs.set(models, nativeCatalogs.get(catalog));
        // Serialize with token renewal and account changes. Read the latest
        // profile inside the queue so a catalog cannot roll back newer tokens.
        await serialize(async () => {
          const current = activeProfile();
          if (signal.aborted || current?.id !== profile.id || !hasPlanAccess(current.tokens) || isDisconnecting(profile.id)) return;
          if (JSON.stringify(current.catalog) !== serializedCatalog) {
            await saveProfile({ ...current, catalog });
          }
        }).catch(() => log('[subscription] Could not cache the ChatGPT model catalog.'));
      } catch (error) {
        if (!signal.aborted && !isDisconnecting(profile.id)) {
          nextCatalogRefresh = Date.now() + Math.min(CATALOG_REFRESH_MS, 15_000 * 2 ** catalogFailures);
          catalogFailures = Math.min(5, catalogFailures + 1);
          if (catalogForeground) {
            catalogError = error?.status ? error.message : 'Could not reach the ChatGPT model catalog. Try again.';
          }
        }
      } finally {
        if (catalogRequest === refresh) {
          catalogRequest = undefined;
          if (catalogForeground || changed) publish();
          catalogForeground = false;
          scheduleCatalogRefresh();
        }
      }
      return state();
    })();
    catalogRequest = refresh;
    if (catalogForeground) publish();
    return refresh;
  }

  function savedProfile(profileId) {
    const profile = findProfile(profileId);
    if (!profile) throw subscriptionError('This ChatGPT account is no longer saved in EterX.');
    return profile;
  }

  function runProfileAction(kind, profileId, run, { cancelSignIn = false } = {}) {
    if (!available || !bridgeReady || profileAction || resetting || (activeFlow && !cancelSignIn)) return Promise.resolve(state());
    signInError = '';
    const action = { kind, profileId };
    profileAction = action;
    action.promise = Promise.resolve().then(run).catch(error => {
      signInError = error?.status ? error.message : 'Could not update the ChatGPT connection. Try again.';
    }).finally(() => {
      profileAction = undefined;
      if (!catalogReady) void refreshModels();
      publish();
    }).then(state);
    if (cancelSignIn) finishFlow();
    publish();
    return action.promise;
  }

  async function switchAccount(profileId, mode) {
    await load();
    let activeWork = 0;
    const next = await runProfileAction('switching', profileId, async () => {
      const profile = savedProfile(profileId);
      if (record.activeProfileId === profile.id) return;
      if (profileStatus(profile) !== 'connected') {
        throw subscriptionError('Reconnect this ChatGPT account before switching to it.', 'chatgpt_sign_in_required', 401);
      }

      const id = crypto.randomUUID();
      const hold = Promise.withResolvers();
      bridgeHold = hold;
      const inFlight = [...streamingRequests];
      try {
        const handoff = await requestHandoff('begin', id, mode);
        if (mode === 'idle' && (handoff.activeWork > 0 || inFlight.length > 0)) {
          activeWork = Math.max(handoff.activeWork || 0, inFlight.length);
          return;
        }
        if (handoff.held !== true) throw subscriptionError('Could not pause work for the account change.');

        if (mode === 'stop') await requestHandoff('stop', id);
        const targetProfile = await serialize(() => savedProfile(profileId));
        const cachedCatalog = savedCatalog(targetProfile);
        const tokens = await serialize(() => requireProfileTokens(savedProfile(profileId)));
        let catalog;
        try {
          catalog = await fetchCatalog(tokens);
        } catch (error) {
          if (cachedCatalog?.length) catalog = cachedCatalog;
          else throw error;
        }

        let timer;
        try {
          await Promise.race([
            Promise.all(inFlight.map(entry => entry.finished)),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(subscriptionError(
                'Codex is still finishing a request. Wait for it to finish or choose Stop all and switch.',
              )), HANDOFF_DRAIN_MS);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }

        if (mode === 'resume') {
          if (observedUsage.get(profileId)?.pausedUntil > Date.now()) {
            throw subscriptionError('The selected account is temporarily rate limited. Choose it after the limit clears.');
          }
          const availableModels = new Set(catalog.map(model => model.id));
          const requiredModels = [...new Set([...handoff.models, ...inFlight.map(entry => entry.model)].filter(Boolean))];
          const unavailableModel = requiredModels.find(model => !availableModels.has(model));
          if (unavailableModel) {
            throw subscriptionError(`The selected account cannot resume work using ${unavailableModel}. Choose an account with access or stop the runs first.`);
          }
        }
        await serialize(async () => {
          if (!bridgeReady || !hasPlanAccess(savedProfile(profileId).tokens)) {
            throw subscriptionError('The selected ChatGPT account could not be activated.');
          }
          await saveProfile({ ...savedProfile(profileId), catalog }, { activeProfileId: profileId });
          changeAccount({ resume: mode === 'resume', catalog });
        });
      } finally {
        bridgeHold = undefined;
        hold.resolve();
        try {
          await requestHandoff('release', id);
        } catch {
          await requestHandoff('release', id).catch(() => log('[subscription] The work pause will release automatically.'));
        }
      }
    });
    return { state: next, activeWork };
  }

  async function removeAccount(profileId) {
    await load();
    return runProfileAction('removing', profileId, () => serialize(async () => {
      const profile = savedProfile(profileId);
      if (profile.tokens) throw subscriptionError('Sign out of this ChatGPT account before removing it.');
      const selected = profile.id === record.activeProfileId;
      await save({
        ...record,
        activeProfileId: selected ? null : record.activeProfileId,
        profiles: record.profiles.filter(entry => entry.id !== profileId),
      });
      refreshFailureUntil.delete(profileId);
      observedUsage.delete(profileId);
      if (selected) changeAccount();
    }));
  }

  async function revokeSession(profile, endpoint) {
    const { refreshToken, accessToken } = profile.tokens;
    if (!refreshToken && !accessToken) return true;
    if (!endpoint) return false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetchRemote(endpoint, {
          ...oauthForm({
            client_id: profile.clientId, token: refreshToken || accessToken,
            token_type_hint: refreshToken ? 'refresh_token' : 'access_token',
          }),
          redirect: 'error', signal: AbortSignal.timeout(10_000),
        });
        await response.body?.cancel().catch(() => {});
        if (response.ok) return true;
        if (response.status < 500) return false;
      } catch { /* Retry an unreachable provider before clearing credentials. */ }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 250 : 1000));
    }
    return false;
  }

  async function disconnectProfiles(profileId, clearAll) {
    await load();
    return runProfileAction('disconnecting', profileId, async () => {
      const targets = await serialize(() => {
        const accounts = clearAll ? record?.profiles ?? [] : [savedProfile(profileId)];
        return accounts.filter(profile => profile.tokens);
      });
      if (!targets.length) return;
      const ids = new Set(targets.map(profile => profile.id));
      if (ids.has(record.activeProfileId)) {
        changeAccount();
        publish();
      }
      const endpoints = await discover().catch(() => null);
      const revoked = await Promise.all(targets.map(profile => revokeSession(profile, endpoints?.revocation_endpoint)));

      await serialize(async () => {
        const next = { ...record, profiles: record.profiles.map(profile => ids.has(profile.id)
          ? { ...profile, tokens: null, planLabel: null, catalog: undefined } : profile) };
        try {
          await save(next);
        } catch {
          record = next;
          throw subscriptionError('Signed out for this session. EterX could not update secure storage.');
        }
        for (const id of ids) {
          refreshFailureUntil.delete(id);
          refreshFailures.delete(id);
          observedUsage.delete(id);
        }
      });
      if (revoked.some(ok => !ok)) {
        signInError = 'Signed out in EterX. OpenAI didn’t confirm revocation. You can remove the connection in ChatGPT settings.';
      }
    }, { cancelSignIn: clearAll });
  }

  async function disconnectAll() {
    while (profileAction) await profileAction.promise;
    return disconnectProfiles(null, true);
  }

  async function dismissPlanWelcome() {
    await load();
    await serialize(async () => {
      if (record?.planWelcome !== 'pending') return;
      const next = { ...record, planWelcome: 'dismissed' };
      try {
        await save(next);
      } catch {
        record = next;
        signInError = 'Could not save the ChatGPT welcome preference.';
      }
      publish();
    });
    return state();
  }

  function usageWindowsEqual(left, right) {
    if (left === right) return true;
    const a = left || [];
    const b = right || [];
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i].id !== b[i].id || a[i].kind !== b[i].kind || a[i].label !== b[i].label
        || a[i].usedPercent !== b[i].usedPercent || a[i].resetsAt !== b[i].resetsAt
        || a[i].windowDurationMins !== b[i].windowDurationMins) return false;
    }
    return true;
  }

  function persistPlanLabel(profileId, planLabel) {
    if (!planLabel || typeof planLabel !== 'string') return;
    const clean = planLabel.trim().slice(0, 80);
    if (!clean) return;
    const existing = findProfile(profileId);
    if (!existing?.tokens || existing.planLabel === clean) return;
    void serialize(async () => {
      const current = findProfile(profileId);
      if (!current?.tokens || current.planLabel === clean) return;
      await saveProfile({ ...current, planLabel: clean });
    }).catch(() => {});
  }

  function recordHeaderUsage(profileId, lease, upstream) {
    if (!bridgeReady || lease !== connection || lease.controller.signal.aborted || isDisconnecting(profileId)) return;
    const now = Date.now();
    const previous = observedUsage.get(profileId);
    const headerUsage = usageWindowsFromHeaders(upstream?.headers, now);
    const windows = headerUsage?.windows?.length ? headerUsage.windows : previous?.windows;
    const planLabel = headerUsage?.planLabel ?? previous?.planLabel;
    if (headerUsage?.planLabel) persistPlanLabel(profileId, headerUsage.planLabel);
    if (!headerUsage?.windows?.length && (!planLabel || planLabel === previous?.planLabel)) return;
    // Skip publishing unchanged header ticks so streaming turns do not trigger /api/usage/limits storms.
    if (previous && usageWindowsEqual(previous.windows, windows) && previous.planLabel === planLabel) return;
    observedUsage.set(profileId, {
      status: previous?.status ?? 'completed',
      observedAt: now,
      pausedUntil: previous?.pausedUntil && previous.pausedUntil > now ? previous.pausedUntil : 0,
      ...(previous?.pausedUntil > now && previous?.pauseCode ? { pauseCode: previous.pauseCode } : {}),
      ...(planLabel ? { planLabel } : {}),
      ...(windows?.length ? { windows } : {}),
    });
    publish();
  }

  function recordUsage(profileId, lease, status, upstream, detail) {
    if (!bridgeReady || lease !== connection || lease.controller.signal.aborted || isDisconnecting(profileId)) return;
    const now = Date.now();
    const previous = observedUsage.get(profileId);
    const headerUsage = usageWindowsFromHeaders(upstream?.headers, now);
    const windows = headerUsage?.windows?.length ? headerUsage.windows : previous?.windows;
    const planLabel = headerUsage?.planLabel ?? previous?.planLabel;
    if (headerUsage?.planLabel) persistPlanLabel(profileId, headerUsage.planLabel);
    const limited = status === 'plan-limit' || status === 'rate-limited';
    // A concurrent success cannot clear an already reported limit.
    if (status === 'completed' && previous?.pausedUntil > now) {
      if ((headerUsage?.windows?.length && !usageWindowsEqual(previous.windows, windows)) || (planLabel && planLabel !== previous?.planLabel)) {
        observedUsage.set(profileId, { ...previous, observedAt: now, windows, planLabel });
        publish();
      }
      return;
    }
    const previousPauseActive = Boolean(previous?.pausedUntil && previous.pausedUntil > now);
    const pausedUntil = limited
      ? Math.max(previousPauseActive ? previous.pausedUntil : 0, retryAfterTime(upstream?.headers, now, windows, detail?.resetsAt))
      : previousPauseActive ? previous.pausedUntil : 0;
    let pauseCode = previousPauseActive ? previous.pauseCode : undefined;
    if (status === 'plan-limit') pauseCode = PLAN_LIMIT_CODE;
    else if (status === 'rate-limited' && !previousPauseActive) pauseCode = 'rate_limit_exceeded';
    observedUsage.set(profileId, { status, observedAt: now, pausedUntil, ...(pauseCode ? { pauseCode } : {}), planLabel, windows });
    publish();
  }

  async function proxyResponse(request, response) {
    const abort = new AbortController();
    response.once('close', () => abort.abort());
    const completion = Promise.withResolvers();
    const entry = { finished: completion.promise, model: null };
    try {
      while (bridgeHold) {
        const hold = bridgeHold;
        await new Promise((resolve, reject) => {
          abort.signal.throwIfAborted();
          const stopWaiting = () => reject(abort.signal.reason);
          abort.signal.addEventListener('abort', stopWaiting, { once: true });
          void hold.promise.then(() => {
            abort.signal.removeEventListener('abort', stopWaiting);
            resolve();
          });
        });
      }
      if (!bridgeReady) throw subscriptionError('The ChatGPT connection is closing.');
      streamingRequests.add(entry);
      const expectedConnection = request.headers['x-eterx-codex-connection'] ?? connection.id;
      const content = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > MAX_BRIDGE_BODY) throw subscriptionError('The ChatGPT request is too large.', 'chatgpt_request_too_large', 413);
        content.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(content).toString('utf8'));
      } catch {
        throw subscriptionError('Invalid JSON in ChatGPT Responses request.', 'chatgpt_invalid_request', 400);
      }
      if (typeof body.model !== 'string' || !body.model || body.store !== false || body.stream !== true || !Array.isArray(body.input)) {
        throw subscriptionError('Invalid ChatGPT Responses request.', 'chatgpt_invalid_request', 400);
      }
      entry.model = body.model;
      const { tokens, lease, profileId } = await requireTokens(expectedConnection, true, (id, connectionId) => {
        // Private pipe only. A paused profile can reject before remote fetch,
        // including on the first request following Change & Resume.
        if (request.headers['x-eterx-codex-native'] === '1' && !response.destroyed) {
          response.setHeader('x-eterx-codex-profile', id);
          response.setHeader('x-eterx-codex-connection', connectionId);
        }
      });
      if (lease !== connection || isDisconnecting(profileId)) {
        throw subscriptionError('The ChatGPT connection changed.', 'chatgpt_connection_changed', 409);
      }
      if (body.service_tier !== undefined) {
        // Fast is authorized for a specific saved account. Work resumed on a
        // different account uses its normal speed until the user opts in there.
        if (request.headers['x-eterx-codex-fast-profile'] !== profileId) {
          delete body.service_tier;
        } else if (body.service_tier !== 'priority' || !models.some(model => model.id === body.model && model.fast)) {
          throw subscriptionError('Fast is unavailable for this ChatGPT model. Turn it off or refresh the account’s models.', 'chatgpt_fast_unavailable', 400);
        }
      }
      const signal = AbortSignal.any([abort.signal, lease.controller.signal]);
      const upstream = await fetchRemote(`${RESOURCE}/responses`, {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${tokens.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const headers = {
        'Cache-Control': 'no-store', 'x-eterx-codex-connection': lease.id,
        'x-eterx-local-account': crypto.createHash('sha256').update(profileId).digest('hex'),
      };
      for (const name of [
        'content-type', 'retry-after', 'retry-after-ms', 'x-request-id',
        'x-codex-primary-reset-at', 'x-codex-primary-reset-after-seconds',
        'x-codex-secondary-reset-at', 'x-codex-secondary-reset-after-seconds',
      ]) {
        const value = upstream.headers.get(name);
        if (value) headers[name] = value;
      }
      recordHeaderUsage(profileId, lease, upstream);
      const observer = observeChatGptUsage(upstream, (status, detail) => recordUsage(profileId, lease, status, upstream, detail));
      response.writeHead(upstream.status, headers);
      if (!upstream.body) {
        response.end();
      } else {
        const stream = Readable.fromWeb(upstream.body);
        if (observer) await pipeline(stream, observer, response, { signal });
        else await pipeline(stream, response, { signal });
      }
    } catch (error) {
      sendBridgeError(response, error);
    } finally {
      streamingRequests.delete(entry);
      completion.resolve();
    }
  }

  async function startBridgeIfReady() {
    if (bridgeReady) return true;
    const address = bridgeEnv?.ETERX_CODEX_BRIDGE_ADDRESS;
    const key = bridgeEnv?.ETERX_CODEX_BRIDGE_KEY;
    if (!address || !key) {
      if (available && !storageIssue) {
        storageIssue = buildStorageIssue('bridge-unavailable');
      }
      return false;
    }
    if (!available) return false;
    bridgeStartPromise ??= (async () => {
      try {
        // The dev launcher owns this private directory for all shell restarts.
        if (platform !== 'win32') {
          await fs.mkdir(path.dirname(address), { recursive: true, mode: 0o700 });
          await fs.unlink(address).catch(error => {
            if (error?.code !== 'ENOENT') throw error;
          });
        }
        bridge = http.createServer((request, response) => {
          if (!equalSecret(request.headers['x-eterx-codex-bridge'], key)) {
            response.writeHead(404).end();
            return;
          }
          if (machineRequest && request.method === 'POST' && request.url === '/v1/machine-tasks') {
            void require('./machine-client').handleAgentRequest(request, response, machineRequest);
            return;
          }
          if (request.method === 'GET' && request.url === '/v1/models') {
            response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              .end(JSON.stringify(state().models.map(model => model.id)));
            return;
          }
          if (request.method === 'GET' && request.url === '/v1/catalog') {
            const snapshot = state();
            response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              .end(JSON.stringify({
                status: snapshot.status,
                catalogReady: Boolean(snapshot.catalogReady),
                catalogError: snapshot.catalogError ?? null,
                activeAccountId: snapshot.activeAccountId ?? null,
                models: snapshot.models,
              }));
            return;
          }
          if (request.method === 'GET' && request.url === '/v1/codex-session') {
            const profile = activeProfile();
            if (profileStatus(profile) !== 'connected' || isDisconnecting(profile.id)) {
              response.writeHead(401).end();
              return;
            }
            // A lease identifies the connection, never an OAuth credential.
            // Only Change & Resume may carry a lease across account switches.
            response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              .end(JSON.stringify({ connectionId: connection.id, accountId: profile.id, models,
                modelCatalog: nativeCatalogs.get(models) }));
            return;
          }
          if (request.method === 'GET' && request.url === '/v1/connection-count') {
            const count = (record?.profiles ?? []).filter(profile => profileStatus(profile) === 'connected').length;
            response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
              .end(JSON.stringify(count));
            return;
          }
          if (request.method !== 'POST' || request.url !== '/v1/responses') {
            response.writeHead(404).end();
            return;
          }
          void proxyResponse(request, response);
        });
        await listen(bridge, address);
        if (platform !== 'win32') await fs.chmod(address, 0o600).catch(() => {});
        bridgeReady = true;
        storageIssue = null;
        publish();
        if (canRefreshCatalog()) void refreshModels(true);
        scheduleCatalogRefresh();
        return true;
      } catch (error) {
        log(`[subscription] Could not start local Codex bridge (${errorCodeTag(error)}).`);
        bridge?.close();
        bridge = undefined;
        bridgeReady = false;
        storageIssue = buildStorageIssue('bridge-unavailable');
        return false;
      } finally {
        bridgeStartPromise = undefined;
      }
    })();
    return bridgeStartPromise;
  }

  async function start(env) {
    if (env) bridgeEnv = env;
    if (bridgeReady) return;
    await load();
    if (!available) {
      publish();
      return;
    }
    await startBridgeIfReady();
    if (!bridgeReady) publish();
  }

  async function retryLoad() {
    if (resetting || activeFlow || profileAction) return state();
    if (!available) loadPromise = undefined;
    await load();
    if (available && !bridgeReady) await startBridgeIfReady();
    if (available && bridgeReady) {
      storageIssue = null;
      signInError = '';
      if (!catalogReady && hasPlanAccess(activeProfile()?.tokens)) void refreshModels(true);
      else scheduleCatalogRefresh();
    }
    publish();
    return state();
  }

  function retryIfUnavailable() {
    if (available && bridgeReady) return;
    if (resetting || activeFlow || profileAction || loadPromise || bridgeStartPromise) return;
    void retryLoad();
  }

  async function resetStore() {
    if (resetting || profileAction || activeFlow?.committing) return state();
    resetting = true;
    finishFlow();
    publish();
    try {
      await serialize(async () => {
        const canUseEncryption = await safeCanEncrypt();
        if (!canUseEncryption) {
          available = false;
          storeTrusted = false;
          storageIssue = buildStorageIssue('unavailable', { hasBackup: await hasExistingFile(storeBackup) });
          signInError = storageIssue.message;
          loadPromise = undefined;
          return;
        }
        await archiveUnreadableFile(store);
        await archiveUnreadableFile(storeBackup);
        const fresh = { hostId: `urn:uuid:${crypto.randomUUID()}`, activeProfileId: null, profiles: [], planWelcome: null };
        storeTrusted = false;
        await save(fresh, { updateBackup: false });
        changeAccount();
        observedUsage.clear();
        refreshFailureUntil.clear();
        available = true;
        storageIssue = null;
        signInError = '';
        loadPromise = Promise.resolve();
        await startBridgeIfReady();
      });
    } catch (error) {
      log(`[subscription] Could not reset ChatGPT secure storage (${errorCodeTag(error)}).`);
      available = false;
      storeTrusted = false;
      storageIssue = buildStorageIssue('read-failed', { hasBackup: await hasExistingFile(storeBackup) });
      signInError = 'Could not reset ChatGPT secure storage. Check folder permissions and try again.';
      loadPromise = undefined;
    } finally {
      resetting = false;
      publish();
    }
    return state();
  }

  function stop() {
    bridgeReady = false;
    clearTimeout(catalogTimer);
    bridgeHold?.resolve();
    bridgeHold = undefined;
    finishFlow();
    connection.controller.abort();
    bridge?.close();
    bridge?.closeAllConnections();
    bridge = undefined;
  }

  return {
    start, stop, state, signIn, refreshModels, refreshModelsIfDue, switchAccount, removeAccount, disconnectAll, dismissPlanWelcome,
    retryLoad, retryIfUnavailable, resetStore,
    disconnect: profileId => disconnectProfiles(profileId, false),
    cancelSignIn: () => { if (!activeFlow?.committing) finishFlow(); return state(); },
  };
}

module.exports = { createChatGptSubscription, createCodexBridgeEnvironment, disposeCodexBridgeEnvironment };
