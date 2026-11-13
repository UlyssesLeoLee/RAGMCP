import { NextRequest, NextResponse } from 'next/server';
import { requireOwner } from '@/lib/api-auth';
import { readArchive, CompactError } from '@/lib/compact/engine';

/**
 * GET /api/rag/compact/archive?reportId= — download the prune archive bundle
 * (JSONL, all pages concatenated). Owner-only REST; kept for 30 days after
 * prune (C5). Re-importing the bundle with restore:true rolls a prune back
 * (deterministic ids make the import idempotent; restore bypasses tombstones).
 */
export async function GET(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }
  const reportId = request.nextUrl.searchParams.get('reportId') ?? '';
  if (!reportId || reportId.length > 64) {
    return NextResponse.json({ success: false, error: 'reportId query param required' }, { status: 400 });
  }
  try {
    const docs = await readArchive(reportId);
    if (docs.length === 0) {
      return NextResponse.json({ success: false, error: 'no archive found for this report' }, { status: 404 });
    }
    const jsonl = docs.map(d => JSON.stringify(d)).join('\n') + '\n';
    return new NextResponse(jsonl, {
      status: 200,
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': `attachment; filename="compact-archive-${reportId}.jsonl"`,
      },
    });
  } catch (error) {
    if (error instanceof CompactError) {
      return NextResponse.json({ success: false, error: error.message }, { status: error.status });
    }
    console.error('Archive download error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
