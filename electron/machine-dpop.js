'use strict';
const { createHash, generateKeyPairSync, randomBytes, sign, verify, createPublicKey, createPrivateKey, timingSafeEqual } = require('node:crypto');

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_CLOCK_SKEW_SECONDS = 300;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const EC_COORD_BYTES = 32;

function toBase64Url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

function fromCanonicalBase64Url(value, expectedBytes) {
  if (typeof value !== 'string' || !value || !BASE64URL_RE.test(value)) return null;
  const buf = Buffer.from(value, 'base64url');
  if (buf.toString('base64url') !== value) return null;
  if (expectedBytes !== undefined && buf.length !== expectedBytes) return null;
  return buf;
}

function canonicalJwk(jwk) {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) return null;
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || 'd' in jwk) return null;
  const x = fromCanonicalBase64Url(jwk.x, EC_COORD_BYTES);
  const y = fromCanonicalBase64Url(jwk.y, EC_COORD_BYTES);
  if (!x || !y) return null;
  return { crv: 'P-256', kty: 'EC', x: jwk.x, y: jwk.y };
}

/**
 * RFC 7638 JWK thumbprint for an ES256 (P-256) public key.
 */
function jwkThumbprint(jwk) {
  const clean = canonicalJwk(jwk);
  if (!clean) return null;
  const canonical = JSON.stringify({ crv: clean.crv, kty: clean.kty, x: clean.x, y: clean.y });
  return createHash('sha256').update(canonical).digest('base64url');
}

/**
 * Human-comparable XXXX-XXXX verification code matching T3 Code's scheme
 * (first 8 base64url chars of the proof-key thumbprint mapped onto an
 * unambiguous 30-character alphabet).
 */
function verificationCode(thumbprint) {
  if (typeof thumbprint !== 'string' || thumbprint.length < 8) return '';
  const digest = createHash('sha256').update(thumbprint).digest();
  let chars = '';
  for (let i = 0; i < 8; i++) chars += CODE_ALPHABET[digest[i] % CODE_ALPHABET.length];
  return chars.slice(0, 4) + '-' + chars.slice(4);
}

function createDpopIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const rawPublic = publicKey.export({ format: 'jwk' });
  const publicJwk = canonicalJwk(rawPublic);
  const privatePkcs8 = privateKey.export({ format: 'pem', type: 'pkcs8' });
  const thumbprint = jwkThumbprint(publicJwk);
  return {
    publicJwk,
    privatePkcs8,
    thumbprint,
    verificationCode: verificationCode(thumbprint),
  };
}

function normalizeHtu(rawUrl) {
  const url = new URL(rawUrl);
  url.search = '';
  url.hash = '';
  return url.toString();
}

function signDpopProof(identity, { htm, htu, accessToken, now = Date.now }) {
  if (!identity?.publicJwk || !identity?.privatePkcs8) {
    throw new Error('DPoP identity is unavailable.');
  }
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: canonicalJwk(identity.publicJwk) };
  const payload = {
    jti: randomBytes(16).toString('base64url'),
    htm: String(htm || 'POST').toUpperCase(),
    htu: normalizeHtu(htu),
    iat: Math.floor(now() / 1000),
  };
  if (typeof accessToken === 'string' && accessToken) {
    payload.ath = createHash('sha256').update(accessToken).digest('base64url');
  }
  const signingInput = toBase64Url(JSON.stringify(header)) + '.' + toBase64Url(JSON.stringify(payload));
  const privateKey = createPrivateKey(identity.privatePkcs8);
  const sig = sign('sha256', Buffer.from(signingInput, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return signingInput + '.' + toBase64Url(sig);
}

function createReplayCache(maxEntries = 10000) {
  const seen = new Map();
  function prune(nowSeconds) {
    for (const [key, expiresAt] of seen) {
      if (expiresAt <= nowSeconds) seen.delete(key);
    }
    while (seen.size > maxEntries) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }
  return {
    consume(jkt, jti, expiresAtSeconds, nowSeconds = Math.floor(Date.now() / 1000)) {
      prune(nowSeconds);
      const key = jkt + ':' + jti;
      if (seen.has(key)) return false;
      seen.set(key, expiresAtSeconds);
      return true;
    },
    get size() { return seen.size; },
  };
}

function verifyDpopProof(proofHeader, { htm, htu, accessToken, expectedThumbprint, replayCache, maxSkewSeconds = MAX_CLOCK_SKEW_SECONDS, now = Date.now }) {
  if (typeof proofHeader !== 'string' || proofHeader.length < 40 || proofHeader.length > 4096) {
    return { ok: false, reason: 'missing_or_invalid_proof' };
  }
  const parts = proofHeader.trim().split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_jwt' };
  const [headerPart, payloadPart, sigPart] = parts;
  const headerBytes = fromCanonicalBase64Url(headerPart);
  const payloadBytes = fromCanonicalBase64Url(payloadPart);
  const sigBytes = fromCanonicalBase64Url(sigPart, 64);
  if (!headerBytes || !payloadBytes || !sigBytes) return { ok: false, reason: 'invalid_encoding' };

  let header;
  let payload;
  try {
    header = JSON.parse(headerBytes.toString('utf8'));
    payload = JSON.parse(payloadBytes.toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (!header || header.typ !== 'dpop+jwt' || header.alg !== 'ES256') {
    return { ok: false, reason: 'invalid_header' };
  }
  const jwk = canonicalJwk(header.jwk);
  if (!jwk) return { ok: false, reason: 'invalid_jwk' };
  const thumbprint = jwkThumbprint(jwk);
  if (!thumbprint) return { ok: false, reason: 'invalid_jwk' };
  if (expectedThumbprint) {
    const a = Buffer.from(thumbprint, 'utf8');
    const b = Buffer.from(String(expectedThumbprint), 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, reason: 'thumbprint_mismatch' };
    }
  }
  if (!payload || typeof payload.jti !== 'string' || payload.jti.length < 8 || payload.jti.length > 128) {
    return { ok: false, reason: 'invalid_jti' };
  }
  if (String(payload.htm || '').toUpperCase() !== String(htm || '').toUpperCase()) {
    return { ok: false, reason: 'htm_mismatch' };
  }
  let expectedHtu;
  let actualHtu;
  try {
    expectedHtu = normalizeHtu(htu);
    actualHtu = normalizeHtu(payload.htu);
  } catch {
    return { ok: false, reason: 'htu_mismatch' };
  }
  if (actualHtu !== expectedHtu) return { ok: false, reason: 'htu_mismatch' };

  const nowSeconds = Math.floor(now() / 1000);
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || Math.abs(nowSeconds - payload.iat) > maxSkewSeconds) {
    return { ok: false, reason: 'iat_out_of_range' };
  }
  if (typeof accessToken === 'string' && accessToken) {
    const expectedAth = createHash('sha256').update(accessToken).digest('base64url');
    const actualAth = typeof payload.ath === 'string' ? payload.ath : '';
    const a = Buffer.from(expectedAth, 'utf8');
    const b = Buffer.from(actualAth, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, reason: 'ath_mismatch' };
    }
  }
  try {
    const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
    const valid = verify(
      'sha256',
      Buffer.from(headerPart + '.' + payloadPart, 'utf8'),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      sigBytes,
    );
    if (!valid) return { ok: false, reason: 'invalid_signature' };
  } catch {
    return { ok: false, reason: 'invalid_signature' };
  }
  if (replayCache && !replayCache.consume(thumbprint, payload.jti, Math.floor(payload.iat) + maxSkewSeconds + 1, nowSeconds)) {
    return { ok: false, reason: 'replay' };
  }
  return {
    ok: true,
    thumbprint,
    verificationCode: verificationCode(thumbprint),
    jti: payload.jti,
  };
}

module.exports = {
  createDpopIdentity,
  createReplayCache,
  jwkThumbprint,
  verificationCode,
  normalizeHtu,
  signDpopProof,
  verifyDpopProof,
};
