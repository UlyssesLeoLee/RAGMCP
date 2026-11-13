import { NextRequest, NextResponse } from 'next/server';
import { requireOwner, safeIssues } from '@/lib/api-auth';
import { TransferRequestSchema } from '@/lib/transfer/schemas';
import { executeTransfer, TransferError } from '@/lib/transfer/executor';
import { checkRateLimit } from '@/lib/transfer/rate-limit';
import { listRuns } from '@/lib/transfer/source-state';
import { getScopedToken } from '@/lib/oauth/scoped-tokens';

/**
 * POST /api/rag/transfers — unified write entry (design §8).
 *
 * Auth: owner (bearer/session) for normal transfers, or a scoped capture
 * token (`rc_…`) which may ONLY submit channel=prompt-capture for its own
 * source (M7.3).
 *
 * GET returns the Run history for a source.
 */

function bearerOf(req: NextRequest): string | null {
  const h = req.headers.get('authorization');
  if (!h || !h.toLowerCase().startsWith('bearer ')) return null;
  return h.slice(7).trim();
}

export async function POST(request: NextRequest) {
  const bearer = bearerOf(request);

  // Scoped capture token path (hooks on user machines).
  if (bearer && bearer.startsWith('rc_')) {
    const scoped = await getScopedToken(bearer);
    if (!scoped) {
      return NextResponse.json({ success: false, error: 'Invalid capture token' }, { status: 401 });
    }
    const allowedSource = scoped.scope.startsWith('capture:') ? scoped.scope.slice('capture:'.length) : null;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
    }
    const parsed = TransferRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
        { status: 400 }
      );
    }
    if (!allowedSource || parsed.data.source !== allowedSource) {
      return NextResponse.json(
        { success: false, error: 'Capture token is not allowed for this source' },
        { status: 403 }
      );
    }
    // Force the capture channel regardless of what the client asked for.
    const rl = await checkRateLimit({ kind: 'capture', key: allowedSource });
    if (!rl.ok) {
      return NextResponse.json(
        { success: false, error: 'Rate limit exceeded' },
        { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } }
      );
    }
    try {
      const result = await executeTransfer({
        request: { ...parsed.data, onOverlap: 'skip', restore: false },
        channel: 'prompt-capture',
        via: 'capture-token',
        trigger: 'capture',
      });
      const status = result.status === 'ignored' ? 202 : 200;
      return NextResponse.json({ success: true, data: result }, { status });
    } catch (err) {
      if (err instanceof TransferError) {
        return NextResponse.json({ success: false, error: err.message }, { status: err.status });
      }
      console.error('capture transfer error:', err instanceof Error ? err.name : 'unknown');
      return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
    }
  }

  // Owner path.
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = TransferRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
      { status: 400 }
    );
  }

  // Bulk file-import batches get their own bucket (B5/M6); single manual
  // transfers use the manual bucket.
  const isBulk = parsed.data.items.length > 50;
  const rl = await checkRateLimit(
    isBulk ? { kind: 'import', key: parsed.data.source } : { kind: 'manual', key: parsed.data.source }
  );
  if (!rl.ok) {
    return NextResponse.json(
      { success: false, error: 'Rate limit exceeded' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } }
    );
  }

  try {
    const result = await executeTransfer({
      request: parsed.data,
      channel: gate.via === 'session' ? 'ui' : 'rest',
      via: gate.via === 'session' ? 'session' : 'bearer',
      trigger: isBulk ? 'import' : 'manual',
    });
    return NextResponse.json({ success: true, data: result });
  } catch (err) {
    if (err instanceof TransferError) {
      return NextResponse.json({ success: false, error: err.message }, { status: err.status });
    }
    console.error('transfer error:', err instanceof Error ? err.name : 'unknown');
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }
  const sourceId = request.nextUrl.searchParams.get('sourceId');
  if (!sourceId) {
    return NextResponse.json({ success: false, error: 'sourceId is required' }, { status: 400 });
  }
  const capture = request.nextUrl.searchParams.get('capture') === '1';
  const limit = Math.min(50, Math.max(1, parseInt(request.nextUrl.searchParams.get('limit') ?? '20', 10) || 20));
  const runs = await listRuns(sourceId, { capture, limit });
  return NextResponse.json({ success: true, data: { runs } });
}
