import { NextRequest, NextResponse } from 'next/server';
import { requireOwner } from '@/lib/api-auth';
import { getSourceState, putSourceState } from '@/lib/transfer/source-state';
import { getScopedToken } from '@/lib/oauth/scoped-tokens';
import { SOURCE_ID_RE } from '@/lib/transfer/identity';

/**
 * /api/rag/transfers/capture (design §5.5).
 *
 * GET  — switch state. Owner session/bearer sees any source; a scoped capture
 *        token may read ONLY its own source (hooks cache this for 5 minutes so
 *        prompts do not leave the machine while capture is off, M7.4).
 * PATCH — owner-only toggle.
 */

function bearerOf(req: NextRequest): string | null {
  const h = req.headers.get('authorization');
  if (!h || !h.toLowerCase().startsWith('bearer ')) return null;
  return h.slice(7).trim();
}

export async function GET(request: NextRequest) {
  const sourceId = request.nextUrl.searchParams.get('sourceId');
  if (!sourceId || !SOURCE_ID_RE.test(sourceId)) {
    return NextResponse.json({ success: false, error: 'valid sourceId is required' }, { status: 400 });
  }

  const bearer = bearerOf(request);
  if (bearer && bearer.startsWith('rc_')) {
    const scoped = await getScopedToken(bearer);
    const allowed = scoped?.scope === `capture:${sourceId}`;
    if (!allowed) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }
    const state = await getSourceState(sourceId);
    return NextResponse.json({
      success: true,
      data: { sourceId, capturePrompts: state.capturePrompts },
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const gate = await requireOwner(request);
  if (!gate.ok) return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  const state = await getSourceState(sourceId);
  return NextResponse.json({
    success: true,
    data: {
      sourceId,
      capturePrompts: state.capturePrompts,
      captureCount: state.captureCount,
      lastCaptureAt: state.lastCaptureAt,
      lastCaptureIgnoredAt: state.lastCaptureIgnoredAt,
    },
  });
}

export async function PATCH(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });

  let body: { sourceId?: unknown; capturePrompts?: unknown };
  try { body = await request.json(); } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const { sourceId, capturePrompts } = body;
  if (typeof sourceId !== 'string' || !SOURCE_ID_RE.test(sourceId)) {
    return NextResponse.json({ success: false, error: 'valid sourceId is required' }, { status: 400 });
  }
  if (typeof capturePrompts !== 'boolean') {
    return NextResponse.json({ success: false, error: 'capturePrompts must be boolean' }, { status: 400 });
  }
  const state = await getSourceState(sourceId);
  state.capturePrompts = capturePrompts;
  if (!state.scheduleUpdatedAt) state.scheduleUpdatedAt = Date.now();
  await putSourceState(state);
  return NextResponse.json({ success: true, data: { sourceId, capturePrompts } });
}
