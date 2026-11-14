import { config, AIProvider } from '@/lib/config';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import type { Messages as AnthropicMessages } from '@anthropic-ai/sdk/resources/messages';
import { GoogleGenerativeAI } from '@google/generative-ai';

/**
 * Wraps any error thrown while calling an upstream AI provider so the route
 * layer can distinguish provider failures (surface a redacted upstream
 * message + actionable hint) from our own pipeline failures (generic 500).
 * The cause is kept for mapping only — never logged raw (401 bodies can
 * embed key fragments).
 */
export class ProviderCallError extends Error {
  readonly provider: AIProvider;
  readonly cause: unknown;
  constructor(provider: AIProvider, cause: unknown) {
    super(`provider call failed: ${provider}`);
    this.name = 'ProviderCallError';
    this.provider = provider;
    this.cause = cause;
  }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionOptions {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  /** Optional per-request model override (defaults to the provider's model). */
  model?: string;
}

export interface ChatCompletionResult {
  content: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface AIProviderInterface {
  chat(options: ChatCompletionOptions): Promise<ChatCompletionResult>;
  chatStream(options: ChatCompletionOptions): AsyncIterable<string>;
}

/**
 * Create an AI chat provider. The API key is supplied by the caller
 * (per-request) and is only held in memory for this provider instance.
 * There is no server-side fallback key, and the key is never logged.
 */
export function createAIProvider(
  provider: AIProvider,
  apiKey: string,
  model?: string
): AIProviderInterface {
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('Missing API key for provider: ' + provider);
  }
  switch (provider) {
    case 'openai':
      return new OpenAIProvider(apiKey, model);
    case 'anthropic':
      return new AnthropicProvider(apiKey, model);
    case 'google':
      return new GoogleProvider(apiKey, model);
    case 'minimax':
      return new MiniMaxProvider(apiKey, model);
    case 'nous':
      return new NousProvider(apiKey, model);
    default:
      throw new Error(`Unknown AI provider: ${provider}`);
  }
}

/**
 * Shared implementation for the OpenAI-compatible gateways (OpenAI, MiniMax,
 * Nous Portal). Each subclass only supplies its base URL and default model.
 */
abstract class OpenAICompatibleProvider implements AIProviderInterface {
  protected client: OpenAI;
  protected model: string;
  /** Canonical provider name, used when wrapping upstream errors. */
  protected abstract readonly providerName: AIProvider;

  constructor(apiKey: string, baseURL: string, defaultModel: string, model?: string) {
    this.client = new OpenAI({ apiKey, baseURL });
    this.model = model && model.trim() ? model.trim() : defaultModel;
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    let response;
    try {
      response = await this.client.chat.completions.create({
        model: options.model?.trim() || this.model,
        messages: options.messages,
        temperature: options.temperature ?? config.app.temperature,
        max_tokens: options.maxTokens ?? config.app.maxTokens,
        stream: false,
      });
    } catch (err) {
      throw new ProviderCallError(this.providerName, err);
    }
    return {
      content: response.choices[0]?.message?.content || '',
      usage: response.usage
        ? {
            promptTokens: response.usage.prompt_tokens,
            completionTokens: response.usage.completion_tokens,
            totalTokens: response.usage.total_tokens,
          }
        : undefined,
    };
  }

  async *chatStream(options: ChatCompletionOptions): AsyncIterable<string> {
    try {
      const stream = await this.client.chat.completions.create({
        model: options.model?.trim() || this.model,
        messages: options.messages,
        temperature: options.temperature ?? config.app.temperature,
        max_tokens: options.maxTokens ?? config.app.maxTokens,
        stream: true,
      });
      for await (const chunk of stream) {
        const content = chunk.choices[0]?.delta?.content;
        if (content) yield content;
      }
    } catch (err) {
      if (err instanceof ProviderCallError) throw err;
      throw new ProviderCallError(this.providerName, err);
    }
  }
}

class OpenAIProvider extends OpenAICompatibleProvider {
  protected readonly providerName = 'openai' as const;
  constructor(apiKey: string, model?: string) {
    super(apiKey, config.ai.openai.baseUrl, config.ai.openai.chatModel, model);
  }
}

/**
 * Nous Portal (the gateway behind Hermes Agent). OpenAI-compatible; serves the
 * Hermes models and 400+ others. Callers can pick any gateway model via
 * `credentials.model`.
 */
class NousProvider extends OpenAICompatibleProvider {
  protected readonly providerName = 'nous' as const;
  constructor(apiKey: string, model?: string) {
    super(apiKey, config.ai.nous.baseUrl, config.ai.nous.chatModel, model);
  }
}

/**
 * Shared Anthropic-protocol implementation. Used for:
 *   - real Anthropic (api.anthropic.com), and
 *   - MiniMax China's Anthropic-compatible endpoint (api.minimax.cn/anthropic),
 *     which is why baseURL / effort / maxTokensFloor are injectable.
 *
 * Text extraction concatenates ALL `text` blocks and SKIPS `thinking` /
 * `redacted_thinking` blocks. MiniMax-M3.1-Flash forces thinking on, so the
 * first content block is a thinking block — indexing content[0] would wrongly
 * return an empty string. (This also hardens real Anthropic extended thinking.)
 */
interface AnthropicProtocolOptions {
  providerName: AIProvider;
  apiKey: string;
  baseURL?: string;
  defaultModel: string;
  model?: string;
  /** Raise max_tokens to at least this (thinking tokens count against it). */
  maxTokensFloor?: number;
  /** output_config.effort — MiniMax M3.1-Flash thinking depth. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /**
   * Only send output_config.effort for models whose id contains one of these
   * substrings. Undefined = send for all (real Anthropic ignores unknown
   * fields is NOT assumed, so MiniMax sets this explicitly).
   */
  effortModels?: readonly string[];
  /** Restrict callable models (fail fast with 400 instead of upstream error). */
  allowedModels?: readonly string[];
  /**
   * Extra/overriding default headers. Needed by MiniMax CN: Anthropic SDK 1.x
   * authenticates with `Authorization: Bearer` by default, but
   * api.minimax.cn/anthropic only accepts `x-api-key` (verified live: Bearer
   * returns "Please carry the API secret key in the 'X-Api-Key' field").
   * A header set to null removes the SDK default.
   */
  defaultHeaders?: Record<string, string | null>;
}

/** Extract the visible answer: all text blocks, thinking blocks skipped. */
function anthropicText(content: Array<{ type: string; text?: string }>): string {
  return content
    .filter(b => b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text as string)
    .join('');
}

class AnthropicProtocolProvider implements AIProviderInterface {
  private client: Anthropic;
  private model: string;
  private readonly providerName: AIProvider;
  private readonly maxTokensFloor: number;
  private readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  private readonly effortModels?: readonly string[];
  private readonly allowedModels?: readonly string[];

  constructor(opts: AnthropicProtocolOptions) {
    this.client = new Anthropic({
      apiKey: opts.apiKey,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.defaultHeaders ? { defaultHeaders: opts.defaultHeaders } : {}),
    });
    this.model = opts.model && opts.model.trim() ? opts.model.trim() : opts.defaultModel;
    this.providerName = opts.providerName;
    this.maxTokensFloor = opts.maxTokensFloor ?? 0;
    this.effort = opts.effort;
    this.effortModels = opts.effortModels;
    this.allowedModels = opts.allowedModels;
  }

  private baseParams(options: ChatCompletionOptions): AnthropicMessages.MessageCreateParamsNonStreaming {
    const requested = options.maxTokens ?? config.app.maxTokens;
    const model = options.model?.trim() || this.model;
    // The Anthropic-protocol endpoint may only serve a fixed model list
    // (MiniMax CN: M3.1-Flash / M3). Fail fast with a mapped error instead of
    // burning an upstream round-trip (Opus review of 57c310c).
    if (this.allowedModels && this.allowedModels.length > 0 && !this.allowedModels.includes(model)) {
      throw new ProviderCallError(
        this.providerName,
        Object.assign(new Error(`model not supported by this endpoint: ${model}`), {
          status: 400,
          error: { message: `model '${model}' is not supported by this endpoint; supported: ${this.allowedModels.join(', ')}` },
        })
      );
    }
    const system = options.messages.find(m => m.role === 'system')?.content;
    const p: AnthropicMessages.MessageCreateParamsNonStreaming = {
      model,
      messages: options.messages
        .filter(m => m.role !== 'system')
        .map(m => ({ role: m.role, content: m.content })),
      ...(system !== undefined ? { system } : {}),
      // Thinking models (MiniMax M3.1-Flash) count thinking tokens against
      // max_tokens; floor it so a normal answer is never truncated to empty.
      max_tokens: Math.max(requested, this.maxTokensFloor),
      // output_config.effort: only sent where the endpoint documents it AND
      // only for models the vendor says accept it (M3.1-Flash family; M3's
      // acceptance is undocumented — Opus review of 57c310c).
      ...(this.effort && (!this.effortModels || this.effortModels.some(pat => model.includes(pat)))
        ? { output_config: { effort: this.effort } }
        : {}),
    };
    return { ...p, stream: false };
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    let response;
    try {
      response = await this.client.messages.create(this.baseParams(options));
    } catch (err) {
      if (err instanceof ProviderCallError) throw err;
      throw new ProviderCallError(this.providerName, err);
    }
    return {
      content: anthropicText(response.content as Array<{ type: string; text?: string }>),
      usage: response.usage
        ? {
            promptTokens: response.usage.input_tokens,
            completionTokens: response.usage.output_tokens,
            totalTokens: response.usage.input_tokens + response.usage.output_tokens,
          }
        : undefined,
    };
  }

  async *chatStream(options: ChatCompletionOptions): AsyncIterable<string> {
    try {
      const stream = this.client.messages.stream(this.baseParams(options));
      for await (const event of stream) {
        // Only text deltas; thinking_delta blocks are intentionally skipped.
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          yield event.delta.text;
        }
      }
    } catch (err) {
      if (err instanceof ProviderCallError) throw err;
      throw new ProviderCallError(this.providerName, err);
    }
  }
}

/** Real Anthropic (api.anthropic.com). */
class AnthropicProvider extends AnthropicProtocolProvider {
  constructor(apiKey: string, model?: string) {
    super({
      providerName: 'anthropic',
      apiKey,
      defaultModel: config.ai.anthropic.chatModel,
      model,
    });
  }
}


/**
 * MiniMax. Two mutually-exclusive wire protocols depending on which platform
 * the API key was issued by (see config.ts):
 *   - 'anthropic' (default): the China platform's Anthropic-compatible
 *     endpoint https://api.minimax.cn/anthropic, auth via x-api-key, models
 *     MiniMax-M3.1-Flash / MiniMax-M3, thinking FORCED ON for M3.1-Flash and
 *     thinking tokens counted against max_tokens.
 *   - 'openai': the international OpenAI-compatible endpoint (api.minimax.io).
 * Keys are NOT interchangeable between the two platforms.
 */
class MiniMaxProvider implements AIProviderInterface {
  private delegate: AIProviderInterface;

  constructor(apiKey: string, model?: string) {
    this.delegate = config.ai.minimax.protocol === 'openai'
      ? new MiniMaxOpenAIProvider(apiKey, model)
      : new MiniMaxAnthropicProvider(apiKey, model);
  }

  chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    return this.delegate.chat(options);
  }

  chatStream(options: ChatCompletionOptions): AsyncIterable<string> {
    return this.delegate.chatStream(options);
  }
}

/** International platform: OpenAI-compatible (api.minimax.io/v1). */
class MiniMaxOpenAIProvider extends OpenAICompatibleProvider {
  protected readonly providerName = 'minimax' as const;
  constructor(apiKey: string, model?: string) {
    super(apiKey, config.ai.minimax.baseUrl, config.ai.minimax.chatModel, model);
  }
}

/**
 * China platform: Anthropic-compatible (api.minimax.cn/anthropic).
 * Reuses the Anthropic wire implementation with MiniMax's base URL plus:
 *   - max_tokens floored at config.ai.minimax.maxTokensFloor, because
 *     thinking tokens count toward it and a too-small budget returns
 *     stop_reason=max_tokens with NO text at all;
 *   - output_config.effort to control M3.1-Flash thinking depth.
 */
class MiniMaxAnthropicProvider extends AnthropicProtocolProvider {
  constructor(apiKey: string, model?: string) {
    super({
      providerName: 'minimax',
      apiKey,
      baseURL: config.ai.minimax.baseUrl,
      defaultModel: config.ai.minimax.chatModel,
      model,
      maxTokensFloor: config.ai.minimax.maxTokensFloor,
      effort: config.ai.minimax.effort,
      // Documented for M3.1-Flash only; M3 acceptance unverified — don't send
      // it there (Opus review of 57c310c).
      effortModels: ['Flash'] as const,
      allowedModels: config.ai.minimax.anthropicCompatModels,
      // api.minimax.cn requires x-api-key auth; suppress the SDK's default
      // Authorization: Bearer header (setting a header to null removes it).
      // NOTE: relies on SDK 1.5 header-merge order (defaultHeaders after
      // authHeaders); package.json pins ~1.5.0 and the wire test guards it.
      defaultHeaders: { 'x-api-key': apiKey, authorization: null },
    });
  }
}

class GoogleProvider implements AIProviderInterface {
  private genAI: GoogleGenerativeAI;
  private model: string;

  constructor(apiKey: string, model?: string) {
    this.genAI = new GoogleGenerativeAI(apiKey);
    this.model = model && model.trim() ? model.trim() : config.ai.google.chatModel;
  }

  private getModel(name?: string) {
    return this.genAI.getGenerativeModel({ model: name?.trim() || this.model });
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    const prompt = options.messages.map(m => `${m.role}: ${m.content}`).join('\n');
    let response;
    try {
      const result = await this.getModel(options.model).generateContent(prompt);
      response = await result.response;
    } catch (err) {
      throw new ProviderCallError('google', err);
    }
    return { content: response.text(), usage: undefined };
  }

  async *chatStream(options: ChatCompletionOptions): AsyncIterable<string> {
    const prompt = options.messages.map(m => `${m.role}: ${m.content}`).join('\n');
    try {
      const result = await this.getModel(options.model).generateContentStream(prompt);
      for await (const chunk of result.stream) {
        const text = chunk.text();
        if (text) yield text;
      }
    } catch (err) {
      if (err instanceof ProviderCallError) throw err;
      throw new ProviderCallError('google', err);
    }
  }
}
