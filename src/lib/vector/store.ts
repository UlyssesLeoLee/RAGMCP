import { Index } from '@upstash/vector';
import { config } from '@/lib/config';

export interface VectorDocument {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
}

export interface SearchResult {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
  score: number;
}

/**
 * Upstash Vector store using the index's built-in embedding model
 * (create the index with `BAAI/bge-m3`). Documents are upserted and queried
 * by raw text (`data`), so no AI provider key is needed for embeddings.
 *
 * Filters use Upstash's SQL-like filter syntax, e.g. `source = 'chatgpt'`.
 */
export class UpstashVectorStore {
  private index: Index;

  constructor() {
    this.index = new Index({
      url: config.vector.upstash.url!,
      token: config.vector.upstash.token!,
    });
  }

  async upsert(documents: VectorDocument[]): Promise<void> {
    await this.index.upsert(
      documents.map(doc => ({
        id: doc.id,
        data: doc.content,
        metadata: doc.metadata,
      }))
    );
  }

  async search(queryText: string, topK: number, filter?: string): Promise<SearchResult[]> {
    const results = await this.index.query({
      data: queryText,
      topK,
      filter,
      includeData: true,
      includeMetadata: true,
    });
    return results.map(r => ({
      id: String(r.id),
      content: (r.data as string) ?? '',
      metadata: (r.metadata as Record<string, unknown>) ?? {},
      score: r.score,
    }));
  }

  /**
   * Page through stored memories (id-ordered range scan). Used by the
   * memory-library browser. Returns items plus the cursor for the next page
   * (empty string when exhausted).
   */
  async list(
    limit: number,
    cursor: string | number = '',
    prefix?: string
  ): Promise<{ items: Array<{ id: string; content: string; metadata: Record<string, unknown> }>; nextCursor: string }> {
    const res = await this.index.range({
      cursor,
      limit,
      includeMetadata: true,
      includeData: true,
      prefix,
    });
    return {
      items: res.vectors.map(v => ({
        id: String(v.id),
        content: (v.data as string) ?? '',
        metadata: (v.metadata as Record<string, unknown>) ?? {},
      })),
      nextCursor: res.nextCursor ?? '',
    };
  }

  /** Index stats (vector count etc.) for the memory-library browser. */
  async info(): Promise<{ vectorCount: number; dimension: number; pendingVectorCount: number }> {
    const info = await this.index.info();
    return {
      vectorCount: info.vectorCount,
      dimension: info.dimension,
      pendingVectorCount: info.pendingVectorCount,
    };
  }

  async delete(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.index.delete(ids);
  }

  async deleteByFilter(filter: string): Promise<void> {
    await this.index.delete({ filter });
  }

  async close(): Promise<void> {
    // Upstash REST client requires no explicit close.
  }
}

/**
 * Convert a plain key/value filter object into an Upstash SQL-like filter
 * string. String values are single-quoted with escaping; numbers and booleans
 * are emitted as-is. Arrays become `(key = 'a' OR key = 'b')`.
 * Entries with unsupported value types or unsafe keys are ignored.
 */
export function buildFilterString(filter: Record<string, unknown>): string | undefined {
  const clauses: string[] = [];
  for (const [key, value] of Object.entries(filter)) {
    // Only allow simple metadata keys to avoid filter-injection weirdness.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (typeof value === 'string') {
      clauses.push(`${key} = '${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      clauses.push(`${key} = ${value}`);
    } else if (Array.isArray(value) && value.every(v => typeof v === 'string' || typeof v === 'number')) {
      const parts = value.map(v =>
        typeof v === 'string' ? `${key} = '${v.replace(/\\/g, '\\\\').replace(/'/g, "''")}'` : `${key} = ${v}`
      );
      clauses.push(`(${parts.join(' OR ')})`);
    }
  }
  return clauses.length > 0 ? clauses.join(' AND ') : undefined;
}

export function createVectorStore(): UpstashVectorStore {
  return new UpstashVectorStore();
}
