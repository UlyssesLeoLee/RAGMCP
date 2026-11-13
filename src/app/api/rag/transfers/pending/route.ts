import { NextRequest, NextResponse } from 'next/server';
import { requireOwner } from '@/lib/api-auth';
import { getSourceState, computeDue } from '@/lib/transfer/source-state';
import { getRedis } from '@/lib/redis';

/**
 * GET /api/rag/transfers/pending — due sources, computed at read time
 * (design §6.4). Powers the UI red dot; MCP get_pending_transfers uses the
 * same computeDue() implementation.
 */
export async function GET(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });

  const redis = getRedis();
  const ids: string[] = [];
  let cursor = 0;
  for (;;) {
    const [next, keys] = await redis.scan(cursor, { match: 'ragmcp:transfer:source:*', count: 500 });
    for (const k of keys) ids.push(k.replace('ragmcp:transfer:source:', ''));
    cursor = Number(next);
    if (!cursor) break;
  }

  const now = Date.now();
  const pending = [];
  for (const sourceId of Array.from(new Set(ids))) {
    const state = await getSourceState(sourceId);
    const due = computeDue(state, now);
    if (due) pending.push({ sourceId, ...due });
  }
  return NextResponse.json({ success: true, data: { pending } });
}
