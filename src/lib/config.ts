// ---- MiniMax endpoint resolution ----
// MiniMax runs two separate, non-interoperable platforms:
//   * China (platform.minimax.cn)     — Anthropic-protocol at
//                                       https://api.minimax.cn/anthropic
//                                       (auth: x-api-key; models: only
//                                       MiniMax-M3.1-Flash / MiniMax-M3)
//   * International (www.minimax.io)  — OpenAI-protocol at
//                                       https://api.minimax.io/v1
// API keys are NOT interchangeable between them. The China Anthropic endpoint
// is the default (platform.minimax.cn/docs/api-reference/text-anthropic-api);
// set MINIMAX_PROTOCOL=openai to use the international OpenAI-compatible one.
export const MINIMAX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type MinimaxEffort = (typeof MINIMAX_EFFORTS)[number];
export type MinimaxProtocol = 'anthropic' | 'openai';

const minimaxProtocol: MinimaxProtocol =
  process.env.MINIMAX_PROTOCOL === 'openai' ? 'openai' : 'anthropic';

const minimaxBaseUrl =
  process.env.MINIMAX_BASE_URL ||
  (minimaxProtocol === 'openai'
    ? 'https://api.minimax.io/v1'
    : 'https://api.minimax.cn/anthropic');

/** Thinking depth for MiniMax-M3.1-Flash (output_config.effort). */
function minimaxEffort(): MinimaxEffort {
  const raw = process.env.MINIMAX_EFFORT as MinimaxEffort | undefined;
  return raw && (MINIMAX_EFFORTS as readonly string[]).includes(raw) ? raw : 'medium';
}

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
      chatModel: process.env.MINIMAX_MODEL || 'MiniMax-M3.1-Flash',
      baseUrl: minimaxBaseUrl,
      protocol: minimaxProtocol,
      /**
       * MiniMax-M3.1-Flash has thinking forced ON and thinking tokens count
       * toward max_tokens — too small a budget returns stop_reason=max_tokens
       * with NO text. Floor the budget so a normal chat always gets an answer.
       */
      maxTokensFloor: 8192,
      effort: minimaxEffort(),
      /** Models the Anthropic-compatible endpoint accepts (all others 400). */
      anthropicCompatModels: ['MiniMax-M3.1-Flash', 'MiniMax-M3'],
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
