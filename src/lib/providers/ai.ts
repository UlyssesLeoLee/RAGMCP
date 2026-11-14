import { config, AIProvider } from '@/lib/config';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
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

class MiniMaxProvider extends OpenAICompatibleProvider {
  protected readonly providerName = 'minimax' as const;
  constructor(apiKey: string, model?: string) {
    super(apiKey, config.ai.minimax.baseUrl, config.ai.minimax.chatModel, model);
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

class AnthropicProvider implements AIProviderInterface {
  private client: Anthropic;
  private model: string;

  constructor(apiKey: string, model?: string) {
    this.client = new Anthropic({ apiKey });
    this.model = model && model.trim() ? model.trim() : config.ai.anthropic.chatModel;
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    let response;
    try {
      response = await this.client.messages.create({
        model: options.model?.trim() || this.model,
        messages: options.messages
          .filter(m => m.role !== 'system')
          .map(m => ({ role: m.role, content: m.content })),
        system: options.messages.find(m => m.role === 'system')?.content,
        max_tokens: options.maxTokens ?? config.app.maxTokens,
      });
    } catch (err) {
      throw new ProviderCallError('anthropic', err);
    }
    return {
      content: response.content[0]?.type === 'text' ? response.content[0].text : '',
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
      const stream = this.client.messages.stream({
        model: options.model?.trim() || this.model,
        messages: options.messages
          .filter(m => m.role !== 'system')
          .map(m => ({ role: m.role, content: m.content })),
        system: options.messages.find(m => m.role === 'system')?.content,
        max_tokens: options.maxTokens ?? config.app.maxTokens,
      });
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          yield event.delta.text;
        }
      }
    } catch (err) {
      if (err instanceof ProviderCallError) throw err;
      throw new ProviderCallError('anthropic', err);
    }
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
