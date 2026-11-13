import { NextRequest, NextResponse } from 'next/server';
import { RAGService } from '@/lib/rag/service';
import { requireOwner, safeIssues } from '@/lib/api-auth';
import { normalizeProvider } from '@/lib/config';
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
  /**
   * Caller-supplied AI credentials. The server holds no AI keys: every chat
   * request must bring its own. Values are used in-memory for this request
   * only and are never logged or echoed back.
   *
   * `provider` accepts the canonical names plus aliases (`hermes` and
   * `nous-portal` both map to the Nous Portal gateway). `model` optionally
   * overrides the provider's default model id.
   */
  credentials: z.object({
    provider: z.string().min(1),
    apiKey: z.string().min(1),
    model: z.string().min(1).optional(),
  }),
  config: z.object({
    topK: z.number().optional(),
    temperature: z.number().optional(),
    maxTokens: z.number().optional(),
  }).optional(),
});

export async function POST(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }

  try {
    const body = await request.json();
    const parsed = ChatSchema.safeParse(body);

    if (!parsed.success) {
      // safeIssues strips submitted values so the caller's apiKey is never echoed.
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
        { status: 400 }
      );
    }

    const provider = normalizeProvider(parsed.data.credentials.provider);
    if (!provider) {
      return NextResponse.json(
        {
          success: false,
          error: `Unsupported provider: ${parsed.data.credentials.provider}`,
          details: { supported: ['openai', 'anthropic', 'google', 'minimax', 'nous (alias: hermes)'] },
        },
        { status: 400 }
      );
    }

    const ragService = new RAGService({
      aiProvider: provider,
      apiKey: parsed.data.credentials.apiKey,
      model: parsed.data.credentials.model,
      topK: parsed.data.config?.topK,
      temperature: parsed.data.config?.temperature,
      maxTokens: parsed.data.config?.maxTokens,
    });

    if (parsed.data.stream) {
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
            // Never log the raw SDK error: upstream 401 messages can embed
            // parts of the caller's API key.
            console.error('Chat stream error:', error instanceof Error ? error.name : 'unknown');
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
    }

    const response = await ragService.chat({
      query: parsed.data.query,
      conversationHistory: parsed.data.conversationHistory,
      topK: parsed.data.topK,
      filter: parsed.data.filter,
      systemPrompt: parsed.data.systemPrompt,
    });

    return NextResponse.json({ success: true, data: { content: response } });
  } catch (error) {
    console.error('Chat error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
