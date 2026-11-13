import { createHash, timingSafeEqual } from 'crypto';
import type { AuthInfo } from '@modelcontextprotocol/server';
import {
  getAccessToken,
  getClientEpoch,
} from './store';

/**
 * OAuth 2.1 helpers for the self-built authorization server (design §4.2②).
 */

export function base64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

/** S256 code challenge from a verifier (RFC 7636). */
export function s256Challenge(verifier: string): string {
  return base64url(createHash('sha256').update(verifier).digest());
}

/** Constant-time string comparison safe for unequal lengths. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/** Verify a PKCE verifier against the stored S256 challenge. */
export function verifyPkce(verifier: string, challenge: string, method: string): boolean {
  if (method !== 'S256') return false;
  if (!verifier || verifier.length < 43 || verifier.length > 128) return false;
  return safeEqual(s256Challenge(verifier), challenge);
}

export interface VerifiedToken {
  authInfo: AuthInfo;
  sub: string;
  clientId: string;
  scope: string;
}

/**
 * Verify an OAuth access token: hash lookup + expiry + client-epoch match
 * (epoch bump = revoke-all for that client, used on refresh-token replay).
 */
export async function verifyAccessToken(token: string): Promise<VerifiedToken | null> {
  const rec = await getAccessToken(token);
  if (!rec) return null;
  const epoch = await getClientEpoch(rec.clientId);
  if (rec.epoch !== epoch) return null; // revoked
  return {
    authInfo: {
      token,
      clientId: rec.clientId,
      scopes: rec.scope ? rec.scope.split(' ').filter(Boolean) : [],
      extra: { sub: rec.sub, tokenType: 'oauth' },
    },
    sub: rec.sub,
    clientId: rec.clientId,
    scope: rec.scope,
  };
}

/** redirect_uri must exactly equal one of the registered values (§4.2). */
export function redirectUriAllowed(redirectUri: string, registered: string[]): boolean {
  return registered.some(r => r === redirectUri);
}

/** Only https redirect URIs (localhost http allowed for local CLI clients). */
export function isValidRedirectUri(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') {
    const host = u.hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  }
  return false;
}
