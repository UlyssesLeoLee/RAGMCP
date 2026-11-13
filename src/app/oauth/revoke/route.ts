import { NextRequest, NextResponse } from 'next/server';
import { getRefreshToken, deleteRefreshToken, revokeClientTokens } from '@/lib/oauth/store';

/**
 * RFC 7009 token revocation (design §4.2②).
 * Public endpoint by spec; revoking an unknown/absorbed token returns 200
 * (no oracle). Refresh tokens are deleted outright; for client-level
 * revocation the UI uses /api/rag/mcp-clients (owner session) which bumps
 * the client epoch and invalidates all its access tokens.
 */
export async function POST(request: NextRequest) {
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await request.text());
  } catch {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  }
  const token = form.get('token') ?? '';
  if (!token) return NextResponse.json({ error: 'invalid_request' }, { status: 400 });

  const rec = await getRefreshToken(token);
  if (rec) {
    await deleteRefreshToken(token);
    // Also invalidate outstanding access tokens for that client.
    await revokeClientTokens(rec.clientId);
  }
  return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
}
