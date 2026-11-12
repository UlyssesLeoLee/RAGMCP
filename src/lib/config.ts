export const config = {
  // Vector database: Upstash Vector with built-in embedding model (BAAI/bge-m3).
  // Ingest/search send raw text (`data`) and Upstash embeds server-side —
  // no AI key is needed for embeddings.
  vector: {
    upstash: {
      url: process.env.UPSTASH_VECTOR_URL,
      token: process.env.UPSTASH_VECTOR_TOKEN,
    },
  },
  // Redis for auth sessions
  redis: {
    url: process.env.UPSTASH_REDIS_URL,
    token: process.env.UPSTASH_REDIS_TOKEN,
  },
  // AI chat providers. API keys are supplied per-request by the caller
  // (request body `credentials`); there are no server-side AI keys.
  ai: {
    openai: {
      chatModel: 'gpt-4o-mini',
      baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    },
    anthropic: {
      chatModel: 'claude-sonnet-5-5',
    },
    google: {
      chatModel: 'gemini-3.8-flash',
    },
    minimax: {
      chatModel: 'MiniMax-M3.1-Flash',
      baseUrl: 'https://api.minimax.io/v1',
    },
    hermes: {
      chatModel: 'hermes-agent',
      baseUrl: process.env.HERMES_BASE_URL || 'https://api.hermes-ai.net/api/v1',
    },
  },
  // Application settings
  app: {
    maxTokens: 4000,
    temperature: 0.7,
    topK: 5,
    chunkSize: 1000,
    chunkOverlap: 200,
  },
} as const;

export type AIProvider = 'openai' | 'anthropic' | 'google' | 'minimax' | 'hermes';