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

  /** Delete every vector whose id starts with `prefix` (design §6.2 R1-note). */
  async deleteByPrefix(prefix: string): Promise<void> {
    if (!prefix) return;
    await this.index.delete({ prefix });
  }

  async deleteByFilter(filter: string): Promise<void> {
    await this.index.delete({ filter });
  }

  /**
   * Existence check for a batch of ids (design §6.2 duplicate detection).
   * Returns the subset of `ids` that exist. Paginates in chunks of 500 to
   * stay within request-size limits. Metadata/vectors are not fetched.
   */
  async existingIds(ids: string[]): Promise<Set<string>> {
    const found = new Set<string>();
    const PAGE = 500;
    for (let i = 0; i < ids.length; i += PAGE) {
      const page = ids.slice(i, i + PAGE);
      const res = await this.index.fetch(page, { includeMetadata: false, includeVectors: false });
      for (const item of res) {
        if (item) found.add(String(item.id));
      }
    }
    return found;
  }

  /**
   * Fetch every chunk of one document ordered by chunkIndex, including
   * metadata (origSlice etc.). Used by export to reassemble originals.
   */
  async fetchDocumentChunks(
    sourceId: string,
    docId: string
  ): Promise<Array<{ id: string; content: string; metadata: Record<string, unknown> }>> {
    const res = await this.index.fetch({ prefix: `${sourceId}:${docId}-chunk-` }, {
      includeMetadata: true,
      includeVectors: false,
    });
    const rows = (Array.isArray(res) ? res : [res]).filter(Boolean) as Array<{
      id: string | number;
      metadata?: Record<string, unknown> | null;
    }>;
    // `fetch({prefix})` returns items without `data` when includeData is off;
    // callers needing text should use rangeDocuments instead.
    return rows.map(r => ({
      id: String(r.id),
      content: '',
      metadata: (r.metadata as Record<string, unknown>) ?? {},
    }));
  }

  /**
   * Full-document scan by source prefix with data + metadata, paginated via
   * range cursors (design §5.4: export uses range({prefix}), NOT fetch({prefix}),
   * because fetch prefix mode does not paginate). Returns chunks grouped by
   * documentId with each chunk's data and metadata.
   */
  async *scanBySource(
    sourceId: string,
    pageSize = 200
  ): AsyncGenerator<Array<{ id: string; content: string; metadata: Record<string, unknown> }>> {
    let cursor: string | number = '';
    for (;;) {
      const res: {
        vectors: Array<{ id: string | number; data?: unknown; metadata?: Record<string, unknown> | null }>;
        nextCursor?: string;
      } = await this.index.range({
        cursor,
        limit: pageSize,
        prefix: `${sourceId}:`,
        includeMetadata: true,
        includeData: true,
      });
      const batch = res.vectors.map(v => ({
        id: String(v.id),
        content: (v.data as string) ?? '',
        metadata: (v.metadata as Record<string, unknown>) ?? {},
      }));
      if (batch.length > 0) yield batch;
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
  }

  /** Full-index scan (migration support, design §5.4 M3), paginated. */
  async *scanAll(
    pageSize = 200
  ): AsyncGenerator<Array<{ id: string; content: string; metadata: Record<string, unknown> }>> {
    let cursor: string | number = '';
    for (;;) {
      const res: {
        vectors: Array<{ id: string | number; data?: unknown; metadata?: Record<string, unknown> | null }>;
        nextCursor?: string;
      } = await this.index.range({
        cursor,
        limit: pageSize,
        includeMetadata: true,
        includeData: true,
      });
      const batch = res.vectors.map(v => ({
        id: String(v.id),
        content: (v.data as string) ?? '',
        metadata: (v.metadata as Record<string, unknown>) ?? {},
      }));
      if (batch.length > 0) yield batch;
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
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

/**
 * Native filter for search/recall time ranges (design v4.1-A3): source and
 * numeric ts bounds are pushed into the Upstash query instead of
 * post-filtering topK results (post-filtering empties narrow windows).
 * Vectors lacking ts metadata never satisfy a range predicate, which keeps
 * the legacy-vector exclusion semantics of the old post-filter.
 */
export function buildSearchFilter(opts: {
  source?: string;
  tsFromGte?: number | null;
  tsToLte?: number | null;
}): string | undefined {
  const clauses: string[] = [];
  if (opts.source) {
    clauses.push(`source = '${opts.source.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`);
  }
  if (opts.tsFromGte != null && Number.isFinite(opts.tsFromGte)) {
    clauses.push(`tsFrom >= ${Math.floor(opts.tsFromGte)}`);
  }
  if (opts.tsToLte != null && Number.isFinite(opts.tsToLte)) {
    clauses.push(`tsTo <= ${Math.floor(opts.tsToLte)}`);
  }
  return clauses.length > 0 ? clauses.join(' AND ') : undefined;
}

export function createVectorStore(): UpstashVectorStore {
  return new UpstashVectorStore();
}
