import { NextResponse } from 'next/server';
import { config } from '@/lib/config';

/**
 * Static capability listing (public, no auth): which chat providers this RAG
 * gateway can route to, their default models, and how callers pass credentials.
 *
 * Every provider speaks the OpenAI-compatible or native vendor wire and takes a
 * caller-supplied key per request via the chat endpoint's `credentials` field.
 */
export async function GET() {
  return NextResponse.json({
    providers: {
      vector: ['upstash'],
      embedding: ['upstash-builtin (BAAI/bge-m3)'],
      ai: ['openai', 'anthropic', 'google', 'minimax', 'nous'],
      aliases: { hermes: 'nous', 'nous-portal': 'nous' },
    },
    models: {
      openai: {
        default: config.ai.openai.chatModel,
        chat: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1'],
      },
      anthropic: {
        default: config.ai.anthropic.chatModel,
        chat: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
      },
      google: {
        default: config.ai.google.chatModel,
        chat: ['gemini-3.8-flash', 'gemini-3.1-pro-preview'],
      },
      minimax: {
        default: config.ai.minimax.chatModel,
        chat: ['MiniMax-M3.1-Flash', 'MiniMax-M3'],
        protocol: config.ai.minimax.protocol,
        baseUrl: config.ai.minimax.baseUrl,
        effort: config.ai.minimax.effort,
        note:
          config.ai.minimax.protocol === 'anthropic'
            ? 'China platform (platform.minimax.cn) Anthropic-compatible endpoint; auth via x-api-key; ONLY MiniMax-M3.1-Flash / MiniMax-M3; thinking is forced on for M3.1-Flash and thinking tokens count toward max_tokens (server floors it at ' +
              config.ai.minimax.maxTokensFloor +
              '). Set MINIMAX_PROTOCOL=openai + MINIMAX_BASE_URL for the international OpenAI-compatible endpoint (www.minimax.io keys).'
            : 'International platform (www.minimax.io) OpenAI-compatible endpoint. Set MINIMAX_PROTOCOL=anthropic to use the China platform instead.',
      },
      nous: {
        default: config.ai.nous.chatModel,
        chat: [
          'z-ai/glm-5.3',
          'z-ai/glm-5.3-flash',
          'openai/gpt-6.1-terra',
          'anthropic/claude-sonnet-5.5',
          'google/gemini-3.8-flash',
        ],
        note: 'Nous Portal gateway (the endpoint Hermes Agent uses). Model ids are `vendor/model`. The Hermes-branded ids (Hermes-4-70B/405B) are retired upstream, so pass any catalog id via credentials.model. Full catalog: GET https://inference-api.nousresearch.com/v1/models',
      },
    },
    notes: {
      embeddings:
        'Handled by the Upstash Vector index (built-in BAAI/bge-m3 model). Ingest, search and memory browsing require no AI API key.',
      chat: 'Chat requires caller-supplied credentials: { "credentials": { "provider": "...", "apiKey": "<YOUR_API_KEY>", "model": "optional-override" } }.',
      memories:
        'GET /api/rag/memories?limit=20&cursor=&prefix= browses the memory library; POST /api/rag/memories { query } searches it semantically. Neither needs an AI key.',
    },
  });
}
