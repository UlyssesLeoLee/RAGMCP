import { NextResponse } from 'next/server';

export async function GET() {
  return NextResponse.json({
    providers: {
      vector: ['upstash'],
      embedding: ['upstash-builtin (BAAI/bge-m3)'],
      ai: ['openai', 'anthropic', 'google', 'minimax', 'hermes'],
    },
    models: {
      openai: {
        chat: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1'],
      },
      anthropic: {
        chat: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
      },
      google: {
        chat: ['gemini-3.8-flash', 'gemini-3.1-pro-preview'],
      },
      minimax: {
        chat: ['MiniMax-M3.1-Flash', 'MiniMax-M3'],
      },
      hermes: {
        chat: ['hermes-agent'],
      },
    },
    notes: {
      embeddings: 'Handled by the Upstash Vector index (built-in BAAI/bge-m3 model). Ingest and search require no AI API key.',
      chat: 'Chat requires caller-supplied credentials: { "credentials": { "provider": "...", "apiKey": "***" } }. MiniMax and Hermes use OpenAI-compatible endpoints.',
    },
  });
}