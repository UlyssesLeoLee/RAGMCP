import { NextRequest, NextResponse } from 'next/server';
import { getDefaultRAGService } from '@/lib/rag/service';
import { auth } from '@/lib/auth';
import { z } from 'zod';

const ChatSchema = z.object({
  query: z.string().min(1),
  conversationHistory: z.array(
    z.object({
      role: z.enum(['system', 'user', 'assistant']),
      content: z.string(),
    })
  ).optional(),
  topK: z.number().optional(),
  filter: z.record(z.string(), z.unknown()).optional(),
  systemPrompt: z.string().optional(),
  stream: z.boolean().optional(),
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
    const parsed = ChatSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: parsed.error.issues },
        { status: 400 }
      );
    }

    const config = { ...parsed.data.config, userId };
    const ragService = getDefaultRAGService(config);

    if (parsed.data.stream) {
      // Return streaming response
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          try {
            for await (const chunk of ragService.chatStream({
              query: parsed.data.query,
              conversationHistory: parsed.data.conversationHistory,
              topK: parsed.data.topK,
              filter: parsed.data.filter,
              systemPrompt: parsed.data.systemPrompt,
            })) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ content: chunk })}\n\n`));
            }
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          } catch (error) {
            console.error('Chat stream error:', error);
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: 'Internal server error' })}\n\n`));
            controller.close();
          }
        },
      });

      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        },
      });
    } else {
      // Return regular response
      const response = await ragService.chat({
        query: parsed.data.query,
        conversationHistory: parsed.data.conversationHistory,
        topK: parsed.data.topK,
        filter: parsed.data.filter,
        systemPrompt: parsed.data.systemPrompt,
      });

      return NextResponse.json({ success: true, data: { content: response } });
    }
  } catch (error) {
    console.error('Chat error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}