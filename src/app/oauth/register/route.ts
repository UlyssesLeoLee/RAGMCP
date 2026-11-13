import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { newId, saveClient } from '@/lib/oauth/store';
import { isValidRedirectUri } from '@/lib/oauth/pkce';
import { checkRateLimit } from '@/lib/transfer/rate-limit';

/**
 * OAuth 2.0 Dynamic Client Registration (RFC 7591), design §4.2②.
 * Public clients only (no secret); PKCE is mandatory at the token endpoint.
 * Rate-limited per IP because the endpoint is open by protocol design.
 */

const RegisterSchema = z.object({
  client_name: z.string().min(1).max(200).optional(),
  redirect_uris: z.array(z.string().min(1)).min(1).max(8),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
  scope: z.string().optional(),
  client_uri: z.string().optional(),
});

function clientIp(req: NextRequest): string {
  return (
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    'unknown'
  );
}

export async function POST(request: NextRequest) {
  const rl = await checkRateLimit({ kind: 'dcr', key: clientIp(request) });
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'rate_limited', error_description: 'too many registrations' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } }
    );
  }

  let body: unknown;
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: 'invalid_client_metadata' }, { status: 400 });
  }
  const parsed = RegisterSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid_client_metadata', error_description: 'redirect_uris required' },
      { status: 400 }
    );
  }
  for (const uri of parsed.data.redirect_uris) {
    if (!isValidRedirectUri(uri)) {
      return NextResponse.json(
        { error: 'invalid_redirect_uri', error_description: 'only https (or localhost http) redirect URIs are allowed' },
        { status: 400 }
      );
    }
  }
  // Only public clients supported.
  const authMethod = parsed.data.token_endpoint_auth_method ?? 'none';
  if (authMethod !== 'none') {
    return NextResponse.json(
      { error: 'invalid_client_metadata', error_description: 'only public clients (token_endpoint_auth_method=none) are supported' },
      { status: 400 }
    );
  }

  const clientId = newId('mcpclient');
  await saveClient({
    clientId,
    clientName: parsed.data.client_name ?? 'Unnamed MCP client',
    redirectUris: parsed.data.redirect_uris,
    createdAt: Date.now(),
  });

  return NextResponse.json(
    {
      client_id: clientId,
      client_name: parsed.data.client_name ?? 'Unnamed MCP client',
      redirect_uris: parsed.data.redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_id_issued_at: Math.floor(Date.now() / 1000),
    },
    { status: 201 }
  );
}
