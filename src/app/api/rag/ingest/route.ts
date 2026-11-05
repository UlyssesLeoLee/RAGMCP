import { NextRequest, NextResponse } from 'next/server';
import { getDefaultRAGService, RAGService } from '@/lib/rag/service';
import { z } from 'zod';

const IngestSchema = z.object({
  content: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
  sourceType: z.enum(['text', 'markdown', 'json', 'conversation']).optional(),
  documentId: z.string().optional(),
  config: z.object({
    vectorProvider: z.enum(['upstash', 'pinecone']).optional(),
    aiProvider: z.enum(['openai', 'anthropic', 'google']).optional(),
    embeddingProvider: z.enum(['openai', 'anthropic', 'google']).optional(),
    topK: z.number().optional(),
    temperature: z.number().optional(),
    maxTokens: z.number().optional(),
  }).optional(),
});

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const parsed = IngestSchema.safeParse(body);
    
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: parsed.error.issues },
        { status: 400 }
      );
    }

    const ragService = getDefaultRAGService(parsed.data.config);
    const result = await ragService.ingest({
      content: parsed.data.content,
      metadata: parsed.data.metadata,
      sourceType: parsed.data.sourceType,
      documentId: parsed.data.documentId,
    });
    
    return NextResponse.json({ success: true, data: result });
  } catch (error) {
    console.error('Ingest error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}