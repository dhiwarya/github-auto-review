import { createPublicKey, verify, type JsonWebKeyInput, type KeyObject } from 'node:crypto';

const REFRESH_INTERVAL_MS = 60_000;
const CACHE_TTL_MS = 5 * 60_000;
const CLOCK_LEEWAY_SECONDS = 60;
const base64url = /^[A-Za-z0-9_-]+$/;

type Jwk = JsonWebKeyInput['key'] & { kid?: string; alg?: string; use?: string };

export function createAccessVerifier(teamDomain: string, aud: string, fetchJwks = fetch) {
  const issuer = `https://${teamDomain}`;
  let keys = new Map<string, KeyObject>();
  let expiresAt = 0;
  let nextRefresh = 0;
  let refreshing: Promise<void> | undefined;

  async function refreshKeys() {
    const res = await fetchJwks(`${issuer}/cdn-cgi/access/certs`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('Could not fetch Cloudflare Access keys');
    const jwks = await res.json() as { keys: Jwk[] };
    const fresh = new Map<string, KeyObject>();
    for (const jwk of jwks.keys) {
      if (jwk.kty !== 'RSA' || typeof jwk.kid !== 'string' || !jwk.kid) continue;
      if ((jwk.alg !== undefined && jwk.alg !== 'RS256') || (jwk.use !== undefined && jwk.use !== 'sig')) continue;
      fresh.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
    }
    keys = fresh;
    expiresAt = Date.now() + CACHE_TTL_MS;
  }

  async function keyFor(kid: string) {
    const now = Date.now();
    const cached = keys.get(kid);
    if (cached && now < expiresAt) return cached;
    if (!refreshing && now >= nextRefresh) {
      nextRefresh = now + REFRESH_INTERVAL_MS;
      refreshing = refreshKeys().catch(() => {}).finally(() => { refreshing = undefined; });
    }
    await refreshing;
    if (Date.now() < expiresAt) return keys.get(kid);
  }

  return async (token: string | undefined): Promise<string | undefined> => {
    if (!token) return;
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every((part) => base64url.test(part))) return;
    const [encodedHeader, encodedClaims, signature] = parts;
    try {
      const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.crit !== undefined) return;

      const claims = JSON.parse(Buffer.from(encodedClaims, 'base64url').toString('utf8'));
      if (claims.iss !== issuer || typeof claims.email !== 'string' || !claims.email.trim()) return;
      if (claims.aud !== aud && !(Array.isArray(claims.aud) && claims.aud.includes(aud))) return;

      const now = Date.now() / 1000;
      const notFuture = (value: unknown) => value === undefined || (typeof value === 'number' && Number.isFinite(value) && value <= now + CLOCK_LEEWAY_SECONDS);
      if (!Number.isFinite(claims.exp) || claims.exp <= now || !notFuture(claims.nbf) || !notFuture(claims.iat)) return;
      const key = await keyFor(header.kid);
      if (claims.exp <= Date.now() / 1000) return;
      if (key && verify('RSA-SHA256', Buffer.from(`${encodedHeader}.${encodedClaims}`), key, Buffer.from(signature, 'base64url'))) return claims.email;
    } catch {
      // Invalid JWTs and unusable keys fail closed without logging request data.
    }
  };
}
