import { NextRequest, NextResponse } from 'next/server';
import { RAGService } from '@/lib/rag/service';
import { requireOwner, safeIssues } from '@/lib/api-auth';
import { SOURCE_ID_RE } from '@/lib/transfer/identity';
import { z } from 'zod';

/**
 * Memory-library browser: list stored chunks (paginated), search them, or
 * delete them.
 *
 *   GET    /api/rag/memories?limit=20&cursor=&prefix=   -> browse (id order)
 *   POST   /api/rag/memories { query, topK, filter }    -> semantic search
 *   DELETE /api/rag/memories?documentId=  | ?source=    -> delete (owner, REST-only)
 *
 * Browse mode needs no AI key (no embedding involved). Search mode also needs
 * no key because Upstash embeds the query with the index's built-in model.
 * DELETE is deliberately REST-only (never exposed via MCP — destructive
 * operations stay behind the static owner token, design §4.4/M5 policy).
 */
const BrowseQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
  prefix: z.string().optional(),
});

const DeleteQuery = z
  .object({
    documentId: z.string().min(1).max(512).optional(),
    source: z.string().regex(SOURCE_ID_RE).optional(),
  })
  .refine(v => Boolean(v.documentId) !== Boolean(v.source), {
    message: 'provide exactly one of documentId or source',
  });

const SearchBody = z.object({
  query: z.string().min(1),
  topK: z.number().int().min(1).max(100).optional(),
  filter: z.record(z.string(), z.unknown()).optional(),
});

export async function GET(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }

  try {
    const params = Object.fromEntries(request.nextUrl.searchParams.entries());
    const parsed = BrowseQuery.safeParse(params);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
        { status: 400 }
      );
    }

    const ragService = new RAGService();
    const [page, info] = await Promise.all([
      ragService.listMemories(parsed.data.limit ?? 20, parsed.data.cursor ?? '', parsed.data.prefix),
      ragService.stats(),
    ]);

    return NextResponse.json({
      success: true,
      data: {
        items: page.items,
        nextCursor: page.nextCursor,
        total: info.vectorCount,
        pendingEmbeddings: info.pendingVectorCount,
      },
    });
  } catch (error) {
    console.error('Memories browse error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }

  try {
    const body = await request.json();
    const parsed = SearchBody.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
        { status: 400 }
      );
    }

    const ragService = new RAGService();
    const results = await ragService.search({
      query: parsed.data.query,
      topK: parsed.data.topK,
      filter: parsed.data.filter,
    });

    return NextResponse.json({ success: true, data: results });
  } catch (error) {
    console.error('Memories search error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const gate = await requireOwner(request);
  if (!gate.ok) {
    return NextResponse.json({ success: false, error: gate.error }, { status: gate.status });
  }

  try {
    const params = Object.fromEntries(request.nextUrl.searchParams.entries());
    const parsed = DeleteQuery.safeParse(params);
    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: 'Invalid request', details: safeIssues(parsed.error.issues) },
        { status: 400 }
      );
    }

    const ragService = new RAGService();
    // Delete via metadata filter — covers both ingest docs (uuid ids) and
    // transferred docs (source-prefixed ids). documentId/source are escaped
    // the same way as buildFilterString does for string values.
    const field = parsed.data.documentId ? 'documentId' : 'source';
    const value = parsed.data.documentId ?? parsed.data.source!;
    const escaped = value.replace(/\\/g, '\\\\').replace(/'/g, "''");
    await ragService.deleteByFilter(`${field} = '${escaped}'`);
    const info = await ragService.stats();

    return NextResponse.json({
      success: true,
      data: { deletedBy: { [field]: value }, vectorCount: info.vectorCount },
    });
  } catch (error) {
    console.error('Memories delete error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
