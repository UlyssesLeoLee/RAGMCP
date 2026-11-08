import { NextRequest, NextResponse } from 'next/server';
import { RAGService } from '@/lib/rag/service';
import { requireOwner, safeIssues } from '@/lib/api-auth';
import { z } from 'zod';

const SearchSchema = z.object({
  query: z.string().min(1),
  topK: z.number().optional(),
  filter: z.record(z.string(), z.unknown()).optional(),
  config: z.object({
    topK: z.number().optional(),
  }).optional(),
});

export async function POST(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }

  try {
    const body = await request.json();
    const parsed = SearchSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
        { status: 400 }
      );
    }

    const ragService = new RAGService({
      topK: parsed.data.config?.topK ?? parsed.data.topK,
    });
    const results = await ragService.search({
      query: parsed.data.query,
      topK: parsed.data.topK,
      filter: parsed.data.filter,
    });

    return NextResponse.json({ success: true, data: results });
  } catch (error) {
    console.error('Search error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
