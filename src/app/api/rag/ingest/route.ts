import { NextRequest, NextResponse } from 'next/server';
import { RAGService } from '@/lib/rag/service';
import { requireOwner, safeIssues } from '@/lib/api-auth';
import { z } from 'zod';

const IngestSchema = z.object({
  content: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
  sourceType: z.enum(['text', 'markdown', 'json', 'conversation']).optional(),
  documentId: z.string().optional(),
});

export async function POST(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }

  try {
    const body = await request.json();
    const parsed = IngestSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
        { status: 400 }
      );
    }

    // Embeddings are produced by Upstash's built-in model — no AI key needed.
    const ragService = new RAGService();
    const result = await ragService.ingest({
      content: parsed.data.content,
      metadata: parsed.data.metadata,
      sourceType: parsed.data.sourceType,
      documentId: parsed.data.documentId,
    });

    return NextResponse.json({ success: true, data: result });
  } catch (error) {
    console.error('Ingest error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
