/**
 * Shared issuer/origin helper for the self-built OAuth AS (design §4.2②).
 * On Vercel the request URL reflects the public origin; NEXTAUTH_URL overrides
 * when explicitly configured (same source of truth as NextAuth).
 */
export function getIssuer(request?: Request): string {
  const configured = process.env.NEXTAUTH_URL;
  if (configured) return configured.replace(/\/+$/, '');
  if (request) {
    const fwdHost = request.headers.get('x-forwarded-host');
    const fwdProto = request.headers.get('x-forwarded-proto');
    if (fwdHost) return `${fwdProto ?? 'https'}://${fwdHost}`;
    return new URL(request.url).origin;
  }
  return '';
}

/** Default scope granted to owner-approved OAuth clients. */
export const DEFAULT_SCOPE = 'rag:full';
