import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { humanizeTierName, normalizeAccountEmail, normalizePlanLabel } from '../../subscription-account-label';

const TOKEN_FILENAMES = ['antigravity-oauth-token', 'acp_token.json'] as const;
const MAX_TOKEN_BYTES = 64 * 1024;
const IDENTITY_TIMEOUT_MS = 6_000;
const LOAD_CODE_ASSIST_URL = 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';

function emailFromJwt(token: unknown): string | undefined {
  if (typeof token !== 'string') return undefined;
  const parts = token.split('.');
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    return normalizeAccountEmail(payload.email);
  } catch {
    return undefined;
  }
}

export async function readAntigravityLocalIdentity(appDataDir: string): Promise<{
  email?: string;
  accessToken?: string;
}> {
  const candidates = [
    ...TOKEN_FILENAMES.map(name => path.join(appDataDir, name)),
    ...TOKEN_FILENAMES.map(name => path.join(appDataDir, 'antigravity-cli', name)),
  ];
  let email: string | undefined;
  let accessToken: string | undefined;
  for (const filePath of candidates) {
    if (email && accessToken) break;
    try {
      const info = await lstat(filePath);
      if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_TOKEN_BYTES) continue;
      const parsed = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, any>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      email ??=
        normalizeAccountEmail(parsed.id_token_email) ??
        normalizeAccountEmail(parsed.email) ??
        normalizeAccountEmail(parsed.token?.email) ??
        emailFromJwt(parsed.id_token) ??
        emailFromJwt(parsed.token?.id_token);
      if (!accessToken) {
        const candidate =
          (typeof parsed.token?.access_token === 'string' && parsed.token.access_token.trim()) ||
          (typeof parsed.access_token === 'string' && parsed.access_token.trim()) ||
          (typeof parsed.accessToken === 'string' && parsed.accessToken.trim()) ||
          undefined;
        if (candidate) accessToken = candidate;
      }
    } catch {
      // Ignore unreadable or non-JSON credential files.
    }
  }
  return { email, accessToken };
}

export function formatGoogleTierLabel(tier: unknown): string | undefined {
  if (!tier || typeof tier !== 'object' || Array.isArray(tier)) return undefined;
  const record = tier as { id?: unknown; name?: unknown };
  const id = typeof record.id === 'string' ? record.id.trim().toLowerCase() : '';
  switch (id) {
    case 'g1-pro-tier': return 'Google AI Pro';
    case 'g1-ultra-tier': return 'Google AI Ultra';
    case 'g1-plus-tier': return 'Google AI Plus';
    case 'free-tier': return 'Free';
    case 'standard-tier': return 'Standard';
    case 'enterprise-tier': return 'Enterprise';
    case 'legacy-tier': return 'Legacy';
  }
  const name = normalizePlanLabel(record.name);
  if (name && name.length <= 48) return name;
  if (id) return humanizeTierName(id.replace(/[-_]tier$/, ''));
  return undefined;
}

async function fetchGoogleTier(accessToken: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const response = await fetch(LOAD_CODE_ASSIST_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        metadata: {
          ideType: 'IDE_UNSPECIFIED',
          platform: 'PLATFORM_UNSPECIFIED',
          pluginType: 'GEMINI',
        },
      }),
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
    if (!response.ok) return undefined;
    const payload = (await response.json()) as { paidTier?: unknown; currentTier?: unknown };
    return formatGoogleTierLabel(payload?.paidTier) ?? formatGoogleTierLabel(payload?.currentTier);
  } catch {
    return undefined;
  }
}

async function fetchGoogleEmail(accessToken: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const response = await fetch(GOOGLE_USERINFO_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
    if (!response.ok) return undefined;
    const payload = (await response.json()) as { email?: unknown };
    return normalizeAccountEmail(payload?.email);
  } catch {
    return undefined;
  }
}

export async function fetchAntigravityAccountIdentity(
  appDataDir: string,
  callerSignal?: AbortSignal,
): Promise<{ email?: string; planLabel?: string }> {
  const local = await readAntigravityLocalIdentity(appDataDir);
  if (!local.accessToken) {
    return { email: local.email };
  }
  const timeout = AbortSignal.timeout(IDENTITY_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const [planLabel, remoteEmail] = await Promise.all([
    fetchGoogleTier(local.accessToken, signal),
    local.email ? Promise.resolve(undefined) : fetchGoogleEmail(local.accessToken, signal),
  ]);
  return {
    email: local.email ?? remoteEmail,
    planLabel,
  };
}
