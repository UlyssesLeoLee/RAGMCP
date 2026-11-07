import { VectorProvider, config } from '@/lib/config';

export interface VectorDocument {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
  embedding?: number[];
}

export interface SearchResult {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
  score: number;
}

export interface VectorStore {
  upsert(documents: VectorDocument[]): Promise<void>;
  search(queryEmbedding: number[], topK: number, filter?: Record<string, unknown>): Promise<SearchResult[]>;
  delete(ids: string[]): Promise<void>;
  close(): Promise<void>;
}

export function createVectorStore(provider?: VectorProvider): VectorStore {
  const selectedProvider = provider || (config.vector.upstash.url ? 'upstash' : 'pinecone');
  
  switch (selectedProvider) {
    case 'upstash':
      return new UpstashVectorStore();
    case 'pinecone':
      return new PineconeVectorStore();
    default:
      throw new Error(`Unknown vector provider: ${selectedProvider}`);
  }
}

class UpstashVectorStore implements VectorStore {
  private index: unknown;

  constructor() {
    // Dynamic import to avoid build-time issues
    this.initialize();
  }

  private async initialize() {
    const { Index } = await import('@upstash/vector');
    this.index = new Index({
      url: config.vector.upstash.url!,
      token: config.vector.upstash.token!,
    });
  }

  async upsert(documents: VectorDocument[]): Promise<void> {
    if (!this.index) await this.initialize();
    const { Index } = await import('@upstash/vector');
    const vectors = documents.map(doc => ({
      id: doc.id,
      vector: doc.embedding,
      data: doc.content,
      metadata: doc.metadata,
    }));
    await (this.index as InstanceType<typeof Index>).upsert(vectors);
  }

  async search(queryEmbedding: number[], topK: number, filter?: Record<string, unknown>): Promise<SearchResult[]> {
    if (!this.index) await this.initialize();
    const { Index } = await import('@upstash/vector');
    const results = await (this.index as InstanceType<typeof Index>).query({
      vector: queryEmbedding,
      topK,
      filter: filter ? JSON.stringify(filter) : undefined,
      includeData: true,
      includeMetadata: true,
    });
    return results.map(r => ({
      id: String(r.id),
      content: r.data as string,
      metadata: r.metadata as Record<string, unknown>,
      score: r.score,
    }));
  }

  async delete(ids: string[]): Promise<void> {
    if (!this.index) await this.initialize();
    const { Index } = await import('@upstash/vector');
    await (this.index as InstanceType<typeof Index>).delete(ids);
  }

  async close(): Promise<void> {
    // Upstash doesn't require explicit close
  }
}

class PineconeVectorStore implements VectorStore {
  private index: unknown;

  constructor() {
    this.initialize();
  }

  private async initialize() {
    const { Pinecone } = await import('@pinecone-database/pinecone');
    const pc = new Pinecone({ apiKey: config.vector.pinecone.apiKey! });
    this.index = pc.index(config.vector.pinecone.indexName!);
  }

  async upsert(documents: VectorDocument[]): Promise<void> {
    if (!this.index) await this.initialize();
    const vectors = documents.map(doc => ({
      id: doc.id,
      values: doc.embedding!,
      metadata: { ...doc.metadata, content: doc.content },
    }));
    await (this.index as { upsert: (args: { vectors: unknown[] }) => Promise<unknown> }).upsert({ vectors });
  }

  async search(queryEmbedding: number[], topK: number, filter?: Record<string, unknown>): Promise<SearchResult[]> {
      if (!this.index) await this.initialize();
      const results = await (this.index as { query: (args: { vector: number[]; topK: number; filter?: Record<string, unknown>; includeMetadata: boolean }) => Promise<{ matches: Array<Record<string, unknown>> }> }).query({
        vector: queryEmbedding,
        topK,
        filter,
        includeMetadata: true,
      });
      return (results.matches || []).map((m: Record<string, unknown>) => ({
        id: String(m.id),
        content: (m.metadata as Record<string, unknown>)?.content as string || '',
        metadata: m.metadata as Record<string, unknown>,
        score: (m.score as number) ?? 0,
      }));
    }

  async delete(ids: string[]): Promise<void> {
    if (!this.index) await this.initialize();
    await (this.index as { deleteMany: (args: { ids: string[] }) => Promise<unknown> }).deleteMany({ ids });
  }

  async close(): Promise<void> {
    // Pinecone doesn't require explicit close
  }
}