import { config, AIProvider } from '@/lib/config';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenerativeAI } from '@google/generative-ai';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionOptions {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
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
 * There is no server-side fallback key.
 */
export function createAIProvider(provider: AIProvider, apiKey: string): AIProviderInterface {
  if (!apiKey || apiKey.trim().length === 0) {
    throw new Error('Missing API key for provider: ' + provider);
  }
  switch (provider) {
    case 'openai':
      return new OpenAIProvider(apiKey);
    case 'anthropic':
      return new AnthropicProvider(apiKey);
    case 'google':
      return new GoogleProvider(apiKey);
    case 'minimax':
      return new MiniMaxProvider(apiKey);
    case 'hermes':
      return new HermesProvider(apiKey);
    default:
      throw new Error(`Unknown AI provider: ${provider}`);
  }
}

class OpenAIProvider implements AIProviderInterface {
  private client: OpenAI;

  constructor(apiKey: string) {
    this.client = new OpenAI({
      apiKey,
      baseURL: config.ai.openai.baseUrl,
    });
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    const response = await this.client.chat.completions.create({
      model: config.ai.openai.chatModel,
      messages: options.messages,
      temperature: options.temperature ?? config.app.temperature,
      max_tokens: options.maxTokens ?? config.app.maxTokens,
      stream: false,
    });
    return {
      content: response.choices[0]?.message?.content || '',
      usage: response.usage ? {
        promptTokens: response.usage.prompt_tokens,
        completionTokens: response.usage.completion_tokens,
        totalTokens: response.usage.total_tokens,
      } : undefined,
    };
  }

  async *chatStream(options: ChatCompletionOptions): AsyncIterable<string> {
    const stream = await this.client.chat.completions.create({
      model: config.ai.openai.chatModel,
      messages: options.messages,
      temperature: options.temperature ?? config.app.temperature,
      max_tokens: options.maxTokens ?? config.app.maxTokens,
      stream: true,
    });
    for await (const chunk of stream) {
      const content = chunk.choices[0]?.delta?.content;
      if (content) yield content;
    }
  }
}

class AnthropicProvider implements AIProviderInterface {
  private client: Anthropic;

  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey });
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    const response = await this.client.messages.create({
      model: config.ai.anthropic.chatModel,
      messages: options.messages.filter(m => m.role !== 'system').map(m => ({
        role: m.role,
        content: m.content,
      })),
      system: options.messages.find(m => m.role === 'system')?.content,
      max_tokens: options.maxTokens ?? config.app.maxTokens,
    });
    return {
      content: response.content[0]?.type === 'text' ? response.content[0].text : '',
      usage: response.usage ? {
        promptTokens: response.usage.input_tokens,
        completionTokens: response.usage.output_tokens,
        totalTokens: response.usage.input_tokens + response.usage.output_tokens,
      } : undefined,
    };
  }

  async *chatStream(options: ChatCompletionOptions): AsyncIterable<string> {
    const stream = this.client.messages.stream({
      model: config.ai.anthropic.chatModel,
      messages: options.messages.filter(m => m.role !== 'system').map(m => ({
        role: m.role,
        content: m.content,
      })),
      system: options.messages.find(m => m.role === 'system')?.content,
      max_tokens: options.maxTokens ?? config.app.maxTokens,
    });
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        yield event.delta.text;
      }
    }
  }
}

class GoogleProvider implements AIProviderInterface {
  private model: ReturnType<GoogleGenerativeAI['getGenerativeModel']>;

  constructor(apiKey: string) {
    const genAI = new GoogleGenerativeAI(apiKey);
    this.model = genAI.getGenerativeModel({ model: config.ai.google.chatModel });
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    const prompt = options.messages.map(m => `${m.role}: ${m.content}`).join('\n');
    const result = await this.model.generateContent(prompt);
    const response = await result.response;
    return {
      content: response.text(),
      usage: undefined,
    };
  }

  async *chatStream(options: ChatCompletionOptions): AsyncIterable<string> {
    const prompt = options.messages.map(m => `${m.role}: ${m.content}`).join('\n');
    const result = await this.model.generateContentStream(prompt);
    for await (const chunk of result.stream) {
      const text = chunk.text();
      if (text) yield text;
    }
  }
}

class MiniMaxProvider implements AIProviderInterface {
  private client: OpenAI;

  constructor(apiKey: string) {
    this.client = new OpenAI({
      apiKey,
      baseURL: config.ai.minimax.baseUrl,
    });
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    const response = await this.client.chat.completions.create({
      model: config.ai.minimax.chatModel,
      messages: options.messages,
      temperature: options.temperature ?? config.app.temperature,
      max_tokens: options.maxTokens ?? config.app.maxTokens,
      stream: false,
    });
    return {
      content: response.choices[0]?.message?.content || '',
      usage: response.usage ? {
        promptTokens: response.usage.prompt_tokens,
        completionTokens: response.usage.completion_tokens,
        totalTokens: response.usage.total_tokens,
      } : undefined,
    };
  }

  async *chatStream(options: ChatCompletionOptions): AsyncIterable<string> {
    const stream = await this.client.chat.completions.create({
      model: config.ai.minimax.chatModel,
      messages: options.messages,
      temperature: options.temperature ?? config.app.temperature,
      max_tokens: options.maxTokens ?? config.app.maxTokens,
      stream: true,
    });
    for await (const chunk of stream) {
      const content = chunk.choices[0]?.delta?.content;
      if (content) yield content;
    }
  }
}

class HermesProvider implements AIProviderInterface {
  private client: OpenAI;

  constructor(apiKey: string) {
    this.client = new OpenAI({
      apiKey,
      baseURL: config.ai.hermes.baseUrl,
    });
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    const response = await this.client.chat.completions.create({
      model: config.ai.hermes.chatModel,
      messages: options.messages,
      temperature: options.temperature ?? config.app.temperature,
      max_tokens: options.maxTokens ?? config.app.maxTokens,
      stream: false,
    });
    return {
      content: response.choices[0]?.message?.content || '',
      usage: response.usage ? {
        promptTokens: response.usage.prompt_tokens,
        completionTokens: response.usage.completion_tokens,
        totalTokens: response.usage.total_tokens,
      } : undefined,
    };
  }

  async *chatStream(options: ChatCompletionOptions): AsyncIterable<string> {
    const stream = await this.client.chat.completions.create({
      model: config.ai.hermes.chatModel,
      messages: options.messages,
      temperature: options.temperature ?? config.app.temperature,
      max_tokens: options.maxTokens ?? config.app.maxTokens,
      stream: true,
    });
    for await (const chunk of stream) {
      const content = chunk.choices[0]?.delta?.content;
      if (content) yield content;
    }
  }
}