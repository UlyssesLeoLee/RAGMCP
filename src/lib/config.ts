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
  // Callers may override the default model per request via `credentials.model`.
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
      baseUrl: process.env.MINIMAX_BASE_URL || 'https://api.minimax.io/v1',
    },
    // Nous Portal — the OpenAI-compatible gateway behind Hermes Agent, which
    // serves the Hermes models plus 400+ third-party ones.
    // NOTE: the Hermes-branded ids (Hermes-4-70B / Hermes-4-405B) are RETIRED
    // on this gateway as of 2026-11, so the default is the catalog's current
    // default model. Pass `credentials.model` to pick any other gateway model.
    nous: {
      chatModel: process.env.NOUS_MODEL || 'z-ai/glm-5.3',
      baseUrl: process.env.NOUS_BASE_URL || 'https://inference-api.nousresearch.com/v1',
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

export type AIProvider = 'openai' | 'anthropic' | 'google' | 'minimax' | 'nous';

/** Provider names accepted in the API, including aliases. */
export const PROVIDER_ALIASES: Record<string, AIProvider> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'google',
  minimax: 'minimax',
  nous: 'nous',
  // `hermes` is the gateway Hermes Agent uses; kept so existing callers work.
  hermes: 'nous',
  'nous-portal': 'nous',
};

/**
 * Resolve a caller-supplied provider name (accepting aliases) to a canonical
 * provider. Returns null for unknown providers.
 */
export function normalizeProvider(provider: string): AIProvider | null {
  return PROVIDER_ALIASES[provider.toLowerCase()] ?? null;
}
