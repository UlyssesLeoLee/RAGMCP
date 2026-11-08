import { NextRequest } from 'next/server';
import { createHash, timingSafeEqual } from 'crypto';
import { auth, OWNER_EMAIL } from '@/lib/auth';

export type AuthResult =
  | { ok: true; via: 'session' | 'bearer' }
  | { ok: false; status: 401; error: string };

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/**
 * Compare two tokens in constant time. Both sides are SHA-256 hashed first so
 * length differences cannot leak (and timingSafeEqual never throws).
 */
function safeTokenEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function isUsableToken(token: string | undefined): token is string {
  // Fail closed: reject unset, empty, short, or placeholder tokens.
  return !!token && token.length >= 32 && !token.startsWith('CHANGE_ME');
}

/**
 * Single-user auth gate for /api/rag/* routes.
 *
 * Accepts exactly one of:
 *  1. `Authorization: Bearer <RAG_API_TOKEN>` matching the configured token
 *     (constant-time compare, fail-closed on unset/placeholder values), or
 *  2. A NextAuth session whose email is the owner's (session alone is not
 *     enough — the email is re-checked as defense in depth against stale
 *     adapter sessions).
 *
 * Everything else → 401. Never falls back to anonymous access.
 */
export async function requireOwner(request: NextRequest): Promise<AuthResult> {
  // 1) Bearer token (programmatic callers)
  const header = request.headers.get('authorization');
  if (header && header.toLowerCase().startsWith('bearer ')) {
    const presented = header.slice(7).trim();
    const expected = process.env.RAG_API_TOKEN;
    if (isUsableToken(expected) && presented.length > 0 && safeTokenEqual(presented, expected)) {
      return { ok: true, via: 'bearer' };
    }
    return { ok: false, status: 401, error: 'Invalid API token' };
  }

  // 2) Owner web session (browser)
  try {
    const session = await auth();
    if (session?.user?.email === OWNER_EMAIL) {
      return { ok: true, via: 'session' };
    }
  } catch {
    // auth() may throw when session storage is unconfigured; treat as unauthenticated.
  }

  return { ok: false, status: 401, error: 'Unauthorized' };
}

/**
 * Redact zod issues so a 400 response never echoes back submitted values
 * (zod issues carry an `input` field which could contain a caller's AI API
 * key — keep only path and message).
 */
export function safeIssues(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>) {
  return issues.map(issue => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}
