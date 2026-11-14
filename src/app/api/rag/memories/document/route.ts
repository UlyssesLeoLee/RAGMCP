import { NextRequest, NextResponse } from 'next/server';
import { requireOwner, safeIssues } from '@/lib/api-auth';
import { createVectorStore } from '@/lib/vector/store';
import { reassembleOriginal, chunkWithOffsets } from '@/lib/utils/chunking';
import { redactSecrets } from '@/lib/transfer/identity';
import { editedAdd } from '@/lib/compact/state';
import { config } from '@/lib/config';
import { z } from 'zod';

/**
 * Single-memory document endpoints (owner REST/UI only, never MCP):
 *
 *   GET /api/rag/memories/document?vectorId=<any chunk id>
 *       -> reassembled original text + preserved metadata (for the edit form)
 *   PUT /api/rag/memories/document { vectorId, content }
 *       -> edit in place: redact -> re-chunk -> delete old chunks -> upsert
 *          under the SAME document identity (vector-id prefix, documentId,
 *          source, tsFrom/tsTo, role, nativeId, kind are preserved).
 *
 * The vectorId of any chunk locates the document: ids are
 * `${prefix}-chunk-${i}` where prefix is `${sourceId}:${docId}` (transfers)
 * or `${docId}` (ingest), so stripping the suffix yields the whole document.
 */

const VectorIdSchema = z.string().min(1).max(600);

const PutSchema = z.object({
  vectorId: VectorIdSchema,
  content: z.string().min(1).max(200 * 1024),
});

interface LoadedDoc {
  prefix: string; // e.g. "chatgpt:abc123-chunk-"
  base: string;   // e.g. "chatgpt:abc123"
  content: string;
  metadata: Record<string, unknown>;
  chunkCount: number;
  /** all existing chunk vector ids (used to delete stale chunks after edit) */
  chunkIds: string[];
}

async function loadDocument(vectorId: string): Promise<LoadedDoc | null> {
  // vectorId must look like "<base>-chunk-<n>"
  if (!/-chunk-\d+$/.test(vectorId)) return null;
  const base = vectorId.replace(/-chunk-\d+$/, '');
  const prefix = `${base}-chunk-`;
  const store = createVectorStore();
  const rows: Array<{ id: string; content: string; metadata: Record<string, unknown> }> = [];
  let cursor = '';
  for (;;) {
    const page = await store.list(100, cursor, prefix);
    rows.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  if (rows.length === 0) return null;
  rows.sort((a, b) => {
    const ai = Number(a.metadata?.chunkIndex ?? 0);
    const bi = Number(b.metadata?.chunkIndex ?? 0);
    return ai - bi;
  });
  const content = reassembleOriginal(
    rows.map(r => ({
      chunkIndex: Number(r.metadata?.chunkIndex ?? 0),
      origSlice: typeof r.metadata?.origSlice === 'string' ? r.metadata.origSlice : r.content,
    }))
  );
  return {
    prefix,
    base,
    content,
    metadata: rows[0]?.metadata ?? {},
    chunkCount: rows.length,
    chunkIds: rows.map(r => r.id),
  };
}

export async function GET(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });

  const vectorId = request.nextUrl.searchParams.get('vectorId') ?? '';
  const parsed = VectorIdSchema.safeParse(vectorId);
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'vectorId query param required' }, { status: 400 });
  }
  try {
    const doc = await loadDocument(vectorId);
    if (!doc) return NextResponse.json({ success: false, error: 'document not found' }, { status: 404 });
    const m = doc.metadata;
    return NextResponse.json({
      success: true,
      data: {
        vectorId,
        documentId: typeof m.documentId === 'string' ? m.documentId : null,
        source: typeof m.source === 'string' ? m.source : null,
        kind: typeof m.kind === 'string' ? m.kind : null,
        role: typeof m.role === 'string' ? m.role : null,
        tsFrom: typeof m.tsFrom === 'number' ? m.tsFrom : null,
        tsTo: typeof m.tsTo === 'number' ? m.tsTo : null,
        chunkCount: doc.chunkCount,
        content: doc.content,
      },
    });
  } catch (error) {
    console.error('Document read error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

export async function PUT(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });

  let body: unknown;
  try { body = await request.json(); } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = PutSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
      { status: 400 }
    );
  }

  try {
    const doc = await loadDocument(parsed.data.vectorId);
    if (!doc) return NextResponse.json({ success: false, error: 'document not found' }, { status: 404 });

    // All write paths redact secrets before storage (design §5.5 M7.7).
    const { text: safeContent, redacted } = redactSecrets(parsed.data.content);

    const sourceTypeRaw = doc.metadata.sourceType;
    const sourceType: 'text' | 'markdown' | 'json' | 'conversation' =
      sourceTypeRaw === 'markdown' || sourceTypeRaw === 'json' || sourceTypeRaw === 'conversation'
        ? sourceTypeRaw
        : 'text';

    const chunks = chunkWithOffsets(safeContent, sourceType, {
      chunkSize: config.app.chunkSize,
      chunkOverlap: config.app.chunkOverlap,
    });
    if (chunks.length === 0) {
      return NextResponse.json({ success: false, error: 'content produced no chunks' }, { status: 400 });
    }

    // S1: keep ALL existing metadata (runId, transferredAt, platform fields
    // imported via extraMetadata, kind/compactedFrom …); only the chunk-derived
    // fields are overwritten.
    const m = doc.metadata;
    const now = Date.now();
    const store = createVectorStore();
    const vectors = chunks.map((c, i) => ({
      id: `${doc.base}-chunk-${i}`,
      content: c.text,
      metadata: {
        ...m,
        sourceType,
        chunkIndex: i,
        totalChunks: chunks.length,
        origSlice: c.origSlice,
        origStart: c.origStart,
        origEnd: c.origEnd,
        editedAt: now,
        redacted: redacted || m.redacted === true,
        lossyMigration: false,
      } as Record<string, unknown>,
    }));

    // M2: upsert FIRST (same ids overwrite in place — no empty window, and a
    // failed upsert leaves the old document intact), THEN delete surplus old
    // chunks when the edit shortened the doc. Worst case of a failed delete
    // is orphan chunks with chunkIndex >= totalChunks, which readers filter.
    await store.upsert(vectors);
    const newIds = new Set(vectors.map(v => v.id));
    const stale = doc.chunkIds.filter(id => !newIds.has(id));
    if (stale.length > 0) {
      for (let i = 0; i < stale.length; i += 500) {
        await store.delete(stale.slice(i, i + 500));
      }
    }

    // M1: user edits are authoritative — record the doc in the edited set so
    // a later transfer of the ORIGINAL item is skipped (skippedEdited)
    // instead of silently re-writing the old content back over the edit.
    const docId = typeof m.documentId === 'string' ? m.documentId : null;
    const source = typeof m.source === 'string' ? m.source : null;
    if (docId && source) {
      await editedAdd(source, [docId]).catch(() => {
        // best-effort: Redis hiccup must not fail the edit itself
      });
    }

    return NextResponse.json({
      success: true,
      data: {
        documentId: docId,
        chunks: chunks.length,
        staleChunksRemoved: stale.length,
        redacted,
        editedAt: now,
      },
    });
  } catch (error) {
    console.error('Document edit error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
