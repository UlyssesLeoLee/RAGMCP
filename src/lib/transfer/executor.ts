import { randomUUID } from 'crypto';
import { UpstashVectorStore, createVectorStore } from '@/lib/vector/store';
import { config } from '@/lib/config';
import { chunkWithOffsets } from '@/lib/utils/chunking';
import {
  redactSecrets,
  isNoisePrompt,
  computeDedupKey,
  chunkVectorId,
  docChunkPrefix,
  isValidSourceId,
} from './identity';
import {
  TransferChannel,
  TransferVia,
  TransferRequest,
  TransferItem,
  TransferResult,
  TransferRun,
  TransferStats,
  RangeMode,
  normalizeTs,
} from './types';
import {
  getSourceState,
  advanceWatermark,
  appendRun,
  recordCaptureActivity,
} from './source-state';
import { tombstoneHas, editedHas } from '@/lib/compact/state';

export interface TransferOptions {
  request: TransferRequest;
  channel: TransferChannel;
  via: TransferVia;
  trigger: 'manual' | 'schedule-due' | 'import' | 'capture' | 'compaction';
}

export class TransferError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface PreparedItem {
  docId: string;
  sourceId: string;
  ts: number;
  tsTo: number;
  tsMissing: boolean;
  redacted: boolean;
  role: string;
  nativeId?: string;
  /** Caller metadata passthrough (string/number/boolean only; compaction
   *  writes kind/compactedFrom here, design §14 C7/D2). */
  extraMetadata?: Record<string, string | number | boolean>;
  chunks: Array<{ text: string; origSlice: string; origStart: number; origEnd: number }>;
}

const MAX_ITEMS = 500;
const MAX_ITEM_BYTES = 100 * 1024;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

function emptyStats(): TransferStats {
  return {
    ingested: 0, reupserted: 0, skippedDuplicates: 0, skippedCompacted: 0,
    skippedEdited: 0, skippedOutOfRange: 0, skippedShort: 0, chunks: 0, redacted: 0,
  };
}

function resolveRange(
  mode: RangeMode,
  req: TransferRequest,
  watermark: number | null,
  now: number
): { from: number; to: number } {
  if (mode === 'explicit') {
    if (!req.timeRange) throw new TransferError(400, 'rangeMode=explicit requires timeRange.from/to');
    const from = normalizeTs(req.timeRange.from);
    const to = normalizeTs(req.timeRange.to);
    if (from === null || to === null) throw new TransferError(400, 'timeRange.from/to must be epoch ms or ISO8601');
    if (from > to) throw new TransferError(400, 'timeRange.from must be <= timeRange.to');
    return { from, to };
  }
  if (mode === 'rollingWindow') {
    const days = req.rollingDays ?? 7;
    if (days < 1 || days > 3650) throw new TransferError(400, 'rollingDays out of range');
    return { from: now - days * 86400_000, to: now };
  }
  // incremental: record-only range, does NOT filter items (design §6.1 / B4)
  return { from: watermark ?? 0, to: now };
}

/**
 * Unified write path for every channel (design §3). One executor guarantees
 * identical redaction / deterministic-ID / range / Run semantics for MCP push,
 * REST, UI and hook capture.
 */
export async function executeTransfer(opts: TransferOptions): Promise<TransferResult> {
  const { request, channel, via, trigger } = opts;
  const startedAt = new Date().toISOString();
  const now = Date.now();
  const runId = `run_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

  const sourceId = request.source;
  if (!isValidSourceId(sourceId)) {
    throw new TransferError(400, `Invalid source: must match ^[a-z][a-z0-9-]{0,63}$ (no colon, M1)`);
  }
  if (!Array.isArray(request.items) || request.items.length === 0) {
    throw new TransferError(400, 'items must be a non-empty array');
  }
  if (request.items.length > MAX_ITEMS) {
    throw new TransferError(400, `too many items (max ${MAX_ITEMS})`);
  }
  // replace is REST/UI only (design §4.4)
  if (request.onOverlap === 'replace' && channel === 'mcp-push') {
    throw new TransferError(400, 'onOverlap=replace is not available via MCP');
  }

  const roughBytes = JSON.stringify(request.items).length;
  if (roughBytes > MAX_PAYLOAD_BYTES) {
    throw new TransferError(413, 'payload too large');
  }

  const rangeMode: RangeMode = request.rangeMode ?? 'incremental';
  const isCapture = channel === 'prompt-capture';
  // D2: compaction writes must not touch watermark / TransferRun / capture stats.
  const isCompaction = channel === 'compaction';
  const noWatermark = isCapture || isCompaction;

  // capture switch is server-authoritative (design §5.5)
  const state = await getSourceState(sourceId);
  if (isCapture && !state.capturePrompts) {
    await recordCaptureActivity(sourceId, { ignored: true });
    const ignoredRun: TransferRun = {
      runId, sourceId, channel, via, status: 'ignored',
      rangeFrom: null, rangeTo: null, rangeMode,
      stats: emptyStats(), watermarkBefore: state.watermark, watermarkAfter: state.watermark,
      error: null, startedAt, finishedAt: new Date().toISOString(), trigger,
    };
    await appendRun(sourceId, ignoredRun);
    return {
      runId, status: 'ignored', stats: ignoredRun.stats,
      rangeFrom: null, rangeTo: null,
      watermarkBefore: state.watermark, watermarkAfter: state.watermark,
    };
  }

  const range = resolveRange(rangeMode, request, state.watermark, now);
  const filtersRange = rangeMode === 'explicit' || rangeMode === 'rollingWindow';
  const sourceType = request.sourceType ?? (isCapture ? 'text' : 'conversation');

  // 1) Prepare items: redact -> length gate -> range gate -> dedupKey -> chunk.
  const prepared: PreparedItem[] = [];
  const stats = emptyStats();

  for (const item of request.items) {
    if (typeof item.content !== 'string') continue;
    if (Buffer.byteLength(item.content, 'utf8') > MAX_ITEM_BYTES) {
      throw new TransferError(413, 'single item content exceeds 100KB');
    }
    // Redaction applies to ALL channels (M7.7); dedupKey uses redacted text.
    const { text: safeContent, redacted } = redactSecrets(item.content);
    if (redacted) stats.redacted += 1;

    if (isCapture && isNoisePrompt(safeContent)) {
      stats.skippedShort += 1;
      continue;
    }

    const rawTs = normalizeTs(item.ts);
    const tsMissing = rawTs === null;
    const ts = rawTs ?? now;
    const rawTsTo = normalizeTs(item.tsTo);
    // C7: compaction summaries span [min(memberTs), max(memberTs)].
    const tsTo = rawTsTo ?? ts;

    if (filtersRange && (ts < range.from || ts > range.to)) {
      stats.skippedOutOfRange += 1;
      continue;
    }

    const role = item.role ?? 'user';
    const docId = computeDedupKey({
      sourceId,
      nativeId: item.nativeId,
      role,
      redactedContent: safeContent,
    });

    const chunks = chunkWithOffsets(safeContent, sourceType, {
      chunkSize: config.app.chunkSize,
      chunkOverlap: config.app.chunkOverlap,
    });

    prepared.push({
      docId, sourceId, ts, tsTo, tsMissing, redacted, role,
      nativeId: item.nativeId,
      extraMetadata: item.metadata,
      chunks: chunks.map(c => ({ text: c.text, origSlice: c.origSlice, origStart: c.origStart, origEnd: c.origEnd })),
    });
  }

  // 2) Duplicate detection over ALL chunk ids of the batch (design §6.2 R1).
  const allChunkIds: string[] = [];
  const idsByDoc = new Map<string, string[]>();
  for (const p of prepared) {
    const ids = p.chunks.map((_, i) => chunkVectorId(p.sourceId, p.docId, i));
    idsByDoc.set(p.docId, ids);
    allChunkIds.push(...ids);
  }

  const store: UpstashVectorStore = createVectorStore();
  const existing = allChunkIds.length > 0 ? await store.existingIds(allChunkIds) : new Set<string>();

  // C1: tombstoned (compacted+pruned) docIds count as "existing" so periodic
  // or full transfers cannot write them back — unless this is an archive
  // rollback import (restore:true).
  const tombstoned = !request.restore && prepared.length > 0
    ? await tombstoneHas(sourceId, prepared.map(p => p.docId))
    : new Set<string>();
  // M1: owner-edited documents are authoritative — a re-sent original must
  // NOT reupsert over the edit (which would silently restore old content
  // whenever the edit shortened the doc). restore:true bypasses (rollback).
  const edited = !request.restore && prepared.length > 0
    ? await editedHas(sourceId, prepared.map(p => p.docId))
    : new Set<string>();

  // Two items in one batch could share a docId (identical content+source):
  // keep the first, count the rest as duplicates.
  const seenDocs = new Set<string>();
  const toWrite: PreparedItem[] = [];
  const reupsertDocs = new Set<string>();
  for (const p of prepared) {
    if (seenDocs.has(p.docId)) { stats.skippedDuplicates += 1; continue; }
    seenDocs.add(p.docId);
    if (tombstoned.has(p.docId)) { stats.skippedCompacted += 1; continue; }
    if (edited.has(p.docId)) { stats.skippedEdited += 1; continue; }
    const ids = idsByDoc.get(p.docId)!;
    const allExist = ids.length > 0 && ids.every(id => existing.has(id));
    if (allExist) {
      stats.skippedDuplicates += 1;
      continue;
    }
    const someExist = ids.some(id => existing.has(id));
    if (someExist) {
      stats.reupserted += 1;
      reupsertDocs.add(p.docId);
    }
    toWrite.push(p);
  }

  // 3) Write (unless dryRun). Per-document failures are collected so one bad
  // document yields `partial` instead of failing the whole run.
  const failedDocs: PreparedItem[] = [];
  if (!request.dryRun) {
    for (const p of toWrite) {
      const ids = idsByDoc.get(p.docId)!;
      // R1-note: when re-upserting a partially-present doc, clear its stale
      // chunks first so a smaller chunk count cannot leave orphans behind.
      if (reupsertDocs.has(p.docId)) {
        await store.deleteByPrefix(docChunkPrefix(p.sourceId, p.docId));
      }
      const vectors = p.chunks.map((c, i) => ({
        id: ids[i],
        content: c.text,
        metadata: {
          source: p.sourceId,
          documentId: p.docId,
          chunkIndex: i,
          totalChunks: p.chunks.length,
          origSlice: c.origSlice,
          origStart: c.origStart,
          origEnd: c.origEnd,
          tsFrom: p.ts,
          tsTo: p.tsTo,
          tsMissing: p.tsMissing,
          runId,
          transferredAt: now,
          ...(p.nativeId ? { nativeId: p.nativeId } : {}),
          role: p.role,
          channel,
          redacted: p.redacted,
          lossyMigration: false,
          ...(p.extraMetadata ?? {}),
        } as Record<string, unknown>,
      }));
      try {
        await store.upsert(vectors);
        stats.ingested += 1;
        stats.chunks += p.chunks.length;
      } catch (err) {
        // Never log the raw error message (may embed content); name only.
        console.error('transfer upsert failed:', err instanceof Error ? err.name : 'unknown');
        failedDocs.push(p);
      }
    }
  } else {
    stats.ingested = toWrite.length;
    stats.chunks = toWrite.reduce((n, p) => n + p.chunks.length, 0);
  }

  // 4) Watermark advance (design §6.5, conservative).
  //    capture runs must NOT advance it (M7.5).
  //    success -> max(written ts); partial -> min(failed ts)-1 (never advance
  //    past a failed item); failed -> no advance.
  const watermarkBefore = state.watermark;
  let watermarkAfter = watermarkBefore;
  const writtenOk = toWrite.filter(p => !failedDocs.includes(p));

  if (!noWatermark && !request.dryRun) {
    if (failedDocs.length === toWrite.length && toWrite.length > 0) {
      // everything failed: no advance
    } else {
      const writtenTs = writtenOk.filter(p => !p.tsMissing).map(p => p.ts);
      let candidate = writtenTs.length > 0 ? Math.max(...writtenTs) : null;
      if (failedDocs.length > 0) {
        const failedWithTs = failedDocs.filter(p => !p.tsMissing).map(p => p.ts);
        if (failedDocs.some(p => p.tsMissing)) {
          // a ts-less item failed: cannot bound the loss -> do not advance
          candidate = null;
        } else if (failedWithTs.length > 0) {
          const bound = Math.min(...failedWithTs) - 1;
          candidate = candidate === null ? null : Math.min(candidate, bound);
        }
      }
      if (candidate !== null) {
        watermarkAfter = Math.max(watermarkBefore ?? Number.NEGATIVE_INFINITY, candidate);
        if (watermarkAfter === Number.NEGATIVE_INFINITY) watermarkAfter = null;
        await advanceWatermark(sourceId, watermarkAfter, now);
      } else if (writtenOk.length > 0 && failedDocs.length === 0) {
        // all written but all tsMissing: refresh lastSuccessRunAt only
        await advanceWatermark(sourceId, null, now);
      }
    }
  }
  if (isCapture && !request.dryRun) {
    await recordCaptureActivity(sourceId, { ignored: false, ingested: stats.ingested });
  }

  const status: TransferRun['status'] = request.dryRun
    ? 'dry-run'
    : failedDocs.length > 0
      ? (writtenOk.length > 0 ? 'partial' : 'failed')
      : 'success';

  const run: TransferRun = {
    runId, sourceId, channel, via, status,
    rangeFrom: range.from, rangeTo: range.to, rangeMode,
    stats, watermarkBefore, watermarkAfter,
    error: failedDocs.length > 0 ? `${failedDocs.length} document(s) failed to upsert` : null,
    startedAt, finishedAt: new Date().toISOString(), trigger,
  };
  // D2: compaction runs are logged as CompactionRun by the compact module —
  // they never enter the TransferRun list.
  if (!isCompaction) {
    await appendRun(sourceId, run);
  }

  return {
    runId, status, stats,
    rangeFrom: range.from, rangeTo: range.to,
    watermarkBefore, watermarkAfter,
  };
}

/** Single-item convenience used by MCP `add_memory`. */
export async function addSingleMemory(input: {
  source: string;
  content: string;
  role?: TransferItem['role'];
  ts?: number | string;
  nativeId?: string;
  metadata?: Record<string, string | number | boolean>;
  channel: TransferChannel;
  via: TransferVia;
}): Promise<TransferResult> {
  return executeTransfer({
    request: {
      source: input.source,
      items: [{
        role: input.role ?? 'user',
        content: input.content,
        ts: input.ts,
        nativeId: input.nativeId,
        metadata: input.metadata,
      }],
      rangeMode: 'incremental',
      onOverlap: 'skip',
    },
    channel: input.channel,
    via: input.via,
    trigger: 'manual',
  });
}
