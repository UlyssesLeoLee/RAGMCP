export const config = {
  // Vector database providers
  vector: {
    upstash: {
      url: process.env.UPSTASH_VECTOR_URL,
      token: process.env.UPSTASH_VECTOR_TOKEN,
    },
    pinecone: {
      apiKey: process.env.PINECONE_API_KEY,
      indexName: process.env.PINECONE_INDEX_NAME || 'ragmcp',
      environment: process.env.PINECONE_ENVIRONMENT,
    },
  },
  // Redis for caching/session
  redis: {
    url: process.env.UPSTASH_REDIS_URL,
    token: process.env.UPSTASH_REDIS_TOKEN,
  },
  // AI Providers
  ai: {
    openai: {
      apiKey: process.env.OPENAI_API_KEY,
      embeddingModel: 'text-embedding-3-small',
      chatModel: 'gpt-4o-mini',
    },
    anthropic: {
      apiKey: process.env.ANTHROPIC_API_KEY,
      chatModel: 'claude-3-5-sonnet-20241022',
    },
    google: {
      apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
      chatModel: 'gemini-1.5-pro',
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

export type VectorProvider = 'upstash' | 'pinecone';
export type AIProvider = 'openai' | 'anthropic' | 'google';