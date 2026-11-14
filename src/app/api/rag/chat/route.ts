import { NextRequest, NextResponse } from 'next/server';
import { RAGService } from '@/lib/rag/service';
import { requireOwner, safeIssues } from '@/lib/api-auth';
import { normalizeProvider } from '@/lib/config';
import { ProviderCallError } from '@/lib/providers/ai';
import { describeProviderError, logProviderError } from '@/lib/providers/errors';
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
  /**
   * Opt-in Jev decision layer (design v5 §17): pre-retrieval classification +
   * evidence gating with an answerability short-circuit. Caller-supplied
   * TypeSafe key, request-scoped only; absent => behavior unchanged (H6).
   */
  jev: z
    .object({
      apiKey: z.string().min(8),
      model: z.string().min(1).max(100).optional(),
    })
    .optional(),
});

/**
 * Reasoning models (MiniMax M3.1-Flash has thinking forced ON) can take tens
 * of seconds for a non-streaming completion, which would exceed Vercel's ~10s
 * default and abort mid-answer. Raise to 60s (Hobby plan maximum).
 * Streaming responses are unaffected — they start emitting immediately.
 */
export const maxDuration = 60;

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
              jev: parsed.data.jev,
            })) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ content: chunk })}\n\n`));
            }
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          } catch (error) {
            // Surface the redacted upstream reason (never the raw SDK error:
            // 401 bodies can embed parts of the caller's API key).
            if (error instanceof ProviderCallError) {
              const info = describeProviderError(error.cause, error.provider);
              logProviderError(error.cause, error.provider, 'stream');
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: info.message, hint: info.hint })}\n\n`));
            } else {
              console.error('Chat stream error:', error instanceof Error ? error.name : 'unknown');
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: 'Internal server error' })}\n\n`));
            }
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
      jev: parsed.data.jev,
    });

    return NextResponse.json({
      success: true,
      data: { content: response, jev: ragService.lastJevAudit },
    });
  } catch (error) {
    // Provider-side failure (rejected key, region mismatch, bad model, rate
    // limit, timeout): return the redacted upstream reason + a concrete next
    // step, with 502 so it is distinguishable from our own 500s.
    if (error instanceof ProviderCallError) {
      const info = describeProviderError(error.cause, error.provider);
      logProviderError(error.cause, error.provider, 'chat');
      return NextResponse.json(
        { success: false, error: info.message, hint: info.hint },
        { status: info.status }
      );
    }
    console.error('Chat error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
