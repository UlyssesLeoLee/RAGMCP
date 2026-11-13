import { UpstashVectorStore, VectorDocument, SearchResult, buildFilterString, createVectorStore } from '@/lib/vector/store';
import { createAIProvider, AIProviderInterface, ChatMessage } from '@/lib/providers/ai';
import { chunkText, chunkMarkdown } from '@/lib/utils/chunking';
import { config, AIProvider } from '@/lib/config';
import { v4 as uuidv4 } from 'uuid';

export interface RAGConfig {
  topK?: number;
  temperature?: number;
  maxTokens?: number;
  /**
   * Caller-supplied AI credentials for chat completion (single-user RAG:
   * every caller brings its own key). Embeddings are handled by Upstash's
   * built-in model, so ingest/search need no key.
   */
  aiProvider?: AIProvider;
  apiKey?: string;
  /** Optional per-request model override for the chosen provider. */
  model?: string;
}

export interface IngestOptions {
  content: string;
  metadata?: Record<string, unknown>;
  sourceType?: 'text' | 'markdown' | 'json' | 'conversation';
  documentId?: string;
}

export interface SearchOptions {
  query: string;
  topK?: number;
  filter?: Record<string, unknown>;
}

export interface ChatOptions {
  query: string;
  conversationHistory?: ChatMessage[];
  topK?: number;
  filter?: Record<string, unknown>;
  systemPrompt?: string;
}

/**
 * Personal single-user RAG service. One instance is created per request
 * (cheap: it only holds config + lazily used clients); never share instances
 * across requests.
 */
export class RAGService {
  private vectorStore: UpstashVectorStore;
  private topK: number;
  private temperature: number;
  private maxTokens: number;
  private aiProvider: AIProvider | undefined;
  private apiKey: string | undefined;
  private model: string | undefined;

  constructor(cfg: RAGConfig = {}) {
    this.vectorStore = createVectorStore();
    this.topK = cfg.topK ?? config.app.topK;
    this.temperature = cfg.temperature ?? config.app.temperature;
    this.maxTokens = cfg.maxTokens ?? config.app.maxTokens;
    this.aiProvider = cfg.aiProvider;
    this.apiKey = cfg.apiKey;
    this.model = cfg.model;
  }

  private getAIProvider(): AIProviderInterface {
    if (!this.aiProvider || !this.apiKey) {
      throw new Error('Chat requires caller-supplied credentials (provider + apiKey).');
    }
    return createAIProvider(this.aiProvider, this.apiKey, this.model);
  }

  async ingest(options: IngestOptions): Promise<{ documentId: string; chunksCount: number }> {
    const { content, metadata = {}, sourceType = 'text', documentId } = options;
    const docId = documentId || uuidv4();

    // Chunk the content based on source type
    const chunks = sourceType === 'markdown'
      ? chunkMarkdown(content, { chunkSize: config.app.chunkSize, chunkOverlap: config.app.chunkOverlap })
      : chunkText(content, { chunkSize: config.app.chunkSize, chunkOverlap: config.app.chunkOverlap });

    // Upsert raw text; Upstash embeds it with the index's built-in model.
    const documents: VectorDocument[] = chunks.map((chunk, index) => ({
      id: `${docId}-chunk-${index}`,
      content: chunk,
      metadata: {
        ...metadata,
        documentId: docId,
        chunkIndex: index,
        sourceType,
        totalChunks: chunks.length,
      },
    }));

    await this.vectorStore.upsert(documents);

    return { documentId: docId, chunksCount: chunks.length };
  }

  async search(options: SearchOptions): Promise<SearchResult[]> {
    const { query, topK = this.topK, filter } = options;
    return this.vectorStore.search(query, topK, filter ? buildFilterString(filter) : undefined);
  }

  async chat(options: ChatOptions): Promise<string> {
    const messages = await this.buildChatMessages(options);
    const result = await this.getAIProvider().chat({
      messages,
      temperature: this.temperature,
      maxTokens: this.maxTokens,
    });
    return result.content;
  }

  async *chatStream(options: ChatOptions): AsyncIterable<string> {
    const messages = await this.buildChatMessages(options);
    yield* this.getAIProvider().chatStream({
      messages,
      temperature: this.temperature,
      maxTokens: this.maxTokens,
    });
  }

  private async buildChatMessages(options: ChatOptions): Promise<ChatMessage[]> {
    const { query, conversationHistory = [], topK = this.topK, filter, systemPrompt } = options;

    // Search for relevant context
    const searchResults = await this.search({ query, topK, filter });

    const context = searchResults
      .map((r, i) => `[Source ${i + 1}]: ${r.content}`)
      .join('\n\n');

    return [
      {
        role: 'system',
        content: systemPrompt || `You are a helpful AI assistant. Use the following context from the user's personal knowledge base to answer the user's question. If the context doesn't contain relevant information, say so and answer based on your knowledge.\n\nContext:\n${context}`,
      },
      ...conversationHistory,
      { role: 'user', content: query },
    ];
  }

  async deleteDocument(documentId: string): Promise<void> {
    await this.vectorStore.deleteByFilter(`documentId = '${documentId.replace(/'/g, "''")}'`);
  }

  /**
   * Browse the memory library: paginated id-ordered scan of stored chunks.
   * Cursor is the `nextCursor` from the previous page ('' for the first page).
   */
  async listMemories(limit = 20, cursor: string = '', prefix?: string) {
    return this.vectorStore.list(limit, cursor, prefix);
  }

  /** Index stats for the memory-library browser. */
  async stats() {
    return this.vectorStore.info();
  }

  async close(): Promise<void> {
    await this.vectorStore.close();
  }
}
