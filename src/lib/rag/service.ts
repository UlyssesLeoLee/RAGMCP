import { createVectorStore, VectorStore, VectorDocument, SearchResult } from '@/lib/vector/store';
import { createEmbeddingProvider, EmbeddingProvider } from '@/lib/embeddings/provider';
import { createAIProvider, AIProviderInterface, ChatMessage } from '@/lib/providers/ai';
import { chunkText, chunkMarkdown } from '@/lib/utils/chunking';
import { config, VectorProvider, AIProvider } from '@/lib/config';
import { v4 as uuidv4 } from 'uuid';

export interface RAGConfig {
  vectorProvider?: VectorProvider;
  aiProvider?: AIProvider;
  embeddingProvider?: AIProvider;
  topK?: number;
  temperature?: number;
  maxTokens?: number;
  userId?: string; // User-specific namespace
  // Allow passing app config overrides
  app?: {
    topK?: number;
    temperature?: number;
    maxTokens?: number;
    chunkSize?: number;
    chunkOverlap?: number;
  };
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

export class RAGService {
  private vectorStore: VectorStore;
  private embeddingProvider: EmbeddingProvider;
  private aiProvider: AIProviderInterface;
  private topK: number;
  private temperature: number;
  private maxTokens: number;
  private userId: string;

  constructor(config: RAGConfig = {}) {
    this.vectorStore = createVectorStore(config.vectorProvider);
    this.embeddingProvider = createEmbeddingProvider(config.embeddingProvider);
    this.aiProvider = createAIProvider(config.aiProvider);
    this.topK = config.topK ?? config.app?.topK ?? 5;
    this.temperature = config.temperature ?? config.app?.temperature ?? 0.7;
    this.maxTokens = config.maxTokens ?? config.app?.maxTokens ?? 4000;
    this.userId = config.userId || 'anonymous';
  }

  private getUserNamespace(): string {
    return `user:${this.userId}`;
  }

  async ingest(options: IngestOptions): Promise<{ documentId: string; chunksCount: number }> {
      const { content, metadata = {}, sourceType = 'text', documentId } = options;
      const docId = documentId || uuidv4();

      // Chunk the content based on source type
      const chunks = sourceType === 'markdown'
        ? chunkMarkdown(content, { chunkSize: config.app.chunkSize, chunkOverlap: config.app.chunkOverlap })
        : chunkText(content, { chunkSize: config.app.chunkSize, chunkOverlap: config.app.chunkOverlap });

      // Generate embeddings for all chunks
      const embeddings = await this.embeddingProvider.embedBatch(chunks);

      // Create vector documents with user namespace
      const documents: VectorDocument[] = chunks.map((chunk, index) => ({
        id: `${this.getUserNamespace()}:${docId}-chunk-${index}`,
        content: chunk,
        metadata: {
          ...metadata,
          documentId: docId,
          chunkIndex: index,
          sourceType,
          totalChunks: chunks.length,
          userId: this.userId,
        },
        embedding: embeddings[index],
      }));

      // Upsert to vector store
      await this.vectorStore.upsert(documents);

      return { documentId: docId, chunksCount: chunks.length };
    }

  async search(options: SearchOptions): Promise<SearchResult[]> {
      const { query, topK = this.topK, filter = {} } = options;

      // Add user namespace filter
      const userFilter = {
        ...filter,
        userId: this.userId,
      };

      // Generate embedding for query
      const queryEmbedding = await this.embeddingProvider.embed(query);

      // Search vector store
      return this.vectorStore.search(queryEmbedding, topK, userFilter);
    }

  async chat(options: ChatOptions): Promise<string> {
    const { query, conversationHistory = [], topK = this.topK, filter, systemPrompt } = options;
    
    // Search for relevant context
    const searchResults = await this.search({ query, topK, filter });
    
    // Build context from search results
    const context = searchResults
      .map((r, i) => `[Source ${i + 1}]: ${r.content}`)
      .join('\n\n');
    
    // Build messages
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: systemPrompt || `You are a helpful AI assistant. Use the following context to answer the user's question. If the context doesn't contain relevant information, say so and answer based on your knowledge.

Context:
${context}`,
      },
      ...conversationHistory,
      { role: 'user', content: query },
    ];
    
    // Get completion
    const result = await this.aiProvider.chat({
      messages,
      temperature: this.temperature,
      maxTokens: this.maxTokens,
    });
    
    return result.content;
  }

  async *chatStream(options: ChatOptions): AsyncIterable<string> {
    const { query, conversationHistory = [], topK = this.topK, filter, systemPrompt } = options;
    
    // Search for relevant context
    const searchResults = await this.search({ query, topK, filter });
    
    // Build context from search results
    const context = searchResults
      .map((r, i) => `[Source ${i + 1}]: ${r.content}`)
      .join('\n\n');
    
    // Build messages
    const messages: ChatMessage[] = [
      {
        role: 'system',
        content: systemPrompt || `You are a helpful AI assistant. Use the following context to answer the user's question. If the context doesn't contain relevant information, say so and answer based on your knowledge.

Context:
${context}`,
      },
      ...conversationHistory,
      { role: 'user', content: query },
    ];
    
    // Stream completion
    for await (const chunk of this.aiProvider.chatStream({
      messages,
      temperature: this.temperature,
      maxTokens: this.maxTokens,
    })) {
      yield chunk;
    }
  }

  async deleteDocument(documentId: string): Promise<void> {
      // Note: This requires knowing the chunk IDs
      // In production, you'd want to track document IDs separately
      // For now, we'll need to search and delete
      // This is a simplified implementation
    }

    async deleteAllUserDocuments(): Promise<void> {
      // Delete all documents for this user by searching with userId filter
      // and deleting the results. This is a simplified approach.
      // In production, you might want a more efficient bulk delete.
      const results = await this.search({
        query: '', // Empty query to match all
        topK: 10000,
        filter: { userId: this.userId },
      });
      if (results.length > 0) {
        const ids = results.map(r => r.id);
        await this.vectorStore.delete(ids);
      }
    }

    async close(): Promise<void> {
      await this.vectorStore.close();
    }
  }

// Singleton instance for convenience
let defaultRAGService: RAGService | null = null;

export function getDefaultRAGService(config?: RAGConfig): RAGService {
  if (!defaultRAGService) {
    defaultRAGService = new RAGService(config);
  }
  return defaultRAGService;
}

export function resetDefaultRAGService(): void {
  if (defaultRAGService) {
    defaultRAGService.close();
    defaultRAGService = null;
  }
}