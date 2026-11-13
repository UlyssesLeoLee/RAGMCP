import { NextRequest, NextResponse } from 'next/server';
import {
  takeAuthCode,
  getClientEpoch,
  putAccessToken,
  putRefreshToken,
  getRefreshToken,
  markRefreshUsed,
  revokeClientTokens,
  randomToken,
  touchClient,
} from '@/lib/oauth/store';
import { verifyPkce } from '@/lib/oauth/pkce';

/**
 * OAuth 2.1 token endpoint (design §4.2②).
 *
 * grant_type=authorization_code: one-time code + PKCE S256 + exact
 * redirect_uri match. Public client — no client secret.
 *
 * grant_type=refresh_token: rotating refresh tokens. Replaying an already
 * rotated token is treated as theft and revokes ALL tokens of that client
 * (epoch bump), per the review requirement.
 */

const ACCESS_TTL_MS = 60 * 60 * 1000; // 1h

function oauthError(error: string, description: string, status = 400) {
  return NextResponse.json(
    { error, error_description: description },
    { status, headers: { 'Cache-Control': 'no-store' } }
  );
}

async function issueTokens(sub: string, clientId: string, scope: string) {
  const now = Date.now();
  const epoch = await getClientEpoch(clientId);
  const accessToken = randomToken();
  const refreshToken = randomToken();
  await putAccessToken(accessToken, {
    sub, clientId, scope, epoch, createdAt: now, expiresAt: now + ACCESS_TTL_MS,
  });
  await putRefreshToken(refreshToken, { sub, clientId, scope, epoch, createdAt: now });
  await touchClient(clientId);
  return { accessToken, refreshToken };
}

export async function POST(request: NextRequest) {
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await request.text());
  } catch {
    return oauthError('invalid_request', 'form-encoded body required');
  }

  const grantType = form.get('grant_type');

  if (grantType === 'authorization_code') {
    const code = form.get('code') ?? '';
    const redirectUri = form.get('redirect_uri') ?? '';
    const clientId = form.get('client_id') ?? '';
    const verifier = form.get('code_verifier') ?? '';

    if (!code || !redirectUri || !clientId) {
      return oauthError('invalid_request', 'code, client_id and redirect_uri are required');
    }
    const rec = await takeAuthCode(code);
    if (!rec) return oauthError('invalid_grant', 'authorization code is invalid, expired, or already used');
    if (rec.clientId !== clientId) return oauthError('invalid_grant', 'client_id mismatch');
    if (rec.redirectUri !== redirectUri) return oauthError('invalid_grant', 'redirect_uri mismatch');
    if (!verifyPkce(verifier, rec.codeChallenge, rec.codeChallengeMethod)) {
      return oauthError('invalid_grant', 'PKCE verification failed');
    }
    const { accessToken, refreshToken } = await issueTokens(rec.sub, rec.clientId, rec.scope);
    return NextResponse.json(
      {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: Math.floor(ACCESS_TTL_MS / 1000),
        refresh_token: refreshToken,
        scope: rec.scope,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (grantType === 'refresh_token') {
    const refreshToken = form.get('refresh_token') ?? '';
    const clientId = form.get('client_id') ?? '';
    if (!refreshToken) return oauthError('invalid_request', 'refresh_token is required');

    const rec = await getRefreshToken(refreshToken);
    if (!rec) return oauthError('invalid_grant', 'unknown refresh token');
    if (clientId && rec.clientId !== clientId) return oauthError('invalid_grant', 'client_id mismatch');

    const epoch = await getClientEpoch(rec.clientId);
    if (rec.epoch !== epoch) return oauthError('invalid_grant', 'refresh token revoked');

    // Replay of an already-rotated token => assume theft, revoke everything.
    if (rec.replacedBy) {
      await revokeClientTokens(rec.clientId);
      return oauthError('invalid_grant', 'refresh token reuse detected; all client tokens revoked');
    }

    const tokens = await issueTokens(rec.sub, rec.clientId, rec.scope);
    await markRefreshUsed(refreshToken, tokens.refreshToken);
    return NextResponse.json(
      {
        access_token: tokens.accessToken,
        token_type: 'Bearer',
        expires_in: Math.floor(ACCESS_TTL_MS / 1000),
        refresh_token: tokens.refreshToken,
        scope: rec.scope,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }

  return oauthError('unsupported_grant_type', 'supported: authorization_code, refresh_token');
}
