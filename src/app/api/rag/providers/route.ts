import { NextRequest, NextResponse } from 'next/server';

export async function GET() {
  return NextResponse.json({
    providers: {
      vector: ['upstash', 'pinecone'],
      ai: ['openai', 'anthropic', 'google'],
      embedding: ['openai', 'google'],
    },
    models: {
      openai: {
        chat: ['gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo', 'gpt-3.5-turbo'],
        embedding: ['text-embedding-3-small', 'text-embedding-3-large', 'text-embedding-ada-002'],
      },
      anthropic: {
        chat: ['claude-3-5-sonnet-20241022', 'claude-3-5-haiku-20241022', 'claude-3-opus-20240229'],
      },
      google: {
        chat: ['gemini-1.5-pro', 'gemini-1.5-flash', 'gemini-1.0-pro'],
        embedding: ['embedding-001'],
      },
    },
  });
}