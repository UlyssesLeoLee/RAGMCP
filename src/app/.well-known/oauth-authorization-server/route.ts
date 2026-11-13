import { metadataCorsOptionsRequestHandler } from 'mcp-handler';
import { getIssuer, DEFAULT_SCOPE } from '@/lib/oauth/issuer';

/**
 * RFC 8414 OAuth 2.0 Authorization Server Metadata (self-built AS, design §4.2②).
 * mcp-handler does NOT generate this — it only serves the protected-resource
 * document — so the whole AS surface is ours.
 */
export function GET(request: Request): Response {
  const issuer = getIssuer(request);
  const metadata = {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    scopes_supported: [DEFAULT_SCOPE],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'], // public clients + PKCE
    code_challenge_methods_supported: ['S256'],
    // 2026-07-28 MCP spec: advertise CIMD so modern clients skip DCR.
    client_id_metadata_document_supported: true,
    service_documentation: `${issuer}/api/rag/providers`,
  };
  return new Response(JSON.stringify(metadata), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

export const OPTIONS = metadataCorsOptionsRequestHandler();
