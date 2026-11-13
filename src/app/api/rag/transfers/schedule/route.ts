import { NextRequest, NextResponse } from 'next/server';
import { requireOwner, safeIssues } from '@/lib/api-auth';
import { PutScheduleSchema } from '@/lib/transfer/schemas';
import { getSourceState, putSourceState, computeDue } from '@/lib/transfer/source-state';
import { getRedis } from '@/lib/redis';

/**
 * /api/rag/transfers/schedule — per-source schedule CRUD (design §6.3/§8).
 * Due state is computed at read time (§6.4): no cron, no stored flags.
 */

async function allSourceIds(): Promise<string[]> {
  const redis = getRedis();
  const ids: string[] = [];
  let cursor = 0;
  for (;;) {
    const [next, keys] = await redis.scan(cursor, { match: 'ragmcp:transfer:source:*', count: 500 });
    for (const k of keys) ids.push(k.replace('ragmcp:transfer:source:', ''));
    cursor = Number(next);
    if (!cursor) break;
  }
  return Array.from(new Set(ids));
}

export async function GET(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });

  const now = Date.now();
  const ids = await allSourceIds();
  const out = [];
  for (const sourceId of ids) {
    const s = await getSourceState(sourceId);
    out.push({
      sourceId: s.sourceId,
      enabled: s.enabled,
      schedule: s.schedule,
      rangeMode: s.rangeMode,
      rollingDays: s.rollingDays,
      capturePrompts: s.capturePrompts,
      watermark: s.watermark,
      lastSuccessRunAt: s.lastSuccessRunAt,
      lastCaptureAt: s.lastCaptureAt,
      captureCount: s.captureCount,
      due: computeDue(s, now),
    });
  }
  return NextResponse.json({ success: true, data: { schedules: out } });
}

export async function PUT(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });

  let body: unknown;
  try { body = await request.json(); } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = PutScheduleSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
      { status: 400 }
    );
  }
  const d = parsed.data;
  const state = await getSourceState(d.sourceId);
  state.enabled = d.enabled;
  state.schedule = d.schedule;
  state.rangeMode = d.rangeMode;
  state.rollingDays = d.rollingDays;
  state.capturePrompts = d.capturePrompts;
  state.scheduleUpdatedAt = Date.now();
  await putSourceState(state);
  return NextResponse.json({ success: true, data: { schedule: state, due: computeDue(state, Date.now()) } });
}

export async function DELETE(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });

  const sourceId = request.nextUrl.searchParams.get('sourceId');
  if (!sourceId) return NextResponse.json({ success: false, error: 'sourceId is required' }, { status: 400 });

  const state = await getSourceState(sourceId);
  state.enabled = false;
  state.schedule = null;
  state.scheduleUpdatedAt = Date.now();
  await putSourceState(state);
  return NextResponse.json({ success: true, data: { schedule: state } });
}
