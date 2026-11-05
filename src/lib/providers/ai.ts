import { config, AIProvider } from '@/lib/config';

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

export function createAIProvider(provider?: AIProvider): AIProviderInterface {
  const selectedProvider = provider || 'openai';
  
  switch (selectedProvider) {
    case 'openai':
      return new OpenAIProvider();
    case 'anthropic':
      return new AnthropicProvider();
    case 'google':
      return new GoogleProvider();
    default:
      throw new Error(`Unknown AI provider: ${selectedProvider}`);
  }
}

class OpenAIProvider implements AIProviderInterface {
  private client: unknown;

  constructor() {
    this.initialize();
  }

  private async initialize() {
    const { OpenAI } = await import('openai');
    this.client = new OpenAI({ apiKey: config.ai.openai.apiKey });
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    if (!this.client) await this.initialize();
    const { OpenAI } = await import('openai');
    const response = await (this.client as InstanceType<typeof OpenAI>).chat.completions.create({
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
    if (!this.client) await this.initialize();
    const { OpenAI } = await import('openai');
    const stream = await (this.client as InstanceType<typeof OpenAI>).chat.completions.create({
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
  private client: unknown;

  constructor() {
    this.initialize();
  }

  private async initialize() {
    const { Anthropic } = await import('@anthropic-ai/sdk');
    this.client = new Anthropic({ apiKey: config.ai.anthropic.apiKey });
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    if (!this.client) await this.initialize();
    const { Anthropic } = await import('@anthropic-ai/sdk');
    const response = await (this.client as InstanceType<typeof Anthropic>).messages.create({
      model: config.ai.anthropic.chatModel,
      messages: options.messages.filter(m => m.role !== 'system').map(m => ({
        role: m.role,
        content: m.content,
      })),
      system: options.messages.find(m => m.role === 'system')?.content,
      temperature: options.temperature ?? config.app.temperature,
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
    if (!this.client) await this.initialize();
    const { Anthropic } = await import('@anthropic-ai/sdk');
    const stream = await (this.client as InstanceType<typeof Anthropic>).messages.create({
      model: config.ai.anthropic.chatModel,
      messages: options.messages.filter(m => m.role !== 'system').map(m => ({
        role: m.role,
        content: m.content,
      })),
      system: options.messages.find(m => m.role === 'system')?.content,
      temperature: options.temperature ?? config.app.temperature,
      max_tokens: options.maxTokens ?? config.app.maxTokens,
      stream: true,
    });
    for await (const chunk of stream) {
      if (chunk.type === 'content_block_delta' && chunk.delta.type === 'text_delta') {
        yield chunk.delta.text;
      }
    }
  }
}

class GoogleProvider implements AIProviderInterface {
  private client: unknown;

  constructor() {
    this.initialize();
  }

  private async initialize() {
    const { GoogleGenerativeAI } = await import('@google/generative-ai');
    this.client = new GoogleGenerativeAI(config.ai.google.apiKey!);
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    if (!this.client) await this.initialize();
    const { GoogleGenerativeAI } = await import('@google/generative-ai');
    const model = (this.client as InstanceType<typeof GoogleGenerativeAI>).getGenerativeModel({ 
      model: config.ai.google.chatModel 
    });
    const prompt = options.messages.map(m => `${m.role}: ${m.content}`).join('\n');
    const result = await model.generateContent(prompt);
    const response = await result.response;
    return {
      content: response.text(),
      usage: undefined, // Google doesn't provide usage in the same way
    };
  }

  async *chatStream(options: ChatCompletionOptions): AsyncIterable<string> {
    if (!this.client) await this.initialize();
    const { GoogleGenerativeAI } = await import('@google/generative-ai');
    const model = (this.client as InstanceType<typeof GoogleGenerativeAI>).getGenerativeModel({ 
      model: config.ai.google.chatModel 
    });
    const prompt = options.messages.map(m => `${m.role}: ${m.content}`).join('\n');
    const result = await model.generateContentStream(prompt);
    for await (const chunk of result.stream) {
      const text = chunk.text();
      if (text) yield text;
    }
  }
}