import { config, AIProvider } from '@/lib/config';

export interface EmbeddingProvider {
  embed(text: string): Promise<number[]>;
  embedBatch(texts: string[]): Promise<number[][]>;
  getDimensions(): number;
}

export function createEmbeddingProvider(provider?: AIProvider): EmbeddingProvider {
  const selectedProvider = provider || 'openai';
  
  switch (selectedProvider) {
    case 'openai':
      return new OpenAIEmbeddingProvider();
    case 'anthropic':
      // Anthropic doesn't have embeddings yet, fallback to OpenAI
      return new OpenAIEmbeddingProvider();
    case 'google':
      return new GoogleEmbeddingProvider();
    default:
      throw new Error(`Unknown embedding provider: ${selectedProvider}`);
  }
}

class OpenAIEmbeddingProvider implements EmbeddingProvider {
  private client: unknown;

  constructor() {
    this.initialize();
  }

  private async initialize() {
    const { OpenAI } = await import('openai');
    this.client = new OpenAI({ apiKey: config.ai.openai.apiKey });
  }

  async embed(text: string): Promise<number[]> {
    if (!this.client) await this.initialize();
    const { OpenAI } = await import('openai');
    const response = await (this.client as InstanceType<typeof OpenAI>).embeddings.create({
      model: config.ai.openai.embeddingModel,
      input: text,
      encoding_format: 'float',
    });
    return response.data[0].embedding;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (!this.client) await this.initialize();
    const { OpenAI } = await import('openai');
    const response = await (this.client as InstanceType<typeof OpenAI>).embeddings.create({
      model: config.ai.openai.embeddingModel,
      input: texts,
      encoding_format: 'float',
    });
    return response.data.map(d => d.embedding);
  }

  getDimensions(): number {
    return 1536; // text-embedding-3-small dimensions
  }
}

class GoogleEmbeddingProvider implements EmbeddingProvider {
  private client: unknown;

  constructor() {
    this.initialize();
  }

  private async initialize() {
    const { GoogleGenerativeAI } = await import('@google/generative-ai');
    this.client = new GoogleGenerativeAI(config.ai.google.apiKey!);
  }

  async embed(text: string): Promise<number[]> {
    if (!this.client) await this.initialize();
    const { GoogleGenerativeAI } = await import('@google/generative-ai');
    const model = (this.client as InstanceType<typeof GoogleGenerativeAI>).getGenerativeModel({ model: 'embedding-001' });
    const result = await model.embedContent(text);
    return result.embedding.values;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (!this.client) await this.initialize();
    const { GoogleGenerativeAI } = await import('@google/generative-ai');
    const model = (this.client as InstanceType<typeof GoogleGenerativeAI>).getGenerativeModel({ model: 'embedding-001' });
    const results = await Promise.all(texts.map(text => model.embedContent(text)));
    return results.map(r => r.embedding.values);
  }

  getDimensions(): number {
    return 768; // Google embedding-001 dimensions
  }
}