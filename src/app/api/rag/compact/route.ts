import { NextRequest, NextResponse } from 'next/server';
import { requireOwner, safeIssues } from '@/lib/api-auth';
import { phaseAnalyze, phaseConsolidate, phaseApply, phasePrune, CompactError } from '@/lib/compact/engine';
import { listCompactionRuns } from '@/lib/compact/state';
import { SOURCE_ID_RE } from '@/lib/transfer/identity';
import { normalizeProvider } from '@/lib/config';
import { ProviderCallError } from '@/lib/providers/ai';
import { describeProviderError, logProviderError } from '@/lib/providers/errors';
import { z } from 'zod';

/**
 * POST /api/rag/compact — memory compaction (design v4.1 §14, G7).
 * Owner auth (Bearer or session). NEVER exposed via MCP.
 *
 * Phases (all resumable, C4):
 *   {phase:"analyze",     sourceId, maxItems?, cursor?, similarityThreshold?, timeRange?}
 *   {phase:"consolidate", reportId, maxClusters?, credentials:{provider,apiKey,model?}}
 *   {phase:"apply",       reportId, maxClusters?}
 *   {phase:"prune",       reportId, confirm:true, maxItems?}
 *
 * GET /api/rag/compact?sourceId= -> CompactionRun history.
 */

const CredentialsSchema = z.object({
  provider: z.string().min(1),
  apiKey: z.string().min(1),
  model: z.string().optional(),
});

const CompactSchema = z.discriminatedUnion('phase', [
  z.object({
    phase: z.literal('analyze'),
    sourceId: z.string().regex(SOURCE_ID_RE),
    reportId: z.string().optional(),
    maxItems: z.number().int().min(1).max(500).optional(),
    cursor: z.string().optional(),
    similarityThreshold: z.number().min(0.5).max(1).optional(),
    timeRange: z
      .object({ from: z.union([z.number().int(), z.string()]).optional(), to: z.union([z.number().int(), z.string()]).optional() })
      .optional(),
  }),
  z.object({
    phase: z.literal('consolidate'),
    reportId: z.string().min(1),
    maxClusters: z.number().int().min(1).max(50).optional(),
    maxSummaryChars: z.number().int().min(50).max(4000).optional(),
    credentials: CredentialsSchema,
  }),
  z.object({
    phase: z.literal('apply'),
    reportId: z.string().min(1),
    maxClusters: z.number().int().min(1).max(50).optional(),
  }),
  z.object({
    phase: z.literal('prune'),
    reportId: z.string().min(1),
    confirm: z.boolean().optional(),
    maxItems: z.number().int().min(1).max(500).optional(),
  }),
]);

function parseTs(v: number | string | undefined): number | null {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null;
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * consolidate serializes LLM calls (one per cluster). With thinking models a
 * single call can take tens of seconds, so raise this route from the 10s
 * default to 60s — the maximum the current Hobby plan allows (Pro permits
 * 300s; raise this if the project is ever upgraded).
 *
 * The real protection is not the number: reports are checkpointed after every
 * cluster, so a timeout resumes where it stopped instead of redoing the batch
 * (Opus review of 57c310c). Callers should keep maxClusters small (2-3) for
 * thinking models and loop, as scripts/compact-memories.mjs already does.
 */
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }

  try {
    const body = await request.json();
    const parsed = CompactSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
        { status: 400 }
      );
    }
    const via = gate.via;
    const d = parsed.data;

    if (d.phase === 'analyze') {
      const result = await phaseAnalyze({
        reportId: d.reportId,
        sourceId: d.sourceId,
        maxItems: d.maxItems,
        cursor: d.cursor,
        similarityThreshold: d.similarityThreshold,
        timeRange: d.timeRange
          ? { from: parseTs(d.timeRange.from), to: parseTs(d.timeRange.to) }
          : undefined,
      });
      return NextResponse.json({ success: true, data: result });
    }

    if (d.phase === 'consolidate') {
      // Resolve provider alias (hermes -> nous etc.); invalid provider -> 400
      // with the supported list, key never echoed (chat route pattern).
      const provider = normalizeProvider(d.credentials.provider);
      if (!provider) {
        return NextResponse.json(
          {
            success: false,
            error: `Unsupported provider: ${d.credentials.provider}`,
            details: { supported: ['openai', 'anthropic', 'google', 'minimax', 'nous (alias: hermes)'] },
          },
          { status: 400 }
        );
      }
      const result = await phaseConsolidate({
        reportId: d.reportId,
        maxClusters: d.maxClusters,
        maxSummaryChars: d.maxSummaryChars,
        credentials: { provider, apiKey: d.credentials.apiKey, model: d.credentials.model },
      });
      return NextResponse.json({ success: true, data: result });
    }

    if (d.phase === 'apply') {
      const result = await phaseApply({
        reportId: d.reportId,
        maxClusters: d.maxClusters,
        via,
      });
      return NextResponse.json({ success: true, data: result });
    }

    // prune
    const result = await phasePrune({
      reportId: d.reportId,
      confirm: d.confirm === true,
      maxItems: d.maxItems,
      via,
    });
    return NextResponse.json({ success: true, data: result });
  } catch (error) {
    if (error instanceof CompactError) {
      // 400 prune-confirm errors carry a JSON detail payload.
      if (error.status === 400 && error.message.startsWith('{')) {
        return NextResponse.json(JSON.parse(error.message), { status: 400 });
      }
      return NextResponse.json({ success: false, error: error.message }, { status: error.status });
    }
    if (error instanceof ProviderCallError) {
      const info = describeProviderError(error.cause, error.provider);
      logProviderError(error.cause, error.provider, 'chat');
      return NextResponse.json({ success: false, error: info.message, hint: info.hint }, { status: info.status });
    }
    console.error('Compact error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }
  try {
    const sourceId = request.nextUrl.searchParams.get('sourceId') ?? '';
    if (!SOURCE_ID_RE.test(sourceId)) {
      return NextResponse.json({ success: false, error: 'sourceId query param required' }, { status: 400 });
    }
    const runs = await listCompactionRuns(sourceId);
    return NextResponse.json({ success: true, data: { sourceId, runs } });
  } catch (error) {
    console.error('Compact runs error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
