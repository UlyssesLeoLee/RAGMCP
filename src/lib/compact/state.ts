import { createHash, randomUUID } from 'crypto';
import { getRedis } from '@/lib/redis';
import { UnionFindState, createUnionFind } from './clustering';

/**
 * Minimal Redis surface this module needs. Production resolves to the shared
 * lazy Upstash client; tests can inject an in-memory fake via setRedisClient
 * to exercise the D1/D3 data-correctness logic without a live server.
 */
export interface CompactRedisClient {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: string, opts?: { ex?: number; nx?: boolean }): Promise<'OK' | null>;
  del(...keys: string[]): Promise<number>;
  hmget(key: string, ...fields: string[]): Promise<unknown[]>;
  hmset(key: string, kv: Record<string, string>): Promise<'OK'>;
  hdel(key: string, ...fields: string[]): Promise<number>;
  sadd(key: string, member: unknown, ...members: unknown[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
  smismember(key: string, members: string[]): Promise<Array<0 | 1>>;
  srem(key: string, ...members: string[]): Promise<number>;
  scan(cursor: string | number, opts?: { match?: string; count?: number }): Promise<[number | string, string[]]>;
  lpush(key: string, value: string): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<'OK'>;
  lrange<T>(key: string, start: number, stop: number): Promise<T[]>;
}

let redisOverride: CompactRedisClient | null = null;

/** Test seam: override the Redis client (pass null to restore production). */
export function setRedisClient(client: CompactRedisClient | null): void {
  redisOverride = client;
}

function client(): CompactRedisClient {
  return (redisOverride ?? (getRedis() as unknown as CompactRedisClient));
}

/**
 * Compaction Redis state (design v4.1 §14, C1/C2/C5/C6/D1/D3/D4).
 *
 * Keys per source:
 *   ragmcp:compact:report:{reportId}          JSON report (TTL 24h)
 *   ragmcp:compact:lock:{sourceId}            active reportId (SET NX, TTL = report TTL)
 *   ragmcp:compact:map:{sourceId}             HASH originalDocId -> summaryDocId (C6, no TTL)
 *   ragmcp:compact:rev:{sourceId}:{summaryId} SET memberDocIds (D1 reverse index)
 *   ragmcp:compact:tombstone:{sourceId}       SET pruned originalDocIds (C1, no TTL)
 *   ragmcp:compact:archive:{reportId}:{page}  JSONL archive pages (C5, TTL 30d)
 *   ragmcp:compact-runs:{sourceId}            LIST CompactionRun (LTRIM 20)
 */

export const REPORT_TTL_S = 24 * 3600;
export const ARCHIVE_TTL_S = 30 * 24 * 3600;
export const ARCHIVE_PAGE_SIZE = 100; // docs per page (C5)
export const RUNS_PER_SOURCE = 20;

export type ReportPhase =
  | 'analyzing' | 'analyzed'
  | 'consolidating' | 'consolidated'
  | 'applying' | 'applied'
  | 'pruning' | 'pruned'
  | 'failed';

export interface CompactCluster {
  clusterId: string;
  docIds: string[];           // member document ids (sorted)
  sampleText: string;         // first ~200 chars of the first member (UI preview)
  avgScore: number;           // mean neighbor score inside the cluster
  totalChunks: number;
  /** consolidate output */
  summaryText?: string;
  consolidateError?: string;
  /** apply output */
  summaryDocId?: string;
  applySkipped?: 'members-missing' | 'mapped-elsewhere' | string;
  /** prune bookkeeping */
  pruned?: boolean;
}

export interface CompactionReport {
  reportId: string;
  sourceId: string;
  phase: ReportPhase;
  createdAt: number;
  updatedAt: number;
  /** analyze: snapshot of candidate docIds (source docs minus already-mapped),
   *  sorted for determinism; processed up to analyzeIndex (D4 doc-granular
   *  resume — opaque range cursors cannot resume mid-page). */
  candidateDocIds: string[];
  analyzeIndex: number;
  candidatesLoaded: boolean;
  uf: UnionFindState;
  pairScores: Record<string, number>; // `${a}|${b}` sorted -> best score
  stats: {
    documents: number;        // docs neighbor-queried
    chunks: number;
    queries: number;
    nearDupPairs: number;
  };
  clusters: CompactCluster[];
  consolidateDone: number;    // clusters with summaryText or error
  applyDone: number;
  skippedClusters: number;    // D4 re-validation skips
  pruneDone: number;
  prunedDocIds: string[];     // members already tombstoned+deleted (resume-safe)
  archivePages: number;
  archiveVerified: boolean;
  error?: string;
}

export interface CompactionRun {
  reportId: string;
  sourceId: string;
  phase: 'apply' | 'prune';
  clusters: number;
  summariesWritten: number;
  documentsPruned: number;
  vectorsBefore: number | null;
  vectorsAfter: number | null;
  via: string;
  at: string;
}

export function newReportId(): string {
  return `cr_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

function reportKey(reportId: string) { return `ragmcp:compact:report:${reportId}`; }
function lockKey(sourceId: string) { return `ragmcp:compact:lock:${sourceId}`; }
function mapKey(sourceId: string) { return `ragmcp:compact:map:${sourceId}`; }
function revKey(sourceId: string, summaryId: string) { return `ragmcp:compact:rev:${sourceId}:${summaryId}`; }
function tombstoneKey(sourceId: string) { return `ragmcp:compact:tombstone:${sourceId}`; }
function editedKey(sourceId: string) { return `ragmcp:compact:edited:${sourceId}`; }
function archiveKey(reportId: string, page: number) { return `ragmcp:compact:archive:${reportId}:${page}`; }
function runsKey(sourceId: string) { return `ragmcp:compact-runs:${sourceId}`; }

export function emptyReport(reportId: string, sourceId: string): CompactionReport {
  const now = Date.now();
  return {
    reportId, sourceId, phase: 'analyzing', createdAt: now, updatedAt: now,
    candidateDocIds: [], analyzeIndex: 0, candidatesLoaded: false,
    uf: createUnionFind(), pairScores: {},
    stats: { documents: 0, chunks: 0, queries: 0, nearDupPairs: 0 },
    clusters: [], consolidateDone: 0, applyDone: 0, skippedClusters: 0,
    pruneDone: 0, prunedDocIds: [], archivePages: 0, archiveVerified: false,
  };
}

export async function loadReport(reportId: string): Promise<CompactionReport | null> {
  const raw = await client().get<CompactionReport | string>(reportKey(reportId));
  if (!raw) return null;
  return typeof raw === 'string' ? (JSON.parse(raw) as CompactionReport) : raw;
}

export async function saveReport(report: CompactionReport): Promise<void> {
  report.updatedAt = Date.now();
  const ttl = Math.max(60, REPORT_TTL_S - Math.floor((Date.now() - report.createdAt) / 1000));
  await client().set(reportKey(report.reportId), JSON.stringify(report), { ex: ttl });
}

/**
 * Single-active-report lock (D4). Returns true when this reportId holds the
 * lock (freshly taken or re-entrant).
 */
export async function acquireReportLock(sourceId: string, reportId: string): Promise<boolean> {
  const redis = client();
  const ok = (await redis.set(lockKey(sourceId), reportId, { nx: true, ex: REPORT_TTL_S })) as 'OK' | null;
  if (ok === 'OK') return true;
  const holder = await redis.get<string>(lockKey(sourceId));
  return holder === reportId; // re-entrant
}

export async function releaseReportLock(sourceId: string, reportId: string): Promise<void> {
  const redis = client();
  const holder = await redis.get<string>(lockKey(sourceId));
  if (holder === reportId) await redis.del(lockKey(sourceId));
}

// ---- C6 map (original -> summary), D1 reverse index, chain rewrite ----

export async function mapGet(sourceId: string, docIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (docIds.length === 0) return out;
  const vals = (await client().hmget(mapKey(sourceId), ...docIds)) as unknown as Array<string | null>;
  if (!Array.isArray(vals)) return out;
  vals.forEach((v, i) => { if (typeof v === 'string' && v) out.set(docIds[i], v); });
  return out;
}

/**
 * Record cluster members -> summary mapping (apply phase).
 * D1: if a member is itself a summary with a reverse index (old summary X),
 * every original that pointed at X is rewritten to point at the new summary Y
 * (chains collapse: A->X, X->Y becomes A->Y, X->Y), and rev index moves.
 */
export async function mapRecordCluster(
  sourceId: string,
  memberDocIds: string[],
  summaryDocId: string
): Promise<void> {
  const redis = client();
  const mk = mapKey(sourceId);
  const entries: Record<string, string> = {};
  for (const m of memberDocIds) entries[m] = summaryDocId;
  if (Object.keys(entries).length > 0) await redis.hmset(mk, entries);

  const rev = revKey(sourceId, summaryDocId);
  if (memberDocIds.length > 0) await redis.sadd(rev, memberDocIds[0], ...memberDocIds.slice(1));

  // D1 chain rewrite: for each member that is itself an old summary,
  // repoint its originals to the new summary and merge reverse indexes.
  for (const m of memberDocIds) {
    const oldRevKey = revKey(sourceId, m);
    const originals = (await redis.smembers(oldRevKey)) as string[];
    if (!originals || originals.length === 0) continue;
    const pairs: Record<string, string> = {};
    for (const o of originals) {
      if (o === summaryDocId) continue;
      pairs[o] = summaryDocId;
    }
    if (Object.keys(pairs).length > 0) {
      await redis.hmset(mk, pairs);
      const moved = originals.filter(o => o !== summaryDocId);
      if (moved.length > 0) await redis.sadd(rev, moved[0], ...moved.slice(1));
    }
    await redis.del(oldRevKey);
    // old summary X itself maps to Y (written above as a member) — keep.
  }
}

/** D3: delete a summary's mappings (DELETE ?documentId= on a summary). */
export async function mapDeleteSummary(sourceId: string, summaryDocId: string): Promise<number> {
  const redis = client();
  const rev = revKey(sourceId, summaryDocId);
  const members = (await redis.smembers(rev)) as string[];
  if (members && members.length > 0) {
    await redis.hdel(mapKey(sourceId), ...members);
  }
  await redis.hdel(mapKey(sourceId), summaryDocId);
  await redis.del(rev);
  return members ? members.length : 0;
}

/** D3: wipe all compaction state for a source (DELETE ?source=). */
export async function wipeSourceCompactionState(sourceId: string): Promise<void> {
  const redis = client();
  await redis.del(mapKey(sourceId));
  await redis.del(tombstoneKey(sourceId));
  await redis.del(editedKey(sourceId));
  await redis.del(lockKey(sourceId));
  // rev + report + archive keys are patterned: scan and delete.
  for (const pattern of [
    `ragmcp:compact:rev:${sourceId}:*`,
    `ragmcp:compact:report:*`,
    `ragmcp:compact:archive:*`,
  ]) {
    let cursor = 0;
    do {
      const res = await redis.scan(cursor, { match: pattern, count: 500 });
      cursor = Number(res[0]);
      const keys = res[1] as string[];
      if (pattern.includes('report') || pattern.includes('archive')) {
        // only delete reports/archives belonging to THIS source
        const filtered: string[] = [];
        for (const k of keys) {
          const id = k.includes('report:')
            ? k.replace('ragmcp:compact:report:', '')
            : k.replace('ragmcp:compact:archive:', '').split(':')[0];
          const rep = await loadReport(id).catch(() => null);
          // archive keys have no report once expired; check runs list instead
          if (rep && rep.sourceId === sourceId) filtered.push(k);
        }
        if (filtered.length > 0) await redis.del(...filtered);
      } else if (keys.length > 0) {
        await redis.del(...keys);
      }
    } while (cursor !== 0);
  }
}

// ---- C1 tombstones ----

export async function tombstoneAdd(sourceId: string, docIds: string[]): Promise<void> {
  if (docIds.length === 0) return;
  await client().sadd(tombstoneKey(sourceId), docIds[0], ...docIds.slice(1));
}

export async function tombstoneHas(sourceId: string, docIds: string[]): Promise<Set<string>> {
  const hit = new Set<string>();
  if (docIds.length === 0) return hit;
  const vals = (await client().smismember(tombstoneKey(sourceId), docIds)) as unknown as Array<0 | 1>;
  if (!Array.isArray(vals)) return hit;
  vals.forEach((v, i) => { if (v === 1) hit.add(docIds[i]); });
  return hit;
}

export async function tombstoneRemove(sourceId: string, docIds: string[]): Promise<void> {
  if (docIds.length === 0) return;
  await client().srem(tombstoneKey(sourceId), ...docIds);
}

// ---- Owner-edited documents (Opus v4.2 M1) ----
// A user edit is authoritative: the next transfer of the ORIGINAL item must
// not silently overwrite it (which the reupsert path would do when the edit
// shortened the doc). Same KV pattern as tombstones; restore:true bypasses.

export async function editedAdd(sourceId: string, docIds: string[]): Promise<void> {
  if (docIds.length === 0) return;
  await client().sadd(editedKey(sourceId), docIds[0], ...docIds.slice(1));
}

export async function editedHas(sourceId: string, docIds: string[]): Promise<Set<string>> {
  const hit = new Set<string>();
  if (docIds.length === 0) return hit;
  const vals = (await client().smismember(editedKey(sourceId), docIds)) as unknown as Array<0 | 1>;
  if (!Array.isArray(vals)) return hit;
  vals.forEach((v, i) => { if (v === 1) hit.add(docIds[i]); });
  return hit;
}

export async function editedRemove(sourceId: string, docIds: string[]): Promise<void> {
  if (docIds.length === 0) return;
  await client().srem(editedKey(sourceId), ...docIds);
}

// ---- C5 paginated archive ----

export interface ArchiveDoc {
  docId: string;
  chunks: Array<{ chunkIndex: number; origSlice: string; vectorId: string }>;
  originalText: string;
  metadata: Record<string, unknown>;
}

export async function archiveWritePage(reportId: string, page: number, docs: ArchiveDoc[]): Promise<void> {
  const jsonl = docs.map(d => JSON.stringify(d)).join('\n');
  await client().set(archiveKey(reportId, page), jsonl, { ex: ARCHIVE_TTL_S });
}

/** C5: read back a page and verify doc count matches what was written. */
export async function archiveVerifyPage(reportId: string, page: number, expectedDocs: number): Promise<boolean> {
  const raw = await client().get<string>(archiveKey(reportId, page));
  if (typeof raw !== 'string' || raw.length === 0) return false;
  const lines = raw.split('\n').filter(l => l.trim().length > 0);
  return lines.length === expectedDocs;
}

export async function archiveReadPage(reportId: string, page: number): Promise<ArchiveDoc[]> {
  const raw = await client().get<string>(archiveKey(reportId, page));
  if (typeof raw !== 'string' || raw.length === 0) return [];
  return raw.split('\n').filter(l => l.trim().length > 0).map(l => JSON.parse(l) as ArchiveDoc);
}

// ---- CompactionRun log ----

export async function appendCompactionRun(run: CompactionRun): Promise<void> {
  const redis = client();
  const key = runsKey(run.sourceId);
  await redis.lpush(key, JSON.stringify(run));
  await redis.ltrim(key, 0, RUNS_PER_SOURCE - 1);
}

export async function listCompactionRuns(sourceId: string, limit = RUNS_PER_SOURCE): Promise<CompactionRun[]> {
  const raw = await client().lrange<string>(runsKey(sourceId), 0, limit - 1);
  return raw.map(r => (typeof r === 'string' ? JSON.parse(r) : r)) as CompactionRun[];
}

// ---- deterministic summary id (D2) ----

/**
 * Summary nativeId per D2: "compacted:" + sha256(sorted memberDocIds).
 * Feeding this through computeDedupKey(sourceId, nativeId, ...) yields the
 * deterministic summary docId without a separate code path.
 */
export function compactedNativeId(memberDocIds: string[]): string {
  const h = createHash('sha256').update([...memberDocIds].sort().join('|')).digest('hex');
  return `compacted:${h}`;
}
