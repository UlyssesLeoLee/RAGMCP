import { NextRequest, NextResponse } from 'next/server';
import { getDefaultRAGService } from '@/lib/rag/service';
import { auth } from '@/lib/auth';
import { z } from 'zod';

const SearchSchema = z.object({
  query: z.string().min(1),
  topK: z.number().optional(),
  filter: z.record(z.string(), z.unknown()).optional(),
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
    const session = await auth();
    const userId = session?.user?.id || session?.user?.email || 'anonymous';

    const body = await request.json();
    const parsed = SearchSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: parsed.error.issues },
        { status: 400 }
      );
    }

    const config = { ...parsed.data.config, userId };
    const ragService = getDefaultRAGService(config);
    const results = await ragService.search({
      query: parsed.data.query,
      topK: parsed.data.topK,
      filter: parsed.data.filter,
    });

    return NextResponse.json({ success: true, data: results });
  } catch (error) {
    console.error('Search error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}