/**
 * One-time migration (design v3.1 §5.4 M3): convert legacy vectors
 * (`${docId}-chunk-${i}`, no source prefix, no origSlice/ts) to the current
 * layout (`${sourceId}:${docId}-chunk-${i}` with tsFrom/tsTo/origSlice).
 *
 * Legacy content cannot be re-derived losslessly (trim + overlap), so the
 * concatenated chunk text is stored as an approximation and flagged with
 * `lossyMigration: true`.
 *
 * Usage:
 *   UPSTASH_VECTOR_URL=... UPSTASH_VECTOR_TOKEN=*** node --env-file=.env.local scripts/migrate-vector-ids.mjs [--dry-run]
 * Run BEFORE deploying the new code paths against an existing index, or any
 * time legacy ids are discovered.
 */
import { Index } from '@upstash/vector';

const DRY = process.argv.includes('--dry-run');
const url = process.env.UPSTASH_VECTOR_URL;
const token = process.env.UPSTASH_VECTOR_TOKEN;
if (!url || !token) {
  console.error('UPSTASH_VECTOR_URL / UPSTASH_VECTOR_TOKEN must be set');
  process.exit(1);
}
const index = new Index({ url, token });

const LEGACY_ID = /^[^:]*-chunk-(\d+)$/;

async function scanAll() {
  let cursor = '';
  const out = [];
  for (;;) {
    const res = await index.range({ cursor, limit: 200, includeMetadata: true, includeData: true });
    out.push(...res.vectors);
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }
  return out;
}

const vectors = await scanAll();
console.log(`scanned ${vectors.length} vectors`);

// Group legacy vectors by documentId (ids without a source prefix).
const docs = new Map();
let alreadyMigrated = 0;
for (const v of vectors) {
  const id = String(v.id);
  if (id.includes(':')) { alreadyMigrated += 1; continue; }
  const m = LEGACY_ID.exec(id);
  const docId = id.replace(/-chunk-\d+$/, '');
  const chunkIndex = m ? parseInt(m[1], 10) : 0;
  if (!docs.has(docId)) docs.set(docId, []);
  docs.get(docId).push({ id, chunkIndex, data: v.data ?? '', metadata: v.metadata ?? {} });
}
console.log(`legacy documents: ${docs.size} (already-migrated vectors: ${alreadyMigrated})`);

let migrated = 0;
for (const [docId, chunks] of docs) {
  chunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
  const meta0 = chunks[0].metadata;
  const source = String(meta0.source ?? 'legacy');
  const safeSource = /^[a-z][a-z0-9-]{0,63}$/.test(source) ? source : 'legacy';
  const ts = typeof meta0.ts === 'number' ? meta0.ts : null;

  const upserts = chunks.map(c => ({
    id: `${safeSource}:${docId}-chunk-${c.chunkIndex}`,
    data: c.data,
    metadata: {
      ...c.metadata,
      source: safeSource,
      documentId: docId,
      chunkIndex: c.chunkIndex,
      totalChunks: chunks.length,
      origSlice: c.data,            // best effort: chunk text (lossy)
      tsFrom: ts ?? (typeof c.metadata.transferredAt === 'number' ? c.metadata.transferredAt : 0),
      tsTo: ts ?? (typeof c.metadata.transferredAt === 'number' ? c.metadata.transferredAt : 0),
      tsMissing: ts === null,
      lossyMigration: true,
      channel: 'migration',
    },
  }));

  if (DRY) {
    console.log(`[dry-run] ${docId}: ${chunks.length} chunks -> ${safeSource}:`);
    migrated += 1;
    continue;
  }
  await index.upsert(upserts);
  await index.delete(chunks.map(c => c.id));
  migrated += 1;
  console.log(`migrated ${docId} (${chunks.length} chunks) -> ${safeSource}:`);
}

console.log(`${DRY ? 'would migrate' : 'migrated'} ${migrated} documents`);
