import { NextRequest, NextResponse } from 'next/server';
import { auth, OWNER_EMAIL } from '@/lib/auth';
import { getClient, putAuthCode, randomToken, OAuthClient } from '@/lib/oauth/store';
import { redirectUriAllowed } from '@/lib/oauth/pkce';
import { getRedis } from '@/lib/redis';
import { DEFAULT_SCOPE, getIssuer } from '@/lib/oauth/issuer';

/**
 * OAuth 2.1 authorization endpoint (design §4.2②, R2 security requirements).
 *
 * Hard rules enforced here:
 *  - state is REQUIRED (CSRF); missing state -> 400, no redirect;
 *  - PKCE S256 challenge is REQUIRED;
 *  - redirect_uri must EXACTLY match a registered value (or the CIMD
 *    document's) — mismatch -> 400 without redirecting (prevents open
 *    redirect / code exfiltration);
 *  - the session must be the owner (OWNER_EMAIL env) — other Google accounts
 *    are rejected on the consent page;
 *  - an explicit consent screen is rendered EVERY time; a code is only issued
 *    after the owner clicks "Approve" (no auto-approval, ever).
 */

interface AuthzParams {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope: string;
}

function parseAuthzParams(url: URL): { params?: AuthzParams; error?: { code: string; description: string } } {
  const clientId = url.searchParams.get('client_id') ?? '';
  const redirectUri = url.searchParams.get('redirect_uri') ?? '';
  const state = url.searchParams.get('state') ?? '';
  const codeChallenge = url.searchParams.get('code_challenge') ?? '';
  const method = url.searchParams.get('code_challenge_method') ?? '';
  const scope = url.searchParams.get('scope') || DEFAULT_SCOPE;
  const responseType = url.searchParams.get('response_type') ?? 'code';

  if (!clientId) return { error: { code: 'invalid_request', description: 'client_id is required' } };
  if (responseType !== 'code') return { error: { code: 'unsupported_response_type', description: 'only code is supported' } };
  if (!state) return { error: { code: 'invalid_request', description: 'state is required (CSRF protection)' } };
  if (!redirectUri) return { error: { code: 'invalid_request', description: 'redirect_uri is required' } };
  if (method !== 'S256' || codeChallenge.length < 43) {
    return { error: { code: 'invalid_request', description: 'PKCE S256 code_challenge is required' } };
  }
  return { params: { clientId, redirectUri, state, codeChallenge, scope } };
}

/** Resolve client: DCR-registered id or CIMD https URL (cached 1h). */
async function resolveClient(clientId: string): Promise<OAuthClient | null> {
  if (clientId.startsWith('https://') || clientId.startsWith('http://localhost')) {
    return resolveCimdClient(clientId);
  }
  return getClient(clientId);
}

async function resolveCimdClient(url: string): Promise<OAuthClient | null> {
  const { createHash } = await import('crypto');
  const redis = getRedis();
  const cacheKey = `ragmcp:mcp:cimd:${createHash('sha256').update(url).digest('hex')}`;
  const cached = await redis.get<string>(cacheKey);
  if (cached) {
    const c = typeof cached === 'string' ? JSON.parse(cached) : cached;
    return c as OAuthClient;
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    clearTimeout(timer);
    if (!res.ok) return null;
    const raw = await res.text();
    if (raw.length > 10 * 1024) return null; // hard size cap
    const doc = JSON.parse(raw);
    const redirectUris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.filter((u: unknown) => typeof u === 'string') : [];
    if (redirectUris.length === 0) return null;
    const client: OAuthClient = {
      clientId: url,
      clientName: typeof doc.client_name === 'string' ? doc.client_name : url,
      redirectUris,
      createdAt: Date.now(),
      cimd: true,
    };
    await redis.set(cacheKey, JSON.stringify(client), { ex: 3600 });
    return client;
  } catch {
    return null;
  }
}

function htmlPage(title: string, bodyHtml: string): Response {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;background:#f8fafc;display:flex;justify-content:center;padding:3rem 1rem}
.card{background:#fff;border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.08);max-width:30rem;width:100%;padding:2rem}
h1{font-size:1.25rem;margin:0 0 1rem}dl{margin:0 0 1.25rem}dt{font-weight:600;font-size:.8rem;color:#475569;margin-top:.75rem}
dd{margin:.15rem 0 0;font-size:.95rem;word-break:break-all;color:#0f172a}
button{border:0;border-radius:8px;padding:.65rem 1.25rem;font-size:.95rem;cursor:pointer;margin-right:.5rem}
.approve{background:#2563eb;color:#fff}.deny{background:#e2e8f0;color:#0f172a}
.note{font-size:.8rem;color:#64748b;margin-top:1rem}</style></head><body><div class="card">${bodyHtml}</div></body></html>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
  );
}

function consentForm(p: AuthzParams, client: OAuthClient, issuer: string): Response {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  let redirectHost = p.redirectUri;
  try { redirectHost = new URL(p.redirectUri).host; } catch { /* show raw */ }
  return htmlPage(
    'Authorize RAGMCP access',
    `<h1>Authorize MCP access</h1>
<dl>
<dt>Client</dt><dd>${esc(client.clientName)}</dd>
<dt>Redirect URI (host)</dt><dd>${esc(redirectHost)}</dd>
<dt>Scopes</dt><dd>${esc(p.scope)}</dd>
<dt>Signed in as</dt><dd>${esc(OWNER_EMAIL)} (owner)</dd>
</dl>
<form method="POST" action="${esc(issuer)}/oauth/authorize">
<input type="hidden" name="client_id" value="${esc(p.clientId)}">
<input type="hidden" name="redirect_uri" value="${esc(p.redirectUri)}">
<input type="hidden" name="state" value="${esc(p.state)}">
<input type="hidden" name="code_challenge" value="${esc(p.codeChallenge)}">
<input type="hidden" name="scope" value="${esc(p.scope)}">
<input type="hidden" name="decision" value="approve">
<button class="approve" type="submit">Approve</button>
</form>
<form method="POST" action="${esc(issuer)}/oauth/authorize">
<input type="hidden" name="client_id" value="${esc(p.clientId)}">
<input type="hidden" name="redirect_uri" value="${esc(p.redirectUri)}">
<input type="hidden" name="state" value="${esc(p.state)}">
<input type="hidden" name="decision" value="deny">
<button class="deny" type="submit">Deny</button>
</form>
<p class="note">Access is owner-only. Nothing is shared until you click Approve. You can revoke this client anytime in the RAGMCP "接入管理" panel.</p>`
  );
}

function errorRedirect(p: AuthzParams, code: string, description: string): NextResponse | null {
  // Only safe to redirect when the client+redirect were already validated.
  const url = new URL(p.redirectUri);
  url.searchParams.set('error', code);
  url.searchParams.set('error_description', description);
  url.searchParams.set('state', p.state);
  return NextResponse.redirect(url.toString(), 302);
}

function bareError(code: string, description: string): Response {
  return NextResponse.json({ error: code, error_description: description }, { status: 400 });
}

export async function GET(request: NextRequest): Promise<Response> {
  const url = new URL(request.url);
  const issuer = getIssuer(request);
  const { params, error } = parseAuthzParams(url);
  if (error || !params) return bareError(error!.code, error!.description);

  const client = await resolveClient(params.clientId);
  if (!client) return bareError('invalid_client', 'unknown client_id (register via /oauth/register or CIMD)');
  if (!redirectUriAllowed(params.redirectUri, client.redirectUris)) {
    // redirect_uri mismatch: NEVER redirect (could be attacker-controlled).
    return bareError('invalid_request', 'redirect_uri does not exactly match a registered value');
  }

  // Owner session required. If not logged in, go through NextAuth sign-in and
  // come back here (all params preserved in callbackUrl).
  const session = await auth().catch(() => null);
  if (!session?.user?.email) {
    const callback = url.toString();
    return NextResponse.redirect(`${issuer}/api/auth/signin?callbackUrl=${encodeURIComponent(callback)}`, 302);
  }
  if (session.user.email !== OWNER_EMAIL) {
    return htmlPage(
      'Access denied',
      `<h1>Access denied</h1><p>This service is single-user. Only the owner account (${OWNER_EMAIL.replace(/</g, '&lt;')}) can authorize MCP clients. You are signed in as <b>${session.user.email?.replace(/</g, '&lt;') ?? 'unknown'}</b>.</p><p><a href="/api/auth/signout">Sign out</a> and retry with the owner account.</p>`
    );
  }

  // Explicit consent EVERY time (R2): render the form; code issued only on POST approve.
  return consentForm(params, client, issuer);
}

export async function POST(request: NextRequest): Promise<Response> {
  const url = new URL(request.url);
  const issuer = getIssuer(request);
  const form = await request.formData();
  const params: AuthzParams = {
    clientId: String(form.get('client_id') ?? ''),
    redirectUri: String(form.get('redirect_uri') ?? ''),
    state: String(form.get('state') ?? ''),
    codeChallenge: String(form.get('code_challenge') ?? ''),
    scope: String(form.get('scope') ?? DEFAULT_SCOPE),
  };
  const decision = String(form.get('decision') ?? 'deny');

  const parsed = parseAuthzParams(
    new URL(`${url.origin}/oauth/authorize?client_id=${encodeURIComponent(params.clientId)}&redirect_uri=${encodeURIComponent(params.redirectUri)}&state=${encodeURIComponent(params.state)}&code_challenge=${encodeURIComponent(params.codeChallenge)}&code_challenge_method=S256&scope=${encodeURIComponent(params.scope)}&response_type=code`)
  );
  if (parsed.error || !parsed.params) return bareError(parsed.error?.code ?? 'invalid_request', parsed.error?.description ?? 'invalid request');

  const client = await resolveClient(params.clientId);
  if (!client) return bareError('invalid_client', 'unknown client');
  if (!redirectUriAllowed(params.redirectUri, client.redirectUris)) {
    return bareError('invalid_request', 'redirect_uri mismatch');
  }

  const session = await auth().catch(() => null);
  if (session?.user?.email !== OWNER_EMAIL) {
    // Session vanished or wrong account between consent render and submit.
    return NextResponse.redirect(`${issuer}/api/auth/signin?callbackUrl=${encodeURIComponent(url.toString())}`, 302);
  }

  if (decision !== 'approve') {
    const redir = errorRedirect(params, 'access_denied', 'owner denied the request');
    return redir ?? bareError('access_denied', 'owner denied the request');
  }

  const code = randomToken();
  await putAuthCode(code, {
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: 'S256',
    scope: params.scope,
    sub: OWNER_EMAIL,
    createdAt: Date.now(),
  });

  const redir = new URL(params.redirectUri);
  redir.searchParams.set('code', code);
  redir.searchParams.set('state', params.state);
  return NextResponse.redirect(redir.toString(), 302);
}
