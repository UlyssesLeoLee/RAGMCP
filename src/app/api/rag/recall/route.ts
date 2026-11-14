import { NextRequest, NextResponse } from 'next/server';
import { requireOwner, safeIssues } from '@/lib/api-auth';
import { recallMemories } from '@/lib/rag/recall';
import { SOURCE_ID_RE } from '@/lib/transfer/identity';
import { normalizeTs } from '@/lib/transfer/types';
import { z } from 'zod';

/**
 * POST /api/rag/recall — agent memory recall (design v4.1 §15, G8).
 * Owner auth only; no AI key required (Upstash built-in embeddings).
 */

const RecallSchema = z.object({
  task: z.string().min(1).max(4000),
  facets: z.array(z.string().min(1).max(500)).max(5).optional(),
  tokenBudget: z.number().int().min(1).max(8000).optional(),
  topK: z.number().int().min(1).max(30).optional(),
  minScore: z.number().min(0).max(1).optional(),
  source: z.string().regex(SOURCE_ID_RE, 'source must match ^[a-z][a-z0-9-]{0,63}$').optional(),
  timeRange: z
    .object({
      from: z.union([z.number().int(), z.string()]).optional(),
      to: z.union([z.number().int(), z.string()]).optional(),
    })
    .optional(),
  preferSummaries: z.boolean().optional(),
  /**
   * Opt-in Jev pre-retrieval classification (design v5 §17 J1). The API key
   * is caller-supplied, used for this request only, never stored or echoed
   * (safeIssues strips submitted values on validation errors).
   */
  jev: z
    .object({
      apiKey: z.string().min(8),
      model: z.string().min(1).max(100).optional(),
      extraSources: z.array(z.string().regex(SOURCE_ID_RE)).max(20).optional(),
    })
    .optional(),
});

export async function POST(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }

  try {
    const body = await request.json();
    const parsed = RecallSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
        { status: 400 }
      );
    }
    const d = parsed.data;
    const from = d.timeRange?.from != null ? normalizeTs(d.timeRange.from) : null;
    const to = d.timeRange?.to != null ? normalizeTs(d.timeRange.to) : null;
    if (d.timeRange && (from == null || to == null) && d.timeRange.from != null && d.timeRange.to != null) {
      return NextResponse.json(
        { success: false, error: 'Invalid timeRange: from/to must be epoch ms or ISO-8601 strings' },
        { status: 400 }
      );
    }

    const result = await recallMemories({
      task: d.task,
      facets: d.facets,
      tokenBudget: d.tokenBudget,
      topK: d.topK,
      minScore: d.minScore,
      source: d.source,
      timeRange: { from, to },
      preferSummaries: d.preferSummaries,
      jev: d.jev,
    });

    return NextResponse.json({ success: true, data: result });
  } catch (error) {
    console.error('Recall error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
