import { createHash, timingSafeEqual } from 'crypto';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { verifyAccessToken } from '@/lib/oauth/pkce';
import { getScopedToken } from './scoped-tokens';

/**
 * Dual-credential verifier for /mcp (design §4.2).
 *
 *  ① Static Bearer == RAG_API_TOKEN  (CLI/agent clients) -> scope rag:full
 *  ② OAuth 2.1 access token          (web connectors)    -> recorded scopes
 *
 * Returns undefined on failure; withMcpAuth then emits the RFC 9728
 * WWW-Authenticate challenge pointing at the protected-resource metadata.
 */

function safeTokenEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export const SCOPE_FULL = 'rag:full';
export const SCOPE_EXPORT = 'rag:export'; // reserved (M5): never granted to OAuth clients by default

export async function verifyMcpToken(
  req: Request,
  bearerToken?: string
): Promise<AuthInfo | undefined> {
  if (!bearerToken) return undefined;

  // ① static owner token
  const expected = process.env.RAG_API_TOKEN;
  if (expected && expected.length >= 32 && !expected.startsWith('CHANGE_ME')) {
    if (bearerToken.length > 0 && safeTokenEqual(bearerToken, expected)) {
      return {
        token: bearerToken,
        clientId: 'static-bearer',
        scopes: [SCOPE_FULL],
        extra: { tokenType: 'static' },
      };
    }
  }

  // ② OAuth access token (self-built AS)
  const verified = await verifyAccessToken(bearerToken);
  if (verified) return verified.authInfo;

  // ③ scoped capture token is NOT accepted on /mcp (write-capture only,
  //    REST /api/rag/transfers). Kept out here deliberately (M7.3).
  void getScopedToken;

  return undefined;
}

/** `via` audit value for Run records (design §6.5). */
export function viaFromAuthInfo(authInfo?: { clientId?: string; extra?: Record<string, unknown> }): string {
  if (!authInfo) return 'bearer';
  if (authInfo.extra?.tokenType === 'static') return 'bearer';
  return `oauth:${authInfo.clientId ?? 'unknown'}`;
}
