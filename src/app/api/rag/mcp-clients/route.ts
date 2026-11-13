import { NextRequest, NextResponse } from 'next/server';
import { requireOwner, safeIssues } from '@/lib/api-auth';
import { getRedis } from '@/lib/redis';
import { deleteClient, revokeClientTokens } from '@/lib/oauth/store';
import { issueScopedToken, revokeScopedToken, listScopedTokens } from '@/lib/oauth/scoped-tokens';
import { z } from 'zod';
import { SOURCE_ID_RE } from '@/lib/transfer/identity';

/**
 * /api/rag/mcp-clients — owner-only "接入管理" backend (design §4.5).
 *
 * GET    list OAuth clients + scoped capture tokens
 * POST   { action: "issue-capture-token", sourceId, label } -> raw token once
 *        { action: "revoke-client", clientId }              -> epoch bump + delete
 *        { action: "revoke-capture-token", tokenId }
 */

async function scanClients() {
  const redis = getRedis();
  const out: Array<Record<string, unknown>> = [];
  let cursor = 0;
  for (;;) {
    const [next, keys] = await redis.scan(cursor, { match: 'ragmcp:mcp:client:*', count: 500 });
    for (const k of keys) {
      const raw = await redis.get<string>(k);
      if (!raw) continue;
      const c = typeof raw === 'string' ? JSON.parse(raw) : raw;
      out.push({
        clientId: c.clientId,
        clientName: c.clientName,
        redirectUris: c.redirectUris,
        cimd: !!c.cimd,
        createdAt: c.createdAt,
        lastUsedAt: c.lastUsedAt ?? null,
      });
    }
    cursor = Number(next);
    if (!cursor) break;
  }
  return out;
}

const PostSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('issue-capture-token'),
    sourceId: z.string().regex(SOURCE_ID_RE),
    label: z.string().min(1).max(100),
  }),
  z.object({ action: z.literal('revoke-client'), clientId: z.string().min(1).max(300) }),
  z.object({ action: z.literal('revoke-capture-token'), tokenId: z.string().min(1).max(100) }),
]);

export async function GET(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  const [clients, captureTokens] = await Promise.all([scanClients(), listScopedTokens()]);
  return NextResponse.json({ success: true, data: { clients, captureTokens } });
}

export async function POST(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });

  let body: unknown;
  try { body = await request.json(); } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = PostSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
      { status: 400 }
    );
  }
  const d = parsed.data;

  if (d.action === 'issue-capture-token') {
    const issued = await issueScopedToken(d.sourceId, d.label);
    // raw token is returned exactly once; only its hash is stored.
    return NextResponse.json({
      success: true,
      data: { tokenId: issued.record.tokenId, scope: issued.record.scope, token: issued.raw },
    });
  }
  if (d.action === 'revoke-client') {
    await revokeClientTokens(d.clientId);
    await deleteClient(d.clientId);
    return NextResponse.json({ success: true });
  }
  // revoke-capture-token
  const ok = await revokeScopedToken({ tokenId: d.tokenId });
  return NextResponse.json({ success: ok, ...(ok ? {} : { error: 'token not found' }) }, { status: ok ? 200 : 404 });
}
